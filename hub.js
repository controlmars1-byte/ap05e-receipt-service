const hooks = require('./hooks');
const { presence: chiefPresence } = require('./chiefPresence');
const chiefTasks = require('./chiefTasks');
const chiefIntake = require('./chiefIntake');
const agentTraces = require('./agentTraces'); // step-level run tracing (detail layer beside heartbeats)
const stateVisibility = require('./stateVisibility');
const {dashboardPolicy} = require('./dashboardSecurity');
const fs = require('fs');
const path = require('path');
const {gzipSync} = require('node:zlib');
function variants(data) {
  const plain = Buffer.from(data);
  return {plain, gzip: gzipSync(plain)};
}
function sendAsset(req, res, asset, headers) {
  const zipped = (req.headers['accept-encoding'] || '').split(',').some(item =>
    /^gzip(?:\s*;\s*q=(?:1(?:\.0*)?|0?\.\d*[1-9]\d*))?$/i.test(item.trim()));
  res.writeHead(200, {...headers, Vary:'Accept-Encoding', ...(zipped ? {'Content-Encoding':'gzip'} : {})});
  res.end(zipped ? asset.gzip : asset.plain);
}
const engine = variants(fs.readFileSync(path.join(__dirname, 'desk-three-r170.min.js')));
const integrity = 'sha256-' + require('node:crypto').createHash('sha256').update(engine.plain).digest('base64');
const template = fs.readFileSync(path.join(__dirname, 'dashboard.html'), 'utf8').replace('DESK_ENGINE_INTEGRITY', integrity);
const pages = new Map();
const hubFont = require('./hubFont');
const { laneTasksFor } = require('./taskParser'); // per-lane task filtering (lane_tasks on each agent card)
const agentQueues = require('./agentQueues'); // per-agent 50-100 task queues (isolated module)
const laneRules = require('./laneRules'); // 13 Dec 2026: chief-only claims, agent-lane 240s lease (was 30s until 14 Dec 2026), same-lane help, lane efficiency dispatch
const leasePark = require('./leasePark'); // NPS-212: calibrated lease, claim generation, crash-park schema
'use strict';
// Black Label AI Hub V2 — Postgres-backed task hub.
// All mutations write hub_events AND materialized state (hub_tasks / hub_leaderboard / hub_cooldowns /
// hub_heartbeats) in ONE transaction. No separate review pass, no cron.

const RULES = Object.freeze({
  LEASE_SECONDS: leasePark.leaseSeconds(),   // rule 1 (NPS-212: env HUB_LEASE_SECONDS, default 240 from observed check-in gaps; was 90)
  SWEEP_SECONDS: leasePark.sweepSeconds(),   // NPS-212: background expiry sweep (env HUB_SWEEP_SECONDS, default 15, 0 = off)
  REQUIRE_CLAIM_GENERATION: leasePark.requireClaimGeneration(), // NPS-212: env HUB_REQUIRE_CLAIM_GENERATION=1 -> unbound beats cannot renew leases
  MAX_CLAIMS_PER_AGENT: 3,    // rule 2
  HEARTBEAT_WINDOW_SECONDS: 15, // rule 4 (aligned to 20s live heartbeat loop)
  DEAD_LETTER_ATTEMPTS: 3,    // rule 5
  COOLDOWN_MINUTES: 10,       // rule 6
  GREEN_WITHIN_SECONDS: 120,  // rule 9: green only on a real authenticated heartbeat this recent
  AMBER_WITHIN_SECONDS: 600,
});
const TRIAGE_OWNER = 'DOT_CHIEF';
const PROBLEM_SOLVER = 'GROK_AGENT_3';   // rule 7
const BUILD_AGENT = 'GROK_BUILD';        // rule 8 (Grok 4.7 Build)
const LOLNBA_FAMILY = 'lolnba-gamelog-build';
const CHIEFS = ['MASTER_GROK', 'DOT_CHIEF'];

// Protected ownership: never reassigned, never claimable by anyone else.
function protectedOwner(taskId, family, title) {
  if (String(taskId).trim().toUpperCase() === 'TQ-002') return 'GEMINI';
  if (/meshy/i.test(family || '') || /meshy/i.test(title || '')) return 'DOT_CHIEF';
  return null;
}

let pool = null;
let dbState = { configured: false, connected: false, migrated: false, error: null };
const hbMemo = new Map();
// Efficiency Upgrade #1: Batch heartbeat DB writes into 1 UNNEST query per tick
const hbBatchQueue = new Map();
let hbBatchFlushCount = 0;
async function flushHeartbeatBatch() {
  if (!hbBatchQueue.size) return 0;
  const items = Array.from(hbBatchQueue.values());
  hbBatchQueue.clear();
  const agents = items.map(x => x.agent);
  const tids = items.map(x => x.task_id || null);
  const pings = items.map(x => x.pings || 1);
  await pool.query(
    'INSERT INTO hub_heartbeats (agent, last_persisted_at, last_task_id, pings_in_window) ' +
    'SELECT u.agent, now(), u.tid, u.pings FROM UNNEST($1::text[], $2::text[], $3::int[]) AS u(agent, tid, pings) ' +
    'ON CONFLICT (agent) DO UPDATE SET last_persisted_at = now(), last_task_id = COALESCE(EXCLUDED.last_task_id, hub_heartbeats.last_task_id), pings_in_window = EXCLUDED.pings_in_window',
    [agents, tids, pings]
  );
  hbBatchFlushCount++;
  return items.length;
}
const hbBatchTimer = setInterval(() => { flushHeartbeatBatch().catch(() => {}); }, 2000);
if (hbBatchTimer.unref) hbBatchTimer.unref(); // agent -> { lastPersistedMs, suppressed, lastSeenMs }

function sslFor(url) {
  if (process.env.PGSSL === 'disable') return false;
  if (process.env.PGSSL === 'require' || /sslmode=require/i.test(url)) return { rejectUnauthorized: false };
  try { const h = new URL(url).hostname; return h.includes('.') && h !== '127.0.0.1' && h !== 'localhost' ? { rejectUnauthorized: false } : false; } catch { return false; }
}

async function init(databaseUrl) {
  if (!databaseUrl) { dbState = { configured: false, connected: false, migrated: false, error: 'DATABASE_URL not set' }; return dbState; }
  dbState.configured = true;
  try {
    const { Pool } = require('pg');
    pool = new Pool({ connectionString: databaseUrl, ssl: sslFor(databaseUrl), max: 5, idleTimeoutMillis: 30000 });
    pool.on('error', e => { dbState.error = 'pool: ' + e.message; });
    await migrate();
    startSweeper();
    dbState = { configured: true, connected: true, migrated: true, error: null };
  } catch (e) {
    dbState = { configured: true, connected: false, migrated: false, error: e.message.replace(/postgres(ql)?:\/\/\S+/gi, '[redacted]') };
  }
  return dbState;
}
async function migrate() {
  const sql = fs.readFileSync(path.join(__dirname, 'sql', 'hub_v2_schema.sql'), 'utf8');
  const c = await pool.connect();
  try { await c.query('SELECT pg_advisory_lock(hashtext($1))', ['hub_v2_migrate']); await c.query(sql); await agentQueues.migrate(c); await chiefTasks.migrate(c); await chiefIntake.migrate(c); await agentTraces.migrate(c); await leasePark.migrate(c); }
  finally { await c.query('SELECT pg_advisory_unlock(hashtext($1))', ['hub_v2_migrate']).catch(() => {}); c.release(); }
}
let sweepTimer = null;
function startSweeper() {
  stopSweeper();
  refreshLease(true).catch(() => {});
  if (!RULES.SWEEP_SECONDS) return;
  sweepTimer = setInterval(() => { if (pool) sweepNow().catch(() => {}); }, RULES.SWEEP_SECONDS * 1000);
  if (sweepTimer.unref) sweepTimer.unref();
}
function stopSweeper() { if (sweepTimer) clearInterval(sweepTimer); sweepTimer = null; }
async function close() { stopSweeper(); if (pool) await pool.end(); pool = null; }

class HubError extends Error { constructor(status, code, msg, extra) { super(msg); this.status = status; this.code = code; this.extra = extra; } }

async function tx(fn) {
  const c = await pool.connect();
  c._reassigned = [];
  c._parked = []; // NPS-212: tasks parked inside this transaction; alerts fire only after COMMIT, exactly once per park
  let r;
  try { await c.query('BEGIN'); r = await fn(c); await c.query('COMMIT'); }
  catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
  finally { c.release(); }
  if (c._parked.length) { emitParked(c._parked); dispatchSoon(); }
  if (c._reassigned && c._reassigned.length) for (const x of c._reassigned) hooks.emitHubEvent('lane.task_reassigned', x, { dedupeKey: 'lane.task_reassigned:' + x.task_id + ':' + x.at }).catch(() => {});
  return r;
}
function emitParked(list) {
  for (const t of list) {
    const alert = leasePark.parkedAlertPayload(t, laneFor(t.parked_worker), laneRules.leaseFor(t.parked_worker, leasePark.effective()));
    const key = 'task.parked:' + t.task_id + ':' + t.parked_claim_generation + ':' + new Date(t.parked_at).toISOString();
    hooks.emitHubEvent('task.parked', alert, { dedupeKey: key })
      .catch(e => ({ ok: false, error: e.message }))
      .then(res => {
        if (res && res.skipped === 'deduped') return;
        const st = res && res.ok ? 'delivered' : res && res.skipped ? 'skipped:' + res.skipped : 'failed:' + ((res && (res.http_status || res.error)) || 'unknown').toString().slice(0, 80);
        return pool && pool.query("UPDATE hub_tasks SET parked_alert_status = $2, parked_alert_at = now() WHERE task_id = $1 AND status = 'parked' AND parked_claim_generation = $3", [t.task_id, st, t.parked_claim_generation]);
      }).catch(() => {});
  }
}
const ev = (c, type, agent, taskId, payload) =>
  c.query('INSERT INTO hub_events (type, agent, task_id, payload) VALUES ($1,$2,$3,$4)', [type, agent, taskId, JSON.stringify(payload || {})]);

// Release a claim (lease expiry / failure / rejected review); dead-letter after 3 attempts. Caller holds row lock.
async function releaseFailed(c, row, reason, eventType, agent) {
  const dead = row.attempt_count >= RULES.DEAD_LETTER_ATTEMPTS;
  await c.query(`UPDATE hub_tasks SET status = $2, claimed_by = NULL, claimed_at = NULL, lease_expires_at = NULL,
      triage_owner = CASE WHEN $3 THEN $4 ELSE triage_owner END, last_error = $5, updated_at = now() WHERE task_id = $1`,
    [row.task_id, dead ? 'dead_letter' : 'open', dead, TRIAGE_OWNER, reason]);
  await ev(c, eventType, agent, row.task_id, { attempt_count: row.attempt_count, reason });
  if (dead) await ev(c, 'TASK_DEAD_LETTERED', agent, row.task_id, { attempt_count: row.attempt_count, triage_owner: TRIAGE_OWNER, reason });
  return dead;
}

// Rule 1: expired leases auto-release on every claim/sweep (row-locked, SKIP LOCKED).
// NPS-212: an expired lease means the worker crashed or went silent. The task is PARKED (never blindly requeued/retried), the
// worker's slot is freed (claimed_by cleared), and Tiffany is alerted once. A chief releases it deliberately via /hub/unpark.
async function parkExpired(c, row) {
  // COB-GROK-313: state the real cause - no renewal from the worker for the whole lease - with the real numbers (lease applied, seconds since the
  // last renewal, and the 15 s heartbeat batching window, which only limits persisted check-ins and never parks a task).
  const leaseApplied = laneRules.leaseFor(row.claimed_by, leasePark.effective());
  const sinceRenew = Math.max(0, Math.round((Date.now() - new Date(row.lease_renewed_at || row.claimed_at).getTime()) / 1000));
  const reason = 'lease expired: no heartbeat or renewal from ' + row.claimed_by + ' for ' + sinceRenew + 's since ' + (row.lease_renewed_at ? 'its last renewal' : 'the claim') +
    ' (lease ' + leaseApplied + 's; heartbeat window ' + RULES.HEARTBEAT_WINDOW_SECONDS + 's) - worker not running or not renewing';
  const { rows: [t] } = await c.query(`UPDATE hub_tasks SET status = 'parked', claimed_by = NULL, claimed_at = NULL, lease_expires_at = NULL, lease_renewed_at = NULL,
      parked_at = now(), parked_reason = $2, parked_worker = $3, parked_claim_generation = $4, parked_claimed_at = $5, parked_last_renewed_at = $6,
      parked_runtime_seconds = GREATEST(0, EXTRACT(EPOCH FROM now() - $5::timestamptz))::int, parked_alert_status = 'pending', parked_alert_at = NULL,
      last_error = $2, updated_at = now()
      WHERE task_id = $1 AND status = 'claimed' AND claim_generation = $4 RETURNING *`,
    [row.task_id, reason, row.claimed_by, row.claim_generation, row.claimed_at, row.lease_renewed_at || row.claimed_at]);
  if (!t) return null;
  await ev(c, 'LEASE_EXPIRED', row.claimed_by, row.task_id, { attempt_count: row.attempt_count, reason, parked: true });
  await ev(c, 'TASK_FAILED', row.claimed_by, row.task_id, { reason, parked: true, retried: false, attempt_count: row.attempt_count });
  await ev(c, 'TASK_PARKED', row.claimed_by, row.task_id, { worker: row.claimed_by, claim_generation: row.claim_generation, reason,
    elapsed_runtime_seconds: t.parked_runtime_seconds, last_renewed_at: t.parked_last_renewed_at, lease_seconds: laneRules.leaseFor(row.claimed_by, leasePark.effective()), attempt_count: row.attempt_count });
  if (c._parked) c._parked.push(t);
  await autoReassign(c, t, row);
  return t;
}

// Rule 1: expired leases auto-park on every claim/sweep (row-locked, SKIP LOCKED) and on the background sweeper.
async function sweep(c) {
  const { rows } = await c.query(`SELECT * FROM hub_tasks WHERE status = 'claimed' AND lease_expires_at <= now() FOR UPDATE SKIP LOCKED`);
  const out = [];
  for (const r of rows) { const t = await parkExpired(c, r); if (t) out.push({ task_id: r.task_id, parked: true, dead_lettered: false, worker: r.claimed_by, claim_generation: r.claim_generation }); }
  return out;
}

const COOLDOWN_SQL = `EXISTS (SELECT 1 FROM hub_cooldowns cd WHERE cd.agent_id = $1
    AND (cd.task_id = t.task_id OR (cd.task_family <> '' AND cd.task_family = t.task_family))
    AND now() - cd.completed_at < interval '${RULES.COOLDOWN_MINUTES} minutes')`;

// Reports a lane-rule rejection (chief-only / cross-lane): alert event for Tiffany + in-memory audit log. Never throws.
const laneRejections = [];
function reportRejection(agent, taskId, action, rej, row) {
  const payload = laneRules.rejectionPayload(rej, agent, taskId, action, row);
  const at = new Date().toISOString();
  laneRejections.unshift(Object.assign({ at }, payload)); if (laneRejections.length > 200) laneRejections.pop();
  hooks.emitHubEvent(rej.event, payload, { dedupeKey: rej.event + ':' + agent + ':' + taskId + ':' + Date.now() }).catch(() => {});
}
function laneError(rej, row) { const e = new HubError(rej.status, rej.code, rej.message, { chief: rej.chief || undefined, lane: rej.lane || undefined }); e.rejection = rej; e.row = row; return e; }
async function guarded(action, agent, taskId, fn) {
  try { return await fn(); }
  catch (e) { if (e && e.rejection) reportRejection(agent, taskId, action, e.rejection, e.row); throw e; }
}
async function claim(agent, taskId) { return guarded('claim', agent, taskId, () => claimInner(agent, taskId)); }
async function claimInner(agent, taskId) {
  await tx(sweep); // NPS-212: park expired leases in their own committed tx first, so a rejected claim cannot roll the park (and its alert) back
  return tx(async c => {
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['hub_claim:' + agent]); // serialize this agent's claims (cap race-free)
    if (CONTROL_AGENTS.includes(agent)) { // Run/Pause control: a paused agent may not take new tasks (heartbeats and finishing own claims stay allowed)
      const { rows: [pr] } = await c.query('SELECT mode FROM hub_role_controls WHERE role_key = $1', [AGENT_KEY_PREFIX + agent]);
      if (pr && (pr.mode === 'paused' || pr.mode === 'sleeping')) throw new HubError(409, pr.mode === 'sleeping' ? 'SLEEPING' : 'PAUSED', 'agent is ' + pr.mode + ': new task claims are disabled', { can_claim_tasks: false, paused: true, sleeping: pr.mode === 'sleeping' });
    }
    const swept = await sweep(c);
    const { rows: [{ n }] } = await c.query(`SELECT COUNT(*)::int AS n FROM hub_tasks WHERE claimed_by = $1 AND status = 'claimed'`, [agent]);
    if (laneRules.enabled() && laneRules.isLaneWorker(agent) && n >= laneRules.MAX_ACTIVE) throw new HubError(409, 'LANE_ACTIVE_CAP', 'agent lane cap: ' + laneRules.MAX_ACTIVE + ' active task at a time (1 active + 1 pending)');
    if (n >= RULES.MAX_CLAIMS_PER_AGENT) throw new HubError(409, 'CLAIM_CAP', `agent already holds ${n} claims (max ${RULES.MAX_CLAIMS_PER_AGENT})`);
    let row;
    if (taskId) {
      { // lane rules are checked on an unlocked read first, so a rejected intruder always gets 403 (never a 409 LOCKED from a concurrent dispatch)
        const pre = (await c.query('SELECT task_id, assigned_to, protected FROM hub_tasks WHERE task_id = $1', [taskId])).rows[0];
        if (pre && !pre.protected) { const rej = laneRules.checkAccess(agent, pre, 'claim'); if (rej) throw laneError(rej, pre); }
      }
      const r = await c.query(`SELECT t.*, ${COOLDOWN_SQL} AS cooling FROM hub_tasks t WHERE t.task_id = $2 FOR UPDATE SKIP LOCKED`, [agent, taskId]);
      row = r.rows[0];
      if (!row) {
        const ex = await c.query('SELECT 1 FROM hub_tasks WHERE task_id = $1', [taskId]);
        throw ex.rowCount ? new HubError(409, 'LOCKED', 'task is being claimed by another agent') : new HubError(404, 'NOT_FOUND', 'unknown task');
      }
      if (!row.protected) { const rej = laneRules.checkAccess(agent, row, 'claim'); if (rej) throw laneError(rej, row); }
      if (row.status !== 'open') throw new HubError(409, 'NOT_OPEN', 'task status is ' + row.status);
      if (agent === 'QUINN' && row.assigned_to === 'QN_LANE' && !row.protected && row.kind === 'task') {
        await c.query("UPDATE hub_tasks SET assigned_to = 'QUINN' WHERE task_id = $1", [taskId]);
        row.assigned_to = agent;
      }
      if (row.assigned_to && row.assigned_to !== agent) throw new HubError(403, row.protected ? 'PROTECTED' : 'ASSIGNED', 'task is assigned to ' + row.assigned_to);
      if (row.cooling) throw new HubError(409, 'COOLDOWN', `same agent cannot reclaim same/similar task within ${RULES.COOLDOWN_MINUTES} minutes of completing it`);
    } else {
      const r = await c.query(`SELECT t.* FROM hub_tasks t WHERE t.status = 'open'
          AND (t.assigned_to IS NULL OR t.assigned_to = $1) AND NOT ${COOLDOWN_SQL}
          ORDER BY (t.assigned_to = $1) DESC NULLS LAST, t.priority DESC, t.created_at, t.task_id
          LIMIT 1 FOR UPDATE SKIP LOCKED`, [agent]);
      row = r.rows[0];
      if (!row) throw new HubError(404, 'NO_ELIGIBLE_TASK', 'no eligible open task for this agent');
    }
    const { rows: [t] } = await c.query(`UPDATE hub_tasks SET status = 'claimed', claimed_by = $2, claimed_at = now(),
        lease_expires_at = now() + interval '${laneRules.leaseFor(agent, leasePark.effective())} seconds', lease_renewed_at = now(), claim_generation = claim_generation + 1,
        attempt_count = attempt_count + 1, parked_at = NULL, parked_reason = NULL, parked_worker = NULL, parked_claim_generation = NULL, parked_claimed_at = NULL,
        parked_last_renewed_at = NULL, parked_runtime_seconds = NULL, parked_alert_status = NULL, parked_alert_at = NULL, updated_at = now()
        WHERE task_id = $1 RETURNING *`, [row.task_id, agent]);
    await ev(c, 'TASK_CLAIMED', agent, t.task_id, { attempt_count: t.attempt_count, lease_expires_at: t.lease_expires_at, claim_generation: t.claim_generation, lease_seconds: laneRules.leaseFor(agent, leasePark.effective()) });
    // Auto Blue -> Green on new task claim: reset progress to 0% and update active heartbeat task
    await upsertProgress(c, agent, 0, 'Working on ' + t.task_id);
    // COB-GROK-313: a claim is not a check-in. Only record the active task id; green comes solely from real heartbeats/renewals.
    await c.query('UPDATE hub_heartbeats SET last_task_id = $2 WHERE agent = $1', [agent, t.task_id]);
    return { task: t, swept };
  });
}

async function lockOwnClaim(c, agent, taskId, gen) {
  const { rows: [row] } = await c.query('SELECT * FROM hub_tasks WHERE task_id = $1 FOR UPDATE', [taskId]);
  if (!row) throw new HubError(404, 'NOT_FOUND', 'unknown task');
  if (!row.protected) { const rej = laneRules.checkAccess(agent, row, 'complete'); if (rej) throw laneError(rej, row); }
  if (row.status === 'parked' && row.parked_worker === agent) throw new HubError(409, 'PARKED', 'task was parked after its lease expired; a chief must release it', { task_status: 'parked', parked_claim_generation: row.parked_claim_generation });
  if (row.status !== 'claimed' || row.claimed_by !== agent) throw new HubError(409, 'NOT_CLAIMANT', 'task is not currently claimed by this agent');
  if (gen !== null && gen !== undefined && row.claim_generation !== gen) throw new HubError(409, 'STALE_CLAIM', 'claim_generation is not the current claim for this task', { current_claim_generation: row.claim_generation });
  const { rows: [{ expired }] } = await c.query('SELECT $1::timestamptz <= now() AS expired', [row.lease_expires_at]);
  return { row, expired };
}

async function complete(agent, taskId, note, gen) { return guarded('complete', agent, taskId, () => completeInner(agent, taskId, note, gen)); }
async function completeInner(agent, taskId, note, gen) {
  let expiredResult = null;
  const res = await tx(async c => {
    const { row, expired } = await lockOwnClaim(c, agent, taskId, gen);
    if (expired) { expiredResult = !!(await parkExpired(c, row)); return null; }
    const { rows: [t] } = await c.query(`UPDATE hub_tasks SET status = 'completed', completed_by = $2, completed_at = now(),
        claimed_by = NULL, lease_expires_at = NULL, updated_at = now() WHERE task_id = $1 RETURNING *`, [taskId, agent]);
    await c.query(`INSERT INTO hub_cooldowns (agent_id, task_id, task_family, completed_at) VALUES ($1,$2,$3,now())
        ON CONFLICT (agent_id, task_id) DO UPDATE SET task_family = EXCLUDED.task_family, completed_at = now()`, [agent, taskId, t.task_family]);
    await ev(c, 'TASK_COMPLETED', agent, taskId, { note: note || '', task_family: t.task_family });
    // Completing a task -> progress 100% so the card auto-flips green -> blue (4-color state machine)
    await upsertProgress(c, agent, 100, 'Completed ' + taskId);
    return t;
  });
  if (!res) throw new HubError(409, 'LEASE_EXPIRED', 'lease expired before completion; task parked (not retried) for a chief to release', { parked: expiredResult, dead_lettered: false });
  return res;
}

async function fail(agent, taskId, reason, gen) { return guarded('fail', agent, taskId, () => failInner(agent, taskId, reason, gen)); }
async function failInner(agent, taskId, reason, gen) {
  return tx(async c => {
    const { row } = await lockOwnClaim(c, agent, taskId, gen);
    const dead = await releaseFailed(c, row, String(reason || 'failed').slice(0, 300), 'TASK_FAILED', agent);
    return { task_id: taskId, attempt_count: row.attempt_count, dead_lettered: dead, triage_owner: dead ? TRIAGE_OWNER : null };
  });
}

// Rule 3: reviewer sign-off + points + podium in ONE transaction.
async function review(reviewer, taskId, verdict, note) {
  return tx(async c => {
    const { rows: [row] } = await c.query('SELECT * FROM hub_tasks WHERE task_id = $1 FOR UPDATE', [taskId]);
    if (!row) throw new HubError(404, 'NOT_FOUND', 'unknown task');
    if (row.status !== 'completed') throw new HubError(409, 'NOT_COMPLETED', 'task status is ' + row.status);
    if (row.completed_by === reviewer) throw new HubError(403, 'NOT_INDEPENDENT', 'reviewer must be different from the worker');
    if (verdict === 'reject') {
      const dead = await releaseFailed(c, row, 'review rejected: ' + String(note || '').slice(0, 250), 'REVIEW_REJECTED', reviewer);
      return { task_id: taskId, verdict, dead_lettered: dead };
    }
    const mode = row.kind === 'blocker' ? 'blockers' : 'tasks';
    const points = mode === 'blockers' ? row.difficulty : (row.priority ? 2 : 1);
    await c.query(`UPDATE hub_tasks SET status = 'reviewed', reviewed_by = $2, reviewed_at = now(), points_awarded = $3, updated_at = now()
        WHERE task_id = $1`, [taskId, reviewer, points]);
    await c.query(`INSERT INTO hub_leaderboard (agent, mode, points, items, last_award_at) VALUES ($1,$2,$3,1,clock_timestamp())
        ON CONFLICT (agent, mode) DO UPDATE SET points = hub_leaderboard.points + EXCLUDED.points, items = hub_leaderboard.items + 1,
        last_award_at = clock_timestamp()`, [row.completed_by, mode, points]);
    await ev(c, 'REVIEW_SIGNED_OFF', reviewer, taskId, { worker: row.completed_by, mode, points, note: note || '' });
    const podium = await podiumQ(c, mode);
    return { task_id: taskId, verdict: 'approve', worker: row.completed_by, reviewer, mode, points, podium };
  });
}

async function podiumQ(q, mode) {
  const { rows } = await q.query(`SELECT agent, points, items FROM hub_leaderboard WHERE mode = $1 AND points > 0
      ORDER BY points DESC, last_award_at ASC, agent LIMIT 3`, [mode]);
  return rows.map((r, i) => ({ place: i + 1, agent: r.agent, points: r.points, items: r.items }));
}
const podium = mode => podiumQ(pool, mode);

// Rule 4: at most one persisted heartbeat per agent per 60s; suppressed pings never touch Postgres.
// NPS-212: a claim-bound beat (task_id + claim_generation) renews ONLY that live claim, and only for the current generation, so a
// stale/old run of the same worker identity cannot keep a replacement's lease alive. An expired-but-unswept claim is parked here.
// Each bound renewal also records the observed gap since the previous renewal (hub_lease_samples) to calibrate the lease over time.
async function renewBound(agent, taskId, gen) {
  let parkedNow = false; let renewedRow = null;
  await tx(async c => {
    const { rows: [row] } = await c.query('SELECT * FROM hub_tasks WHERE task_id = $1 FOR UPDATE', [taskId]);
    if (!row) throw new HubError(404, 'NOT_FOUND', 'unknown task');
    if (row.status === 'parked' && row.parked_worker === agent) throw new HubError(409, 'PARKED', 'task is parked; this claim can no longer renew', { task_status: 'parked', parked_claim_generation: row.parked_claim_generation });
    if (row.status !== 'claimed' || row.claimed_by !== agent) throw new HubError(409, 'NOT_CLAIMANT', 'task is not currently claimed by this agent', { task_status: row.status });
    if (row.claim_generation !== gen) throw new HubError(409, 'STALE_CLAIM', 'claim_generation is not the current claim for this task; lease NOT renewed', { current_claim_generation: row.claim_generation });
    const { rows: [{ expired, gap }] } = await c.query('SELECT $1::timestamptz <= now() AS expired, EXTRACT(EPOCH FROM now() - $2::timestamptz)::int AS gap', [row.lease_expires_at, row.lease_renewed_at || row.claimed_at]);
    if (expired) { parkedNow = !!(await parkExpired(c, row)); return; }
    const { rows: [t] } = await c.query(`UPDATE hub_tasks SET lease_expires_at = now() + interval '${laneRules.leaseFor(agent, leasePark.effective())} seconds', lease_renewed_at = now(), updated_at = now()
        WHERE task_id = $1 AND status = 'claimed' AND claimed_by = $2 AND claim_generation = $3 RETURNING task_id, claim_generation, lease_expires_at`, [taskId, agent, gen]);
    if (gap >= 5) await c.query('INSERT INTO hub_lease_samples (worker, gap_seconds) VALUES ($1, $2)', [agent, gap]);
    renewedRow = t;
  });
  if (parkedNow) throw new HubError(409, 'LEASE_EXPIRED', 'lease expired before this beat; task parked (not retried) for a chief to release', { task_status: 'parked', parked: true });
  return renewedRow;
}

async function heartbeat(agent, taskId, gen) {
  const bound = taskId && gen !== null && gen !== undefined;
  let bnd = null;
  if (bound) bnd = await renewBound(agent, taskId, gen); // always renews (cheap single-row UPDATE), never throttled by the 15s window
  const now = Date.now();
  const m = hbMemo.get(agent) || { lastPersistedMs: 0, suppressed: 0, lastSeenMs: 0 };
  m.lastSeenMs = now; hbMemo.set(agent, m);
  const boundInfo = bnd ? { claim_generation: bnd.claim_generation, lease_expires_at: bnd.lease_expires_at, lease_seconds: laneRules.leaseFor(agent, leasePark.effective()) } : {};
  if (now - m.lastPersistedMs < RULES.HEARTBEAT_WINDOW_SECONDS * 1000) { m.suppressed++; return Object.assign({ persisted: false, batched: true, suppressed_in_window: m.suppressed }, boundInfo); }
  const r = await tx(async c => {
    const up = await c.query(`INSERT INTO hub_heartbeats (agent, last_persisted_at, last_task_id, pings_in_window) VALUES ($1, now(), $2, $3)
        ON CONFLICT (agent) DO UPDATE SET last_persisted_at = now(), last_task_id = EXCLUDED.last_task_id, pings_in_window = EXCLUDED.pings_in_window
        WHERE hub_heartbeats.last_persisted_at <= now() - interval '${RULES.HEARTBEAT_WINDOW_SECONDS} seconds' RETURNING last_persisted_at`,
      [agent, taskId || null, m.suppressed + 1]);
    if (!up.rowCount) return null; // another instance persisted within the window
    // Unbound (legacy) beats renew all of this agent's live claims; with HUB_REQUIRE_CLAIM_GENERATION=1 they renew nothing.
    const renewed = (RULES.REQUIRE_CLAIM_GENERATION && !bound) ? { rows: [] } : await c.query(`UPDATE hub_tasks SET lease_expires_at = now() + interval '${leasePark.effective()} seconds', lease_renewed_at = now(), updated_at = now()
        WHERE claimed_by = $1 AND status = 'claimed' AND lease_expires_at > now() RETURNING task_id`, [agent]);
    await ev(c, 'HEARTBEAT_BATCHED', agent, taskId || null, { pings_batched: m.suppressed + 1, leases_renewed: renewed.rows.map(x => x.task_id) });
    return { renewed: renewed.rows.map(x => x.task_id) };
  });
  if (!r) { m.lastPersistedMs = now; m.suppressed++; return Object.assign({ persisted: false, batched: true, suppressed_in_window: m.suppressed }, boundInfo); }
  const batched = m.suppressed + 1; m.lastPersistedMs = now; m.suppressed = 0;
  return Object.assign({ persisted: true, batched: false, pings_batched: batched, leases_renewed: r.renewed }, boundInfo);
}

async function createTask(creator, b) {
  const taskId = String(b.task_id || '').trim();
  if (!taskId || taskId.length > 120) throw new HubError(400, 'VALIDATION', 'task_id required (<=120)');
  const kind = b.kind === 'blocker' ? 'blocker' : 'task';
  const family = String(b.task_family || '').trim().toLowerCase().slice(0, 80);
  const title = String(b.title || '').slice(0, 300);
  const difficulty = [1, 2, 3].includes(b.difficulty) ? b.difficulty : 1;
  const prot = protectedOwner(taskId, family, title);
  let assigned = b.assigned_to ? String(b.assigned_to).toUpperCase().replace(/[^A-Z0-9]+/g, '_') : null;
  if (prot) assigned = prot;
  else if (!assigned && kind === 'blocker') assigned = PROBLEM_SOLVER;
  else if (!assigned && family === LOLNBA_FAMILY && difficulty >= 2) assigned = BUILD_AGENT;
  return tx(async c => {
    const { rows } = await c.query(`INSERT INTO hub_tasks (task_id, title, task_family, kind, priority, difficulty, assigned_to, protected, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (task_id) DO NOTHING RETURNING *`,
      [taskId, title, family, kind, b.priority === true, difficulty, assigned, !!prot, creator]);
    if (!rows.length) throw new HubError(409, 'EXISTS', 'task already exists');
    await ev(c, 'TASK_CREATED', creator, taskId, { kind, task_family: family, priority: b.priority === true, difficulty, assigned_to: assigned, protected: !!prot });
    return rows[0];
  });
}

// Chief Dot triage: requeue a dead-letter task (rule 7: to Grok Agent 3 unless protected).
async function requeue(agent, taskId) {
  return tx(async c => {
    const { rows: [row] } = await c.query('SELECT * FROM hub_tasks WHERE task_id = $1 FOR UPDATE', [taskId]);
    if (!row) throw new HubError(404, 'NOT_FOUND', 'unknown task');
    if (row.status !== 'dead_letter') throw new HubError(409, 'NOT_DEAD_LETTER', 'task status is ' + row.status);
    const assigned = row.protected ? row.assigned_to : PROBLEM_SOLVER;
    const { rows: [t] } = await c.query(`UPDATE hub_tasks SET status = 'open', attempt_count = 0, assigned_to = $2, triage_owner = NULL, updated_at = now()
        WHERE task_id = $1 RETURNING *`, [taskId, assigned]);
    await ev(c, 'TASK_REQUEUED', agent, taskId, { assigned_to: assigned });
    return t;
  });
}

// NPS-212: deliberate resume of a parked task (chiefs only, enforced by the route). Back to 'open' so it is claimed again by a
// normal claim; keeps assigned_to unless a new assignee is given (never for protected tasks). Parked history stays in hub_events.
async function unpark(agent, taskId, note, assignTo) {
  return tx(async c => {
    const { rows: [row] } = await c.query('SELECT * FROM hub_tasks WHERE task_id = $1 FOR UPDATE', [taskId]);
    if (!row) throw new HubError(404, 'NOT_FOUND', 'unknown task');
    if (row.status !== 'parked') throw new HubError(409, 'NOT_PARKED', 'task status is ' + row.status);
    const target = assignTo && !row.protected ? String(assignTo).toUpperCase().replace(/[^A-Z0-9]+/g, '_') : null;
    const { rows: [t] } = await c.query(`UPDATE hub_tasks SET status = 'open', assigned_to = COALESCE($2, assigned_to), last_error = NULL,
        parked_at = NULL, parked_reason = NULL, parked_worker = NULL, parked_claim_generation = NULL, parked_claimed_at = NULL, parked_last_renewed_at = NULL,
        parked_runtime_seconds = NULL, parked_alert_status = NULL, parked_alert_at = NULL, unparked_by = $3, unparked_at = now(), updated_at = now()
        WHERE task_id = $1 RETURNING *`, [taskId, target, agent]);
    await ev(c, 'TASK_UNPARKED', agent, taskId, { previous_worker: row.parked_worker, parked_reason: row.parked_reason, parked_at: row.parked_at, reassigned_to: target, note: String(note || '').slice(0, 300) });
    return t;
  });
}

// NPS-212: manual release of a held slot. The claimant (optionally generation-bound) or a chief may release; the task goes back to
// 'open' (no failure counted). A claim whose lease already expired is parked instead (crash path), never silently reopened.
async function releaseClaim(agent, taskId, gen, note, isChief) {
  let parkedNow = false; let out = null;
  await tx(async c => {
    const { rows: [row] } = await c.query('SELECT * FROM hub_tasks WHERE task_id = $1 FOR UPDATE', [taskId]);
    if (!row) throw new HubError(404, 'NOT_FOUND', 'unknown task');
    if (row.status === 'parked') throw new HubError(409, 'PARKED', 'task is already parked; use /hub/unpark', { task_status: 'parked' });
    if (row.status !== 'claimed') throw new HubError(409, 'NOT_CLAIMED', 'task status is ' + row.status);
    if (row.claimed_by !== agent && !isChief) throw new HubError(403, 'NOT_CLAIMANT', 'only the claimant or a chief can release this claim');
    if (gen !== null && gen !== undefined && row.claim_generation !== gen) throw new HubError(409, 'STALE_CLAIM', 'claim_generation is not the current claim for this task', { current_claim_generation: row.claim_generation });
    const { rows: [{ expired }] } = await c.query('SELECT $1::timestamptz <= now() AS expired', [row.lease_expires_at]);
    if (expired) { parkedNow = !!(await parkExpired(c, row)); return; }
    const { rows: [t] } = await c.query(`UPDATE hub_tasks SET status = 'open', claimed_by = NULL, claimed_at = NULL, lease_expires_at = NULL, lease_renewed_at = NULL, updated_at = now()
        WHERE task_id = $1 RETURNING *`, [taskId]);
    await ev(c, 'TASK_RELEASED', agent, taskId, { released_worker: row.claimed_by, claim_generation: row.claim_generation, by_chief: row.claimed_by !== agent, note: String(note || '').slice(0, 300) });
    out = t;
  });
  if (parkedNow) throw new HubError(409, 'LEASE_EXPIRED', 'lease had already expired; task parked (not retried)', { task_status: 'parked', parked: true });
  return out;
}
async function parkedList() {
  const { rows } = await pool.query(`SELECT task_id, title, task_family, assigned_to, attempt_count, parked_at, parked_reason, parked_worker, parked_claim_generation,
      parked_claimed_at, parked_last_renewed_at, parked_runtime_seconds, parked_alert_status, parked_alert_at FROM hub_tasks WHERE status = 'parked' ORDER BY parked_at DESC LIMIT 200`);
  return rows;
}
// Re-derive the lease timeout from observed renewal gaps (clamped; see leasePark.computeLease). Cheap; at most every 5 minutes.
let lastLeaseRefresh = 0;
async function refreshLease(force) {
  if (!pool || (!force && Date.now() - lastLeaseRefresh < 300000)) return leasePark.current();
  lastLeaseRefresh = Date.now();
  const { rows } = await pool.query('SELECT gap_seconds FROM hub_lease_samples ORDER BY id DESC LIMIT 5000');
  const cur = leasePark.recompute(rows.map(r => r.gap_seconds));
  await pool.query('DELETE FROM hub_lease_samples WHERE id < (SELECT COALESCE(MIN(id), 0) FROM (SELECT id FROM hub_lease_samples ORDER BY id DESC LIMIT 5000) x)').catch(() => {});
  return cur;
}

async function sweepNow() { await refreshLease(false).catch(() => {}); return tx(sweep); }
async function deadLetter() {
  const { rows } = await pool.query(`SELECT task_id, title, task_family, kind, attempt_count, triage_owner, assigned_to, protected, last_error, updated_at
      FROM hub_tasks WHERE status = 'dead_letter' ORDER BY updated_at DESC`);
  return rows;
}
async function state(workers) {
  const swept = await sweepNow();
  const [tasks, hb, counts, tp, bp, rb, roles, rh, ctl, clk, clkEvents, bq] = await Promise.all([
    pool.query(`SELECT task_id, title, task_family, kind, priority, difficulty, status, assigned_to, protected, triage_owner, claimed_by,
        lease_expires_at, claim_generation, attempt_count, completed_by, reviewed_by, points_awarded, updated_at FROM hub_tasks
        WHERE status IN ('open','claimed','completed','dead_letter') ORDER BY priority DESC, created_at LIMIT 200`),
    pool.query(`SELECT agent, last_persisted_at, last_task_id, EXTRACT(EPOCH FROM now() - last_persisted_at)::int AS age_s FROM hub_heartbeats`),
    pool.query(`SELECT status, COUNT(*)::int AS n FROM hub_tasks GROUP BY status`),
    podium('tasks'), podium('blockers'),
    pool.query('SELECT * FROM hub_run_bots ORDER BY created_at DESC, id DESC LIMIT 1'),
    pool.query("SELECT * FROM hub_role_controls WHERE role_key <> 'overnight_mode' AND role_key NOT LIKE 'agent\\_run:%' ORDER BY role_key"),
    pool.query('SELECT COUNT(*)::int AS n FROM hub_report_history'),
    readControls(pool), latestClockBy(), recentClockEvents(25),
    pool.query("SELECT COUNT(*)::int AS n FROM hub_tasks WHERE status = 'blocked' OR (task_id LIKE 'BLK-%' AND status IN ('open','claimed'))")]);
  const parkedTasks = await parkedList();
  const hbBy = Object.fromEntries(hb.rows.map(r => [r.agent, r])); const prg = await latestProgressBy();
  const stBlocked = await pool.query("SELECT assigned_to, claimed_by FROM hub_tasks WHERE status = 'blocked'");
  const blockedAgents = new Set();
  for (const r of stBlocked.rows) { if (r.assigned_to) blockedAgents.add(r.assigned_to); if (r.claimed_by) blockedAgents.add(r.claimed_by); }
  const agents = workers.map(w => {
    const h = hbBy[w]; const claims = tasks.rows.filter(t => t.status === 'claimed' && t.claimed_by === w).map(t => t.task_id);
    const age = h ? h.age_s : null;
    const cv = controlView(ctl, w, h);
    const light = cv.paused ? 'grey' : age === null ? 'grey' : age <= laneRules.heartbeatThreshold(w, RULES.GREEN_WITHIN_SECONDS) ? 'green' : age <= RULES.AMBER_WITHIN_SECONDS ? 'amber' : 'red'; // COB-GROK-313: >10 min without a real check-in = red (was grey)
    // 4-color state machine on /hub/state too: progress >= 100 (not sleeping/paused/blocked) -> blue / complete
    return applyColorState({ agent: w, heartbeat: light, last_heartbeat_at: h ? h.last_persisted_at : null, active_claims: claims,
      assigned_open: tasks.rows.filter(t => t.status === 'open' && t.assigned_to === w).map(t => t.task_id),
      controllable: cv.controllable, paused: cv.paused, sleeping: cv.sleeping, sleep_snapshot: cv.sleep_snapshot, run_state: cv.run_state, status: cv.status, color: cv.color, clock_state: cv.clock_state, can_claim_tasks: cv.can_claim_tasks, last_heartbeat_age_s: cv.last_heartbeat_age_s, ...clockFields(w, clk), ...progressFields(w, prg), ...taskFields(w, h, cv.paused, tasks.rows.filter(t => t.status === 'open' && t.assigned_to)) }, blockedAgents);
  });
  const blockQueueCount = bq.rows[0].n;
  return { chief_presence: chiefPresence.snapshot(), counts: Object.fromEntries(counts.rows.map(r => [r.status, r.n])), agents, tasks: tasks.rows,
    clock_events: clkEvents, block_queue_count: blockQueueCount, block_queue_max: BLOCK_QUEUE_MAX, block_queue_overflow: blockQueueCount >= BLOCK_QUEUE_MAX,
    podium: { tasks: tp, blockers: bp }, swept, parked: parkedTasks,
    run_bots: rb.rows[0] || null, roles: roles.rows, report_history_count: rh.rows[0].n,
    overnight_mode: ctl.overnight_mode,
    controls: { overnight_mode: ctl.overnight_mode, locked: ctl.overnight_mode, control_agents: CONTROL_AGENTS,
      agents: Object.fromEntries(CONTROL_AGENTS.map(a => [a, agents.find(x => x.agent === a)])) } };
}


// ---- Additive extension: Run Bots, role controls, legacy report history ----
// Best-effort audit event. hub_events has a CHECK on type that is deliberately NOT altered (existing tables are frozen);
// the insert runs in a SAVEPOINT so a rejected type never aborts the surrounding write.
async function evSoft(c, type, agent, payload) {
  await c.query('SAVEPOINT ev_soft');
  try { await ev(c, type, agent, null, payload); await c.query('RELEASE SAVEPOINT ev_soft'); return true; }
  catch (e) { await c.query('ROLLBACK TO SAVEPOINT ev_soft'); await c.query('RELEASE SAVEPOINT ev_soft'); return false; }
}
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const optStr = (v, max) => (v === undefined || v === null || v === '') ? null : String(v).slice(0, max);
function optTs(v, field) {
  if (v === undefined || v === null || v === '') return null;
  const d = new Date(typeof v === 'number' && v < 1e12 ? v * 1000 : v);
  if (isNaN(d.getTime())) throw new HubError(400, 'VALIDATION', field + ' is not a valid timestamp');
  return d.toISOString();
}

async function getRunBots() {
  const [cur, hist] = await Promise.all([
    pool.query('SELECT * FROM hub_run_bots ORDER BY created_at DESC, id DESC LIMIT 1'),
    pool.query('SELECT * FROM hub_run_bots ORDER BY created_at DESC, id DESC LIMIT 25')]);
  return { current: cur.rows[0] || null, history: hist.rows };
}
async function postRunBots(agent, b) {
  const mode = b.mode === undefined || b.mode === null || b.mode === '' ? 'run_bots' : String(b.mode).trim().slice(0, 40);
  if (!mode) throw new HubError(400, 'VALIDATION', 'mode must be a non-empty string');
  if (b.active !== undefined && typeof b.active !== 'boolean') throw new HubError(400, 'VALIDATION', 'active must be boolean');
  const expires = optTs(b.expires_at, 'expires_at');
  const triggeredBy = optStr(b.triggered_by, 120) || agent;
  const payload = isObj(b.payload) ? b.payload : {};
  return tx(async c => {
    const { rows: [row] } = await c.query(`INSERT INTO hub_run_bots (mode, active, triggered_by, expires_at, payload)
        VALUES ($1,$2,$3,$4,$5::jsonb) RETURNING *`, [mode, b.active !== false, triggeredBy, expires, JSON.stringify(payload)]);
    await evSoft(c, 'RUN_BOTS_UPDATED', agent, { run_bots_id: row.id, mode, active: row.active });
    return row;
  });
}

async function getRoles() { return (await pool.query("SELECT * FROM hub_role_controls WHERE role_key <> 'overnight_mode' AND role_key NOT LIKE 'agent\\_run:%' ORDER BY role_key")).rows; }
async function postRole(agent, b) {
  const roleKey = typeof b.role_key === 'string' ? b.role_key.trim() : '';
  if (!roleKey || roleKey.length > 120) throw new HubError(400, 'VALIDATION', 'role_key required (<=120)');
  if (isReservedRoleKey(roleKey)) throw new HubError(400, 'RESERVED', 'role_key is reserved for run/pause controls; use action pause|resume|toggle|overnight|resume_all');
  const holder = typeof b.holder === 'string' ? b.holder.trim().slice(0, 120) : '';
  if (!holder) throw new HubError(400, 'VALIDATION', 'holder required');
  const expires = optTs(b.expires_at, 'expires_at');
  const payload = isObj(b.payload) ? b.payload : {};
  return tx(async c => {
    const { rows: [row] } = await c.query(`INSERT INTO hub_role_controls (role_key, holder, acting_chief, mode, expires_at, updated_by, payload, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb, now())
        ON CONFLICT (role_key) DO UPDATE SET holder = EXCLUDED.holder, acting_chief = EXCLUDED.acting_chief, mode = EXCLUDED.mode,
          expires_at = EXCLUDED.expires_at, updated_by = EXCLUDED.updated_by, payload = EXCLUDED.payload, updated_at = now()
        RETURNING *`, [roleKey, holder, optStr(b.acting_chief, 120), optStr(b.mode, 60), expires, agent, JSON.stringify(payload)]);
    await evSoft(c, 'ROLE_CONTROL_UPDATED', agent, { role_key: roleKey, holder, acting_chief: row.acting_chief, mode: row.mode });
    return row;
  });
}

async function getReports(limit, offset) {
  const [t, r] = await Promise.all([
    pool.query('SELECT COUNT(*)::int AS n FROM hub_report_history'),
    pool.query('SELECT * FROM hub_report_history ORDER BY recorded_at DESC, id DESC LIMIT $1 OFFSET $2', [limit, offset])]);
  return { total: t.rows[0].n, reports: r.rows };
}
const MAX_IMPORT_RECORDS = 5000;
const IMPORT_MAX_BODY = 4 * 1024 * 1024;
async function importReports(agent, body) {
  const records = Array.isArray(body) ? body : Array.isArray(body && body.records) ? body.records : (isObj(body) && Object.keys(body).length ? [body] : []);
  if (!records.length) throw new HubError(400, 'VALIDATION', 'records[] (or a single record object) required');
  if (records.length > MAX_IMPORT_RECORDS) throw new HubError(413, 'TOO_MANY', 'max ' + MAX_IMPORT_RECORDS + ' records per call');
  const prepared = records.map((rec, i) => {
    if (!isObj(rec)) throw new HubError(400, 'VALIDATION', 'record ' + i + ' must be an object');
    const ext = rec.external_id === undefined || rec.external_id === null ? '' : String(rec.external_id).trim();
    return { ext: ext || null, source: optStr(rec.source, 80) || 'legacy_agent_desk', agent: optStr(rec.agent, 120), task_id: optStr(rec.task_id, 120),
      title: optStr(rec.title, 1000), summary: rec.summary === undefined || rec.summary === null ? null : String(rec.summary),
      recorded_at: optTs(rec.recorded_at, 'record ' + i + ' recorded_at'),
      payload: JSON.stringify(isObj(rec.payload) ? rec.payload : rec) }; // keep the full legacy record when no explicit payload
  });
  return tx(async c => {
    for (const p of prepared) {
      const vals = [p.source, p.agent, p.task_id, p.title, p.summary, p.recorded_at, p.payload, agent];
      if (p.ext) {
        await c.query(`INSERT INTO hub_report_history (external_id, source, agent, task_id, title, summary, recorded_at, payload, imported_by)
            VALUES ($9,$1,$2,$3,$4,$5, COALESCE($6::timestamptz, now()), $7::jsonb, $8)
            ON CONFLICT (external_id) DO UPDATE SET source = EXCLUDED.source, agent = EXCLUDED.agent, task_id = EXCLUDED.task_id,
              title = EXCLUDED.title, summary = EXCLUDED.summary, recorded_at = COALESCE($6::timestamptz, hub_report_history.recorded_at),
              payload = EXCLUDED.payload, imported_by = EXCLUDED.imported_by`, [...vals, p.ext]);
      } else {
        await c.query(`INSERT INTO hub_report_history (source, agent, task_id, title, summary, recorded_at, payload, imported_by)
            VALUES ($1,$2,$3,$4,$5, COALESCE($6::timestamptz, now()), $7::jsonb, $8)`, vals);
      }
    }
    const { rows: [{ n }] } = await c.query('SELECT COUNT(*)::int AS n FROM hub_report_history');
    return { processed: prepared.length, total: n };
  });
}

// ---- Per-agent Run/Pause, Overnight Mode lock, Resume All ----
// Persisted in the EXISTING hub_role_controls table (no schema change): one row per controlled agent
// (role_key 'agent_run:<AGENT>', mode 'active'|'paused') and one row 'overnight_mode' (mode 'on'|'off').
// Pausing never touches heartbeats/processes: it only (a) rejects new /hub/claim calls and (b) turns the dashboard status grey.
const CONTROL_AGENTS = Object.freeze(['DOT_CHIEF', 'DOT_TWO', 'DOT_TWO_THREE', 'DOT_THREE', 'GEMINI', 'MASTER_GROK', 'GROK_BUILD', 'GROK_AGENT_3', 'QUINN']); // + Grok 4.7 Build, Grok Agent 3 (12 Dec); + Quinn (QN, COB-GROK-326, 14 Dec)
const AGENT_KEY_PREFIX = 'agent_run:';
const BLOCK_QUEUE_MAX = Math.max(1, parseInt(process.env.HUB_BLOCK_QUEUE_MAX || '10', 10) || 10);
const LANES = Object.freeze({ DOT_CHIEF: 'Lane 1 (Astra 6.3)', DOT_TWO: 'Lane 2 (Dot 2)', DOT_TWO_THREE: 'Lane 2.3 (Dot 2.3)', DOT_THREE: 'Lane 3 (Dot 3)', GEMINI: 'Lane 4 (Gemini)',
  MASTER_GROK: 'Lane 5 (Master Bot)', GROK_BUILD: 'Lane 7 (Grok 4.7 Build)', GROK_AGENT_3: 'Lane 8 (Claude)', QUINN: 'Lane 9 (Quinn)' });
const laneFor = (target, lane) => LANES[target] || (typeof lane === 'string' && lane.trim() ? lane.trim().slice(0, 80) : target);
const usagePct = v => { if (v === undefined || v === null || v === '') return null; const n = parseFloat(v); return Number.isFinite(n) ? n : null; };
const CLOCK_COLS = 'id, agent, lane, action, usage_pct, note, created_at';
async function recentClockEvents(limit) {
  const { rows } = await pool.query('SELECT ' + CLOCK_COLS + ' FROM hub_clock_events ORDER BY created_at DESC, id DESC LIMIT $1', [limit]);
  return rows.map(r => Object.assign(r, { created_at: new Date(r.created_at).toISOString() }));
}
// Latest clock event per agent -> { agent: { last_clock_at, last_clock_action, last_session_usage_pct } }
const clampPct = v => { if (v === undefined || v === null || v === '') return null; const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : null; };
async function latestProgressBy() {
  try {
    const { rows } = await pool.query('SELECT agent, progress_pct, progress_label, updated_at FROM hub_agent_progress');
    return Object.fromEntries(rows.map(r => [r.agent, { progress_pct: Number(r.progress_pct) || 0, progress_label: r.progress_label || null, progress_updated_at: new Date(r.updated_at).toISOString() }]));
  } catch { return {}; }
}
const progressFields = (agent, by) => Object.assign({ progress_pct: 0, progress_label: null, progress_updated_at: null }, by[agent] || {});
async function upsertProgress(q, agent, pct, label) {
  await q.query('INSERT INTO hub_agent_progress (agent, progress_pct, progress_label, updated_at) VALUES ($1,$2,$3,now()) ' +
    'ON CONFLICT (agent) DO UPDATE SET progress_pct = EXCLUDED.progress_pct, progress_label = COALESCE(EXCLUDED.progress_label, hub_agent_progress.progress_label), updated_at = now()',
    [agent, pct, label || null]);
}
async function latestClockBy() {
  const { rows } = await pool.query('SELECT DISTINCT ON (agent) agent, action, usage_pct, created_at FROM hub_clock_events ORDER BY agent, created_at DESC, id DESC');
  return Object.fromEntries(rows.map(r => [r.agent, { last_clock_at: new Date(r.created_at).toISOString(), last_clock_action: r.action, last_session_usage_pct: r.usage_pct }]));
}
const CARD_DISPLAY_MODE = 'custom';
// active_task = task id reported on the agent's last clock-on/heartbeat (only while clocked on); pending_tasks = open tasks assigned to it
const taskFields = (agent, hbRow, paused, openRows) => ({ card_display_mode: CARD_DISPLAY_MODE,
  active_task: !paused && hbRow && hbRow.last_task_id && hbRow.age_s != null && hbRow.age_s <= laneRules.heartbeatThreshold(agent, RULES.GREEN_WITHIN_SECONDS) ? hbRow.last_task_id : null /* COB-GROK-313: no 'Working on' without a fresh real check-in */,
  last_task_id: hbRow && hbRow.last_task_id ? hbRow.last_task_id : null,
  ...(() => { const pending = openRows.filter(t => t.assigned_to === agent).map(t => ({ task_id: t.task_id, title: t.title })); return Object.assign({ pending_tasks: pending }, laneTasksFor(agent, pending)); })() });
const clockFields = (agent, by) => Object.assign({ lane: laneFor(agent), last_clock_at: null, last_clock_action: null, last_session_usage_pct: null }, by[agent] || {});
const OVERNIGHT_KEY = 'overnight_mode';
const isReservedRoleKey = k => k === OVERNIGHT_KEY || k.startsWith(AGENT_KEY_PREFIX);
const normAgent = x => { const s = String(x === undefined || x === null ? '' : x).trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, ''); return (s === 'CLAUDE' || s === 'DOT_1' || s === 'DOT1') ? 'GROK_AGENT_3' : (s === 'QN' ? 'QUINN' : s); };

async function ensureOvernightRow(c) {
  await c.query(`INSERT INTO hub_role_controls (role_key, holder, mode, updated_by, payload) VALUES ($1,'system','off','system','{}'::jsonb)
      ON CONFLICT (role_key) DO NOTHING`, [OVERNIGHT_KEY]);
}
async function readControls(q) {
  const { rows } = await q.query(`SELECT role_key, mode, updated_by, updated_at, payload FROM hub_role_controls
      WHERE role_key = $1 OR role_key LIKE 'agent\\_run:%'`, [OVERNIGHT_KEY]);
  const by = Object.fromEntries(rows.map(r => [r.role_key, r]));
  const on = by[OVERNIGHT_KEY];
  const agents = {};
  for (const a of CONTROL_AGENTS) {
    const r = by[AGENT_KEY_PREFIX + a];
    const sleeping = !!r && r.mode === 'sleeping';
    const paused = !!r && (r.mode === 'paused' || sleeping);
    const snap = (r && r.payload && r.payload.snapshot) ? r.payload.snapshot : null;
    agents[a] = { agent: a, paused, sleeping, sleep_snapshot: snap, run_state: sleeping ? 'sleeping' : (paused ? 'paused' : 'active'), updated_by: r ? r.updated_by : null, updated_at: r ? r.updated_at : null };
  }
  return { overnight_mode: !!on && on.mode === 'on', overnight_updated_by: on ? on.updated_by : null, overnight_updated_at: on ? on.updated_at : null, agents };
}
// Effective dashboard status per the 3-part rule: paused -> grey; running + verified fresh heartbeat -> green;
// running + overdue heartbeat -> red; running but never checked in -> grey (offline, never faked green).
function effectiveStatus(paused, ageS, agent) {
  const greenWithin = laneRules.heartbeatThreshold(agent, RULES.GREEN_WITHIN_SECONDS); // COB-GROK-313: same cutoff as heartbeat.overdue (60 s lane agents, 120 s others)
  if (paused) return { status: 'paused', color: 'grey' };
  if (ageS === null || ageS === undefined) return { status: 'no_heartbeat', color: 'red' }; // COB-GROK-313: never checked in = no heartbeat (was offline/grey)
  if (ageS <= greenWithin) return { status: 'active', color: 'green' };
  if (ageS <= RULES.AMBER_WITHIN_SECONDS) return { status: 'stalled', color: 'amber' }; // COB-GROK-313: 2-10 min since a real check-in
  return { status: 'no_heartbeat', color: 'red' }; // was 'overdue'
}
function controlView(ctl, agent, hbRow) {
  const rec = ctl.agents[agent] || {};
  const sleeping = !!rec.sleeping;
  const paused = !!rec.paused;
  const age = hbRow ? hbRow.age_s : null;
  const eff = sleeping ? { status: 'sleeping', color: 'grey' } : effectiveStatus(paused, age, agent);
  return Object.assign({ agent, controllable: CONTROL_AGENTS.includes(agent), paused, sleeping, sleep_snapshot: rec.sleep_snapshot || null, run_state: sleeping ? 'sleeping' : (paused ? 'paused' : 'active') },
    eff, { clock_state: sleeping ? 'SLEEPING' : (paused ? 'CLOCKED OFF' : (eff.color === 'green' ? 'CLOCKED ON' : eff.status === 'stalled' ? 'STALLED' : eff.status === 'no_heartbeat' ? 'NO HEARTBEAT' : 'OFFLINE')), can_claim_tasks: !paused && !sleeping, last_heartbeat_age_s: age,
      updated_by: rec.updated_by || null, updated_at: rec.updated_at || null });
}
function applyColorState(view, blockedAgents) {
  if (view.sleeping || view.paused) {
    view.color = 'grey'; view.status = view.sleeping ? 'sleeping' : 'paused'; return view;
  }
  if (blockedAgents && blockedAgents.has(view.agent)) {
    view.color = 'red'; view.status = 'blocked'; return view;
  }
  if (Number(view.progress_pct || 0) >= 100) {
    view.color = 'blue'; view.status = 'complete'; return view;
  }
  return view;
}
async function getControls() {
  const [ctl, hb, clk, open, blkRows] = await Promise.all([readControls(pool),
    pool.query('SELECT agent, last_task_id, EXTRACT(EPOCH FROM now() - last_persisted_at)::int AS age_s FROM hub_heartbeats'), latestClockBy(),
    pool.query("SELECT task_id, title, assigned_to FROM hub_tasks WHERE status = 'open' AND assigned_to IS NOT NULL ORDER BY priority DESC, created_at LIMIT 200"),
    pool.query("SELECT assigned_to, claimed_by FROM hub_tasks WHERE status = 'blocked'")]);
  const hbBy = Object.fromEntries(hb.rows.map(r => [r.agent, r])); const prg = await latestProgressBy();
  const blockedAgents = new Set();
  for (const r of blkRows.rows) { if (r.assigned_to) blockedAgents.add(r.assigned_to); if (r.claimed_by) blockedAgents.add(r.claimed_by); }
  const views = CONTROL_AGENTS.map(a => applyColorState(Object.assign(controlView(ctl, a, hbBy[a]), clockFields(a, clk), progressFields(a, prg), taskFields(a, hbBy[a], controlView(ctl, a, hbBy[a]).paused, open.rows)), blockedAgents));
  return { display_language: 'en',
    efficiency: { batched_heartbeat_writes: true, batch_flush_count: hbBatchFlushCount, sharded_card_refresh: true },
    standing_guards: { manual_clock_on_always_wins: true, two_agent_approval_for_hard_locks: true, applies_to: ['GROK_BUILD','GROK_AGENT_3','DOT_CHIEF','GEMINI','CLAUDE','MASTER_GROK','ALL_FUTURE_AGENTS'] },
    overnight_mode: ctl.overnight_mode, overnight_updated_by: ctl.overnight_updated_by, overnight_updated_at: ctl.overnight_updated_at,
    locked: ctl.overnight_mode, control_agents: CONTROL_AGENTS, agents: Object.fromEntries(views.map(v => [v.agent, v])), list: views };
}
const upsertAgentRun = (c, agent, paused, by) => c.query(`INSERT INTO hub_role_controls (role_key, holder, mode, updated_by, payload, updated_at)
    VALUES ($1,$2,$3,$4,$5::jsonb, now())
    ON CONFLICT (role_key) DO UPDATE SET holder = EXCLUDED.holder, mode = EXCLUDED.mode, updated_by = EXCLUDED.updated_by,
      payload = EXCLUDED.payload, updated_at = now()`,
  [AGENT_KEY_PREFIX + agent, agent, paused ? 'paused' : 'active', by, JSON.stringify({ paused: !!paused })]);

// Per-agent pause/resume. paused: true|false|undefined (undefined = flip). Rejected with 409 LOCKED while overnight_mode is on.
async function setAgentPaused(by, agentRaw, paused, opts = {}) {
  const agent = normAgent(agentRaw);
  if (!CONTROL_AGENTS.includes(agent)) throw new HubError(400, 'VALIDATION', 'agent must be one of ' + CONTROL_AGENTS.join(', '));
  if (paused !== undefined && typeof paused !== 'boolean') throw new HubError(400, 'VALIDATION', 'paused must be boolean');
  await tx(async c => {
    await ensureOvernightRow(c);
    const { rows: [o] } = await c.query('SELECT mode FROM hub_role_controls WHERE role_key = $1 FOR UPDATE', [OVERNIGHT_KEY]);
    if (o.mode === 'on' && !opts.forceOverride) throw new HubError(409, 'LOCKED', 'overnight mode is ON: per-agent run/pause is locked (turn overnight mode off or resume all)', { overnight_mode: true });
    let target = paused;
    if (target === undefined) { const { rows: [r] } = await c.query('SELECT mode FROM hub_role_controls WHERE role_key = $1', [AGENT_KEY_PREFIX + agent]); target = !(r && r.mode === 'paused'); }
    await upsertAgentRun(c, agent, target, by);
    if (target) {
      await c.query('DELETE FROM hub_heartbeats WHERE agent = $1', [agent]);
      hbMemo.delete(agent);
    }
    await evSoft(c, 'ROLE_CONTROL_UPDATED', by, { role_key: AGENT_KEY_PREFIX + agent, agent, paused: target, hard_clock_out: !!target });
  });
  return getControls();
}
async function setOvernight(by, on) {
  if (typeof on !== 'boolean') throw new HubError(400, 'VALIDATION', 'overnight_mode must be boolean');
  await tx(async c => {
    await ensureOvernightRow(c);
    await c.query('SELECT 1 FROM hub_role_controls WHERE role_key = $1 FOR UPDATE', [OVERNIGHT_KEY]);
    const snap = await readControls(c);
    await c.query(`UPDATE hub_role_controls SET holder = $2, mode = $3, updated_by = $2, payload = $4::jsonb, updated_at = now() WHERE role_key = $1`,
      [OVERNIGHT_KEY, by, on ? 'on' : 'off', JSON.stringify(on ? { locked_state: Object.fromEntries(CONTROL_AGENTS.map(a => [a, snap.agents[a].run_state])) } : {})]);
    await evSoft(c, 'ROLE_CONTROL_UPDATED', by, { role_key: OVERNIGHT_KEY, overnight_mode: on });
  });
  return getControls();
}
async function resumeAll(by) {
  await tx(async c => {
    await ensureOvernightRow(c);
    await c.query('SELECT 1 FROM hub_role_controls WHERE role_key = $1 FOR UPDATE', [OVERNIGHT_KEY]);
    await c.query(`UPDATE hub_role_controls SET holder = $2, mode = 'off', updated_by = $2, payload = '{}'::jsonb, updated_at = now() WHERE role_key = $1`, [OVERNIGHT_KEY, by]);
    for (const a of CONTROL_AGENTS) await upsertAgentRun(c, a, false, by);
    await evSoft(c, 'ROLE_CONTROL_UPDATED', by, { action: 'resume_all', overnight_mode: false, agents: CONTROL_AGENTS });
  });
  return getControls();
}
// POST /hub/roles {action:...} dispatcher shared with the dedicated /hub/roles/* endpoints.
async function controlAction(by, action, b) {
  switch (action) {
    case 'pause': return setAgentPaused(by, b.agent, true);
    case 'resume': case 'run': return setAgentPaused(by, b.agent, false);
    case 'toggle': {
      if (b.run_state !== undefined) {
        if (!['active', 'run', 'paused'].includes(b.run_state)) throw new HubError(400, 'VALIDATION', 'run_state must be active|paused');
        if (b.paused !== undefined && b.paused !== (b.run_state === 'paused')) throw new HubError(400, 'VALIDATION', 'paused and run_state disagree');
        return setAgentPaused(by, b.agent, b.run_state === 'paused');
      }
      return setAgentPaused(by, b.agent, b.paused);
    }
    case 'overnight': return setOvernight(by, b.overnight_mode !== undefined ? b.overnight_mode : b.enabled);
    case 'resume_all': case 'resume-all': return resumeAll(by);
    default: throw new HubError(400, 'VALIDATION', 'action must be pause|resume|toggle|overnight|resume_all');
  }
}

// ---- HTTP ----

// Master Chief direct-ask log (Tiffany's direct asks only), slots 1-20.
const COS_SEED = [
  [1, 'Restyle Master Chief panel + add 20 numbered Tiffany direct-ask boxes (10 per side)'],
  [2, 'Add Chief Grok tab between Astra and Master Chief'],
];
async function listCosAsks() {
  for (const [slot, ask] of COS_SEED) await pool.query('INSERT INTO hub_cos_asks (slot, ask) VALUES ($1, $2) ON CONFLICT (slot) DO NOTHING', [slot, ask]);
  const { rows } = await pool.query('SELECT slot, ask, asked_by, created_at FROM hub_cos_asks ORDER BY slot');
  const asks = rows.filter(r => r.slot >= 1 && r.slot <= 20).map(r => ({ slot: r.slot, ask: r.ask, asked_by: r.asked_by, created_at: new Date(r.created_at).toISOString(), melbourne: new Date(r.created_at).toLocaleString('en-AU', { timeZone: 'Australia/Melbourne', hour12: true }) }));
  const used = new Set(asks.map(a => a.slot));
  let next = null; for (let i = 1; i <= 20; i++) if (!used.has(i)) { next = i; break; }
  return { asks, count: asks.length, capacity: 20, next_slot: next };
}
async function addCosAsk(agent, b) {
  const ask = typeof b.ask === 'string' ? b.ask.trim() : '';
  if (!ask) throw new HubError(400, 'VALIDATION', 'ask required');
  if (ask.length > 500) throw new HubError(400, 'VALIDATION', 'ask too long (max 500 chars)');
  return tx(async c => {
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['hub_cos_asks']);
    const { rows } = await c.query('SELECT slot FROM hub_cos_asks');
    const used = new Set(rows.map(r => r.slot));
    let slot = null;
    if (b.slot !== undefined && b.slot !== null) { slot = Number(b.slot); if (!Number.isInteger(slot) || slot < 1 || slot > 20) throw new HubError(400, 'VALIDATION', 'slot must be 1-20'); }
    else { for (let i = 1; i <= 20; i++) if (!used.has(i)) { slot = i; break; } }
    if (slot === null) throw new HubError(409, 'FULL', 'all 20 direct-ask boxes are filled');
    const up = await c.query('INSERT INTO hub_cos_asks (slot, ask, asked_by) VALUES ($1, $2, $3) ON CONFLICT (slot) DO UPDATE SET ask = EXCLUDED.ask, asked_by = EXCLUDED.asked_by, created_at = now() RETURNING slot, ask, created_at', [slot, ask, typeof b.asked_by === 'string' && b.asked_by.trim() ? b.asked_by.trim().slice(0, 60) : 'Tiffany']);
    return { logged_by: agent, entry: up.rows[0] };
  });
}

// Astra / Chief Dot (Lane 1) direct-ask log (Tiffany's direct asks to Astra only), slots 1-20.
// Separate table hub_astra_asks; no seed rows, so unused slots stay blank.
async function ensureAstraAsksTable() {
  await pool.query('CREATE TABLE IF NOT EXISTS hub_astra_asks (slot INTEGER PRIMARY KEY CHECK (slot BETWEEN 1 AND 20), ask TEXT NOT NULL, asked_by TEXT NOT NULL DEFAULT \'Tiffany\', created_at TIMESTAMPTZ NOT NULL DEFAULT now())');
}
async function listAstraAsks() {
  await ensureAstraAsksTable();
  const { rows } = await pool.query('SELECT slot, ask, asked_by, created_at FROM hub_astra_asks ORDER BY slot');
  const asks = rows.filter(r => r.slot >= 1 && r.slot <= 20).map(r => ({ slot: r.slot, ask: r.ask, asked_by: r.asked_by, created_at: new Date(r.created_at).toISOString(), melbourne: new Date(r.created_at).toLocaleString('en-AU', { timeZone: 'Australia/Melbourne', hour12: true }) }));
  const used = new Set(asks.map(a => a.slot));
  let next = null; for (let i = 1; i <= 20; i++) if (!used.has(i)) { next = i; break; }
  return { list: 'astra', asks, count: asks.length, capacity: 20, next_slot: next };
}
async function addAstraAsk(agent, b) {
  const ask = typeof b.ask === 'string' ? b.ask.trim() : '';
  if (!ask) throw new HubError(400, 'VALIDATION', 'ask required');
  if (ask.length > 500) throw new HubError(400, 'VALIDATION', 'ask too long (max 500 chars)');
  await ensureAstraAsksTable();
  return tx(async c => {
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['hub_astra_asks']);
    const { rows } = await c.query('SELECT slot FROM hub_astra_asks');
    const used = new Set(rows.map(r => r.slot));
    let slot = null;
    if (b.slot !== undefined && b.slot !== null) { slot = Number(b.slot); if (!Number.isInteger(slot) || slot < 1 || slot > 20) throw new HubError(400, 'VALIDATION', 'slot must be 1-20'); }
    else { for (let i = 1; i <= 20; i++) if (!used.has(i)) { slot = i; break; } }
    if (slot === null) throw new HubError(409, 'FULL', 'all 20 Astra direct-ask boxes are filled');
    const up = await c.query('INSERT INTO hub_astra_asks (slot, ask, asked_by) VALUES ($1, $2, $3) ON CONFLICT (slot) DO UPDATE SET ask = EXCLUDED.ask, asked_by = EXCLUDED.asked_by, created_at = now() RETURNING slot, ask, created_at', [slot, ask, typeof b.asked_by === 'string' && b.asked_by.trim() ? b.asked_by.trim().slice(0, 60) : 'Tiffany']);
    return { logged_by: agent, entry: up.rows[0] };
  });
}


// ---- 8-lane heartbeat / clock / drive push hooks (backend only; owner instructions #14 & #15) ----
const HOOK_LANES = Object.freeze([
  { lane: 1, agent: 'DOT_CHIEF', lane_name: 'Astra' },
  { lane: 2, agent: 'DOT_TWO', lane_name: 'Dot 2' },
  { lane: 3, agent: 'DOT_TWO_THREE', lane_name: 'Dot 2.3' },
  { lane: 4, agent: 'DOT_THREE', lane_name: 'Dot 3' },
  { lane: 5, agent: 'GEMINI', lane_name: 'Gemini' },
  { lane: 6, agent: 'MASTER_GROK', lane_name: 'Master Bot' },
  { lane: 7, agent: 'GROK_BUILD', lane_name: 'Grok 4.7 Build' },
  { lane: 8, agent: 'GROK_AGENT_3', lane_name: 'Claude' },
]);
const hookLaneFor = (agent) => HOOK_LANES.find(l => l.agent === agent) || null;
const hookLaneFields = (agent) => { const l = hookLaneFor(agent); return { lane: l ? l.lane : null, lane_name: l ? l.lane_name : laneFor(agent), lane_label: l ? ('Lane ' + l.lane + ' (' + l.lane_name + ')') : laneFor(agent) }; };
async function lastHeartbeatAt(agent) {
  try { const { rows } = await pool.query('SELECT last_persisted_at FROM hub_heartbeats WHERE agent = $1', [agent]); return rows[0] ? new Date(rows[0].last_persisted_at).toISOString() : null; } catch { return null; }
}
const hbLastPush = new Map(); // agent -> ms of last heartbeat.received push (throttle: status change or once per 10 min)
const HB_PUSH_MIN_MS = 10 * 60 * 1000;
const hbOverdueFlag = new Map(); // agent -> true once heartbeat.overdue emitted for the current overdue episode
function noteHeartbeatReceived(agent) {
  const l = hookLaneFor(agent); if (!l || !pool || !dbState.connected) return;
  const wasOverdue = hbOverdueFlag.has(agent);
  hbOverdueFlag.delete(agent); // fresh heartbeat ends any overdue episode
  const nowMs = Date.now(), lastMs = hbLastPush.get(agent) || 0;
  if (!wasOverdue && nowMs - lastMs < HB_PUSH_MIN_MS) return; // throttle routine green heartbeats; overdue/recovery stays instant
  hbLastPush.set(agent, nowMs);
  const nowIso = new Date().toISOString();
  lastHeartbeatAt(agent).then(lb => hooks.fireAsync('heartbeat.received', Object.assign({ agent, status: 'green', last_heartbeat_at: lb || nowIso }, hookLaneFields(agent)), { dedupeKey: 'hbrecv:' + agent + ':' + Math.floor(Date.now() / 15000) }));
}
async function scanHeartbeatOverdue() {
  if (!pool || !dbState.connected) return;
  try {
    const [hb, ctl] = await Promise.all([
      pool.query('SELECT agent, last_persisted_at, EXTRACT(EPOCH FROM now() - last_persisted_at)::int AS age_s FROM hub_heartbeats'),
      readControls(pool)]);
    const hbBy = Object.fromEntries(hb.rows.map(r => [r.agent, r]));
    for (const l of HOOK_LANES) {
      const h = hbBy[l.agent]; const rec = ctl.agents[l.agent] || {};
      if (!h || rec.paused || rec.sleeping) { hbOverdueFlag.delete(l.agent); continue; } // overdue only matters while clocked on / active
      if (h.age_s > laneRules.heartbeatThreshold(l.agent, RULES.GREEN_WITHIN_SECONDS)) {
        if (!hbOverdueFlag.get(l.agent)) {
          hbOverdueFlag.set(l.agent, true); // emit once per overdue transition
          hooks.fireAsync('heartbeat.overdue', Object.assign({ agent: l.agent, status: 'red', overdue_seconds: h.age_s - laneRules.heartbeatThreshold(l.agent, RULES.GREEN_WITHIN_SECONDS), heartbeat_age_s: h.age_s, threshold_s: laneRules.heartbeatThreshold(l.agent, RULES.GREEN_WITHIN_SECONDS), // COB-GROK-313: report the threshold actually applied (60 s for lane agents)
 last_heartbeat_at: new Date(h.last_persisted_at).toISOString() }, hookLaneFields(l.agent)), { dedupeKey: 'hbover:' + l.agent + ':' + new Date(h.last_persisted_at).toISOString() });
        }
      } else hbOverdueFlag.delete(l.agent);
    }
  } catch (e) { /* scanner never throws into the server */ }
}
const hbOverdueTimer = setInterval(() => { scanHeartbeatOverdue(); }, 15000);
if (hbOverdueTimer.unref) hbOverdueTimer.unref();


// ---- owner instruction #18: sign-in, failed deploy, token expiry push hooks (backend only) ----
const crypto18 = require('crypto');
function emitSignin(identity, source, status, extra) {
  const ts = new Date().toISOString();
  return hooks.fire('auth.signin', Object.assign({ timestamp: ts, identity: String(identity || 'unknown').slice(0, 80), source: source === 'chatgpt_site' ? 'chatgpt_site' : 'hub_v2', status: status === 'success' ? 'success' : 'failure' }, extra || {}), { force: true });
}
function emitSigninAsync(identity, source, status, extra) { emitSignin(identity, source, status, extra).catch(() => {}); }
function jwtExp(tok) {
  try { const parts = String(tok || '').split('.'); if (parts.length !== 3) return null; const pl = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')); return Number.isFinite(pl.exp) ? pl.exp * 1000 : null; } catch { return null; }
}
function parseExpiry(v) { if (!v) return null; const t = /^\d+$/.test(String(v).trim()) ? Number(v) * (String(v).trim().length <= 10 ? 1000 : 1) : Date.parse(v); return Number.isFinite(t) ? t : null; }
// Token expiry metadata: env TOKEN_<AGENT>_EXPIRES_AT (or global TOKEN_EXPIRES_AT), or JWT exp claim inside the token. Values are never exposed.
function tokenExpiryReport(workers) {
  const now = Date.now(); const out = [];
  const list = Array.from(new Set([].concat(workers || [], CONTROL_AGENTS)));
  for (const w of list) {
    const tok = process.env['TOKEN_' + w];
    if (!tok) continue;
    let exp = parseExpiry(process.env['TOKEN_' + w + '_EXPIRES_AT']);
    let srcMeta = exp !== null ? 'env:TOKEN_' + w + '_EXPIRES_AT' : null;
    if (exp === null) { exp = jwtExp(tok); if (exp !== null) srcMeta = 'jwt_exp'; }
    if (exp === null && process.env.TOKEN_EXPIRES_AT) { exp = parseExpiry(process.env.TOKEN_EXPIRES_AT); if (exp !== null) srcMeta = 'env:TOKEN_EXPIRES_AT'; }
    if (exp === null) { out.push({ token_name: 'TOKEN_' + w, agent: w, expires_at: null, hours_remaining: null, expired: false, tracked: false }); continue; }
    const hrs = Math.round(((exp - now) / 3600000) * 10) / 10;
    const l = hookLaneFor(w);
    out.push({ token_name: 'TOKEN_' + w, agent: w, expires_at: new Date(exp).toISOString(), hours_remaining: hrs, expired: exp <= now, tracked: true, expiry_source: srcMeta,
      blocked_lanes: exp - now <= 24 * 3600000 ? [l ? ('Lane ' + l.lane + ' (' + l.lane_name + ')') : w] : [] });
  }
  return out;
}
const tokenWarnSent = new Map(); // token_name -> last warn ms (re-warn at most every 6h)
async function checkTokenExpiry(workers, opts = {}) {
  const rep = tokenExpiryReport(workers); const fired = [];
  for (const r of rep) {
    if (!r.tracked) continue;
    if (r.hours_remaining <= 24) {
      const last = tokenWarnSent.get(r.token_name) || 0;
      if (!opts.force && Date.now() - last < 6 * 3600000) continue;
      tokenWarnSent.set(r.token_name, Date.now());
      fired.push(await hooks.fire('token.expiry_warning', { token_name: r.token_name, agent: r.agent, expires_at: r.expires_at, hours_remaining: r.hours_remaining, expired: r.expired, blocked_lanes: r.blocked_lanes }, { force: true }));
    }
  }
  return { report: rep, fired };
}
let tokenCheckWorkers = [];
const tokenCheckTimer = setInterval(() => { checkTokenExpiry(tokenCheckWorkers).catch(() => {}); }, 15 * 60000);
if (tokenCheckTimer.unref) tokenCheckTimer.unref();

function renderDeployAuth(req, identify) {
  if (identify(req)) return true;
  const secret = (process.env.RENDER_WEBHOOK_SECRET || '').trim();
  if (!secret) return false;
  const given = String(req.headers['x-render-webhook-secret'] || req.headers['x-hub-render-secret'] || '').trim();
  if (!given) return false;
  const a = Buffer.from(given), b = Buffer.from(secret);
  return a.length === b.length && crypto18.timingSafeEqual(a, b);
}

// Shared Sleep/Wake core (used by /hub/sleep, /hub/wake and the Agent Swap module). Behaviour unchanged.
async function sleepWakeCore(agent, target, isSleep, b) {
    let snapshotOut = null;
    await tx(async c => {
      const { rows: [curCtl] } = await c.query('SELECT payload FROM hub_role_controls WHERE role_key = $1', [AGENT_KEY_PREFIX + target]);
      const { rows: [curHb] } = await c.query('SELECT last_task_id FROM hub_heartbeats WHERE agent = $1', [target]);
      const { rows: [curPrg] } = await c.query('SELECT progress_pct, progress_label FROM hub_agent_progress WHERE agent = $1', [target]);
      if (isSleep) {
        const snap = {
          agent: target,
          task_id: (typeof b.task_id === 'string' && b.task_id.trim()) ? b.task_id.trim() : (curHb && curHb.last_task_id ? curHb.last_task_id : null),
          progress_pct: clampPct(b.progress_pct) !== null ? clampPct(b.progress_pct) : (curPrg ? Number(curPrg.progress_pct) || 0 : 0),
          progress_label: optStr(b.progress_label, 160) || (curPrg ? curPrg.progress_label : null),
          pr_branch: optStr(b.pr_branch, 160),
          last_commit: optStr(b.last_commit, 64),
          context: optStr(b.context, 500),
          slept_at: new Date().toISOString()
        };
        snapshotOut = snap;
        await c.query(`INSERT INTO hub_role_controls (role_key, holder, mode, updated_by, payload, updated_at)
            VALUES ($1,$2,'sleeping',$3,$4::jsonb,now())
            ON CONFLICT (role_key) DO UPDATE SET holder = EXCLUDED.holder, mode = 'sleeping', updated_by = EXCLUDED.updated_by, payload = EXCLUDED.payload, updated_at = now()`,
          [AGENT_KEY_PREFIX + target, target, agent, JSON.stringify({ paused: true, sleeping: true, snapshot: snap })]);
        await c.query('DELETE FROM hub_heartbeats WHERE agent = $1', [target]);
        hbMemo.delete(target);
        hbBatchQueue.delete(target);
        await c.query('INSERT INTO hub_clock_events (agent, lane, action, usage_pct, note) VALUES ($1,$2,$3,$4,$5)',
          [target, laneFor(target), 'SLEEP', usagePct(b.usage_pct), optStr(b.note, 300) || 'Snapshot saved; full sleep mode']);
        await evSoft(c, 'AGENT_SLEEP', agent, { agent: target, snapshot: snap });
      } else {
        const saved = (curCtl && curCtl.payload && curCtl.payload.snapshot) ? curCtl.payload.snapshot : {};
        const restoredTask = (typeof b.task_id === 'string' && b.task_id.trim()) ? b.task_id.trim() : (saved.task_id || null);
        const restoredPct = clampPct(b.progress_pct) !== null ? clampPct(b.progress_pct) : (saved.progress_pct != null ? Number(saved.progress_pct) : 0);
        const restoredLabel = optStr(b.progress_label, 160) || saved.progress_label || null;
        snapshotOut = Object.assign({}, saved, { task_id: restoredTask, progress_pct: restoredPct, progress_label: restoredLabel, woken_at: new Date().toISOString() });
        await c.query(`INSERT INTO hub_role_controls (role_key, holder, mode, updated_by, payload, updated_at)
            VALUES ($1,$2,'active',$3,$4::jsonb,now())
            ON CONFLICT (role_key) DO UPDATE SET holder = EXCLUDED.holder, mode = 'active', updated_by = EXCLUDED.updated_by, payload = EXCLUDED.payload, updated_at = now()`,
          [AGENT_KEY_PREFIX + target, target, agent, JSON.stringify({ paused: false, sleeping: false, snapshot: snapshotOut })]);
        await c.query('INSERT INTO hub_heartbeats (agent, last_persisted_at, last_task_id, pings_in_window) VALUES ($1, now(), $2, 1) ' +
          'ON CONFLICT (agent) DO UPDATE SET last_persisted_at = now(), last_task_id = $2, pings_in_window = 1',
          [target, restoredTask]);
        hbMemo.set(target, { lastPersistedMs: Date.now(), pings: 1 });
        await upsertProgress(c, target, restoredPct, restoredLabel);
        await c.query('INSERT INTO hub_clock_events (agent, lane, action, usage_pct, note) VALUES ($1,$2,$3,$4,$5)',
          [target, laneFor(target), 'WAKE', null, 'Resumed from sleep snapshot']);
        await evSoft(c, 'AGENT_WAKE', agent, { agent: target, snapshot: snapshotOut });
      }
    });
    hooks.fireAsync('agent.sleep_toggled', { lane: laneFor(target), agent: target, sleeping: isSleep, clock_state: isSleep ? 'SLEEPING' : 'CLOCKED ON', by: agent });
    return snapshotOut;
}
let _agentSwap = null;
const agentSwapRouter = () => _agentSwap || (_agentSwap = require('./agentSwap').create({ CONTROL_AGENTS, normAgent, readControls, sleepWake: sleepWakeCore, CHIEFS }));
function makeRouter({ identify, send, readJson, CORS, WORKERS }) {
  tokenCheckWorkers = WORKERS;
  // Idle-loop lane guard (1 active + 1 pending per agent, 3 agents per lane): a board is "busy" while its chief owns an in-flight (claimed) hub task,
  // or its lane already has the maximum agents active.
  require('./rollingQueue').setLaneProbe(async (seat) => {
    if (!pool || !dbState.connected) return false;
    const lane = laneRules.LANES[seat === 'dot' ? 'dot' : seat === 'grok' ? 'grok' : ''] || null;
    const owners = [laneRules.CHIEF_OWNER_FOR ? laneRules.CHIEF_OWNER_FOR[seat] : ({ dot: 'DOT_CHIEF', grok: 'MASTER_GROK', astra: 'ASTRA', claude: 'CLAUDE_CHIEF' })[seat]];
    const r = await pool.query("SELECT assigned_to, COUNT(*)::int AS n FROM hub_tasks WHERE status = 'claimed' AND assigned_to = ANY($1) GROUP BY assigned_to", [owners.concat(lane ? lane.members : [])]);
    const chiefBusy = r.rows.some((x) => x.assigned_to === owners[0] && x.n > 0);
    const laneActive = lane ? r.rows.filter((x) => lane.members.includes(x.assigned_to)).length : 0;
    return chiefBusy || laneActive >= laneRules.MAX_AGENTS_PER_LANE * laneRules.MAX_ACTIVE;
  });
  const need = (res) => { if (!pool || !dbState.connected) { send(res, 503, { ok: false, error: 'hub postgres not connected', db: publicDb() }, CORS); return false; } return true; };
  return async function route(req, res, p, url) {
    if (!p.startsWith('/hub')) return false;
    try {
      if (await require('./chiefOfStaff').route({req,res,p,send,readJson})) return true;
      if (await agentSwapRouter().route({req,res,p,url,pool,send,readJson,identify,CORS,ready:!!pool&&dbState.connected})) return true; // Agent Swap: /hub/swap/*, /hub/usage
      if (await require('./autopilot').route({req,res,p,send,readJson})) return true;
      if (await require('./chiefChat').route({req,res,p,url,send})) return true;
      if (await chiefTasks.route({req,res,p,url,pool,tx,send,readJson,ready:!!pool&&dbState.connected})) return true;
      if (await chiefIntake.route({req,res,p,url,pool,tx,send,readJson,ready:!!pool&&dbState.connected})) return true;
      // Legacy direct-ask tables remain intact as an archive. Never serve their
      // text or silently append to them after the three-chief reset.
      if (p === '/hub/cos-asks' || p === '/hub/astra-asks') {
        return send(res, 410, { ok: false, error: 'Legacy Chief requests archived; private replacement feed not enabled' }, CORS), true;
      }
      if (req.method === 'GET' && p === '/hub/state') {
        const out = await stateVisibility.read(req, url, {
          health: dbState, extras: () => ({ db: publicDb(), rules: RULES, ts: new Date().toISOString() }),
          readCounts: async () => (await pool.query('SELECT status, COUNT(*)::int AS n FROM hub_tasks GROUP BY status')).rows,
          readDetails: () => state(WORKERS)
        });
        return send(res, out.code, out.body, Object.assign({}, CORS, stateVisibility.HEADERS)), true;
      }
      if (req.method === 'GET' && p === '/hub/podium') {
        const mode = url.searchParams.get('mode') === 'blockers' ? 'blockers' : 'tasks';
        if (!need(res)) return true;
        return send(res, 200, { ok: true, mode, podium: await podium(mode) }, CORS), true;
      }
      if (req.method === 'GET' && p === '/hub/lane-queues') { // lane chief queue view: who is free/busy, active + pending, what is next
        if (!need(res)) return true;
        return send(res, 200, Object.assign({ ok: true }, await laneQueueView()), CORS), true;
      }
      if (req.method === 'GET' && p === '/hub/lane-rejections') { // chief-only / cross-lane rejection alert log (in-memory, newest first)
        if (!need(res)) return true;
        return send(res, 200, { ok: true, count: laneRejections.length, rejections: laneRejections.slice(0, 50) }, CORS), true;
      }
      if (req.method === 'GET' && p === '/hub/parked') {
        if (!need(res)) return true;
        return send(res, 200, { ok: true, lease: leasePark.current(), release: 'POST /hub/unpark (MASTER_GROK or DOT_CHIEF)', tasks: await parkedList() }, CORS), true;
      }
      if (req.method === 'GET' && p === '/hub/dead-letter') {
        if (!need(res)) return true;
        return send(res, 200, { ok: true, triage_owner: TRIAGE_OWNER, tasks: await deadLetter() }, CORS), true;
      }
      if (req.method === 'GET' && p === '/hub/version') {
        return send(res, 200, { ok: true, commit: process.env.RENDER_GIT_COMMIT || 'local', ts: new Date().toISOString() }, Object.assign({ 'Cache-Control': 'no-store, no-cache, must-revalidate' }, CORS)), true;
      }
      if (req.method === 'GET' && p === '/hub/desk-three-r170.min.js') {
        sendAsset(req, res, engine, {'Content-Type':'application/javascript','Cache-Control':'public, max-age=86400, must-revalidate'});
        return true;
      }
      if (req.method === 'GET' && (p === '/hub/dashboard' || p === '/hub/ui' || p === '/hub/overnight')) {
        let html = template;
        const fontSteps = hubFont.resolveSteps(process.env.HUB_FONT_STEPS, url.searchParams.get('font'));
        const cos = require('./chiefOfStaff').get();
        const key = JSON.stringify([fontSteps,cos.seat,cos.active_chief,cos.board,cos.lane]);
        let page = pages.get(key);
        if (!page) {
          const seatNames = { grok: 'Chief of Grok', dot: 'Chief of Dots', astra: 'Chief of ChatGPT', claude: 'Chief of Claude' };
          if (cos && seatNames[cos.seat]) {
            html = html.replace('aria-labelledby="grok-chief-heading" data-chief-seat="dot">', 'aria-labelledby="grok-chief-heading" data-chief-seat="' + cos.seat + '">');
            html = html.replace('<div id="grok-selected-chief" aria-live="polite">Chief of Dots</div>', '<div id="grok-selected-chief" aria-live="polite">' + seatNames[cos.seat] + '</div>');
            const boot = JSON.stringify({ ok: true, active_chief: cos.active_chief, seat: cos.seat, board: cos.board, lane: cos.lane }).replace(/</g, '\u003c');
            html = html.replace('</head>', '<script>window.__chiefOfStaff=' + boot + ';</script></head>');
          }
          html = hubFont.applyHtml(html, fontSteps);
          const policy = dashboardPolicy(html).replace('script-src ', "script-src '" + integrity + "' ");
          page = {...variants(html), policy};
          if (pages.size >= 16) pages.delete(pages.keys().next().value);
          pages.set(key, page);
        }
        sendAsset(req, res, page, {'Content-Type':'text/html; charset=utf-8', 'Cache-Control':'no-store',
          'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Content-Security-Policy':page.policy});
        return true;
      }
      if (req.method === 'GET' && p === '/hub/run-bots') {
        if (!need(res)) return true;
        return send(res, 200, Object.assign({ ok: true }, await getRunBots()), CORS), true;
      }
      if (req.method === 'GET' && p === '/hub/roles') {
        if (!need(res)) return true;
        const [roles, controls] = await Promise.all([getRoles(), getControls()]);
        return send(res, 200, { ok: true, roles, overnight_mode: controls.overnight_mode, locked: controls.locked, control_agents: CONTROL_AGENTS, agents: controls.agents, controls: controls.list }, CORS), true;
      }
      if (req.method === 'GET' && p === '/hub/clock-events') {
        if (!need(res)) return true;
        return send(res, 200, { ok: true, events: await recentClockEvents(50) }, CORS), true;
      }
      if (req.method === 'GET' && p === '/hub/agent-queues') {
        if (!need(res)) return true;
        return send(res, 200, await agentQueues.overview(pool), CORS), true;
      }
      if (req.method === 'GET' && p === '/hub/cos-asks') {
        if (!need(res)) return true;
        return send(res, 200, Object.assign({ ok: true }, await listCosAsks()), CORS), true;
      }
      if (req.method === 'GET' && p === '/hub/astra-asks') {
        if (!need(res)) return true;
        return send(res, 200, Object.assign({ ok: true }, await listAstraAsks()), CORS), true;
      }
      if (req.method === 'GET' && p === '/hub/hooks/status') {
        return send(res, 200, { ok: true, hooks: hooks.getStatus() }, CORS), true;
      }
      if (req.method === 'GET' && p === '/hub/block-queue') {
        if (!need(res)) return true;
        const stNow = await state(WORKERS);
        const items = (stNow.tasks || []).filter((t) => t.status === 'blocked' || String(t.task_id || '').startsWith('BLK-'));
        return send(res, 200, { ok: true, cap: BLOCK_QUEUE_MAX, count: items.length, items }, CORS), true;
      }
      if (req.method === 'GET' && p === '/hub/reports') {
        // Report history is private: same server-side worker bearer tokens (TOKEN_*) as POST /hub/reports/import.
        // Auth is checked before the DB check so unauthenticated callers always get 401.
        if (!identify(req)) { emitSigninAsync('unknown', 'hub_v2', 'failure', { path: p, reason: 'missing or invalid bearer token' }); return send(res, 401, { ok: false, error: 'missing or invalid bearer token' }, CORS), true; }
        if (!need(res)) return true;
        const li = parseInt(url.searchParams.get('limit'), 10), oi = parseInt(url.searchParams.get('offset'), 10);
        const limit = Number.isFinite(li) ? Math.min(Math.max(li, 1), 500) : 100, offset = Number.isFinite(oi) ? Math.max(oi, 0) : 0;
        return send(res, 200, Object.assign({ ok: true }, await getReports(limit, offset)), CORS), true;
      }
      if (req.method === 'POST' && p === '/hub/hooks/render-deploy') {
        if (!renderDeployAuth(req, identify)) { emitSigninAsync('unknown', 'hub_v2', 'failure', { path: p, reason: 'render deploy webhook auth failed' }); return send(res, 401, { ok: false, error: 'missing or invalid bearer token / webhook secret' }, CORS), true; }
        const rb = await readJson(req); const rd = rb && typeof rb === 'object' ? rb : {};
        const d = rd.data && typeof rd.data === 'object' ? rd.data : rd;
        const rawStatus = String(d.status || rd.type || d.deploy_status || '').toLowerCase();
        const failed = /fail|build_failed|update_failed|pre_deploy_failed|cancel/.test(rawStatus);
        const rolled = /roll/.test(rawStatus) || d.rolled_back === true;
        const commit = (d.commit && (d.commit.id || d.commit.sha)) || d.commit_hash || d.commit_id || rd.commit_hash || null;
        const service = d.serviceId || d.service_id || (d.service && (d.service.id || d.service.name)) || rd.service || 'srv-dce6nbq9lscs73enrd40';
        const summary = String(d.error_summary || d.error || d.reason || rd.error_summary || (failed || rolled ? ('Render deploy ' + rawStatus) : 'n/a')).slice(0, 300);
        if (!(failed || rolled) && !rd.force_emit) return send(res, 200, { ok: true, emitted: false, deploy_status: rawStatus || null, note: 'deploy not failed/rolled back' }, CORS), true;
        const r = await hooks.fire('deploy.failed', { commit_hash: commit, error_summary: summary, service, status: rolled ? 'rolled_back' : 'failed', deploy_status: rawStatus || null, test: rd.test === true }, { force: true });
        return send(res, 200, { ok: true, emitted: true, hook_result: r }, CORS), true;
      }
      if (req.method !== 'POST') return send(res, 404, { ok: false, error: 'not found' }), true;
      const agent = identify(req);
      if (!agent) { emitSigninAsync('unknown', 'hub_v2', 'failure', { path: p, reason: 'missing or invalid bearer token' }); return send(res, 401, { ok: false, error: 'missing or invalid bearer token' }, CORS), true; }
      if (!need(res)) return true;
      if (p === '/hub/reports/import') {
        if (!need(res)) return true;
        const imp = await readJson(req, IMPORT_MAX_BODY);
        return send(res, 200, Object.assign({ ok: true, agent }, await importReports(agent, imp)), CORS), true;
      }
      const body = await readJson(req); const b = body && typeof body === 'object' ? body : {};
      if (p.startsWith('/hub/agent-queues/')) { const aq = await agentQueues.handlePost(pool, p, agent, b); return send(res, aq.status, aq.body, CORS), true; }
      const CTL = { '/hub/roles/toggle': 'toggle', '/hub/roles/pause': 'pause', '/hub/roles/resume': 'resume', '/hub/roles/overnight': 'overnight', '/hub/roles/resume-all': 'resume_all' };
      if (p === '/hub/block-queue/push') {
        const stNow = await state(WORKERS);
        const fromAgent = normAgent(b.from_agent || agent);
        const title = optStr(b.title, 200) || 'Blocked task pushed from ' + laneFor(fromAgent);
        const reason = optStr(b.reason, 400) || 'Blocked in lane — needs pickup';
        const blkId = (typeof b.task_id === 'string' && b.task_id.trim().startsWith('BLK-')) ? b.task_id.trim() : ('BLK-' + String(Date.now()).slice(-6));
        const routed = hooks.matchCapableAgent(title + ' ' + reason + ' ' + (b.domain || ''), stNow.agents, fromAgent);
        await pool.query(
          `INSERT INTO hub_tasks (task_id, title, task_family, kind, priority, difficulty, status, assigned_to)
           VALUES ($1, $2, 'block_queue', 'blocker', true, 2, 'blocked', $3)
           ON CONFLICT (task_id) DO UPDATE SET title = EXCLUDED.title, status = 'blocked', assigned_to = EXCLUDED.assigned_to, updated_at = now()`,
          [blkId, title + ' — ' + reason, routed.agent]
        );
        hooks.fireAsync('block_queue.pushed', { task_id: blkId, from_agent: fromAgent, title, reason });
        hooks.fireAsync('block_queue.routed', { task_id: blkId, from_agent: fromAgent, assigned_to: routed.agent, lane: laneFor(routed.agent), matched_capabilities: routed.matched_capabilities, score: routed.score });
        hooks.fireAsync('problem.state_changed', { task_id: blkId, title, from_state: 'none', to_state: 'pending', color: 'red', note: reason });
        return send(res, 200, { ok: true, task_id: blkId, from_agent: fromAgent, routed_to: routed.agent, lane: laneFor(routed.agent), routing: routed }, CORS), true;
      }
      if (p === '/hub/hooks/drive-event') {
        const str = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : (v === undefined || v === null ? null : String(v).slice(0, n)));
        const drive = str(b.drive, 120), fileName = str(b.file_name, 255), fpath = str(b.path, 600);
        if (!drive || !fileName) throw new HubError(400, 'VALIDATION', 'drive and file_name required (metadata only; file contents are never accepted)');
        const evName = str(b.event, 40) || 'modified';
        const tsAedt = str(b.ts_aedt, 60) || new Date().toLocaleString('en-AU', { timeZone: 'Australia/Melbourne', hour12: true });
        const r = await hooks.fire('drive.changed', { drive, drive_event: evName, file_name: fileName, path: fpath, ts_aedt: tsAedt, test: b.test === true, relayed_by: agent, metadata_only: true }, { force: true });
        return send(res, 200, { ok: true, event: 'drive.changed', hook_result: r }, CORS), true;
      }
      if (p === '/hub/hooks/signin') {
        const src = b.source === 'chatgpt_site' ? 'chatgpt_site' : 'hub_v2';
        const st = String(b.status || '').toLowerCase() === 'success' ? 'success' : 'failure';
        const r = await emitSignin(b.identity || agent, src, st, { relayed_by: agent, test: b.test === true, signin_timestamp: typeof b.timestamp === 'string' ? b.timestamp.slice(0, 60) : undefined });
        return send(res, 200, { ok: true, event: 'auth.signin', hook_result: r }, CORS), true;
      }
      if (p === '/hub/hooks/token-check') {
        const out = await checkTokenExpiry(WORKERS, { force: b.force === true });
        return send(res, 200, { ok: true, tokens: out.report, warnings_fired: out.fired.length, results: out.fired }, CORS), true;
      }
      if (p === '/hub/hooks/test') {
        const stNow = await state(WORKERS);
        const ms = hooks.computeMilestones(stNow.tasks, stNow.agents);
        const qd = hooks.computeQueueDepth(stNow.tasks);
        if (b.audit_all_hooks) {
          const results = [];
          const push = async (kind, r, lane) => results.push(Object.assign({ kind, lane: lane || null, agent_label: r.payload ? r.payload.agent_label : null, headline: r.payload ? r.payload.headline : null, payload_keys_start: r.payload ? Object.keys(r.payload).slice(0, 3) : null }, r));
          for (const l of HOOK_LANES) {
            const ag = (stNow.agents || []).find(x => x.agent === l.agent) || {};
            await push('lane.task_changed', await hooks.fire('lane.task_changed', { test: true, snapshot: true, triggered_by: agent, action: 'audit_current_job', agent: l.agent, lane: l.lane, current_job: ag.active_task || ag.last_task_id || null, progress_pct: ag.progress_pct != null ? ag.progress_pct : null, clock_state: ag.clock_state || null }, { force: true }), l.lane);
          }
          for (const l of HOOK_LANES) {
            const ag = (stNow.agents || []).find(x => x.agent === l.agent) || {};
            await push('heartbeat.received', await hooks.fire('heartbeat.received', { test: true, triggered_by: agent, agent: l.agent, lane: l.lane, status: 'green', last_heartbeat_at: ag.last_heartbeat_at ? new Date(ag.last_heartbeat_at).toISOString() : null }, { force: true }), l.lane);
          }
          for (const l of HOOK_LANES) {
            const ag = (stNow.agents || []).find(x => x.agent === l.agent) || {};
            await push('heartbeat.overdue', await hooks.fire('heartbeat.overdue', { test: true, triggered_by: agent, agent: l.agent, lane: l.lane, status: 'red', overdue_seconds: 0, last_heartbeat_at: ag.last_heartbeat_at ? new Date(ag.last_heartbeat_at).toISOString() : null, note: 'audit test only; not a real overdue transition' }, { force: true }), l.lane);
            await push('clock.changed', await hooks.fire('clock.changed', { test: true, triggered_by: agent, agent: l.agent, lane: l.lane, action: 'audit', status: 'green', clock_state: ag.clock_state || null, last_heartbeat_at: ag.last_heartbeat_at ? new Date(ag.last_heartbeat_at).toISOString() : null }, { force: true }), l.lane);
          }
          await push('auth.signin', await emitSignin('TEST sign-in (audit)', 'hub_v2', 'success', { test: true, triggered_by: agent }));
          await push('deploy.failed', await hooks.fire('deploy.failed', { test: true, triggered_by: agent, commit_hash: 'TEST', error_summary: 'TEST audit only (no real failure)', service: 'srv-dce6nbq9lscs73enrd40', status: 'failed' }, { force: true }));
          await push('token.expiry_warning', await hooks.fire('token.expiry_warning', { test: true, triggered_by: agent, token_name: 'TOKEN_TEST', expires_at: new Date(Date.now() + 12 * 3600000).toISOString(), hours_remaining: 12, expired: false, blocked_lanes: ['TEST lane'] }, { force: true }));
          await push('milestone.changed', await hooks.fire('milestone.changed', { test: true, triggered_by: agent, milestones: ms, diffs: {} }, { force: true }));
          await push('problem.state_changed', await hooks.fire('problem.state_changed', { test: true, triggered_by: agent, task_id: 'AUDIT-TEST', title: 'Audit test', from_state: 'none', to_state: 'pending', color: 'red' }, { force: true }));
          await push('task_queue.changed', await hooks.fire('task_queue.changed', { test: true, triggered_by: agent, action: 'audit_snapshot', queue_depth: qd }, { force: true }));
          await push('block_queue.pushed', await hooks.fire('block_queue.pushed', { test: true, triggered_by: agent, task_id: 'BLK-AUDIT', from_agent: agent, title: 'Audit test', reason: 'audit' }, { force: true }));
          await push('block_queue.routed', await hooks.fire('block_queue.routed', { test: true, triggered_by: agent, task_id: 'BLK-AUDIT', from_agent: 'DOT_CHIEF', assigned_to: agent }, { force: true }));
          await push('drive.event', await hooks.fire('drive.event', { test: true, triggered_by: agent, drive: 'AUDIT', drive_event: 'modified', file_name: 'audit.txt', path: '/audit/audit.txt', ts_aedt: new Date().toLocaleString('en-AU', { timeZone: 'Australia/Melbourne', hour12: true }), metadata_only: true }, { force: true }));
          await push('drive.changed', await hooks.fire('drive.changed', { test: true, triggered_by: agent, drive: 'AUDIT', drive_event: 'modified', file_name: 'audit.txt', path: '/audit/audit.txt', ts_aedt: new Date().toLocaleString('en-AU', { timeZone: 'Australia/Melbourne', hour12: true }), metadata_only: true }, { force: true }));
          const summary = {};
          for (const r of results) { summary[r.kind] = summary[r.kind] || { count: 0, http_200: 0, labels: [] }; summary[r.kind].count++; if (r.http_status === 200) summary[r.kind].http_200++; if (!summary[r.kind].labels.includes(r.agent_label)) summary[r.kind].labels.push(r.agent_label); }
          return send(res, 200, { ok: results.every(r => r.http_status === 200), audit: true, fired: results.length, all_http_200: results.every(r => r.http_status === 200), all_labeled: results.every(r => r.headline && /\(lane \d\)/.test(r.headline)), summary, results: results.map(r => ({ kind: r.kind, lane: r.lane, http_status: r.http_status, ok: r.ok, agent_label: r.agent_label, headline: r.headline, payload_keys_start: r.payload_keys_start, error: r.error || r.skipped || null })), hooks: hooks.getStatus() }, CORS), true;
        }
        if (b.heartbeats_all_lanes || b.lane_jobs_all_lanes || b.auth_signin || b.deploy_failed || b.token_expiry_warning || b.verify_all) {
          const results = [];
          const wantHb = b.heartbeats_all_lanes || b.verify_all, wantJobs = b.lane_jobs_all_lanes || b.verify_all;
          if (wantHb) {
            for (const l of HOOK_LANES) {
              const ag = (stNow.agents || []).find(x => x.agent === l.agent) || {};
              const lb = ag.last_heartbeat_at ? new Date(ag.last_heartbeat_at).toISOString() : null;
              const r = await hooks.fire('heartbeat.received', { test: true, triggered_by: agent, agent: l.agent, lane: l.lane, lane_name: l.lane_name, lane_label: 'Lane ' + l.lane + ' (' + l.lane_name + ')', status: 'green', last_heartbeat_at: lb, clock_state: ag.clock_state || null }, { force: true });
              results.push(Object.assign({ kind: 'heartbeat', lane: l.lane, lane_name: l.lane_name, agent: l.agent, status: 'green' }, r));
            }
          }
          if (wantJobs) {
            for (const l of HOOK_LANES) {
              const ag = (stNow.agents || []).find(x => x.agent === l.agent) || {};
              const pend = Array.isArray(ag.pending_tasks) ? ag.pending_tasks.map(t => t.task_id) : [];
              const r = await hooks.fire('lane.task_changed', { test: true, snapshot: true, triggered_by: agent, action: 'current_job_snapshot', agent: l.agent, lane: l.lane, lane_name: l.lane_name, lane_label: 'Lane ' + l.lane + ' (' + l.lane_name + ')', current_job: ag.active_task || ag.last_task_id || null, progress_pct: ag.progress_pct != null ? ag.progress_pct : null, progress_label: ag.progress_label || null, pending_tasks: pend, clock_state: ag.clock_state || null, color: ag.color || null }, { force: true });
              results.push(Object.assign({ kind: 'current_job', lane: l.lane, lane_name: l.lane_name, agent: l.agent, current_job: ag.active_task || ag.last_task_id || null }, r));
            }
            const rq = await hooks.fire('task_queue.changed', { test: true, snapshot: true, triggered_by: agent, action: 'all_lanes_current_jobs_snapshot', queue_depth: qd, lanes: HOOK_LANES.map(l => { const ag = (stNow.agents || []).find(x => x.agent === l.agent) || {}; return { lane: l.lane, lane_name: l.lane_name, agent: l.agent, current_job: ag.active_task || ag.last_task_id || null }; }) }, { force: true });
            results.push(Object.assign({ kind: 'task_queue_snapshot' }, rq));
          }
          if (b.auth_signin || b.verify_all) results.push(Object.assign({ kind: 'auth.signin' }, await emitSignin('TEST sign-in (verification)', 'hub_v2', 'success', { test: true, triggered_by: agent })));
          if (b.deploy_failed || b.verify_all) results.push(Object.assign({ kind: 'deploy.failed' }, await hooks.fire('deploy.failed', { test: true, triggered_by: agent, commit_hash: 'TEST', error_summary: 'TEST failed-deploy push hook verification (no real failure)', service: 'srv-dce6nbq9lscs73enrd40', status: 'failed' }, { force: true })));
          if (b.token_expiry_warning || b.verify_all) {
            const rep = tokenExpiryReport(WORKERS);
            results.push(Object.assign({ kind: 'token.expiry_warning', tracked_tokens: rep.filter(x => x.tracked).length, tokens_checked: rep.length }, await hooks.fire('token.expiry_warning', { test: true, triggered_by: agent, token_name: 'TOKEN_TEST', expires_at: new Date(Date.now() + 12 * 3600000).toISOString(), hours_remaining: 12, expired: false, blocked_lanes: ['TEST lane'], tracked_tokens: rep.filter(x => x.tracked).length, tokens_checked: rep.length }, { force: true })));
          }
          const okAll = results.every(r => r.ok && r.http_status >= 200 && r.http_status < 300);
          return send(res, 200, { ok: okAll, fired: results.length, all_http_200: results.every(r => r.http_status === 200), results, hooks: hooks.getStatus() }, CORS), true;
        }
        if (b.all) {
          const sampleRoute = hooks.matchCapableAgent('Decimate high-poly Reaper GLB for Android build', stNow.agents, 'DOT_CHIEF');
          const results = [];
          results.push(await hooks.emitHubEvent('milestone.changed', { test: true, triggered_by: agent, milestones: ms, diffs: { tv_mode: { prev: ms.tv_mode, next: ms.tv_mode } } }, { force: true }));
          results.push(await hooks.emitHubEvent('problem.state_changed', { test: true, triggered_by: agent, task_id: 'MILESTONE-SPEC-LOCK', title: 'Milestone Spec Lock', from_state: 'none', to_state: 'pending', color: 'red' }, { force: true }));
          results.push(await hooks.emitHubEvent('task_queue.changed', { test: true, triggered_by: agent, action: 'test_snapshot', queue_depth: qd }, { force: true }));
          results.push(await hooks.emitHubEvent('block_queue.routed', { test: true, triggered_by: agent, task_id: 'BLK-TEST-01', from_agent: 'DOT_CHIEF', assigned_to: sampleRoute.agent, lane: laneFor(sampleRoute.agent), matched_capabilities: sampleRoute.matched_capabilities, score: sampleRoute.score }, { force: true }));
          return send(res, 200, { ok: true, all: true, fired: results.length, results, hooks: hooks.getStatus() }, CORS), true;
        }
        const resHook = await hooks.emitHubEvent('hub.test', {
          triggered_by: agent,
          note: optStr(b.note, 200) || 'Live Hub V2 push-hook verification test',
          milestones: ms,
          queue_depth: qd,
        }, { force: true });
        return send(res, 200, { ok: true, hook_result: resHook, hooks: hooks.getStatus() }, CORS), true;
      }
      if (p === '/hub/heartbeats/batch') {
        const list = Array.isArray(b.heartbeats) ? b.heartbeats : [];
        if (!list.length) throw new HubError(400, 'VALIDATION', 'heartbeats array required');
        for (const item of list) {
          const a = normAgent(item && item.agent);
          if (!a) continue;
          const t = typeof item.task_id === 'string' ? item.task_id.trim() || null : null;
          hbBatchQueue.set(a, { agent: a, task_id: t, pings: 1 });
          hbMemo.set(a, { lastPersistedMs: Date.now(), pings: 1 });
        }
        const written = await flushHeartbeatBatch();
        for (const item of list) { const a = normAgent(item && item.agent); if (a) { chiefPresence.accept(agent, a); noteHeartbeatReceived(a); } }
        return send(res, 200, { ok: true, batched: true, written, batch_flush_count: hbBatchFlushCount }, CORS), true;
      }
      if (p === '/hub/sleep' || p === '/hub/wake') {
        const isSleep = p === '/hub/sleep';
        const target = normAgent(b.agent || agent);
        if (!CONTROL_AGENTS.includes(target)) throw new HubError(400, 'VALIDATION', 'agent must be one of ' + CONTROL_AGENTS.join(', '));
        const snapshotOut = await sleepWakeCore(agent, target, isSleep, b);
        return send(res, 200, Object.assign({ ok: true, agent: target, sleeping: isSleep, clock_state: isSleep ? 'SLEEPING' : 'CLOCKED ON', snapshot: snapshotOut }, await getControls()), CORS), true;
      }
      if (p === '/hub/reset-card') {
        const target = normAgent(b.agent || agent);
        if (!CONTROL_AGENTS.includes(target)) throw new HubError(400, 'VALIDATION', 'agent must be one of ' + CONTROL_AGENTS.join(', '));
        const clockOn = b.clock_on !== false;
        const cleanTask = typeof b.task_id === 'string' && b.task_id.trim() ? b.task_id.trim() : null;
        const cleanPct = clampPct(b.progress_pct);
        const cleanLabel = optStr(b.progress_label, 160);
        await setAgentPaused(agent, target, !clockOn, { forceOverride: true });
        await tx(async c => {
          await c.query('DELETE FROM hub_heartbeats WHERE agent = $1', [target]);
          hbMemo.delete(target);
          if (clockOn) {
            await c.query('INSERT INTO hub_heartbeats (agent, last_persisted_at, last_task_id, pings_in_window) VALUES ($1, now(), $2, 1)', [target, cleanTask]);
            hbMemo.set(target, { lastPersistedMs: Date.now(), pings: 1 });
          }
          await c.query('INSERT INTO hub_agent_progress (agent, progress_pct, progress_label, updated_at) VALUES ($1,$2,$3,now()) ' +
            'ON CONFLICT (agent) DO UPDATE SET progress_pct = EXCLUDED.progress_pct, progress_label = EXCLUDED.progress_label, updated_at = now()',
            [target, cleanPct === null ? 0 : cleanPct, cleanLabel]);
          await c.query('INSERT INTO hub_clock_events (agent, lane, action, usage_pct, note) VALUES ($1,$2,$3,$4,$5)',
            [target, laneFor(target), clockOn ? 'CLOCK ON' : 'CLOCK OFF', null, 'Reset card to clean default']);
          await evSoft(c, 'CARD_RESET_DEFAULT', agent, { agent: target, clock_on: clockOn, task_id: cleanTask });
        });
        return send(res, 200, Object.assign({ ok: true, reset: true, agent: target, clock_state: clockOn ? 'CLOCKED ON' : 'CLOCKED OFF' }, await getControls()), CORS), true;
      }
      if (p === '/hub/progress') {
        const target = normAgent(b.agent || agent);
        if (!CONTROL_AGENTS.includes(target)) throw new HubError(400, 'VALIDATION', 'agent must be one of ' + CONTROL_AGENTS.join(', '));
        const pct = clampPct(b.progress_pct);
        if (pct === null) throw new HubError(400, 'VALIDATION', 'progress_pct (0-100) required');
        const label = optStr(b.progress_label, 160);
        await upsertProgress(pool, target, pct, label);
        const snap = await getControls();
        hooks.fireAsync('lane.progress_changed', { lane: laneFor(target), agent: target, progress_pct: pct, progress_label: label, by: agent });
        state(WORKERS).then((stNow) => hooks.checkMilestones(stNow.tasks, stNow.agents)).catch(() => {});
        return send(res, 200, Object.assign({ ok: true, agent: target, progress_pct: pct, progress_label: label }, snap), CORS), true;
      }
      if (p === '/hub/cos-asks') {
        return send(res, 200, Object.assign({ ok: true }, await addCosAsk(agent, b), await listCosAsks()), CORS), true;
      }
      if (p === '/hub/astra-asks') {
        return send(res, 200, Object.assign({ ok: true }, await addAstraAsk(agent, b), await listAstraAsks()), CORS), true;
      }
      if (p === '/hub/clock-on' || p === '/hub/clock-off') {
        const on = p === '/hub/clock-on';
        const target = normAgent(b.agent || agent);
        await setAgentPaused(agent, target, !on, { forceOverride: on }); // Manual clock-on always wins (standing guard) // validates agent; clock-off = atomic hard clock-out (deletes heartbeat, clears memo, forces grey)
        const usage = usagePct(b.usage_pct), lane = laneFor(target, b.lane), note = optStr(b.note, 500);
        const evt = await tx(async c => {
          if (on) {
            await c.query('INSERT INTO hub_heartbeats (agent, last_persisted_at, last_task_id, pings_in_window) VALUES ($1, now(), $2, 1) ' +
              'ON CONFLICT (agent) DO UPDATE SET last_persisted_at = now(), last_task_id = COALESCE($2, hub_heartbeats.last_task_id), pings_in_window = 1',
              [target, typeof b.task_id === 'string' ? b.task_id.trim() || null : null]);
            const initPct = clampPct(b.progress_pct);
            await upsertProgress(c, target, initPct === null ? 0 : initPct, optStr(b.progress_label, 160));
          } else {
            const endPct = clampPct(b.progress_pct);
            if (endPct !== null) await upsertProgress(c, target, endPct, optStr(b.progress_label, 160));
          }
          return (await c.query('INSERT INTO hub_clock_events (agent, lane, action, usage_pct, note) VALUES ($1,$2,$3,$4,$5) RETURNING created_at',
            [target, lane, on ? 'CLOCK ON' : 'CLOCK OFF', usage, note])).rows[0];
        });
        if (!on) chiefPresence.clear(target);
        if (on) hbMemo.set(target, { lastPersistedMs: Date.now(), pings: 1 });
        hooks.fireAsync(on ? 'agent.clocked_on' : 'agent.clocked_off', { lane, agent: target, clock_state: on ? 'CLOCKED ON' : 'CLOCKED OFF', usage_pct: usage, note, by: agent });
        if (on) hbOverdueFlag.delete(target);
        lastHeartbeatAt(target).then(lb => hooks.fireAsync('clock.changed', Object.assign({ agent: target, action: on ? 'clock_on' : 'clock_off', status: on ? 'green' : 'gray', clock_state: on ? 'CLOCKED ON' : 'CLOCKED OFF', last_heartbeat_at: lb, by: agent }, hookLaneFields(target)), { force: true })).catch(() => {});
        return send(res, 200, Object.assign({ ok: true, agent: target, lane, clock_state: on ? 'CLOCKED ON' : 'CLOCKED OFF', clocked_at: new Date(evt.created_at).toISOString(), usage_pct: usage }, await getControls()), CORS), true;
      }
      if (CTL[p]) return send(res, 200, Object.assign({ ok: true, agent, action: CTL[p] }, await controlAction(agent, CTL[p], b)), CORS), true;
      const tid = typeof b.task_id === 'string' ? b.task_id.trim() : '';
      let gen = null;
      if (b.claim_generation !== undefined && b.claim_generation !== null) {
        if (!Number.isInteger(b.claim_generation) || b.claim_generation < 0) throw new HubError(400, 'VALIDATION', 'claim_generation must be a non-negative integer');
        gen = b.claim_generation;
      }
      let out;
      switch (p) {
        case '/hub/claim': out = await claim(agent, tid || null); break;
        case '/hub/complete': if (!tid) throw new HubError(400, 'VALIDATION', 'task_id required'); out = await complete(agent, tid, b.note, gen); break;
        case '/hub/fail': if (!tid) throw new HubError(400, 'VALIDATION', 'task_id required'); out = await fail(agent, tid, b.reason, gen); break;
        case '/hub/review':
          if (!tid || !['approve', 'reject'].includes(b.verdict)) throw new HubError(400, 'VALIDATION', 'task_id and verdict approve|reject required');
          out = await review(agent, tid, b.verdict, b.note); break;
        case '/hub/heartbeat': {
          out = await heartbeat(agent, tid || null, tid ? gen : null);
          chiefPresence.accept(agent, agent);
          noteHeartbeatReceived(agent);
          return send(res, out.persisted ? 200 : 202, Object.assign({ ok: true, agent }, out), CORS), true;
        }
        case '/hub/run-bots': return send(res, 200, { ok: true, agent, run_bots: await postRunBots(agent, b) }, CORS), true;
        case '/hub/roles':
          if (b.action !== undefined) return send(res, 200, Object.assign({ ok: true, agent, action: String(b.action) }, await controlAction(agent, String(b.action), b)), CORS), true;
          return send(res, 200, { ok: true, agent, role: await postRole(agent, b) }, CORS), true;
        case '/hub/unpark': if (!CHIEFS.includes(agent)) throw new HubError(403, 'FORBIDDEN', 'only MASTER_GROK or DOT_CHIEF can release a parked task'); if (!tid) throw new HubError(400, 'VALIDATION', 'task_id required'); out = await unpark(agent, tid, b.note, b.assign_to); break;
        case '/hub/release': if (!tid) throw new HubError(400, 'VALIDATION', 'task_id required'); out = await releaseClaim(agent, tid, gen, b.note, CHIEFS.includes(agent)); break;
        case '/hub/tasks': if (!CHIEFS.includes(agent)) throw new HubError(403, 'FORBIDDEN', 'only MASTER_GROK or DOT_CHIEF can create tasks'); out = await createTask(agent, b); break;
        case '/hub/requeue': if (!CHIEFS.includes(agent)) throw new HubError(403, 'FORBIDDEN', 'only DOT_CHIEF or MASTER_GROK can requeue'); if (!tid) throw new HubError(400, 'VALIDATION', 'task_id required'); out = await requeue(agent, tid); break;
        default: return send(res, 404, { ok: false, error: 'not found' }), true;
      }
      const isBlk = (tid && tid.startsWith('BLK-')) || (out && out.task && (String(out.task.task_id || '').startsWith('BLK-') || out.task.status === 'blocked'));
      if (['/hub/claim', '/hub/complete', '/hub/fail', '/hub/review', '/hub/tasks', '/hub/requeue', '/hub/unpark', '/hub/release'].includes(p)) {
        const effId = tid || (out && out.task && out.task.task_id) || null;
        const effSt = (out && out.task && out.task.status) || null;
        hooks.fireAsync('lane.task_changed', { action: p.slice(5), agent, task_id: effId, status: effSt });
        if (p !== '/hub/review') dispatchSoon(); // event-driven lane dispatch: a task change is the trigger, no polling
        if (isBlk && (p === '/hub/tasks' || p === '/hub/fail' || p === '/hub/requeue')) {
          hooks.fireAsync('problem.state_changed', { agent, task_id: effId, title: (out && out.task && out.task.title) || b.title || null, from_state: p === '/hub/requeue' ? 'resolved' : 'none', to_state: 'pending', color: 'red' });
        }
        if (isBlk && (p === '/hub/complete' || (p === '/hub/review' && b.verdict === 'approve'))) {
          hooks.fireAsync('problem.state_changed', { agent, task_id: effId, title: (out && out.task && out.task.title) || null, from_state: 'pending', to_state: 'resolved', color: 'blue', note: b.note || null });
        }
        state(WORKERS).then((stNow) => {
          hooks.fireAsync('task_queue.changed', { action: p.slice(5), agent, task_id: effId, queue_depth: hooks.computeQueueDepth(stNow.tasks) });
          hooks.checkMilestones(stNow.tasks, stNow.agents);
        }).catch(() => {});
      }
      return send(res, 200, { ok: true, agent, result: out }, CORS), true;
    } catch (e) {
      if (e instanceof HubError) return send(res, e.status, Object.assign({ ok: false, code: e.code, error: e.message }, e.extra || {}), CORS), true;
      if (e.code === 413 || e.code === 400) return send(res, e.code, { ok: false, error: e.message }, CORS), true;
      console.error('hub error', e.message);
      return send(res, 500, { ok: false, error: 'internal error' }, CORS), true;
    }
  };
}
function publicDb() { return { configured: dbState.configured, connected: dbState.connected, migrated: dbState.migrated, error: dbState.error }; }


// ---- Lane rules: auto-reassign on lease expiry, lane efficiency dispatch (1 active + 1 pending per agent, event-driven idle dispatch) ----
async function laneCandidates(c, lane) {
  const L = laneRules.LANES[lane];
  const { rows } = await c.query(`SELECT a AS agent,
      (SELECT COUNT(*)::int FROM hub_tasks WHERE claimed_by = a AND status = 'claimed') AS active,
      (SELECT COUNT(*)::int FROM hub_tasks WHERE assigned_to = a AND status = 'open') AS pending,
      COALESCE((SELECT mode IN ('paused','sleeping') FROM hub_role_controls WHERE role_key = $2 || a), false) AS paused
    FROM unnest($1::text[]) AS a`, [Array.from(L.members), AGENT_KEY_PREFIX]);
  return rows;
}
// The lane chief automatically reassigns a parked (expired-lease) task to the next available agent in the SAME lane. Never crosses lanes.
async function autoReassign(c, t, row) {
  const lane = laneRules.laneOf(row.claimed_by);
  if (!laneRules.enabled() || !lane || t.protected) return null;
  const L = laneRules.LANES[lane];
  const cands = (await laneCandidates(c, lane)).filter(x => x.agent !== row.claimed_by && (x.active < laneRules.MAX_ACTIVE || x.pending < laneRules.MAX_PENDING)).map(x => ({ agent: x.agent, claims: x.active + x.pending, paused: x.paused }));
  const peer = laneRules.pickPeer(row.claimed_by, cands);
  if (!peer) return null;
  const chief = L.chief || 'LANE_CHIEF';
  await c.query(`UPDATE hub_tasks SET status = 'open', assigned_to = $2, last_error = NULL,
      parked_at = NULL, parked_reason = NULL, parked_worker = NULL, parked_claim_generation = NULL, parked_claimed_at = NULL, parked_last_renewed_at = NULL,
      parked_runtime_seconds = NULL, parked_alert_status = NULL, parked_alert_at = NULL, unparked_by = $3, unparked_at = now(), updated_at = now()
      WHERE task_id = $1 AND status = 'parked'`, [t.task_id, peer, chief]);
  await ev(c, 'TASK_UNPARKED', chief, t.task_id, { auto: true, lane, previous_worker: row.claimed_by, reassigned_to: peer, parked_reason: t.parked_reason, note: 'lane chief auto-reassign after ' + laneRules.AGENT_LANE_LEASE_SECONDS + 's lease expiry (same lane only)' });
  if (c._reassigned) c._reassigned.push({ to: 'Tiffany', lane, chief, task_id: t.task_id, from_agent: row.claimed_by, reassigned_to: peer, claim_generation_before: row.claim_generation, at: new Date().toISOString(), message: 'Lane chief ' + chief + ' reassigned ' + t.task_id + ' from ' + row.claimed_by + ' to ' + peer + ' (same lane, lease expired).' });
  return peer;
}
let dispatching = null;
// COB-GROK-313: true only when the agent itself POSTed /hub/heartbeat to this process within the lane heartbeat check window.
// (Claims write hub_heartbeats too, so that table cannot prove a worker is running.) HUB_LANE_REQUIRE_LIVE=0 restores the old behaviour.
function laneAgentLive(agent) {
  if (process.env.HUB_LANE_REQUIRE_LIVE === '0') return true;
  const m = hbMemo.get(agent);
  return !!(m && m.lastSeenMs && Date.now() - m.lastSeenMs <= laneRules.AGENT_LANE_HEARTBEAT_CHECK_SECONDS * 1000);
}
const idleSeen = new Map(); // agent -> true while already reported idle to its lane chief
function dispatchSoon() { setImmediate(() => { dispatchAll().catch(() => {}); }); }
async function dispatchAll() {
  if (!laneRules.enabled() || !pool || !dbState.connected) return [];
  while (dispatching) await dispatching.catch(() => {});
  dispatching = (async () => { const out = []; for (const lane of Object.keys(laneRules.LANES)) out.push(...await dispatchLane(lane)); return out; })();
  try { return await dispatching; } finally { dispatching = null; }
}
// Event-triggered (never polled): promotes pending -> active, tops pending up from the lane queue, and when an agent has neither
// active nor pending emits agent.idle to the lane chief, who (automatically) assigns the next queued lane task.
async function dispatchLane(lane, depth) {
  const L = laneRules.LANES[lane];
  const actions = []; const starts = [];
  await tx(async c => {
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['lane_dispatch:' + lane]);
    for (const m of await laneCandidates(c, lane)) {
      if (m.paused) continue;
      let pending = m.pending > 0;
      if (!pending) {
        const q = (await c.query(`SELECT task_id FROM hub_tasks WHERE assigned_to = $1 AND status = 'open' ORDER BY priority DESC, created_at, task_id LIMIT 1 FOR UPDATE SKIP LOCKED`, [L.queueOwner])).rows[0];
        if (m.active === 0 && !idleSeen.get(m.agent)) { idleSeen.set(m.agent, true); actions.push({ type: 'agent.idle', agent: m.agent, lane, chief: L.chief, queue_has_task: !!q }); } // emitted once per transition into idle (no event storms)
        if (q) {
          await c.query('UPDATE hub_tasks SET assigned_to = $2, updated_at = now() WHERE task_id = $1', [q.task_id, m.agent]);
          await evSoft(c, 'LANE_ASSIGNED', L.chief || 'LANE_CHIEF', { task_id: q.task_id, agent: m.agent, lane });
          actions.push({ type: 'lane.assigned', agent: m.agent, task_id: q.task_id, lane, by: L.chief }); pending = true;
        }
      }
      if (m.active > 0 || pending) idleSeen.delete(m.agent);
      if (m.active === 0 && pending) {
        // COB-GROK-313: only auto-start (server-side claim) for an agent with a REAL recent check-in. Starting a claim for an agent with
        // no running worker meant nobody renewed the (then 30s) lane lease, so every task parked ~31 s later and the chief re-dispatched it
        // (claim -> park -> reassign churn). Without a live heartbeat the task stays pending (open, assigned) until the worker beats.
        if (m.agent === 'QUINN') continue; // The local worker checks text capability before claiming.
        if (laneAgentLive(m.agent)) starts.push(m.agent);
        else actions.push({ type: 'lane.start_deferred', agent: m.agent, lane, reason: 'no live heartbeat within ' + laneRules.AGENT_LANE_HEARTBEAT_CHECK_SECONDS + 's' });
      }
    }
  });
  for (const a of starts) {
    try {
      const r = await claimInner(a, null); // own assigned pending task (assigned_to = agent first); lease = agent-lane lease (240s)
      actions.push({ type: 'lane.started', agent: a, task_id: r.task.task_id, lane, lease_seconds: laneRules.leaseFor(a, leasePark.effective()) });
    } catch (e) { actions.push({ type: 'lane.start_failed', agent: a, lane, code: e.code || 'ERR' }); }
  }
  for (const x of actions) if (x.type === 'agent.idle') hooks.emitHubEvent('agent.idle', Object.assign({ to: x.chief || 'LANE_CHIEF' }, x), { dedupeKey: 'agent.idle:' + x.agent + ':' + Date.now() }).catch(() => {});
  if (starts.length && !(depth >= 1)) actions.push(...await dispatchLane(lane, (depth || 0) + 1)); // top the pending slot up behind the newly started task
  return actions;
}
async function laneQueueView() {
  const lanes = {};
  for (const [lane, L] of Object.entries(laneRules.LANES)) {
    const c = await pool.connect();
    try {
      const cands = await laneCandidates(c, lane);
      const { rows: tasks } = await c.query(`SELECT task_id, title, status, assigned_to, claimed_by, lease_expires_at FROM hub_tasks WHERE (status = 'claimed' AND claimed_by = ANY($1)) OR (status = 'open' AND (assigned_to = ANY($1) OR assigned_to = $2)) ORDER BY priority DESC, created_at, task_id`, [Array.from(L.members), L.queueOwner]);
      lanes[lane] = {
        name: L.name, chief: L.chief, max_agents: laneRules.MAX_AGENTS_PER_LANE, max_active: laneRules.MAX_ACTIVE, max_pending: laneRules.MAX_PENDING,
        lease_seconds: laneRules.AGENT_LANE_LEASE_SECONDS, heartbeat_check_seconds: laneRules.AGENT_LANE_HEARTBEAT_CHECK_SECONDS,
        agents: cands.map(m => {
          const act = tasks.find(t => t.status === 'claimed' && t.claimed_by === m.agent);
          const pen = tasks.find(t => t.status === 'open' && t.assigned_to === m.agent);
          return { agent: m.agent, state: m.paused ? 'paused' : (act ? 'busy' : (pen ? 'pending' : 'free')), active: act ? { task_id: act.task_id, title: act.title, lease_expires_at: act.lease_expires_at } : null, pending: pen ? { task_id: pen.task_id, title: pen.title } : null };
        }),
        queue: tasks.filter(t => t.status === 'open' && t.assigned_to === L.queueOwner).map((t, i) => ({ position: i + 1, task_id: t.task_id, title: t.title, next: i === 0 })),
        next_up: (tasks.find(t => t.status === 'open' && t.assigned_to === L.queueOwner) || {}).task_id || null,
      };
    } finally { c.release(); }
  }
  return { lanes, rules: { same_lane_help_only: true, cross_lane: '403 CROSS_LANE_FORBIDDEN', chief_boards: '403 CHIEF_ONLY_FORBIDDEN', auto_reassign_on_lease_expiry: true, dispatch: 'event-driven (no polling)' } };
}

module.exports = { laneRules, dispatchAll, dispatchLane, laneQueueView, laneRejections, RULES, BLOCK_QUEUE_MAX, LANES, laneFor, CONTROL_AGENTS, getControls, init, close, migrate, makeRouter, claim, complete, fail, review, heartbeat, createTask, requeue, unpark, releaseClaim, parkedList, refreshLease, startSweeper, stopSweeper, sweepNow, podium, deadLetter, state, publicDb, HOOK_LANES, _hbMemo: hbMemo, _pool: () => pool };
