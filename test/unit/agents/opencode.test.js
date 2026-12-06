const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  OpenCodeAgent,
  OPENCODE_GO_USAGE_URL,
  candidateAuthPaths,
  formatResetsIn,
  parseOpenCodeUsagePayload,
  resolveOpenCodeGoKey,
} = require('../../../src/agents/opencode');
const { normalizeAgentStatus } = require('../../../src/usage-normalizer');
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

    it('resolves sibling .local/share/opencode/auth.json when configPath points to .config/opencode', () => {
      const fakeHome = path.join(tmpDir, 'home');
      const cfgDir = path.join(fakeHome, '.config', 'opencode');
      const dataDir = path.join(fakeHome, '.local', 'share', 'opencode');
      fs.mkdirSync(cfgDir, { recursive: true });
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(
        path.join(dataDir, 'auth.json'),
        JSON.stringify({ 'opencode-go': { type: 'api', key: 'sibling-key' } })
      );

      const candidates = candidateAuthPaths(cfgDir, { XDG_DATA_HOME: path.join(tmpDir, 'empty') });
      expect(candidates.some(p => p.endsWith(path.join('opencode', 'auth.json')))).toBe(true);
      expect(resolveOpenCodeGoKey({ configPath: path.join(fakeHome, '.config'), env: {} })).toBe('sibling-key');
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
});
