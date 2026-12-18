/**
 * Unit tests for the dashboard's client-side /status polling.
 *
 * The browser script is evaluated in a vm sandbox with stubbed DOM and fetch;
 * /status responses come from the real request handler so the test covers the
 * canonical { providers: [...] } shape the page consumes.
 */

jest.mock('node-pty', () => ({
  spawn: jest.fn()
}));

const vm = require('vm');
const { monitorScript } = require('../../src/client-monitor');
const { attachPaceEvaluation } = require('../../src/pace-attachment');
const { formatUsage } = require('../../src/usage-formatters');
const { AgentTank } = require('../../src/index.js');
const { createRequestHandler } = require('../../src/server.js');
const { autoRefreshScript } = require('../../src/client-auto-refresh.js');

function fakeClassList() {
  const classes = new Set();
  return {
    add: (...names) => names.forEach(n => classes.add(n)),
    remove: (...names) => names.forEach(n => classes.delete(n)),
    contains: (name) => classes.has(name),
    values: () => [...classes].sort(),
  };
}

function fakeCard(agentId, agentDisplayName) {
  return { dataset: { agentId, agentDisplayName }, classList: fakeClassList(), querySelector: () => null };
}

async function fetchFromHandler(handler, url) {
  const res = {
    statusCode: null,
    body: null,
    setHeader: () => {},
    writeHead: (code) => { res.statusCode = code; },
    end: (body) => { res.body = body; },
  };
  await handler({ method: 'GET', url, headers: {} }, res);
  return { ok: res.statusCode === 200, status: res.statusCode, json: async () => JSON.parse(res.body) };
}

function loadDashboard(handler, cards, extras = [], documentOverrides = {}) {
  const context = {
    console: { log: () => {}, warn: () => {}, error: jest.fn() },
    // Disable the timer-driven loop; tests call performAutoRefresh directly.
    fetch: (url) => url === '/config'
      ? Promise.resolve({ ok: true, json: async () => ({ autoRefresh: { enabled: false, interval: 0 } }) })
      : fetchFromHandler(handler, url),
    document: {
      querySelector: () => null,
      querySelectorAll: (selector) => {
        if (selector === '.agent-card') return cards;
        if (selector === '.usage-extras') return extras;
        return [];
      },
      ...documentOverrides,
    },
    localStorage: { setItem: () => {} },
    autoRefreshConfig: { enabled: false, interval: 0 },
    autoRefreshTimer: null,
    pinnedMetric: null,
    trackedMetric: null,
    highlightTrackedMetric: () => {},
    updateFaviconAndTitle: () => {},
    checkAndNotify: () => {},
    renderHistoryCharts: () => {},
    setTimeout,
    clearInterval,
    setInterval,
  };
  vm.createContext(context);
  vm.runInContext(autoRefreshScript, context);
  context.updatedMetrics = [];
  const updateMetricDOM = context.updateMetricDOM;
  context.updateMetricDOM = metric => {
    context.updatedMetrics.push(metric);
    updateMetricDOM(metric);
  };
  return context;
}

describe('dashboard auto-refresh polling', () => {
  let tank;
  let handler;

  function addClaudeAccount(id, alias, percent, error = null) {
    const agent = tank.createAgent({ provider: 'claude', id, alias, configPath: `/srv/accounts/claude-${id}` });
    agent.usage = {
      session: { label: 'Current session', percent, resetsIn: '1h', resetsAt: '2026-10-03T22:00:00Z', resetsInSeconds: 3600 },
      weeklyAll: null,
      weeklyFable: null,
    };
    agent.error = error;
    agent.lastUpdated = new Date().toISOString();
    tank.agents.set(id, agent);
  }

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    tank = new AgentTank({ autoDiscover: false, autoRefreshEnabled: false });
    addClaudeAccount('work', 'Work', 64);
    addClaudeAccount('personal', 'Personal', 12, 'Timeout waiting for usage data');
    handler = createRequestHandler(tank);
  });

  afterEach(() => {
    tank.stop();
    jest.restoreAllMocks();
  });

  it('updates metrics for each configured account id of the same provider', async () => {
    const dashboard = loadDashboard(handler, [fakeCard('work'), fakeCard('personal')]);

    await dashboard.performAutoRefresh();

    expect(dashboard.console.error).not.toHaveBeenCalled();
    expect(dashboard.updatedMetrics.map(m => [m.metricId, m.agent, m.percent])).toEqual([
      ['work-session', 'work', 64],
      ['personal-session', 'personal', 12],
    ]);
  });

  it('tracks fractional Grok usage on load, manual pin and reload before polling', () => {
    const buttons = ['42.1', '42.9'].map((percent, index) => {
      const agent = ['work', 'personal'][index];
      return {
        dataset: { agent, metricId: `grok:${agent}:weekly`, percent, label: 'Weekly' },
        classList: fakeClassList(),
        closest: () => null,
      };
    });
    const cards = buttons.map(({ dataset }) => fakeCard(dataset.agent, `Grok · ${dataset.agent}`));
    const storage = new Map();
    function openDashboard() {
      const dashboard = loadDashboard(handler, cards, [], {
        querySelectorAll: selector => selector === '.track-btn' ? buttons : selector === '.agent-card' ? cards : [],
        querySelector: selector => buttons.find(btn => selector === `.track-btn[data-metric-id="${btn.dataset.metricId}"]`),
      });
      dashboard.localStorage = {
        getItem: key => storage.get(key),
        setItem: (key, value) => storage.set(key, value),
        removeItem: key => storage.delete(key),
      };
      Object.assign(dashboard, { window: {}, generateProgressFavicon: jest.fn() });
      vm.runInContext(monitorScript, dashboard);
      return dashboard;
    }

    const dashboard = openDashboard();
    expect(dashboard.trackedMetric).toMatchObject({ agent: 'personal', percent: 42.9 });
    expect(dashboard.document.title).toBe('42.9% Grok · personal | Agent Tank');

    dashboard.toggleTracking(buttons[0]);
    expect(JSON.parse(storage.get('pinnedMetric'))).toMatchObject({ agent: 'work', percent: 42.1 });
    expect(dashboard.document.title).toBe('42.1% Grok · work | Agent Tank');

    buttons[0].dataset.percent = '42.3';
    const restored = openDashboard();
    expect(restored.trackedMetric).toMatchObject({ agent: 'work', percent: 42.3 });
    expect(restored.document.title).toBe('42.3% Grok · work | Agent Tank');
    expect(restored.generateProgressFavicon).toHaveBeenCalledWith(42.3, buttons[0].dataset.color);
  });

  it('uses provider branding and aliases for automatic and pinned alerts without changing account IDs', async () => {
    addClaudeAccount('opencode', 'Research', 95);
    const openCode = tank.createAgent({ provider: 'opencode', id: 'constructor', alias: 'Work' });
    openCode.usage = { weekly: { percentUsed: 93 } };
    tank.agents.set('constructor', openCode);
    const cards = [fakeCard('opencode', 'Claude · Research'), fakeCard('constructor', 'OpenCode · Work')];
    const buttons = [
      { agent: 'opencode', metricId: 'opencode-session', percent: 95, label: 'Current session' },
      { agent: 'constructor', metricId: 'constructor-weekly', percent: 93, label: 'Weekly' },
    ].map(dataset => ({ dataset, classList: fakeClassList(), closest: () => null }));
    const storage = new Map();
    const Notification = jest.fn();
    Notification.permission = 'granted';
    const dashboard = loadDashboard(handler, cards, [], {
      querySelectorAll: selector => selector === '.track-btn' ? buttons : selector === '.agent-card' ? cards : [],
      querySelector: selector => buttons.find(btn => selector === `.track-btn[data-metric-id="${btn.dataset.metricId}"]`),
    });
    dashboard.localStorage = {
      getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key),
    };
    Object.assign(dashboard, { window: { Notification }, Notification, generateProgressFavicon: jest.fn() });
    vm.runInContext(monitorScript, dashboard);

    expect(dashboard.document.title).toBe('95% Claude · Research | Agent Tank');
    expect(Notification.mock.calls[0][1].body).toBe('Claude · Research Current session is at 95% usage!');
    dashboard.toggleTracking(buttons[1]);
    expect(dashboard.document.title).toBe('93% OpenCode · Work | Agent Tank');
    expect(Notification.mock.calls[1][1].body).toBe('OpenCode · Work Weekly is at 93% usage!');

    openCode.usage.weekly.percentUsed = 97;
    await dashboard.performAutoRefresh();
    expect(dashboard.document.title).toBe('97% OpenCode · Work | Agent Tank');
    expect(JSON.parse(storage.get('pinnedMetric'))).toMatchObject({ agent: 'constructor', metricId: 'constructor-weekly', percent: 97 });
    expect(Notification).toHaveBeenCalledTimes(2);
    expect(dashboard.console.error).not.toHaveBeenCalled();
  });

  it('refreshes and pins weekly Grok and default-model Codex rows independently', async () => {
    const entries = [['grok', 'work-default', 62], ['codex', 'work', 31]];
    const rows = entries.map(([provider, id, percent]) => {
      const agent = tank.createAgent({ provider, id });
      agent.usage = { weekly: { label: 'Weekly', cycle: 'weekly', percentUsed: 10 } };
      tank.agents.set(id, agent);
      const html = formatUsage(provider, agent.usage, { agentId: id });
      const [rowId, buttonId] = [...html.matchAll(/data-metric-id="([^"]+)"/g)].map(match => match[1]);
      const display = { textContent: 10 };
      const row = {
        dataset: { metricId: rowId }, classList: fakeClassList(), closest: () => null,
        querySelector: selector => selector === '.usage-percent' ? display : null,
      };
      const button = {
        dataset: { metricId: buttonId, agent: id, percent: 10 }, classList: fakeClassList(), closest: () => row,
      };
      agent.usage.weekly.percentUsed = percent;
      return { row, button, display, id, percent };
    });
    const dashboard = loadDashboard(handler, rows.map(({ id }) => fakeCard(id)), [], {
      querySelector(selector) {
        for (const { row, button } of rows) {
          if (selector === `.usage-item[data-metric-id="${row.dataset.metricId}"]`) return row;
          if (selector === `.track-btn[data-metric-id="${button.dataset.metricId}"]`) return button;
        }
        return null;
      },
    });
    const storage = new Map([['pinnedMetric', JSON.stringify({ agent: 'work-default', metricId: rows[0].button.dataset.metricId })]]);
    dashboard.localStorage = {
      getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key),
    };
    Object.assign(dashboard, { window: {}, generateProgressFavicon() {} });
    vm.runInContext(monitorScript, dashboard);
    expect(dashboard.pinnedMetric.metricId).toBe(rows[0].button.dataset.metricId);
    for (const { button, id, percent } of [rows[1], rows[0]]) {
      dashboard.toggleTracking(button);
      await dashboard.performAutoRefresh();
      expect(rows.map(({ display }) => display.textContent)).toEqual([62, 31]);
      expect(JSON.parse(storage.get('pinnedMetric'))).toMatchObject({ metricId: button.dataset.metricId, agent: id, percent });
    }
    expect(dashboard.console.error).not.toHaveBeenCalled();
  });

  const day = 24 * 60 * 60;
  it.each([
    { label: 'Weekly', days: 7 },
    { label: 'Monthly', days: 31, cycleDurationSeconds: 31 * day },
    { label: 'Monthly', days: 30 },
  ])('refreshes the aliased Grok $label row for a $days-day cycle', async ({ label, days, cycleDurationSeconds }) => {
    const id = 'grok-work';
    const cycle = label.toLowerCase();
    const agent = tank.createAgent({ provider: 'grok', id, alias: 'Work Grok' });
    agent.usage = { [cycle]: { label, cycle, percentUsed: 42, resetsIn: '4d' } };
    tank.agents.set(id, agent);

    const html = formatUsage('grok', agent.usage, { agentId: id });
    const metricId = html.match(/data-metric-id="([^"]+)"/)[1];
    const percent = { textContent: html.match(/class="usage-percent">(\d+)</)[1] };
    expect(percent.textContent).toBe('42');
    const [, resetHtml] = html.trim().match(/^<div class="model-container">\s*<div class="usage-item.*?(<div class="reset-info-wrapper".*<\/div>)\s*<\/div>$/s);
    const resetWrapper = { outerHTML: resetHtml };
    expect(resetHtml).toContain('>4d</span>');
    expect(resetHtml).toContain('class="time-progress-fill"');
    const container = { querySelector: selector => selector === '.reset-info-wrapper' ? resetWrapper : null };
    const row = {
      dataset: {}, classList: fakeClassList(),
      closest: selector => selector === '.model-container' ? container : null,
      querySelector: selector => selector === '.usage-percent' ? percent : null,
    };
    const dashboard = loadDashboard(handler, [fakeCard(id)], [], {
      querySelector: selector => selector === `.usage-item[data-metric-id="${metricId}"]` ? row : null,
    });
    dashboard.pinnedMetric = { metricId, percent: 42 };

    const resetsAt = '2030-08-01T00:00:00Z';
    Object.assign(agent.usage[cycle], { percentUsed: 60, resetsIn: '2d', resetsAt, cycleDurationSeconds });
    await dashboard.performAutoRefresh();

    expect(dashboard.console.error).not.toHaveBeenCalled();
    expect(percent.textContent).toBe(60);
    expect(dashboard.trackedMetric).toMatchObject({ metricId: `grok:${id}:${cycle}`, percent: 60, resetsIn: '2d' });
    expect(resetWrapper.outerHTML).toContain('>2d</span>');
    expect(resetWrapper.outerHTML).toContain(`title="${resetsAt}"`);
    const barWidth = () => Number(resetWrapper.outerHTML.match(/class="time-progress-fill" style="width: ([\d.]+)%/)[1]);
    expect(barWidth()).toBeCloseTo(100 * (days - 2) / days);

    agent.usage[cycle].resetsIn = null;
    await dashboard.performAutoRefresh();
    expect(resetWrapper.outerHTML).toContain('class="reset-info-wrapper" style="display:none"');
    expect(resetWrapper.outerHTML).not.toContain('time-progress-fill');

    agent.usage[cycle].resetsIn = '1d';
    await dashboard.performAutoRefresh();
    expect(resetWrapper.outerHTML).toContain('class="reset-info-wrapper">');
    expect(resetWrapper.outerHTML).toContain('>1d</span>');
    expect(barWidth()).toBeCloseTo(100 * (days - 1) / days);
  });

  it.each([
    { provider: 'grok', key: 'weekly', cycle: 'weekly', duration: 7 * day },
    { provider: 'opencode', key: 'fiveHour', cycle: 'fiveHour', duration: 5 * 3600 },
  ])('distinguishes pace, exhaustion and reset on the $provider card', async ({ provider, key, cycle, duration }) => {
    const id = 'quota-account';
    const agent = tank.createAgent({ provider, id });
    tank.agents.set(id, agent);

    let insertedHtml = '';
    const resetValue = {
      set textContent(_) { insertedHtml = ''; },
      insertAdjacentHTML: (_position, html) => { insertedHtml += html; },
    };
    const resetWrapper = {
      style: {},
      querySelector: selector => selector === '.usage-value' ? resetValue : null,
      set outerHTML(html) { insertedHtml = html; },
    };
    const row = {
      dataset: {}, classList: fakeClassList(), querySelector: () => null,
      closest: () => ({ querySelector: () => resetWrapper }),
    };
    const metricId = provider === 'grok' ? 'grok:quota-account:weekly' : 'quota-account-5h';
    const dashboard = loadDashboard(handler, [fakeCard(id)], [], {
      querySelector: selector => selector === `.usage-item[data-metric-id="${metricId}"]` ? row : null,
    });

    for (const [percentUsed, resetsInSeconds, status] of [
      [99.9, duration - 50, 'pace'],
      [100, Math.floor(duration * 0.05), 'exhausted'],
      [100, duration, 'exhausted'],
      [0, duration, 'reset'],
    ]) {
      agent.usage = { [key]: { percentUsed, cycle, label: 'Test quota', resetsIn: '10m', resetsInSeconds } };
      attachPaceEvaluation(provider, agent.usage);
      const html = formatUsage(provider, agent.usage, { agentId: id });

      await dashboard.performAutoRefresh();

      expect(dashboard.console.error).not.toHaveBeenCalled();
      expect(row.dataset.percent).toBe(percentUsed);
      for (const output of [html, insertedHtml]) {
        if (status === 'pace') {
          expect(output).toContain('runs out in < 1m');
          expect(output).not.toContain('limit reached');
        } else if (status === 'exhausted') {
          expect(output).toContain('limit reached');
          expect(output).not.toContain('runs out in');
        } else {
          expect(output).not.toContain('pace-warning');
        }
      }
    }
  });

  it('refreshes the next account after a serialized start-of-cycle warning', async () => {
    const id = 'grok-work';
    const agent = tank.createAgent({ provider: 'grok', id });
    agent.usage = { weekly: { label: 'Weekly', cycle: 'weekly', percentUsed: 20, resetsIn: '8d', resetsInSeconds: 8 * day } };
    attachPaceEvaluation('grok', agent.usage);
    expect(agent.usage.weekly.paceEval.paceRatio).toBe(Infinity);
    const initialHtml = formatUsage('grok', agent.usage);
    expect(initialHtml).toContain('>Fast pace</span>');
    expect(initialHtml).not.toMatch(/runs out in/i);
    tank.agents.set(id, agent);
    addClaudeAccount('following', 'Following', 85);

    const wrapper = {};
    const row = {
      dataset: {}, classList: fakeClassList(), querySelector: () => null,
      closest: () => ({ querySelector: () => wrapper }),
    };
    const following = fakeCard('following');
    const dashboard = loadDashboard(handler, [fakeCard(id), following], [], {
      querySelector: selector => selector === '.usage-item[data-metric-id="grok:grok-work:weekly"]' ? row : null,
    });
    await dashboard.performAutoRefresh();

    expect(dashboard.console.error).not.toHaveBeenCalled();
    expect(wrapper.outerHTML).toContain('>Fast pace</span>');
    expect(wrapper.outerHTML).not.toMatch(/runs out in/i);
    expect(wrapper.outerHTML).toContain('>8d<div');
    expect(following.classList.contains('ok')).toBe(true);
    expect(dashboard.trackedMetric).toMatchObject({ metricId: 'following-session', percent: 85 });
  });

  function openWeeklyGrokDashboard(percentUsed) {
    const id = 'grok-work';
    const agent = tank.createAgent({ provider: 'grok', id });
    agent.usage = { weekly: { label: 'Weekly', cycle: 'weekly', percentUsed, resetsIn: '4d' } };
    tank.agents.set(id, agent);
    const usage = {
      innerHTML: formatUsage('grok', agent.usage, { agentId: id }),
      querySelector(selector) {
        if (selector === '.trackable') return { dataset: { metricId: this.innerHTML.match(/data-metric-id="([^"]+)"/)[1] } };
        return null;
      },
    };
    const card = fakeCard(id);
    card.querySelector = selector => selector === '.usage' ? usage : null;
    const dashboard = loadDashboard(handler, [card]);
    const storage = new Map();
    const Notification = Object.assign(jest.fn(), { permission: 'granted' });
    Object.assign(dashboard, {
      Notification, window: { Notification }, generateDefaultFavicon() {}, generateProgressFavicon() {},
      localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    });
    vm.runInContext(monitorScript, dashboard);
    return { id, agent, dashboard, storage, usage, Notification };
  }

  it('keeps the shared notification flag across Grok billing windows', async () => {
    const { agent, dashboard, storage, Notification } = openWeeklyGrokDashboard(95);
    await dashboard.performAutoRefresh();
    expect(Notification).toHaveBeenCalledTimes(1);
    expect(Notification.mock.calls[0][1].body).toContain('Weekly is at 95%');
    expect(storage.get('notificationSent')).toBe('true');

    agent.usage = { monthly: { label: 'Monthly', cycle: 'monthly', percentUsed: 92 } };
    await dashboard.performAutoRefresh();
    expect(dashboard.trackedMetric.metricId).toBe('grok:grok-work:monthly');
    expect(Notification).toHaveBeenCalledTimes(1);
  });

  it('replaces a pinned weekly Grok row with the monthly window on the loaded dashboard', async () => {
    const { id, agent, dashboard, storage, usage } = openWeeklyGrokDashboard(42);
    dashboard.pinnedMetric = { metricId: `grok:${id}:weekly`, agent: id, label: 'Weekly' };
    await dashboard.performAutoRefresh();
    expect(JSON.parse(storage.get('pinnedMetric')).percent).toBe(42);

    // Hold a weekly response while a newer refresh applies the monthly sample.
    const weeklyUsage = agent.usage;
    const weekly = await fetchFromHandler(handler, '/status');
    let releaseWeekly;
    const slowBody = new Promise(resolve => { releaseWeekly = resolve; });
    const fetch = dashboard.fetch;
    dashboard.fetch = async () => ({ ok: true, json: () => slowBody });
    const slowPoll = dashboard.performAutoRefresh();
    dashboard.fetch = fetch;

    agent.usage = { monthly: { label: 'Monthly', cycle: 'monthly', percentUsed: 78, resetsIn: '12d' } };
    await dashboard.performAutoRefresh();
    expect(usage.innerHTML).toBe(formatUsage('grok', agent.usage, { agentId: id }));
    expect(usage.innerHTML).not.toContain(`grok:${id}:weekly`);
    expect(storage.has('pinnedMetric')).toBe(false);
    expect(dashboard.pinnedMetric).toBeNull();
    expect(dashboard.trackedMetric).toMatchObject({ metricId: `grok:${id}:monthly`, percent: 78, resetsIn: '12d' });

    dashboard.pinnedMetric = dashboard.trackedMetric;
    releaseWeekly(await weekly.json());
    await slowPoll;
    expect(dashboard.pinnedMetric.metricId).toBe(`grok:${id}:monthly`);
    expect(usage.innerHTML).toContain('data-metric-id="grok:grok-work:monthly"');

    dashboard.pinnedMetric = { metricId: 'work-session', agent: 'work', label: 'Session' };
    agent.usage = weeklyUsage;
    await dashboard.performAutoRefresh();
    expect(usage.innerHTML).toBe(formatUsage('grok', weeklyUsage, { agentId: id }));
    expect(dashboard.trackedMetric).toMatchObject({ metricId: 'work-session', percent: 64 });
    expect(JSON.parse(storage.get('pinnedMetric')).metricId).toBe('work-session');
    expect(dashboard.console.error).not.toHaveBeenCalled();
  });

  it('applies each account\'s state to its own agent card', async () => {
    const work = fakeCard('work');
    const personal = fakeCard('personal');
    const dashboard = loadDashboard(handler, [work, personal]);

    await dashboard.performAutoRefresh();

    expect(work.classList.values()).toEqual(['ok']);
    expect(personal.classList.values()).toEqual(['error']);
  });

  it('tracks the highest metric across accounts by configured id', async () => {
    const dashboard = loadDashboard(handler, []);

    await dashboard.performAutoRefresh();

    expect(dashboard.trackedMetric).toMatchObject({ metricId: 'work-session', agent: 'work', percent: 64 });
  });

  it('updates OpenCode Go quota metrics using the ids the card renders', async () => {
    const agent = tank.createAgent({ provider: 'opencode', id: 'go' });
    agent.usage = {
      fiveHour: { percentUsed: 30, percentLeft: 70, resetsAt: '2026-12-10T14:00:00Z', resetsIn: '2h', label: '5h limit' },
      weekly: { percentUsed: 85, percentLeft: 15, resetsAt: '2026-12-13T12:00:00Z', resetsIn: '3d', label: 'Weekly limit' },
      monthly: { percentUsed: 50, percentLeft: 50, resetsAt: '2026-12-25T12:00:00Z', resetsIn: '15d', label: 'Monthly limit' },
    };
    agent.lastUpdated = new Date().toISOString();
    tank.agents.set('go', agent);
    const dashboard = loadDashboard(handler, [fakeCard('go')]);

    await dashboard.performAutoRefresh();

    const goMetrics = dashboard.updatedMetrics
      .filter(m => m.agent === 'go')
      .map(m => [m.metricId, m.percent, m.cycle]);
    expect(goMetrics).toEqual([
      ['go-5h', 30, 'fiveHour'],
      ['go-weekly', 85, 'weekly'],
      ['go-monthly', 50, 'monthly'],
    ]);
    expect(vm.runInContext('CYCLE_DURATIONS.monthly', dashboard)).toBe(30 * 24 * 60 * 60);
  });

  it('clears stale OpenCode rows and pin after usage disappears and shows fresh rows when it returns', async () => {
    const id = 'go';
    const agent = tank.createAgent({ provider: 'opencode', id });
    const usage = {
      innerHTML: '',
      querySelectorAll: () => [...usage.innerHTML.matchAll(/class="usage-item[^"]*"[^>]*data-metric-id="([^"]+)"/g)]
        .map(match => ({ dataset: { metricId: match[1] } })),
    };
    const card = { ...fakeCard(id), querySelector: sel => sel === '.usage' ? usage : null };
    tank.agents.set(id, agent);
    const dashboard = loadDashboard(handler, [card]);

    agent.usage = { weekly: { percentUsed: 85 } };
    usage.innerHTML = formatUsage('opencode', agent.usage, { agentId: id });
    expect(usage.querySelectorAll()).toHaveLength(1);
    dashboard.pinnedMetric = { agent: id, metricId: 'go-weekly' };
    dashboard.clearPinning = jest.fn(() => { dashboard.pinnedMetric = null; });
    agent.usage = null;
    await dashboard.performAutoRefresh();
    expect(dashboard.console.error).not.toHaveBeenCalled();
    expect(usage.innerHTML).toBe('');
    expect(dashboard.clearPinning).toHaveBeenCalledTimes(1);

    agent.usage = { monthly: { percentUsed: 23 } };
    await dashboard.performAutoRefresh();
    expect(usage.innerHTML).toBe(formatUsage('opencode', agent.usage, { agentId: id }));
    expect(dashboard.updatedMetrics).toContainEqual(expect.objectContaining({ metricId: 'go-monthly', percent: 23 }));
  });

  it('resets the actual tracker, browser chrome and text-only footer on last OpenCode credential loss', async () => {
    tank.agents.clear();
    const id = 'go';
    const agent = tank.createAgent({ provider: 'opencode', id });
    tank.agents.set(id, agent);
    const auth = { hidden: true, textContent: '' };
    const error = { hidden: true, textContent: '' };
    const footer = {
      hidden: true,
      querySelector: sel => sel === '.auth-notice' ? auth : sel === '.error-msg' ? error : null,
    };
    const card = { ...fakeCard(id), querySelector: sel => sel === '.card-footer' ? footer : null };
    const dashboard = loadDashboard(handler, [card]);
    const Notification = jest.fn();
    Notification.permission = 'granted';
    Object.assign(dashboard, {
      Notification, window: { Notification }, originalFavicon: null,
      localStorage: { getItem: () => null, setItem: jest.fn(), removeItem: jest.fn() },
      generateDefaultFavicon: jest.fn(), generateProgressFavicon: jest.fn(),
    });
    vm.runInContext(monitorScript, dashboard);
    const old = { agent: id, metricId: 'go-weekly', label: 'Weekly', percent: 99 };
    dashboard.pinnedMetric = old;
    dashboard.trackedMetric = old;
    dashboard.document.title = '99% OpenCode | Agent Tank';
    dashboard.generateDefaultFavicon.mockClear();
    agent.auth = { state: 'unauthenticated', action: 'Log in <now>' };
    agent.error = 'Missing credential';

    await dashboard.performAutoRefresh();

    expect(dashboard.console.error).not.toHaveBeenCalled();
    expect(dashboard.pinnedMetric).toBeNull();
    expect(dashboard.trackedMetric).toBeNull();
    expect(dashboard.document.title).toBe('Agent Tank');
    expect(dashboard.generateDefaultFavicon).toHaveBeenCalledTimes(1);
    expect(Notification).not.toHaveBeenCalled();
    expect(footer.hidden).toBe(false);
    expect(auth).toEqual({ hidden: false, textContent: 'Log in <now>' });
    expect(error.hidden).toBe(true);

    agent.auth = null;
    await dashboard.performAutoRefresh();
    expect(error).toEqual({ hidden: false, textContent: 'Missing credential' });
    expect(auth).toEqual({ hidden: true, textContent: '' });
    agent.error = null;
    await dashboard.performAutoRefresh();
    expect(footer.hidden).toBe(true);
    expect(error).toEqual({ hidden: true, textContent: '' });
  });

  describe('context window and credits rows', () => {
    function addCodexAccount(id, usage) {
      const agent = tank.createAgent({ provider: 'codex', id, alias: id });
      agent.usage = usage;
      agent.lastUpdated = new Date().toISOString();
      tank.agents.set(id, agent);
      return agent;
    }

    function fakeExtras(agentId) {
      return { dataset: { agentId }, innerHTML: '', style: { display: 'none' } };
    }

    it('fills in a Codex card\'s rows after an XHR refresh', async () => {
      addCodexAccount('codex', {
        fiveHour: null,
        weekly: { percentUsed: 81, percentLeft: 19, resetsIn: '4d 2h' },
        model: 'GPT-6-Astra',
        contextWindow: { percentLeft: 25, usedTokens: 198000, totalTokens: 258000 },
        credits: { remaining: 48405, unit: 'credits' },
      });
      const extras = fakeExtras('codex');
      const dashboard = loadDashboard(handler, [], [extras]);

      await dashboard.performAutoRefresh();

      expect(extras.style.display).toBe('');
      expect(extras.innerHTML).toContain('Context window');
      expect(extras.innerHTML).toContain('198K / 258K');
      expect(extras.innerHTML).toContain('48,405 credits');
    });

    it('redraws the rows with new values and hides them once they disappear', async () => {
      const agent = addCodexAccount('codex', {
        weekly: { percentUsed: 10 },
        contextWindow: { usedTokens: 10000, totalTokens: 258000 },
        credits: { remaining: 100 },
      });
      const extras = fakeExtras('codex');
      const dashboard = loadDashboard(handler, [], [extras]);

      await dashboard.performAutoRefresh();
      expect(extras.innerHTML).toContain('10K / 258K');
      expect(extras.innerHTML).toContain('100 credits');

      agent.usage = { weekly: { percentUsed: 12 }, contextWindow: { usedTokens: 50000, totalTokens: 258000 }, credits: { remaining: 90 } };
      await dashboard.performAutoRefresh();
      expect(extras.innerHTML).toContain('50K / 258K');
      expect(extras.innerHTML).toContain('90 credits');

      agent.usage = { weekly: { percentUsed: 12 } };
      await dashboard.performAutoRefresh();
      expect(extras.innerHTML).toBe('');
      expect(extras.style.display).toBe('none');
    });

    it('leaves a Claude card without a known model hidden', async () => {
      const extras = fakeExtras('work');
      const dashboard = loadDashboard(handler, [], [extras]);

      await dashboard.performAutoRefresh();

      expect(extras.innerHTML).toBe('');
      expect(extras.style.display).toBe('none');
    });
  });
});
