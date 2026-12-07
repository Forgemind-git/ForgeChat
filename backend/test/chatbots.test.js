'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const pool = require('../src/db');
const { router, sanitizeConfig, SUPPORTED_NODE_TYPES } = require('../src/routes/chatbots');

function buildKeywordMessageAddTagConfig() {
  return {
    nodes: [
      {
        id: 'n1',
        type: 'trigger',
        x: 0,
        y: 0,
        title: 'Trigger: PRICE keyword',
        triggerKind: 'keyword',
        keyword: 'PRICE',
        matchType: 'exact',
        caseSensitive: false,
      },
      {
        id: 'n2',
        type: 'message',
        x: 0,
        y: 180,
        title: 'Message',
        messageMode: 'direct',
        directType: 'text',
        directData: { body: 'Here is our pricing!' },
      },
      {
        id: 'n3',
        type: 'action',
        x: 0,
        y: 360,
        title: 'Add Tag',
        actions: [{ id: 'a1', kind: 'Add Tag', value: 'Hot Lead' }],
      },
    ],
    edges: [
      { from: 'n1', to: 'n2' },
      { from: 'n2', to: 'n3' },
    ],
  };
}

test('SUPPORTED_NODE_TYPES includes all engine-wired node types', () => {
  for (const t of ['trigger', 'message', 'condition', 'delay', 'action']) {
    assert.equal(SUPPORTED_NODE_TYPES.has(t), true, `expected ${t} to be supported`);
  }
});

test('sanitizeConfig preserves keyword -> message -> Add Tag flow', () => {
  const cfg = buildKeywordMessageAddTagConfig();
  const out = sanitizeConfig(cfg);
  assert.deepEqual(out, cfg);
});

test('sanitizeConfig preserves condition branches and delay nodes', () => {
  const cfg = {
    nodes: [
      { id: 'n1', type: 'trigger', triggerKind: 'keyword', keyword: 'HI' },
      { id: 'n2', type: 'condition', matchMode: 'all', rules: [{ source: 'tags', field: 'VIP', op: 'has tag' }] },
      { id: 'n3', type: 'delay', delayMode: 'duration', waitValue: '5', waitUnit: 'minutes' },
      { id: 'n4', type: 'action', actions: [{ id: 'a1', kind: 'Add Tag', value: 'VIP' }] },
      { id: 'n5', type: 'message', messageMode: 'direct', directType: 'text', directData: { body: 'Welcome!' } },
    ],
    edges: [
      { from: 'n1', to: 'n2' },
      { from: 'n2', to: 'n3', fromHandle: 'yes' },
      { from: 'n3', to: 'n5', fromHandle: 'default' },
      { from: 'n2', to: 'n4', fromHandle: 'no' },
    ],
  };

  const out = sanitizeConfig(cfg);
  assert.deepEqual(out, cfg);
});

test('sanitizeConfig preserves disconnected supported nodes and strips unsupported nodes / dangling edges', () => {
  const cfg = {
    nodes: [
      { id: 'n1', type: 'trigger', triggerKind: 'keyword', keyword: 'INFO' },
      { id: 'n2', type: 'handoff', assignMode: 'specific' },
      { id: 'n3', type: 'action', actions: [{ id: 'a1', kind: 'Remove Tag', value: 'Cold' }] },
      null,
      { id: 'n1', type: 'trigger', keyword: 'DUPLICATE_ID' },
    ],
    edges: [
      { from: 'n1', to: 'n2' },
      { from: 'n2', to: 'n3' },
      { from: 'n1', to: 'n1' },
      { from: 'n1', to: 'n3' },
      { from: 'n1', to: 'n3' },
    ],
  };

  const out = sanitizeConfig(cfg);
  assert.deepEqual(out.nodes.map(n => n.id), ['n1', 'n3']);
  assert.equal(out.nodes[0].keyword, 'INFO');
  assert.deepEqual(out.edges, [{ from: 'n1', to: 'n3' }]);
});

test('sanitizeConfig handles empty/nullish configs and clears orphaned edges when nodes is empty', () => {
  assert.equal(sanitizeConfig(null), null);
  assert.equal(sanitizeConfig(undefined), undefined);
  assert.deepEqual(sanitizeConfig({}), {});
  assert.deepEqual(sanitizeConfig({ nodes: [], edges: [{ from: 'n1', to: 'n2' }] }), {
    nodes: [],
    edges: [],
  });
});

async function withChatbotServer(mockQuery, fn) {
  const origQuery = pool.query;
  pool.query = mockQuery;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: 1, role: 'admin' };
    next();
  });
  app.use('/', router);

  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl);
  } finally {
    pool.query = origQuery;
    await new Promise(resolve => server.close(resolve));
  }
}

test('POST /chatbots, PUT /chatbots/:id, and POST /chatbots/import preserve Add Tag action nodes', async () => {
  const persistedConfigs = [];
  const cfg = buildKeywordMessageAddTagConfig();

  await withChatbotServer(async (sql, params) => {
    if (/INSERT INTO coexistence\.chatbots/i.test(sql)) {
      const savedConfig = JSON.parse(params[params.length - 1]);
      persistedConfigs.push(savedConfig);
      return {
        rows: [{
          id: 42,
          name: params[0],
          description: params[1],
          status: 'draft',
          trigger_type: 'keyword',
          config: savedConfig,
        }],
      };
    }
    if (/UPDATE coexistence\.chatbots/i.test(sql)) {
      const savedConfig = JSON.parse(params[4]);
      persistedConfigs.push(savedConfig);
      return {
        rows: [{
          id: Number(params[5]),
          name: 'Tag Flow',
          status: 'draft',
          trigger_type: 'keyword',
          config: savedConfig,
        }],
      };
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  }, async (baseUrl) => {
    const createRes = await fetch(`${baseUrl}/chatbots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Tag Flow', trigger_type: 'keyword', config: cfg }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.deepEqual(created.config, cfg);

    const updateRes = await fetch(`${baseUrl}/chatbots/42`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ config: cfg }),
    });
    assert.equal(updateRes.status, 200);
    const updated = await updateRes.json();
    assert.deepEqual(updated.config, cfg);

    const importRes = await fetch(`${baseUrl}/chatbots/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'forgechat.automation',
        version: 1,
        automation: { name: 'Tag Flow', trigger_type: 'keyword', config: cfg },
      }),
    });
    assert.equal(importRes.status, 201);
    const imported = await importRes.json();
    assert.deepEqual(imported.config, cfg);
  });

  assert.equal(persistedConfigs.length, 3);
  for (const saved of persistedConfigs) {
    assert.deepEqual(saved.nodes.map(n => n.type), ['trigger', 'message', 'action']);
    assert.deepEqual(saved.nodes[2].actions, [{ id: 'a1', kind: 'Add Tag', value: 'Hot Lead' }]);
    assert.deepEqual(saved.edges, cfg.edges);
  }
});
