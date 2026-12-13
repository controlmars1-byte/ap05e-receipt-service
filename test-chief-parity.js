'use strict';process.env.CHIEF_PAGE1_MAX='20';process.env.COMPLETED_HOLD_MS='0';
process.env.AUTOPILOT_REPO_FILE='/tmp/nps-test-autopilot-'+process.pid+'.json';process.env.AUTOPILOT_PATH='/tmp/nps-test-autopilot-box-'+process.pid+'.json';process.env.AUTOPILOT_NO_GITHUB='1'; // tests never touch the real watchdog file
process.env.HUB_LANE_RULES = '0'; // legacy suite: pre-lane-rules hub behaviour (lane rules are covered by test-lane-rules.js)
// NPS-212 — three-chief parity (Chief of Dots / Chief of ChatGPT / Chief of Grok). Disposable Postgres only: TEST_DATABASE_URL.
// Same scenario is run for seats dot (DOT_CHIEF, lane 1), astra (ASTRA, lane 1) and grok (MASTER_GROK, lane 6) and the results must be IDENTICAL:
// voice-to-task file entries, 20-slot board with current/next/overflow, webhook refresh + auto-promotion, claim_generation lease renewal,
// crash-park out of the slots into the per-seat parked area, one task.parked alert, manual unpark back into the slots.
const assert = require('assert');
const http = require('http');
const DB = process.env.TEST_DATABASE_URL;
if (!DB || !/@(127\.0\.0\.1|localhost)[:/]/.test(DB) || !/test/i.test(DB)) { console.error('refusing: need a local disposable *test* database (TEST_DATABASE_URL)'); process.exit(2); }
process.env.HUB_LEASE_SECONDS = '30'; process.env.HUB_SWEEP_SECONDS = '0'; process.env.CHIEF_TASK_FEED_ENABLED = 'true';
const WK = ['GROK_AGENT_3', 'DOT_CHIEF', 'DOT_TWO', 'DOT_THREE', 'GEMINI', 'ASTRA', 'GROK_BUILD', 'GROK_AGENT_6', 'MASTER_GROK'];
for (const w of WK) process.env['TOKEN_' + w] = 'test-token-' + w + '-0123456789';
const tok = w => 'test-token-' + w + '-0123456789';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const SEATS = { dot: { lane: 'DOT_CHIEF', laneNo: 1 }, astra: { lane: 'ASTRA', laneNo: 1 }, grok: { lane: 'MASTER_GROK', laneNo: 6 } };
const results = [];
async function test(name, fn) { try { await fn(); results.push(['PASS', name]); console.log('PASS', name); } catch (e) { results.push(['FAIL', name]); console.log('FAIL', name, '\n   ', e.message); } }

(async () => {
  const hookBodies = [];
  const hookSrv = http.createServer((req, res) => { let b = ''; req.on('data', d => b += d); req.on('end', () => { try { hookBodies.push(JSON.parse(b)); } catch (_) {} res.writeHead(200); res.end('ok'); }); });
  await new Promise(r => hookSrv.listen(0, '127.0.0.1', r));
  process.env.HUB_WEBHOOK_URL = 'http://127.0.0.1:' + hookSrv.address().port + '/hook';
  // GitHub is never contacted: raw.githubusercontent.com is served from fixtures, everything else passes through (local servers only).
  const files = {}; const realFetch = globalThis.fetch;
  globalThis.fetch = async (u, o) => { const m = /raw\.githubusercontent\.com\/.*\/chief-backlog\/(\w+)\.json/.exec(String(u)); if (m) { const t = files[m[1]]; return { status: 200, ok: true, text: async () => t }; } if (/github\.com/.test(String(u))) throw new Error('unexpected GitHub call in test'); return realFetch(u, o); };

  const { server, hub } = require('./server');
  const rolling = require('./rollingQueue');
  const { Client } = require('pg'); const admin = new Client({ connectionString: DB }); await admin.connect();
  await admin.query('DROP TABLE IF EXISTS hub_events, hub_tasks, hub_leaderboard, hub_cooldowns, hub_heartbeats, hub_run_bots, hub_role_controls, hub_report_history, hub_clock_events, hub_lease_samples CASCADE');
  const st = await hub.init(DB); assert.ok(st.connected && st.migrated, 'db init ' + JSON.stringify(st));
  await new Promise(r => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (m, p, w, body, hdr) => { const r = await realFetch(base + p, { method: m, headers: Object.assign({ 'Content-Type': 'application/json' }, w ? { Authorization: 'Bearer ' + tok(w) } : {}, hdr || {}), body: body ? JSON.stringify(body) : undefined }); return [r.status, await r.json()]; };
  const q = (s, p) => admin.query(s, p);
  const board = async () => { rolling._state.refreshedAt = Date.now(); const [c, j] = await call('GET', '/hub/chief-tasks'); assert.strictEqual(c, 200, JSON.stringify(j)); return j; };
  const SHA = n => String(n).repeat(40).slice(0, 40);
  let pushN = 0;
  const push = async () => { await sleep(3100); const [c, j] = await call('POST', '/hub/chief-tasks/webhook', null, { ref: 'refs/heads/main', after: SHA(++pushN % 9 + 1), repository: { full_name: 'controlmars1-byte/ap05e-receipt-service' } }, { 'X-GitHub-Event': 'push' }); assert.strictEqual(c, 200, JSON.stringify(j)); };
  const doc = (seat, ids, extra) => JSON.stringify(Object.assign({ chief: seat, window: 20, updated: '2026-12-13 17:00 AEDT', active: ids.map((id, i) => ({ slot: i + 1, task_id: id, title: 'Title ' + id, lane: SEATS[seat].lane, status: 'open' })), backlog: [] }, extra || {}));
  const shape = (j, seat) => { const qs = j.queues[seat]; return { len: qs.length, active: qs.filter(x => x.display_status === 'active').length, next: qs.filter(x => x.display_status === 'next').length, nextSlot: (qs.find(x => x.display_status === 'next') || {}).slot, backlogCount: j.backlog[seat].backlogCount, backlogItems: j.backlog[seat].items.length, slots: qs.map(x => x.slot).join(',') }; };
  const alerts = id => hookBodies.filter(b => b.event === 'task.parked' && b.task_id === id);
  rolling._setOrders({ dot: rolling.parseOrderFile(doc('dot', []), 'dot'), astra: rolling.parseOrderFile(doc('astra', []), 'astra'), grok: rolling.parseOrderFile(doc('grok', []), 'grok') });

  await test('P0 seat mapping: dot/astra/grok map to DOT_CHIEF / ASTRA / MASTER_GROK, all three have a bundled backlog file, window 20, no seat missing', async () => {
    assert.deepStrictEqual(rolling.SEATS.slice().sort(), ['astra', 'dot', 'grok']); assert.strictEqual(rolling.WINDOW, 20);
    for (const s of rolling.SEATS) { assert.strictEqual(rolling.LANES[s], SEATS[s].lane); const j = require('./chief-backlog/' + s + '.json'); assert.strictEqual(j.chief, s); assert.strictEqual(j.window, 20); assert.strictEqual(j.lane, SEATS[s].lane); }
    const j = await board(); for (const s of rolling.SEATS) { assert.ok(Array.isArray(j.queues[s]) && j.backlog[s] && j.parked[s] && j.parked[s].lane === SEATS[s].lane, 'seat present in snapshot: ' + s); }
  });

  await test('P1 voice-to-task: a new entry pushed to chief-backlog/<seat>.json (no hub_tasks row) appears as slot 1 within one webhook refresh, identically for all three chiefs', async () => {
    for (const s of Object.keys(SEATS)) files[s] = doc(s, ['VT-' + s.toUpperCase() + '-02', 'VT-' + s.toUpperCase() + '-01']);
    await push(); const j = await board(); const shapes = [];
    for (const s of Object.keys(SEATS)) { const qs = j.queues[s]; assert.deepStrictEqual(qs.map(x => x.task_id), ['VT-' + s.toUpperCase() + '-02', 'VT-' + s.toUpperCase() + '-01'], s); assert.strictEqual(qs[0].title, 'Title VT-' + s.toUpperCase() + '-02'); assert.strictEqual(qs[0].display_status, 'active'); assert.strictEqual(qs[0].lane, SEATS[s].lane); assert.strictEqual(qs[0].lane_number, SEATS[s].laneNo); shapes.push(JSON.stringify(shape(j, s))); }
    assert.strictEqual(new Set(shapes).size, 1, 'identical shape across chiefs');
    // a file entry marked completed leaves; a task that already has a (completed) hub_tasks row is never resurrected from a stale file
    await call('POST', '/hub/tasks', 'MASTER_GROK', { task_id: 'VT-DOT-01', title: 'x', assigned_to: 'DOT_CHIEF' }); await q("UPDATE hub_tasks SET status='completed' WHERE task_id='VT-DOT-01'");
    assert.ok(!(await board()).queues.dot.some(x => x.task_id === 'VT-DOT-01'), 'finished DB task is not resurrected by the file');
    await q("DELETE FROM hub_tasks WHERE task_id='VT-DOT-01'");
  });

  await test('P2 20-slot board: 24 tasks -> 20 slots, exactly one current(active) + one next, 4 overflow; identical for all three chiefs; claimed task is current', async () => {
    for (const s of Object.keys(SEATS)) { const ids = []; for (let i = 1; i <= 24; i++) { const id = 'PAR-' + s.toUpperCase() + '-' + String(i).padStart(2, '0'); ids.push(id); const [c, jj] = await call('POST', '/hub/tasks', 'MASTER_GROK', { task_id: id, title: 'Title ' + id, assigned_to: SEATS[s].lane }); assert.strictEqual(c, 200, JSON.stringify(jj)); } files[s] = doc(s, ids); }
    await push();
    for (const s of Object.keys(SEATS)) { const [c, j] = await call('POST', '/hub/claim', SEATS[s].lane, { task_id: 'PAR-' + s.toUpperCase() + '-01' }); assert.strictEqual(c, 200, JSON.stringify(j)); assert.strictEqual(j.result.task.claim_generation, 1); }
    const j = await board(); const shapes = Object.keys(SEATS).map(s => JSON.stringify(shape(j, s)));
    assert.strictEqual(new Set(shapes).size, 1, 'identical across chiefs: ' + shapes.join(' | '));
    const sh = JSON.parse(shapes[0]); assert.deepStrictEqual([sh.len, sh.active, sh.next, sh.nextSlot, sh.backlogCount, sh.backlogItems], [20, 1, 1, 2, 4, 4]);
    for (const s of Object.keys(SEATS)) assert.strictEqual(j.queues[s][0].task_id, 'PAR-' + s.toUpperCase() + '-01');
  });

  await test('P3 webhook auto-promotion: marking a slot task completed in the file promotes backlog #1 into the 20, identically for all three chiefs', async () => {
    for (const s of Object.keys(SEATS)) { const d = JSON.parse(files[s]); d.active.find(x => x.task_id === 'PAR-' + s.toUpperCase() + '-03').status = 'completed'; d.updated = '2026-12-13 17:30 AEDT'; files[s] = JSON.stringify(d); }
    await push(); const j = await board(); const shapes = Object.keys(SEATS).map(s => JSON.stringify(shape(j, s)));
    assert.strictEqual(new Set(shapes).size, 1); const sh = JSON.parse(shapes[0]); assert.deepStrictEqual([sh.len, sh.backlogCount], [20, 3]);
    for (const s of Object.keys(SEATS)) { const ids = j.queues[s].map(x => x.task_id); assert.ok(!ids.includes('PAR-' + s.toUpperCase() + '-03')); assert.ok(ids.includes('PAR-' + s.toUpperCase() + '-21'), 'backlog #1 promoted'); }
  });

  for (const s of Object.keys(SEATS)) {
    const lane = SEATS[s].lane, T = 'PAR-' + s.toUpperCase() + '-01', N = s.toUpperCase();
    await test('P4[' + s + '] lease: bound renewal for ' + lane + ' works, stale generation rejected, crash -> parked area (out of the 20 slots, #21 promoted), ONE task.parked alert, no retry, manual unpark returns it', async () => {
      const [cb, jb] = await call('POST', '/hub/heartbeat', lane, { task_id: T, claim_generation: 1 }); assert.ok(cb === 200 || cb === 202, JSON.stringify(jb)); assert.strictEqual(jb.claim_generation, 1);
      const [cs, js] = await call('POST', '/hub/heartbeat', lane, { task_id: T, claim_generation: 7 }); assert.strictEqual(cs, 409); assert.strictEqual(js.code, 'STALE_CLAIM');
      assert.strictEqual((await q("SELECT claim_generation FROM hub_tasks WHERE task_id=$1", [T])).rows[0].claim_generation, 1);
      await q("UPDATE hub_tasks SET claimed_at = now() - interval '9 minutes', lease_expires_at = now() - interval '1 second' WHERE task_id=$1", [T]);
      await Promise.all([hub.sweepNow(), hub.sweepNow(), hub.sweepNow()]);
      const j = await board(); const ids = j.queues[s].map(x => x.task_id);
      assert.ok(!ids.includes(T), 'parked task left the slots'); assert.strictEqual(j.queues[s].length, 20, 'a backlog task was promoted to keep 20 slots'); assert.ok(ids.includes('PAR-' + N + '-22'));
      assert.strictEqual(j.parked[s].count, 1); const p = j.parked[s].items[0]; assert.strictEqual(p.task_id, T); assert.strictEqual(p.worker, lane); assert.ok(/lease expired/.test(p.reason)); assert.ok(p.elapsed_runtime_seconds >= 539 && p.elapsed_runtime_seconds <= 545);
      for (const o of Object.keys(SEATS)) if (o !== s) assert.ok(!j.parked[o].items.some(x => x.task_id === T), 'parked area is per chief');
      const t0 = Date.now(); while (alerts(T).length < 1 && Date.now() - t0 < 5000) await sleep(100); await sleep(600); await Promise.all([hub.sweepNow(), hub.sweepNow()]); await sleep(400);
      assert.strictEqual(alerts(T).length, 1, 'exactly one alert'); const a = alerts(T)[0];
      assert.strictEqual(a.worker, lane); assert.strictEqual(a.title, 'Title ' + T); assert.strictEqual(a.to, 'Tiffany'); assert.ok(a.agent_label.includes('lane ' + SEATS[s].laneNo), a.agent_label); assert.ok(a.elapsed_runtime_seconds >= 539 && a.elapsed_runtime_seconds <= 545);
      assert.strictEqual((await q("SELECT COUNT(*)::int n FROM hub_events WHERE type='TASK_CLAIMED' AND task_id=$1", [T])).rows[0].n, 1, 'never retried');
      assert.strictEqual((await call('POST', '/hub/claim', lane, { task_id: T }))[1].code, 'NOT_OPEN');
      assert.strictEqual((await call('POST', '/hub/unpark', lane === 'MASTER_GROK' ? 'DOT_CHIEF' : 'MASTER_GROK', { task_id: T, note: 'checked' }))[0], 200);
      const j2 = await board(); assert.strictEqual(j2.parked[s].count, 0); assert.strictEqual(j2.queues[s][0].task_id, T, 'unparked task is back in slot 1 by file order'); assert.strictEqual(j2.queues[s].length, 20);
      const [cc, jc] = await call('POST', '/hub/claim', lane, { task_id: T }); assert.strictEqual(cc, 200); assert.strictEqual(jc.result.task.claim_generation, 2);
    });
  }

  await test('P5 exclusive Chief of Grok list keeps working and does not leak to the other seats; parked listed task leaves the exclusive list', async () => {
    rolling._setOrders({ dot: rolling.parseOrderFile(doc('dot', ['PAR-DOT-01']), 'dot'), astra: rolling.parseOrderFile(doc('astra', ['PAR-ASTRA-01']), 'astra'), grok: rolling.parseOrderFile(doc('grok', ['PAR-GROK-01', 'PAR-GROK-02', 'NOT-IN-DB'], { exclusive: true }), 'grok') });
    let j = await board(); assert.deepStrictEqual(j.queues.grok.map(x => x.task_id), ['PAR-GROK-01', 'PAR-GROK-02', 'NOT-IN-DB']); assert.ok(j.queues.dot.length > 1 && j.queues.astra.length > 1, 'non-exclusive seats still follow hub rows after the file order');
    await q("UPDATE hub_tasks SET lease_expires_at = now() - interval '1 second' WHERE task_id='PAR-GROK-01'"); await hub.sweepNow();
    j = await board(); assert.deepStrictEqual(j.queues.grok.map(x => x.task_id), ['PAR-GROK-02', 'NOT-IN-DB']); assert.strictEqual(j.parked.grok.count, 1);
    await call('POST', '/hub/unpark', 'MASTER_GROK', { task_id: 'PAR-GROK-01' });
  });

  const p = results.filter(r => r[0] === 'PASS').length;
  console.log('\n' + p + '/' + results.length + ' passed');
  await hub.close(); hookSrv.close(); await admin.end();
  process.exit(p === results.length ? 0 : 1);
})().catch(e => { console.error('SUITE ERROR', e); process.exit(1); });
