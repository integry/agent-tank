const { createHash } = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { BaseAgent } = require('./base.js');
const logger = require('../logger.js');
const { DEFAULT_DATABASE, selectGoLogin } = require('./opencode-credentials.js');
const { roundQuotaPercentUsed } = require('../usage-formatters.js');
const pkg = require('../../package.json');

const OPENCODE_GO_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage';
const REQUEST_TIMEOUT_MS = 10000;
const LOGIN_ACTION = 'Run `opencode auth login` and choose OpenCode Go.';
const NO_SUBSCRIPTION = 'No OpenCode Go subscription in this OpenCode workspace';

function formatResetsIn(resetsAtIso, nowMs = Date.now()) {
  if (!resetsAtIso) return null;
  const targetMs = Date.parse(resetsAtIso);
  if (Number.isNaN(targetMs)) return null;
  const diffSec = Math.max(0, Math.floor((targetMs - nowMs) / 1000));
  if (diffSec < 60) return '<1m';
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}

/**
 * GET a URL and buffer the response body. Always settles: rejects on request
 * errors, idle timeouts, and responses that close before the body completes
 * (truncated Content-Length or unterminated chunked encoding), which Node
 * reports via `aborted`/`close` on the response rather than `end` or a
 * request `error`.
 * @param {string} url
 * @param {Object} headers
 * @param {number} [timeoutMs]
 * @returns {Promise<{statusCode: number, body: string}>}
 */
function defaultHttpGet(url, headers, timeoutMs = REQUEST_TIMEOUT_MS) {
  const transport = new URL(url).protocol === 'http:' ? http : https;
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const req = transport.get(url, { headers, timeout: timeoutMs }, (res) => {
      let body = '';
      const fail = () => settle(reject, new Error('OpenCode Go usage response ended before completion'));
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        if (res.complete) settle(resolve, { statusCode: res.statusCode || 0, body });
        else fail();
      });
      res.on('aborted', fail);
      res.on('error', (err) => settle(reject, err));
      res.on('close', () => {
        if (!res.complete) fail();
      });
    });
    req.on('error', (err) => settle(reject, err));
    req.on('timeout', () => {
      req.destroy(new Error('OpenCode Go usage request timed out'));
    });
  });
}

/**
 * Sibling data directory for an XDG-style config directory: a configPath of
 * `<home>/.config/opencode` keeps its credentials in
 * `<home>/.local/share/opencode`. A configPath of `<home>/.config` itself maps
 * to the same directory. Returns null for other layouts.
 * @param {string} configPath
 * @returns {string|null}
 */
function siblingDataDir(configPath) {
  const resolved = path.resolve(configPath);
  let configHome = null;
  if (path.basename(resolved) === '.config') {
    configHome = resolved;
  } else if (path.basename(resolved) === 'opencode' && path.basename(path.dirname(resolved)) === '.config') {
    configHome = path.dirname(resolved);
  }
  if (!configHome) return null;
  return path.join(path.dirname(configHome), '.local', 'share', 'opencode');
}

/**
 * Directories that may hold an account's OpenCode login: `auth.json` (OpenCode 1) and/or `opencode.db`
 * (OpenCode 2). A named account uses only its own directory and its XDG sibling data directory.
 */
function candidateDataDirs(configPath, env = process.env) {
  if (configPath) return [configPath, siblingDataDir(configPath)].filter(Boolean);
  const xdgData = env.XDG_DATA_HOME && env.XDG_DATA_HOME.trim()
    ? env.XDG_DATA_HOME.trim()
    : path.join(os.homedir(), '.local', 'share');
  return [path.join(xdgData, 'opencode')];
}

/** OpenCode 1 `auth.json` locations, in lookup order. */
function candidateAuthPaths(configPath, env = process.env) {
  return candidateDataDirs(configPath, env).map(dir => path.join(dir, 'auth.json'));
}

function resolveOpenCodeGoLogin({ configPath = null, env = process.env, loadSqlite } = {}) {
  // A named account must never silently use the default account's quota.
  const envKey = configPath ? null : env.OPENCODE_GO_API_KEY;
  if (typeof envKey === 'string' && envKey.trim()) {
    return { state: 'selected', key: envKey.trim() };
  }
  // OPENCODE_DB moves the default OpenCode 2 database; a named account keeps its own.
  const databaseName = !configPath && env.OPENCODE_DB && env.OPENCODE_DB.trim()
    ? env.OPENCODE_DB.trim()
    : DEFAULT_DATABASE;
  if (databaseName === ':memory:') {
    return {
      state: 'unavailable',
      message: 'Cannot read a login from OpenCode’s in-memory database. Use a persistent OpenCode login or set OPENCODE_GO_API_KEY.',
    };
  }
  return selectGoLogin(candidateDataDirs(configPath, env), { databaseName, loadSqlite });
}

function resolveOpenCodeGoKey(options) {
  return resolveOpenCodeGoLogin(options).key ?? null;
}

/** True when a 403 body says the workspace has no OpenCode Go subscription. */
function isMissingSubscription(body) {
  try {
    return JSON.parse(body)?.error?.type === 'EntitlementError';
  } catch {
    return false;
  }
}

function normalizeWindowEntry(entry, label, nowMs = Date.now()) {
  if (!entry || typeof entry !== 'object') return null;
  const rawPercent = entry.percent;
  if (typeof rawPercent !== 'number' || !Number.isFinite(rawPercent)) return null;
  const percentUsed = roundQuotaPercentUsed(rawPercent);
  const percentLeft = Math.round((100 - percentUsed) * 100) / 100;
  const resetMs = typeof entry.resetsAt === 'string' ? Date.parse(entry.resetsAt) : NaN;
  const resetsAt = Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : null;
  const resetsInSeconds = resetsAt ? Math.max(0, Math.floor((resetMs - nowMs) / 1000)) : null;
  return {
    percentUsed,
    percentLeft,
    resetsAt,
    resetsIn: formatResetsIn(resetsAt, nowMs),
    resetsInSeconds,
    label,
  };
}

function parseOpenCodeUsagePayload(payload, nowMs = Date.now()) {
  const data = typeof payload === 'string' ? JSON.parse(payload) : payload;
  const usage = data && typeof data === 'object' ? data.usage : null;
  if (!usage || typeof usage !== 'object') {
    throw new Error('Invalid OpenCode Go usage response: missing usage object');
  }

  const fiveHour = normalizeWindowEntry(usage.rolling, '5h limit', nowMs);
  const weekly = normalizeWindowEntry(usage.weekly, 'Weekly limit', nowMs);
  const monthly = normalizeWindowEntry(usage.monthly, 'Monthly limit', nowMs);

  if (!fiveHour && !weekly && !monthly) {
    throw new Error('OpenCode Go usage response contained no usage windows');
  }

  return {
    ...(fiveHour && { fiveHour }),
    ...(weekly && { weekly }),
    ...(monthly && { monthly }),
  };
}

class OpenCodeAgent extends BaseAgent {
  #credentialFingerprint = null;

  constructor(options = {}) {
    super('opencode', 'opencode');
    this.configPath = options.configPath || null;
    this.httpGet = options.httpGet || defaultHttpGet;
    this.usageUrl = options.usageUrl || OPENCODE_GO_USAGE_URL;
  }

  getTimeout() {
    return REQUEST_TIMEOUT_MS;
  }

  async spawnProcess() {
    this.processReady = true;
  }

  killProcess() {
    this.processReady = false;
  }

  async refresh() {
    if (this.isStopping()) {
      logger.agent(this.name, 'Skipping refresh while stopping');
      return;
    }
    if (this.isRefreshing) {
      logger.agent(this.name, 'Already refreshing, skipping...');
      return;
    }

    this.isRefreshing = true;
    this.error = null;
    this.auth = null;

    try {
      const login = resolveOpenCodeGoLogin({ configPath: this.configPath });
      const apiKey = login.key;
      // Only reuse usage when we can still resolve the credential that produced it.
      const fingerprint = apiKey ? createHash('sha256').update(apiKey).digest('hex') : null;
      if (fingerprint !== this.#credentialFingerprint || !fingerprint) {
        this.usage = null;
        this.usageUpdatedAt = null;
        this.metadata = null;
      }
      this.#credentialFingerprint = fingerprint;
      if (login.state === 'unavailable') throw new Error(login.message);
      if (!apiKey) {
        const msg = this.configPath
          ? 'OpenCode Go API key not found in the selected account’s OpenCode login'
          : 'OpenCode Go API key not found in the OpenCode login or OPENCODE_GO_API_KEY';
        this.auth = { state: 'unauthenticated', message: msg, action: LOGIN_ACTION };
        this.error = msg;
        this.lastUpdated = new Date().toISOString();
        return;
      }

      const response = await this.httpGet(this.usageUrl, {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
        'User-Agent': `agent-tank/${pkg.version}`,
      }, this.getTimeout());

      if (response.statusCode === 403 && isMissingSubscription(response.body)) {
        // The key is valid; the workspace simply has no Go plan. Logging in again would not help.
        this.error = this.usage ? `${NO_SUBSCRIPTION} — using cached data` : NO_SUBSCRIPTION;
        this.lastUpdated = new Date().toISOString();
        return;
      }

      if (response.statusCode === 401 || response.statusCode === 403) {
        const msg = `OpenCode Go authentication failed (HTTP ${response.statusCode})`;
        this.auth = { state: 'unauthenticated', message: msg, action: LOGIN_ACTION };
        this.error = this.usage ? `${msg} — using cached data` : msg;
        this.lastUpdated = new Date().toISOString();
        return;
      }

      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw new Error(`OpenCode Go usage API returned HTTP ${response.statusCode}`);
      }

      const nowMs = Date.now();
      this.usage = parseOpenCodeUsagePayload(response.body, nowMs);
      this.metadata = { plan: 'go' };
      const nowIso = new Date(nowMs).toISOString();
      this.usageUpdatedAt = nowIso;
      this.lastUpdated = nowIso;
    } catch (err) {
      this.error = this.usage ? `${err.message} — using cached data` : err.message;
      this.lastUpdated = new Date().toISOString();
    } finally {
      this.isRefreshing = false;
    }
  }
}

module.exports = {
  OpenCodeAgent,
  OPENCODE_GO_USAGE_URL,
  candidateAuthPaths,
  candidateDataDirs,
  defaultHttpGet,
  formatResetsIn,
  parseOpenCodeUsagePayload,
  resolveOpenCodeGoKey,
  resolveOpenCodeGoLogin,
};
