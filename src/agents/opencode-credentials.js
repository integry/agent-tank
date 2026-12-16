/**
 * Reads the OpenCode Go login from the two places OpenCode keeps it.
 *
 * - OpenCode 1 writes `auth.json` in its data directory: `{ "opencode-go": { "type": "api", "key": "..." } }`.
 * - OpenCode 2 imports that file once into the `credential` table of `opencode.db` (same directory) and
 *   from then on saves logins only there, one row per account, the active one first.
 *
 * OpenCode 1.16 already has an empty `credential` table and both versions keep writing the database, so
 * neither file's age tells which version is in use. When both stores hold a Go login, the one saved most
 * recently is the current one. The database is only ever opened read-only: OpenCode owns it.
 */

const fs = require('node:fs');
const path = require('node:path');

const INTEGRATION_ID = 'opencode-go';
const DEFAULT_DATABASE = 'opencode.db';

function loadNodeSqlite() {
  return require('node:sqlite');
}

function cleanKey(key) {
  return typeof key === 'string' && key.trim() ? key.trim() : null;
}

/**
 * @param {string} authPath - OpenCode 1 `auth.json`
 * @returns {{ key: string, savedMs: number, source: 'auth.json' }|null}
 */
function readLegacyGoLogin(authPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(authPath, 'utf8'));
    const entry = parsed && typeof parsed === 'object' ? parsed[INTEGRATION_ID] : null;
    const key = cleanKey(entry && typeof entry === 'object' ? entry.key : null);
    return key ? { key, savedMs: fs.statSync(authPath).mtimeMs, source: 'auth.json' } : null;
  } catch {
    // Missing or malformed: OpenCode is mid-write or this account has no login.
    return null;
  }
}

/**
 * @param {string} databasePath - OpenCode `opencode.db`
 * @param {Object} [options]
 * @param {Function} [options.loadSqlite] - Loader for `node:sqlite` (Node.js 22.5+), injectable for tests
 * @returns {{ key: string, savedMs: number, source: 'opencode.db' }|null}
 */
function readDatabaseGoLogin(databasePath, { loadSqlite = loadNodeSqlite } = {}) {
  if (!fs.existsSync(databasePath)) return null;
  let db;
  try {
    const { DatabaseSync } = loadSqlite();
    db = new DatabaseSync(databasePath, { readOnly: true });
    // OpenCode's own choice: the active account, else the newest. Imported rows have no active flag.
    const row = db.prepare(`SELECT value, time_updated FROM credential WHERE integration_id = ?
      ORDER BY active DESC, time_created DESC, id DESC LIMIT 1`).get(INTEGRATION_ID);
    if (!row) return null;
    const value = JSON.parse(row.value);
    const key = value && value.type === 'key' ? cleanKey(value.key) : null;
    return key ? { key, savedMs: Number(row.time_updated) || 0, source: 'opencode.db' } : null;
  } catch {
    // No node:sqlite, an OpenCode 1 database without the table, or a file that is not a database.
    return null;
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}

/**
 * @param {string} dataDir - Directory holding `auth.json` and/or the database
 * @param {Object} [options]
 * @param {string} [options.databaseName] - Database file name or absolute path (OpenCode's `OPENCODE_DB`)
 * @param {Function} [options.loadSqlite]
 * @returns {{ key: string, savedMs: number, source: string }|null} The most recently saved Go login
 */
function newestGoLogin(dataDir, { databaseName = DEFAULT_DATABASE, loadSqlite } = {}) {
  const logins = [
    readDatabaseGoLogin(path.resolve(dataDir, databaseName), { loadSqlite }),
    readLegacyGoLogin(path.join(dataDir, 'auth.json')),
  ].filter(Boolean);
  if (logins.length === 0) return null;
  return logins.reduce((newest, login) => (login.savedMs > newest.savedMs ? login : newest));
}

module.exports = {
  DEFAULT_DATABASE,
  readLegacyGoLogin,
  readDatabaseGoLogin,
  newestGoLogin,
};
