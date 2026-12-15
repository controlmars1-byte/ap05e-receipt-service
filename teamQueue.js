'use strict';
// COURT KINGZ team autopilot: one shared local queue (Mars Control, 16 Dec 2026).
// - Stable task ID, workspace, owner, status and an evidence folder on every task.
// - One active worker in total, including review. Per agent: at most 1 active and 2 pending. One claimant per task.
// - The worker on duty keeps the next eligible task of its own while its balance lasts. A missed heartbeat does not release a claim.
// - Another worker takes a task only after the previous writer has stopped or can no longer write. Credit loss writes a checkpoint first.
// - Routine A/B/C decisions try Gemini, then Astra, then Grok. Routes on an exhausted balance are skipped.
// - Specialist research stays sequential: Local Qwen formats, then a separate reviewer checks that result.
// - Real heartbeat: the running lane process rewrites run.heartbeat_at every HEARTBEAT_MS while it works.
// - Handoff keeps the same task ID: the result is attached, then the task moves to the next owner in its plan.
// - Master Grok is the only dispatcher (tick). Chief Dot is support; blocked work escalates Chief Dot -> Astra.
// - Emergency hold: the local HOLD file, or the Agent Desk per-agent Pause of a lane's desk identity.
// State is a JSON file outside every repo, so research never leaves this PC.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const HOME = os.homedir();
const dir = () => process.env.TEAM_QUEUE_DIR || path.join(HOME, '.local', 'state', 'court-kingz-autopilot');
const stateFile = () => path.join(dir(), 'queue.json');
const lockDir = () => path.join(dir(), 'queue.lock');
const holdFile = () => path.join(dir(), 'HOLD');
const MAX_ACTIVE = 1, MAX_ACTIVE_TOTAL = 1, MAX_PENDING = 2;
const HEARTBEAT_MS = 10000, STALE_MS = 60000, MAX_ATTEMPTS = 2;
const BACKOFF_MIN = [15, 30, 60, 120];
// Routine A/B/C. Each name is its own balance so an exhausted route is not assumed to drain the others.
const ABC = Object.freeze([
  { id: 'GEMINI', balance: 'gemini', effort: 'medium' },
  { id: 'ASTRA', balance: 'astra', effort: 'medium' },
  { id: 'GROK', balance: 'grok', effort: 'medium' },
]);
const ABC_IDS = ABC.map(r => r.id);

const WORKSPACES = Object.freeze({
  'Website & Game': { path: path.join(HOME, 'COURT-KINGZ', 'game-bot-race'), branch: 'feat/lolnba-local-bot-race' },
  'Agent Desk Hub v2 Test': { path: path.join(HOME, 'COURT-KINGZ', 'hub-v2-desk-test'), branch: 'test/desk-one-task' },
  'NBA Props Research': { path: path.join(HOME, 'COURT-KINGZ', 'nba-prop-research'), branch: null, local_only: true },
});
// role: dispatcher | lane (runs tasks) | support | decisions. desk = Agent Desk identity whose Pause holds the lane.
const AGENTS = Object.freeze({
  MASTER_GROK: { name: 'Master Grok', role: 'dispatcher', reach: 'Mira scheduled turn, agent grok' },
  LOCAL_QWEN: { name: 'Local Qwen', role: 'lane', desk: 'QUINN', reach: 'quinn-ollama 127.0.0.1:11435, model qwen-props-8k' },
  CLOUD_REVIEW: { name: 'Cloud Review', role: 'lane', reach: 'claude CLI (print mode, Read tool only)' },
  CHIEF_DOT: { name: 'Chief Dot', role: 'support', escalates_to: 'ASTRA', reach: 'queue escalation record (desk identity DOT_CHIEF)' },
  ASTRA: { name: 'Astra', role: 'decisions', reach: 'queue decision record' },
});
const LANES = Object.keys(AGENTS).filter(a => AGENTS[a].role === 'lane');
const OPEN = ['pending', 'active', 'waiting'];

class QueueError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const now = () => new Date().toISOString();
const newId = p => p + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
function alive(pid) { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }

function empty() { return { version: 1, seq: 0, tasks: {}, lanes: {}, runs: [], ticks: [], escalations: [], balances: {}, duty: null }; }
function load() { try { return JSON.parse(fs.readFileSync(stateFile(), 'utf8')); } catch (e) { if (e.code === 'ENOENT') return empty(); throw e; } }
function save(s) { const f = stateFile(), t = f + '.' + process.pid + '.tmp'; fs.writeFileSync(t, JSON.stringify(s, null, 1)); fs.renameSync(t, f); }

// Exclusive lock: mkdir is atomic. A lock left by a dead process is taken over.
function withLock(fn) {
  fs.mkdirSync(dir(), { recursive: true });
  const deadline = Date.now() + 15000;
  for (;;) {
    try { fs.mkdirSync(lockDir()); fs.writeFileSync(path.join(lockDir(), 'pid'), String(process.pid)); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let pid = 0; try { pid = Number(fs.readFileSync(path.join(lockDir(), 'pid'), 'utf8')); } catch (_) {}
      if (pid && !alive(pid)) { fs.rmSync(lockDir(), { recursive: true, force: true }); continue; }
      if (Date.now() > deadline) throw new QueueError('LOCK_TIMEOUT', 'queue lock busy');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try { const s = load(); const out = fn(s); save(s); return out; } finally { fs.rmSync(lockDir(), { recursive: true, force: true }); }
}

const count = (s, owner, status) => Object.values(s.tasks).filter(t => t.owner === owner && t.status === status).length;
const activeTasks = s => Object.values(s.tasks).filter(t => t.status === 'active');
const activeCount = s => activeTasks(s).length;
function ensureState(s) { s.balances = s.balances || {}; s.lanes = s.lanes || {}; if (!Array.isArray(s.escalations)) s.escalations = []; if (!Array.isArray(s.outbox)) s.outbox = []; }
const sydney = iso => iso ? new Date(iso).toLocaleString('en-AU', { timeZone: 'Australia/Sydney', hour12: false }) + ' Sydney' : 'unknown';
const name = a => (AGENTS[a] && AGENTS[a].name) || (a ? a.charAt(0) + a.slice(1).toLowerCase() : '-');
// Shift Desk reports: starts, credit handoffs, completed decisions/tasks, blockers, verified reset times. Never empty-queue wake-ups.
const REPORT_KINDS = Object.freeze(['test', 'start', 'credit-handoff', 'decision', 'completed', 'blocker', 'reset']);
function emit(s, kind, text, data) {
  ensureState(s);
  if (!REPORT_KINDS.includes(kind)) throw new QueueError('REPORT', 'unknown report kind ' + kind);
  const e = Object.assign({ id: newId('EV'), at: now(), kind, text, delivered: null }, data || {});
  s.outbox.push(e);
  const keep = s.outbox.filter(x => !x.delivered); s.outbox = s.outbox.filter(x => x.delivered).slice(-200).concat(keep);
  return e;
}
function log(t, event, by, note) { t.history.push({ at: now(), event, by, owner: t.owner, note: note || null }); t.updated_at = now(); }

function evidenceDir(ws, id) {
  const w = WORKSPACES[ws];
  return w.local_only ? path.join(w.path, 'autopilot-evidence', id) : path.join(dir(), 'evidence', id);
}

// Add a task. plan = [{owner, action}], the first step's owner gets it. Refused when that owner already has 2 pending.
function addTask(s, { id, title, workspace, plan, inputs, by }) {
  if (!WORKSPACES[workspace]) throw new QueueError('WORKSPACE', 'unknown workspace ' + workspace);
  if (!Array.isArray(plan) || !plan.length) throw new QueueError('PLAN', 'plan needs at least one step');
  for (const st of plan) {
    const abc = st.action === 'decide' || st.kind === 'abc';
    if (abc && !ABC_IDS.includes(st.owner)) throw new QueueError('OWNER', 'A/B/C route must be GEMINI, ASTRA or GROK: ' + st.owner);
    if (!abc && !LANES.includes(st.owner)) throw new QueueError('OWNER', 'not a lane agent: ' + st.owner);
  }
  const tid = id || newId('CK');
  if (s.tasks[tid]) return { duplicate: true, task: s.tasks[tid] };
  if (count(s, plan[0].owner, 'pending') >= MAX_PENDING) throw new QueueError('QUEUE_FULL', plan[0].owner + ' already has ' + MAX_PENDING + ' pending');
  const t = { id: tid, title, workspace, owner: plan[0].owner, status: 'pending', plan, step: 0, inputs: inputs || [],
    evidence_dir: evidenceDir(workspace, tid), results: [], verdict: null, run: null, attempts: 0, created_by: by || 'MASTER_GROK',
    created_at: now(), updated_at: now(), history: [] };
  s.tasks[tid] = t; log(t, 'created', t.created_by);
  return { created: true, task: t };
}

function pendingOf(s, owner) {
  return Object.values(s.tasks).filter(x => x.owner === owner && x.status === 'pending').sort((a, b) => a.created_at.localeCompare(b.created_at));
}

// Exclusive claim. One active worker in the whole queue, and one active task per owner.
function claim(s, owner, runId, pid, extra) {
  ensureState(s);
  if (activeCount(s) >= MAX_ACTIVE_TOTAL) return null;
  if (count(s, owner, 'active') >= MAX_ACTIVE) return null;
  const pool = pendingOf(s, owner);
  const t = (extra && extra.task_id && pool.find(x => x.id === extra.task_id)) || pool[0];
  if (!t) return null;
  // Exactly-once resume comes from the exclusive claim itself (needs_resume is cleared here, under the lock).
  // A resumed task that later fails or hands off must stay claimable, so a used checkpoint never blocks a claim.
  t.status = 'active'; t.attempts += 1;
  const resumed = t.needs_resume ? t.checkpoint : null;
  if (t.needs_resume) {
    t.needs_resume = false;
    t.replacements = (t.replacements || 0) + 1;
    if (t.checkpoint) t.checkpoint.resumed_by = runId;
  }
  t.run = { run_id: runId, claimed_by: owner, pid: pid || null, claimed_at: now(), heartbeat_at: now(), heartbeats: 0,
    can_write: true, stopped: false, balance: (extra && extra.balance) || null, effort: (extra && extra.effort) || null,
    simulated_exhaustion: false, heartbeat_miss: false };
  s.runs.push({ run_id: runId, task_id: t.id, owner, started_at: now(), ended_at: null, outcome: null });
  s.duty = { worker: owner, balance: t.run.balance || owner, at: now() };
  log(t, 'claimed', owner, 'run ' + runId + (t.run.effort ? ' effort ' + t.run.effort : ''));
  const route = (t.run.balance ? ' · balance ' + t.run.balance : '') + (t.run.effort ? ' · effort ' + t.run.effort : '');
  if (resumed) emit(s, 'credit-handoff', t.id + ' resumed by ' + name(owner) + ' (run ' + runId + ')' + route + ' from checkpoint of ' + name(resumed.from_owner) +
    ' (' + resumed.balance + (resumed.simulated ? ', SIMULATED exhaustion' : '') + '). Next action: ' + (resumed.next_action || '-') + '.', { task_id: t.id });
  else emit(s, 'start', t.id + ' started: ' + name(owner) + ' · ' + t.plan[t.step].action + ' (step ' + (t.step + 1) + '/' + t.plan.length + ') · ' + t.workspace + route + ' · run ' + runId + '.', { task_id: t.id });
  return t;
}

function ownRun(s, id, runId) {
  const t = s.tasks[id];
  if (!t || t.status !== 'active' || !t.run || t.run.run_id !== runId) throw new QueueError('NOT_CLAIMANT', 'run ' + runId + ' does not hold ' + id);
  return t;
}
function endRun(s, runId, outcome) { const r = s.runs.find(x => x.run_id === runId); if (r) { r.ended_at = now(); r.outcome = outcome; } }

function heartbeat(s, id, runId) { const t = ownRun(s, id, runId); t.run.heartbeat_at = now(); t.run.heartbeats += 1; return t.run; }

// Attach the result, then hand the same task ID to the next owner in the plan, or close it.
// An A/B/C step passes decision: {card_id, card_revision, letter, option_text, reviewer, reason}; all six are required.
function finishStep(s, id, runId, { result_path, summary, verdict, decision }) {
  const t = ownRun(s, id, runId);
  const step = t.plan[t.step];
  if (step.action === 'decide' || step.kind === 'abc') {
    const d = decision || {};
    for (const k of ['card_id', 'card_revision', 'letter', 'option_text', 'reviewer', 'reason'])
      if (d[k] === undefined || d[k] === null || String(d[k]).trim() === '') throw new QueueError('DECISION', 'A/B/C result needs ' + k);
    if (!/^[ABC]$/.test(String(d.letter))) throw new QueueError('DECISION', 'letter must be A, B or C');
  }
  t.results.push({ step: t.step, owner: t.owner, action: step.action, result_path, summary: summary || null, decision: decision || null, run_id: runId, at: now() });
  endRun(s, runId, 'done'); t.run = null; t.attempts = 0;
  if (t.checkpoint) { (t.checkpoints = t.checkpoints || []).push(t.checkpoint); t.checkpoint = null; }
  if (decision) emit(s, 'decision', t.id + ' decided: card ' + decision.card_id + ' rev ' + decision.card_revision + ' · ' + decision.letter + ': ' + decision.option_text +
    ' · reviewer ' + decision.reviewer + ' · reason: ' + decision.reason, { task_id: t.id, decision });
  const next = t.plan[t.step + 1];
  if (next) {
    const from = t.owner; t.step += 1; t.owner = next.owner;
    t.status = count(s, next.owner, 'pending') >= MAX_PENDING ? 'waiting' : 'pending';
    log(t, 'handoff', from, 'result ' + result_path + ' -> ' + next.owner + ' (' + next.action + ')');
  } else {
    t.verdict = verdict || null; t.status = verdict === 'NO-GO' ? 'no-go' : verdict === 'VERIFIED' ? 'verified' : 'done';
    log(t, 'closed', t.owner, (verdict || 'done') + ': ' + (summary || ''));
    emit(s, 'completed', t.id + ' completed: ' + (verdict || 'done') + ' by ' + name(t.owner) + (result_path ? ' · evidence ' + result_path : '') + '.', { task_id: t.id });
  }
  return t;
}

// A failed run goes back to pending; after MAX_ATTEMPTS it is blocked and escalated Chief Dot -> Astra.
function failStep(s, id, runId, reason, { rateLimited } = {}) {
  const t = ownRun(s, id, runId); endRun(s, runId, rateLimited ? 'rate_limited' : 'failed'); t.run = null;
  if (rateLimited) {
    const l = backoff(s, t.owner, reason); t.attempts = Math.max(0, t.attempts - 1); t.status = 'pending'; log(t, 'rate_limited', t.owner, reason);
    emit(s, 'blocker', t.id + ': ' + name(t.owner) + ' hit a rate limit; that lane backs off until ' + sydney(l.backoff_until) + ' (reset time not verified). ' + reason, { task_id: t.id });
    return t;
  }
  if (t.attempts >= MAX_ATTEMPTS) { t.status = 'blocked'; log(t, 'blocked', t.owner, reason); const e = escalate(s, t, reason);
    emit(s, 'blocker', t.id + ' blocked after ' + t.attempts + ' failed runs by ' + name(t.owner) + ': ' + reason + '. Escalated ' + e.id + ' Chief Dot -> Astra.', { task_id: t.id }); }
  else { t.status = 'pending'; log(t, 'retry', t.owner, reason); }
  return t;
}

function escalate(s, t, reason) {
  const e = { id: newId('ESC'), task_id: t.id, at: now(), support: 'CHIEF_DOT', decision_owner: 'ASTRA', reason, status: 'needs-decision' };
  s.escalations.push(e); log(t, 'escalated', 'CHIEF_DOT', 'decision needed from ASTRA: ' + reason); return e;
}

function backoff(s, lane, reason) {
  const l = s.lanes[lane] || (s.lanes[lane] = { level: 0 });
  const mins = BACKOFF_MIN[Math.min(l.level, BACKOFF_MIN.length - 1)];
  l.level += 1; l.backoff_until = new Date(Date.now() + mins * 60000).toISOString(); l.reason = reason; return l;
}
function inBackoff(s, lane) { const l = s.lanes[lane]; return !!(l && l.backoff_until && Date.parse(l.backoff_until) > Date.now()); }

function balanceOf(owner) {
  const abc = ABC.find(r => r.id === owner);
  if (abc) return abc.balance;
  if (owner === 'LOCAL_QWEN') return 'local-qwen';
  if (owner === 'CLOUD_REVIEW') return 'claude-pro';
  return owner;
}
function balanceExhausted(s, balance) {
  const b = s.balances && s.balances[balance];
  if (!b || !b.exhausted) return false;
  if (b.until && Date.parse(b.until) <= Date.now()) return false;
  return true;
}
function writerCanWrite(run) {
  if (!run) return false;
  if (run.can_write === false || run.stopped) return false;
  if (run.pid && !alive(run.pid)) return false;
  return true;
}
function writerStopped(run) {
  if (!run) return false;
  if (run.can_write === false || run.stopped) return true;
  if (run.pid && !alive(run.pid)) return true;
  return false;
}
function noteHeartbeatMiss(s) {
  const missed = [];
  for (const t of activeTasks(s)) {
    if (!t.run) continue;
    const age = Date.now() - Date.parse(t.run.heartbeat_at);
    if (age > STALE_MS) {
      if (!t.run.heartbeat_miss) emit(s, 'blocker', t.id + ': ' + name(t.owner) + ' missed its heartbeat (last ' + sydney(t.run.heartbeat_at) + '). Claim kept until the writer stops; the queue waits.', { task_id: t.id });
      t.run.heartbeat_miss = true; missed.push(t.id);
    }
  }
  return missed;
}
// Release only when the writer has stopped or can no longer write. A missed heartbeat is recorded and is not enough.
function releaseStopped(s) {
  ensureState(s);
  const out = [];
  for (const t of activeTasks(s)) {
    if (!t.run || writerCanWrite(t.run) || !writerStopped(t.run)) continue;
    const balance = t.run.balance || balanceOf(t.owner);
    t.checkpoint = { task_id: t.id, completed: t.results.map(r => ({ step: r.step, path: r.result_path, summary: r.summary })),
      evidence: t.evidence_dir, next_action: (t.plan[t.step] && t.plan[t.step].action) || null, at: now(),
      from_run: t.run.run_id, from_owner: t.owner, balance, simulated: !!t.run.simulated_exhaustion,
      reason: t.run.stop_reason || 'writer stopped' };
    t.skipped_balances = Array.from(new Set([...(t.skipped_balances || []), balance]));
    log(t, 'checkpoint', t.owner, (t.checkpoint.simulated ? 'SIMULATED EXHAUSTION: ' : '') + t.checkpoint.reason);
    emit(s, 'credit-handoff', t.id + ' checkpointed: ' + name(t.owner) + ' stopped (' + (t.checkpoint.simulated ? 'SIMULATED exhaustion, ' : '') + t.checkpoint.reason + ', balance ' + balance +
      '). Completed steps ' + t.checkpoint.completed.length + ', evidence ' + t.checkpoint.evidence + ', next action ' + (t.checkpoint.next_action || '-') + '. Waiting for an eligible worker on another balance.', { task_id: t.id });
    endRun(s, t.run.run_id, t.run.simulated_exhaustion ? 'simulated_exhausted' : 'stopped');
    if (t.run.stopped) t.attempts = Math.max(0, t.attempts - 1); // credit loss is not a failed attempt; a crashed writer is
    t.run = null; t.status = 'pending'; t.needs_resume = true;
    if (s.duty && s.duty.worker === t.owner) s.duty = null;
    out.push(t.id);
  }
  return out;
}
function reapStale(s) { return releaseStopped(s); }

function markExhausted(s, balance, { simulated, until, reason } = {}) {
  ensureState(s);
  s.balances[balance] = { exhausted: true, simulated: !!simulated, until: until || null, reason: reason || null, at: now() };
  emit(s, 'reset', (simulated ? 'SIMULATED: ' : '') + 'balance ' + balance + ' exhausted' + (until ? '; verified reset ' + sydney(until) : '; reset time unknown, routes on it are skipped and the tick backs off') + '.', { balance });
  return s.balances[balance];
}
function stopWriter(s, id, runId, { simulated, reason, balance } = {}) {
  const t = ownRun(s, id, runId);
  t.run.can_write = false; t.run.stopped = true;
  t.run.stop_reason = reason || 'writer can no longer write';
  t.run.simulated_exhaustion = !!simulated;
  if (balance) markExhausted(s, balance, { simulated, reason: t.run.stop_reason });
  return t;
}

function routeBlocked(s, route, catalog) {
  if (!route) return true;
  if (balanceExhausted(s, route.balance)) return true;
  const info = catalog && catalog[route.id];
  if (info && (info.reachable === false || info.authorised === false)) return true;
  return false;
}
function chooseRoute(s, task, catalog) {
  const step = task.plan[task.step] || {};
  if (step.action === 'decide' || step.kind === 'abc') {
    const skipped = new Set(task.skipped_balances || []);
    if (task.checkpoint && task.checkpoint.balance) skipped.add(task.checkpoint.balance);
    for (const r of ABC) { if (skipped.has(r.balance) || routeBlocked(s, r, catalog)) continue; return r; }
    return null;
  }
  const route = { id: task.owner, balance: balanceOf(task.owner), effort: task.owner === 'CLOUD_REVIEW' ? 'medium' : null };
  return routeBlocked(s, route, catalog) ? null : route;
}
function deskHeld(owner, deskPaused) {
  const desk = AGENTS[owner] && AGENTS[owner].desk;
  return !!(desk && deskPaused && deskPaused.has(desk));
}
function pickOne(s, { deskPaused, catalog } = {}) {
  const pending = Object.values(s.tasks).filter(t => t.status === 'pending').sort((a, b) => a.created_at.localeCompare(b.created_at));
  const resume = pending.find(t => t.needs_resume);
  const dutyTask = s.duty && !balanceExhausted(s, s.duty.balance) ? pendingOf(s, s.duty.worker)[0] : null;
  const ordered = resume ? [resume] : dutyTask ? [dutyTask].concat(pending.filter(t => t.id !== dutyTask.id)) : pending;
  let waitUntil = null, unknown = false;
  for (const t of ordered) {
    if (deskHeld(t.owner, deskPaused) || inBackoff(s, t.owner)) continue;
    const route = chooseRoute(s, t, catalog);
    if (!route) {
      const step = t.plan[t.step] || {};
      if (step.action === 'decide' || step.kind === 'abc') {
        const untils = ABC.map(r => s.balances[r.balance]).filter(b => b && b.exhausted && b.until && Date.parse(b.until) > Date.now()).map(b => Date.parse(b.until));
        if (untils.length) waitUntil = new Date(Math.min.apply(null, untils)).toISOString();
        else unknown = true;
      }
      continue;
    }
    return { task: t, route };
  }
  if (waitUntil) return { wait_until: waitUntil };
  if (unknown) return { unknown_reset: true };
  return {};
}

function promoteWaiting(s) {
  for (const t of Object.values(s.tasks)) if (t.status === 'waiting' && count(s, t.owner, 'pending') < MAX_PENDING) { t.status = 'pending'; log(t, 'unblocked', 'MASTER_GROK', 'pending slot free'); }
}

function localHold() { try { return fs.readFileSync(holdFile(), 'utf8').trim() || 'HOLD file present'; } catch (_) { return null; } }
function setHold(on, why) { fs.mkdirSync(dir(), { recursive: true }); if (on) fs.writeFileSync(holdFile(), (why || 'held') + ' @ ' + now() + '\n'); else fs.rmSync(holdFile(), { force: true }); }

// The dispatcher's plan for one wake-up. deskPaused: Set of Agent Desk identities that are paused.
// Returns { held, empty, start: [{lane, task_id, run_id}], busy, backoff, reaped }. Starting the processes is the caller's job.
function planTick(s, { trigger, deskPaused, catalog } = {}) {
  ensureState(s);
  const tick = { at: now(), trigger: trigger || 'manual', start: [], busy: [], backoff: [], held_lanes: [], reaped: [], active_workers: 0, performance: 'medium' };
  const rs = s.report_state = s.report_state || {};
  const hold = localHold();
  if ((hold || null) !== (rs.hold || null)) { // report a hold only when it changes, never on every wake-up
    if (hold) emit(s, 'blocker', 'Emergency hold ON: ' + hold + '. No task starts until it is lifted.');
    else emit(s, 'blocker', 'Emergency hold lifted. Dispatching resumes.');
    rs.hold = hold || null;
  }
  if (hold) { tick.held = hold; s.ticks.push(tick); s.ticks = s.ticks.slice(-100); return tick; }
  tick.heartbeat_miss = noteHeartbeatMiss(s);
  tick.reaped = releaseStopped(s);
  promoteWaiting(s);
  tick.active_workers = activeCount(s);
  if (tick.active_workers > MAX_ACTIVE_TOTAL) { tick.cap_breach = true; emit(s, 'blocker', 'Cap breach: ' + tick.active_workers + ' active workers (max ' + MAX_ACTIVE_TOTAL + '). Nothing new starts.'); }
  const open = Object.values(s.tasks).filter(t => OPEN.includes(t.status));
  if (!open.length) { tick.empty = true; s.ticks.push(tick); s.ticks = s.ticks.slice(-100); return tick; }
  for (const lane of LANES) {
    if (deskHeld(lane, deskPaused)) tick.held_lanes.push(lane);
    if (inBackoff(s, lane)) tick.backoff.push({ lane, until: s.lanes[lane].backoff_until });
  }
  if (tick.active_workers >= MAX_ACTIVE_TOTAL) {
    tick.busy = activeTasks(s).map(t => ({ lane: t.owner, task_id: t.id, run_id: t.run && t.run.run_id, heartbeat_at: t.run && t.run.heartbeat_at }));
    s.ticks.push(tick); s.ticks = s.ticks.slice(-100); return tick;
  }
  const pick = pickOne(s, { deskPaused, catalog });
  if (pick.wait_until) {
    tick.wait_until = pick.wait_until;
    if (rs.wait_until !== pick.wait_until) emit(s, 'reset', 'No eligible A/B/C route. Waiting for the verified reset at ' + sydney(pick.wait_until) + '.');
  }
  rs.wait_until = pick.wait_until || null;
  if (pick.unknown_reset) {
    tick.unknown_reset = true; backoff(s, 'ABC_DECISIONS', 'reset time unknown');
    tick.backoff.push({ lane: 'ABC_DECISIONS', until: s.lanes.ABC_DECISIONS.backoff_until, reason: 'reset time unknown' });
    if (!rs.unknown_reset) emit(s, 'blocker', 'No eligible A/B/C route and no verified reset time. Backing off until ' + sydney(s.lanes.ABC_DECISIONS.backoff_until) + '.');
  }
  rs.unknown_reset = !!pick.unknown_reset;
  if (pick.task && pick.route) {
    const t0 = pick.task;
    if (pick.route.id !== t0.owner && ABC_IDS.includes(pick.route.id)) {
      const from = t0.owner; t0.owner = pick.route.id;
      log(t0, 'route', 'MASTER_GROK', from + ' -> ' + pick.route.id + ' effort ' + (pick.route.effort || 'unset'));
    }
    const runId = newId('RUN');
    const t = claim(s, t0.owner, runId, null, { task_id: t0.id, balance: pick.route.balance, effort: pick.route.effort });
    if (t) tick.start.push({ lane: t.owner, task_id: t.id, run_id: runId, effort: pick.route.effort || null, balance: pick.route.balance });
  }
  tick.active_workers = activeCount(s);
  s.ticks.push(tick); s.ticks = s.ticks.slice(-100);
  return tick;
}

function setPid(s, id, runId, pid) { ownRun(s, id, runId).run.pid = pid; }

module.exports = { WORKSPACES, AGENTS, LANES, ABC, MAX_ACTIVE, MAX_ACTIVE_TOTAL, MAX_PENDING, HEARTBEAT_MS, STALE_MS, QueueError, dir, stateFile, holdFile,
  load, withLock, addTask, claim, heartbeat, finishStep, failStep, escalate, backoff, inBackoff, reapStale, releaseStopped, planTick, setPid,
  localHold, setHold, evidenceDir, markExhausted, stopWriter, activeCount, balanceExhausted, emit, sydney, REPORT_KINDS };
