/**
 * OpenCode 1 saves provider keys in auth.json. OpenCode 2 imports that file
 * once, records the import in its migration journal, and thereafter stores and
 * deletes logins in the credential table. A completed import with no Go row
 * means signed out; it does not mean the stale file should be read again.
 */
const fs = require('node:fs');
const path = require('node:path');

const INTEGRATION_ID = 'opencode-go';
const DEFAULT_DATABASE = 'opencode.db';
const LEGACY_IMPORT = '20260805200742_import_legacy_credentials';
const SQLITE_UNAVAILABLE = 'Cannot read the OpenCode login database: use Node.js 22.13+ (or enable --experimental-sqlite on Node.js 22.12).';
const DATABASE_UNREADABLE = 'Cannot read the OpenCode login database. Check that Agent Tank can read it and try again.';

function loadNodeSqlite() {
  return require('node:sqlite');
}

function cleanKey(key) {
  return typeof key === 'string' && key.trim() ? key.trim() : null;
}

function readLegacyGoKey(authPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(authPath, 'utf8'));
    return cleanKey(parsed?.[INTEGRATION_ID]?.key);
  } catch {
    // Missing or malformed: OpenCode is mid-write or this account has no login.
    return null;
  }
}

function credentialFileExists(databasePath) {
  try {
    // A configured but dangling database symlink is unreadable, not absent.
    fs.lstatSync(databasePath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

function hasReadOnlySqlite(nodeVersion) {
  const [major, minor] = nodeVersion.split('.').map(Number);
  // Earlier experimental builds silently ignore the DatabaseSync readOnly option.
  return major > 23 || (major === 23 && minor >= 2) || (major === 22 && minor >= 12);
}

function readDatabaseGoLogin(databasePath, { loadSqlite = loadNodeSqlite, nodeVersion = process.versions.node } = {}) {
  let DatabaseSync;
  let db;
  try {
    if (!credentialFileExists(databasePath)) return { state: 'legacy' };
    if (!hasReadOnlySqlite(nodeVersion)) return { state: 'unavailable', message: SQLITE_UNAVAILABLE };
    try {
      ({ DatabaseSync } = loadSqlite());
      if (typeof DatabaseSync !== 'function') return { state: 'unavailable', message: SQLITE_UNAVAILABLE };
    } catch {
      return { state: 'unavailable', message: SQLITE_UNAVAILABLE };
    }

    db = new DatabaseSync(databasePath, { readOnly: true });
    // Keep journal and credential reads in the same snapshot if OpenCode is
    // migrating/logging in or out while the refresh is running.
    db.exec('BEGIN');
    const tables = new Set(db.prepare(`SELECT name FROM sqlite_schema
      WHERE type = 'table' AND name IN ('migration', 'credential')`).all().map(row => row.name));
    const migrated = tables.has('migration') && db.prepare('SELECT 1 FROM migration WHERE id = ?').get(LEGACY_IMPORT);
    if (!tables.has('credential')) {
      return migrated ? { state: 'unavailable', message: DATABASE_UNREADABLE } : { state: 'legacy' };
    }

    // OpenCode's own choice: the active account, else the newest. Imported rows have no active flag.
    const row = db.prepare(`SELECT value, active FROM credential WHERE integration_id = ?
      ORDER BY active DESC, time_created DESC, id DESC LIMIT 1`).get(INTEGRATION_ID);
    if (!row) return migrated ? { state: 'database', key: null } : { state: 'legacy' };
    const value = JSON.parse(row.value);
    const key = value?.type === 'key' ? cleanKey(value.key) : null;
    return key ? { state: 'database', key, active: Number(row.active) > 0 } : { state: 'database', key: null };
  } catch {
    // An unreadable database isn't evidence that the old login is still active.
    return { state: 'unavailable', message: DATABASE_UNREADABLE };
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}

function selectGoLogin(dataDirs, { databaseName = DEFAULT_DATABASE, loadSqlite } = {}) {
  let preferred;
  for (const dir of dataDirs) {
    const login = readDatabaseGoLogin(path.resolve(dir, databaseName), { loadSqlite });
    if (login.state === 'legacy') continue;
    // These are possible locations for the same account. A confirmed logout or
    // unreadable database must not switch it to an old key in the other location.
    if (!login.key) return login;
    if (!preferred || (!preferred.active && login.active)) preferred = login;
  }
  if (preferred) return preferred;
  for (const dir of dataDirs) {
    const key = readLegacyGoKey(path.join(dir, 'auth.json'));
    if (key) return { state: 'selected', key };
  }
  return { state: 'selected', key: null };
}

module.exports = { DEFAULT_DATABASE, readLegacyGoKey, readDatabaseGoLogin, selectGoLogin };
