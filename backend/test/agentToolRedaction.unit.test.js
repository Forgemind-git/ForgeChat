'use strict';

// GET /agents/:id is open to every signed-in user, but tool configs hold
// credentials (CWE-862 report, Dec 2026). These drive the real route handlers
// with the database stubbed: non-admins must never receive a secret, and admins
// must still get the exact values, because the editor saves them back.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-not-a-real-value';

const test = require('node:test');
const assert = require('node:assert/strict');
const { agentForUser, redactToolConfig, redactUrl } = require('../src/services/agentToolRedaction');

const HTTP_CONFIG = {
  label: 'Look up order', description: 'Finds an order', method: 'GET',
  url: 'https://user:pw-SECRET@api.example.com/hooks/path-SECRET?key=query-SECRET',
  headers: [{ k: 'Authorization', v: 'Bearer header-SECRET' }],
  params: [{ name: 'id', in: 'query', type: 'string', description: '', required: true }],
  timeout_ms: 10000,
};

function handlerFor(app, path) {
  const stack = (app._router || app).stack;
  const layer = stack.find(l => l.route && l.route.path === path && l.route.methods.get);
  assert.ok(layer, `route ${path} not found`);
  return layer.route.stack.at(-1).handle;
}

async function call(handler, role) {
  const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await handler({ params: { id: '7' }, query: {}, user: { id: 2, role } }, res);
  return res;
}

async function checkRoute(handler) {
  for (const role of ['bda_sales', 'viewer', 'sales', 'member', undefined]) {
    const res = await call(handler, role);
    assert.equal(res.code, 200, `role=${role} may still open the agent`);
    assert.ok(!JSON.stringify(res.body).includes('SECRET'), `role=${role} received a secret`);
    assert.equal(res.body.tools[0].config.label, 'Look up order');
    assert.equal(res.body.tools[0].config.headers[0].k, 'Authorization');
  }
  const admin = await call(handler, 'admin');
  assert.equal(admin.code, 200);
  assert.deepEqual(admin.body.tools[0].config, HTTP_CONFIG, 'admin gets the real config');
}

test('redactUrl keeps only the scheme and host', () => {
  assert.equal(redactUrl(HTTP_CONFIG.url), 'https://api.example.com/••••••••');
  assert.equal(redactUrl('https://api.example.com'), 'https://api.example.com');
  assert.equal(redactUrl('not a url SECRET'), '••••••••');
  assert.equal(redactUrl(undefined), '');
});

test('unknown tool types and unknown http fields are hidden', () => {
  assert.deepEqual(redactToolConfig('future_tool', { apiKey: 'SECRET' }), {});
  assert.deepEqual(redactToolConfig('constructor', { apiKey: 'SECRET' }), {});
  assert.ok(!('newField' in redactToolConfig('http_request', { ...HTTP_CONFIG, newField: 'SECRET' })));
});

test('malformed configs do not throw, and the input is never mutated', () => {
  for (const c of [null, undefined, 'x', { headers: 'x' }, { headers: [null] }]) redactToolConfig('http_request', c);
  const agent = { id: 7, tools: [{ id: 1, toolType: 'http_request', config: HTTP_CONFIG }] };
  const before = structuredClone(agent);
  agentForUser({ role: 'viewer' }, agent);
  assert.deepEqual(agent, before);
});

test('GET /agents/:id redacts tool secrets for non-admins only', async () => {
  const pool = require('../src/db');
  const agentsModule = require('../src/routes/agents');
  const original = pool.query;
  pool.query = async (sql) => ({
    rows: /agent_tools/.test(sql)
      ? [{ id: 1, agent_id: 7, tool_type: 'http_request', config: HTTP_CONFIG, is_enabled: true }]
      : [{ id: 7, name: 'Demo' }],
  });
  try {
    await checkRoute(handlerFor(agentsModule.router || agentsModule, '/agents/:id'));
  } finally {
    pool.query = original;
  }
});
