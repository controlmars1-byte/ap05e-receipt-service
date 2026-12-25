'use strict';
process.env.AUTOPILOT_REPO_FILE='/tmp/nps-test-autopilot-'+process.pid+'.json';process.env.AUTOPILOT_PATH='/tmp/nps-test-autopilot-box-'+process.pid+'.json';process.env.AUTOPILOT_NO_GITHUB='1'; // tests never touch the real watchdog file
process.env.HUB_LANE_RULES = '0'; // legacy suite: pre-lane-rules hub behaviour (lane rules are covered by test-lane-rules.js)
// Hub V2 verification suite. Requires a real Postgres: TEST_DATABASE_URL (never production).
const assert = require('assert');
const DB = process.env.TEST_DATABASE_URL;
if (!DB) { console.error('TEST_DATABASE_URL required (a disposable Postgres; never the production DB)'); process.exit(2); }
const WK = ['GROK_AGENT_3', 'DOT_CHIEF', 'DOT_TWO', 'DOT_THREE', 'GEMINI', 'ASTRA', 'GROK_BUILD', 'GROK_AGENT_6', 'MASTER_GROK'];
for (const w of WK) process.env['TOKEN_' + w] = 'test-token-' + w + '-0123456789';
process.env.RESUME_WINDOW_MS = '600000';
const tok = w => 'test-token-' + w + '-0123456789';
const { server, hub } = require('./server');
const results = [];
async function test(name, fn) { try { await fn(); results.push(['PASS', name]); console.log('PASS', name); } catch (e) { results.push(['FAIL', name]); console.log('FAIL', name, '\n   ', e.message); } }

(async () => {
  // fresh schema
  const { Client } = require('pg'); const admin = new Client({ connectionString: DB }); await admin.connect();
  await admin.query('DROP TABLE IF EXISTS hub_events, hub_tasks, hub_leaderboard, hub_cooldowns, hub_heartbeats, hub_run_bots, hub_role_controls, hub_report_history, hub_clock_events CASCADE');
  const st = await hub.init(DB); assert.ok(st.connected && st.migrated, 'db init ' + JSON.stringify(st));
  await hub.migrate(); // idempotent re-run
  await new Promise(r => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (m, p, w, body) => { const r = await fetch(base + p, { method: m, headers: Object.assign({ 'Content-Type': 'application/json' }, w ? { Authorization: 'Bearer ' + tok(w) } : {}), body: body ? JSON.stringify(body) : undefined }); return [r.status, await r.json()]; };
  const mk = (id, extra) => call('POST', '/hub/tasks', 'MASTER_GROK', Object.assign({ task_id: id, title: id }, extra || {}));
  const q = (s, p) => admin.query(s, p);
  const events = async (type, id) => (await q('SELECT COUNT(*)::int n FROM hub_events WHERE type=$1 AND ($2::text IS NULL OR task_id=$2)', [type, id || null])).rows[0].n;

  await test('auth: 401 without token, 403 non-chief task creation', async () => {
    assert.strictEqual((await call('POST', '/hub/claim', null, {}))[0], 401);
    assert.strictEqual((await call('POST', '/hub/tasks', 'ASTRA', { task_id: 'X' }))[0], 403);
  });

  await test('RULE 1: row-locked exclusive claim + 90s lease; concurrent claims never double-assign; expired lease auto-releases', async () => {
    assert.strictEqual((await mk('R1-A'))[0], 200); assert.strictEqual((await mk('R1-B'))[0], 200);
    const agents = ['GROK_AGENT_6', 'ASTRA', 'DOT_TWO', 'DOT_THREE', 'GROK_BUILD'];
    const rs = await Promise.all(agents.map(a => call('POST', '/hub/claim', a, {})));
    const ok = rs.filter(r => r[0] === 200).map(r => r[1].result.task.task_id);
    assert.deepStrictEqual(ok.sort(), ['R1-A', 'R1-B'], 'exactly two distinct winners, got ' + JSON.stringify(rs.map(r => r[0])));
    const { rows: [t] } = await q(`SELECT EXTRACT(EPOCH FROM lease_expires_at - claimed_at)::int s, claimed_by FROM hub_tasks WHERE task_id='R1-A'`);
    assert.strictEqual(t.s, require('./leasePark').effective(), 'lease equals the calibrated effective lease (NPS-212: default 240s, was 90s)');
    const other = agents.find(a => a !== t.claimed_by);
    const [c2, j2] = await call('POST', '/hub/claim', other, { task_id: 'R1-A' }); assert.strictEqual(c2, 409); assert.strictEqual(j2.code, 'NOT_OPEN');
    await q(`UPDATE hub_tasks SET lease_expires_at = now() - interval '1 second' WHERE task_id='R1-A'`); // simulate the lease running out
    // NPS-212: an expired lease PARKS the task (no blind retry): a different agent cannot just re-claim it
    const [c3, j3] = await call('POST', '/hub/claim', 'GEMINI', { task_id: 'R1-A' });
    assert.strictEqual(c3, 409, JSON.stringify(j3)); assert.strictEqual(j3.code, 'NOT_OPEN');
    assert.strictEqual((await q(`SELECT status FROM hub_tasks WHERE task_id='R1-A'`)).rows[0].status, 'parked');
    assert.strictEqual(await events('LEASE_EXPIRED', 'R1-A'), 1);
    const [c4] = await call('POST', '/hub/complete', t.claimed_by, { task_id: 'R1-A' }); assert.strictEqual(c4, 409, 'old holder cannot complete');
  });

  await test('RULE 2: 3-task claim cap per agent, 4th rejected (also under concurrent burst)', async () => {
    for (let i = 1; i <= 8; i++) await mk('R2-' + i);
    for (let i = 1; i <= 3; i++) assert.strictEqual((await call('POST', '/hub/claim', 'DOT_CHIEF', { task_id: 'R2-' + i }))[0], 200);
    const [c, j] = await call('POST', '/hub/claim', 'DOT_CHIEF', { task_id: 'R2-4' }); assert.strictEqual(c, 409); assert.strictEqual(j.code, 'CLAIM_CAP');
    const burst = await Promise.all([1, 2, 3, 4, 5].map(() => call('POST', '/hub/claim', 'MASTER_GROK', {})));
    assert.strictEqual(burst.filter(r => r[0] === 200).length, 3, 'burst of 5 -> exactly 3 claims');
    assert.ok(burst.filter(r => r[0] === 409).every(r => r[1].code === 'CLAIM_CAP'));
    const { rows: [{ n }] } = await q(`SELECT COUNT(*)::int n FROM hub_tasks WHERE claimed_by='MASTER_GROK' AND status='claimed'`); assert.strictEqual(n, 3);
  });

  await test('RULE 3: append-only log; independent sign-off awards points + 1st/2nd/3rd podium in the same transaction', async () => {
    await mk('R3-STD'); await mk('R3-PRI', { priority: true }); await mk('R3-ASTRA');
    await mk('R3-BLK', { kind: 'blocker', difficulty: 3 });
    const doIt = async (w, id) => { assert.strictEqual((await call('POST', '/hub/claim', w, { task_id: id }))[0], 200, 'claim ' + id); assert.strictEqual((await call('POST', '/hub/complete', w, { task_id: id }))[0], 200); };
    await doIt('GROK_AGENT_6', 'R3-STD'); await doIt('DOT_THREE', 'R3-PRI'); await doIt('ASTRA', 'R3-ASTRA'); await doIt('GROK_AGENT_3', 'R3-BLK');
    const [cs, js] = await call('POST', '/hub/review', 'GROK_AGENT_6', { task_id: 'R3-STD', verdict: 'approve' });
    assert.strictEqual(cs, 403); assert.strictEqual(js.code, 'NOT_INDEPENDENT');
    assert.strictEqual(await events('REVIEW_SIGNED_OFF', 'R3-STD'), 0);
    let [c, j] = await call('POST', '/hub/review', 'GEMINI', { task_id: 'R3-STD', verdict: 'approve' });
    assert.strictEqual(c, 200); assert.strictEqual(j.result.points, 1);
    assert.deepStrictEqual(j.result.podium.map(p => p.agent), ['GROK_AGENT_6'], 'podium in the sign-off response');
    [c, j] = await call('POST', '/hub/review', 'GEMINI', { task_id: 'R3-PRI', verdict: 'approve' }); assert.strictEqual(j.result.points, 2);
    [c, j] = await call('POST', '/hub/review', 'DOT_CHIEF', { task_id: 'R3-ASTRA', verdict: 'approve' });
    [c, j] = await call('GET', '/hub/podium?mode=tasks');
    assert.deepStrictEqual(j.podium.map(p => [p.place, p.agent, p.points]), [[1, 'DOT_THREE', 2], [2, 'GROK_AGENT_6', 1], [3, 'ASTRA', 1]]);
    [c, j] = await call('POST', '/hub/review', 'DOT_CHIEF', { task_id: 'R3-BLK', verdict: 'approve' }); assert.strictEqual(j.result.points, 3);
    [c, j] = await call('GET', '/hub/podium?mode=blockers'); assert.deepStrictEqual(j.podium.map(p => [p.place, p.agent, p.points]), [[1, 'GROK_AGENT_3', 3]]);
    assert.strictEqual(await events('REVIEW_SIGNED_OFF'), 4);
    const podEv = (await q(`SELECT COUNT(*)::int n FROM hub_events WHERE type='REVIEW_SIGNED_OFF' AND payload->>'points' IS NOT NULL`)).rows[0].n; assert.strictEqual(podEv, 4);
    assert.strictEqual((await call('POST', '/hub/review', 'ASTRA', { task_id: 'R3-STD', verdict: 'approve' }))[0], 409, 'no double sign-off');
    // atomicity: if the leaderboard write fails, the event + task status roll back too (one transaction)
    await mk('R3-ATOM'); await doIt('GROK_AGENT_6', 'R3-ATOM');
    await q(`CREATE OR REPLACE FUNCTION t_boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$`);
    await q('CREATE TRIGGER t_boom BEFORE INSERT OR UPDATE ON hub_leaderboard FOR EACH ROW EXECUTE FUNCTION t_boom()');
    assert.strictEqual((await call('POST', '/hub/review', 'ASTRA', { task_id: 'R3-ATOM', verdict: 'approve' }))[0], 500);
    await q('DROP TRIGGER t_boom ON hub_leaderboard');
    assert.strictEqual(await events('REVIEW_SIGNED_OFF', 'R3-ATOM'), 0, 'no orphan event');
    assert.strictEqual((await q(`SELECT status FROM hub_tasks WHERE task_id='R3-ATOM'`)).rows[0].status, 'completed', 'state rolled back');
    assert.strictEqual((await call('POST', '/hub/review', 'ASTRA', { task_id: 'R3-ATOM', verdict: 'approve' }))[0], 200);
    await assert.rejects(q('UPDATE hub_events SET agent = $1', ['X']), /append-only/);
    await assert.rejects(q('DELETE FROM hub_events'), /append-only/);
    await assert.rejects(q('TRUNCATE hub_events'), /append-only/);
  });

  await test('RULE 4: batched heartbeats — 1 persisted event per agent per 60s; green light only from real heartbeat; renews leases', async () => {
    await mk('R4-A'); assert.strictEqual((await call('POST', '/hub/claim', 'GROK_BUILD', { task_id: 'R4-A' }))[0], 200);
    await q(`UPDATE hub_tasks SET lease_expires_at = now() + interval '10 seconds' WHERE task_id='R4-A'`);
    const before = await events('HEARTBEAT_BATCHED');
    const rs = []; for (let i = 0; i < 10; i++) rs.push(await call('POST', '/hub/heartbeat', 'GROK_BUILD', { task_id: 'R4-A' }));
    assert.strictEqual(rs[0][0], 200); assert.ok(rs[0][1].persisted);
    assert.ok(rs.slice(1).every(r => r[0] === 202 && r[1].batched), 'pings 2..10 batched');
    assert.strictEqual(await events('HEARTBEAT_BATCHED') - before, 1, 'exactly one persisted event for 10 pings');
    const { rows: [l] } = await q(`SELECT EXTRACT(EPOCH FROM lease_expires_at - now())::int s FROM hub_tasks WHERE task_id='R4-A'`); assert.ok(l.s >= 85, 'lease renewed to 90s');
    // next window
    await q(`UPDATE hub_heartbeats SET last_persisted_at = now() - interval '61 seconds' WHERE agent='GROK_BUILD'`);
    hub._hbMemo.get('GROK_BUILD').lastPersistedMs -= 61000;
    const [c2, j2] = await call('POST', '/hub/heartbeat', 'GROK_BUILD', { task_id: 'R4-A' }); assert.strictEqual(c2, 200); assert.strictEqual(j2.pings_batched, 10);
    assert.strictEqual(await events('HEARTBEAT_BATCHED') - before, 2);
    // second instance race: DB guard prevents a duplicate even when memo is stale
    hub._hbMemo.delete('GROK_BUILD');
    const [c3] = await call('POST', '/hub/heartbeat', 'GROK_BUILD', {}); assert.strictEqual(c3, 202);
    assert.strictEqual(await events('HEARTBEAT_BATCHED') - before, 2);
    const [, s] = await call('GET', '/hub/state'); const gb = s.hub.agents.find(a => a.agent === 'GROK_BUILD');
    assert.strictEqual(gb.heartbeat, 'green'); assert.strictEqual(s.hub.agents.find(a => a.agent === 'ASTRA').heartbeat, 'grey');
    assert.strictEqual((await call('POST', '/hub/heartbeat', null, {}))[0], 401, 'no unauthenticated heartbeats');
  });

  await test('RULE 5: 3rd failed claim attempt -> dead_letter, triage_owner DOT_CHIEF, listed on /hub/dead-letter; requeue to Grok Agent 3', async () => {
    await mk('R5-X');
    assert.strictEqual((await call('POST', '/hub/claim', 'DOT_TWO', { task_id: 'R5-X' }))[0], 200);
    let [c, j] = await call('POST', '/hub/fail', 'DOT_TWO', { task_id: 'R5-X', reason: 'build broke' }); assert.strictEqual(j.result.dead_lettered, false);
    assert.strictEqual((await call('POST', '/hub/claim', 'DOT_THREE', { task_id: 'R5-X' }))[0], 200);
    await call('POST', '/hub/fail', 'DOT_THREE', { task_id: 'R5-X', reason: 'worker error' }); // 2nd failure (NPS-212: lease expiry now parks instead of counting as a retryable failure)
    assert.strictEqual((await q(`SELECT status FROM hub_tasks WHERE task_id='R5-X'`)).rows[0].status, 'open');
    assert.strictEqual((await call('POST', '/hub/claim', 'GEMINI', { task_id: 'R5-X' }))[0], 200);
    [c, j] = await call('POST', '/hub/fail', 'GEMINI', { task_id: 'R5-X', reason: 'timeout' });
    assert.strictEqual(j.result.dead_lettered, true); assert.strictEqual(j.result.triage_owner, 'DOT_CHIEF');
    [c, j] = await call('GET', '/hub/dead-letter'); const d = j.tasks.find(t => t.task_id === 'R5-X');
    assert.ok(d && d.triage_owner === 'DOT_CHIEF' && d.attempt_count === 3);
    assert.strictEqual(await events('TASK_DEAD_LETTERED', 'R5-X'), 1);
    assert.strictEqual((await call('POST', '/hub/claim', 'ASTRA', { task_id: 'R5-X' }))[1].code, 'NOT_OPEN');
    assert.strictEqual((await call('POST', '/hub/requeue', 'ASTRA', { task_id: 'R5-X' }))[0], 403);
    [c, j] = await call('POST', '/hub/requeue', 'DOT_CHIEF', { task_id: 'R5-X' });
    assert.strictEqual(j.result.assigned_to, 'GROK_AGENT_3'); assert.strictEqual(j.result.attempt_count, 0);
  });

  await test('RULE 6: 10-min post-completion cooldown blocks same agent on same task_id/family; other agent allowed; expires after 10 min', async () => {
    await mk('R6-1', { task_family: 'odds-scrape' }); await mk('R6-2', { task_family: 'odds-scrape' }); await mk('R6-OTHER', { task_family: 'qa' });
    assert.strictEqual((await call('POST', '/hub/claim', 'GROK_AGENT_6', { task_id: 'R6-1' }))[0], 200);
    assert.strictEqual((await call('POST', '/hub/complete', 'GROK_AGENT_6', { task_id: 'R6-1' }))[0], 200);
    let [c, j] = await call('POST', '/hub/claim', 'GROK_AGENT_6', { task_id: 'R6-2' }); assert.strictEqual(c, 409); assert.strictEqual(j.code, 'COOLDOWN');
    // auto-claim skips the cooling family and picks something else
    [c, j] = await call('POST', '/hub/claim', 'GROK_AGENT_6', {}); assert.strictEqual(c, 200); assert.notStrictEqual(j.result.task.task_family, 'odds-scrape');
    // requeue same task id scenario: reopen R6-1 and check same agent blocked on same id
    await q(`UPDATE hub_tasks SET status='open', completed_by=NULL WHERE task_id='R6-1'`);
    assert.strictEqual((await call('POST', '/hub/claim', 'GROK_AGENT_6', { task_id: 'R6-1' }))[1].code, 'COOLDOWN');
    assert.strictEqual((await call('POST', '/hub/claim', 'ASTRA', { task_id: 'R6-2' }))[0], 200, 'other agent may claim');
    await q(`UPDATE hub_cooldowns SET completed_at = now() - interval '10 minutes 1 second' WHERE agent_id='GROK_AGENT_6'`);
    assert.strictEqual((await call('POST', '/hub/claim', 'GROK_AGENT_6', { task_id: 'R6-1' }))[0], 200, 'allowed after 10 min');
  });

  await test('ROUTING/PROTECTION: TQ-002 locked to Gemini, Meshy locked to Chief Dot, blockers -> Grok Agent 3, hard LOLNBA -> Grok 4.7 Build', async () => {
    let [c, j] = await mk('TQ-002', { assigned_to: 'GROK_AGENT_3' }); assert.strictEqual(j.result.assigned_to, 'GEMINI'); assert.strictEqual(j.result.protected, true);
    assert.strictEqual((await call('POST', '/hub/claim', 'GROK_AGENT_3', { task_id: 'TQ-002' }))[1].code, 'PROTECTED');
    [c, j] = await mk('MESHY-HEADS', { task_family: 'meshy' }); assert.strictEqual(j.result.assigned_to, 'DOT_CHIEF');
    [c, j] = await mk('BLK-1', { kind: 'blocker', difficulty: 2 }); assert.strictEqual(j.result.assigned_to, 'GROK_AGENT_3');
    [c, j] = await mk('LOL-GL-9', { task_family: 'lolnba-gamelog-build', difficulty: 3 }); assert.strictEqual(j.result.assigned_to, 'GROK_BUILD');
    // protected task dead-lettered then requeued keeps Gemini
    await q(`UPDATE hub_tasks SET status='dead_letter', attempt_count=3 WHERE task_id='TQ-002'`);
    [c, j] = await call('POST', '/hub/requeue', 'DOT_CHIEF', { task_id: 'TQ-002' }); assert.strictEqual(j.result.assigned_to, 'GEMINI');
  });

  await test('BACKWARD COMPAT: /health, /status, /receipt unchanged; heartbeat after restart re-attaches (resumed) within window', async () => {
    assert.strictEqual((await call('GET', '/health'))[0], 200);
    const r = { worker: 'master-grok', action: 'heartbeat', task: 'AP-05E #236', lane: 'lane-5', run_id: 'pre-deploy-run', attempt: 1 };
    let [c, j] = await call('POST', '/receipt/emergency', 'MASTER_GROK', r); assert.strictEqual(c, 200); assert.strictEqual(j.resumed, true);
    [c, j] = await call('POST', '/receipt/emergency', 'MASTER_GROK', r); assert.strictEqual(c, 200); assert.ok(!j.resumed);
    [c, j] = await call('POST', '/receipt', 'DOT_CHIEF', r); assert.strictEqual(c, 403, 'still no impersonation');
    [c, j] = await call('GET', '/status'); assert.strictEqual(c, 200); assert.strictEqual(j.workers.MASTER_GROK.action, 'heartbeat');
    [c, j] = await call('GET', '/hub/state'); assert.strictEqual(c, 200); assert.ok(j.db.connected);
  });


  await test('EXT: additive tables exist, existing tables untouched, schema re-run idempotent', async () => {
    const cols = async tb => (await q("SELECT column_name FROM information_schema.columns WHERE table_name=$1 ORDER BY ordinal_position", [tb])).rows.map(r => r.column_name);
    assert.deepStrictEqual(await cols('hub_run_bots'), ['id', 'mode', 'active', 'triggered_by', 'expires_at', 'payload', 'created_at']);
    assert.deepStrictEqual(await cols('hub_role_controls'), ['role_key', 'holder', 'acting_chief', 'mode', 'expires_at', 'updated_by', 'payload', 'updated_at']);
    assert.deepStrictEqual(await cols('hub_report_history'), ['id', 'external_id', 'source', 'agent', 'task_id', 'title', 'summary', 'recorded_at', 'payload', 'imported_by', 'created_at']);
    assert.deepStrictEqual(await cols('hub_events'), ['event_id', 'ts', 'type', 'agent', 'task_id', 'payload'], 'hub_events columns unchanged');
    const tcols = await cols('hub_tasks'); assert.strictEqual(tcols.length, 23 + 13, 'hub_tasks: 23 original columns + 13 additive NPS-212 lease/park columns'); assert.strictEqual(tcols[22], 'updated_at', 'original 23 columns keep their order');
    const { rows: [{ def }] } = await q("SELECT pg_get_constraintdef(oid) def FROM pg_constraint WHERE conrelid='hub_events'::regclass AND contype='c'");
    assert.ok(!/RUN_BOTS_UPDATED|ROLE_CONTROL_UPDATED/.test(def), 'hub_events CHECK not widened');
    const idx = (await q("SELECT indexname FROM pg_indexes WHERE tablename IN ('hub_run_bots','hub_report_history')")).rows.map(r => r.indexname);
    assert.ok(idx.includes('hub_run_bots_created_idx') && idx.includes('hub_report_history_recorded_idx'));
    await hub.migrate(); await hub.migrate();
  });

  await test('EXT: /hub/run-bots GET empty, POST requires auth, validates, inserts, history <=25, event write never breaks', async () => {
    let [c, j] = await call('GET', '/hub/run-bots'); assert.strictEqual(c, 200); assert.strictEqual(j.ok, true); assert.strictEqual(j.current, null); assert.deepStrictEqual(j.history, []);
    assert.strictEqual((await call('POST', '/hub/run-bots', null, {}))[0], 401);
    assert.strictEqual((await call('POST', '/hub/run-bots', 'ASTRA', { active: 'yes' }))[0], 400);
    assert.strictEqual((await call('POST', '/hub/run-bots', 'ASTRA', { expires_at: 'not-a-date' }))[0], 400);
    [c, j] = await call('POST', '/hub/run-bots', 'MASTER_GROK', {}); assert.strictEqual(c, 200);
    assert.strictEqual(j.ok, true); assert.strictEqual(j.agent, 'MASTER_GROK');
    assert.strictEqual(j.run_bots.mode, 'run_bots'); assert.strictEqual(j.run_bots.active, true); assert.strictEqual(j.run_bots.triggered_by, 'MASTER_GROK'); assert.deepStrictEqual(j.run_bots.payload, {});
    [c, j] = await call('POST', '/hub/run-bots', 'DOT_CHIEF', { mode: 'autopilot', triggered_by: 'phone', expires_at: '2030-01-01T00:00:00Z', payload: { from: 'phone-app', n: 1 } });
    assert.strictEqual(c, 200); assert.strictEqual(j.run_bots.mode, 'autopilot'); assert.strictEqual(j.run_bots.triggered_by, 'phone'); assert.deepStrictEqual(j.run_bots.payload, { from: 'phone-app', n: 1 });
    for (let i = 0; i < 30; i++) await call('POST', '/hub/run-bots', 'ASTRA', { mode: 'stop', active: false, payload: { i } });
    [c, j] = await call('GET', '/hub/run-bots'); assert.strictEqual(j.history.length, 25);
    assert.strictEqual(j.current.mode, 'stop'); assert.strictEqual(j.current.active, false); assert.strictEqual(String(j.current.id), String(j.history[0].id));
    assert.strictEqual((await q('SELECT COUNT(*)::int n FROM hub_run_bots')).rows[0].n, 32);
  });

  await test('EXT: /hub/roles GET/POST upsert on role_key, ordered, validation, CORS', async () => {
    let [c, j] = await call('GET', '/hub/roles'); assert.strictEqual(c, 200); assert.deepStrictEqual(j.roles, []);
    assert.strictEqual((await call('POST', '/hub/roles', null, { role_key: 'master_chief', holder: 'X' }))[0], 401);
    assert.strictEqual((await call('POST', '/hub/roles', 'MASTER_GROK', { holder: 'X' }))[0], 400);
    assert.strictEqual((await call('POST', '/hub/roles', 'MASTER_GROK', { role_key: 'r' }))[0], 400);
    [c, j] = await call('POST', '/hub/roles', 'MASTER_GROK', { role_key: 'master_chief', holder: 'MASTER_GROK', acting_chief: 'DOT_CHIEF', mode: 'daily', expires_at: '2030-01-01T00:00:00Z', payload: { note: 'a' } });
    assert.strictEqual(c, 200); assert.strictEqual(j.agent, 'MASTER_GROK'); assert.strictEqual(j.role.role_key, 'master_chief'); assert.strictEqual(j.role.updated_by, 'MASTER_GROK'); assert.deepStrictEqual(j.role.payload, { note: 'a' });
    await call('POST', '/hub/roles', 'DOT_CHIEF', { role_key: 'a_role', holder: 'GEMINI' });
    [c, j] = await call('POST', '/hub/roles', 'DOT_CHIEF', { role_key: 'master_chief', holder: 'DOT_CHIEF' });
    assert.strictEqual(j.role.holder, 'DOT_CHIEF'); assert.strictEqual(j.role.acting_chief, null); assert.strictEqual(j.role.updated_by, 'DOT_CHIEF'); assert.deepStrictEqual(j.role.payload, {});
    [c, j] = await call('GET', '/hub/roles'); assert.deepStrictEqual(j.roles.map(r => r.role_key), ['a_role', 'master_chief']);
    assert.strictEqual((await q('SELECT COUNT(*)::int n FROM hub_role_controls')).rows[0].n, 2);
    const o = await fetch(base + '/hub/roles'); assert.strictEqual(o.headers.get('access-control-allow-origin'), '*');
  });

  await test('EXT: /hub/reports/import upsert by external_id, plain insert without, atomic batch, GET paging/order/limits', async () => {
    let [c, j] = await call('GET', '/hub/reports', 'MASTER_GROK'); assert.strictEqual(c, 200); assert.strictEqual(j.total, 0); assert.deepStrictEqual(j.reports, []);
    assert.strictEqual((await call('POST', '/hub/reports/import', null, { records: [] }))[0], 401);
    assert.strictEqual((await call('POST', '/hub/reports/import', 'MASTER_GROK', { records: [] }))[0], 400);
    assert.strictEqual((await call('POST', '/hub/reports/import', 'MASTER_GROK', { records: [{ title: 'ok' }, 'bad'] }))[0], 400);
    assert.strictEqual((await call('POST', '/hub/reports/import', 'MASTER_GROK', { records: [{ title: 'ok' }, { recorded_at: 'nope' }] }))[0], 400);
    assert.strictEqual((await q('SELECT COUNT(*)::int n FROM hub_report_history')).rows[0].n, 0, 'failed batch inserted nothing');
    const recs = []; for (let i = 1; i <= 120; i++) recs.push({ external_id: 'legacy-' + i, agent: 'DOT_CHIEF', task_id: 'BL-' + i, title: 'Report ' + i, summary: 'sum ' + i, recorded_at: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(), extra_legacy_field: { k: i } });
    [c, j] = await call('POST', '/hub/reports/import', 'MASTER_GROK', { records: recs }); assert.strictEqual(c, 200);
    assert.deepStrictEqual([j.ok, j.agent, j.processed, j.total], [true, 'MASTER_GROK', 120, 120]);
    [c, j] = await call('POST', '/hub/reports/import', 'GEMINI', { records: recs.slice(0, 10).map(r => Object.assign({}, r, { summary: 'updated' })) });
    assert.deepStrictEqual([j.processed, j.total], [10, 120], 're-import is idempotent');
    assert.strictEqual((await q("SELECT COUNT(*)::int n FROM hub_report_history WHERE summary='updated' AND imported_by='GEMINI'")).rows[0].n, 10);
    [c, j] = await call('POST', '/hub/reports/import', 'MASTER_GROK', { external_id: '  ', title: 'single no id', summary: 'x' }); assert.deepStrictEqual([j.processed, j.total], [1, 121]);
    [c, j] = await call('POST', '/hub/reports/import', 'MASTER_GROK', { title: 'single no id', summary: 'x' }); assert.strictEqual(j.total, 122, 'no external_id -> plain insert (no dedupe)');
    [c, j] = await call('POST', '/hub/reports/import', 'MASTER_GROK', { external_id: 'legacy-5', title: 'Report 5' });
    assert.strictEqual(j.total, 122);
    const r5 = (await q("SELECT * FROM hub_report_history WHERE external_id='legacy-5'")).rows[0];
    assert.strictEqual(r5.recorded_at.toISOString(), new Date(Date.UTC(2026, 11, 1, 0, 5)).toISOString(), 'recorded_at preserved when not supplied on re-import');
    assert.deepStrictEqual(r5.payload, { external_id: 'legacy-5', title: 'Report 5' });
    const r7 = (await q("SELECT * FROM hub_report_history WHERE external_id='legacy-7'")).rows[0]; assert.deepStrictEqual(r7.payload.extra_legacy_field, { k: 7 }); assert.strictEqual(r7.source, 'legacy_agent_desk');
    [c, j] = await call('GET', '/hub/reports', 'MASTER_GROK'); assert.strictEqual(j.reports.length, 100); assert.strictEqual(j.total, 122);
    [c, j] = await call('GET', '/hub/reports?limit=9999', 'MASTER_GROK'); assert.strictEqual(j.reports.length, 122 > 500 ? 500 : 122);
    [c, j] = await call('GET', '/hub/reports?limit=5&offset=2', 'MASTER_GROK'); assert.strictEqual(j.reports.length, 5);
    [c, j] = await call('GET', '/hub/reports?limit=abc&offset=-4', 'MASTER_GROK'); assert.strictEqual(j.reports.length, 100);
    [c, j] = await call('GET', '/hub/reports?limit=3', 'MASTER_GROK'); const ts = j.reports.map(r => new Date(r.recorded_at).getTime()); assert.ok(ts[0] >= ts[1] && ts[1] >= ts[2], 'ordered recorded_at DESC');
    [c, j] = await call('POST', '/hub/reports/import', 'MASTER_GROK', [{ external_id: 'arr-1', title: 'bare array' }]); assert.strictEqual(j.total, 123);
  });

  await test('AUTH: GET /hub/reports requires a valid worker bearer token (401 none / wrong), 200 with token; import still 401 unauthenticated', async () => {
    let r = await fetch(base + '/hub/reports'); let j = await r.json();
    assert.strictEqual(r.status, 401); assert.strictEqual(j.ok, false); assert.ok(!('reports' in j));
    r = await fetch(base + '/hub/reports?limit=5', { headers: { Authorization: 'Bearer wrong-token-0000000000000000' } }); j = await r.json();
    assert.strictEqual(r.status, 401); assert.ok(!('reports' in j));
    r = await fetch(base + '/hub/reports/', { headers: { Authorization: 'Basic abc' } }); assert.strictEqual(r.status, 401, 'trailing slash + non-bearer scheme');
    for (const w of WK) { const [c, jj] = await call('GET', '/hub/reports', w); assert.strictEqual(c, 200, w); assert.strictEqual(jj.ok, true); assert.ok(Array.isArray(jj.reports)); assert.strictEqual(typeof jj.total, 'number'); }
    assert.strictEqual((await call('POST', '/hub/reports/import', null, { records: [{ title: 'x' }] }))[0], 401);
    r = await fetch(base + '/hub/reports/import', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-token-0000000000000000' }, body: JSON.stringify({ records: [{ title: 'x' }] }) });
    assert.strictEqual(r.status, 401);
    assert.strictEqual((await call('GET', '/hub/state'))[0], 200, '/hub/state stays public');
    assert.strictEqual((await call('GET', '/status'))[0], 200, '/status stays public');
  });

  await test('EXT: /hub/state keeps every existing key and adds run_bots, roles, report_history_count; agents still reported', async () => {
    const [c, j] = await call('GET', '/hub/state'); assert.strictEqual(c, 200); assert.strictEqual(j.ok, true);
    for (const k of ['counts', 'agents', 'tasks', 'podium', 'swept']) assert.ok(k in j.hub, 'existing key ' + k);
    for (const k of ['db', 'rules', 'ts']) assert.ok(k in j, 'existing top key ' + k);
    assert.strictEqual(j.hub.run_bots.mode, 'stop'); assert.strictEqual(j.hub.roles.length, 2); assert.strictEqual(j.hub.report_history_count, 123);
    assert.strictEqual(j.hub.agents.length, 9);
    const [, st] = await call('GET', '/status'); assert.ok(st.ok && st.workers);
    assert.strictEqual((await call('GET', '/hub/nope'))[0], 404);
  });

  await test('EXT: audit events RUN_BOTS_UPDATED / ROLE_CONTROL_UPDATED are logged automatically if the hub_events type CHECK is ever widened (test DB only)', async () => {
    assert.strictEqual(await events('RUN_BOTS_UPDATED'), 0, 'currently skipped safely under the frozen CHECK');
    const { rows: [{ conname }] } = await q("SELECT conname FROM pg_constraint WHERE conrelid='hub_events'::regclass AND contype='c'");
    await q('ALTER TABLE hub_events DROP CONSTRAINT ' + conname);
    assert.strictEqual((await call('POST', '/hub/run-bots', 'MASTER_GROK', { mode: 'run_bots' }))[0], 200);
    assert.strictEqual((await call('POST', '/hub/roles', 'MASTER_GROK', { role_key: 'zz', holder: 'H' }))[0], 200);
    assert.strictEqual(await events('RUN_BOTS_UPDATED'), 1); assert.strictEqual(await events('ROLE_CONTROL_UPDATED'), 1);
  });


  // ===== Run/Pause toggles, Overnight Mode lock, Resume All =====
  const FIVE = ['DOT_CHIEF', 'DOT_TWO', 'DOT_THREE', 'GEMINI', 'MASTER_GROK'];
  const CTRL = FIVE.concat(['GROK_BUILD', 'GROK_AGENT_3']);
  const agentOf = (j, a) => j.hub.agents.find(x => x.agent === a);
  const beatAll = async () => { hub._hbMemo.clear(); for (const a of FIVE) { await q('DELETE FROM hub_heartbeats WHERE agent=$1', [a]); assert.strictEqual((await call('POST', '/hub/heartbeat', a, {}))[0], 200); } };

  await test('CTL: defaults — all 5 agents active/green/can_claim, overnight off, exposed in /hub/roles AND /hub/state; legacy role rows unchanged', async () => {
    await beatAll();
    let [c, j] = await call('GET', '/hub/state'); assert.strictEqual(c, 200);
    assert.strictEqual(j.hub.overnight_mode, false); assert.strictEqual(j.hub.controls.overnight_mode, false);
    for (const a of FIVE) { const x = agentOf(j, a); assert.deepStrictEqual([x.paused, x.run_state, x.status, x.color, x.can_claim_tasks], [false, 'active', 'active', 'green', true], a); assert.strictEqual(x.controllable, true); assert.strictEqual(x.heartbeat, 'green', 'legacy heartbeat key preserved'); }
    assert.strictEqual(agentOf(j, 'ASTRA').controllable, false);
    assert.ok(!j.hub.roles.some(r => r.role_key === 'overnight_mode' || r.role_key.startsWith('agent_run:')), 'control rows hidden from legacy roles list');
    [c, j] = await call('GET', '/hub/roles'); assert.strictEqual(c, 200); assert.strictEqual(j.overnight_mode, false);
    assert.deepStrictEqual(j.control_agents, CTRL); assert.strictEqual(j.controls.length, 7);
    for (const a of FIVE) assert.deepStrictEqual([j.agents[a].run_state, j.agents[a].color, j.agents[a].can_claim_tasks], ['active', 'green', true]);
  });

  await test('CTL: unauthenticated / invalid-token writes -> 401 on every mutating toggle endpoint (and nothing changes)', async () => {
    const eps = [['/hub/roles', { action: 'pause', agent: 'DOT_TWO' }], ['/hub/roles/toggle', { agent: 'DOT_TWO' }], ['/hub/roles/pause', { agent: 'DOT_TWO' }], ['/hub/roles/resume', { agent: 'DOT_TWO' }],
      ['/hub/roles/overnight', { overnight_mode: true }], ['/hub/roles/resume-all', {}]];
    for (const [p, b] of eps) {
      assert.strictEqual((await call('POST', p, null, b))[0], 401, p);
      const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-token-0000000000000000' }, body: JSON.stringify(b) });
      assert.strictEqual(r.status, 401, p + ' wrong token');
    }
    const [, j] = await call('GET', '/hub/roles'); assert.strictEqual(j.overnight_mode, false); assert.strictEqual(j.agents.DOT_TWO.paused, false);
  });

  await test('CTL: pause DOT_TWO -> paused/grey/can_claim false; other 4 stay active/green; heartbeats still accepted while paused; resume -> active/green/true', async () => {
    let [c, j] = await call('POST', '/hub/roles/toggle', 'MASTER_GROK', { agent: 'DOT_TWO', paused: true }); assert.strictEqual(c, 200, JSON.stringify(j));
    assert.deepStrictEqual([j.agents.DOT_TWO.paused, j.agents.DOT_TWO.run_state], [true, 'paused']);
    [c, j] = await call('GET', '/hub/state'); const x = agentOf(j, 'DOT_TWO');
    assert.deepStrictEqual([x.paused, x.run_state, x.status, x.color, x.can_claim_tasks], [true, 'paused', 'paused', 'grey', false]);
    for (const a of FIVE.filter(a => a !== 'DOT_TWO')) { const y = agentOf(j, a); assert.deepStrictEqual([y.status, y.color, y.can_claim_tasks], ['active', 'green', true], a); }
    assert.strictEqual(x.heartbeat, 'green', 'process/heartbeat untouched by pause');
    [c, j] = await call('GET', '/hub/roles'); assert.deepStrictEqual([j.agents.DOT_TWO.status, j.agents.DOT_TWO.color, j.agents.DOT_TWO.can_claim_tasks], ['paused', 'grey', false]);
    assert.strictEqual((await call('POST', '/hub/heartbeat', 'DOT_TWO', {}))[0] < 300, true, 'paused agent can still heartbeat');
    // claim path respects pause
    assert.strictEqual((await mk('CTL-T1'))[0], 200);
    let [cc, cj] = await call('POST', '/hub/claim', 'DOT_TWO', { task_id: 'CTL-T1' }); assert.strictEqual(cc, 409); assert.strictEqual(cj.code, 'PAUSED'); assert.strictEqual(cj.can_claim_tasks, false);
    [cc, cj] = await call('POST', '/hub/claim', 'DOT_TWO', {}); assert.strictEqual(cc, 409); assert.strictEqual(cj.code, 'PAUSED');
    assert.strictEqual((await call('POST', '/hub/claim', 'DOT_THREE', { task_id: 'CTL-T1' }))[0], 200, 'running agents still claim');
    [c, j] = await call('POST', '/hub/roles', 'GEMINI', { action: 'resume', agent: 'dot_two' }); assert.strictEqual(c, 200, JSON.stringify(j));
    [c, j] = await call('GET', '/hub/state'); const z = agentOf(j, 'DOT_TWO');
    assert.deepStrictEqual([z.paused, z.run_state, z.status, z.color, z.can_claim_tasks], [false, 'active', 'active', 'green', true]);
    assert.strictEqual((await mk('CTL-T2'))[0], 200); assert.strictEqual((await call('POST', '/hub/claim', 'DOT_TWO', { task_id: 'CTL-T2' }))[0], 200, 'resumed agent claims again');
  });

  await test('CTL: toggle flips when no paused flag, run_state accepted, validation 400s, unknown agent 400, reserved role_key blocked on legacy POST /hub/roles', async () => {
    let [c, j] = await call('POST', '/hub/roles/toggle', 'MASTER_GROK', { agent: 'GEMINI' }); assert.strictEqual(c, 200); assert.strictEqual(j.agents.GEMINI.paused, true);
    [c, j] = await call('POST', '/hub/roles/toggle', 'MASTER_GROK', { agent: 'GEMINI' }); assert.strictEqual(j.agents.GEMINI.paused, false);
    [c, j] = await call('POST', '/hub/roles/toggle', 'MASTER_GROK', { agent: 'GEMINI', run_state: 'paused' }); assert.strictEqual(j.agents.GEMINI.paused, true);
    [c, j] = await call('POST', '/hub/roles/toggle', 'MASTER_GROK', { agent: 'GEMINI', run_state: 'active' }); assert.strictEqual(j.agents.GEMINI.paused, false);
    assert.strictEqual((await call('POST', '/hub/roles/toggle', 'MASTER_GROK', { agent: 'GEMINI', paused: 'yes' }))[0], 400);
    assert.strictEqual((await call('POST', '/hub/roles/toggle', 'MASTER_GROK', { agent: 'GEMINI', run_state: 'nope' }))[0], 400);
    assert.strictEqual((await call('POST', '/hub/roles/toggle', 'MASTER_GROK', { agent: 'ASTRA', paused: true }))[0], 400);
    assert.strictEqual((await call('POST', '/hub/roles/toggle', 'MASTER_GROK', {}))[0], 400);
    assert.strictEqual((await call('POST', '/hub/roles/overnight', 'MASTER_GROK', { overnight_mode: 'on' }))[0], 400);
    assert.strictEqual((await call('POST', '/hub/roles', 'MASTER_GROK', { action: 'bogus' }))[0], 400);
    assert.strictEqual((await call('POST', '/hub/roles', 'MASTER_GROK', { role_key: 'overnight_mode', holder: 'x' }))[0], 400);
    assert.strictEqual((await call('POST', '/hub/roles', 'MASTER_GROK', { role_key: 'agent_run:DOT_TWO', holder: 'x' }))[0], 400);
    assert.strictEqual((await call('POST', '/hub/roles', 'MASTER_GROK', { role_key: 'legacy-ok', holder: 'H' }))[0], 200, 'legacy role writes unchanged');
  });

  await test('CTL: Overnight Mode ON locks per-agent changes with 409 (all toggle routes), keeps state as-is, leaves reads/heartbeats open; OFF unlocks', async () => {
    await call('POST', '/hub/roles/pause', 'MASTER_GROK', { agent: 'DOT_TWO' });
    let [c, j] = await call('POST', '/hub/roles/overnight', 'MASTER_GROK', { overnight_mode: true }); assert.strictEqual(c, 200); assert.strictEqual(j.overnight_mode, true);
    for (const [p, b] of [['/hub/roles/toggle', { agent: 'DOT_THREE', paused: true }], ['/hub/roles/pause', { agent: 'DOT_THREE' }], ['/hub/roles/resume', { agent: 'DOT_TWO' }], ['/hub/roles', { action: 'toggle', agent: 'DOT_THREE' }]]) {
      [c, j] = await call('POST', p, 'MASTER_GROK', b); assert.strictEqual(c, 409, p); assert.strictEqual(j.code, 'LOCKED');
    }
    [c, j] = await call('GET', '/hub/state'); assert.strictEqual(j.hub.overnight_mode, true);
    assert.strictEqual(agentOf(j, 'DOT_THREE').paused, false, 'locked state unchanged'); assert.strictEqual(agentOf(j, 'DOT_TWO').paused, true);
    [c, j] = await call('GET', '/hub/roles'); assert.strictEqual(j.overnight_mode, true); assert.strictEqual(j.locked, true);
    assert.strictEqual((await call('POST', '/hub/heartbeat', 'DOT_THREE', {}))[0] < 300, true);
    [c, j] = await call('POST', '/hub/roles/overnight', 'MASTER_GROK', { overnight_mode: true }); assert.strictEqual(c, 200, 'idempotent');
    [c, j] = await call('POST', '/hub/roles/overnight', 'MASTER_GROK', { overnight_mode: false }); assert.strictEqual(c, 200); assert.strictEqual(j.overnight_mode, false);
    [c, j] = await call('POST', '/hub/roles/pause', 'MASTER_GROK', { agent: 'DOT_THREE' }); assert.strictEqual(c, 200);
    await call('POST', '/hub/roles/resume', 'MASTER_GROK', { agent: 'DOT_THREE' });
  });

  await test('CTL: Resume All unlocks overnight mode and resumes all 5 agents (works while locked); persists across hub re-initialisation (DB reload)', async () => {
    for (const a of ['DOT_TWO', 'GEMINI']) await call('POST', '/hub/roles/pause', 'MASTER_GROK', { agent: a });
    await call('POST', '/hub/roles/overnight', 'MASTER_GROK', { overnight_mode: true });
    // persistence: reload the whole pool, state must be identical (paused + locked)
    await hub.close(); const st2 = await hub.init(DB); assert.ok(st2.connected);
    let [c, j] = await call('GET', '/hub/state'); assert.strictEqual(j.hub.overnight_mode, true);
    assert.deepStrictEqual(FIVE.map(a => agentOf(j, a).paused), [false, true, false, true, false]);
    assert.strictEqual((await call('POST', '/hub/roles/pause', 'MASTER_GROK', { agent: 'DOT_CHIEF' }))[0], 409, 'lock survives reload');
    await beatAll();
    [c, j] = await call('POST', '/hub/roles/resume-all', 'MASTER_GROK', {}); assert.strictEqual(c, 200); assert.strictEqual(j.overnight_mode, false);
    for (const a of FIVE) assert.strictEqual(j.agents[a].paused, false);
    [c, j] = await call('GET', '/hub/state'); assert.strictEqual(j.hub.overnight_mode, false);
    for (const a of FIVE) { const x = agentOf(j, a); assert.deepStrictEqual([x.run_state, x.status, x.color, x.can_claim_tasks], ['active', 'active', 'green', true], a); }
    [c, j] = await call('POST', '/hub/roles', 'DOT_CHIEF', { action: 'resume_all' }); assert.strictEqual(c, 200, 'action form works too');
    await hub.close(); await hub.init(DB);
    [c, j] = await call('GET', '/hub/roles'); assert.strictEqual(j.overnight_mode, false); assert.ok(FIVE.every(a => j.agents[a].run_state === 'active'));
  });

  await test('CTL: concurrent toggles vs overnight lock never slip through (serialised on the overnight row)', async () => {
    const rs = await Promise.all([call('POST', '/hub/roles/pause', 'MASTER_GROK', { agent: 'DOT_CHIEF' }), call('POST', '/hub/roles/overnight', 'MASTER_GROK', { overnight_mode: true }),
      call('POST', '/hub/roles/pause', 'MASTER_GROK', { agent: 'GEMINI' }), call('POST', '/hub/roles/pause', 'MASTER_GROK', { agent: 'DOT_THREE' })]);
    assert.ok(rs.every(r => [200, 409].includes(r[0])), JSON.stringify(rs.map(r => r[0])));
    const [, j] = await call('GET', '/hub/roles'); assert.strictEqual(j.overnight_mode, true);
    const okPauses = rs.slice(0, 4).filter((r, i) => i !== 1 && r[0] === 200).length; const paused = FIVE.filter(a => j.agents[a].paused).length;
    assert.strictEqual(paused, okPauses, 'only writes that returned 200 took effect');
    assert.strictEqual((await call('POST', '/hub/roles/resume-all', 'MASTER_GROK', {}))[0], 200);
  });

  await test('CTL: dashboard UI /hub/dashboard returns 200 HTML with no secrets; /hub/state + /hub/reports auth still intact', async () => {
    for (const p of ['/hub/dashboard?view=classic', '/hub/ui', '/hub/overnight']) {
      const r = await fetch(base + p); const body = await r.text();
      assert.strictEqual(r.status, 200, p); assert.ok(/text\/html/.test(r.headers.get('content-type'))); assert.ok(body.includes('Overnight Control Panel') && body.includes('Resume All'));
      for (const w of WK) assert.ok(!body.includes(tok(w)), 'no token in html');
      assert.ok(!/Bearer [A-Za-z0-9_-]{16,}/.test(body), 'no hardcoded bearer');
    }
    assert.strictEqual((await fetch(base + '/hub/reports')).status, 401);
    assert.strictEqual((await call('GET', '/hub/reports', 'MASTER_GROK'))[0], 200);
  });

  await test('CLOCK: lane mapping, clock-on/off events, usage_pct, timestamps, task fields, card mode, GET /hub/clock-events', async () => {
    assert.strictEqual(hub.laneFor('GROK_BUILD'), 'Lane 6 (Grok 4.7 Build)'); assert.strictEqual(hub.laneFor('GROK_AGENT_3'), 'Lane 7 (Grok Agent 3 / Free)');
    assert.strictEqual(hub.laneFor('MASTER_GROK'), 'Lane 5 (Master Bot)'); assert.strictEqual(hub.laneFor('NEW_AGENT', 'Lane 9 (New)'), 'Lane 9 (New)'); assert.strictEqual(hub.laneFor('NEW_AGENT'), 'NEW_AGENT');
    let [c, j] = await call('POST', '/hub/clock-on', 'GEMINI', { task_id: 'LOL NBA Street Game Plan', usage_pct: '1.5', note: 'start' });
    assert.strictEqual(c, 200); assert.strictEqual(j.clock_state, 'CLOCKED ON'); assert.strictEqual(j.usage_pct, 1.5); assert.ok(!isNaN(Date.parse(j.clocked_at)));
    assert.strictEqual(j.agents.GEMINI.lane, 'Lane 4 (Gemini)'); assert.strictEqual(j.agents.GEMINI.last_clock_action, 'CLOCK ON');
    [c, j] = await call('GET', '/hub/roles'); const g = j.agents.GEMINI;
    assert.strictEqual(g.clock_state, 'CLOCKED ON'); assert.strictEqual(g.color, 'green'); assert.strictEqual(g.active_task, 'LOL NBA Street Game Plan'); assert.strictEqual(g.card_display_mode, 'custom');
    assert.ok(Object.values(j.agents).every(a => a.card_display_mode === 'custom' && Array.isArray(a.pending_tasks)));
    [c, j] = await call('POST', '/hub/clock-off', 'MASTER_GROK', { agent: 'GROK_BUILD', usage_pct: 0, note: 'off' });
    assert.strictEqual(c, 200); assert.strictEqual(j.clock_state, 'CLOCKED OFF'); assert.strictEqual(j.usage_pct, 0);
    [c, j] = await call('POST', '/hub/clock-off', 'MASTER_GROK', { agent: 'GROK_AGENT_3', usage_pct: 'abc' }); assert.strictEqual(j.usage_pct, null);
    [c, j] = await call('POST', '/hub/clock-off', 'MASTER_GROK', { agent: 'NOT_AN_AGENT' }); assert.strictEqual(c, 400);
    [c, j] = await call('GET', '/hub/roles');
    for (const a of ['GROK_BUILD', 'GROK_AGENT_3']) { const x = j.agents[a]; assert.strictEqual(x.clock_state, 'CLOCKED OFF'); assert.strictEqual(x.color, 'grey'); assert.strictEqual(x.last_heartbeat_age_s, null); assert.ok(x.last_clock_at); assert.strictEqual(x.last_clock_action, 'CLOCK OFF'); assert.strictEqual(x.active_task, null); }
    assert.strictEqual(j.agents.GROK_BUILD.last_session_usage_pct, 0);
    assert.strictEqual((await q("SELECT COUNT(*)::int n FROM hub_heartbeats WHERE agent IN ('GROK_BUILD','GROK_AGENT_3')")).rows[0].n, 0);
    assert.strictEqual(j.agents.MASTER_GROK.last_clock_at, null, 'untouched lane has no clock event');
    [c, j] = await call('GET', '/hub/clock-events');
    assert.strictEqual(c, 200); assert.ok(j.ok && j.events.length === 3 && j.events[0].action === 'CLOCK OFF' && j.events[2].action === 'CLOCK ON'); assert.strictEqual(j.events[2].lane, 'Lane 4 (Gemini)');
    const [, s] = await call('GET', '/hub/state'); assert.strictEqual(s.hub.clock_events.length, 3);
    assert.strictEqual(s.hub.agents.find(a => a.agent === 'GEMINI').active_task, 'LOL NBA Street Game Plan');
  });

  await test('BLOCK QUEUE: count/max/overflow in /hub/state', async () => {
    let [, s] = await call('GET', '/hub/state'); const base0 = s.hub.block_queue_count;
    assert.strictEqual(s.hub.block_queue_max, 10); assert.strictEqual(s.hub.block_queue_overflow, base0 >= 10);
    for (let i = 0; i < 10 - base0; i++) await mk('BLK-CAP-' + i);
    [, s] = await call('GET', '/hub/state'); assert.strictEqual(s.hub.block_queue_count, 10); assert.strictEqual(s.hub.block_queue_overflow, true);
    await q("DELETE FROM hub_tasks WHERE task_id LIKE 'BLK-CAP-%'");
    [, s] = await call('GET', '/hub/state'); assert.strictEqual(s.hub.block_queue_overflow, false);
  });

  server.close(); await hub.close(); await admin.end();
  const failed = results.filter(r => r[0] === 'FAIL').length;
  console.log(`\n${results.length - failed}/${results.length} passed`); process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
