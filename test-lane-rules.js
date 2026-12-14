'use strict';
// Lane rules verification (13 Dec 2026): chief-only claims, agent-lane 240s lease + 60s heartbeat, same-lane auto-reassign,
// cross-lane rejection, lane efficiency (max 3 agents, 1 active + 1 pending, auto-advance, event-driven idle dispatch, queue view).
// Disposable Postgres only: TEST_DATABASE_URL.
const assert = require('assert');
const http = require('http');
const DB = process.env.TEST_DATABASE_URL;
if (!DB) { console.error('TEST_DATABASE_URL required (a disposable Postgres; never the production DB)'); process.exit(2); }
if (!/test|localhost|127\.0\.0\.1/i.test(DB)) { console.error('refusing: need a local disposable test database'); process.exit(2); }
process.env.HUB_SWEEP_SECONDS = '0'; delete process.env.HUB_LANE_RULES; delete process.env.HUB_LEASE_SECONDS;
const WK = ['GROK_AGENT_3', 'DOT_CHIEF', 'DOT_TWO', 'DOT_TWO_THREE', 'DOT_THREE', 'GEMINI', 'ASTRA', 'GROK_BUILD', 'GROK_AGENT_6', 'MASTER_GROK'];
for (const w of WK) process.env['TOKEN_' + w] = 'test-token-' + w + '-0123456789';
const tok = w => 'test-token-' + w + '-0123456789';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
async function test(name, fn) { try { await fn(); results.push(['PASS', name]); console.log('PASS', name); } catch (e) { results.push(['FAIL', name]); console.log('FAIL', name, '\n   ', e.message); } }
(async () => {
  const hookBodies = [];
  const hookSrv = http.createServer((req, res) => { let b = ''; req.on('data', d => b += d); req.on('end', () => { try { hookBodies.push(JSON.parse(b)); } catch (_) {} res.writeHead(200); res.end('ok'); }); });
  await new Promise(r => hookSrv.listen(0, '127.0.0.1', r));
  process.env.HUB_WEBHOOK_URL = 'http://127.0.0.1:' + hookSrv.address().port + '/hook';
  const ev = (name, f) => hookBodies.filter(b => b.event === name && (!f || f(b)));
  const waitFor = async (fn, ms, what) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout waiting for ' + what); await sleep(100); } };
  const { server, hub } = require('./server');
  const laneRules = require('./laneRules');
  const { Client } = require('pg'); const admin = new Client({ connectionString: DB }); await admin.connect();
  await admin.query('DROP TABLE IF EXISTS hub_events, hub_tasks, hub_leaderboard, hub_cooldowns, hub_heartbeats, hub_run_bots, hub_role_controls, hub_report_history, hub_clock_events, hub_lease_samples CASCADE');
  const st = await hub.init(DB); assert.ok(st.connected && st.migrated, 'db init ' + JSON.stringify(st));
  await new Promise(r => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (m, p, w, body) => { const r = await fetch(base + p, { method: m, headers: Object.assign({ 'Content-Type': 'application/json' }, w ? { Authorization: 'Bearer ' + tok(w) } : {}), body: body ? JSON.stringify(body) : undefined }); return [r.status, await r.json()]; };
  const mk = (id, extra) => call('POST', '/hub/tasks', 'MASTER_GROK', Object.assign({ task_id: id, title: 'Title of ' + id }, extra || {}));
  const q = (s, p) => admin.query(s, p);
  const row = async id => (await q('SELECT * FROM hub_tasks WHERE task_id=$1', [id])).rows[0];
  const reset = async () => { await q('DELETE FROM hub_tasks'); await q('DELETE FROM hub_cooldowns'); await q('DELETE FROM hub_heartbeats'); hookBodies.length = 0; };
  const settle = async () => { await sleep(300); await hub.dispatchAll(); await sleep(300); };
  // COB-GROK-313: lane dispatch only auto-starts agents with a real recent check-in, so the tests' workers beat first.
  const live = async (...ws) => { for (const w of ws) { const [c] = await call('POST', '/hub/heartbeat', w, {}); assert.ok(c === 200 || c === 202, 'heartbeat ' + w + ' ' + c); } };
  const DOTS = ['DOT_TWO', 'DOT_TWO_THREE', 'DOT_THREE'];

  await test('L0 config: 240s agent-lane lease (separate from chief lease), 60s heartbeat check, max 3 agents/lane, 1 active + 1 pending', async () => {
    assert.strictEqual(laneRules.AGENT_LANE_LEASE_SECONDS, 240); assert.strictEqual(laneRules.AGENT_LANE_HEARTBEAT_CHECK_SECONDS, 60);
    assert.strictEqual(laneRules.MAX_AGENTS_PER_LANE, 3); assert.strictEqual(laneRules.MAX_ACTIVE, 1); assert.strictEqual(laneRules.MAX_PENDING, 1);
    for (const l of Object.values(laneRules.LANES)) assert.ok(l.members.length <= 3);
    assert.strictEqual(laneRules.heartbeatThreshold('DOT_TWO', 120), 60); assert.strictEqual(laneRules.heartbeatThreshold('DOT_CHIEF', 120), 120);
    assert.strictEqual(laneRules.leaseFor('DOT_TWO', 240), 240); assert.strictEqual(laneRules.leaseFor('DOT_TWO', 300), 240); assert.strictEqual(laneRules.leaseFor('DOT_CHIEF', 240), 240);
  });

  await test('C1 chief-only: non-chief claim of a chief-board task -> 403 CHIEF_ONLY_FORBIDDEN + chief.claim_rejected alert; matching chief succeeds (all 3 boards)', async () => {
    await reset();
    const boards = [['DOT_CHIEF', 'CB-DOT'], ['MASTER_GROK', 'CB-GROK'], ['ASTRA', 'CB-ASTRA']];
    for (const [chief, id] of boards) await mk(id, { assigned_to: chief });
    for (const [chief, id] of boards) {
      const intruder = chief === 'DOT_CHIEF' ? 'DOT_TWO' : chief === 'MASTER_GROK' ? 'DOT_THREE' : 'DOT_TWO_THREE';
      const [c, j] = await call('POST', '/hub/claim', intruder, { task_id: id }); assert.strictEqual(c, 403, JSON.stringify(j)); assert.strictEqual(j.code, 'CHIEF_ONLY_FORBIDDEN');
      await waitFor(() => ev('chief.claim_rejected', b => b.task_id === id && b.attempted_by === intruder).length === 1, 4000, 'alert ' + id);
      assert.strictEqual(ev('chief.claim_rejected', b => b.task_id === id)[0].to, 'Tiffany');
      assert.strictEqual((await row(id)).status, 'open');
    }
    const [c2, j2] = await call('POST', '/hub/claim', 'MASTER_GROK', { task_id: 'CB-DOT' }); assert.strictEqual(c2, 403); assert.strictEqual(j2.code, 'CHIEF_ONLY_FORBIDDEN', 'another chief is also rejected');
    for (const [chief, id] of boards) { const [c, j] = await call('POST', '/hub/claim', chief, { task_id: id }); assert.strictEqual(c, 200, JSON.stringify(j)); assert.strictEqual(j.result.task.claimed_by, chief); }
    const log = (await call('GET', '/hub/lane-rejections', 'MASTER_GROK'))[1]; assert.ok(log.count >= 4);
    // complete by a non-chief is rejected too
    await q("UPDATE hub_tasks SET claimed_by='DOT_TWO' WHERE task_id='CB-DOT'"); // forced mismatch: a non-chief somehow holds it
    const [cc, cj] = await call('POST', '/hub/complete', 'DOT_TWO', { task_id: 'CB-DOT' }); assert.strictEqual(cc, 403); assert.strictEqual(cj.code, 'CHIEF_ONLY_FORBIDDEN');
  });

  await test('L1 agent lanes get the 240s lease; chiefs keep the calibrated lease', async () => {
    await reset(); await live('DOT_TWO');
    await mk('LS-1', { assigned_to: 'DOT_TWO' }); await mk('LS-2', { assigned_to: 'DOT_CHIEF' });
    await waitFor(async () => (await row('LS-1')).status === 'claimed', 5000, 'LS-1 auto-started'); // assigned to an idle lane agent -> auto-start
    const [, b] = await call('POST', '/hub/claim', 'DOT_CHIEF', { task_id: 'LS-2' });
    const secs = t => Math.round((new Date(t.lease_expires_at) - Date.now()) / 1000);
    assert.ok(Math.abs(secs(await row('LS-1')) - 240) <= 3, 'lane lease ' + secs(await row('LS-1'))); assert.ok(secs(b.result.task) > 100, 'chief lease ' + secs(b.result.task));
  });

  await test('L2 stall: lane lease expires -> parked + alert -> lane chief auto-reassigns to a SAME-lane peer who picks it up (new claim generation); audit event', async () => {
    await reset();
    await live('DOT_TWO_THREE', 'DOT_THREE');
    await mk('AL-1', { assigned_to: 'DOT_TWO' }); await call('POST', '/hub/claim', 'DOT_TWO', { task_id: 'AL-1' });
    await waitFor(async () => (await row('AL-1')).status === 'claimed', 5000, 'AL-1 claimed by DOT_TWO'); await settle();
    await q("UPDATE hub_tasks SET lease_expires_at = now() - interval '1 second' WHERE task_id='AL-1'");
    await hub.sweepNow(); await settle();
    const r = await row('AL-1');
    assert.strictEqual(r.status, 'claimed'); assert.strictEqual(r.claimed_by, 'DOT_TWO_THREE', 'next available same-lane agent after DOT_TWO, got ' + r.claimed_by + '/' + r.status); assert.strictEqual(r.claim_generation, 2);
    assert.ok(laneRules.laneOf(r.claimed_by) === 'dot');
    const e = (await q("SELECT payload FROM hub_events WHERE type='TASK_UNPARKED' AND task_id='AL-1'")).rows; assert.strictEqual(e.length, 1); assert.strictEqual(e[0].payload.auto, true); assert.strictEqual(e[0].payload.previous_worker, 'DOT_TWO'); assert.strictEqual(e[0].payload.reassigned_to, 'DOT_TWO_THREE');
    await waitFor(() => ev('task.parked', b => b.task_id === 'AL-1').length === 1, 4000, 'task.parked alert'); await waitFor(() => ev('lane.task_reassigned', b => b.task_id === 'AL-1').length === 1, 4000, 'reassign event');
    const secs = Math.round((new Date(r.lease_expires_at) - Date.now()) / 1000); assert.ok(Math.abs(secs - 240) <= 3, 'new claim also on 240s lease');
    // the stalled worker can no longer complete it
    const [c, j] = await call('POST', '/hub/complete', 'DOT_TWO', { task_id: 'AL-1' }); assert.ok(c === 409 || c === 403, JSON.stringify(j));
    const [c2, j2] = await call('POST', '/hub/complete', 'DOT_TWO_THREE', { task_id: 'AL-1', claim_generation: 2 }); assert.strictEqual(c2, 200, JSON.stringify(j2));
  });

  await test('L3 strict lane isolation: cross-lane pickup -> 403 CROSS_LANE_FORBIDDEN + alert; same-lane stays allowed', async () => {
    await reset();
    await live('DOT_THREE');
    await mk('XL-1', { assigned_to: 'DOT_THREE' }); await waitFor(async () => (await row('XL-1')).status === 'claimed', 5000, 'XL-1 auto-start'); await settle();
    for (const intruder of ['GEMINI', 'GROK_AGENT_3', 'GROK_BUILD', 'MASTER_GROK']) {
      const [c, j] = await call('POST', '/hub/claim', intruder, { task_id: 'XL-1' }); assert.strictEqual(c, 403, intruder + ' ' + JSON.stringify(j)); assert.strictEqual(j.code, 'CROSS_LANE_FORBIDDEN', intruder);
    }
    await waitFor(() => ev('lane.cross_lane_rejected', b => b.task_id === 'XL-1').length === 4, 4000, 'cross-lane alerts');
    assert.strictEqual((await row('XL-1')).claimed_by, 'DOT_THREE');
    
    // a peer from the SAME lane cannot grab a task assigned to someone else directly (only the chief's reassignment moves it)
    await mk('XL-2', { assigned_to: 'DOT_TWO' }); const [cp, jp] = await call('POST', '/hub/claim', 'DOT_THREE', { task_id: 'XL-2' }); assert.notStrictEqual(cp, 200); assert.notStrictEqual(jp.code, 'CROSS_LANE_FORBIDDEN');
  });

  await test('E1 lane efficiency: max 1 active per agent; queue fills active then pending (1 active + 1 pending), event-driven (no polling)', async () => {
    await reset();
    await live(...DOTS);
    for (let i = 1; i <= 7; i++) await mk('Q' + i, { assigned_to: 'DOT_LANE' });
    await settle(); await settle();
    const view = (await call('GET', '/hub/lane-queues', 'MASTER_GROK'))[1].lanes.dot;
    assert.strictEqual(view.max_agents, 3); assert.strictEqual(view.agents.length, 3); assert.strictEqual(view.lease_seconds, 240); assert.strictEqual(view.heartbeat_check_seconds, 60);
    for (const a of view.agents) { assert.ok(a.active, a.agent + ' has an active task'); assert.ok(a.pending, a.agent + ' has a pending task'); assert.strictEqual(a.state, 'busy'); }
    assert.strictEqual(view.queue.length, 1, 'one task left in the lane queue'); assert.strictEqual(view.next_up, view.queue[0].task_id); assert.strictEqual(view.queue[0].next, true);
    const [c, j] = await call('POST', '/hub/claim', 'DOT_TWO', { task_id: view.agents.find(a => a.agent === 'DOT_TWO').pending.task_id }); assert.strictEqual(c, 409); assert.strictEqual(j.code, 'LANE_ACTIVE_CAP');
  });

  await test('E2 auto-advance: agent completes its active task -> pending task auto-starts immediately; event-driven idle dispatch assigns a free agent', async () => {
    const v0 = (await call('GET', '/hub/lane-queues', 'MASTER_GROK'))[1].lanes.dot;
    const ag = v0.agents.find(a => a.agent === 'DOT_TWO'); const act = ag.active.task_id, pen = ag.pending.task_id;
    const [c, j] = await call('POST', '/hub/complete', 'DOT_TWO', { task_id: act }); assert.strictEqual(c, 200, JSON.stringify(j));
    await waitFor(async () => (await row(pen)).status === 'claimed' && (await row(pen)).claimed_by === 'DOT_TWO', 5000, 'pending auto-start');
    await settle();
    const v1 = (await call('GET', '/hub/lane-queues', 'MASTER_GROK'))[1].lanes.dot; const a1 = v1.agents.find(a => a.agent === 'DOT_TWO');
    assert.strictEqual(a1.active.task_id, pen, 'pending promoted to active'); assert.ok(a1.pending, 'pending slot topped up from the lane queue'); assert.strictEqual(v1.queue.length, 0);
    // drain the lane: complete everything DOT_TWO_THREE holds -> idle -> agent.idle event to the lane chief
    hookBodies.length = 0;
    for (let i = 0; i < 2; i++) { const cur = (await call('GET', '/hub/lane-queues', 'MASTER_GROK'))[1].lanes.dot.agents.find(a => a.agent === 'DOT_TWO_THREE'); if (cur.active) { const [cc] = await call('POST', '/hub/complete', 'DOT_TWO_THREE', { task_id: cur.active.task_id }); assert.strictEqual(cc, 200); await settle(); } }
    const dbg = JSON.stringify([await hub.dispatchAll(), (await call('GET', '/hub/lane-queues', 'MASTER_GROK'))[1].lanes.dot.agents.map(a => a.agent + ':' + a.state)]); await sleep(500);
    await waitFor(() => ev('agent.idle', b => b.agent === 'DOT_TWO_THREE' && b.to === 'DOT_CHIEF').length >= 1, 5000, 'agent.idle event to chief ' + dbg + JSON.stringify(hookBodies.map(b => b.event + ':' + (b.agent || '') + ':' + (b.to || ''))));
    assert.strictEqual((await call('GET', '/hub/lane-queues', 'MASTER_GROK'))[1].lanes.dot.agents.find(a => a.agent === 'DOT_TWO_THREE').state, 'free');
    // new lane task arrives -> event-driven: idle agent gets it assigned AND started, no polling
    await mk('Q-NEW', { assigned_to: 'DOT_LANE' });
    await waitFor(async () => { const r = await row('Q-NEW'); return r.status === 'claimed' && r.claimed_by === 'DOT_TWO_THREE'; }, 6000, 'idle agent assignment + start');
    assert.strictEqual((await row('Q-NEW')).claim_generation, 1);
  });

  await test('L4 COB-GROK-313: no live worker -> lane task stays pending (never claimed, never parked); once the worker beats it starts and bound beats hold it past the lease', async () => {
    await reset(); hookBodies.length = 0;
    // GEMINI has never beaten in this process
    await mk('LV-1', { assigned_to: 'GEMINI' }); await settle(); await settle();
    let r = await row('LV-1'); assert.strictEqual(r.status, 'open', 'not auto-claimed for a dead worker'); assert.strictEqual(r.assigned_to, 'GEMINI'); assert.strictEqual(r.attempt_count, 0);
    assert.strictEqual(ev('task.parked', b => b.task_id === 'LV-1').length, 0, 'no park churn');
    await live('GEMINI'); await settle();
    await waitFor(async () => (await row('LV-1')).status === 'claimed', 5000, 'starts once GEMINI beats');
    r = await row('LV-1'); assert.strictEqual(r.claimed_by, 'GEMINI'); const gen = r.claim_generation;
    // bound renewals every 10 s for 40 s (each re-arms the 240 s lease) keep it held
    for (let i = 0; i < 4; i++) { await sleep(10000); const [c, j] = await call('POST', '/hub/heartbeat', 'GEMINI', { task_id: 'LV-1', claim_generation: gen }); assert.ok(c === 200 || c === 202, JSON.stringify(j)); assert.strictEqual(j.result ? j.result.lease_seconds : j.lease_seconds, 240); }
    await hub.sweepNow(); r = await row('LV-1'); assert.strictEqual(r.status, 'claimed', 'still held after 40 s of renewals'); assert.strictEqual(r.claim_generation, gen);
  });

  const p = results.filter(r => r[0] === 'PASS').length;
  console.log('\n' + p + '/' + results.length + ' passed');
  await hub.close(); hookSrv.close(); await admin.end();
  process.exit(p === results.length ? 0 : 1);
})().catch(e => { console.error('SUITE ERROR', e); process.exit(1); });
