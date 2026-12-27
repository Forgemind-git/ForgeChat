// What a signed-in user who is NOT an admin may see of an agent's tools.
//
// Tool configs hold credentials: an http_request tool keeps its auth headers in
// plain text, and its URL can carry a key in the query string, the userinfo or
// the path (webhook URLs). Everyone may open an agent, so the read routes pass
// the agent through here first; admins get it unchanged because the editor
// needs the real values to save them back.
//
// This is an allowlist on purpose: a tool type or config field added later is
// hidden from non-admins until someone decides it is safe to show.

const { isAdmin } = require('../permissions');

const REDACTED = '••••••••';

const SAFE_FIELDS = {
  http_request: ['label', 'description', 'method', 'params', 'timeout_ms'],
  google_sheets: null,   // null = nothing secret in it; the Google login is stored elsewhere
};

/** Scheme and host only. Path, query and userinfo can all contain a key. */
function redactUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    const more = u.pathname !== '/' || u.search || u.hash;
    return `${u.protocol}//${u.host}${more ? `/${REDACTED}` : ''}`;
  } catch {
    return raw ? REDACTED : '';
  }
}

function redactToolConfig(toolType, config) {
  const cfg = config && typeof config === 'object' ? config : {};
  if (!Object.hasOwn(SAFE_FIELDS, toolType)) return {};
  const fields = SAFE_FIELDS[toolType];
  if (fields === null) return cfg;

  const out = {};
  for (const k of fields) if (cfg[k] !== undefined) out[k] = cfg[k];
  if (toolType === 'http_request') {
    out.url = redactUrl(cfg.url);
    out.headers = (Array.isArray(cfg.headers) ? cfg.headers : [])
      .map(h => ({ k: String(h?.k || ''), v: REDACTED }));
  }
  return out;
}

/** The agent as `user` may see it. Never mutates its input. */
function agentForUser(user, agent) {
  if (!agent || isAdmin(user) || !Array.isArray(agent.tools)) return agent;
  return {
    ...agent,
    tools: agent.tools.map(t => ({ ...t, config: redactToolConfig(t.toolType, t.config) })),
  };
}

module.exports = { agentForUser, redactToolConfig, redactUrl, REDACTED };
