'use strict';
// Chief of Staff Autopilot + 2-minute watchdog (Tiffany, 13 Dec 2026).
// One identical mechanism for all four Chief boards (grok / dot / astra / claude). Default ON for every board.
//   GET  /hub/autopilot                      -> state of all three boards (+ the active chief of staff)
//   POST /hub/autopilot {board, enabled}     -> turn one board's watchdog ON (true) or OFF (false, parks the chief idle)
//   POST /hub/autopilot/clock-in {board} -> a chief clocked in: refreshes the progress timer ONLY. It never turns a watchdog ON (Tiffany, 13 Dec 2026 8:24 PM AEDT: once OFF, it stays OFF until she clicks ON).
// WATCHDOG OFF = graceful settle-delay: a task already in progress is NOT interrupted (settling:true, draining_task_id), no new task is ever claimed,
// and once the in-progress task finishes the chief parks completely idle. set(board,true) is the ONLY code path that can turn a board back ON.
//   POST /hub/autopilot/watchdog-check {board?, test?, now_ms?, window_ms?} -> run one watchdog pass (test:true = safe dry run that fires the real alert path without touching the board)
// Watchdog: armed + pending work + no task finished for window_ms (default 120000) -> force-restart the loop and claim the next pending task;
// 3 restarts in a row without progress -> alerts on three channels (ubuntu_desktop critical, chat, voice).
const fs = require('fs');
const path = require('path');
const clock = require('./boardClock');
const chiefChat = require('./chiefChat');

const SEATS = ['grok', 'dot', 'astra', 'claude'];
const BOARD = { grok: 'Chief of Grok', dot: 'Chief of Dots', astra: 'Chief of ChatGPT', claude: 'Chief of Claude' };
const WATCHDOG_MS = 120000;
const ESCALATE_AT = 3;
const WATCHDOG_TICK_MS = 30000;
const windowMs = () => { const n = Number(process.env.AUTOPILOT_WATCHDOG_MS); return Number.isFinite(n) && n >= 50 ? Math.floor(n) : WATCHDOG_MS; };
const repoFile = () => process.env.AUTOPILOT_REPO_FILE || path.join(__dirname, 'chief-backlog', 'autopilot.json');
const boxFile = () => process.env.AUTOPILOT_PATH || '/workspace/notes/.autopilot.json';

let deps = { pendingCount: () => 0, forceClaim: () => null, inProgressTask: () => undefined, notify: null, emit: null };
const SETTLING_TEXT = 'Finishing the current task, then pausing with no new tasks.';
const PARKED_TEXT = 'The watchdog is off and this chief is parked idle waiting for Tiffany.';
const ON_TEXT = 'The watchdog is on and this chief keeps working through tasks.';
function configure(d) { deps = Object.assign({}, deps, d || {}); }

const seats = {};
function fresh(now) { return { enabled: true, paused_by_owner: false, settling: false, draining_task_id: null, last_progress_at: now, consecutive_restarts: 0, restarts_total: 0, last_restart_at: null, last_restart_task: null, alert_active: false, last_alert: null, updated_at: new Date(now).toISOString() }; }
function init(now) {
  const t = now == null ? Date.now() : now;
  for (const s of SEATS) seats[s] = fresh(t);
  try {
    const j = JSON.parse(fs.readFileSync(repoFile(), 'utf8'));
    for (const s of SEATS) { const r = j && j.boards && j.boards[s]; if (!r) continue;
      // Anti-rearm: a saved OFF (enabled:false OR paused_by_owner:true) always loads as OFF, even if the two fields disagree.
      applySaved(s, Object.assign({}, r, { enabled: r.enabled === false || r.paused_by_owner === true ? false : undefined })); }
  } catch (_) { /* default: everything ON */ }
}
init();
const alertLog = []; const armedPings = [];

function resolve(v) {
  if (v == null) return null;
  const s = String(v).trim().toLowerCase();
  if (SEATS.includes(s)) return s;
  if (s === 'chatgpt' || s === 'chief of chatgpt') return 'astra';
  if (s === 'dots' || s === 'chief of dots' || s === 'chief dot') return 'dot';
  if (s === 'master bot' || s === 'chief of grok') return 'grok';
  if (s === 'claude' || s === 'chief of claude') return 'claude';
  return null;
}
// Invariant: paused_by_owner === true always means enabled === false (nothing may leave a board half-armed).
function guard(st) { if (st.paused_by_owner && st.enabled) st.enabled = false; if (st.enabled && (st.settling || st.draining_task_id)) { st.settling = false; st.draining_task_id = null; } }
// Settle-delay bookkeeping: once the task being finished is no longer in progress (done or gone), the chief parks completely idle.
// Never changes enabled / paused_by_owner. inProgressTask() returns undefined while the board has not been read yet (then nothing changes).
function reconcile(seat, now) {
  const st = seats[seat]; if (!st) return; guard(st);
  if (!st.settling) return;
  let ip; try { ip = deps.inProgressTask(seat); } catch (_) { ip = undefined; }
  if (ip === undefined) return;
  const ids = Array.isArray(ip) ? ip : (ip ? [ip] : []);
  // Settling ends only when NOTHING is in progress on the board any more (covers several tasks in flight and a board read that lagged behind the click).
  if (!ids.length) { st.settling = false; st.draining_task_id = null; st.updated_at = new Date(now == null ? Date.now() : now).toISOString(); persist(); }
  else if (!ids.includes(st.draining_task_id)) { st.draining_task_id = ids[0]; persist(); }
}
// The single yes/no every claim path must ask: may this board claim or start a NEW task right now?
function canClaim(seat) { const st = seats[seat]; if (!st) return false; guard(st); return st.enabled === true && st.paused_by_owner !== true; }
function view(seat, now) {
  const st = seats[seat]; reconcile(seat, now);
  const t = now == null ? Date.now() : now;
  return {
    board: seat, board_name: BOARD[seat], enabled: st.enabled, status: st.enabled ? 'ON' : 'OFF',
    label: st.enabled ? 'Watchdog ON' : 'Watchdog OFF', status_text: st.enabled ? ON_TEXT : (st.settling ? SETTLING_TEXT : PARKED_TEXT),
    paused_by_owner: st.paused_by_owner, settling: !!st.settling, draining_task_id: st.draining_task_id || null, parked_idle: !st.enabled && !st.settling, last_progress_at: new Date(st.last_progress_at).toISOString(),
    seconds_since_progress: Math.max(0, Math.round((t - st.last_progress_at) / 1000)),
    consecutive_restarts: st.consecutive_restarts, restarts_total: st.restarts_total, last_restart_at: st.last_restart_at ? new Date(st.last_restart_at).toISOString() : null,
    last_restart_task: st.last_restart_task, alert_active: st.alert_active, last_alert: st.last_alert, updated_at: st.updated_at,
  };
}
function getAll(now) {
  let active = null; try { active = require('./chiefOfStaff').get().seat; } catch (_) {}
  return { ok: true, default_enabled: true, watchdog_ms: windowMs(), escalate_after_restarts: ESCALATE_AT, active_chief: active, boards: Object.fromEntries(SEATS.map((s) => [s, view(s, now)])), recent_alerts: alertLog.slice(0, 10) };
}
const isEnabled = (seat) => canClaim(seat);

// Durable store: Render's disk is wiped on every deploy/restart and no GitHub token is configured there, so the owner's ON/OFF choice is also kept in Postgres
// (table chief_watchdog). On boot the committed chief-backlog/autopilot.json is used first (so nothing is claimed while the database connects), then the database row wins.
let dbPool = () => null;
function applySaved(seat, r) {
  if (!r) return;
  const off = r.enabled === false || r.paused_by_owner === true;
  const st = seats[seat];
  if (off) { st.enabled = false; st.paused_by_owner = true; if (r.settling === true && typeof r.draining_task_id === 'string' && r.draining_task_id) { st.settling = true; st.draining_task_id = r.draining_task_id; } }
  else if (r.enabled === true) { st.enabled = true; st.paused_by_owner = false; st.settling = false; st.draining_task_id = null; }
  if (r.updated_at) st.updated_at = new Date(r.updated_at).toISOString();
}
async function loadDb(getPool) {
  if (getPool) { dbPool = getPool; chiefChat.setPool(getPool); }
  const pool = dbPool(); if (!pool) return { ok: false, reason: 'no_database' };
  try {
    await pool.query('CREATE TABLE IF NOT EXISTS chief_watchdog (seat text PRIMARY KEY, enabled boolean NOT NULL, paused_by_owner boolean NOT NULL, settling boolean NOT NULL DEFAULT false, draining_task_id text, updated_at timestamptz NOT NULL DEFAULT now())');
    const res = await pool.query('SELECT seat, enabled, paused_by_owner, settling, draining_task_id, updated_at FROM chief_watchdog');
    for (const row of res.rows || []) if (SEATS.includes(row.seat)) applySaved(row.seat, row);
    persistDb(); // makes sure all three rows exist
    return { ok: true, rows: (res.rows || []).length };
  } catch (e) { return { ok: false, error: e.message }; }
}
function persistDb() {
  const pool = dbPool(); if (!pool) return false;
  for (const seat of SEATS) { const st = seats[seat];
    Promise.resolve().then(() => pool.query('INSERT INTO chief_watchdog (seat, enabled, paused_by_owner, settling, draining_task_id, updated_at) VALUES ($1,$2,$3,$4,$5,now()) ON CONFLICT (seat) DO UPDATE SET enabled=$2, paused_by_owner=$3, settling=$4, draining_task_id=$5, updated_at=now()', [seat, st.enabled, st.paused_by_owner, !!st.settling, st.draining_task_id || null])).catch(() => {}); }
  return true;
}
function persist() {
  persistDb();
  const doc = { updated_at: new Date().toISOString(), note: 'Chief watchdog on/off per board. Default is ON.', boards: Object.fromEntries(SEATS.map((s) => [s, { enabled: seats[s].enabled, paused_by_owner: seats[s].paused_by_owner, settling: !!seats[s].settling, draining_task_id: seats[s].draining_task_id || null, updated_at: seats[s].updated_at }])) };
  const body = JSON.stringify(doc, null, 2) + '\n';
  const out = { box: false, repo: false, github: false, db: !!dbPool() };
  try { const p = boxFile(); if (fs.existsSync(path.dirname(p))) { fs.writeFileSync(p, body, { mode: 0o600 }); out.box = true; } } catch (_) {}
  try { fs.writeFileSync(repoFile(), body); out.repo = true; } catch (_) {}
  const tok = process.env.CHIEF_GITHUB_TOKEN || process.env.GITHUB_TOKEN;
  if (tok && typeof fetch === 'function' && !process.env.AUTOPILOT_NO_GITHUB) {
    const repo = process.env.CHIEF_GITHUB_REPO || 'controlmars1-byte/ap05e-receipt-service';
    const api = 'https://api.github.com/repos/' + repo + '/contents/chief-backlog/autopilot.json';
    const h = { Authorization: 'Bearer ' + tok, Accept: 'application/vnd.github+json', 'User-Agent': 'ap05e-receipt-service' };
    (async () => { try { const cur = await fetch(api + '?ref=main', { headers: h }); const sha = cur.ok ? (await cur.json()).sha : undefined;
      await fetch(api, { method: 'PUT', headers: Object.assign({ 'Content-Type': 'application/json' }, h), body: JSON.stringify({ message: 'Watchdog switch [skip ci]', content: Buffer.from(body).toString('base64'), sha, branch: 'main' }) }); } catch (_) {} })();
    out.github = 'queued';
  }
  return out;
}

function set(board, enabled, now) {
  const seat = resolve(board);
  if (!seat) return { ok: false, error: 'unknown board' };
  if (typeof enabled !== 'boolean') return { ok: false, error: 'enabled must be true or false' };
  const t = now == null ? Date.now() : now; const st = seats[seat]; const opts_wasOn = st.enabled === true && st.paused_by_owner !== true;
  st.enabled = enabled; st.paused_by_owner = !enabled; st.consecutive_restarts = 0; st.alert_active = false;
  if (enabled) { st.last_progress_at = t; st.settling = false; st.draining_task_id = null; } // a fresh window starts when it is switched back on
  else {
    // Graceful settle-delay: never abort the task in progress; remember it so it can finish, then park idle.
    let ip; try { ip = deps.inProgressTask(seat); } catch (_) { ip = undefined; }
    const ids = Array.isArray(ip) ? ip : (ip ? [ip] : []);
    const keep = st.settling && st.draining_task_id && ids.includes(st.draining_task_id) ? st.draining_task_id : ids[0] || null;
    st.settling = !!keep; st.draining_task_id = keep;
  }
  st.updated_at = new Date(t).toISOString();
  const wasOn = !!opts_wasOn; 
  const out = Object.assign({ ok: true, persisted: persist() }, view(seat, t));
  if (enabled && !wasOn) { const p = fireAlert(seat, { kind: 'armed', now: t }).catch(() => null); out.armed_alert = 'fired'; armedPings.push(p); if (armedPings.length > 20) armedPings.shift(); }
  return out;
}
// A chief clocked in. This NEVER arms the watchdog: only set(board, true) (Tiffany's click / an explicit enabled:true call) can turn a board ON.
// While OFF it changes nothing at all (manual_instruction is accepted for compatibility but ignored).
function clockIn(board, opts, now) {
  const seat = resolve(board);
  if (!seat) return { ok: false, error: 'unknown board' };
  const t = now == null ? Date.now() : now; const st = seats[seat]; guard(st);
  if (!canClaim(seat)) return Object.assign({ ok: true, armed: false, reason: 'switched_off_by_owner' }, view(seat, t));
  st.last_progress_at = t; st.consecutive_restarts = 0; st.alert_active = false;
  return Object.assign({ ok: true, armed: true }, view(seat, t));
}
function noteProgress(seat, now) {
  const st = seats[seat]; if (!st) return;
  st.last_progress_at = now == null ? Date.now() : now; st.consecutive_restarts = 0; st.alert_active = false;
}

function armedText(seat) { return BOARD[seat] + ' Watchdog is now ON and actively working through tasks.'; }
function spoken(seat, test) {
  return (test ? 'This is only a test. ' : '') + BOARD[seat] + ' has stopped making progress. Its watchdog restarted it ' + ESCALATE_AT + ' times in a row and no task has finished. Please take a look.';
}
async function postJson(url, body) {
  const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), 2500);
  try { const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ac.signal }); return { ok: r.ok, status: r.status }; }
  catch (e) { return { ok: false, error: e.message }; } finally { clearTimeout(tm); }
}
function localNotify(title, message) {
  return new Promise((resolve) => {
    try { require('child_process').execFile('notify-send', ['--urgency=critical', title, message], { timeout: 2000 }, (err) => resolve(err ? { ok: false, error: err.code || err.message } : { ok: true })); }
    catch (e) { resolve({ ok: false, error: e.message }); }
  });
}
// Fires the three alert channels and records the event. Never throws.
async function fireAlert(seat, o) {
  const opts = o || {}; const test = opts.test === true; const now = opts.now == null ? Date.now() : opts.now;
  const armed = opts.kind === 'armed'; // Tiffany, 13 Dec 2026 8:28 PM AEDT: ping all three channels the instant a Watchdog is switched ON
  const message = armed ? armedText(seat) : spoken(seat, test);
  const title = armed ? BOARD[seat] + ' Watchdog is now ON' : (test ? 'Test: ' + BOARD[seat] + ' needs attention' : BOARD[seat] + ' needs attention');
  const restarts = opts.restarts == null ? seats[seat].consecutive_restarts : opts.restarts;
  const channels = [
    { channel: 'ubuntu_desktop', urgency: 'critical', title, message },
    { channel: 'chat', message },
    { channel: 'voice', speak_if_call_active: true, spoken_text: message, message },
  ];
  // (a) Ubuntu desktop: configured hook URL, else the local notify command; if the Ubuntu host cannot be reached the alert stays queued in the push payload for Grok Bot to relay.
  let ub;
  if (deps.notify) ub = await deps.notify({ title, message, urgency: 'critical' });
  else if (process.env.AUTOPILOT_UBUNTU_NOTIFY_URL) ub = await postJson(process.env.AUTOPILOT_UBUNTU_NOTIFY_URL, { title, message, urgency: 'critical' });
  else ub = await localNotify(title, message);
  channels[0].host_reachable = !!(ub && ub.ok); channels[0].status = ub && ub.ok ? 'delivered' : 'queued'; if (ub && !ub.ok) channels[0].note = 'Ubuntu desktop could not be reached from the server, so the alert was queued in the push message for Grok Bot to show on the desktop.';
  // (b)+(c) via the existing Hub V2 Live Push webhook (one message carrying all three channel entries).
  const evName = armed ? 'watchdog.armed' : 'autopilot.stalled';
  const payload = { headline: title, message, board: seat, board_name: BOARD[seat], consecutive_restarts: restarts, escalate_after_restarts: ESCALATE_AT, window_ms: opts.window_ms || windowMs(), test, channels, speak_if_call_active: true, spoken_text: message, urgency: armed ? 'high' : 'critical', event: evName, at_aedt: clock.aedt(now) };
  // (d) Tiffany, 13 Dec 2026: the chief itself also gets the Watchdog ON ping in its own chat (Hub V2 chief inbox + per-chief chat webhook when configured). Independent of every other channel.
  const chatP = armed ? (deps.chiefChat ? deps.chiefChat(seat, { message, now, at_aedt: clock.aedt(now), event: evName }) : chiefChat.ping(seat, { message, now, at_aedt: clock.aedt(now), event: evName })).catch((e) => ({ chief: seat, status: 'failed', error: e && e.message })) : null;
  let push;
  try { push = deps.emit ? await deps.emit(evName, payload, { force: true, dedupeKey: evName + ':' + seat + ':' + now }) : await require('./hooks').emitHubEvent(evName, payload, { force: true, dedupeKey: evName + ':' + seat + ':' + now }); }
  catch (e) { push = { ok: false, error: e.message }; }
  const chief_chat = chatP ? await chatP : undefined;
  const pushStatus = push && push.ok ? 'delivered' : (push && push.skipped === 'unconfigured' ? 'unconfigured' : 'failed');
  channels[1].status = pushStatus; channels[1].http_status = push && push.http_status || null;
  channels[2].status = pushStatus; channels[2].http_status = push && push.http_status || null;
  const ev = { type: armed ? 'watchdog.armed' : 'watchdog.alert', board: seat, board_name: BOARD[seat], test, at: new Date(now).toISOString(), at_aedt: clock.aedt(now), consecutive_restarts: restarts, channels: channels.map((c) => ({ channel: c.channel, status: c.status, urgency: c.urgency, speak_if_call_active: c.speak_if_call_active, host_reachable: c.host_reachable })), message };
  if (chief_chat) ev.chief_chat = chief_chat;
  alertLog.unshift(ev); if (alertLog.length > 30) alertLog.length = 30;
  if (!test && !armed) seats[seat].last_alert = { at: ev.at, at_aedt: ev.at_aedt };
  return ev;
}

// One watchdog pass. o: {now, window_ms, board}. Real pass restarts stalled armed boards; never touches paused boards.
async function check(o) {
  const opts = o || {}; const now = opts.now == null ? Date.now() : opts.now; const win = opts.window_ms >= 50 ? opts.window_ms : windowMs();
  const only = opts.board ? resolve(opts.board) : null;
  const results = [];
  for (const seat of (only ? [only] : SEATS)) {
    const st = seats[seat]; const r = { board: seat, action: 'none', reason: null };
    reconcile(seat, now);
    if (!canClaim(seat)) r.reason = st.settling ? 'watchdog_off_settling' : 'watchdog_off';
    else if (!(deps.pendingCount(seat) > 0)) { r.reason = 'no_pending_work'; st.last_progress_at = now; st.consecutive_restarts = 0; st.alert_active = false; }
    else if (now - Math.max(st.last_progress_at, st.last_restart_at || 0) < win) r.reason = 'making_progress';
    else {
      if (!canClaim(seat)) { r.reason = 'watchdog_off'; results.push(r); continue; } // re-checked right before any claim
      const taskId = await deps.forceClaim(seat);
      st.consecutive_restarts++; st.restarts_total++; st.last_restart_at = now; st.last_restart_task = taskId || null;
      r.action = 'restart'; r.reason = 'no_task_finished_in_window'; r.claimed_task = taskId || null; r.consecutive_restarts = st.consecutive_restarts;
      if (st.consecutive_restarts >= ESCALATE_AT && !st.alert_active) { st.alert_active = true; r.alert = await fireAlert(seat, { now }); }
    }
    results.push(r);
  }
  return { ok: true, at_aedt: clock.aedt(now), window_ms: win, results };
}
// Safe test: replays three stalled restarts on a copy of the state and fires the real alert path. The live board is not changed.
async function simulate(board, o) {
  const seat = resolve(board) || 'grok'; const opts = o || {}; const now = opts.now == null ? Date.now() : opts.now; const win = opts.window_ms >= 50 ? opts.window_ms : windowMs();
  const sim = Object.assign({}, seats[seat], { enabled: true, last_progress_at: now - win * ESCALATE_AT - 1000, consecutive_restarts: 0, last_restart_at: null });
  const steps = []; let alert = null; let t = now - win * ESCALATE_AT;
  for (let i = 0; i < ESCALATE_AT; i++) {
    t += win; sim.consecutive_restarts++; steps.push({ restart: i + 1, at_aedt: clock.aedt(t), consecutive_restarts: sim.consecutive_restarts });
  }
  if (sim.consecutive_restarts >= ESCALATE_AT) alert = await fireAlert(seat, { test: true, now, restarts: sim.consecutive_restarts, window_ms: win });
  const live = view(seat, now);
  return { ok: true, test: true, board: seat, simulated_restarts: steps, alert, live_board_unchanged: { enabled: live.enabled, consecutive_restarts: live.consecutive_restarts } };
}

let timer = null;
function startWatchdog(ms) {
  if (timer) return timer;
  timer = setInterval(() => { check({}).catch(() => {}); }, Number(ms) >= 50 ? Number(ms) : WATCHDOG_TICK_MS);
  if (timer.unref) timer.unref();
  return timer;
}
function stopWatchdog() { if (timer) { clearInterval(timer); timer = null; } }

function sameOrigin(req) { const o = req.headers.origin; if (!o) return true; try { return new URL(o).host === req.headers.host; } catch (_) { return false; } }
async function route({ req, res, p, send, readJson }) {
  if (p !== '/hub/autopilot' && !p.startsWith('/hub/autopilot/')) return false;
  const headers = { 'Cache-Control': 'no-store, private', 'X-Content-Type-Options': 'nosniff' };
  if (req.method === 'GET' && p === '/hub/autopilot') { send(res, 200, getAll(), headers); return true; }
  if (req.method !== 'POST') { send(res, 405, { ok: false, error: 'method not allowed' }, headers); return true; }
  if (!sameOrigin(req)) { send(res, 403, { ok: false, error: 'cross-origin change refused' }, headers); return true; }
  let b = {}; try { b = (await readJson(req)) || {}; } catch (_) {}
  if (p === '/hub/autopilot') {
    const r = set(b.board, b.enabled);
    if (r.ok && r.armed_alert === 'fired') { // Watchdog just turned ON: wait (max 6s) for the three-channel ping so the reply carries it
      const ev = await Promise.race([armedPings[armedPings.length - 1], new Promise((rs) => setTimeout(() => rs(null), 6000))]);
      r.armed_alert = ev ? { type: ev.type, at_aedt: ev.at_aedt, message: ev.message, channels: ev.channels, chief_chat: ev.chief_chat } : 'sent_in_background';
      if (ev && ev.chief_chat) r.chief_chat = ev.chief_chat;
    }
    send(res, r.ok ? 200 : 400, r, headers); return true;
  }
  if (p === '/hub/autopilot/clock-in') { const r = clockIn(b.board, { manual_instruction: b.manual_instruction === true }); send(res, r.ok ? 200 : 400, r, headers); return true; }
  if (p === '/hub/autopilot/watchdog-check') {
    if (b.test === true) { send(res, 200, await simulate(b.board || 'grok', { window_ms: b.window_ms }), headers); return true; }
    send(res, 200, await check({ board: b.board }), headers); return true;
  }
  send(res, 404, { ok: false, error: 'not found' }, headers); return true;
}
module.exports = { _armedPings: armedPings, loadDb, canClaim, reconcile, SETTLING_TEXT, PARKED_TEXT, SEATS, BOARD, WATCHDOG_MS, ESCALATE_AT, configure, resolve, getAll, view, isEnabled, set, clockIn, noteProgress, check, simulate, fireAlert, startWatchdog, stopWatchdog, route, windowMs, _init: init, _seats: seats, _alerts: alertLog };
