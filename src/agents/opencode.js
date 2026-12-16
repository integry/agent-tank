const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { BaseAgent } = require('./base.js');
const logger = require('../logger.js');

const OPENCODE_GO_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage';
const REQUEST_TIMEOUT_MS = 10000;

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

function readOpenCodeGoKeyFromFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const entry = parsed && typeof parsed === 'object' ? parsed['opencode-go'] : null;
  const key = entry && typeof entry === 'object' ? entry.key : null;
  return typeof key === 'string' && key.trim() ? key.trim() : null;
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

function candidateAuthPaths(configPath, env = process.env) {
  const paths = [];
  if (configPath) {
    paths.push(path.join(configPath, 'auth.json'));
    const dataDir = siblingDataDir(configPath);
    if (dataDir) paths.push(path.join(dataDir, 'auth.json'));
    return paths;
  }
  const xdgData = env.XDG_DATA_HOME && env.XDG_DATA_HOME.trim()
    ? env.XDG_DATA_HOME.trim()
    : path.join(os.homedir(), '.local', 'share');
  return [path.join(xdgData, 'opencode', 'auth.json')];
}

function resolveOpenCodeGoKey({ configPath = null, env = process.env } = {}) {
  // A named account must never silently use the default account's quota.
  const envKey = configPath ? null : env.OPENCODE_GO_API_KEY;
  if (typeof envKey === 'string' && envKey.trim()) {
    return envKey.trim();
  }
  for (const authPath of candidateAuthPaths(configPath, env)) {
    try {
      const key = readOpenCodeGoKeyFromFile(authPath);
      if (key) return key;
    } catch {
      // Ignore unreadable or malformed auth files and continue fallback chain.
    }
  }
  return null;
}

function normalizeWindowEntry(entry, label, nowMs = Date.now()) {
  if (!entry || typeof entry !== 'object') return null;
  const rawPercent = entry.percent;
  if (typeof rawPercent !== 'number' || !Number.isFinite(rawPercent)) return null;
  const percentUsed = Math.round(Math.min(100, Math.max(0, rawPercent)) * 100) / 100;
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
      const apiKey = resolveOpenCodeGoKey({ configPath: this.configPath });
      if (!apiKey) {
        const msg = this.configPath
          ? 'OpenCode Go API key not found in the selected account’s auth.json'
          : 'OpenCode Go API key not found in auth.json or OPENCODE_GO_API_KEY';
        this.auth = { state: 'unauthenticated', message: msg };
        this.error = this.usage ? `${msg} — using cached data` : msg;
        this.lastUpdated = new Date().toISOString();
        return;
      }

      const response = await this.httpGet(this.usageUrl, {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
        'User-Agent': 'agent-tank/0.10.0',
      }, this.getTimeout());

      if (response.statusCode === 401 || response.statusCode === 403) {
        const msg = `OpenCode Go authentication failed (HTTP ${response.statusCode})`;
        this.auth = { state: 'unauthenticated', message: msg };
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
  defaultHttpGet,
  formatResetsIn,
  parseOpenCodeUsagePayload,
  resolveOpenCodeGoKey,
};
