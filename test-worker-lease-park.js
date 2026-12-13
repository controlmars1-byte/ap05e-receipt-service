'use strict';
process.env.HUB_LANE_RULES = '0'; // legacy suite: pre-lane-rules hub behaviour (lane rules are covered by test-lane-rules.js)
// NPS-212 — worker lease / crash-park / Tiffany alert verification. Requires a disposable Postgres: TEST_DATABASE_URL (never production).
// One scenario runs in real time (real lease expiry, no faking): the lease is pinned to 30s via HUB_LEASE_SECONDS, the background
// sweeper runs every 1s. All other scenarios back-date lease_expires_at in the disposable DB.
const assert = require('assert');
const http = require('http');
const DB = process.env.TEST_DATABASE_URL;
if (!DB) { console.error('TEST_DATABASE_URL required (a disposable Postgres; never the production DB)'); process.exit(2); }
if (!/test|localhost|127\.0\.0\.1/i.test(DB)) { console.error('refusing: need a local disposable test database'); process.exit(2); }
process.env.HUB_LEASE_SECONDS = '30'; process.env.HUB_SWEEP_SECONDS = '1';
const WK = ['GROK_AGENT_3', 'DOT_CHIEF', 'DOT_TWO', 'DOT_THREE', 'GEMINI', 'ASTRA', 'GROK_BUILD', 'GROK_AGENT_6', 'MASTER_GROK'];
for (const w of WK) process.env['TOKEN_' + w] = 'test-token-' + w + '-0123456789';
const tok = w => 'test-token-' + w + '-0123456789';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
async function test(name, fn) { try { await fn(); results.push(['PASS', name]); console.log('PASS', name); } catch (e) { results.push(['FAIL', name]); console.log('FAIL', name, '\n   ', e.message); } }

(async () => {
  // local capture of the Tiffany alert webhook (the push-hook receiver); never a real endpoint
  const hookBodies = [];
  const hookSrv = http.createServer((req, res) => { let b = ''; req.on('data', d => b += d); req.on('end', () => { try { hookBodies.push(JSON.parse(b)); } catch (_) {} res.writeHead(200); res.end('ok'); }); });
  await new Promise(r => hookSrv.listen(0, '127.0.0.1', r));
  process.env.HUB_WEBHOOK_URL = 'http://127.0.0.1:' + hookSrv.address().port + '/hook';
  const parkedAlerts = id => hookBodies.filter(b => b.event === 'task.parked' && b.task_id === id);
  const waitFor = async (fn, ms, what) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout waiting for ' + what); await sleep(150); } };

  const { server, hub } = require('./server');
  const leasePark = require('./leasePark');
  const { Client } = require('pg'); const admin = new Client({ connectionString: DB }); await admin.connect();
  await admin.query('DROP TABLE IF EXISTS hub_events, hub_tasks, hub_leaderboard, hub_cooldowns, hub_heartbeats, hub_run_bots, hub_role_controls, hub_report_history, hub_clock_events, hub_lease_samples CASCADE');
  const st = await hub.init(DB); assert.ok(st.connected && st.migrated, 'db init ' + JSON.stringify(st));
  await hub.migrate(); await hub.migrate(); // idempotent re-run
  await new Promise(r => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (m, p, w, body) => { const r = await fetch(base + p, { method: m, headers: Object.assign({ 'Content-Type': 'application/json' }, w ? { Authorization: 'Bearer ' + tok(w) } : {}), body: body ? JSON.stringify(body) : undefined }); return [r.status, await r.json()]; };
  const mk = (id, extra) => call('POST', '/hub/tasks', 'MASTER_GROK', Object.assign({ task_id: id, title: 'Title of ' + id }, extra || {}));
  const q = (s, p) => admin.query(s, p);
  const row = async id => (await q('SELECT * FROM hub_tasks WHERE task_id=$1', [id])).rows[0];
  const evN = async (type, id) => (await q('SELECT COUNT(*)::int n FROM hub_events WHERE type=$1 AND task_id=$2', [type, id])).rows[0].n;
  const expire = id => q("UPDATE hub_tasks SET lease_expires_at = now() - interval '1 second' WHERE task_id=$1 AND status='claimed'", [id]);
  const claim = async (w, id) => { const [c, j] = await call('POST', '/hub/claim', w, id ? { task_id: id } : {}); assert.strictEqual(c, 200, JSON.stringify(j)); return j.result.task; };

  assert.strictEqual(leasePark.effective(), 30, 'lease pinned to 30s for this suite');

  // ---------- REAL-TIME crash scenario (runs in the background while the other scenarios execute) ----------
  const T0 = Date.now(); let realCrash;
  await mk('LP-REAL'); const realTask = await claim('DOT_THREE', 'LP-REAL');
  realCrash = (async () => {
    const out = { beats: [] };
    out.gen = realTask.claim_generation;
    await sleep(10000); out.beats.push((await call('POST', '/hub/heartbeat', 'DOT_THREE', { task_id: 'LP-REAL', claim_generation: out.gen }))[0]);
    await sleep(10000); out.beats.push((await call('POST', '/hub/heartbeat', 'DOT_THREE', { task_id: 'LP-REAL', claim_generation: out.gen }))[0]);
    out.lastBeatAt = Date.now();
    await sleep(15000); // t=35s: past the ORIGINAL 30s lease, still held because the worker kept renewing
    out.stillClaimedAt35 = (await row('LP-REAL')).status === 'claimed';
    // worker now "crashes": no more beats. Real expiry ~30s after the last renewal, caught by the 1s background sweeper.
    out.parkedAt = await waitFor(async () => (await row('LP-REAL')).status === 'parked' && Date.now(), 45000, 'real lease expiry park');
    await waitFor(async () => parkedAlerts('LP-REAL').length >= 1, 5000, 'alert delivery');
    out.sinceLastBeat = (out.parkedAt - out.lastBeatAt) / 1000;
    return out;
  })();

  await test('S1 hold + renew: slot is occupied from assignment (claim_generation 1), renewals extend the lease, nobody else can take it, manual release frees it', async () => {
    await mk('LP-S1'); const t = await claim('DOT_TWO', 'LP-S1');
    assert.strictEqual(t.status, 'claimed'); assert.strictEqual(t.claimed_by, 'DOT_TWO'); assert.strictEqual(t.claim_generation, 1);
    assert.strictEqual((await q("SELECT EXTRACT(EPOCH FROM lease_expires_at - claimed_at)::int s FROM hub_tasks WHERE task_id='LP-S1'")).rows[0].s, 30, 'lease on assignment = effective lease');
    const [c0, j0] = await call('POST', '/hub/claim', 'GEMINI', { task_id: 'LP-S1' }); assert.strictEqual(c0, 409); assert.strictEqual(j0.code, 'NOT_OPEN', 'slot occupied: nobody else can claim');
    await q("UPDATE hub_tasks SET lease_expires_at = now() + interval '5 seconds' WHERE task_id='LP-S1'"); // nearly out of lease
    const [cb, jb] = await call('POST', '/hub/heartbeat', 'DOT_TWO', { task_id: 'LP-S1', claim_generation: 1 });
    assert.ok(cb === 200 || cb === 202, 'bound beat accepted ' + cb); assert.strictEqual(jb.claim_generation, 1); assert.strictEqual(jb.lease_seconds, 30);
    const r1 = await row('LP-S1'); const left = (await q("SELECT EXTRACT(EPOCH FROM lease_expires_at - now())::int s FROM hub_tasks WHERE task_id='LP-S1'")).rows[0].s;
    assert.ok(left >= 28 && left <= 30, 'beat re-armed the lease to ~30s, got ' + left); assert.strictEqual(r1.status, 'claimed');
    await sleep(1800); await hub.sweepNow(); assert.strictEqual((await row('LP-S1')).status, 'claimed', 'slot stays held while renewed, sweeper does not touch it');
    // manual release by claimant, generation-bound
    const [cs, js] = await call('POST', '/hub/release', 'DOT_TWO', { task_id: 'LP-S1', claim_generation: 99 }); assert.strictEqual(cs, 409); assert.strictEqual(js.code, 'STALE_CLAIM');
    const [cr, jr] = await call('POST', '/hub/release', 'DOT_TWO', { task_id: 'LP-S1', claim_generation: 1, note: 'done early' }); assert.strictEqual(cr, 200, JSON.stringify(jr));
    const r2 = await row('LP-S1'); assert.strictEqual(r2.status, 'open'); assert.strictEqual(r2.claimed_by, null); assert.strictEqual(await evN('TASK_RELEASED', 'LP-S1'), 1);
    assert.strictEqual(await evN('TASK_PARKED', 'LP-S1'), 0, 'a manual release is not a crash');
    const t2 = await claim('GEMINI', 'LP-S1'); assert.strictEqual(t2.claim_generation, 2, 'each claim gets a new generation');
  });

  await test('S1b complete frees the slot (claim cap) and a worker holds at most 3 slots', async () => {
    for (const i of [1, 2, 3, 4]) await mk('LP-CAP' + i);
    for (const i of [1, 2, 3]) await claim('ASTRA', 'LP-CAP' + i);
    const [c, j] = await call('POST', '/hub/claim', 'ASTRA', { task_id: 'LP-CAP4' }); assert.strictEqual(j.code, 'CLAIM_CAP');
    const g = (await row('LP-CAP1')).claim_generation;
    assert.strictEqual((await call('POST', '/hub/complete', 'ASTRA', { task_id: 'LP-CAP1', claim_generation: g }))[0], 200);
    await claim('ASTRA', 'LP-CAP4');
  });

  await test('S2 crash (back-dated expiry): lease expires -> slot freed -> task PARKED not retried -> ONE alert with full metadata, never double-fires', async () => {
    await mk('LP-S2', { assigned_to: 'GROK_BUILD' }); const t = await claim('GROK_BUILD', 'LP-S2');
    await q("UPDATE hub_tasks SET claimed_at = now() - interval '12 minutes', lease_renewed_at = now() - interval '40 seconds' WHERE task_id='LP-S2'");
    await expire('LP-S2');
    // concurrent sweepers/state/claims racing to expire the same lease
    await Promise.all([hub.sweepNow(), hub.sweepNow(), call('GET', '/hub/state', 'MASTER_GROK'), call('POST', '/hub/claim', 'GEMINI', {}), hub.sweepNow()]);
    const r = await row('LP-S2');
    assert.strictEqual(r.status, 'parked'); assert.strictEqual(r.claimed_by, null, 'worker slot freed'); assert.strictEqual(r.lease_expires_at, null);
    assert.strictEqual(r.parked_worker, 'GROK_BUILD'); assert.strictEqual(r.parked_claim_generation, t.claim_generation);
    assert.ok(r.parked_runtime_seconds >= 719 && r.parked_runtime_seconds <= 725, 'elapsed runtime ~12 min, got ' + r.parked_runtime_seconds);
    assert.ok(/lease expired/.test(r.parked_reason)); assert.strictEqual(r.attempt_count, 1, 'attempt count untouched: no retry');
    assert.strictEqual(await evN('TASK_PARKED', 'LP-S2'), 1); assert.strictEqual(await evN('TASK_FAILED', 'LP-S2'), 1, 'task marked failed'); assert.strictEqual(await evN('LEASE_EXPIRED', 'LP-S2'), 1);
    assert.strictEqual(await evN('TASK_CLAIMED', 'LP-S2'), 1, 'never re-claimed automatically');
    await waitFor(async () => parkedAlerts('LP-S2').length >= 1, 5000, 'task.parked webhook');
    await Promise.all([hub.sweepNow(), hub.sweepNow()]); await sleep(2500); // let the 1s background sweeper run a few more times
    assert.strictEqual(parkedAlerts('LP-S2').length, 1, 'alert fired exactly once, got ' + parkedAlerts('LP-S2').length);
    const a = parkedAlerts('LP-S2')[0];
    assert.strictEqual(a.task_id, 'LP-S2'); assert.strictEqual(a.title, 'Title of LP-S2'); assert.strictEqual(a.worker, 'GROK_BUILD'); assert.strictEqual(a.to, 'Tiffany');
    assert.strictEqual(a.claim_generation, t.claim_generation); assert.ok(a.elapsed_runtime_seconds >= 719 && a.elapsed_runtime_seconds <= 725);
    assert.ok(/lease expired/.test(a.reason)); assert.ok(a.parked_at && a.last_renewed_at && a.claimed_at); assert.strictEqual(a.severity, 'critical');
    assert.ok(/Tiffany/.test(a.message) && /LP-S2/.test(a.message)); assert.ok(/^Grok 4\.7 Build|Grok 4\.7/.test(a.agent_label), 'canonical lane label: ' + a.agent_label);
    const r2 = await waitFor(async () => { const x = await row('LP-S2'); return x.parked_alert_status === 'delivered' && x; }, 5000, 'alert status recorded');
    assert.ok(r2.parked_alert_at);
    assert.strictEqual(await evN('TASK_PARKED', 'LP-S2'), 1);
    const [c, j] = await call('POST', '/hub/claim', 'GEMINI', { task_id: 'LP-S2' }); assert.strictEqual(j.code, 'NOT_OPEN', 'parked task is not claimable');
    const open = await call('POST', '/hub/claim', 'GROK_BUILD', {}); assert.notStrictEqual(open[1].result && open[1].result.task.task_id, 'LP-S2', 'queue claim never picks the parked task');
    const [cp, jp] = await call('GET', '/hub/parked'); assert.ok(jp.tasks.some(x => x.task_id === 'LP-S2' && x.parked_alert_status === 'delivered'));
    const [cs, js] = await call('GET', '/hub/state', 'MASTER_GROK'); assert.ok(js.hub.parked.some(x => x.task_id === 'LP-S2'), '/hub/state exposes parked area'); assert.ok(!js.hub.tasks.some(x => x.status === 'parked'), 'dashboard task list/layout data unchanged');
  });

  await test('S2b the dead worker coming back late cannot complete, renew or fail a parked task; parked state is not overwritten', async () => {
    const before = await row('LP-S2');
    const [c1, j1] = await call('POST', '/hub/heartbeat', 'GROK_BUILD', { task_id: 'LP-S2', claim_generation: before.parked_claim_generation }); assert.strictEqual(c1, 409); assert.strictEqual(j1.code, 'PARKED');
    const [c2, j2] = await call('POST', '/hub/complete', 'GROK_BUILD', { task_id: 'LP-S2', claim_generation: before.parked_claim_generation }); assert.strictEqual(c2, 409); assert.strictEqual(j2.code, 'PARKED');
    const [c3] = await call('POST', '/hub/fail', 'GROK_BUILD', { task_id: 'LP-S2', reason: 'late' }); assert.strictEqual(c3, 409);
    const [c4] = await call('POST', '/hub/heartbeat', 'GEMINI', { task_id: 'LP-S2', claim_generation: 1 }); assert.strictEqual(c4, 409);
    const after = await row('LP-S2'); assert.strictEqual(after.status, 'parked'); assert.strictEqual(after.parked_at.getTime(), before.parked_at.getTime());
    assert.strictEqual(parkedAlerts('LP-S2').length, 1);
  });

  await test('S2c a worker that completes AFTER its lease lapsed (before any sweep) gets 409 LEASE_EXPIRED, the task is parked + alerted once, not completed', async () => {
    await mk('LP-S2C'); const t = await claim('DOT_TWO', 'LP-S2C'); await expire('LP-S2C');
    const [c, j] = await call('POST', '/hub/complete', 'DOT_TWO', { task_id: 'LP-S2C', claim_generation: t.claim_generation });
    assert.strictEqual(c, 409); assert.ok(['LEASE_EXPIRED', 'PARKED'].includes(j.code), j.code); // the 1s background sweeper may park it first
    assert.strictEqual(j.parked === true || j.task_status === 'parked', true);
    assert.strictEqual((await row('LP-S2C')).status, 'parked'); await waitFor(async () => parkedAlerts('LP-S2C').length === 1, 5000, 'alert'); await sleep(1500); assert.strictEqual(parkedAlerts('LP-S2C').length, 1);
    await mk('LP-S2D'); const t2 = await claim('DOT_TWO', 'LP-S2D'); await expire('LP-S2D');
    const [c2, j2] = await call('POST', '/hub/heartbeat', 'DOT_TWO', { task_id: 'LP-S2D', claim_generation: t2.claim_generation }); assert.strictEqual(c2, 409); assert.ok(['LEASE_EXPIRED', 'PARKED'].includes(j2.code), j2.code);
    assert.strictEqual((await row('LP-S2D')).status, 'parked', 'a late beat cannot resurrect an expired lease');
  });

  await test('S3 stale claim generation cannot renew, complete or fail a replacement claim, nor touch its lease', async () => {
    await mk('LP-S3'); const t1 = await claim('DOT_TWO', 'LP-S3'); assert.strictEqual(t1.claim_generation, 1);
    await expire('LP-S3'); await hub.sweepNow(); assert.strictEqual((await row('LP-S3')).status, 'parked');
    assert.strictEqual((await call('POST', '/hub/unpark', 'MASTER_GROK', { task_id: 'LP-S3', note: 'worker restarted' }))[0], 200);
    const t2 = await claim('DOT_TWO', 'LP-S3'); assert.strictEqual(t2.claim_generation, 2, 'replacement run, same worker identity');
    const leaseBefore = (await row('LP-S3')).lease_expires_at.getTime();
    await sleep(1100);
    const [c1, j1] = await call('POST', '/hub/heartbeat', 'DOT_TWO', { task_id: 'LP-S3', claim_generation: 1 }); assert.strictEqual(c1, 409); assert.strictEqual(j1.code, 'STALE_CLAIM'); assert.strictEqual(j1.current_claim_generation, 2);
    assert.strictEqual((await row('LP-S3')).lease_expires_at.getTime(), leaseBefore, 'stale beat did not move the replacement lease');
    const [c2, j2] = await call('POST', '/hub/complete', 'DOT_TWO', { task_id: 'LP-S3', claim_generation: 1 }); assert.strictEqual(c2, 409); assert.strictEqual(j2.code, 'STALE_CLAIM');
    const [c3, j3] = await call('POST', '/hub/fail', 'DOT_TWO', { task_id: 'LP-S3', claim_generation: 1, reason: 'old run' }); assert.strictEqual(c3, 409); assert.strictEqual(j3.code, 'STALE_CLAIM');
    const [c4, j4] = await call('POST', '/hub/release', 'DOT_TWO', { task_id: 'LP-S3', claim_generation: 1 }); assert.strictEqual(c4, 409); assert.strictEqual(j4.code, 'STALE_CLAIM');
    assert.strictEqual((await row('LP-S3')).status, 'claimed');
    const [cr] = await call('POST', '/hub/heartbeat', 'DOT_TWO', { task_id: 'LP-S3', claim_generation: 2 }); assert.ok(cr === 200 || cr === 202);
    assert.strictEqual((await row('LP-S3')).lease_expires_at.getTime() > leaseBefore, true, 'current generation renews');
    // different-agent replacement: old worker cannot renew at all
    await expire('LP-S3'); await hub.sweepNow(); await call('POST', '/hub/unpark', 'DOT_CHIEF', { task_id: 'LP-S3' });
    const t3 = await claim('DOT_THREE', 'LP-S3'); const [c5, j5] = await call('POST', '/hub/heartbeat', 'DOT_TWO', { task_id: 'LP-S3', claim_generation: 2 }); assert.strictEqual(c5, 409); assert.strictEqual(j5.code, 'NOT_CLAIMANT');
    const [c6] = await call('POST', '/hub/complete', 'DOT_THREE', { task_id: 'LP-S3', claim_generation: t3.claim_generation }); assert.strictEqual(c6, 200);
    assert.strictEqual(await evN('TASK_PARKED', 'LP-S3'), 2); await waitFor(async () => parkedAlerts('LP-S3').length === 2, 5000, 'two separate parks -> two alerts');
  });

  await test('S4 manual unpark/release: chiefs only, parked -> open with history, reassign option, chief can release any claim, wrong worker cannot', async () => {
    await mk('LP-S4', { assigned_to: 'GEMINI' }); await claim('GEMINI', 'LP-S4'); await expire('LP-S4'); await hub.sweepNow();
    assert.strictEqual((await row('LP-S4')).status, 'parked');
    assert.strictEqual((await call('POST', '/hub/unpark', 'GEMINI', { task_id: 'LP-S4' }))[0], 403, 'worker cannot unpark itself');
    assert.strictEqual((await call('POST', '/hub/unpark', 'MASTER_GROK', {}))[0], 400);
    assert.strictEqual((await call('POST', '/hub/unpark', 'MASTER_GROK', { task_id: 'NOPE' }))[0], 404);
    const [c, j] = await call('POST', '/hub/unpark', 'DOT_CHIEF', { task_id: 'LP-S4', note: 'checked logs', assign_to: 'dot two' }); assert.strictEqual(c, 200, JSON.stringify(j));
    const r = await row('LP-S4'); assert.strictEqual(r.status, 'open'); assert.strictEqual(r.assigned_to, 'DOT_TWO'); assert.strictEqual(r.parked_at, null); assert.strictEqual(r.parked_worker, null); assert.strictEqual(r.unparked_by, 'DOT_CHIEF');
    const ev = (await q("SELECT payload FROM hub_events WHERE type='TASK_UNPARKED' AND task_id='LP-S4'")).rows; assert.strictEqual(ev.length, 1); assert.strictEqual(ev[0].payload.previous_worker, 'GEMINI'); assert.strictEqual(ev[0].payload.note, 'checked logs');
    const [c2, j2] = await call('POST', '/hub/unpark', 'DOT_CHIEF', { task_id: 'LP-S4' }); assert.strictEqual(c2, 409); assert.strictEqual(j2.code, 'NOT_PARKED');
    const t = await claim('DOT_TWO', 'LP-S4'); assert.strictEqual(t.claim_generation, 2); assert.strictEqual(t.parked_at, null, 'new claim starts clean');
    assert.strictEqual((await call('POST', '/hub/release', 'GEMINI', { task_id: 'LP-S4' }))[0], 403, 'a non-claimant non-chief cannot release');
    assert.strictEqual((await call('POST', '/hub/release', 'MASTER_GROK', { task_id: 'LP-S4', note: 'reassigning' }))[0], 200, 'chief can release any claim');
    assert.strictEqual((await row('LP-S4')).status, 'open');
    assert.strictEqual((await call('POST', '/hub/release', 'DOT_TWO', { task_id: 'LP-S4' }))[0], 409, 'not claimed anymore');
    await claim('DOT_TWO', 'LP-S4'); await expire('LP-S4'); const [c3, j3] = await call('POST', '/hub/release', 'DOT_TWO', { task_id: 'LP-S4' });
    assert.strictEqual(c3, 409); assert.ok(['LEASE_EXPIRED', 'PARKED'].includes(j3.code), j3.code); assert.strictEqual((await row('LP-S4')).status, 'parked', 'releasing an already-expired lease parks, never silently reopens');
    assert.strictEqual((await call('POST', '/hub/release', 'DOT_TWO', { task_id: 'LP-S4' }))[1].code, 'PARKED');
    assert.strictEqual((await call('POST', '/hub/heartbeat', 'DOT_TWO', { task_id: 'LP-S4', claim_generation: 'x' }))[0], 400);
  });

  await test('S5 lease timeout calibration: pinned/default/observed, outlier-proof, clamped, samples recorded from real renewals', async () => {
    const E = o => Object.assign({}, o);
    assert.strictEqual(leasePark.leaseSeconds(E({})), 240, 'default 240s'); assert.strictEqual(leasePark.leaseSeconds(E({ HUB_LEASE_SECONDS: '10' })), 240, 'out-of-range env ignored'); assert.strictEqual(leasePark.leaseSeconds(E({ HUB_LEASE_SECONDS: 'abc' })), 240);
    assert.deepStrictEqual([leasePark.computeLease([], E({})).seconds, leasePark.computeLease([], E({})).source], [240, 'default']);
    const few = Array(99).fill(20); assert.strictEqual(leasePark.computeLease(few, E({})).source, 'default', 'below 100 clean samples nothing changes');
    // observed real distribution (12-13 Dec 2026): p50 20 / p95 100 / p99 146
    const obs = [].concat(Array(5530).fill(20), Array(931).fill(15), Array(323).fill(100), Array(70).fill(95), Array(110).fill(146));
    const o = leasePark.computeLease(obs, E({})); assert.strictEqual(o.source, 'observed'); assert.ok(o.seconds >= 230 && o.seconds <= 250, 'observed p99 -> ~240s, got ' + o.seconds + ' p99=' + o.p99);
    const skew = obs.concat(Array(30).fill(90000), Array(10).fill(3000)); assert.strictEqual(leasePark.computeLease(skew, E({})).seconds, o.seconds, 'gaps above the ceiling (restarts/sleep) are discarded, not averaged in');
    assert.strictEqual(leasePark.computeLease(Array(500).fill(5), E({})).seconds, 120, 'floor 120s: very chatty workers never make the lease too short');
    assert.strictEqual(leasePark.computeLease(Array(500).fill(580), E({})).seconds, 600, 'ceiling 600s');
    assert.strictEqual(leasePark.computeLease(Array(500).fill(280), E({ HUB_LEASE_MAX_SECONDS: '300' })).seconds, 300, 'ceiling is env-adjustable');
    assert.strictEqual(leasePark.computeLease(Array(500).fill(580), E({ HUB_LEASE_SECONDS: '200' })).source, 'pinned', 'explicit HUB_LEASE_SECONDS pins the value');
    assert.strictEqual(leasePark.computeLease(Array(500).fill(100), E({ HUB_LEASE_SECONDS: '200', HUB_LEASE_ADAPTIVE: '1' })).source, 'observed');
    // samples recorded by real bound renewals
    await mk('LP-S5'); const t = await claim('MASTER_GROK', 'LP-S5');
    await q("UPDATE hub_tasks SET lease_renewed_at = now() - interval '12 seconds' WHERE task_id='LP-S5'");
    await call('POST', '/hub/heartbeat', 'MASTER_GROK', { task_id: 'LP-S5', claim_generation: t.claim_generation });
    const smp = (await q("SELECT gap_seconds FROM hub_lease_samples WHERE worker='MASTER_GROK'")).rows; assert.ok(smp.length >= 1 && smp.some(x => x.gap_seconds >= 11 && x.gap_seconds <= 14), 'renewal gap recorded: ' + JSON.stringify(smp));
    const cur = await hub.refreshLease(true); assert.strictEqual(cur.source, 'pinned'); assert.strictEqual(leasePark.effective(), 30);
    const [cl, jl] = await call('GET', '/hub/parked'); assert.strictEqual(jl.lease.seconds, 30);
  });

  await test('S6 schema: migration idempotent, parked + new event types allowed, original constraints kept', async () => {
    await hub.migrate();
    const cons = (await q("SELECT conrelid::regclass::text t, pg_get_constraintdef(oid) d FROM pg_constraint WHERE contype='c' AND conrelid IN ('hub_tasks'::regclass,'hub_events'::regclass)")).rows;
    assert.strictEqual(cons.filter(c => c.t === 'hub_events').length, 1); assert.ok(cons.some(c => c.t === 'hub_events' && /TASK_PARKED/.test(c.d) && /TASK_UNPARKED/.test(c.d) && /TASK_RELEASED/.test(c.d) && /TASK_CLAIMED/.test(c.d)));
    assert.ok(cons.some(c => c.t === 'hub_tasks' && /parked/.test(c.d) && /dead_letter/.test(c.d) && /reviewed/.test(c.d)));
    await assert.rejects(q("UPDATE hub_tasks SET status='bogus' WHERE task_id='LP-S4'"));
    await assert.rejects(q("UPDATE hub_events SET agent='x' WHERE event_id=(SELECT MIN(event_id) FROM hub_events)"), /append-only/);
  });

  await test('S7 REAL TIME: worker renews at 10s and 20s (lease 30s), is still held at 35s, then goes silent -> real expiry ~30s after last beat -> parked by the background sweeper, one alert', async () => {
    const o = await realCrash;
    assert.deepStrictEqual(o.beats.map(b => b === 200 || b === 202), [true, true]); assert.strictEqual(o.stillClaimedAt35, true, 'renewal kept the slot past the original 30s lease');
    assert.ok(o.sinceLastBeat >= 29 && o.sinceLastBeat <= 36, 'parked ' + o.sinceLastBeat + 's after the last renewal (lease 30s + <=1s sweeper tick)');
    const r = await row('LP-REAL'); assert.strictEqual(r.status, 'parked'); assert.strictEqual(r.claimed_by, null); assert.strictEqual(r.attempt_count, 1);
    assert.ok(r.parked_runtime_seconds >= 48 && r.parked_runtime_seconds <= 56, 'runtime ~50s, got ' + r.parked_runtime_seconds);
    await sleep(2500); assert.strictEqual(parkedAlerts('LP-REAL').length, 1); assert.strictEqual(await evN('TASK_PARKED', 'LP-REAL'), 1); assert.strictEqual(await evN('TASK_CLAIMED', 'LP-REAL'), 1, 'no retry');
    const a = parkedAlerts('LP-REAL')[0]; assert.strictEqual(a.worker, 'DOT_THREE'); assert.ok(a.elapsed_runtime_seconds >= 48 && a.elapsed_runtime_seconds <= 56); assert.ok(a.seconds_since_last_renewal >= 29 && a.seconds_since_last_renewal <= 36);
    assert.strictEqual(((await q("SELECT COUNT(*)::int n FROM hub_tasks WHERE claimed_by='DOT_THREE' AND status='claimed'")).rows[0].n), 0, 'dead worker slot freed');
  });

  const p = results.filter(r => r[0] === 'PASS').length;
  console.log('\n' + p + '/' + results.length + ' passed');
  await hub.close(); hookSrv.close(); await admin.end();
  process.exit(p === results.length ? 0 : 1);
})().catch(e => { console.error('SUITE ERROR', e); process.exit(1); });
