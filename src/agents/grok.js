const fs = require('node:fs/promises');
const { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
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

function expiredKey(entry) {
  const expiry = typeof entry?.expires_at === 'string' ? Date.parse(entry.expires_at) : NaN;
  return typeof entry?.key === 'string' && entry.key.trim() &&
    Number.isFinite(expiry) && expiry <= Date.now();
}

function activeKey(entry) {
  return typeof entry?.key === 'string' && entry.key.trim() && !expiredKey(entry);
}

// The usage subprocess is a quota reader, not a second token owner.
// Never stage renewal credentials or arbitrary additional login fields.
// The CLI treats a session without its OIDC issuer and creation time as
// signed out, so those non-secret fields travel with the access key.
const SESSION_FIELDS = ['auth_mode', 'expires_at', 'user_id', 'oidc_issuer', 'create_time'];

function usageSession(entry) {
  const session = { key: entry.key };
  for (const field of SESSION_FIELDS) {
    if (typeof entry[field] === 'string') session[field] = entry[field];
  }
  return session;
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
    if (activeKey(entry) && typeof entry.user_id === 'string' && entry.user_id.trim()) {
      return { account: { key: entry.key, user_id: entry.user_id } };
    }
  }
  const session = auth?.[UNIFIED_SCOPE];
  if (activeKey(session)) return { session: usageSession(session) };
  if ([...scopes, LEGACY_SCOPE, UNIFIED_SCOPE].some(scope => expiredKey(auth?.[scope]))) {
    throw new Error('Grok credentials expired. Run grok login.');
  }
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

const HOME_PREFIX = 'tank-grok-';
const OWNED_HOME = /^tank-grok-(\d+)-/;
// Homes this process deleted in the last minute, with when. Grok's background
// service can outlive a killed `grok` for a moment and write files back into one.
const disposedHomes = new Map();
const LATE_WRITE_MS = 60_000;

function processExited(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err.code === 'ESRCH';
  }
}

// Never follow a link or touch another user's folder, and never let cleanup
// fail a quota check.
function removeOwnedHome(home) {
  try {
    const stat = lstatSync(home);
    if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) return;
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Missing already, or busy: the next check tries again.
  }
}

// Remove homes this process recently disposed of (in case they were recreated)
// and homes left behind by Agent Tank processes that have exited.
function sweepHomes(tempDir) {
  const now = Date.now();
  for (const [home, disposedAt] of disposedHomes) {
    removeOwnedHome(home);
    if (now - disposedAt > LATE_WRITE_MS) disposedHomes.delete(home);
  }
  let names;
  try {
    names = readdirSync(tempDir);
  } catch {
    return;
  }
  for (const name of names) {
    const pid = Number(OWNED_HOME.exec(name)?.[1]);
    if (pid && pid !== process.pid && processExited(pid)) removeOwnedHome(path.join(tempDir, name));
  }
}

// The entrypoint calls process.exit() immediately after requestStop(). Stage
// and dispose synchronously so a signal cannot interrupt credential setup or
// leave an async finally block waiting for a child that ignores SIGTERM.
function disposeUsage(jobs, job) {
  if (!jobs.has(job)) return;
  const { child, home } = job;
  try {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  } finally {
    if (home) {
      disposedHomes.set(home, Date.now());
      rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    }
    jobs.delete(job);
  }
}

// Unified logins have no xAI user id. Let the CLI read only the selected
// session, never another account's running leader, API key or home directory.
// The runtime folder is the exception: it holds only Grok's unpacked
// background service (~390 MB, keyed by Grok version), so every check
// reuses one persistent copy instead of unpacking it into each temporary home.
async function unifiedUsage(session, agent) {
  const jobs = agent._usageJobs;
  const job = {};
  try {
    sweepHomes(agent.tempDir);
    const home = mkdtempSync(path.join(agent.tempDir, `${HOME_PREFIX}${process.pid}-`));
    job.home = home;
    jobs.add(job);
    const config = path.join(home, '.grok');
    const runtime = agent.runtimeDir;
    mkdirSync(config, { mode: 0o700 });
    mkdirSync(runtime, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(config, 'auth.json'), JSON.stringify({ [UNIFIED_SCOPE]: session }), { mode: 0o600 });
    const args = ['usage', '--json', '--leader-socket', path.join(home, 'leader.sock')];
    const resultPromise = agent.execFile('grok', args, {
      cwd: home, timeout: agent.getTimeout(), killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, GROK_AGENT_HOST_RUNTIME_DIR: runtime },
    });
    // promisified execFile exposes the live ChildProcess before it resolves.
    job.child = resultPromise.child;
    const { stdout } = await resultPromise;
    const result = JSON.parse(stdout);
    const cycle = typeof result?.period === 'string' ? result.period.toLowerCase() : null;
    if (result?.status !== 'ok' || !['weekly', 'monthly'].includes(cycle) || !Number.isFinite(result.usedPercent)) {
      throw new Error('Invalid quota');
    }
    return { window: usageWindow(cycle, result.usedPercent, result.resetsAt), plan: result.plan };
  } catch {
    if (agent.isStopping()) throw agent._createStopError();
    // execFile errors can include the full stderr of the child process.
    throw new Error('Grok CLI usage failed. Check grok usage --json and run grok login.');
  } finally {
    disposeUsage(jobs, job);
  }
}

class GrokAgent extends BaseAgent {
  constructor(options = {}) {
    super('grok', 'grok');
    this.configPath = options.configPath || path.join(os.homedir(), '.grok');
    this.authPath = path.join(this.configPath, 'auth.json');
    this.tempDir = options.tempDir || os.tmpdir();
    this.runtimeDir = options.runtimeDir || path.join(os.homedir(), '.agent-tank', 'grok-runtime');
    this.execFile = options.execFile || promisify(execFile);
    this._usageJobs = new Set();
  }

  requestStop() {
    super.requestStop();
    for (const job of this._usageJobs) {
      try {
        disposeUsage(this._usageJobs, job);
      } catch {
        // Keep stopping other agents even if filesystem cleanup fails.
        console.error('Could not clean up the temporary Grok CLI home.');
      }
    }
  }

  // Neither the billing request nor the one-shot usage command needs a persistent PTY.
  async spawnProcess() {}
  async keepalive() { return true; }

  async runCommand() {
    const { account, session } = await readCredentials(this.authPath);
    if (this.isStopping()) throw this._createStopError();
    const { window, plan } = session
      ? await unifiedUsage(session, this)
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
