'use strict';
// Chief Watchdog (Autopilot) unit tests: default ON for all three boards, switch persistence, auto-claim loop, 2-minute watchdog, 3-restart alert on all channels, reset on completion.
const os = require('os'); const path = require('path'); const fs = require('fs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nps-autopilot-'));
process.env.AUTOPILOT_REPO_FILE = path.join(tmp, 'autopilot.json');
process.env.AUTOPILOT_PATH = path.join(tmp, 'box-autopilot.json');
process.env.AUTOPILOT_NO_GITHUB = '1';
process.env.CHIEF_OF_STAFF_PATH = path.join(tmp, 'cos.json');
const assert = require('node:assert/strict');
const ap = require('./autopilot'); const rq = require('./rollingQueue');
(async () => {
  // 1. default ON for all three boards, plain-English labels
  for (const s of ['dot', 'grok', 'astra']) { const v = ap.view(s); assert.equal(v.enabled, true); assert.equal(v.label, 'Watchdog ON'); assert.equal(v.consecutive_restarts, 0); }
  assert.equal(ap.getAll().default_enabled, true); assert.equal(ap.resolve('chatgpt'), 'astra'); assert.equal(ap.resolve('Chief of Dots'), 'dot'); assert.equal(ap.resolve('nope'), null);
  // 2. toggle OFF / ON, persisted to disk and reloaded
  let r = ap.set('grok', false); assert.equal(r.ok, true); assert.equal(r.label, 'Watchdog OFF'); assert.equal(r.persisted.repo, true);
  assert.equal(JSON.parse(fs.readFileSync(process.env.AUTOPILOT_REPO_FILE, 'utf8')).boards.grok.enabled, false);
  ap._init(); assert.equal(ap.isEnabled('grok'), false); assert.equal(ap.isEnabled('dot'), true); assert.equal(ap.isEnabled('astra'), true);
  assert.equal(ap.set('grok', 'yes').ok, false); assert.equal(ap.set('bogus', true).ok, false);
  r = ap.set('grok', true); assert.equal(r.label, 'Watchdog ON'); ap._init(); assert.equal(ap.isEnabled('grok'), true);
  // 3. clock-in arms automatically, but an owner switch-off sticks until a manual instruction
  ap.set('dot', false); assert.equal(ap.clockIn('dot').armed, false); assert.equal(ap.isEnabled('dot'), false);
  assert.equal(ap.clockIn('dot', { manual_instruction: true }).armed, false); assert.equal(ap.isEnabled('dot'), false); // clock-in NEVER re-arms (COB-GROK-72/73)
  ap.set('dot', true); assert.equal(ap.isEnabled('dot'), true); // only the explicit set() turns it back ON
  // 4. auto-claim loop (armed boards claim, a switched-off board is parked)
  const mk = (seat, ids) => rq.parseOrderFile(JSON.stringify({ chief: seat, exclusive: true, active: ids.map((id) => ({ task_id: id, title: id, status: 'open' })) }), seat);
  for (const s of ['dot', 'grok', 'astra']) rq._state.orders[s] = mk(s, [s + '-1', s + '-2', s + '-3']);
  rq.setLaneProbe(async () => false);
  ap.set('astra', false);
  let o = await rq.idleTick(); assert.equal(o.grok.task_id, 'grok-1'); assert.equal(o.dot.task_id, 'dot-1'); assert.equal(o.astra.decision, 'watchdog_off_chief_parked'); assert.equal(o.astra.task_id, null);
  ap.set('astra', true); o = await rq.idleTick(); assert.equal(o.astra.task_id, 'astra-1');
  // 5. 2-minute watchdog: no restart inside the window, restart after it
  const sent = []; const notified = []; const armedEv = []; const armedNotes = [];
  ap.configure({ emit: async (ev, payload) => { if (ev === 'watchdog.armed') { armedEv.push({ ev, payload }); return { ok: true, http_status: 200 }; } sent.push({ ev, payload }); return { ok: true, http_status: 200 }; }, notify: async (n) => { if (/Watchdog is now ON/.test(n.title)) { armedNotes.push(n); return { ok: true }; } notified.push(n); return { ok: true }; } });
  const T0 = Date.now(); ap._seats.grok.last_progress_at = T0; ap._seats.grok.consecutive_restarts = 0; ap._seats.grok.last_restart_at = null;
  let c = await ap.check({ now: T0 + 119000, board: 'grok' }); assert.equal(c.results[0].action, 'none'); assert.equal(c.results[0].reason, 'making_progress');
  c = await ap.check({ now: T0 + 120000, board: 'grok' }); assert.equal(c.results[0].action, 'restart'); assert.equal(c.results[0].consecutive_restarts, 1); assert.ok(c.results[0].claimed_task);
  assert.equal(ap.view('grok').restarts_total >= 1, true); assert.equal(sent.length, 0);
  // a switched-off board is never restarted
  ap.set('dot', false); c = await ap.check({ now: T0 + 999999, board: 'dot' }); assert.equal(c.results[0].reason, 'watchdog_off'); ap.set('dot', true);
  // 6. completion resets the counter
  ap._seats.grok.consecutive_restarts = 2; rq._state.orders.grok = rq.parseOrderFile(JSON.stringify({ chief: 'grok', exclusive: true, active: [{ task_id: 'grok-2', title: 'x', status: 'open' }], completed: [] }), 'grok'); await rq.idleTick();
  rq._state.orders.grok = rq.parseOrderFile(JSON.stringify({ chief: 'grok', exclusive: true, active: [{ task_id: 'grok-2', title: 'x', status: 'open' }], completed: [{ task_id: 'grok-1', title: 'done', status: 'completed', completed_at: '2026-12-13T20:00:00+11:00' }] }), 'grok'); await rq.idleTick();
  assert.equal(ap.view('grok').consecutive_restarts, 0);
  // 7. three restarts in a row -> alert on all three channels, only once
  const T1 = Date.now(); const W = 1000; ap._seats.grok.last_progress_at = T1; ap._seats.grok.consecutive_restarts = 0; ap._seats.grok.last_restart_at = null; ap._seats.grok.alert_active = false;
  rq._state.orders.grok = mk('grok', ['grok-a', 'grok-b']);
  for (let i = 1; i <= 2; i++) { c = await ap.check({ now: T1 + W * i, window_ms: W, board: 'grok' }); assert.equal(c.results[0].action, 'restart'); assert.equal(c.results[0].alert, undefined); }
  assert.equal(sent.length, 0);
  c = await ap.check({ now: T1 + W * 3, window_ms: W, board: 'grok' }); assert.equal(c.results[0].consecutive_restarts, 3);
  const al = c.results[0].alert; assert.ok(al); assert.deepEqual(al.channels.map((x) => x.channel), ['ubuntu_desktop', 'chat', 'voice']);
  assert.equal(sent.length, 1); assert.equal(sent[0].ev, 'autopilot.stalled');
  const ch = sent[0].payload.channels; assert.equal(ch[0].channel, 'ubuntu_desktop'); assert.equal(ch[0].urgency, 'critical'); assert.equal(ch[1].channel, 'chat'); assert.equal(ch[2].channel, 'voice'); assert.equal(ch[2].speak_if_call_active, true);
  assert.ok(/Chief of Grok has stopped making progress/.test(ch[2].spoken_text)); assert.equal(notified.length, 1); assert.equal(notified[0].urgency, 'critical'); assert.equal(al.channels[0].status, 'delivered');
  c = await ap.check({ now: T1 + W * 4, window_ms: W, board: 'grok' }); assert.equal(c.results[0].alert, undefined); assert.equal(sent.length, 1); // no alert flood
  // 8. completion afterwards resets the counter and re-arms the alert
  ap.noteProgress('grok'); assert.equal(ap.view('grok').consecutive_restarts, 0); assert.equal(ap.view('grok').alert_active, false);
  // 9. safe test mode: fires the real alert path without changing the board
  const before = JSON.stringify(ap.view('grok', 1)); const sim = await ap.simulate('grok', {}); assert.equal(sim.test, true); assert.equal(sim.simulated_restarts.length, 3); assert.equal(sent.length, 2); assert.equal(sent[1].payload.test, true); assert.ok(/This is only a test/.test(sent[1].payload.message));
  assert.equal(sim.live_board_unchanged.enabled, true); assert.equal(sim.live_board_unchanged.consecutive_restarts, 0); assert.equal(JSON.stringify(ap.view('grok', 1)), before);
  // 10. Ubuntu host unreachable -> queued, never lost
  ap.configure({ notify: async () => ({ ok: false, error: 'ENOENT' }) }); const q = await ap.fireAlert('dot', { test: true }); assert.equal(q.channels[0].status, 'queued'); assert.equal(q.channels[0].host_reachable, false);
  // 11. no pending work -> nothing to restart
  rq._state.orders.astra = mk('astra', []); c = await ap.check({ now: Date.now() + 9e6, board: 'astra' }); assert.equal(c.results[0].reason, 'no_pending_work');
  // 12. SETTLE-DELAY (COB-GROK-71/72/73): OFF while a task is in progress -> settling/draining, task not aborted, no new claim, then parks idle
  {
    let live = { grok: ['g-run'] };
    ap.configure({ inProgressTask: (s) => live[s] || [] });
    rq._state.orders.grok = rq.parseOrderFile(JSON.stringify({ chief: 'grok', exclusive: true, active: [{ task_id: 'g-run', title: 'running', status: 'in_progress' }, { task_id: 'g-next', title: 'next', status: 'open' }] }), 'grok'); ap.set('grok', true);
    let v = ap.set('grok', false);
    assert.equal(v.enabled, false); assert.equal(v.paused_by_owner, true); assert.equal(v.settling, true); assert.equal(v.draining_task_id, 'g-run');
    assert.equal(v.label, 'Watchdog OFF'); assert.equal(v.status_text, 'Finishing the current task, then pausing with no new tasks.');
    assert.equal(ap.canClaim('grok'), false);
    let o2 = await rq.idleTick(); assert.equal(o2.grok.task_id, null); assert.equal(o2.grok.decision, 'watchdog_off_chief_parked'); assert.equal(rq._idle.seats.grok.claim, null);
    let c2 = await ap.check({ now: Date.now() + 9e6, board: 'grok' }); assert.equal(c2.results[0].action, 'none'); assert.equal(c2.results[0].reason, 'watchdog_off_settling');
    assert.equal(ap.view('grok').settling, true);
    v = ap.set('grok', false); assert.equal(v.settling, true); assert.equal(v.draining_task_id, 'g-run'); // a re-sent OFF does not drop the drain
    live = { grok: [] }; // the in-progress task completes normally
    rq._state.orders.grok = rq.parseOrderFile(JSON.stringify({ chief: 'grok', exclusive: true, active: [{ task_id: 'g-next', title: 'next', status: 'open' }], completed: [{ task_id: 'g-run', title: 'running', status: 'completed', completed_at: '2026-12-13T20:30:00+11:00' }] }), 'grok');
    o2 = await rq.idleTick(); assert.equal(o2.grok.task_id, null);
    v = ap.view('grok'); assert.equal(v.settling, false); assert.equal(v.draining_task_id, null); assert.equal(v.enabled, false); assert.equal(v.paused_by_owner, true);
    assert.equal(v.status_text, 'The watchdog is off and this chief is parked idle waiting for Tiffany.'); assert.equal(v.parked_idle, true);
    ap.set('grok', true); v = ap.set('grok', false); assert.equal(v.settling, false); assert.equal(v.draining_task_id, null); // nothing in progress -> parks immediately
    // several tasks in flight / lagging board read: settling lasts until none is in progress
    ap.set('grok', true); live = { grok: ['g-a', 'g-b'] }; v = ap.set('grok', false); assert.equal(v.settling, true); assert.equal(v.draining_task_id, 'g-a');
    live = { grok: ['g-b'] }; v = ap.view('grok'); assert.equal(v.settling, true); assert.equal(v.draining_task_id, 'g-b');
    live = { grok: [] }; v = ap.view('grok'); assert.equal(v.settling, false); assert.equal(v.enabled, false);
    // 13. ANTI-REARM: paused_by_owner never auto-rearms
    assert.equal(ap.clockIn('grok').armed, false); assert.equal(ap.clockIn('grok', { manual_instruction: true }).armed, false);
    ap.noteProgress('grok'); await rq.idleTick(); await ap.check({ now: Date.now() + 9e6 }); await ap.check({ now: Date.now() + 9e6, board: 'grok' });
    assert.equal(ap.view('grok').enabled, false); assert.equal(ap.view('grok').paused_by_owner, true);
    ap._seats.grok.enabled = true; assert.equal(ap.canClaim('grok'), false); assert.equal(ap.view('grok').enabled, false); // invariant repairs a half-armed board
    ap._init(); assert.equal(ap.canClaim('grok'), false); assert.equal(ap.view('grok').label, 'Watchdog OFF'); // server restart / reload from the saved file
    fs.writeFileSync(process.env.AUTOPILOT_REPO_FILE, JSON.stringify({ boards: { grok: { enabled: true, paused_by_owner: true }, dot: { enabled: false }, astra: { enabled: true } } }));
    ap._init(); assert.equal(ap.canClaim('grok'), false); assert.equal(ap.canClaim('dot'), false); assert.equal(ap.canClaim('astra'), true); // conflicting saved state loads as OFF
    ap.configure({ forceClaim: () => { throw new Error('forceClaim must never run while OFF'); } });
    ap._seats.grok.last_progress_at = 0; c2 = await ap.check({ now: Date.now() + 9e6, board: 'grok' }); assert.equal(c2.results[0].action, 'none');
    v = ap.set('grok', true); assert.equal(v.enabled, true); assert.equal(v.paused_by_owner, false); assert.equal(v.settling, false); assert.equal(ap.canClaim('grok'), true); // only an explicit ON
  }
  // 14. durable database state: saved OFF loads as OFF after a restart, an explicit ON is saved, nothing else writes enabled:true
  {
    const rows = { grok: { seat: 'grok', enabled: false, paused_by_owner: true, settling: false, draining_task_id: null }, dot: { seat: 'dot', enabled: true, paused_by_owner: true } };
    const queries = []; const pool = { query: async (sql, args) => { queries.push([sql, args]); return /^SELECT/.test(sql) ? { rows: Object.values(rows) } : { rows: [] }; } };
    ap._init(); const lr = await ap.loadDb(() => pool); assert.equal(lr.ok, true);
    assert.equal(ap.canClaim('grok'), false); assert.equal(ap.canClaim('dot'), false); assert.equal(ap.canClaim('astra'), true);
    await new Promise((r) => setTimeout(r, 20)); assert.ok(queries.some((q) => /INSERT INTO chief_watchdog/.test(q[0])));
    ap.set('grok', true); await new Promise((r) => setTimeout(r, 20)); const last = queries.filter((q) => /INSERT INTO chief_watchdog/.test(q[0]) && q[1][0] === 'grok').pop(); assert.equal(last[1][1], true); assert.equal(last[1][2], false);
    ap.set('grok', false); await new Promise((r) => setTimeout(r, 20)); const l2 = queries.filter((q) => /INSERT INTO chief_watchdog/.test(q[0]) && q[1][0] === 'grok').pop(); assert.equal(l2[1][1], false); assert.equal(l2[1][2], true);
    await ap.loadDb(() => null);
  }
  // 15. Watchdog turned ON -> immediate three-channel watchdog.armed ping (COB-GROK-76); OFF and no-op ON do not ping
  {
    // Drain alerts queued by earlier cases before measuring this case's alerts.
    await Promise.all(ap._armedPings);
    ap._init(); armedEv.length = 0; armedNotes.length = 0;
    ap.configure({ forceClaim: () => null, inProgressTask: () => [], notify: async (n) => { if (/Watchdog is now ON/.test(n.title)) armedNotes.push(n); return { ok: true }; } });
    ap.set('grok', false); await new Promise((r) => setTimeout(r, 20)); assert.equal(armedEv.length, 0);
    const v = ap.set('grok', true); assert.equal(v.armed_alert, 'fired'); await Promise.all(ap._armedPings);
    assert.equal(armedEv.length, 1); assert.equal(armedEv[0].ev, 'watchdog.armed'); const pl = armedEv[0].payload;
    assert.equal(pl.message, 'Chief of Grok Watchdog is now ON and actively working through tasks.'); assert.deepEqual(pl.channels.map((c) => c.channel), ['ubuntu_desktop', 'chat', 'voice']);
    assert.equal(pl.channels[2].speak_if_call_active, true); assert.equal(pl.speak_if_call_active, true); assert.equal(armedNotes.length, 1);
    const ra = ap.getAll().recent_alerts[0]; assert.equal(ra.type, 'watchdog.armed'); assert.equal(ra.board, 'grok'); assert.ok(ra.at_aedt);
    ap.set('grok', true); await Promise.all(ap._armedPings); assert.equal(armedEv.length, 1); // already ON: no second ping
    assert.equal(ap.view('grok').alert_active, false); // the armed ping never counts as a stall alert
  }
  console.log('autopilot / watchdog tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
