const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  readLegacyGoKey,
  readDatabaseGoLogin,
  selectGoLogin,
} = require('../../../src/agents/opencode-credentials');
const { resolveOpenCodeGoLogin } = require('../../../src/agents/opencode');

function loadSqlite() {
  try {
    return require('node:sqlite');
  } catch {
    return null;
  }
}

const sqlite = loadSqlite();
if (!sqlite) {
  console.log('\n⚠️  OpenCode 2 credential tests skipped: node:sqlite is not available (requires Node.js 22.13+ (unflagged))\n');
}
const describeIfSqlite = sqlite ? describe : describe.skip;

let dir;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tank-opencode-cred-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeLegacy(entries, savedMs) {
  const file = path.join(dir, 'auth.json');
  fs.writeFileSync(file, JSON.stringify(entries));
  if (savedMs) fs.utimesSync(file, savedMs / 1000, savedMs / 1000);
  return file;
}

/**
 * Creates the `credential` table as OpenCode 1.16+ and 2.x define it, in WAL
 * mode like a live OpenCode database, and inserts the given rows.
 */
function writeDatabase(rows, { name = 'opencode.db', table = true, migrated = false } = {}) {
  const file = path.join(dir, name);
  const db = new sqlite.DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  if (migrated) {
    db.exec(`CREATE TABLE migration (id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL);
      INSERT INTO migration VALUES ('20260805200742_import_legacy_credentials', 1000)`);
  }
  if (table) {
    db.exec(`CREATE TABLE credential (
      id text PRIMARY KEY, integration_id text, label text NOT NULL, value text NOT NULL,
      connector_id text, method_id text, active integer,
      time_created integer NOT NULL, time_updated integer NOT NULL)`);
    const insert = db.prepare(`INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    rows.forEach((row, index) => {
      insert.run(row.id || `cred_${index}`, row.integration ?? 'opencode-go', row.label || 'API key',
        JSON.stringify(row.value ?? { type: 'key', key: row.key }), row.active ?? null,
        row.created ?? 1000 + index, row.updated ?? row.created ?? 1000 + index);
    });
  } else {
    db.exec('CREATE TABLE session (id text PRIMARY KEY)');
  }
  db.close();
  return file;
}

describe('readLegacyGoKey (OpenCode 1 auth.json)', () => {
  it('returns the opencode-go key from JSON', () => {
    const file = writeLegacy({ 'opencode-go': { type: 'api', key: ' go-key ' } }, Date.UTC(2026, 0, 2));
    expect(readLegacyGoKey(file)).toBe('go-key');
  });

  it('returns null for a missing file, malformed JSON or no opencode-go entry', () => {
    expect(readLegacyGoKey(path.join(dir, 'missing.json'))).toBeNull();
    fs.writeFileSync(path.join(dir, 'bad.json'), '{');
    expect(readLegacyGoKey(path.join(dir, 'bad.json'))).toBeNull();
    expect(readLegacyGoKey(writeLegacy({ opencode: { type: 'api', key: 'zen-only' } }))).toBeNull();
  });
});

describeIfSqlite('readDatabaseGoLogin (OpenCode 2 opencode.db)', () => {
  it('reads the selected opencode-go API key', () => {
    const file = writeDatabase([
      { integration: 'opencode', key: 'zen-key' },
      { integration: 'opencode-go', key: 'go-key', created: 5000, updated: 7000 },
    ]);
    expect(readDatabaseGoLogin(file)).toEqual({ state: 'database', key: 'go-key', active: false });
  });

  it('picks the active account, then the newest, as OpenCode does', () => {
    const file = writeDatabase([
      { key: 'old-active', active: 1, created: 1000 },
      { key: 'newer-inactive', active: 0, created: 3000 },
      { key: 'newest-imported', active: null, created: 4000 },
    ]);
    expect(readDatabaseGoLogin(file).key).toBe('old-active');

    const legacyOnly = path.join(dir, 'legacy.db');
    fs.renameSync(writeDatabase([
      { key: 'imported-first', created: 1000 },
      { key: 'imported-later', created: 2000 },
    ], { name: 'legacy.db' }), legacyOnly);
    expect(readDatabaseGoLogin(legacyOnly).key).toBe('imported-later');
  });

  it('distinguishes no Go credential in a migrated database from a legacy database', () => {
    expect(readDatabaseGoLogin(writeDatabase([], { migrated: true }))).toEqual({ state: 'database', key: null });
    expect(readDatabaseGoLogin(writeDatabase([
      { value: { type: 'oauth', access: 'synthetic', refresh: 'synthetic' } },
    ], { name: 'oauth.db' }))).toEqual({ state: 'database', key: null });
    expect(readDatabaseGoLogin(writeDatabase([], { name: 'v116.db' }))).toEqual({ state: 'legacy' });
    expect(readDatabaseGoLogin(writeDatabase([], { name: 'old.db', table: false }))).toEqual({ state: 'legacy' });
    expect(readDatabaseGoLogin(path.join(dir, 'missing.db'))).toEqual({ state: 'legacy' });
  });

  it('distinguishes a corrupt database from a missing database or an unavailable SQLite runtime', () => {
    const corrupted = path.join(dir, 'garbage.db');
    fs.writeFileSync(corrupted, 'not a database');
    expect(readDatabaseGoLogin(corrupted)).toEqual({ state: 'unavailable', message: expect.stringMatching(/can read it/) });
    expect(readDatabaseGoLogin(writeDatabase([], { migrated: true, table: false })))
      .toEqual({ state: 'unavailable', message: expect.stringMatching(/can read it/) });
  });

  it('opens the database read-only and leaves it unchanged', () => {
    const file = writeDatabase([{ key: 'go-key' }]);
    const before = fs.readdirSync(dir).map(name => [name, fs.statSync(path.join(dir, name)).mtimeMs]);
    readDatabaseGoLogin(file);
    const db = new sqlite.DatabaseSync(file);
    expect(db.prepare('SELECT count(*) AS n FROM credential').get().n).toBe(1);
    db.close();
    for (const [name, mtimeMs] of before) {
      if (fs.existsSync(path.join(dir, name))) expect(fs.statSync(path.join(dir, name)).mtimeMs).toBe(mtimeMs);
    }
  });
});

describeIfSqlite('resolving a login when native SQLite is available', () => {
  const later = Date.UTC(2026, 11, 16);
  const earlier = Date.UTC(2026, 11, 1);
  const resolve = () => resolveOpenCodeGoLogin({ env: {}, configPath: dir });

  it('uses an OpenCode 2 login when there is no auth.json', () => {
    writeDatabase([{ key: 'v2-key', created: later }], { migrated: true });
    expect(resolve()).toEqual({ state: 'database', key: 'v2-key', active: false });
  });

  it('uses auth.json when the database has no Go login or credential migration (OpenCode 1.16)', () => {
    writeDatabase([{ integration: 'opencode', key: 'zen-only' }]);
    writeLegacy({ 'opencode-go': { type: 'api', key: 'v1-key' } });
    expect(resolve()).toEqual({ state: 'selected', key: 'v1-key' });
  });

  it('does not trust timestamps as evidence of which store owns the login', () => {
    writeLegacy({ 'opencode-go': { type: 'api', key: 'v1-key' }, other: { type: 'api', key: 'updated' } }, later);
    writeDatabase([{ key: 'v2-key', created: earlier - 1000, updated: earlier }], { migrated: true });
    expect(resolve()).toEqual({ state: 'database', key: 'v2-key', active: false });
  });

  const itIfSymlinks = process.platform === 'win32' ? it.skip : it;
  itIfSymlinks('treats a dangling database symlink as unreadable, not legacy', () => {
    fs.symlinkSync('unavailable-target.db', path.join(dir, 'opencode.db'));
    writeLegacy({ 'opencode-go': { type: 'api', key: 'stale-link-fixture' } });
    expect(resolve()).toEqual({ state: 'unavailable', message: expect.stringMatching(/can read it/) });
  });

  it('keeps active-over-inactive priority, with direct directory priority when healthy models are equally active', () => {
    const direct = writeDatabase([{ key: 'inactive-direct', active: 0 }]);
    const sibling = path.join(dir, 'sibling');
    fs.mkdirSync(sibling);
    fs.renameSync(writeDatabase([{ key: 'active-sibling', active: 1 }], { name: 'sibling.db' }),
      path.join(sibling, 'opencode.db'));
    expect(selectGoLogin([dir, sibling]).key).toBe('active-sibling');
    const db = new sqlite.DatabaseSync(direct);
    try {
      db.exec('UPDATE credential SET active = 1');
    } finally {
      db.close();
    }
    expect(selectGoLogin([dir, sibling]).key).toBe('inactive-direct');
  });

  it('does not replace a confirmed logout with an active key from the other scoped database', () => {
    writeDatabase([{ key: 'formerly-active-direct', active: 1 }], { migrated: true });
    const sibling = path.join(dir, 'sibling');
    fs.mkdirSync(sibling);
    fs.renameSync(writeDatabase([], { name: 'sibling.db', migrated: true }), path.join(sibling, 'opencode.db'));
    expect(selectGoLogin([dir, sibling])).toEqual({ state: 'database', key: null });
    expect(selectGoLogin([sibling, dir])).toEqual({ state: 'database', key: null });
  });

  it('still supports relative and absolute explicit database paths', () => {
    const custom = writeDatabase([{ key: 'custom-db-key' }], { name: 'custom.db' });
    expect(selectGoLogin([dir]).key).toBeNull();
    expect(selectGoLogin([dir], { databaseName: 'custom.db' }).key).toBe('custom-db-key');
    expect(selectGoLogin([dir], { databaseName: custom }).key).toBe('custom-db-key');
  });

  it('does not send a legacy key when a database exists but is unreadable', () => {
    fs.writeFileSync(path.join(dir, 'opencode.db'), 'invalid sqlite');
    writeLegacy({ 'opencode-go': { type: 'api', key: 'v1-key' } });
    expect(resolve()).toEqual({ state: 'unavailable', message: expect.stringMatching(/can read it/) });
  });
});

describe('resolving a login without native SQLite', () => {
  const noSqlite = () => { throw new Error('library unavailable (do not expose this diagnostic)'); };

  it('keeps JSON-only and explicitly configured environment key support', () => {
    writeLegacy({ 'opencode-go': { type: 'api', key: 'legacy' } });
    expect(resolveOpenCodeGoLogin({ configPath: dir, loadSqlite: noSqlite })).toEqual({ state: 'selected', key: 'legacy' });
    expect(resolveOpenCodeGoLogin({ env: { OPENCODE_GO_API_KEY: 'override' }, loadSqlite: noSqlite }))
      .toEqual({ state: 'selected', key: 'override' });
  });

  it.each(['18.20.8', '20.20.0', '22.5.0', '22.11.0', '23.1.0'])(
    'does not try to open credential databases with SQLite from Node %s', nodeVersion => {
      const file = path.join(dir, 'opencode.db');
      fs.writeFileSync(file, 'unread fixture');
      const loadSqlite = jest.fn();
      expect(readDatabaseGoLogin(file, { loadSqlite, nodeVersion })).toMatchObject({ state: 'unavailable' });
      expect(loadSqlite).not.toHaveBeenCalled();
    }
  );

  it.each(['22.12.0', '22.13.0', '23.2.0', '24.0.0'])(
    'tries safe read-only SQLite on Node %s and reports when it is disabled', nodeVersion => {
      const file = path.join(dir, 'opencode.db');
      fs.writeFileSync(file, 'unread fixture');
      const loadSqlite = jest.fn(noSqlite);
      expect(readDatabaseGoLogin(file, { loadSqlite, nodeVersion })).toMatchObject({ state: 'unavailable' });
      expect(loadSqlite).toHaveBeenCalledTimes(1);
    }
  );

  it('reports the runtime requirement without assuming any legacy file is current', () => {
    fs.writeFileSync(path.join(dir, 'opencode.db'), 'unread fixture');
    const opts = { configPath: dir, loadSqlite: noSqlite };
    const expected = { state: 'unavailable', message: expect.stringMatching(/22\.13\+.*--experimental-sqlite.*22\.12/) };
    expect(resolveOpenCodeGoLogin(opts)).toEqual(expected);
    writeLegacy({ 'opencode-go': { type: 'api', key: 'ignored-legacy' } });
    const login = resolveOpenCodeGoLogin(opts);
    expect(login).toEqual(expected);
    expect(login.message).not.toContain('do not expose');
  });
});
