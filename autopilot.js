'use strict';
// Chief of Staff Autopilot + 2-minute watchdog (Tiffany, 13 Dec 2026).
// One identical mechanism for all three Chief boards (grok / dot / astra). Default ON for every board.
//   GET  /hub/autopilot                      -> state of all three boards (+ the active chief of staff)
//   POST /hub/autopilot {board, enabled}     -> turn one board's watchdog ON (true) or OFF (false, parks the chief idle)
//   POST /hub/autopilot/clock-in {board, manual_instruction?} -> a chief clocked in: arm it (unless Tiffany switched it OFF and gave no new instruction)
//   POST /hub/autopilot/watchdog-check {board?, test?, now_ms?, window_ms?} -> run one watchdog pass (test:true = safe dry run that fires the real alert path without touching the board)
// Watchdog: armed + pending work + no task finished for window_ms (default 120000) -> force-restart the loop and claim the next pending task;
// 3 restarts in a row without progress -> alerts on three channels (ubuntu_desktop critical, chat, voice).
const fs = require('fs');
const path = require('path');
const clock = require('./boardClock');

const SEATS = ['grok', 'dot', 'astra'];
const BOARD = { grok: 'Chief of Grok', dot: 'Chief of Dots', astra: 'Chief of ChatGPT' };
const WATCHDOG_MS = 120000;
const ESCALATE_AT = 3;
const WATCHDOG_TICK_MS = 30000;
const windowMs = () => { const n = Number(process.env.AUTOPILOT_WATCHDOG_MS); return Number.isFinite(n) && n >= 50 ? Math.floor(n) : WATCHDOG_MS; };
const repoFile = () => process.env.AUTOPILOT_REPO_FILE || path.join(__dirname, 'chief-backlog', 'autopilot.json');
const boxFile = () => process.env.AUTOPILOT_PATH || '/workspace/notes/.autopilot.json';

let deps = { pendingCount: () => 0, forceClaim: () => null, notify: null, emit: null };
function configure(d) { deps = Object.assign({}, deps, d || {}); }

const seats = {};
function fresh(now) { return { enabled: true, paused_by_owner: false, last_progress_at: now, consecutive_restarts: 0, restarts_total: 0, last_restart_at: null, last_restart_task: null, alert_active: false, last_alert: null, updated_at: new Date(now).toISOString() }; }
function init(now) {
  const t = now == null ? Date.now() : now;
  for (const s of SEATS) seats[s] = fresh(t);
  try {
    const j = JSON.parse(fs.readFileSync(repoFile(), 'utf8'));
    for (const s of SEATS) { const r = j && j.boards && j.boards[s]; if (r && typeof r.enabled === 'boolean') { seats[s].enabled = r.enabled; seats[s].paused_by_owner = r.enabled === false; if (r.updated_at) seats[s].updated_at = r.updated_at; } }
  } catch (_) { /* default: everything ON */ }
}
init();
const alertLog = [];

function resolve(v) {
  if (v == null) return null;
  const s = String(v).trim().toLowerCase();
  if (SEATS.includes(s)) return s;
  if (s === 'chatgpt' || s === 'chief of chatgpt') return 'astra';
  if (s === 'dots' || s === 'chief of dots' || s === 'chief dot') return 'dot';
  if (s === 'master bot' || s === 'chief of grok') return 'grok';
  return null;
}
function view(seat, now) {
  const st = seats[seat];
  const t = now == null ? Date.now() : now;
  return {
    board: seat, board_name: BOARD[seat], enabled: st.enabled, status: st.enabled ? 'ON' : 'OFF',
    label: st.enabled ? 'Watchdog ON' : 'Watchdog OFF', status_text: st.enabled ? 'The watchdog is on and this chief keeps working through tasks.' : 'The watchdog is off and this chief is waiting for instructions.',
    paused_by_owner: st.paused_by_owner, last_progress_at: new Date(st.last_progress_at).toISOString(),
    seconds_since_progress: Math.max(0, Math.round((t - st.last_progress_at) / 1000)),
    consecutive_restarts: st.consecutive_restarts, restarts_total: st.restarts_total, last_restart_at: st.last_restart_at ? new Date(st.last_restart_at).toISOString() : null,
    last_restart_task: st.last_restart_task, alert_active: st.alert_active, last_alert: st.last_alert, updated_at: st.updated_at,
  };
}
function getAll(now) {
  let active = null; try { active = require('./chiefOfStaff').get().seat; } catch (_) {}
  return { ok: true, default_enabled: true, watchdog_ms: windowMs(), escalate_after_restarts: ESCALATE_AT, active_chief: active, boards: Object.fromEntries(SEATS.map((s) => [s, view(s, now)])), recent_alerts: alertLog.slice(0, 10) };
}
const isEnabled = (seat) => !!(seats[seat] && seats[seat].enabled);

function persist() {
  const doc = { updated_at: new Date().toISOString(), note: 'Chief watchdog on/off per board. Default is ON.', boards: Object.fromEntries(SEATS.map((s) => [s, { enabled: seats[s].enabled, updated_at: seats[s].updated_at }])) };
  const body = JSON.stringify(doc, null, 2) + '\n';
  const out = { box: false, repo: false, github: false };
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
  const t = now == null ? Date.now() : now; const st = seats[seat];
  st.enabled = enabled; st.paused_by_owner = !enabled; st.consecutive_restarts = 0; st.alert_active = false;
  if (enabled) st.last_progress_at = t; // a fresh window starts when it is switched back on
  st.updated_at = new Date(t).toISOString();
  return Object.assign({ ok: true, persisted: persist() }, view(seat, t));
}
// A chief clocked in: the watchdog is armed automatically, unless Tiffany switched it OFF and has not given a new instruction.
function clockIn(board, opts, now) {
  const seat = resolve(board);
  if (!seat) return { ok: false, error: 'unknown board' };
  const t = now == null ? Date.now() : now; const st = seats[seat];
  if (st.paused_by_owner && !(opts && opts.manual_instruction)) return Object.assign({ ok: true, armed: false, reason: 'switched_off_by_owner' }, view(seat, t));
  if (!st.enabled || st.paused_by_owner) { st.enabled = true; st.paused_by_owner = false; st.updated_at = new Date(t).toISOString(); persist(); }
  st.last_progress_at = t; st.consecutive_restarts = 0; st.alert_active = false;
  return Object.assign({ ok: true, armed: true }, view(seat, t));
}
function noteProgress(seat, now) {
  const st = seats[seat]; if (!st) return;
  st.last_progress_at = now == null ? Date.now() : now; st.consecutive_restarts = 0; st.alert_active = false;
}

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
  const message = spoken(seat, test);
  const title = test ? 'Test: ' + BOARD[seat] + ' needs attention' : BOARD[seat] + ' needs attention';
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
  const payload = { headline: title, message, board: seat, board_name: BOARD[seat], consecutive_restarts: restarts, escalate_after_restarts: ESCALATE_AT, window_ms: opts.window_ms || windowMs(), test, channels, speak_if_call_active: true, spoken_text: message, urgency: 'critical' };
  let push;
  try { push = deps.emit ? await deps.emit('autopilot.stalled', payload, { force: true, dedupeKey: 'autopilot.stalled:' + seat + ':' + now }) : await require('./hooks').emitHubEvent('autopilot.stalled', payload, { force: true, dedupeKey: 'autopilot.stalled:' + seat + ':' + now }); }
  catch (e) { push = { ok: false, error: e.message }; }
  const pushStatus = push && push.ok ? 'delivered' : (push && push.skipped === 'unconfigured' ? 'unconfigured' : 'failed');
  channels[1].status = pushStatus; channels[1].http_status = push && push.http_status || null;
  channels[2].status = pushStatus; channels[2].http_status = push && push.http_status || null;
  const ev = { type: 'watchdog.alert', board: seat, board_name: BOARD[seat], test, at: new Date(now).toISOString(), at_aedt: clock.aedt(now), consecutive_restarts: restarts, channels: channels.map((c) => ({ channel: c.channel, status: c.status, urgency: c.urgency, speak_if_call_active: c.speak_if_call_active, host_reachable: c.host_reachable })), message };
  alertLog.unshift(ev); if (alertLog.length > 30) alertLog.length = 30;
  if (!test) seats[seat].last_alert = { at: ev.at, at_aedt: ev.at_aedt };
  return ev;
}

// One watchdog pass. o: {now, window_ms, board}. Real pass restarts stalled armed boards; never touches paused boards.
async function check(o) {
  const opts = o || {}; const now = opts.now == null ? Date.now() : opts.now; const win = opts.window_ms >= 50 ? opts.window_ms : windowMs();
  const only = opts.board ? resolve(opts.board) : null;
  const results = [];
  for (const seat of (only ? [only] : SEATS)) {
    const st = seats[seat]; const r = { board: seat, action: 'none', reason: null };
    if (!st.enabled) r.reason = 'watchdog_off';
    else if (!(deps.pendingCount(seat) > 0)) { r.reason = 'no_pending_work'; st.last_progress_at = now; st.consecutive_restarts = 0; st.alert_active = false; }
    else if (now - Math.max(st.last_progress_at, st.last_restart_at || 0) < win) r.reason = 'making_progress';
    else {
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
  if (p === '/hub/autopilot') { const r = set(b.board, b.enabled); send(res, r.ok ? 200 : 400, r, headers); return true; }
  if (p === '/hub/autopilot/clock-in') { const r = clockIn(b.board, { manual_instruction: b.manual_instruction === true }); send(res, r.ok ? 200 : 400, r, headers); return true; }
  if (p === '/hub/autopilot/watchdog-check') {
    if (b.test === true) { send(res, 200, await simulate(b.board || 'grok', { window_ms: b.window_ms }), headers); return true; }
    send(res, 200, await check({ board: b.board }), headers); return true;
  }
  send(res, 404, { ok: false, error: 'not found' }, headers); return true;
}
module.exports = { SEATS, BOARD, WATCHDOG_MS, ESCALATE_AT, configure, resolve, getAll, view, isEnabled, set, clockIn, noteProgress, check, simulate, fireAlert, startWatchdog, stopWatchdog, route, windowMs, _init: init, _seats: seats, _alerts: alertLog };
