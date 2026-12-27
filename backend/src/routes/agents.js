// AI Agents CRUD + runs viewer.
//
// Single-owner system, same pattern as whatsappAccounts.js: every authenticated
// request is the owner. Agents no longer carry their own API key — they
// reference a workspace-wide credential in coexistence.ai_models by FK
// (ai_model_id). The provider comes from that joined row; decryption happens in
// the engine at run time. Agents have a draft/active lifecycle: a 'draft' is
// saved with incomplete config (e.g. before a model is connected) and never
// handles live traffic until completed and activated.

const { Router } = require('express');
const pool = require('../db');
const { adminOnly } = require('../middleware/access');
const { agentForUser } = require('../services/agentToolRedaction');

const router = Router();

const SUPPORTED_PROVIDERS = new Set(['anthropic', 'openai']);

// Rows from the list/get queries carry joined ai_models columns aliased
// ai_provider / ai_label so the UI can render "OpenAI — My key" without a
// second round-trip.
function agentShape(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    systemPrompt: row.system_prompt,
    aiModelId: row.ai_model_id,
    aiProvider: row.ai_provider || null,
    aiModelLabel: row.ai_label || null,
    llmModel: row.llm_model,
    status: row.status || 'active',
    waAccountId: row.wa_account_id,
    isActive: row.is_active,
    contextWindowMessages: row.context_window_messages,
    maxToolIterations: row.max_tool_iterations,
    transcribeAudio: !!row.transcribe_audio,
    acceptImages: !!row.accept_images,
    triggerMode: row.trigger_mode || 'any',
    triggerKeyword: row.trigger_keyword || '',
    triggerMatchType: row.trigger_match_type || 'contains',
    triggerCaseSensitive: !!row.trigger_case_sensitive,
    triggerSessionMinutes: row.trigger_session_minutes != null ? row.trigger_session_minutes : 30,
    mediaGroups: Array.isArray(row.media_groups) ? row.media_groups : [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Coerce a raw match type to one of the supported values.
function cleanMatchType(v) {
  return ['exact', 'contains', 'starts'].includes(v) ? v : 'contains';
}

// Coerce a raw string into a sane http(s) URL, or null if it doesn't look like one.
function normalizeUrl(raw) {
  let u = String(raw || '').trim();
  if (!u) return null;
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u; // tolerate "example.com"
  if (!/^https?:\/\/[^\s.]+\.[^\s]+$/i.test(u)) return null; // must have a dot/host
  return u.slice(0, 2048);
}

// Normalize the media_groups payload: keep only well-formed
// { description, mediaIds:[int], links:[url], templateId } groups that have a
// description AND at least one media id, link, OR an attached template (empty
// rows from the editor are dropped). `templateId` lets a group also fire an
// approved WhatsApp template when the agent sends it.
function normalizeMediaGroups(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map(g => {
      const tId = parseInt(g?.templateId, 10);
      return {
        description: typeof g?.description === 'string' ? g.description.trim().slice(0, 500) : '',
        mediaIds: Array.isArray(g?.mediaIds)
          ? [...new Set(g.mediaIds.map(n => parseInt(n, 10)).filter(Number.isInteger))]
          : [],
        links: Array.isArray(g?.links)
          ? [...new Set(g.links.map(normalizeUrl).filter(Boolean))].slice(0, 20)
          : [],
        templateId: Number.isInteger(tId) ? tId : null,
        templateName: typeof g?.templateName === 'string' ? g.templateName.slice(0, 200) : null,
        templateLanguage: typeof g?.templateLanguage === 'string' ? g.templateLanguage.slice(0, 20) : null,
      };
    })
    .filter(g => g.description && (g.mediaIds.length > 0 || g.links.length > 0 || g.templateId != null));
}

// Resolve + validate an ai_models row. Returns the row, or null if not found.
async function getAiModel(id) {
  if (id == null || id === '') return null;
  const { rows } = await pool.query(
    'SELECT id, provider FROM coexistence.ai_models WHERE id = $1',
    [id],
  );
  return rows[0] || null;
}

// Re-fetch one agent with the joined provider columns so mutation responses
// carry the same shape as the list/get endpoints.
async function fetchAgent(id) {
  const { rows } = await pool.query(
    `SELECT a.*, am.provider AS ai_provider, am.label AS ai_label
       FROM coexistence.agents a
       LEFT JOIN coexistence.ai_models am ON am.id = a.ai_model_id
      WHERE a.id = $1`,
    [id],
  );
  return agentShape(rows[0]);
}

function toolShape(row) {
  return {
    id: row.id,
    agentId: row.agent_id,
    toolType: row.tool_type,
    config: row.config || {},
    isEnabled: row.is_enabled,
    createdAt: row.created_at,
  };
}

/* ----------------------- tool config validation ---------------------- */

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const PARAM_LOCATIONS = new Set(['path', 'query', 'body', 'header']);
const PARAM_TYPES = new Set(['string', 'number', 'boolean']);

class ToolError extends Error {} // thrown → 400

// Validate + normalise an http_request tool config. The admin owns method/url/
// static headers; the agent's LLM only fills the declared params at call time.
function validateHttpConfig(cfg = {}) {
  const label = String(cfg.label || '').trim();
  if (!label) throw new ToolError('Give the HTTP tool a name (label).');
  const description = String(cfg.description || '').trim();
  if (!description) throw new ToolError('Describe when the agent should use this HTTP tool — the AI needs it to decide.');

  const method = String(cfg.method || 'GET').trim().toUpperCase();
  if (!HTTP_METHODS.has(method)) throw new ToolError(`Method must be one of ${[...HTTP_METHODS].join(', ')}.`);

  const url = normalizeUrl(cfg.url);
  if (!url) throw new ToolError('Enter a valid http(s) URL for the HTTP tool.');

  const headers = Array.isArray(cfg.headers)
    ? cfg.headers.map(h => ({ k: String(h?.k || '').trim(), v: String(h?.v ?? '').trim() })).filter(h => h.k).slice(0, 30)
    : [];

  const seen = new Set();
  const params = Array.isArray(cfg.params)
    ? cfg.params.map((p, idx) => {
        const name = String(p?.name || '').trim();
        if (!name) throw new ToolError(`Parameter #${idx + 1} needs a name.`);
        if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) throw new ToolError(`Parameter "${name}" must be a simple identifier (letters, numbers, underscore; no leading digit).`);
        if (seen.has(name)) throw new ToolError(`Duplicate parameter name "${name}".`);
        seen.add(name);
        return {
          name,
          in: PARAM_LOCATIONS.has(p?.in) ? p.in : 'body',
          type: PARAM_TYPES.has(p?.type) ? p.type : 'string',
          description: String(p?.description || '').trim().slice(0, 500),
          required: !!p?.required,
        };
      }).slice(0, 30)
    : [];

  for (const ph of [...url.matchAll(/\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g)].map(m => m[1])) {
    const p = params.find(x => x.name === ph);
    if (!p) throw new ToolError(`URL placeholder {${ph}} has no matching parameter — add a "path" parameter named "${ph}".`);
    if (p.in !== 'path') throw new ToolError(`Parameter "${ph}" is used in the URL path, so its location must be "path".`);
  }

  const timeoutMs = Math.max(1000, Math.min(30000, parseInt(cfg.timeout_ms || 10000, 10) || 10000));
  return { label: label.slice(0, 120), description: description.slice(0, 1000), method, url, headers, params, timeout_ms: timeoutMs };
}

// Validate a tool body by type; returns the cleaned config to persist. Throws
// ToolError (→ 400) on invalid input.
function validateToolConfig(toolType, config) {
  if (toolType === 'google_sheets') {
    const cfg = config;
    if (!cfg.google_account_id || !cfg.spreadsheet_id || !cfg.sheet_name) {
      throw new ToolError('Sheets tool needs google_account_id, spreadsheet_id, sheet_name');
    }
    if (!Array.isArray(cfg.ops) || cfg.ops.length === 0) {
      throw new ToolError('Sheets tool needs at least one op enabled (read/append/update)');
    }
    return cfg;
  }
  if (toolType === 'http_request') {
    return validateHttpConfig(config);
  }
  return config;
}

router.get('/agents', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT a.*,
              am.provider AS ai_provider,
              am.label    AS ai_label,
              (SELECT COUNT(*)::int FROM coexistence.agent_tools t WHERE t.agent_id = a.id) AS tool_count,
              (SELECT MAX(started_at) FROM coexistence.agent_runs r WHERE r.agent_id = a.id) AS last_run_at
         FROM coexistence.agents a
         LEFT JOIN coexistence.ai_models am ON am.id = a.ai_model_id
         ORDER BY a.updated_at DESC`,
    );
    res.json(rows.map(r => ({
      ...agentShape(r),
      toolCount: r.tool_count,
      lastRunAt: r.last_run_at,
    })));
  } catch (err) {
    console.error('[agents] list error:', err.message);
    res.status(500).json({ error: 'Failed to list agents' });
  }
});

router.get('/agents/:id', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT a.*, am.provider AS ai_provider, am.label AS ai_label
         FROM coexistence.agents a
         LEFT JOIN coexistence.ai_models am ON am.id = a.ai_model_id
        WHERE a.id = $1`,
      [req.params.id],
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Not found' });

    const { rows: tools } = await pool.query(
      `SELECT * FROM coexistence.agent_tools WHERE agent_id = $1 ORDER BY id`,
      [req.params.id],
    );
    // Tool configs hold secrets (HTTP auth headers): non-admins get them redacted.
    res.json(agentForUser(req.user, {
      ...agentShape(rows[0]),
      tools: tools.map(toolShape),
    }));
  } catch (err) {
    console.error('[agents] get error:', err.message);
    res.status(500).json({ error: 'Failed to fetch agent' });
  }
});

router.post('/agents', adminOnly, async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.name || !b.systemPrompt) {
      return res.status(400).json({ error: 'name and systemPrompt are required' });
    }
    // A 'draft' may be saved with no model yet (e.g. the operator left to
    // connect an AI model). Anything else is 'active' and must be runnable.
    const status = b.status === 'draft' ? 'draft' : 'active';
    const aiModelId = b.aiModelId || null;
    const llmModel = b.llmModel ? String(b.llmModel).trim() : null;

    if (status === 'active') {
      if (!aiModelId || !llmModel) {
        return res.status(400).json({ error: 'An active agent needs a connected AI model and a model selection.' });
      }
      const model = await getAiModel(aiModelId);
      if (!model) return res.status(400).json({ error: 'Selected AI model no longer exists.' });
      if (!SUPPORTED_PROVIDERS.has(model.provider)) {
        return res.status(400).json({ error: `Provider '${model.provider}' isn't supported by agents.` });
      }
    } else if (aiModelId) {
      // Draft may still reference a model; validate it if provided.
      const model = await getAiModel(aiModelId);
      if (!model) return res.status(400).json({ error: 'Selected AI model no longer exists.' });
    }
    // Drafts never take live traffic.
    const isActive = status === 'active' ? !!b.isActive : false;

    // Trigger config.
    const triggerMode = b.triggerMode === 'keyword' ? 'keyword' : 'any';
    const triggerKeyword = typeof b.triggerKeyword === 'string' ? b.triggerKeyword.trim().slice(0, 200) : '';
    if (status === 'active' && triggerMode === 'keyword' && !triggerKeyword) {
      return res.status(400).json({ error: 'A keyword-triggered agent needs a keyword.' });
    }
    const mediaGroups = normalizeMediaGroups(b.mediaGroups);

    const { rows } = await pool.query(
      `INSERT INTO coexistence.agents
         (name, description, system_prompt, ai_model_id, llm_model,
          status, wa_account_id, is_active,
          context_window_messages, max_tool_iterations,
          trigger_mode, trigger_keyword, trigger_match_type,
          trigger_case_sensitive, trigger_session_minutes, media_groups,
          transcribe_audio, accept_images)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       RETURNING id`,
      [
        b.name.trim(), b.description?.trim() || null,
        b.systemPrompt, aiModelId, llmModel,
        status, b.waAccountId || null, isActive,
        Math.max(1, Math.min(100, parseInt(b.contextWindowMessages || 20, 10))),
        Math.max(1, Math.min(20, parseInt(b.maxToolIterations || 6, 10))),
        triggerMode, triggerKeyword || null, cleanMatchType(b.triggerMatchType),
        !!b.triggerCaseSensitive,
        Math.max(1, Math.min(1440, parseInt(b.triggerSessionMinutes || 30, 10))),
        JSON.stringify(mediaGroups),
        !!b.transcribeAudio,
        !!b.acceptImages,
      ],
    );
    res.status(201).json(await fetchAgent(rows[0].id));
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Another agent is already active on this WhatsApp account. Disable it first.' });
    }
    console.error('[agents] create error:', err.message);
    res.status(500).json({ error: 'Failed to create agent' });
  }
});

router.put('/agents/:id', adminOnly, async (req, res) => {
  try {
    const b = req.body || {};
    const { rows: existing } = await pool.query(
      'SELECT * FROM coexistence.agents WHERE id = $1',
      [req.params.id],
    );
    if (existing.length === 0) return res.status(404).json({ error: 'Not found' });

    const cur = existing[0];
    // Compute the effective post-update values to validate the draft/active
    // invariant: an active agent (status='active' or taking live traffic) must
    // reference a usable AI model + a chosen model.
    const effStatus    = b.status !== undefined ? (b.status === 'draft' ? 'draft' : 'active') : (cur.status || 'active');
    const effModelId   = b.aiModelId !== undefined ? (b.aiModelId || null) : cur.ai_model_id;
    const effLlmModel  = b.llmModel  !== undefined ? (b.llmModel ? String(b.llmModel).trim() : null) : cur.llm_model;
    let   effIsActive  = b.isActive  !== undefined ? !!b.isActive : cur.is_active;
    if (effStatus === 'draft') effIsActive = false; // drafts never take live traffic

    if (effModelId) {
      const model = await getAiModel(effModelId);
      if (!model) return res.status(400).json({ error: 'Selected AI model no longer exists.' });
      if ((effStatus === 'active' || effIsActive) && !SUPPORTED_PROVIDERS.has(model.provider)) {
        return res.status(400).json({ error: `Provider '${model.provider}' isn't supported by agents.` });
      }
    }
    if ((effStatus === 'active' || effIsActive) && (!effModelId || !effLlmModel)) {
      return res.status(400).json({ error: 'An active agent needs a connected AI model and a model selection.' });
    }

    // A keyword-triggered agent that's going live needs a keyword.
    const effTrigMode = b.triggerMode !== undefined ? (b.triggerMode === 'keyword' ? 'keyword' : 'any') : (cur.trigger_mode || 'any');
    const effTrigKeyword = b.triggerKeyword !== undefined ? String(b.triggerKeyword || '').trim() : (cur.trigger_keyword || '');
    if ((effStatus === 'active' || effIsActive) && effTrigMode === 'keyword' && !effTrigKeyword) {
      return res.status(400).json({ error: 'A keyword-triggered agent needs a keyword.' });
    }

    const sets = ['updated_at = NOW()'];
    const params = [];
    let i = 1;
    const push = (col, val) => { sets.push(`${col} = $${i++}`); params.push(val); };

    if (b.name !== undefined) push('name', b.name.trim());
    if (b.description !== undefined) push('description', b.description?.trim() || null);
    if (b.systemPrompt !== undefined) push('system_prompt', b.systemPrompt);
    if (b.aiModelId !== undefined) push('ai_model_id', effModelId);
    if (b.llmModel !== undefined) push('llm_model', effLlmModel);
    if (b.status !== undefined) push('status', effStatus);
    if (b.waAccountId !== undefined) push('wa_account_id', b.waAccountId || null);
    // is_active may be forced false by the draft rule even if the body didn't
    // send it, so push whenever isActive OR status was provided.
    if (b.isActive !== undefined || b.status !== undefined) push('is_active', effIsActive);
    if (b.contextWindowMessages !== undefined) {
      push('context_window_messages', Math.max(1, Math.min(100, parseInt(b.contextWindowMessages, 10) || 20)));
    }
    if (b.transcribeAudio !== undefined) push('transcribe_audio', !!b.transcribeAudio);
    if (b.acceptImages !== undefined) push('accept_images', !!b.acceptImages);
    if (b.maxToolIterations !== undefined) {
      push('max_tool_iterations', Math.max(1, Math.min(20, parseInt(b.maxToolIterations, 10) || 6)));
    }
    if (b.triggerMode !== undefined) push('trigger_mode', effTrigMode);
    if (b.triggerKeyword !== undefined) push('trigger_keyword', effTrigKeyword || null);
    if (b.triggerMatchType !== undefined) push('trigger_match_type', cleanMatchType(b.triggerMatchType));
    if (b.triggerCaseSensitive !== undefined) push('trigger_case_sensitive', !!b.triggerCaseSensitive);
    if (b.triggerSessionMinutes !== undefined) {
      push('trigger_session_minutes', Math.max(1, Math.min(1440, parseInt(b.triggerSessionMinutes, 10) || 30)));
    }
    if (b.mediaGroups !== undefined) push('media_groups', JSON.stringify(normalizeMediaGroups(b.mediaGroups)));

    params.push(req.params.id);
    const { rows } = await pool.query(
      `UPDATE coexistence.agents SET ${sets.join(', ')} WHERE id = $${i} RETURNING id`,
      params,
    );
    res.json(await fetchAgent(rows[0].id));
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Another agent is already active on this WhatsApp account. Disable it first.' });
    }
    console.error('[agents] update error:', err.message);
    res.status(500).json({ error: 'Failed to update agent' });
  }
});

router.delete('/agents/:id', adminOnly, async (req, res) => {
  try {
    const { rowCount } = await pool.query(
      'DELETE FROM coexistence.agents WHERE id = $1',
      [req.params.id],
    );
    if (rowCount === 0) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (err) {
    console.error('[agents] delete error:', err.message);
    res.status(500).json({ error: 'Failed to delete agent' });
  }
});

/* --------------------------- Export / Import -------------------------- */

// Resolve an exported model reference to a local ai_models id: exact id first,
// then provider+label, then provider alone. Returns null when nothing matches.
async function resolveModelId({ aiModelId, aiProvider, aiModelLabel }) {
  if (aiModelId) {
    const m = await getAiModel(aiModelId);
    if (m) return aiModelId;
  }
  if (aiProvider) {
    const { rows } = await pool.query(
      `SELECT id FROM coexistence.ai_models WHERE provider = $1 AND ($2::text IS NULL OR label = $2) ORDER BY id LIMIT 1`,
      [aiProvider, aiModelLabel || null],
    );
    if (rows[0]) return rows[0].id;
    const { rows: any } = await pool.query(
      `SELECT id FROM coexistence.ai_models WHERE provider = $1 ORDER BY id LIMIT 1`,
      [aiProvider],
    );
    if (any[0]) return any[0].id;
  }
  return null;
}

// GET /agents/:id/export — portable JSON (admin-only; the file can carry tool
// secrets like HTTP auth headers).
router.get('/agents/:id/export', adminOnly, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT a.*, am.provider AS ai_provider, am.label AS ai_label
         FROM coexistence.agents a
         LEFT JOIN coexistence.ai_models am ON am.id = a.ai_model_id
        WHERE a.id = $1`,
      [req.params.id],
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Not found' });
    const { rows: tools } = await pool.query(
      `SELECT * FROM coexistence.agent_tools WHERE agent_id = $1 ORDER BY id`,
      [req.params.id],
    );
    const full = agentShape(rows[0]);
    res.json({
      type: 'forgechat.agent',
      version: 1,
      agent: {
        name: full.name,
        description: full.description,
        systemPrompt: full.systemPrompt,
        llmModel: full.llmModel,
        aiProvider: full.aiProvider,
        aiModelLabel: full.aiModelLabel,
        aiModelId: full.aiModelId,
        waAccountId: full.waAccountId,
        contextWindowMessages: full.contextWindowMessages,
        maxToolIterations: full.maxToolIterations,
        transcribeAudio: full.transcribeAudio,
        acceptImages: full.acceptImages,
        triggerMode: full.triggerMode,
        triggerKeyword: full.triggerKeyword,
        triggerMatchType: full.triggerMatchType,
        triggerCaseSensitive: full.triggerCaseSensitive,
        triggerSessionMinutes: full.triggerSessionMinutes,
        mediaGroups: full.mediaGroups,
      },
      tools: tools.map(t => ({ toolType: t.tool_type, config: t.config || {}, isEnabled: t.is_enabled })),
    });
  } catch (err) {
    console.error('[agents] export error:', err.message);
    res.status(500).json({ error: 'Failed to export agent' });
  }
});

// POST /agents/import — create a NEW draft agent from an export file (admin-only).
// Relinks model/number when they resolve here (else clears + warns); re-adds
// every tool (skipping any that fail validation).
router.post('/agents/import', adminOnly, async (req, res) => {
  try {
    const payload = req.body || {};
    if (payload.type !== 'forgechat.agent' || !payload.agent) {
      return res.status(400).json({ error: 'That file is not a ForgeChat agent export.' });
    }
    const a = payload.agent;
    if (!a.name || !a.systemPrompt) {
      return res.status(400).json({ error: 'The export file is missing required agent fields (name / system prompt).' });
    }

    const aiModelId = await resolveModelId(a);
    const llmModel = aiModelId ? (a.llmModel || null) : null;
    let waAccountId = null;
    if (a.waAccountId) {
      const { rows } = await pool.query('SELECT id FROM coexistence.whatsapp_accounts WHERE id = $1', [a.waAccountId]);
      if (rows[0]) waAccountId = a.waAccountId;
    }

    const mediaGroups = normalizeMediaGroups(a.mediaGroups);
    const { rows: ins } = await pool.query(
      `INSERT INTO coexistence.agents
         (name, description, system_prompt, ai_model_id, llm_model,
          status, wa_account_id, is_active,
          context_window_messages, max_tool_iterations,
          trigger_mode, trigger_keyword, trigger_match_type,
          trigger_case_sensitive, trigger_session_minutes, media_groups,
          transcribe_audio, accept_images)
       VALUES ($1,$2,$3,$4,$5,'draft',$6,false,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       RETURNING id`,
      [
        `${a.name} (imported)`.slice(0, 200), a.description?.trim() || null,
        a.systemPrompt, aiModelId, llmModel,
        waAccountId,
        Math.max(1, Math.min(100, parseInt(a.contextWindowMessages || 20, 10))),
        Math.max(1, Math.min(20, parseInt(a.maxToolIterations || 6, 10))),
        (a.triggerMode === 'keyword' ? 'keyword' : 'any'),
        (typeof a.triggerKeyword === 'string' ? a.triggerKeyword.trim().slice(0, 200) : null) || null,
        cleanMatchType(a.triggerMatchType),
        !!a.triggerCaseSensitive,
        Math.max(1, Math.min(1440, parseInt(a.triggerSessionMinutes || 30, 10))),
        JSON.stringify(mediaGroups),
        !!a.transcribeAudio,
        !!a.acceptImages,
      ],
    );
    const newId = ins[0].id;

    const warnings = [];
    if (a.aiModelId && !aiModelId) warnings.push('The AI model from the file was not found here — pick a model before going live.');
    if (a.waAccountId && !waAccountId) warnings.push('The WhatsApp number from the file was not found here — pick a number before going live.');

    for (const t of (Array.isArray(payload.tools) ? payload.tools : [])) {
      try {
        const cleanConfig = validateToolConfig(t.toolType, t.config || {});
        await pool.query(
          `INSERT INTO coexistence.agent_tools (agent_id, tool_type, config, is_enabled) VALUES ($1,$2,$3,$4)`,
          [newId, t.toolType, JSON.stringify(cleanConfig), t.isEnabled !== false],
        );
      } catch (e) {
        warnings.push(`Skipped a ${t.toolType || 'tool'}: ${e.message}`);
      }
    }

    const full = await fetchAgent(newId);
    const { rows: tools } = await pool.query(`SELECT * FROM coexistence.agent_tools WHERE agent_id = $1 ORDER BY id`, [newId]);
    res.status(201).json({ agent: { ...full, tools: tools.map(toolShape) }, warnings });
  } catch (err) {
    console.error('[agents] import error:', err.message);
    res.status(500).json({ error: 'Failed to import agent' });
  }
});

/* --------------------------- Tools (nested) --------------------------- */

router.post('/agents/:id/tools', adminOnly, async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.toolType || !b.config) {
      return res.status(400).json({ error: 'toolType and config are required' });
    }
    let cleanConfig;
    try { cleanConfig = validateToolConfig(b.toolType, b.config); }
    catch (e) { if (e instanceof ToolError) return res.status(400).json({ error: e.message }); throw e; }
    const { rows } = await pool.query(
      `INSERT INTO coexistence.agent_tools (agent_id, tool_type, config, is_enabled)
       VALUES ($1,$2,$3,$4) RETURNING *`,
      [req.params.id, b.toolType, JSON.stringify(cleanConfig), b.isEnabled !== false],
    );
    res.status(201).json(toolShape(rows[0]));
  } catch (err) {
    console.error('[agents] tool create error:', err.message);
    res.status(500).json({ error: 'Failed to add tool' });
  }
});

router.put('/agents/:id/tools/:toolId', adminOnly, async (req, res) => {
  try {
    const b = req.body || {};
    const sets = [];
    const params = [];
    let i = 1;
    if (b.config !== undefined) {
      // Re-validate against the existing tool's type so an edit can't store junk.
      const { rows: cur } = await pool.query(
        'SELECT tool_type FROM coexistence.agent_tools WHERE agent_id = $1 AND id = $2',
        [req.params.id, req.params.toolId],
      );
      if (cur.length === 0) return res.status(404).json({ error: 'Not found' });
      let cleanConfig;
      try { cleanConfig = validateToolConfig(cur[0].tool_type, b.config); }
      catch (e) { if (e instanceof ToolError) return res.status(400).json({ error: e.message }); throw e; }
      sets.push(`config = $${i++}`); params.push(JSON.stringify(cleanConfig));
    }
    if (b.isEnabled !== undefined) { sets.push(`is_enabled = $${i++}`); params.push(!!b.isEnabled); }
    if (sets.length === 0) return res.status(400).json({ error: 'No updatable fields provided' });
    params.push(req.params.id, req.params.toolId);
    const { rows } = await pool.query(
      `UPDATE coexistence.agent_tools SET ${sets.join(', ')}
        WHERE agent_id = $${i++} AND id = $${i} RETURNING *`,
      params,
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Not found' });
    res.json(toolShape(rows[0]));
  } catch (err) {
    console.error('[agents] tool update error:', err.message);
    res.status(500).json({ error: 'Failed to update tool' });
  }
});

router.delete('/agents/:id/tools/:toolId', adminOnly, async (req, res) => {
  try {
    const { rowCount } = await pool.query(
      'DELETE FROM coexistence.agent_tools WHERE agent_id = $1 AND id = $2',
      [req.params.id, req.params.toolId],
    );
    if (rowCount === 0) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (err) {
    console.error('[agents] tool delete error:', err.message);
    res.status(500).json({ error: 'Failed to delete tool' });
  }
});

/* --------------------------- Runs (viewer) ---------------------------- */

router.get('/agents/:id/runs', async (req, res) => {
  try {
    const limit = Math.max(1, Math.min(200, parseInt(req.query.limit || '50', 10)));
    const { rows } = await pool.query(
      `SELECT id, agent_id, contact_number, inbound_message_id, status,
              total_input_tokens, total_output_tokens, final_reply, error_message,
              started_at, ended_at
         FROM coexistence.agent_runs
        WHERE agent_id = $1
        ORDER BY started_at DESC
        LIMIT $2`,
      [req.params.id, limit],
    );
    res.json(rows.map(r => ({
      id: r.id,
      agentId: r.agent_id,
      contactNumber: r.contact_number,
      inboundMessageId: r.inbound_message_id,
      status: r.status,
      totalInputTokens: r.total_input_tokens,
      totalOutputTokens: r.total_output_tokens,
      finalReply: r.final_reply,
      errorMessage: r.error_message,
      startedAt: r.started_at,
      endedAt: r.ended_at,
    })));
  } catch (err) {
    console.error('[agents] runs error:', err.message);
    res.status(500).json({ error: 'Failed to fetch runs' });
  }
});

router.get('/agents/:id/runs/:runId', async (req, res) => {
  try {
    const { rows: runs } = await pool.query(
      `SELECT * FROM coexistence.agent_runs WHERE id = $1 AND agent_id = $2`,
      [req.params.runId, req.params.id],
    );
    if (runs.length === 0) return res.status(404).json({ error: 'Not found' });
    const { rows: steps } = await pool.query(
      `SELECT * FROM coexistence.agent_run_steps WHERE run_id = $1 ORDER BY step_index`,
      [req.params.runId],
    );
    const r = runs[0];
    res.json({
      id: r.id,
      agentId: r.agent_id,
      contactNumber: r.contact_number,
      inboundMessageId: r.inbound_message_id,
      status: r.status,
      totalInputTokens: r.total_input_tokens,
      totalOutputTokens: r.total_output_tokens,
      finalReply: r.final_reply,
      errorMessage: r.error_message,
      startedAt: r.started_at,
      endedAt: r.ended_at,
      steps: steps.map(s => ({
        id: s.id,
        stepIndex: s.step_index,
        stepType: s.step_type,
        toolType: s.tool_type,
        input: s.input,
        output: s.output,
        status: s.status,
        latencyMs: s.latency_ms,
        errorMessage: s.error_message,
        createdAt: s.created_at,
      })),
    });
  } catch (err) {
    console.error('[agents] run detail error:', err.message);
    res.status(500).json({ error: 'Failed to fetch run' });
  }
});

/* --------------------------- Test chat (preview) ---------------------- */
const os = require('os');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { runAgentTest, transcribeForAgent } = require('../engine/agentEngine');
const audioUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

// POST /agents/:id/test  body: { messages: [{role:'user'|'assistant', content}] }
//
// In-app dry run of an agent. Runs the LLM loop with real tool execution
// (Sheets append/read/update WILL hit the real spreadsheet — operators are
// expected to point a test agent at a test sheet) but skips the WhatsApp send
// and skips agent_runs persistence so the run history stays clean. Returns
// the reply text + the per-step trace.
router.post('/agents/:id/test', adminOnly, async (req, res) => {
  try {
    const messages = req.body?.messages;
    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: 'messages must be a non-empty array of {role,content}' });
    }
    const result = await runAgentTest({ agentId: req.params.id, messages });
    res.json(result);
  } catch (err) {
    console.error('[agents] test error:', err.message);
    res.status(500).json({ error: err.message || 'Agent test failed' });
  }
});

// POST /agents/:id/test/transcribe  (multipart: audio) — transcribe a voice note
// recorded in the test chat, using the agent's OpenAI key. Returns { text }.
router.post('/agents/:id/test/transcribe', adminOnly, audioUpload.single('audio'), async (req, res) => {
  let tmpPath = null;
  try {
    if (!req.file?.buffer?.length) return res.status(400).json({ error: 'No audio uploaded' });
    const mime = req.file.mimetype || '';
    const ext = mime.includes('ogg') ? 'ogg'
      : (mime.includes('mp4') || mime.includes('m4a')) ? 'm4a'
      : mime.includes('mpeg') ? 'mp3'
      : mime.includes('wav') ? 'wav'
      : 'webm';
    tmpPath = path.join(os.tmpdir(), `agent-test-${Date.now()}-${Math.round(Math.random() * 1e6)}.${ext}`);
    fs.writeFileSync(tmpPath, req.file.buffer);
    const text = await transcribeForAgent({ agentId: req.params.id, filePath: tmpPath });
    res.json({ text: text || '' });
  } catch (err) {
    console.error('[agents] test transcribe error:', err.message);
    res.status(500).json({ error: err.message || 'Transcription failed' });
  } finally {
    if (tmpPath) { try { fs.unlinkSync(tmpPath); } catch { /* ignore */ } }
  }
});

module.exports = { router };
