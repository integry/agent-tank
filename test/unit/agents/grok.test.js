const fs = require('node:fs/promises');
const http = require('node:http');
const { once } = require('node:events');
const os = require('node:os');
const path = require('node:path');
const { GrokAgent } = require('../../../src/agents/grok');
const { normalizeAgentStatus } = require('../../../src/usage-normalizer');
const { extractUsageMetrics } = require('../../../src/snapshot-metrics');
const { formatUsage } = require('../../../src/usage-formatters');
const { attachPaceEvaluation } = require('../../../src/pace-attachment');

const nativeFetch = global.fetch;
const scope = 'https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828';
const other = 'https://auth.x.ai::other';
const legacy = 'https://accounts.x.ai/sign-in';
const entry = { key: 'private-access', refresh_token: 'private-refresh', user_id: 'user' };
const end = new Date(Date.now() + 86400000).toISOString();
let agent;
let request;
let runtimeDir;

function writeAuth(auth) {
  return fs.writeFile(agent.authPath, JSON.stringify(auth));
}

function respond(config) {
  request.mockResolvedValue({ ok: true, json: async () => ({ config, subscription_tier: 'SuperGrok Heavy' }) });
}

beforeEach(async () => {
  runtimeDir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'grok-runtime-test-')), 'runtime');
  agent = new GrokAgent({ configPath: await fs.mkdtemp(path.join(os.tmpdir(), 'grok-test-')), runtimeDir });
  request = jest.spyOn(global, 'fetch');
  await writeAuth({ [other]: { ...entry, key: 'alternate' }, [scope]: entry });
});

afterEach(async () => {
  jest.restoreAllMocks();
  await fs.rm(agent.configPath, { recursive: true, force: true });
  await fs.rm(path.dirname(runtimeDir), { recursive: true, force: true });
});

test.each([
  ['weekly', 'Weekly', 42.5, { creditUsagePercent: 42.5, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end }, used: { val: 0 }, monthlyLimit: { val: 100 } }],
  ['weekly', 'Weekly', 99.99, { creditUsagePercent: 99.999, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end } }],
  ['monthly', 'Monthly', 100, { creditUsagePercent: 105, currentPeriod: { type: 'USAGE_PERIOD_TYPE_MONTHLY', end } }],
  ['monthly', 'Monthly', 33.33, { used: { val: 1 }, monthlyLimit: { val: 3 }, billingPeriodEnd: end }],
])('collects and displays %s usage (%s, %s%%)', async (cycle, label, percentUsed, config) => {
  respond(config);
  await agent.refresh();
  expect(agent.error).toBeNull();
  expect(request).toHaveBeenCalledWith('https://cli-chat-proxy.grok.com/v1/billing?format=credits', expect.objectContaining({
    method: 'GET',
    headers: {
      Authorization: 'Bearer private-access', 'X-XAI-Token-Auth': 'xai-grok-cli', 'x-userid': 'user',
      'x-grok-client-version': '1.0.92', 'x-grok-client-mode': 'cli', Accept: 'application/json',
    },
  }));
  attachPaceEvaluation('grok', agent.usage);
  expect(normalizeAgentStatus(agent)).toMatchObject({
    plan: 'supergrok heavy', windows: [{ type: cycle, label, used_percent: percentUsed, resets_at: end, pace: expect.any(Object) }],
  });
  expect(extractUsageMetrics('grok', agent.usage)).toMatchObject([{ key: cycle, cycle, label, percentUsed }]);
  expect(formatUsage('grok', agent.usage)).toContain(`data-percent="${percentUsed}"`);
  expect(JSON.stringify(agent.usage)).not.toMatch(/private-/);
});

test('keeps weekly usage without a reset or pace when only the monthly deadline is available', async () => {
  respond({
    currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY' },
    creditUsagePercent: 42.5,
    billingPeriodEnd: new Date(Date.now() + 20 * 86400000).toISOString(),
  });
  await agent.refresh();
  attachPaceEvaluation('grok', agent.usage);
  expect(agent.usage.weekly).toMatchObject({
    percentUsed: 42.5, resetsAt: null, resetsIn: null, resetsInSeconds: null,
  });
  expect(agent.usage.weekly).not.toHaveProperty('paceEval');
});

test('preserves cached weekly usage when only a monthly limit is available', async () => {
  const currentPeriod = { type: 'USAGE_PERIOD_TYPE_WEEKLY', end };
  respond({ currentPeriod, creditUsagePercent: 42 });
  await agent.refresh();
  const cached = agent.usage;
  expect(cached.weekly.percentUsed).toBe(42);

  respond({ currentPeriod, used: { val: 25 }, monthlyLimit: { val: 100 } });
  await agent.refresh();
  expect(agent.error).toBe('Missing Grok billing usage percentage.');
  expect(agent.usage).toBe(cached);
});

test.each([other, legacy])('finds valid credentials in %s', async fallback => {
  await writeAuth({ [scope]: { key: ' ' }, [fallback]: entry });
  respond({ creditUsagePercent: 0, currentPeriod: { type: 'USAGE_PERIOD_TYPE_MONTHLY' } });
  await agent.refresh();
  expect(agent.usage.monthly).toMatchObject({ percentUsed: 0, resetsAt: null });
});

test('reports a missing auth file', async () => {
  await fs.unlink(agent.authPath);
  await expect(agent.runCommand()).rejects.toThrow(/missing.*auth.json.*grok login/i);
  expect(request).not.toHaveBeenCalled();
});

test('reports empty OAuth credentials', async () => {
  await writeAuth({ [scope]: { ...entry, user_id: '' } });
  await expect(agent.runCommand()).rejects.toThrow('Missing Grok OAuth credentials. Run grok login.');
  expect(request).not.toHaveBeenCalled();
});

test.each([401, 403, 503])('reports HTTP %i without exposing secrets', async status => {
  request.mockResolvedValue({ ok: false, status, statusText: entry.key, text: async () => entry.refresh_token });
  await agent.refresh();
  expect(agent.error).toContain(`HTTP ${status}`);
  if (status < 500) expect(agent.error).toContain('grok login');
  expect(agent.error).not.toMatch(/private-/);
});

test('reports HTTP 302 without requesting the redirect destination', async () => {
  const paths = [];
  const server = http.createServer((req, res) => {
    paths.push(req.url);
    if (req.url === '/billing') res.writeHead(302, { Location: '/destination' });
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const billingUrl = `http://127.0.0.1:${server.address().port}/billing`;
    request.mockImplementation((_url, options) => nativeFetch(billingUrl, options));
    await agent.refresh();
    expect(agent.error).toBe('Grok billing request failed (HTTP 302).');
    expect(paths).toEqual(['/billing']);
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
});

test('sanitizes network errors', async () => {
  request.mockRejectedValue(new Error(entry.key));
  await expect(agent.runCommand()).rejects.toThrow('Grok billing network request failed.');
});

test('uses the actual calendar month for pace evaluation', async () => {
  const duration = 31 * 86400;
  const start = new Date(Date.parse(end) - duration * 1000).toISOString();
  respond({ creditUsagePercent: 50, currentPeriod: { type: 'USAGE_PERIOD_TYPE_MONTHLY', start, end } });
  await agent.refresh();
  expect(agent.usage.monthly.cycleDurationSeconds).toBe(duration);
  attachPaceEvaluation('grok', agent.usage);
  expect(agent.usage.monthly.paceEval.expectedPercent).toBeCloseTo(100 * 30 / 31, 1);
});

test('preserves cached usage after an unreadable billing response', async () => {
  respond({ creditUsagePercent: 0, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY' } });
  await agent.refresh();
  const cached = agent.usage;
  request.mockResolvedValue({ ok: true, json: async () => { throw new Error(entry.key); } });
  await agent.refresh();
  expect(agent.error).toBe('Cannot read Grok billing response.');
  expect(agent.usage).toBe(cached);
});

// Mirrors the non-secret fields a real `grok login` session holds. Grok 2.0.21
// reports "Not signed in" unless oidc_issuer and create_time are staged too.
const stagedUnified = {
  key: 'synthetic-session', auth_mode: 'oidc', expires_at: '2099-01-01T00:00:00Z',
  user_id: 'synthetic-user', oidc_issuer: 'https://issuer.example',
  create_time: '2026-01-01T00:00:00Z',
};
const unified = { ...stagedUnified, api_origin: 'https://api.example' };
const expired = { ...entry, expires_at: '2020-01-01T00:00:00Z' };

test.each([
  ['weekly', { 'cursor::session': unified }],
  ['monthly', { 'cursor::session': unified, [scope]: expired }],
])('reads %s unified CLI usage in a private, account-specific home', async (period, auth) => {
  await writeAuth(auth);
  request.mockRejectedValue(new Error('unexpected HTTP call'));
  let captured;
  const execFile = jest.fn(async (command, args, options) => {
    const target = path.join(options.env.HOME, '.grok', 'auth.json');
    captured = { command, args, options, auth: JSON.parse(await fs.readFile(target, 'utf8')) };
    await fs.writeFile(target, '{}');
    return { stdout: JSON.stringify({ status: 'ok', period, plan: 'Ultra', usedPercent: 12.75, resetsAt: end }) };
  });
  const reader = new GrokAgent({ configPath: agent.configPath, runtimeDir, execFile });
  await reader.refresh();
  expect(reader.error).toBeNull();
  expect(request).not.toHaveBeenCalled();
  expect(execFile).toHaveBeenCalledTimes(1);
  const { command, args, options } = captured;
  expect(command).toBe('grok');
  expect(args).toEqual(['usage', '--json', '--leader-socket', path.join(options.env.HOME, 'leader.sock')]);
  expect(options.env.GROK_AGENT_HOST_RUNTIME_DIR).toBe(runtimeDir);
  expect(options.env.XAI_API_KEY).toBeUndefined();
  expect(JSON.stringify(options)).not.toContain(unified.key);
  expect(captured.auth).toEqual({ 'cursor::session': stagedUnified });
  expect(captured.auth['cursor::session']).not.toHaveProperty('api_origin');
  expect(JSON.parse(await fs.readFile(agent.authPath, 'utf8'))).toEqual(auth);
  await expect(fs.stat(options.env.HOME)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(normalizeAgentStatus(reader)).toMatchObject({
    plan: 'ultra', windows: [{ type: period, used_percent: 12.75, resets_at: end }],
  });
});

test('never switches accounts after a billing rejection or uses an expired scope over an active one', async () => {
  await writeAuth({ [scope]: expired, [other]: { ...entry, key: 'current' }, 'cursor::session': unified });
  request.mockResolvedValue({ ok: false, status: 401 });
  const execFile = jest.fn();
  const reader = new GrokAgent({ configPath: agent.configPath, runtimeDir, execFile });
  await reader.refresh();
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0][1].headers.Authorization).toBe('Bearer current');
  expect(execFile).not.toHaveBeenCalled();
  expect(reader.error).toContain('HTTP 401');
});

test('a CLI failure keeps the last capture, cleans up and cannot echo private output', async () => {
  await writeAuth({ 'cursor::session': unified });
  const execFile = jest.fn()
    .mockResolvedValueOnce({ stdout: JSON.stringify({ status: 'ok', period: 'weekly', usedPercent: 0 }) })
    .mockRejectedValueOnce(new Error(unified.key))
    .mockResolvedValueOnce({ stdout: unified.key })
    .mockResolvedValueOnce({ stdout: JSON.stringify({ status: 'ok', period: 'monthly', usedPercent: null }) });
  const reader = new GrokAgent({ configPath: agent.configPath, runtimeDir, execFile });
  await reader.refresh();
  expect(reader.usage.weekly.percentUsed).toBe(0);
  const first = reader.usage;
  for (let attempt = 1; attempt <= 3; attempt++) {
    await reader.refresh();
    expect(reader.error).toMatch(/Grok/);
    expect(reader.usage).toBe(first);
    expect(JSON.stringify(reader.getStatus())).not.toContain(unified.key);
    await expect(fs.stat(execFile.mock.calls[attempt][2].env.HOME)).rejects.toMatchObject({ code: 'ENOENT' });
  }
  expect(request).not.toHaveBeenCalled();
});

test('every unified check reuses one persistent runtime outside the disposable home', async () => {
  // Grok unpacks a ~390 MB background service into its runtime folder. A fresh
  // folder per check repeats that unpack and fails on a nearly full disk.
  await writeAuth({ 'cursor::session': unified });
  const homes = [];
  const execFile = jest.fn(async (_command, _args, options) => {
    homes.push(options.env.HOME);
    expect(options.env.GROK_AGENT_HOST_RUNTIME_DIR).toBe(runtimeDir);
    expect((await fs.stat(runtimeDir)).mode & 0o777).toBe(0o700);
    await fs.writeFile(path.join(runtimeDir, '.unpacked'), '');
    return { stdout: JSON.stringify({ status: 'ok', period: 'weekly', usedPercent: 5 }) };
  });
  const reader = new GrokAgent({ configPath: agent.configPath, runtimeDir, execFile });
  await reader.refresh();
  await reader.refresh();
  expect(reader.error).toBeNull();
  expect(execFile).toHaveBeenCalledTimes(2);
  expect(homes[0]).not.toBe(homes[1]);
  for (const home of homes) await expect(fs.stat(home)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(fs.stat(path.join(runtimeDir, '.unpacked'))).resolves.toBeTruthy();
});

test('defaults the shared runtime to the Agent Tank data folder', () => {
  const reader = new GrokAgent({ configPath: agent.configPath });
  expect(reader.runtimeDir).toBe(path.join(os.homedir(), '.agent-tank', 'grok-runtime'));
});

const posixScratch = process.getuid ? describe : describe.skip;
posixScratch('leftover temporary homes', () => {
  // Grok's background service outlives a killed `grok` for a moment and can
  // write files back into a home Agent Tank already deleted.
  let tempDir, scratch;
  beforeEach(async () => {
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'grok-sweep-test-')));
    scratch = path.join(tempDir, 'at-g-' + process.getuid());
    await writeAuth({ 'cursor::session': unified });
  });
  afterEach(() => fs.rm(tempDir, { recursive: true, force: true }));

  const ok = { stdout: JSON.stringify({ status: 'ok', period: 'weekly', usedPercent: 1 }) };
  const homes = () => fs.readdir(scratch).then(names => names.filter(name => name.startsWith('g-')).sort());
  const createReader = (execFile, base = tempDir) =>
    new GrokAgent({ configPath: agent.configPath, runtimeDir, tempDir: base, execFile });
  const marked = (name) => fs.writeFile(path.join(scratch, '.' + name), '', { mode: 0o600 });

  test('names each home after the Agent Tank process that owns it', async () => {
    const execFile = jest.fn(async (_command, _args, options) => {
      expect(path.dirname(options.env.HOME)).toBe(scratch);
      expect((await fs.lstat(scratch)).mode & 0o777).toBe(0o700);
      expect(path.basename(options.env.HOME)).toMatch(new RegExp(`^g-${process.pid}-`));
      return ok;
    });
    const reader = createReader(execFile);
    await reader.refresh();
    expect(reader.error).toBeNull();
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  test('removes marked homes of exited processes but keeps live, unmarked and legacy data', async () => {
    const reader = createReader(jest.fn(async () => ok));
    await reader.refresh(); // Creates the scratch root and its own marker.
    expect(reader.error).toBeNull();

    const dead = 'g-999999999-abc123';
    const live = `g-${process.ppid}-def456`;
    const unmarked = 'g-999999999-fed123';
    const linked = 'g-999999999-linkxx';
    const fakeMark = 'g-999999999-sym123';
    const legacy = path.join(tempDir, 'tank-grok-999999999-user-backup');
    await fs.mkdir(path.join(scratch, dead, '.grok', 'agent-host'), { recursive: true });
    await fs.writeFile(path.join(scratch, dead, '.grok', 'agent-host', 'data.sqlite'), '');
    await fs.mkdir(path.join(scratch, live));
    await fs.mkdir(path.join(scratch, unmarked));
    await fs.mkdir(path.join(scratch, fakeMark));
    await fs.mkdir(legacy);
    await fs.writeFile(path.join(legacy, 'keep'), 'unrelated same-user file');
    for (const name of [dead, live, linked]) await marked(name);
    await fs.symlink(agent.configPath, path.join(scratch, linked));
    await fs.symlink(path.join(scratch, '.' + dead), path.join(scratch, '.' + fakeMark));

    await reader.refresh();
    expect(reader.error).toBeNull();
    expect(await homes()).toEqual([live, unmarked, linked, fakeMark].sort());
    await expect(fs.readFile(path.join(legacy, 'keep'), 'utf8')).resolves.toBe('unrelated same-user file');
    await expect(fs.stat(path.join(agent.configPath, 'auth.json'))).resolves.toBeTruthy();
  });

  test('an incomplete private root does not block a probe or get adopted', async () => {
    await fs.mkdir(scratch, { mode: 0o700 });
    const original = await fs.lstat(scratch);
    const execFile = jest.fn(async (_command, _args, options) => {
      expect(path.dirname(options.env.HOME)).toBe(tempDir);
      expect((await fs.lstat(options.env.HOME)).mode & 0o777).toBe(0o700);
      expect(await fs.readdir(scratch)).toEqual([]);
      return ok;
    });
    const reader = createReader(execFile);
    await reader.refresh();
    expect(reader.error).toBeNull();
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(await fs.readdir(tempDir)).toEqual([path.basename(scratch)]);
    const after = await fs.lstat(scratch);
    expect(after.ino).toBe(original.ino);
    expect(after.mode).toBe(original.mode);
    expect(await fs.readdir(scratch)).toEqual([]);
  });

  test.each(['symlink', 'file', 'unmarked directory', 'shared mode'])(
    'does not stage or change an unsafe scratch root (%s)', async (kind) => {
      const ownedElsewhere = path.join(tempDir, 'unrelated');
      await fs.mkdir(ownedElsewhere, { mode: 0o700 });
      const unrelatedFile = path.join(ownedElsewhere, 'keep');
      await fs.writeFile(unrelatedFile, 'untouched');
      if (kind === 'symlink') await fs.symlink(ownedElsewhere, scratch);
      else if (kind === 'file') await fs.writeFile(scratch, 'unrelated file');
      else {
        await fs.mkdir(scratch, { mode: 0o700 });
        if (kind === 'unmarked directory') {
          await fs.writeFile(path.join(scratch, 'keep'), 'unrelated contents');
        }
        if (kind === 'shared mode') {
          await fs.writeFile(path.join(scratch, '.agent-tank-grok-v1'), '', { mode: 0o600 });
          await fs.chmod(scratch, 0o755);
        }
      }
      const before = await fs.lstat(scratch);
      const execFile = jest.fn(async () => ok);
      const reader = createReader(execFile);
      await reader.refresh();
      expect(reader.error).toMatch(/Grok CLI usage failed/);
      expect(execFile).not.toHaveBeenCalled();
      expect((await fs.lstat(scratch)).mode).toBe(before.mode);
      await expect(fs.readFile(unrelatedFile, 'utf8')).resolves.toBe('untouched');
      if (kind === 'file') await expect(fs.readFile(scratch, 'utf8')).resolves.toBe('unrelated file');
      if (kind === 'unmarked directory') {
        await expect(fs.readFile(path.join(scratch, 'keep'), 'utf8')).resolves.toBe('unrelated contents');
      }
    }
  );

  test('does not trust a nonsticky temp directory writable by other users', async () => {
    const shared = path.join(tempDir, 'shared');
    await fs.mkdir(shared);
    await fs.chmod(shared, 0o777);
    const execFile = jest.fn(async () => ok);
    const reader = createReader(execFile, shared);
    await reader.refresh();
    expect(reader.error).toMatch(/Grok CLI usage failed/);
    expect(execFile).not.toHaveBeenCalled();
    expect(await fs.readdir(shared)).toEqual([]);
  });

  test('removes its own disposed home when the background service recreates it', async () => {
    const used = [];
    const execFile = jest.fn(async (_command, _args, options) => {
      used.push(options.env.HOME);
      return ok;
    });
    const reader = createReader(execFile);
    await reader.refresh();
    await fs.mkdir(path.join(used[0], '.grok', 'agent-host'), { recursive: true });
    await reader.refresh();
    expect(reader.error).toBeNull();
    await expect(fs.stat(used[0])).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await homes()).toEqual([]);
  });

  test('forgets disposed homes after a minute so a long-running monitor stays bounded', async () => {
    const used = [];
    const execFile = jest.fn(async (_command, _args, options) => {
      used.push(options.env.HOME);
      return ok;
    });
    const reader = createReader(execFile);
    await reader.refresh();
    const later = Date.now() + 61_000;
    jest.spyOn(Date, 'now').mockReturnValue(later);
    await reader.refresh();
    await fs.mkdir(used[0]);
    await reader.refresh();
    await expect(fs.stat(used[0])).resolves.toBeTruthy();
    await fs.rm(used[0], { recursive: true });
  });
});

test('without POSIX ownership support only removes the exact current home', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-volatile-test-'));
  const getuid = process.getuid ? jest.spyOn(process, 'getuid').mockReturnValue(undefined) : null;
  let volatile;
  try {
    jest.isolateModules(() => { volatile = require('../../../src/agents/grok-scratch.js'); });
  } finally {
    getuid?.mockRestore();
  }
  try {
    const leftover = path.join(tempDir, 'tank-grok-999999999-unrelated');
    await fs.mkdir(leftover);
    const record = volatile.createUsageHome(tempDir);
    expect(path.dirname(record.home)).toBe(tempDir);
    await fs.writeFile(path.join(record.home, 'fixture'), 'only the current invocation');
    volatile.disposeUsageHome(record);
    await expect(fs.readdir(tempDir)).resolves.toEqual([path.basename(leftover)]);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('a pending credential read cannot start a CLI after stop', async () => {
  await writeAuth({ 'cursor::session': unified });
  const execFile = jest.fn();
  const reader = new GrokAgent({ configPath: agent.configPath, runtimeDir, execFile });
  const pending = reader.refresh();
  reader.requestStop();
  await pending;
  expect(reader.error).toBeNull();
  expect(execFile).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

test.each(['expired', 'rejected'])('%s xAI credentials wait for Grok to rotate them', async reason => {
  const original = JSON.stringify({ [scope]: reason === 'expired' ? expired : entry });
  await fs.writeFile(agent.authPath, original);
  request.mockResolvedValue({ ok: false, status: 401 });
  await agent.refresh();
  expect(agent.error).toMatch(reason === 'expired' ? /expired.*grok login/i : /HTTP 401.*grok login/i);
  expect(request).toHaveBeenCalledTimes(reason === 'expired' ? 0 : 1);
  expect(await fs.readFile(agent.authPath, 'utf8')).toBe(original);

  const updated = JSON.stringify({ [scope]: { ...entry, key: 'private-rotated' } });
  await fs.writeFile(agent.authPath, updated);
  request.mockClear();
  respond({ creditUsagePercent: 28, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end } });
  await agent.refresh();
  expect(agent.error).toBeNull();
  expect(agent.usage.weekly.percentUsed).toBe(28);
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0][1].headers.Authorization).toBe('Bearer private-rotated');
  expect(JSON.stringify(request.mock.calls)).not.toContain(entry.refresh_token);
  expect(await fs.readFile(agent.authPath, 'utf8')).toBe(updated);
  expect(JSON.stringify(agent.getStatus())).not.toMatch(/private-/);
});

test('each unified usage probe gets the current session but not renewal credentials', async () => {
  const staged = [];
  const execFile = jest.fn(async (_command, _args, options) => {
    const target = path.join(options.env.HOME, '.grok', 'auth.json');
    staged.push(JSON.parse(await fs.readFile(target, 'utf8')));
    return { stdout: JSON.stringify({ status: 'ok', period: 'weekly', usedPercent: 16 }) };
  });
  const reader = new GrokAgent({ configPath: agent.configPath, runtimeDir, execFile });
  for (const key of ['synthetic-old', 'synthetic-new']) {
    const auth = { 'cursor::session': { ...unified, key, refresh_token: 'private-renewal', email: 'private@example.com', extra: 'private' } };
    await writeAuth(auth);
    await reader.refresh();
    expect(reader.error).toBeNull();
    expect(staged.at(-1)).toEqual({ 'cursor::session': { ...stagedUnified, key } });
    expect(staged.at(-1)['cursor::session']).not.toHaveProperty('api_origin');
    expect(await fs.readFile(agent.authPath, 'utf8')).toBe(JSON.stringify(auth));
  }
  expect(execFile).toHaveBeenCalledTimes(2);
  expect(request).not.toHaveBeenCalled();
});
