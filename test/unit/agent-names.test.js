const { AGENT_DISPLAY_NAMES, getAgentDisplayName } = require('../../src/agent-names');
const { monitorScript } = require('../../src/client-monitor');

describe('getAgentDisplayName', () => {
  it.each([
    ['agy', 'Antigravity'],
    ['opencode', 'OpenCode'],
    ['grok', 'Grok'],
    ['claude', 'Claude'],
    ['codex', 'Codex'],
  ])('names %s as %s', (provider, name) => {
    expect(getAgentDisplayName(provider)).toBe(name);
  });

  it('capitalises providers without a configured name', () => {
    expect(getAgentDisplayName('newtool')).toBe('Newtool');
  });

  it('gives the browser monitor the same names for tab titles and alerts', () => {
    const run = new Function(`${monitorScript.match(/\/\/ <agent-names>[\s\S]*?\/\/ <\/agent-names>/)[0]}
      return getAgentDisplayName;`);
    const browserName = run();
    for (const provider of [...Object.keys(AGENT_DISPLAY_NAMES), 'claude', 'newtool']) {
      expect(browserName(provider)).toBe(getAgentDisplayName(provider));
    }
    expect(monitorScript).not.toContain("agent === 'agy' ? 'Antigravity'");
  });
});
