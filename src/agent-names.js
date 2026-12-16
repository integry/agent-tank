/**
 * Display names for providers whose product name is not their capitalised key.
 * Used by the server-rendered dashboard and, through `agentNamesScript`, by the
 * browser code that sets the tab title and usage alerts.
 */
const AGENT_DISPLAY_NAMES = {
  agy: 'Antigravity',
  opencode: 'OpenCode',
};

/**
 * @param {string} name - Provider key, e.g. `opencode`
 * @returns {string} Name to show, e.g. `OpenCode`
 */
function getAgentDisplayName(name) {
  if (AGENT_DISPLAY_NAMES[name]) return AGENT_DISPLAY_NAMES[name];
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** The same lookup as browser code, delimited so tests can run it on its own. */
const agentNamesScript = `// <agent-names>
    const AGENT_DISPLAY_NAMES = ${JSON.stringify(AGENT_DISPLAY_NAMES)};
    ${getAgentDisplayName.toString()}
    // </agent-names>`;

module.exports = { AGENT_DISPLAY_NAMES, getAgentDisplayName, agentNamesScript };
