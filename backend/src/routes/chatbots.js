const express = require('express');
const router = express.Router();
const pool = require('../db');
const { requirePermission } = require('../middleware/access');

// Node types wired in backend/src/engine/automationEngine.js (NODE_HANDLERS)
// and exposed in the builder palette. Unwired/legacy node types (e.g. handoff,
// ai, api, subflow) and malformed entries are stripped on save/import.
const SUPPORTED_NODE_TYPES = new Set(['trigger', 'message', 'condition', 'delay', 'action']);

/**
 * Sanitize an automation config before persistence:
 *   - keep all supported node types (trigger, message, condition, delay, action)
 *     with valid non-empty IDs (deduplicated, preserving order and node fields),
 *   - keep valid non-self-loop edges whose endpoints exist in the kept nodes,
 *     preserving branch handles (e.g. 'yes', 'no', 'default', 'btn:0', etc.).
 */
function sanitizeConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return config;
  const rawNodes = Array.isArray(config.nodes) ? config.nodes : [];
  const rawEdges = Array.isArray(config.edges) ? config.edges : [];
  if (rawNodes.length === 0) {
    return rawEdges.length > 0 ? { ...config, nodes: [], edges: [] } : config;
  }

  const keepNodes = [];
  const keptIds = new Set();
  for (const n of rawNodes) {
    if (!n || typeof n !== 'object') continue;
    if (n.id == null || n.id === '') continue;
    if (!SUPPORTED_NODE_TYPES.has(n.type)) continue;
    if (keptIds.has(n.id)) continue;
    keptIds.add(n.id);
    keepNodes.push(n);
  }

  const keepEdges = [];
  const seenEdges = new Set();
  for (const e of rawEdges) {
    if (!e || typeof e !== 'object') continue;
    if (e.from == null || e.to == null || e.from === e.to) continue;
    if (!keptIds.has(e.from) || !keptIds.has(e.to)) continue;
    const handleKey = e.fromHandle || 'default';
    const edgeKey = `${String(e.from)}\0${String(e.to)}\0${String(handleKey)}`;
    if (seenEdges.has(edgeKey)) continue;
    seenEdges.add(edgeKey);
    keepEdges.push(e);
  }

  return { ...config, nodes: keepNodes, edges: keepEdges };
}

/**
 * Legacy helper retained for backend/scripts/migrateLinearAutomations.js.
 */
function sanitizeToLinear(config) {
  if (!config || typeof config !== 'object') return config;
  const nodes = Array.isArray(config.nodes) ? config.nodes : [];
  const edges = Array.isArray(config.edges) ? config.edges : [];
  if (nodes.length === 0) return config;

  const trigger = nodes.find(n => n && n.type === 'trigger') || null;
  const nodeById = new Map(nodes.filter(n => n && n.id != null).map(n => [n.id, n]));
  const adj = {};
  for (const e of edges) {
    if (e && e.from != null) (adj[e.from] = adj[e.from] || []).push(e.to);
  }

  const orderedMessages = [];
  const visited = new Set();
  const dfs = (id) => {
    if (id == null || visited.has(id)) return;
    visited.add(id);
    const n = nodeById.get(id);
    if (n && n.type === 'message') orderedMessages.push(n);
    for (const to of (adj[id] || [])) dfs(to);
  };
  dfs(trigger ? trigger.id : (nodes[0] && nodes[0].id));
  // Append any message nodes not reachable from the trigger (preserve them).
  for (const n of nodes) {
    if (n && n.type === 'message' && !visited.has(n.id)) orderedMessages.push(n);
  }

  const keepNodes = [];
  if (trigger) keepNodes.push(trigger);
  keepNodes.push(...orderedMessages);

  const newEdges = [];
  for (let i = 0; i < keepNodes.length - 1; i++) {
    newEdges.push({ from: keepNodes[i].id, to: keepNodes[i + 1].id, fromHandle: 'default' });
  }

  return { ...config, nodes: keepNodes, edges: newEdges };
}

// GET /chatbots — list all
router.get('/chatbots', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, name, description, status, trigger_type, config, created_at, updated_at
       FROM coexistence.chatbots
       ORDER BY updated_at DESC`
    );
    res.json(rows);
  } catch (err) {
    console.error('[chatbots] list error:', err.message);
    res.status(500).json({ error: 'Failed to fetch chatbots' });
  }
});

// GET /chatbots/:id — single chatbot
router.get('/chatbots/:id', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, name, description, status, trigger_type, config, created_at, updated_at
       FROM coexistence.chatbots WHERE id = $1`,
      [req.params.id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Chatbot not found' });
    res.json(rows[0]);
  } catch (err) {
    console.error('[chatbots] get error:', err.message);
    res.status(500).json({ error: 'Failed to fetch chatbot' });
  }
});

// POST /chatbots — create
router.post('/chatbots', requirePermission('chatbot-builder'), async (req, res) => {
  try {
    const { name, description, status, trigger_type, config } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'Name is required' });
    }
    const { rows } = await pool.query(
      `INSERT INTO coexistence.chatbots (name, description, status, trigger_type, config)
       VALUES ($1,$2,$3,$4,$5)
       RETURNING *`,
      [name.trim(), description || null, status || 'draft', trigger_type || 'keyword', JSON.stringify(sanitizeConfig(config) || {})]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error('[chatbots] create error:', err.message);
    res.status(500).json({ error: 'Failed to create chatbot' });
  }
});

// PUT /chatbots/:id — update
router.put('/chatbots/:id', requirePermission('chatbot-builder'), async (req, res) => {
  try {
    const { name, description, status, trigger_type, config } = req.body;
    if (name !== undefined && !name.trim()) {
      return res.status(400).json({ error: 'Name is required' });
    }
    const { rows } = await pool.query(
      `UPDATE coexistence.chatbots SET
        name = COALESCE($1, name),
        description = $2,
        status = COALESCE($3, status),
        trigger_type = COALESCE($4, trigger_type),
        config = COALESCE($5, config),
        updated_at = NOW()
       WHERE id = $6
       RETURNING *`,
      [name ? name.trim() : null, description, status, trigger_type, config ? JSON.stringify(sanitizeConfig(config)) : null, req.params.id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Chatbot not found' });
    res.json(rows[0]);
  } catch (err) {
    console.error('[chatbots] update error:', err.message);
    res.status(500).json({ error: 'Failed to update chatbot' });
  }
});

// POST /chatbots/:id/duplicate — clone an automation. The copy is always
// created DISABLED ('inactive') so it can't fire until reviewed/enabled.
router.post('/chatbots/:id/duplicate', requirePermission('chatbot-builder'), async (req, res) => {
  try {
    const { rows: src } = await pool.query(
      'SELECT name, description, trigger_type, config FROM coexistence.chatbots WHERE id = $1',
      [req.params.id]
    );
    if (src.length === 0) return res.status(404).json({ error: 'Chatbot not found' });
    const c = src[0];
    const { rows } = await pool.query(
      `INSERT INTO coexistence.chatbots (name, description, status, trigger_type, config)
       VALUES ($1,$2,'inactive',$3,$4)
       RETURNING id, name, description, status, trigger_type, config, created_at, updated_at`,
      [`${c.name} (copy)`, c.description, c.trigger_type, JSON.stringify(c.config || {})]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error('[chatbots] duplicate error:', err.message);
    res.status(500).json({ error: 'Failed to duplicate chatbot' });
  }
});

// GET /chatbots/:id/export — portable automation file (id/timestamps stripped).
router.get('/chatbots/:id/export', requirePermission('chatbot-builder'), async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT name, description, trigger_type, config FROM coexistence.chatbots WHERE id = $1',
      [req.params.id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Chatbot not found' });
    const c = rows[0];
    res.json({
      type: 'forgechat.automation',
      version: 1,
      automation: { name: c.name, description: c.description, trigger_type: c.trigger_type, config: c.config || {} },
    });
  } catch (err) {
    console.error('[chatbots] export error:', err.message);
    res.status(500).json({ error: 'Failed to export chatbot' });
  }
});

// POST /chatbots/import — create a new automation from an export file. Always
// lands DISABLED ('inactive') so it can't fire until reviewed/enabled.
router.post('/chatbots/import', requirePermission('chatbot-builder'), async (req, res) => {
  try {
    const payload = req.body || {};
    if (payload.type !== 'forgechat.automation' || !payload.automation || !payload.automation.name) {
      return res.status(400).json({ error: 'That file is not a ForgeChat automation export.' });
    }
    const a = payload.automation;
    const { rows } = await pool.query(
      `INSERT INTO coexistence.chatbots (name, description, status, trigger_type, config)
       VALUES ($1,$2,'inactive',$3,$4)
       RETURNING id, name, description, status, trigger_type, config, created_at, updated_at`,
      [`${String(a.name).trim()} (imported)`.slice(0, 200), a.description || null, a.trigger_type || 'keyword', JSON.stringify(sanitizeConfig(a.config) || {})]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error('[chatbots] import error:', err.message);
    res.status(500).json({ error: 'Failed to import chatbot' });
  }
});

// DELETE /chatbots/:id
router.delete('/chatbots/:id', requirePermission('chatbot-builder'), async (req, res) => {
  try {
    const { rowCount } = await pool.query(
      'DELETE FROM coexistence.chatbots WHERE id = $1', [req.params.id]
    );
    if (rowCount === 0) return res.status(404).json({ error: 'Chatbot not found' });
    res.json({ ok: true });
  } catch (err) {
    console.error('[chatbots] delete error:', err.message);
    res.status(500).json({ error: 'Failed to delete chatbot' });
  }
});

// GET /chatbots/:id/executions — paginated list of executions for an automation
router.get('/chatbots/:id/executions', async (req, res) => {
  try {
    const automationId = req.params.id;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const offset = (page - 1) * limit;

    // Filters
    const statusFilter = req.query.status;
    const startDate = req.query.startDate;
    const endDate = req.query.endDate;
    const messageStatus = req.query.messageStatus;

    let whereClause = 'WHERE e.automation_id = $1';
    const params = [automationId];
    let paramIdx = 2;

    if (statusFilter && statusFilter !== 'all') {
      whereClause += ` AND e.status = $${paramIdx}`;
      params.push(statusFilter);
      paramIdx++;
    }

    if (startDate) {
      whereClause += ` AND e.started_at >= $${paramIdx}`;
      params.push(new Date(startDate).toISOString());
      paramIdx++;
    }

    if (endDate) {
      whereClause += ` AND e.started_at <= $${paramIdx}`;
      params.push(new Date(endDate).toISOString());
      paramIdx++;
    }

    // Message status filter — find executions where any step has the given wa_message_status
    let joinClause = '';
    if (messageStatus && messageStatus !== 'all') {
      joinClause = `JOIN coexistence.automation_execution_steps s ON s.execution_id = e.id AND s.wa_message_status = $${paramIdx}`;
      params.push(messageStatus);
      paramIdx++;
    }

    const countQuery = messageStatus && messageStatus !== 'all'
      ? `SELECT COUNT(DISTINCT e.id) FROM coexistence.automation_executions e ${joinClause} ${whereClause}`
      : `SELECT COUNT(*) FROM coexistence.automation_executions e ${whereClause}`;

    const countResult = await pool.query(countQuery, params);
    const total = parseInt(countResult.rows[0].count, 10);

    const dataQuery = messageStatus && messageStatus !== 'all'
      ? `SELECT DISTINCT e.id, e.automation_id, e.status, e.trigger_type, e.trigger_data, e.contact_number,
              e.started_at, e.completed_at, e.error_message, e.created_at
       FROM coexistence.automation_executions e
       ${joinClause}
       ${whereClause}
       ORDER BY e.started_at DESC
       LIMIT $${paramIdx} OFFSET $${paramIdx + 1}`
      : `SELECT e.id, e.automation_id, e.status, e.trigger_type, e.trigger_data, e.contact_number,
              e.started_at, e.completed_at, e.error_message, e.created_at
       FROM coexistence.automation_executions e
       ${whereClause}
       ORDER BY e.started_at DESC
       LIMIT $${paramIdx} OFFSET $${paramIdx + 1}`;

    const { rows } = await pool.query(dataQuery, [...params, limit, offset]);

    res.json({
      executions: rows,
      total,
      page,
      totalPages: Math.ceil(total / limit),
    });
  } catch (err) {
    console.error('[chatbots] GET /chatbots/:id/executions error:', err.message);
    res.status(500).json({ error: 'Failed to fetch executions' });
  }
});

// GET /executions/:id — single execution with all steps
router.get('/executions/:id', async (req, res) => {
  try {
    const { rows: execRows } = await pool.query(
      `SELECT id, automation_id, status, trigger_type, trigger_data, contact_number,
              started_at, completed_at, error_message, created_at
       FROM coexistence.automation_executions
       WHERE id = $1`,
      [req.params.id]
    );
    if (execRows.length === 0) return res.status(404).json({ error: 'Execution not found' });

    const { rows: stepRows } = await pool.query(
      `SELECT id, execution_id, node_id, node_type, node_name, input_data, output_data,
              status, started_at, completed_at, error_message, wa_message_id, wa_message_status, created_at
       FROM coexistence.automation_execution_steps
       WHERE execution_id = $1
       ORDER BY started_at ASC`,
      [req.params.id]
    );

    res.json({ ...execRows[0], steps: stepRows });
  } catch (err) {
    console.error('[chatbots] GET /executions/:id error:', err.message);
    res.status(500).json({ error: 'Failed to fetch execution' });
  }
});

// POST /executions/:id/cancel — stop a non-terminal execution. A cancelled
// 'paused' execution will no longer resume when the customer replies (the
// webhook resume only claims rows WHERE status='paused').
router.post('/executions/:id/cancel', requirePermission('chatbot-builder'), async (req, res) => {
  try {
    const { rows } = await pool.query(
      `UPDATE coexistence.automation_executions
          SET status = 'cancelled',
              completed_at = NOW(),
              error_message = COALESCE(error_message, 'Cancelled by user')
        WHERE id = $1 AND status IN ('running', 'paused', 'queued')
        RETURNING *`,
      [req.params.id]
    );
    if (rows.length === 0) {
      return res.status(409).json({ error: 'Execution is already finished — nothing to stop.' });
    }
    res.json(rows[0]);
  } catch (err) {
    console.error('[chatbots] cancel execution error:', err.message);
    res.status(500).json({ error: 'Failed to cancel execution' });
  }
});

module.exports = { router, sanitizeConfig, sanitizeToLinear, SUPPORTED_NODE_TYPES };
