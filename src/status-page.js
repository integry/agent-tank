const fs = require('node:fs');
const path = require('node:path');
const pkg = require(path.join(__dirname, '..', 'package.json'));

const { agentIcons, refreshIcon, tankIcon, syncIcon, copyIcon } = require('./icons');
const { formatUsage, formatUsageExtras } = require('./usage-formatters');
const { normalizeAgentStatus } = require('./usage-normalizer');
const { clientScript } = require('./client-script');
const { getStatusBadgeClass, getStatusText } = require('./public-status');
const { getAgentDisplayName } = require('./agent-names');

const styles = fs.readFileSync(path.join(__dirname, 'status-page.css'), 'utf8');

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getGlobalLastChecked(agents) {
  const maxLastUpdated = agents.reduce((max, [, data]) => {
    if (data.lastUpdated) {
      const ts = new Date(data.lastUpdated).getTime();
      return ts > max ? ts : max;
    }
    return max;
  }, 0);

  return maxLastUpdated > 0
    ? new Date(maxLastUpdated).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : null;
}

function renderPublicStatusBadge(publicStatus) {
  // No status page, not fetched yet, or unreadable: an "Unknown" badge tells the user nothing.
  if (!publicStatus || !publicStatus.status || publicStatus.status === 'unknown') return '';
  const badgeClass = getStatusBadgeClass(publicStatus.status);
  const badgeText = getStatusText(publicStatus.status);
  const badgeTitle = escapeHtml(publicStatus.description || '');

  return `<span class="status-badge ${badgeClass}" title="${badgeTitle}">${badgeText}</span>`;
}

function renderVersionUpdate(data) {
  const version = data.usage?.version || data.metadata?.updateAvailable;

  if (!version || !version.current || !version.latest || version.current === version.latest) {
    return '';
  }

  return `<div class="version-update-notice">Update available: v${version.current} → v${version.latest}</div>`;
}

function renderCardFooter(data, provider) {
  if (provider === 'opencode') {
    const auth = data.auth ? data.auth.action || 'Please log in via the CLI.' : '';
    const error = data.auth ? '' : data.error || '';
    const update = renderVersionUpdate(data);
    const hidden = text => text ? '' : ' hidden';
    return `<div class="card-footer"${hidden(auth || error || update)}><span class="error-msg"${hidden(error)}>${escapeHtml(error)}</span><div class="auth-notice"${hidden(auth)}>${escapeHtml(auth)}</div>${update}</div>`;
  }
  const authHtml = data.auth
    ? `<div class="auth-notice">${escapeHtml(data.auth.action || 'Please log in via the CLI.')}</div>`
    : '';
  const errorHtml = data.error && !data.auth ? `<span class="error-msg">${escapeHtml(data.error)}</span>` : '';
  const updateHtml = renderVersionUpdate(data);

  return errorHtml || authHtml || updateHtml
    ? `<div class="card-footer">${errorHtml}${authHtml}${updateHtml}</div>`
    : '';
}

function renderHistoryChart(name) {
  return `<div class="history-chart" data-agent-id="${escapeHtml(name)}" aria-live="polite">
          <div class="history-chart-empty">Loading history…</div>
        </div>`;
}

function renderAgentCard([name, data], options = {}) {
  const provider = data.provider || data.name || name;
  const usageHtml = formatUsage(provider, data.usage, { agentId: name });
  const canonical = normalizeAgentStatus({ ...data, id: name }, { contextWindows: options.contextWindows });
  const extrasHtml = formatUsageExtras(name, canonical.context_window, canonical.credits);
  const statusClass = data.error ? 'error' : data.isRefreshing ? 'refreshing' : 'ok';
  const icon = agentIcons[provider] || '';
  const providerName = getAgentDisplayName(provider);
  const displayNameHtml = escapeHtml(data.alias && data.alias !== provider
    ? `${providerName} · ${data.alias}`
    : providerName);
  const statusBadgeHtml = renderPublicStatusBadge(data.publicStatus);
  const footerHtml = renderCardFooter(data, provider);
  const refreshArgument = escapeHtml(JSON.stringify(name));
  const historyHtml = options.historyChart ? renderHistoryChart(name) : '';

  return `
      <div class="agent-card ${statusClass} agent-${escapeHtml(provider)}" data-agent-id="${escapeHtml(name)}" data-agent-display-name="${displayNameHtml}">
        <h2 class="agent-heading">
          ${icon}
          <span>${displayNameHtml}</span>
          ${statusBadgeHtml}
          <button class="refresh-icon-btn" onclick="refresh(${refreshArgument}, event)" ${data.isRefreshing ? 'disabled' : ''} title="Refresh ${displayNameHtml}">
            ${refreshIcon}
          </button>
        </h2>
        <div class="usage">${usageHtml}</div>
        ${extrasHtml}
        ${historyHtml}
        ${footerHtml}
      </div>
    `;
}

/**
 * Render the dashboard HTML.
 * @param {Object} status - Raw agent status keyed by agent id (AgentTank#getStatus)
 * @param {Object} [options]
 * @param {boolean} [options.historyChart=false] - Add a usage-history sparkline container to each card
 * @param {Object<string, number>} [options.contextWindows] - Context window overrides (config file)
 * @returns {string}
 */
function statusPage(status, options = {}) {
  const agents = Object.entries(status);
  const globalLastChecked = getGlobalLastChecked(agents);
  const agentCards = agents.map(agent => renderAgentCard(agent, options)).join('');

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Agent Tank</title>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600;700&display=swap" rel="stylesheet">
  <style>
${styles}
  </style>
</head>
<body>
  <nav class="top-nav">
    <div class="top-nav-left">
      <a href="https://agenttank.io" target="_blank" rel="noopener noreferrer" class="logo-link">
        ${tankIcon}
        <h1 class="top-nav-title">AGENT <span class="brand-emphasis">TANK</span></h1>
      </a>
    </div>
    <div class="top-nav-right">
      ${globalLastChecked ? `<span class="last-checked">Last checked: ${globalLastChecked}</span>` : ''}
      <button class="refresh-all-btn" onclick="refreshAll(event)">
        ${syncIcon}
        <span class="btn-text">Refresh All</span>
      </button>
      <button class="theme-toggle-btn" onclick="toggleTheme()" id="theme-toggle-btn">
        <span id="theme-icon">☀️</span>
        <span id="theme-text">Light</span>
      </button>
    </div>
  </nav>
  <div class="container">
    <div class="agents">
      ${agentCards || '<p>No agents configured</p>'}
    </div>
    <footer class="footer">
      <div class="footer-left">
        <span>&copy; ${new Date().getFullYear()} <a href="https://propr.dev">Rinalds Uzkalns</a></span>
      </div>
      <div class="footer-right">
        <span class="footer-version"><a href="https://github.com/integry/agent-tank/releases">v${pkg.version}</a></span>
        <span class="footer-separator">•</span>
        <a href="https://github.com/integry/agent-tank/blob/main/CHANGELOG.md">Changelog</a>
        <span class="footer-separator">•</span>
        <a href="https://github.com/integry/agent-tank">GitHub</a>
        <span class="footer-separator">•</span>
        <a href="https://www.reddit.com/r/agenttank">Reddit</a>
        <span class="footer-separator">•</span>
        <a href="/status" target="_blank" class="api-link" id="api-link" title="Open API endpoint">[ API Endpoint ]</a>
        <button class="copy-api-btn" onclick="copyApiEndpoint(event)" title="Copy API URL">${copyIcon}</button>
      </div>
    </footer>
  </div>
  <script>${clientScript}</script>
</body>
</html>`;
}

module.exports = { statusPage };
