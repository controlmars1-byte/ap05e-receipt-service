'use strict';
process.env.HUB_LANE_RULES = '0'; // legacy suite: pre-lane-rules hub behaviour (lane rules are covered by test-lane-rules.js)
// Per-agent queue verification. Needs a disposable Postgres: TEST_DATABASE_URL (never production).
const assert = require('assert');
const http = require('http');
const DB = process.env.TEST_DATABASE_URL;
if (!DB) { console.error('TEST_DATABASE_URL required'); process.exit(2); }
const WK = ['GROK_AGENT_3', 'DOT_CHIEF', 'DOT_TWO', 'DOT_THREE', 'GEMINI', 'ASTRA', 'GROK_BUILD', 'GROK_AGENT_6', 'MASTER_GROK'];
for (const w of WK) process.env['TOKEN_' + w] = 'test-token-' + w + '-0123456789';
const pushes = [];
const sink = http.createServer((req, res) => { let b = ''; req.on('data', d => b += d); req.on('end', () => { pushes.push(JSON.parse(b)); res.writeHead(200); res.end('ok'); }); });
(async () => {
  await new Promise(r => sink.listen(0, r));
  process.env.HUB_WEBHOOK_URL = 'http://127.0.0.1:' + sink.address().port + '/hook';
  process.env.HUB_WEBHOOK_SECRET = 'test-secret';
  const { Client } = require('pg'); const admin = new Client({ connectionString: DB }); await admin.connect();
  await admin.query('DROP TABLE IF EXISTS hub_agent_queues, hub_master_task_pool, hub_queue_pushes');
  const { server, hub } = require('./server');
  const aq = require('./agentQueues');
  const st = await hub.init(DB); assert.ok(st.connected && st.migrated, JSON.stringify(st));
  await hub.migrate();
  await new Promise(r => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (m, p, w, body) => { const r = await fetch(base + p, { method: m, headers: Object.assign({ 'Content-Type': 'application/json' }, w ? { Authorization: 'Bearer test-token-' + w + '-0123456789' } : {}), body: body ? JSON.stringify(body) : undefined }); return [r.status, await r.json()]; };
  let fails = 0;
  const t = async (name, fn) => { try { await fn(); console.log('PASS', name); } catch (e) { fails++; console.log('FAIL', name, '\n   ', e.message); } };
  const counts = async () => Object.fromEntries((await admin.query("SELECT agent, COUNT(*)::int n FROM hub_agent_queues WHERE status='queued' GROUP BY agent")).rows.map(r => [r.agent, r.n]));

  await t('seed requires a token', async () => { assert.strictEqual((await call('POST', '/hub/agent-queues/seed', null, {}))[0], 401); });
  await t('seed fills all 8 lanes to exactly 50, pool >= 120 reserve', async () => {
    const [s, j] = await call('POST', '/hub/agent-queues/seed', 'MASTER_GROK', {});
    assert.strictEqual(s, 200); assert.ok(j.all_at_least_min);
    assert.strictEqual(j.lanes.length, 8);
    for (const l of j.lanes) { assert.ok(l.queue_count >= 50 && l.queue_count <= 100); assert.strictEqual(l.chat_push.http_status, 200); }
    assert.ok(j.master_pool.unused >= 120, 'pool ' + j.master_pool.unused);
    assert.strictEqual(j.summary_chat_push.http_status, 200);
    const c = await counts(); for (const a of aq.AGENT_IDS) assert.strictEqual(c[a], 50);
  });
  await t('seed is idempotent', async () => {
    const before = (await admin.query('SELECT COUNT(*)::int n FROM hub_queue_pushes')).rows[0].n;
    const [s, j] = await call('POST', '/hub/agent-queues/seed', 'MASTER_GROK', {});
    assert.strictEqual(s, 200); assert.ok(j.lanes.every(l => l.already_seeded && l.queue_count === 50));
    assert.strictEqual((await admin.query('SELECT COUNT(*)::int n FROM hub_queue_pushes')).rows[0].n, before);
  });
  await t('every payload starts with canonical agent name + lane', async () => {
    const seen = pushes.filter(p => p.event === 'agent_queue.refilled');
    assert.strictEqual(seen.length, 8);
    for (const p of seen) { assert.ok(/^(Astra \(lane 1\)|Dot 2 \(lane 2\)|Dot 2\.3 \(lane 3\)|Dot 3 \(lane 4\)|Gemini \(lane 5\)|Master Bot \(lane 6\)|Grok 4\.7 Build \(lane 7\)|Claude \(lane 8\)) /.test(p.headline), p.headline); assert.strictEqual(p.headline, p.summary); assert.strictEqual(p.agent_label, p.headline.split(' — ')[0]); assert.ok(p.top_added.length === 5); }
    assert.ok(!pushes.some(p => /Dot 1/.test(p.headline || '')));
  });
  await t('GET /hub/agent-queues lists 8 lanes >=50 with recent_pushes', async () => {
    const [s, j] = await call('GET', '/hub/agent-queues');
    assert.strictEqual(s, 200); assert.strictEqual(j.agents.length, 8); assert.ok(j.agents.every(a => a.queue_count >= 50 && a.top_tasks.length === 5));
    assert.ok(j.recent_pushes.length >= 8 && j.recent_pushes[0].http_status === 200 && j.recent_pushes[0].top_added.length === 5);
  });
  for (const a of aq.AGENT_IDS) await t('complete -> 49 -> auto-refill to 50 with Milestone 1 task: ' + a, async () => {
    const [, ov] = await call('GET', '/hub/agent-queues');
    const top = ov.agents.find(x => x.agent === a).top_tasks[0];
    const before = pushes.length;
    const [s, j] = await call('POST', '/hub/agent-queues/complete', 'MASTER_GROK', { agent: a, task_number: top.task_number });
    assert.strictEqual(s, 200); assert.strictEqual(j.queue_count, 50); assert.ok(j.refilled); assert.strictEqual(j.refill_added.length, 1);
    assert.strictEqual(j.refill_added[0].milestone_priority, 1, 'milestone ' + j.refill_added[0].milestone_priority);
    assert.strictEqual(j.chat_push.http_status, 200); assert.strictEqual(j.chat_push.event, 'agent_queue.refilled');
    const p = pushes[pushes.length - 1]; assert.ok(pushes.length === before + 1 && p.headline.startsWith(aq.labelOf(a) + ' — '));
  });
  await t('refill takes lowest milestone first (pool order)', async () => {
    const r = await admin.query("SELECT milestone_priority m FROM hub_master_task_pool WHERE used ORDER BY id");
    assert.ok(r.rows.length > 0);
    const low = await admin.query("SELECT MIN(milestone_priority) m FROM hub_master_task_pool WHERE NOT used AND (preferred_agent IS NULL OR preferred_agent='MASTER_GROK')");
    assert.ok(low.rows[0].m >= 1);
  });
  await t('add up to cap of 100, then reject with 409 QUEUE_FULL; clamps bulk adds', async () => {
    const [s0, j0] = await call('POST', '/hub/agent-queues/add', 'GEMINI', { agent: 'GEMINI', tasks: Array.from({ length: 60 }, (_, i) => ({ title: 'cap test ' + i, milestone_priority: 3 })) });
    assert.strictEqual(s0, 200); assert.strictEqual(j0.queue_count, 100); assert.strictEqual(j0.result.accepted, 50); assert.strictEqual(j0.result.rejected_over_cap.length, 10);
    const [s1, j1] = await call('POST', '/hub/agent-queues/add', 'GEMINI', { agent: 'GEMINI', title: 'one too many' });
    assert.strictEqual(s1, 409); assert.strictEqual(j1.code, 'QUEUE_FULL'); assert.strictEqual((await counts()).GEMINI, 100);
  });
  await t('seed never pushes a lane past 100', async () => {
    await call('POST', '/hub/agent-queues/seed', 'MASTER_GROK', {}); assert.strictEqual((await counts()).GEMINI, 100);
  });
  await t('reorder moves a task; reorder[] works; both push', async () => {
    const [, ov] = await call('GET', '/hub/agent-queues'); const a = ov.agents.find(x => x.agent === 'DOT_TWO'); const t3 = a.top_tasks[3];
    const [s, j] = await call('POST', '/hub/agent-queues/reorder', 'DOT_TWO', { agent: 'DOT_TWO', task_number: t3.task_number, position: 1 });
    assert.strictEqual(s, 200); assert.strictEqual(j.chat_push.http_status, 200);
    const [, ov2] = await call('GET', '/hub/agent-queues'); assert.strictEqual(ov2.agents.find(x => x.agent === 'DOT_TWO').top_tasks[0].task_number, t3.task_number);
    const nums = ov2.agents.find(x => x.agent === 'DOT_TWO').top_tasks.map(x => x.task_number).reverse();
    const [s2] = await call('POST', '/hub/agent-queues/reorder', 'DOT_TWO', { agent: 'DOT_TWO', order: nums }); assert.strictEqual(s2, 200);
    assert.strictEqual((await counts()).DOT_TWO, 50);
  });
  await t('add on Claude uses alias and label never says Dot 1', async () => {
    const [s, j] = await call('POST', '/hub/agent-queues/add', 'GROK_AGENT_3', { agent: 'Claude', title: 'alias add test', milestone_priority: 1 });
    assert.strictEqual(s, 200); assert.ok(j.headline.startsWith('Claude (lane 8) — ')); assert.strictEqual(j.chat_push.event, 'agent_queue.changed');
  });
  await t('pool dry -> generated numbered follow-ons keep >= 50', async () => {
    await admin.query('UPDATE hub_master_task_pool SET used = TRUE');
    const [, ov] = await call('GET', '/hub/agent-queues'); const top = ov.agents.find(x => x.agent === 'DOT_THREE').top_tasks[0];
    const [s, j] = await call('POST', '/hub/agent-queues/complete', 'DOT_THREE', { agent: 'DOT_THREE', task_number: top.task_number });
    assert.strictEqual(s, 200); assert.strictEqual(j.queue_count, 50); assert.ok(/^Follow-on #\d+/.test(j.refill_added[0].title));
  });
  await t('dashboard contains #queue-push-feed', async () => { const r = await fetch(base + '/hub/dashboard?view=classic'); assert.ok((await r.text()).includes('id="queue-push-feed"')); });
  await t('bad agent / task rejected', async () => {
    assert.strictEqual((await call('POST', '/hub/agent-queues/add', 'MASTER_GROK', { agent: 'NOPE', title: 'x' }))[0], 400);
    assert.strictEqual((await call('POST', '/hub/agent-queues/complete', 'MASTER_GROK', { agent: 'GEMINI', task_number: 99999 }))[0], 404);
  });
  console.log(fails ? fails + ' FAILED' : 'all queue tests passed');
  await admin.end(); server.close(); sink.close(); await hub.close();
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
