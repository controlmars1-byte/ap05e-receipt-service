'use strict';
// COURT KINGZ team autopilot: one shared local queue (Mars Control, 16 Dec 2026).
// - Stable task ID, workspace, owner, status and an evidence folder on every task.
// - Per agent: at most 1 active and 2 pending tasks. Exactly one claimant per task (file lock + run record).
// - Real heartbeat: the running lane process rewrites run.heartbeat_at every HEARTBEAT_MS while it works.
// - Handoff keeps the same task ID: the result is attached, then the task moves to the next owner in its plan.
// - Master Grok is the only dispatcher (tick). Chief Dot is support; decisions escalate Chief Dot -> Astra.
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
const MAX_ACTIVE = 1, MAX_PENDING = 2;
const HEARTBEAT_MS = 10000, STALE_MS = 60000, MAX_ATTEMPTS = 2;
const BACKOFF_MIN = [15, 30, 60, 120];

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

function empty() { return { version: 1, seq: 0, tasks: {}, lanes: {}, runs: [], ticks: [], escalations: [] }; }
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
function log(t, event, by, note) { t.history.push({ at: now(), event, by, owner: t.owner, note: note || null }); t.updated_at = now(); }

function evidenceDir(ws, id) {
  const w = WORKSPACES[ws];
  return w.local_only ? path.join(w.path, 'autopilot-evidence', id) : path.join(dir(), 'evidence', id);
}

// Add a task. plan = [{owner, action}], the first step's owner gets it. Refused when that owner already has 2 pending.
function addTask(s, { id, title, workspace, plan, inputs, by }) {
  if (!WORKSPACES[workspace]) throw new QueueError('WORKSPACE', 'unknown workspace ' + workspace);
  if (!Array.isArray(plan) || !plan.length) throw new QueueError('PLAN', 'plan needs at least one step');
  for (const st of plan) if (!LANES.includes(st.owner)) throw new QueueError('OWNER', 'not a lane agent: ' + st.owner);
  const tid = id || newId('CK');
  if (s.tasks[tid]) return { duplicate: true, task: s.tasks[tid] };
  if (count(s, plan[0].owner, 'pending') >= MAX_PENDING) throw new QueueError('QUEUE_FULL', plan[0].owner + ' already has ' + MAX_PENDING + ' pending');
  const t = { id: tid, title, workspace, owner: plan[0].owner, status: 'pending', plan, step: 0, inputs: inputs || [],
    evidence_dir: evidenceDir(workspace, tid), results: [], verdict: null, run: null, attempts: 0, created_by: by || 'MASTER_GROK',
    created_at: now(), updated_at: now(), history: [] };
  s.tasks[tid] = t; log(t, 'created', t.created_by);
  return { created: true, task: t };
}

// Exclusive claim for one owner: only when nothing of theirs is active and the task is pending for them.
function claim(s, owner, runId, pid) {
  if (count(s, owner, 'active') >= MAX_ACTIVE) return null;
  const t = Object.values(s.tasks).filter(x => x.owner === owner && x.status === 'pending').sort((a, b) => a.created_at.localeCompare(b.created_at))[0];
  if (!t) return null;
  t.status = 'active'; t.attempts += 1;
  t.run = { run_id: runId, claimed_by: owner, pid: pid || null, claimed_at: now(), heartbeat_at: now(), heartbeats: 0 };
  s.runs.push({ run_id: runId, task_id: t.id, owner, started_at: now(), ended_at: null, outcome: null });
  log(t, 'claimed', owner, 'run ' + runId);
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
function finishStep(s, id, runId, { result_path, summary, verdict }) {
  const t = ownRun(s, id, runId);
  t.results.push({ step: t.step, owner: t.owner, action: t.plan[t.step].action, result_path, summary: summary || null, run_id: runId, at: now() });
  endRun(s, runId, 'done'); t.run = null; t.attempts = 0;
  const next = t.plan[t.step + 1];
  if (next) {
    const from = t.owner; t.step += 1; t.owner = next.owner;
    t.status = count(s, next.owner, 'pending') >= MAX_PENDING ? 'waiting' : 'pending';
    log(t, 'handoff', from, 'result ' + result_path + ' -> ' + next.owner + ' (' + next.action + ')');
  } else {
    t.verdict = verdict || null; t.status = verdict === 'NO-GO' ? 'no-go' : verdict === 'VERIFIED' ? 'verified' : 'done';
    log(t, 'closed', t.owner, (verdict || 'done') + ': ' + (summary || ''));
  }
  return t;
}

// A failed run goes back to pending; after MAX_ATTEMPTS it is blocked and escalated Chief Dot -> Astra.
function failStep(s, id, runId, reason, { rateLimited } = {}) {
  const t = ownRun(s, id, runId); endRun(s, runId, rateLimited ? 'rate_limited' : 'failed'); t.run = null;
  if (rateLimited) { backoff(s, t.owner, reason); t.attempts = Math.max(0, t.attempts - 1); t.status = 'pending'; log(t, 'rate_limited', t.owner, reason); return t; }
  if (t.attempts >= MAX_ATTEMPTS) { t.status = 'blocked'; log(t, 'blocked', t.owner, reason); escalate(s, t, reason); }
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

// Runs whose process died or stopped heartbeating lose their claim (the task returns to pending, same ID).
function reapStale(s) {
  const out = [];
  for (const t of Object.values(s.tasks)) {
    if (t.status !== 'active' || !t.run) continue;
    const age = Date.now() - Date.parse(t.run.heartbeat_at);
    if (age > STALE_MS || (t.run.pid && !alive(t.run.pid))) { out.push(t.id); failStep(s, t.id, t.run.run_id, 'heartbeat lost (' + Math.round(age / 1000) + 's)'); }
  }
  return out;
}

function promoteWaiting(s) {
  for (const t of Object.values(s.tasks)) if (t.status === 'waiting' && count(s, t.owner, 'pending') < MAX_PENDING) { t.status = 'pending'; log(t, 'unblocked', 'MASTER_GROK', 'pending slot free'); }
}

function localHold() { try { return fs.readFileSync(holdFile(), 'utf8').trim() || 'HOLD file present'; } catch (_) { return null; } }
function setHold(on, why) { fs.mkdirSync(dir(), { recursive: true }); if (on) fs.writeFileSync(holdFile(), (why || 'held') + ' @ ' + now() + '\n'); else fs.rmSync(holdFile(), { force: true }); }

// The dispatcher's plan for one wake-up. deskPaused: Set of Agent Desk identities that are paused.
// Returns { held, empty, start: [{lane, task_id, run_id}], busy, backoff, reaped }. Starting the processes is the caller's job.
function planTick(s, { trigger, deskPaused } = {}) {
  const tick = { at: now(), trigger: trigger || 'manual', start: [], busy: [], backoff: [], held_lanes: [], reaped: [] };
  const hold = localHold();
  if (hold) { tick.held = hold; s.ticks.push(tick); s.ticks = s.ticks.slice(-100); return tick; }
  tick.reaped = reapStale(s); promoteWaiting(s);
  const open = Object.values(s.tasks).filter(t => OPEN.includes(t.status));
  if (!open.length) { tick.empty = true; s.ticks.push(tick); s.ticks = s.ticks.slice(-100); return tick; }
  for (const lane of LANES) {
    const desk = AGENTS[lane].desk;
    if (desk && deskPaused && deskPaused.has(desk)) { tick.held_lanes.push(lane); continue; }
    if (inBackoff(s, lane)) { tick.backoff.push({ lane, until: s.lanes[lane].backoff_until }); continue; }
    const act = Object.values(s.tasks).find(t => t.owner === lane && t.status === 'active');
    if (act) { tick.busy.push({ lane, task_id: act.id, run_id: act.run.run_id, heartbeat_at: act.run.heartbeat_at }); continue; }
    const runId = newId('RUN');
    const t = claim(s, lane, runId, null);
    if (t) tick.start.push({ lane, task_id: t.id, run_id: runId });
  }
  s.ticks.push(tick); s.ticks = s.ticks.slice(-100);
  return tick;
}

function setPid(s, id, runId, pid) { ownRun(s, id, runId).run.pid = pid; }

module.exports = { WORKSPACES, AGENTS, LANES, MAX_ACTIVE, MAX_PENDING, HEARTBEAT_MS, STALE_MS, QueueError, dir, stateFile, holdFile,
  load, withLock, addTask, claim, heartbeat, finishStep, failStep, escalate, backoff, inBackoff, reapStale, planTick, setPid,
  localHold, setHold, evidenceDir };
