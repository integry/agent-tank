const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  readLegacyGoLogin,
  readDatabaseGoLogin,
  selectGoLogin,
} = require('../../../src/agents/opencode-credentials');

function loadSqlite() {
  try {
    return require('node:sqlite');
  } catch {
    return null;
  }
}

const sqlite = loadSqlite();
if (!sqlite) {
  console.log('\n⚠️  OpenCode 2 credential tests skipped: node:sqlite is not available (requires Node.js 22.5+)\n');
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
function writeDatabase(rows, { name = 'opencode.db', table = true } = {}) {
  const file = path.join(dir, name);
  const db = new sqlite.DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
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

describe('readLegacyGoLogin (OpenCode 1 auth.json)', () => {
  it('returns the opencode-go key, not the file save time', () => {
    const file = writeLegacy({ 'opencode-go': { type: 'api', key: ' go-key ' } }, Date.UTC(2026, 0, 2));
    expect(readLegacyGoLogin(file)).toEqual({ key: 'go-key', source: 'auth.json' });
  });

  it('returns null for a missing file, malformed JSON or no opencode-go entry', () => {
    expect(readLegacyGoLogin(path.join(dir, 'missing.json'))).toBeNull();
    fs.writeFileSync(path.join(dir, 'bad.json'), '{');
    expect(readLegacyGoLogin(path.join(dir, 'bad.json'))).toBeNull();
    expect(readLegacyGoLogin(writeLegacy({ opencode: { type: 'api', key: 'zen-only' } }))).toBeNull();
  });
});

describeIfSqlite('readDatabaseGoLogin (OpenCode 2 opencode.db)', () => {
  it('reads the opencode-go API key with its update time', () => {
    const file = writeDatabase([
      { integration: 'opencode', key: 'zen-key' },
      { integration: 'opencode-go', key: 'go-key', created: 5000, updated: 7000 },
    ]);
    expect(readDatabaseGoLogin(file)).toEqual({ key: 'go-key', savedMs: 7000, active: false, source: 'opencode.db' });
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

  it('ignores non-key credentials and OpenCode 1 databases without a Go login', () => {
    expect(readDatabaseGoLogin(writeDatabase([
      { value: { type: 'oauth', access: 'token', refresh: 'renewal' } },
    ]))).toBeNull();
    expect(readDatabaseGoLogin(writeDatabase([], { name: 'v116.db' }))).toBeNull();
    expect(readDatabaseGoLogin(writeDatabase([], { name: 'old.db', table: false }))).toBeNull();
  });

  it('returns null for a missing or unreadable database, or when node:sqlite is unavailable', () => {
    expect(readDatabaseGoLogin(path.join(dir, 'missing.db'))).toBeNull();
    fs.writeFileSync(path.join(dir, 'garbage.db'), 'not a database');
    expect(readDatabaseGoLogin(path.join(dir, 'garbage.db'))).toBeNull();
    const file = writeDatabase([{ key: 'go-key' }]);
    expect(readDatabaseGoLogin(file, { loadSqlite: () => { throw new Error('no sqlite'); } })).toBeNull();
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

describeIfSqlite('selectGoLogin (both stores in one data directory)', () => {
  const later = Date.UTC(2026, 11, 16);
  const earlier = Date.UTC(2026, 11, 1);

  it('uses an OpenCode 2 login when there is no auth.json (fresh OpenCode 2 install)', () => {
    writeDatabase([{ key: 'v2-key', created: later }]);
    expect(selectGoLogin([dir])).toMatchObject({ key: 'v2-key', source: 'opencode.db' });
  });

  it('uses auth.json when the database has no Go login (OpenCode 1.16)', () => {
    writeDatabase([]);
    writeLegacy({ 'opencode-go': { type: 'api', key: 'v1-key' } }, earlier);
    expect(selectGoLogin([dir])).toMatchObject({ key: 'v1-key', source: 'auth.json' });
  });

  it('prefers the Go database record even after an unrelated JSON provider changes', () => {
    writeLegacy({ 'opencode-go': { type: 'api', key: 'v1-key' } }, earlier);
    writeDatabase([{ key: 'v2-key', created: earlier - 1000, updated: later }]);
    expect(selectGoLogin([dir]).key).toBe('v2-key');

    writeLegacy({ 'opencode-go': { type: 'api', key: 'v1-key' }, other: { type: 'api', key: 'updated' } }, later + 1000);
    expect(selectGoLogin([dir]).key).toBe('v2-key');
  });

  it('prefers an active sibling Go record over an inactive direct database record', () => {
    writeDatabase([{ key: 'stale-direct' }]);
    const sibling = path.join(dir, 'sibling');
    fs.mkdirSync(sibling);
    fs.renameSync(writeDatabase([{ key: 'active-sibling', active: 1 }], { name: 'sibling.db' }),
      path.join(sibling, 'opencode.db'));
    expect(selectGoLogin([dir, sibling]).key).toBe('active-sibling');
  });

  it('reads a database with another file name when given one', () => {
    writeDatabase([{ key: 'custom-db-key' }], { name: 'custom.db' });
    expect(selectGoLogin([dir])).toBeNull();
    expect(selectGoLogin([dir], { databaseName: 'custom.db' }).key).toBe('custom-db-key');
    expect(selectGoLogin([dir], { databaseName: path.join(dir, 'custom.db') }).key).toBe('custom-db-key');
  });

  it('returns null when neither store has a Go login', () => {
    expect(selectGoLogin([dir])).toBeNull();
  });
});
