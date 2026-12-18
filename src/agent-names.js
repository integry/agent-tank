/**
 * Display names for providers whose product name is not their capitalised key.
 * The dashboard gives its browser monitor the same rendered account label.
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
  if (Object.hasOwn(AGENT_DISPLAY_NAMES, name)) return AGENT_DISPLAY_NAMES[name];
  return name.charAt(0).toUpperCase() + name.slice(1);
}

module.exports = { AGENT_DISPLAY_NAMES, getAgentDisplayName };
