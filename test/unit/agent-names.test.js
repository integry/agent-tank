const { getAgentDisplayName } = require('../../src/agent-names');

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

  it.each([
    ['constructor', 'Constructor'],
    ['toString', 'ToString'],
    ['hasOwnProperty', 'HasOwnProperty'],
    ['__proto__', '__proto__'],
  ])('does not use an inherited object property as the label for %s', (provider, name) => {
    expect(getAgentDisplayName(provider)).toBe(name);
  });

});
