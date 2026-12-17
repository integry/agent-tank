const fs = require('node:fs');
const path = require('node:path');
const { agentIcons } = require('../../src/icons');

describe('agentIcons', () => {
  it('has a single-colour 24px brand mark for every provider', () => {
    for (const provider of ['claude', 'agy', 'codex', 'grok']) {
      expect(agentIcons[provider]).toMatch(/^<svg class="agent-icon" viewBox="0 0 24 24" fill="currentColor"/);
      expect(agentIcons[provider]).toMatch(/<path d="M[^"]+"/);
    }
  });

  it('uses the Grok mark instead of placeholder glyphs', () => {
    expect(agentIcons.grok).toContain('aria-label="Grok"');
    expect(agentIcons.grok).toContain('M9.27 15.29l7.978-5.897');
  });
});

describe('reset row layout', () => {
  const css = fs.readFileSync(path.join(__dirname, '../../src/status-page.css'), 'utf8');

  it('styles every provider icon with the same muted colour', () => {
    for (const provider of ['claude', 'agy', 'codex', 'grok']) {
      expect(css).toMatch(new RegExp(`\\.agent-${provider} \\.agent-icon,?[^{]*\\{[^}]*color: var\\(--text-tertiary\\)`));
    }
  });

  it('keeps the reset label, time and pace pill on single lines and lets the pill move below', () => {
    expect(css).toMatch(/\.usage-item\.reset-info \.usage-label,\s*\.usage-item\.reset-info \.usage-value \{[^}]*white-space: nowrap/);
    expect(css).toMatch(/\.usage-item\.reset-info \.usage-value \{[^}]*flex-wrap: wrap/);
    expect(css).toMatch(/\.pace-warning \{[^}]*white-space: nowrap[^}]*flex-shrink: 0/);
  });
});
