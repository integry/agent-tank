jest.mock('node-pty', () => ({ spawn: jest.fn() }), { virtual: true });

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {
  OpenCodeAgent,
  OPENCODE_GO_USAGE_URL,
  candidateAuthPaths,
  defaultHttpGet,
  formatResetsIn,
  parseOpenCodeUsagePayload,
  resolveOpenCodeGoKey,
} = require('../../../src/agents/opencode');
const { normalizeAgentStatus } = require('../../../src/usage-normalizer');
const { attachPaceEvaluation } = require('../../../src/pace-attachment');
const { formatUsage } = require('../../../src/usage-formatters');
const { extractUsageMetrics } = require('../../../src/snapshot-metrics');
const { normalizeAgentSpecs } = require('../../../src/agent-config');

const pkg = require('../../../package.json');

function loadSqlite() {
  try {
    return require('node:sqlite');
  } catch {
    return null;
  }
}
const sqlite = loadSqlite();
const itIfSqlite = sqlite ? it : it.skip;

/** An OpenCode 2 `opencode.db` holding one OpenCode Go API key. */
function writeOpenCode2Database(dir, key) {
  fs.mkdirSync(dir, { recursive: true });
  const db = new sqlite.DatabaseSync(path.join(dir, 'opencode.db'));
  db.exec(`CREATE TABLE credential (id text PRIMARY KEY, integration_id text, label text NOT NULL,
    value text NOT NULL, connector_id text, method_id text, active integer,
    time_created integer NOT NULL, time_updated integer NOT NULL)`);
  db.prepare(`INSERT INTO credential VALUES ('cred_1', 'opencode-go', 'API key', ?, NULL, NULL, NULL, ?, ?)`)
    .run(JSON.stringify({ type: 'key', key }), Date.now(), Date.now());
  db.close();
}

let tmpDir;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tank-opencode-test-'));
  jest.replaceProperty(process, 'env', {
    ...process.env,
    HOME: tmpDir,
    USERPROFILE: tmpDir,
    XDG_DATA_HOME: path.join(tmpDir, 'xdg'),
    OPENCODE_GO_API_KEY: '',
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('OpenCodeAgent (OpenCode Go)', () => {

  describe('resolveOpenCodeGoKey', () => {
    it('uses the environment key then XDG login only for the default account', () => {
      const globalDir = path.join(process.env.XDG_DATA_HOME, 'opencode');
      fs.mkdirSync(globalDir, { recursive: true });
      fs.writeFileSync(path.join(globalDir, 'auth.json'), JSON.stringify({ 'opencode-go': { key: 'default' } }));
      expect(resolveOpenCodeGoKey()).toBe('default');
      process.env.OPENCODE_GO_API_KEY = 'ambient';
      expect(resolveOpenCodeGoKey()).toBe('ambient');
      expect(resolveOpenCodeGoKey({ configPath: tmpDir })).toBeNull();
      fs.writeFileSync(path.join(tmpDir, 'auth.json'), '{');
      expect(resolveOpenCodeGoKey({ configPath: tmpDir })).toBeNull();
      delete process.env.OPENCODE_GO_API_KEY;
      expect(resolveOpenCodeGoKey({ configPath: tmpDir })).toBeNull();
    });

    it('reads opencode-go.key directly from configPath/auth.json', () => {
      fs.writeFileSync(
        path.join(tmpDir, 'auth.json'),
        JSON.stringify({ 'opencode-go': { type: 'api', key: 'go-key-123' } })
      );
      expect(resolveOpenCodeGoKey({ configPath: tmpDir, env: {} })).toBe('go-key-123');
    });

    describe('sibling data directory for an XDG config layout', () => {
      let fakeHome;
      let cfgDir;
      let siblingAuth;
      let isolatedEnv;

      beforeEach(() => {
        fakeHome = path.join(tmpDir, 'account');
        cfgDir = path.join(fakeHome, '.config', 'opencode');
        const dataDir = path.join(fakeHome, '.local', 'share', 'opencode');
        siblingAuth = path.join(dataDir, 'auth.json');
        fs.mkdirSync(cfgDir, { recursive: true });
        fs.mkdirSync(dataDir, { recursive: true });
        fs.writeFileSync(siblingAuth, JSON.stringify({ 'opencode-go': { type: 'api', key: 'sibling-key' } }));
        // Point the global fallback at an empty directory so only the sibling can match.
        isolatedEnv = { XDG_DATA_HOME: path.join(tmpDir, 'empty-global') };
      });

      it('lists <home>/.local/share/opencode/auth.json for configPath <home>/.config/opencode', () => {
        expect(candidateAuthPaths(cfgDir, isolatedEnv)).toEqual([
          path.join(cfgDir, 'auth.json'),
          siblingAuth,
        ]);
      });

      it('does not map arbitrary named configs to the same shared login', () => {
        expect(resolveOpenCodeGoKey({ configPath: path.join(fakeHome, '.config', 'work') })).toBeNull();
      });

      it('returns the sibling key for configPath <home>/.config/opencode', () => {
        expect(resolveOpenCodeGoKey({ configPath: cfgDir, env: isolatedEnv })).toBe('sibling-key');
      });

      it('prefers configPath/auth.json over the sibling data directory', () => {
        fs.writeFileSync(
          path.join(cfgDir, 'auth.json'),
          JSON.stringify({ 'opencode-go': { type: 'api', key: 'direct-key' } })
        );
        expect(resolveOpenCodeGoKey({ configPath: cfgDir, env: isolatedEnv })).toBe('direct-key');
      });

      itIfSqlite('uses a sibling database Go account over a stale direct config login', () => {
        fs.writeFileSync(path.join(cfgDir, 'auth.json'), JSON.stringify({ 'opencode-go': { key: 'stale-direct' } }));
        writeOpenCode2Database(path.dirname(siblingAuth), 'current-go-key');
        expect(resolveOpenCodeGoKey({ configPath: cfgDir, env: isolatedEnv })).toBe('current-go-key');
      });

      it('also resolves the sibling when configPath is <home>/.config itself', () => {
        const configHome = path.join(fakeHome, '.config');
        expect(candidateAuthPaths(configHome, isolatedEnv)).toContain(siblingAuth);
        expect(resolveOpenCodeGoKey({ configPath: configHome, env: isolatedEnv })).toBe('sibling-key');
      });

      it('adds no sibling candidate for a configPath outside a .config directory', () => {
        expect(candidateAuthPaths(tmpDir, isolatedEnv)).toEqual([
          path.join(tmpDir, 'auth.json'),
        ]);
      });
    });

    describe('OpenCode 2 database', () => {
      itIfSqlite('reads the default account from opencode.db in the XDG data directory', () => {
        writeOpenCode2Database(path.join(process.env.XDG_DATA_HOME, 'opencode'), 'v2-default');
        expect(resolveOpenCodeGoKey()).toBe('v2-default');
      });

      itIfSqlite('honours OPENCODE_DB for the default account only', () => {
        const dataDir = path.join(process.env.XDG_DATA_HOME, 'opencode');
        writeOpenCode2Database(path.join(tmpDir, 'elsewhere'), 'custom-db');
        fs.mkdirSync(dataDir, { recursive: true });
        const env = { XDG_DATA_HOME: process.env.XDG_DATA_HOME, OPENCODE_DB: path.join(tmpDir, 'elsewhere', 'opencode.db') };
        expect(resolveOpenCodeGoKey({ env })).toBe('custom-db');
        expect(resolveOpenCodeGoKey({ configPath: dataDir, env })).toBeNull();
      });

      itIfSqlite('reads a named account from opencode.db in its directory or sibling data directory', () => {
        writeOpenCode2Database(path.join(tmpDir, 'work'), 'v2-work');
        expect(resolveOpenCodeGoKey({ configPath: path.join(tmpDir, 'work'), env: {} })).toBe('v2-work');
        const home = path.join(tmpDir, 'personal');
        fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
        writeOpenCode2Database(path.join(home, '.local', 'share', 'opencode'), 'v2-personal');
        expect(resolveOpenCodeGoKey({ configPath: path.join(home, '.config', 'opencode'), env: {} })).toBe('v2-personal');
      });
    });

    it('does not apply the default in-memory database override to a named account', () => {
      fs.writeFileSync(path.join(tmpDir, 'auth.json'), JSON.stringify({ 'opencode-go': { key: 'named-legacy' } }));
      expect(resolveOpenCodeGoKey({ configPath: tmpDir, env: { OPENCODE_DB: ':memory:' } })).toBe('named-legacy');
    });

    it('returns null when no opencode-go key is present', () => {
      fs.writeFileSync(path.join(tmpDir, 'auth.json'), JSON.stringify({ opencode: { type: 'api', key: 'free-only' } }));
      expect(resolveOpenCodeGoKey({ configPath: tmpDir, env: { XDG_DATA_HOME: tmpDir } })).toBeNull();
    });
  });

  describe('parseOpenCodeUsagePayload', () => {
    it('parses rolling, weekly, and monthly windows from /zen/go/v1/usage', () => {
      const nowMs = Date.parse('2026-12-06T06:40:00.000Z');
      const parsed = parseOpenCodeUsagePayload({
        usage: {
          rolling: { status: 'ok', percent: 0, resetsAt: '2026-12-06T11:40:00.000Z' },
          weekly: { status: 'ok', percent: 11, resetsAt: '2026-12-07T00:00:00.000Z' },
          monthly: { status: 'ok', percent: 55, resetsAt: '2026-12-26T20:40:00.000Z' },
        },
      }, nowMs);

      expect(parsed.fiveHour).toMatchObject({
        percentUsed: 0,
        percentLeft: 100,
        resetsIn: '5h',
        resetsInSeconds: 18000,
        label: '5h limit',
      });
      expect(parsed.weekly).toMatchObject({
        percentUsed: 11,
        percentLeft: 89,
        resetsIn: '17h 20m',
        label: 'Weekly limit',
      });
      expect(parsed.monthly).toMatchObject({
        percentUsed: 55,
        percentLeft: 45,
        resetsIn: '20d 14h',
        label: 'Monthly limit',
      });
    });

    it('does not round almost exhausted usage to 100%', () => {
      const { fiveHour, weekly } = parseOpenCodeUsagePayload({
        usage: { rolling: { percent: 99.999 }, weekly: { percent: 100 } },
      });
      expect(fiveHour).toMatchObject({ percentUsed: 99.99, percentLeft: 0.01 });
      expect(weekly).toMatchObject({ percentUsed: 100, percentLeft: 0 });
    });

    it('discards invalid reset timestamps', () => {
      const { weekly } = parseOpenCodeUsagePayload({ usage: { weekly: { percent: 5, resetsAt: 'bad-date' } } });
      expect(weekly).toMatchObject({ resetsAt: null, resetsIn: null, resetsInSeconds: null });
    });

    it('throws when usage object is missing', () => {
      expect(() => parseOpenCodeUsagePayload({})).toThrow(/missing usage object/i);
    });
  });

  describe('formatResetsIn', () => {
    it('formats sub-minute, minute, hour, and day durations', () => {
      const now = Date.parse('2026-12-06T00:00:00.000Z');
      expect(formatResetsIn('2026-12-06T00:00:30.000Z', now)).toBe('<1m');
      expect(formatResetsIn('2026-12-06T00:45:00.000Z', now)).toBe('45m');
      expect(formatResetsIn('2026-12-06T03:15:00.000Z', now)).toBe('3h 15m');
      expect(formatResetsIn('2026-12-08T05:00:00.000Z', now)).toBe('2d 5h');
    });
  });

  describe('OpenCodeAgent.refresh', () => {
    it('fetches usage with bearer auth without exposing the key and updates status', async () => {
      const secretKey = 'oc-go-secret-token-xyz';
      fs.writeFileSync(
        path.join(tmpDir, 'auth.json'),
        JSON.stringify({ 'opencode-go': { type: 'api', key: secretKey } })
      );

      let capturedUrl = null;
      let capturedAuth = null;
      const agent = new OpenCodeAgent({
        configPath: tmpDir,
        httpGet: async (url, headers) => {
          capturedUrl = url;
          capturedAuth = headers.Authorization;
          return {
            statusCode: 200,
            body: JSON.stringify({
              usage: {
                rolling: { status: 'ok', percent: 12, resetsAt: '2026-12-06T11:40:00.000Z' },
                weekly: { status: 'ok', percent: 34, resetsAt: '2026-12-07T00:00:00.000Z' },
                monthly: { status: 'ok', percent: 56, resetsAt: '2026-12-26T20:38:27.000Z' },
              },
            }),
          };
        },
      });

      await agent.refresh();
      expect(capturedUrl).toBe(OPENCODE_GO_USAGE_URL);
      expect(capturedAuth).toBe(`Bearer ${secretKey}`);
      expect(agent.error).toBeNull();
      expect(agent.metadata).toEqual({ plan: 'go' });
      expect(agent.usage.fiveHour.percentUsed).toBe(12);
      expect(agent.usage.weekly.percentUsed).toBe(34);
      expect(agent.usage.monthly.percentUsed).toBe(56);

      const normalized = normalizeAgentStatus({ ...agent.getStatus(), provider: 'opencode', id: 'opencode' });
      expect(normalized.provider).toBe('opencode');
      expect(normalized.plan).toBe('go');
      expect(normalized.windows.map(w => w.type)).toEqual(['five_hour', 'weekly', 'monthly']);

      const metrics = extractUsageMetrics('opencode', agent.usage);
      expect(metrics.map(m => m.key)).toEqual(['fiveHour', 'weekly', 'monthly']);
    });

    it('handles HTTP 401 cleanly without leaking the token', async () => {
      const secretKey = 'oc-go-secret-token-401';
      fs.writeFileSync(
        path.join(tmpDir, 'auth.json'),
        JSON.stringify({ 'opencode-go': { type: 'api', key: secretKey } })
      );
      const agent = new OpenCodeAgent({
        configPath: tmpDir,
        httpGet: async () => ({ statusCode: 401, body: 'Unauthorized' }),
      });

      await agent.refresh();
      expect(agent.auth).toMatchObject({ state: 'unauthenticated' });
      expect(agent.error).toContain('HTTP 401');
      expect(agent.error).not.toContain(secretKey);
    });

    it('reports a workspace without an OpenCode Go subscription, not a login failure', async () => {
      fs.writeFileSync(path.join(tmpDir, 'auth.json'), JSON.stringify({ 'opencode-go': { type: 'api', key: 'zen-key' } }));
      const entitlement = {
        statusCode: 403,
        body: JSON.stringify({
          type: 'error',
          error: { type: 'EntitlementError', message: "This workspace doesn't have OpenCode Go. Subscribe at https://opencode.ai/console/wrk_secret/go" },
          metadata: { workspace: 'wrk_secret', reason: 'none' },
        }),
      };
      const httpGet = jest.fn()
        .mockResolvedValueOnce(entitlement)
        .mockResolvedValueOnce({ statusCode: 200, body: '{"usage":{"weekly":{"percent":7}}}' })
        .mockResolvedValueOnce(entitlement);
      const agent = new OpenCodeAgent({ configPath: tmpDir, httpGet });

      await agent.refresh();
      expect(agent.error).toBe('No OpenCode Go subscription in this OpenCode workspace');
      expect(agent.auth).toBeNull();
      expect(agent.error).not.toContain('zen-key');
      expect(normalizeAgentStatus({ ...agent.getStatus(), provider: 'opencode', id: 'opencode' }).plan).toBeNull();

      await agent.refresh();
      await agent.refresh();
      expect(agent.error).toBe('No OpenCode Go subscription in this OpenCode workspace — using cached data');
      expect(agent.usage.weekly.percentUsed).toBe(7);
    });

    it('retains the same credential’s usage on transient errors but clears it on a switch or disappearance', async () => {
      const file = path.join(tmpDir, 'auth.json');
      const setKey = key => fs.writeFileSync(file, JSON.stringify({ 'opencode-go': { key } }));
      const httpGet = jest.fn()
        .mockResolvedValueOnce({ statusCode: 200, body: '{"usage":{"weekly":{"percent":7}}}' })
        .mockResolvedValueOnce({ statusCode: 503, body: '' })
        .mockResolvedValueOnce({ statusCode: 403, body: JSON.stringify({
          error: { type: 'EntitlementError', message: "This workspace doesn't have OpenCode Go" }
        }) })
        .mockResolvedValueOnce({ statusCode: 200, body: '{"usage":{"weekly":{"percent":29}}}' });
      const agent = new OpenCodeAgent({ configPath: tmpDir, httpGet });

      setKey('account-a');
      await agent.refresh();
      const lastUsage = agent.usageUpdatedAt;
      await agent.refresh();
      expect(agent.usage.weekly.percentUsed).toBe(7);
      expect(agent.usageUpdatedAt).toBe(lastUsage);
      expect(agent.error).toContain('using cached data');

      setKey('account-b');
      await agent.refresh();
      expect(httpGet.mock.calls[2][1].Authorization).toBe('Bearer account-b');
      expect(agent.getStatus()).toMatchObject({ usage: null, usageUpdatedAt: null, metadata: null, auth: null });
      expect(agent.error).toBe('No OpenCode Go subscription in this OpenCode workspace');
      await agent.refresh();
      expect(agent.usage.weekly.percentUsed).toBe(29);

      fs.unlinkSync(file);
      await agent.refresh();
      expect(agent.getStatus()).toMatchObject({ usage: null, usageUpdatedAt: null, metadata: null });
      expect(agent.error).not.toContain('using cached data');
      expect(httpGet).toHaveBeenCalledTimes(4);
    });

    itIfSqlite('clears cached quotas and does not send an alternate key when the local database cannot be read', async () => {
      writeOpenCode2Database(tmpDir, 'current-db-fixture');
      fs.writeFileSync(path.join(tmpDir, 'auth.json'), JSON.stringify({ 'opencode-go': { key: 'old-json-fixture' } }));
      const httpGet = jest.fn().mockResolvedValue({ statusCode: 200, body: '{"usage":{"weekly":{"percent":7}}}' });
      const agent = new OpenCodeAgent({ configPath: tmpDir, httpGet });
      await agent.refresh();
      expect(agent.usage.weekly.percentUsed).toBe(7);
      fs.writeFileSync(path.join(tmpDir, 'opencode.db'), 'unreadable database fixture');
      await agent.refresh();
      expect(httpGet).toHaveBeenCalledTimes(1);
      expect(agent.getStatus()).toMatchObject({ usage: null, usageUpdatedAt: null, metadata: null, auth: null });
      expect(agent.error).toMatch(/Cannot read the OpenCode login database/);
    });

    it('still treats any other HTTP 403 as a rejected login', async () => {
      fs.writeFileSync(path.join(tmpDir, 'auth.json'), JSON.stringify({ 'opencode-go': { type: 'api', key: 'k' } }));
      const agent = new OpenCodeAgent({
        configPath: tmpDir,
        httpGet: async () => ({ statusCode: 403, body: '<html>Forbidden</html>' }),
      });
      await agent.refresh();
      expect(agent.error).toBe('OpenCode Go authentication failed (HTTP 403)');
      expect(agent.auth).toMatchObject({ state: 'unauthenticated' });
    });

    it('tells the user how to log in when the key is missing or rejected', async () => {
      const missing = new OpenCodeAgent({ configPath: tmpDir, httpGet: jest.fn() });
      await missing.refresh();
      expect(missing.auth.action).toBe('Run `opencode auth login` and choose OpenCode Go.');

      fs.writeFileSync(path.join(tmpDir, 'auth.json'), JSON.stringify({ 'opencode-go': { type: 'api', key: 'k' } }));
      const rejected = new OpenCodeAgent({ configPath: tmpDir, httpGet: async () => ({ statusCode: 401, body: '' }) });
      await rejected.refresh();
      expect(rejected.auth.action).toBe('Run `opencode auth login` and choose OpenCode Go.');
    });

    it('identifies itself with the installed Agent Tank version', async () => {
      fs.writeFileSync(path.join(tmpDir, 'auth.json'), JSON.stringify({ 'opencode-go': { type: 'api', key: 'k' } }));
      const httpGet = jest.fn(async () => ({ statusCode: 200, body: '{"usage":{"weekly":{"percent":1}}}' }));
      await new OpenCodeAgent({ configPath: tmpDir, httpGet }).refresh();
      expect(httpGet.mock.calls[0][1]['User-Agent']).toBe(`agent-tank/${pkg.version}`);
    });

    it('uses each configured key, without falling back when another account is missing', async () => {
      process.env.OPENCODE_GO_API_KEY = 'ambient';
      const httpGet = jest.fn(async () => ({ statusCode: 200, body: '{"usage":{"weekly":{"percent":1}}}' }));
      for (const id of ['work', 'personal']) {
        const configPath = path.join(tmpDir, id);
        fs.mkdirSync(configPath);
        fs.writeFileSync(path.join(configPath, 'auth.json'), JSON.stringify({ 'opencode-go': { key: id } }));
        await new OpenCodeAgent({ configPath, httpGet }).refresh();
      }
      const missing = new OpenCodeAgent({ configPath: tmpDir, httpGet });
      await missing.refresh();
      expect(missing.auth).toMatchObject({ state: 'unauthenticated' });
      expect(missing.error).toContain('OpenCode Go API key not found');
      expect(httpGet.mock.calls.map(([, headers]) => headers.Authorization)).toEqual(['Bearer work', 'Bearer personal']);
    });

    it('accepts opencode in normalizeAgentSpecs', () => {
      const [spec] = normalizeAgentSpecs([{ provider: 'opencode', id: 'opencode', configPath: tmpDir }]);
      expect(spec.provider).toBe('opencode');
      expect(spec.id).toBe('opencode');
    });
  });
  describe('dashboard rendering', () => {
    const nowMs = Date.parse('2026-12-10T12:00:00Z');
    const usage = parseOpenCodeUsagePayload({
      usage: {
        rolling: { percent: 42, resetsAt: '2026-12-10T14:30:00Z' },
        weekly: { percent: 10, resetsAt: '2026-12-13T12:00:00Z' },
        monthly: { percent: 75.5, resetsAt: '2026-12-25T12:00:00Z' },
      },
    }, nowMs);

    it('renders all three quota windows instead of the empty-data fallback', () => {
      const html = formatUsage('opencode', usage, { agentId: 'opencode' });

      expect(html).not.toContain('No usage data');
      expect(html).toContain('data-metric-id="opencode-5h"');
      expect(html).toContain('data-metric-id="opencode-weekly"');
      expect(html).toContain('data-metric-id="opencode-monthly"');
      expect(html).toContain('<span class="usage-percent">42</span>');
      expect(html).toContain('<span class="usage-percent">10</span>');
      expect(html).toContain('<span class="usage-percent">75.5</span>');
    });

    it('renders reset information for each window', () => {
      const html = formatUsage('opencode', usage, { agentId: 'opencode' });

      expect(html).toContain('2h 30m');
      expect(html).toContain('3d');
      expect(html).toContain('15d');
      expect(html).toContain('title="2026-12-25T12:00:00.000Z"');
      expect(html.match(/time-progress-bar/g)).toHaveLength(3);
    });

    it('renders the attached pace evaluation when usage outpaces the cycle', () => {
      const data = { weekly: { percentUsed: 75, resetsIn: '6d', resetsInSeconds: 6 * 86400 } };
      attachPaceEvaluation('opencode', data);
      expect(formatUsage('opencode', data)).toContain('pace-warning');
    });

    it('keeps the pace warning on dashboard refresh and clears it when the pace falls', () => {
      const { autoRefreshScript } = require('../../../src/client-auto-refresh');
      const value = { insertAdjacentHTML: jest.fn() };
      const wrapper = { style: {}, querySelector: sel => sel === '.usage-value' ? value : null };
      const row = {
        dataset: {}, classList: { remove() {}, add() {} }, querySelector: () => null,
        closest: () => ({ querySelector: () => wrapper }),
      };
      const dashboard = {
        document: { querySelector: sel => sel.startsWith('.usage-item') ? row : null },
        autoRefreshConfig: {}, console: { log() {}, warn() {}, error() {} },
        fetch: async () => ({ ok: true, json: async () => ({ autoRefresh: { enabled: false } }) }),
      };
      require('node:vm').runInNewContext(autoRefreshScript, dashboard);
      for (const percentUsed of [75, 1]) {
        const data = { weekly: { percentUsed, resetsIn: '6d', resetsInSeconds: 6 * 86400 } };
        attachPaceEvaluation('opencode', data);
        dashboard.updateMetricDOM(dashboard.extractOpenCodeMetrics(data)[0]);
      }
      expect(value.textContent).toBe('6d');
      expect(value.insertAdjacentHTML).toHaveBeenCalledTimes(1);
      expect(value.insertAdjacentHTML).toHaveBeenCalledWith('beforeend', expect.stringContaining('pace-warning'));
    });

    it('scopes metric ids to the configured account id', () => {
      const html = formatUsage('opencode', usage, { agentId: 'work-go' });
      expect(html).toContain('data-metric-id="work-go-monthly"');
      expect(html).not.toContain('data-metric-id="opencode-monthly"');
    });

    it('renders only the windows present in the response', () => {
      const html = formatUsage('opencode', { monthly: usage.monthly }, { agentId: 'opencode' });
      expect(html).toContain('Monthly');
      expect(html).not.toContain('5h limit');
      expect(html).not.toContain('data-metric-id="opencode-weekly"');
    });
  });
});

describe('defaultHttpGet', () => {
  let server;
  let baseUrl;
  let handler;
  let sockets;

  beforeEach(async () => {
    sockets = new Set();
    server = http.createServer((req, res) => handler(req, res));
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}/usage`;
  });

  afterEach(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  });

  it('resolves with status code and full body for a complete response', async () => {
    handler = (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    };

    const result = await defaultHttpGet(baseUrl, { Accept: 'application/json' }, 2000);

    expect(result).toEqual({ statusCode: 200, body: '{"ok":true}' });
  });

  it('rejects when the connection closes short of Content-Length', async () => {
    handler = (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '100' });
      res.write('{"usage":', () => res.socket.destroy());
    };

    await expect(defaultHttpGet(baseUrl, {}, 2000)).rejects.toThrow();
  });

  it('rejects when a chunked response is closed before its terminating chunk', async () => {
    handler = (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"usage":', () => res.socket.destroy());
    };

    await expect(defaultHttpGet(baseUrl, {}, 2000)).rejects.toThrow();
  });

  it('lets OpenCodeAgent.refresh() settle with an error on a truncated response', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-trunc-'));
    try {
      fs.writeFileSync(
        path.join(tmp, 'auth.json'),
        JSON.stringify({ 'opencode-go': { type: 'api', key: 'oc-go-trunc-key' } })
      );
      handler = (req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '100' });
        res.write('{"usage":', () => res.socket.destroy());
      };
      const agent = new OpenCodeAgent({ configPath: tmp, usageUrl: baseUrl });

      await agent.refresh();

      expect(agent.isRefreshing).toBe(false);
      expect(agent.error).toBe('OpenCode Go usage response ended before completion');
      expect(agent.usage).toBeNull();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
