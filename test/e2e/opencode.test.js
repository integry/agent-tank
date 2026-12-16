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
      error: 'No OpenCode Go subscription in this OpenCode workspace',
    }]);
    const page = await request(createRequestHandler(tank)).get('/').expect(200);
    expect(page.text).toContain('No OpenCode Go subscription in this OpenCode workspace');
    expect(page.text).not.toContain('Please log in via the CLI.');
  } finally {
    tank.stop();
  }
});
