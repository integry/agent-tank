const fs = require('node:fs/promises');
const http = require('node:http');
const https = require('node:https');
const { once } = require('node:events');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');
const { AgentTank } = require('../../src/index');
const { createRequestHandler } = require('../../src/server');
const { OPENCODE_GO_USAGE_URL } = require('../../src/agents/opencode');

function loadSqlite() {
  try {
    return require('node:sqlite');
  } catch {
    return null;
  }
}
const sqlite = loadSqlite();
const itIfSqlite = sqlite ? it : it.skip;
const itIfNoSqlite = sqlite ? it.skip : it;

let server;
let requests;
let respond;
let configPath;

beforeEach(async () => {
  configPath = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-e2e-'));
  requests = [];
  server = http.createServer((req, res) => {
    requests.push({ url: req.url, authorization: req.headers.authorization });
    const { status, body } = respond();
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  // Send the provider's real HTTPS request to the local stand-in for opencode.ai.
  const local = `http://127.0.0.1:${server.address().port}`;
  jest.spyOn(https, 'get').mockImplementation((url, options, callback) => {
    expect(url).toBe(OPENCODE_GO_USAGE_URL);
    return http.get(local + new URL(url).pathname, options, callback);
  });
});

afterEach(async () => {
  jest.restoreAllMocks();
  server.close();
  await fs.rm(configPath, { recursive: true, force: true });
});

async function statusOf(tank) {
  await tank.start();
  return request(createRequestHandler(tank)).get('/status').expect(200);
}

itIfSqlite('serves usage for an OpenCode 2 login stored only in opencode.db', async () => {
  const db = new sqlite.DatabaseSync(path.join(configPath, 'opencode.db'));
  db.exec(`CREATE TABLE credential (id text PRIMARY KEY, integration_id text, label text NOT NULL,
    value text NOT NULL, connector_id text, method_id text, active integer,
    time_created integer NOT NULL, time_updated integer NOT NULL)`);
  db.prepare(`INSERT INTO credential VALUES ('cred_1', 'opencode-go', 'OpenCode Go', ?, NULL, NULL, 1, 1, 1)`)
    .run(JSON.stringify({ type: 'key', key: 'fixture-v2-key' }));
  db.close();
  const resetsAt = '2030-05-08T00:00:00.000Z';
  respond = () => ({ status: 200, body: { usage: {
    rolling: { status: 'ok', percent: 12, resetsAt },
    weekly: { status: 'ok', percent: 34, resetsAt },
  } } });
  const tank = new AgentTank({
    agents: [{ provider: 'opencode', id: 'go', configPath }], skipServer: true, historyEnabled: false,
  });
  try {
    const { body } = await statusOf(tank);
    expect(requests).toEqual([{ url: '/zen/go/v1/usage', authorization: 'Bearer fixture-v2-key' }]);
    expect(body.providers).toMatchObject([{
      id: 'go', provider: 'opencode', plan: 'go', status: 'ok',
      windows: [
        { type: 'five_hour', used_percent: 12, resets_at: resetsAt },
        { type: 'weekly', used_percent: 34, resets_at: resetsAt },
      ],
    }]);
  } finally {
    tank.stop();
  }
});

function createMigratedDatabase(database) {
  const db = new sqlite.DatabaseSync(database);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE migration (id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL);
    INSERT INTO migration VALUES ('20260805200742_import_legacy_credentials', 1);
    CREATE TABLE credential (id text PRIMARY KEY, integration_id text, label text NOT NULL,
      value text NOT NULL, connector_id text, method_id text, active integer,
      time_created integer NOT NULL, time_updated integer NOT NULL)`);
  return db;
}

function putGoCredential(db, id, key, active) {
  db.prepare(`INSERT INTO credential VALUES (?, 'opencode-go', 'OpenCode Go', ?, NULL, NULL, ?, 1, 1)`)
    .run(id, JSON.stringify({ type: 'key', key }), active);
}

itIfSqlite.each([['one data directory', false], ['an active XDG sibling over an inactive direct account', true]])(
  'honors OpenCode 2 logout for %s without resuming another credential, even after restart',
  async (_layout, withSibling) => {
    const accountPath = withSibling ? path.join(configPath, '.config', 'opencode') : configPath;
    const dataDir = withSibling ? path.join(configPath, '.local', 'share', 'opencode') : configPath;
    await fs.mkdir(accountPath, { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });
    if (withSibling) {
      const direct = createMigratedDatabase(path.join(accountPath, 'opencode.db'));
      try {
        putGoCredential(direct, 'cred_old', 'unused-inactive-fixture', 0);
      } finally {
        direct.close();
      }
    }
    const legacy = path.join(accountPath, 'auth.json');
    const legacyContents = JSON.stringify({ 'opencode-go': { type: 'api', key: 'unused-legacy-fixture' } });
    await fs.writeFile(legacy, legacyContents);
    const db = createMigratedDatabase(path.join(dataDir, 'opencode.db'));
    putGoCredential(db, 'cred_current', 'fixture-v2-current', 1);
    respond = () => ({ status: 200, body: { usage: { rolling: { percent: 12 } } } });
    const options = {
      agents: [{ provider: 'opencode', id: 'go', configPath: accountPath }],
      skipServer: true, historyEnabled: false, refreshCooldown: 0,
    };
    const tank = new AgentTank(options);
    try {
      const { body: initial } = await statusOf(tank);
      expect(requests.map(call => call.authorization)).toEqual(['Bearer fixture-v2-current']);
      expect(initial.providers[0]).toMatchObject({ status: 'ok', windows: [{ type: 'five_hour', used_percent: 12 }] });
      // OpenCode 2 logout deletes the database account, not the legacy file.
      db.prepare('DELETE FROM credential WHERE integration_id = ?').run('opencode-go');
      await tank.refreshAll();
      const { body } = await request(createRequestHandler(tank)).get('/status').expect(200);
      expect(requests.map(call => call.authorization)).toEqual(['Bearer fixture-v2-current']);
      expect(body.providers[0]).toMatchObject({
        status: 'error', error: expect.stringMatching(/not found/), windows: [], plan: null,
        raw: { auth: { state: 'unauthenticated' }, usage: null, usageUpdatedAt: null, metadata: null },
      });
      expect(body.providers[0].error).not.toContain('using cached data');
      expect(await fs.readFile(legacy, 'utf8')).toBe(legacyContents);

      const restarted = new AgentTank(options);
      try {
        const { body: restartedStatus } = await statusOf(restarted);
        expect(restartedStatus.providers[0]).toMatchObject({ status: 'error', raw: { auth: { state: 'unauthenticated' } } });
        expect(requests).toHaveLength(1);
        // A new OpenCode 2 login is picked up on the next genuine refresh.
        putGoCredential(db, 'cred_new', 'fixture-v2-new-login', 1);
        await restarted.refreshAll();
        expect(requests.map(call => call.authorization)).toEqual(['Bearer fixture-v2-current', 'Bearer fixture-v2-new-login']);
      } finally {
        restarted.stop();
      }
    } finally {
      db.close();
      tank.stop();
    }
  }
);

itIfNoSqlite('reports unavailable SQLite without making a provider request or prompting for re-login', async () => {
  await fs.writeFile(path.join(configPath, 'opencode.db'), 'database-only fixture');
  const tank = new AgentTank({
    agents: [{ provider: 'opencode', id: 'go', configPath }], skipServer: true, historyEnabled: false,
  });
  try {
    const { body } = await statusOf(tank);
    expect(body.providers[0]).toMatchObject({
      status: 'error', error: expect.stringMatching(/22\.13\+.*--experimental-sqlite/), raw: { auth: null },
    });
    expect(body.providers[0].error).not.toContain(configPath);
    expect(requests).toHaveLength(0);
  } finally {
    tank.stop();
  }
});

it('uses no persisted login when OPENCODE_DB is in-memory, unless a key was explicitly configured', async () => {
  const dataDir = path.join(configPath, 'opencode');
  await fs.mkdir(dataDir);
  await fs.writeFile(path.join(dataDir, 'auth.json'), JSON.stringify({
    'opencode-go': { type: 'api', key: 'unused-memory-legacy-fixture' },
  }));
  jest.replaceProperty(process, 'env', {
    ...process.env, XDG_DATA_HOME: configPath, OPENCODE_DB: ':memory:', OPENCODE_GO_API_KEY: '',
  });
  respond = () => ({ status: 200, body: { usage: { rolling: { percent: 5 } } } });
  const tank = new AgentTank({
    agents: ['opencode'], skipServer: true, historyEnabled: false, refreshCooldown: 0,
  });
  try {
    const { body } = await statusOf(tank);
    expect(requests.map(call => call.authorization)).toEqual([]);
    expect(body.providers[0]).toMatchObject({
      status: 'error', error: expect.stringMatching(/in-memory.*persistent.*OPENCODE_GO_API_KEY/), raw: { auth: null },
    });
    expect(body.providers[0].error).not.toContain(configPath);

    process.env.OPENCODE_GO_API_KEY = 'explicit-memory-fixture';
    await tank.refreshAll();
    expect(requests.map(call => call.authorization)).toEqual(['Bearer explicit-memory-fixture']);
    const { body: refreshed } = await request(createRequestHandler(tank)).get('/status').expect(200);
    expect(refreshed.providers[0].status).toBe('ok');
  } finally {
    tank.stop();
  }
});

it('shows a missing OpenCode Go subscription instead of asking the user to log in again', async () => {
  await fs.writeFile(path.join(configPath, 'auth.json'), JSON.stringify({
    'opencode-go': { type: 'api', key: 'fixture-zen-key' },
  }));
  respond = () => ({ status: 403, body: {
    type: 'error',
    error: { type: 'EntitlementError', message: "This workspace doesn't have OpenCode Go." },
  } });
  const tank = new AgentTank({
    agents: [{ provider: 'opencode', id: 'go', configPath }], skipServer: true, historyEnabled: false,
  });
  try {
    const { body } = await statusOf(tank);
    expect(body.providers).toMatchObject([{
      id: 'go', status: 'error', plan: null, windows: [],
      error: 'No OpenCode Go subscription in this OpenCode workspace', raw: { auth: null },
    }]);
    const page = await request(createRequestHandler(tank)).get('/').expect(200);
    // The shared refresh script legitimately carries fallback login copy for other states.
    const markup = page.text.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
    expect(markup).toContain('<span class="error-msg">No OpenCode Go subscription in this OpenCode workspace</span>');
    expect(markup).toContain('<div class="auth-notice" hidden></div>');
    expect(markup).not.toContain('Please log in via the CLI.');
  } finally {
    tank.stop();
  }
});
