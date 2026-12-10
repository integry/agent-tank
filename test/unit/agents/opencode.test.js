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
const { formatUsage } = require('../../../src/usage-formatters');
const { extractUsageMetrics } = require('../../../src/snapshot-metrics');
const { normalizeAgentSpecs } = require('../../../src/agent-config');

describe('OpenCodeAgent (OpenCode Go)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tank-opencode-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('resolveOpenCodeGoKey', () => {
    it('prefers OPENCODE_GO_API_KEY env var over auth.json', () => {
      fs.writeFileSync(
        path.join(tmpDir, 'auth.json'),
        JSON.stringify({ 'opencode-go': { type: 'api', key: 'file-secret-key' } })
      );
      const key = resolveOpenCodeGoKey({
        configPath: tmpDir,
        env: { OPENCODE_GO_API_KEY: 'env-secret-key' },
      });
      expect(key).toBe('env-secret-key');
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
          path.join(tmpDir, 'empty-global', 'opencode', 'auth.json'),
        ]);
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

      it('also resolves the sibling when configPath is <home>/.config itself', () => {
        const configHome = path.join(fakeHome, '.config');
        expect(candidateAuthPaths(configHome, isolatedEnv)).toContain(siblingAuth);
        expect(resolveOpenCodeGoKey({ configPath: configHome, env: isolatedEnv })).toBe('sibling-key');
      });

      it('adds no sibling candidate for a configPath outside a .config directory', () => {
        expect(candidateAuthPaths(tmpDir, isolatedEnv)).toEqual([
          path.join(tmpDir, 'auth.json'),
          path.join(tmpDir, 'empty-global', 'opencode', 'auth.json'),
        ]);
      });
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

    it('handles missing auth key cleanly', async () => {
      const prev = process.env.OPENCODE_GO_API_KEY;
      delete process.env.OPENCODE_GO_API_KEY;
      try {
        const agent = new OpenCodeAgent({ configPath: tmpDir });
        await agent.refresh();
        expect(agent.auth).toMatchObject({ state: 'unauthenticated' });
        expect(agent.error).toContain('OpenCode Go API key not found');
      } finally {
        if (prev !== undefined) process.env.OPENCODE_GO_API_KEY = prev;
      }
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
      expect(html).toContain('title="2026-12-25T12:00:00Z"');
      expect(html.match(/time-progress-bar/g)).toHaveLength(3);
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
