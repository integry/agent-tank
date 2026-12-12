const fs = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const os = require('node:os');
const path = require('node:path');
const { BaseAgent } = require('./base.js');
const { parseResetTimestamp } = require('./api-response-parser.js');

const UNIFIED_SCOPE = 'cursor::session';
const PREFIX = 'https://auth.x.ai::';
const DEFAULT_SCOPE = PREFIX + 'b1a00492-073a-47ea-816f-4c329264a828';
const LEGACY_SCOPE = 'https://accounts.x.ai/sign-in';
const BILLING_URL = 'https://cli-chat-proxy.grok.com/v1/billing?format=credits';

function activeKey(entry) {
  const expiry = typeof entry?.expires_at === 'string' ? Date.parse(entry.expires_at) : NaN;
  return typeof entry?.key === 'string' && entry.key.trim() &&
    (!Number.isFinite(expiry) || expiry > Date.now());
}

async function readCredentials(authPath) {
  let auth;
  try {
    auth = JSON.parse(await fs.readFile(authPath, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error('Missing Grok auth.json. Run grok login.');
    throw new Error('Cannot read Grok auth.json. Run grok login.');
  }
  const scopes = Object.keys(auth || {}).filter(scope => scope.startsWith(PREFIX));
  for (const scope of [DEFAULT_SCOPE, ...scopes, LEGACY_SCOPE]) {
    const entry = auth?.[scope];
    if (activeKey(entry) && typeof entry.user_id === 'string' && entry.user_id.trim()) return { account: entry };
  }
  const session = auth?.[UNIFIED_SCOPE];
  if (activeKey(session)) return { session };
  throw new Error('Missing Grok OAuth credentials. Run grok login.');
}

function billingCycle(config) {
  const type = config?.currentPeriod?.type;
  let cycle;
  if (type === 'USAGE_PERIOD_TYPE_WEEKLY') cycle = 'weekly';
  if (type === 'USAGE_PERIOD_TYPE_MONTHLY' || (!config?.currentPeriod && config?.monthlyLimit && config?.used)) {
    cycle = 'monthly';
  }
  if (!cycle) throw new Error('Unknown Grok billing period.');

  return cycle;
}

function billingWindow(config) {
  const cycle = billingCycle(config);
  let percent = config.creditUsagePercent;
  if (!Number.isFinite(percent)) {
    const limit = config.monthlyLimit?.val;
    const used = config.used?.val;
    if (cycle !== 'monthly' || !Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) {
      throw new Error('Missing Grok billing usage percentage.');
    }
    percent = used / limit * 100;
  }
  const reset = config.currentPeriod?.end ?? (cycle === 'monthly' ? config.billingPeriodEnd : null);
  return usageWindow(cycle, percent, reset, config.currentPeriod?.start);
}

function usageWindow(cycle, percent, reset, start) {
  const resetMs = typeof reset === 'string' ? Date.parse(reset) : NaN;
  const startMs = Date.parse(start);
  const cycleDurationSeconds = (resetMs - startMs) / 1000;
  return {
    ...(cycleDurationSeconds > 0 && { cycleDurationSeconds }),
    cycle, label: cycle === 'weekly' ? 'Weekly' : 'Monthly',
    percentUsed: Math.round(Math.max(0, Math.min(100, percent)) * 100) / 100,
    ...parseResetTimestamp(Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : null, new Date()),
  };
}

// Unified logins have no xAI user id. Let the CLI read only the selected
// session, never another account's running leader, API key or home directory.
async function unifiedUsage(session, run, timeout) {
  let home;
  try {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'tank-grok-'));
    const config = path.join(home, '.grok');
    const runtime = path.join(home, 'runtime');
    await fs.mkdir(config, { mode: 0o700 });
    await fs.mkdir(runtime, { mode: 0o700 });
    await fs.writeFile(path.join(config, 'auth.json'), JSON.stringify({ [UNIFIED_SCOPE]: session }), { mode: 0o600 });
    const args = ['usage', '--json', '--leader-socket', path.join(home, 'leader.sock')];
    const { stdout } = await run('grok', args, {
      cwd: home, timeout, maxBuffer: 1024 * 1024,
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, GROK_AGENT_HOST_RUNTIME_DIR: runtime },
    });
    const result = JSON.parse(stdout);
    const cycle = typeof result?.period === 'string' ? result.period.toLowerCase() : null;
    if (result?.status !== 'ok' || !['weekly', 'monthly'].includes(cycle) || !Number.isFinite(result.usedPercent)) {
      throw new Error('Invalid quota');
    }
    return { window: usageWindow(cycle, result.usedPercent, result.resetsAt), plan: result.plan };
  } catch {
    // execFile errors can include the full stderr of the child process.
    throw new Error('Grok CLI usage failed. Check grok usage --json and run grok login.');
  } finally {
    if (home) await fs.rm(home, { recursive: true, force: true });
  }
}

class GrokAgent extends BaseAgent {
  constructor(options = {}) {
    super('grok', 'grok');
    this.configPath = options.configPath || path.join(os.homedir(), '.grok');
    this.authPath = path.join(this.configPath, 'auth.json');
    this.execFile = options.execFile || promisify(execFile);
  }

  // Neither the billing request nor the one-shot usage command needs a persistent PTY.
  async spawnProcess() {}
  async keepalive() { return true; }

  async runCommand() {
    const { account, session } = await readCredentials(this.authPath);
    const { window, plan } = session
      ? await unifiedUsage(session, this.execFile, this.getTimeout())
      : await this.fetchBilling(account);
    this.metadata = { plan: typeof plan === 'string' ? plan : null };
    return JSON.stringify({ [window.cycle]: window });
  }

  async fetchBilling(entry) {
    let response;
    try {
      response = await fetch(BILLING_URL, {
        method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(this.getTimeout()),
        headers: {
          Authorization: `Bearer ${entry.key}`, 'X-XAI-Token-Auth': 'xai-grok-cli',
          'x-userid': entry.user_id, 'x-grok-client-version': '1.0.92',
          'x-grok-client-mode': 'cli', Accept: 'application/json',
        },
      });
    } catch {
      throw new Error('Grok billing network request failed.');
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error(`Grok authentication failed (HTTP ${response.status}). Run grok login.`);
    }
    if (!response.ok) throw new Error(`Grok billing request failed (HTTP ${response.status}).`);
    let billing;
    try {
      billing = await response.json();
    } catch {
      throw new Error('Cannot read Grok billing response.');
    }
    return { window: billingWindow(billing?.config), plan: billing.subscription_tier };
  }

  parseOutput(output) {
    return JSON.parse(output);
  }
}

module.exports = { GrokAgent };
