'use strict';
// Black Label AI Hub V2 — Postgres-backed task hub.
// All mutations write hub_events AND materialized state (hub_tasks / hub_leaderboard / hub_cooldowns /
// hub_heartbeats) in ONE transaction. No separate review pass, no cron.
const fs = require('fs');
const path = require('path');

const RULES = Object.freeze({
  LEASE_SECONDS: 90,          // rule 1
  MAX_CLAIMS_PER_AGENT: 3,    // rule 2
  HEARTBEAT_WINDOW_SECONDS: 60, // rule 4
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
const hbMemo = new Map(); // agent -> { lastPersistedMs, suppressed, lastSeenMs }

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
    dbState = { configured: true, connected: true, migrated: true, error: null };
  } catch (e) {
    dbState = { configured: true, connected: false, migrated: false, error: e.message.replace(/postgres(ql)?:\/\/\S+/gi, '[redacted]') };
  }
  return dbState;
}
async function migrate() {
  const sql = fs.readFileSync(path.join(__dirname, 'sql', 'hub_v2_schema.sql'), 'utf8');
  const c = await pool.connect();
  try { await c.query('SELECT pg_advisory_lock(hashtext($1))', ['hub_v2_migrate']); await c.query(sql); }
  finally { await c.query('SELECT pg_advisory_unlock(hashtext($1))', ['hub_v2_migrate']).catch(() => {}); c.release(); }
}
async function close() { if (pool) await pool.end(); pool = null; }

class HubError extends Error { constructor(status, code, msg, extra) { super(msg); this.status = status; this.code = code; this.extra = extra; } }

async function tx(fn) {
  const c = await pool.connect();
  try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
  catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
  finally { c.release(); }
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
async function sweep(c) {
  const { rows } = await c.query(`SELECT task_id, claimed_by, attempt_count FROM hub_tasks
      WHERE status = 'claimed' AND lease_expires_at <= now() FOR UPDATE SKIP LOCKED`);
  const out = [];
  for (const r of rows) out.push({ task_id: r.task_id, dead_lettered: await releaseFailed(c, r, 'lease expired', 'LEASE_EXPIRED', r.claimed_by) });
  return out;
}

const COOLDOWN_SQL = `EXISTS (SELECT 1 FROM hub_cooldowns cd WHERE cd.agent_id = $1
    AND (cd.task_id = t.task_id OR (cd.task_family <> '' AND cd.task_family = t.task_family))
    AND now() - cd.completed_at < interval '${RULES.COOLDOWN_MINUTES} minutes')`;

async function claim(agent, taskId) {
  return tx(async c => {
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['hub_claim:' + agent]); // serialize this agent's claims (cap race-free)
    const swept = await sweep(c);
    const { rows: [{ n }] } = await c.query(`SELECT COUNT(*)::int AS n FROM hub_tasks WHERE claimed_by = $1 AND status = 'claimed'`, [agent]);
    if (n >= RULES.MAX_CLAIMS_PER_AGENT) throw new HubError(409, 'CLAIM_CAP', `agent already holds ${n} claims (max ${RULES.MAX_CLAIMS_PER_AGENT})`);
    let row;
    if (taskId) {
      const r = await c.query(`SELECT t.*, ${COOLDOWN_SQL} AS cooling FROM hub_tasks t WHERE t.task_id = $2 FOR UPDATE SKIP LOCKED`, [agent, taskId]);
      row = r.rows[0];
      if (!row) {
        const ex = await c.query('SELECT 1 FROM hub_tasks WHERE task_id = $1', [taskId]);
        throw ex.rowCount ? new HubError(409, 'LOCKED', 'task is being claimed by another agent') : new HubError(404, 'NOT_FOUND', 'unknown task');
      }
      if (row.status !== 'open') throw new HubError(409, 'NOT_OPEN', 'task status is ' + row.status);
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
        lease_expires_at = now() + interval '${RULES.LEASE_SECONDS} seconds', attempt_count = attempt_count + 1, updated_at = now()
        WHERE task_id = $1 RETURNING *`, [row.task_id, agent]);
    await ev(c, 'TASK_CLAIMED', agent, t.task_id, { attempt_count: t.attempt_count, lease_expires_at: t.lease_expires_at });
    return { task: t, swept };
  });
}

async function lockOwnClaim(c, agent, taskId) {
  const { rows: [row] } = await c.query('SELECT * FROM hub_tasks WHERE task_id = $1 FOR UPDATE', [taskId]);
  if (!row) throw new HubError(404, 'NOT_FOUND', 'unknown task');
  if (row.status !== 'claimed' || row.claimed_by !== agent) throw new HubError(409, 'NOT_CLAIMANT', 'task is not currently claimed by this agent');
  const { rows: [{ expired }] } = await c.query('SELECT $1::timestamptz <= now() AS expired', [row.lease_expires_at]);
  return { row, expired };
}

async function complete(agent, taskId, note) {
  let expiredResult = null;
  const res = await tx(async c => {
    const { row, expired } = await lockOwnClaim(c, agent, taskId);
    if (expired) { expiredResult = await releaseFailed(c, row, 'lease expired', 'LEASE_EXPIRED', agent); return null; }
    const { rows: [t] } = await c.query(`UPDATE hub_tasks SET status = 'completed', completed_by = $2, completed_at = now(),
        claimed_by = NULL, lease_expires_at = NULL, updated_at = now() WHERE task_id = $1 RETURNING *`, [taskId, agent]);
    await c.query(`INSERT INTO hub_cooldowns (agent_id, task_id, task_family, completed_at) VALUES ($1,$2,$3,now())
        ON CONFLICT (agent_id, task_id) DO UPDATE SET task_family = EXCLUDED.task_family, completed_at = now()`, [agent, taskId, t.task_family]);
    await ev(c, 'TASK_COMPLETED', agent, taskId, { note: note || '', task_family: t.task_family });
    return t;
  });
  if (!res) throw new HubError(409, 'LEASE_EXPIRED', 'lease expired before completion; task released', { dead_lettered: expiredResult });
  return res;
}

async function fail(agent, taskId, reason) {
  return tx(async c => {
    const { row } = await lockOwnClaim(c, agent, taskId);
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
async function heartbeat(agent, taskId) {
  const now = Date.now();
  const m = hbMemo.get(agent) || { lastPersistedMs: 0, suppressed: 0, lastSeenMs: 0 };
  m.lastSeenMs = now; hbMemo.set(agent, m);
  if (now - m.lastPersistedMs < RULES.HEARTBEAT_WINDOW_SECONDS * 1000) { m.suppressed++; return { persisted: false, batched: true, suppressed_in_window: m.suppressed }; }
  const r = await tx(async c => {
    const up = await c.query(`INSERT INTO hub_heartbeats (agent, last_persisted_at, last_task_id, pings_in_window) VALUES ($1, now(), $2, $3)
        ON CONFLICT (agent) DO UPDATE SET last_persisted_at = now(), last_task_id = EXCLUDED.last_task_id, pings_in_window = EXCLUDED.pings_in_window
        WHERE hub_heartbeats.last_persisted_at <= now() - interval '${RULES.HEARTBEAT_WINDOW_SECONDS} seconds' RETURNING last_persisted_at`,
      [agent, taskId || null, m.suppressed + 1]);
    if (!up.rowCount) return null; // another instance persisted within the window
    const renewed = await c.query(`UPDATE hub_tasks SET lease_expires_at = now() + interval '${RULES.LEASE_SECONDS} seconds', updated_at = now()
        WHERE claimed_by = $1 AND status = 'claimed' AND lease_expires_at > now() RETURNING task_id`, [agent]);
    await ev(c, 'HEARTBEAT_BATCHED', agent, taskId || null, { pings_batched: m.suppressed + 1, leases_renewed: renewed.rows.map(x => x.task_id) });
    return { renewed: renewed.rows.map(x => x.task_id) };
  });
  if (!r) { m.lastPersistedMs = now; m.suppressed++; return { persisted: false, batched: true, suppressed_in_window: m.suppressed }; }
  const batched = m.suppressed + 1; m.lastPersistedMs = now; m.suppressed = 0;
  return { persisted: true, batched: false, pings_batched: batched, leases_renewed: r.renewed };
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

// Dot Chief triage: requeue a dead-letter task (rule 7: to Grok Agent 3 unless protected).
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

async function sweepNow() { return tx(sweep); }
async function deadLetter() {
  const { rows } = await pool.query(`SELECT task_id, title, task_family, kind, attempt_count, triage_owner, assigned_to, protected, last_error, updated_at
      FROM hub_tasks WHERE status = 'dead_letter' ORDER BY updated_at DESC`);
  return rows;
}
async function state(workers) {
  const swept = await sweepNow();
  const [tasks, hb, counts, tp, bp] = await Promise.all([
    pool.query(`SELECT task_id, title, task_family, kind, priority, difficulty, status, assigned_to, protected, triage_owner, claimed_by,
        lease_expires_at, attempt_count, completed_by, reviewed_by, points_awarded, updated_at FROM hub_tasks
        WHERE status IN ('open','claimed','completed','dead_letter') ORDER BY priority DESC, created_at LIMIT 200`),
    pool.query(`SELECT agent, last_persisted_at, last_task_id, EXTRACT(EPOCH FROM now() - last_persisted_at)::int AS age_s FROM hub_heartbeats`),
    pool.query(`SELECT status, COUNT(*)::int AS n FROM hub_tasks GROUP BY status`),
    podium('tasks'), podium('blockers')]);
  const hbBy = Object.fromEntries(hb.rows.map(r => [r.agent, r]));
  const agents = workers.map(w => {
    const h = hbBy[w]; const claims = tasks.rows.filter(t => t.status === 'claimed' && t.claimed_by === w).map(t => t.task_id);
    const age = h ? h.age_s : null;
    const light = age === null ? 'grey' : age <= RULES.GREEN_WITHIN_SECONDS ? 'green' : age <= RULES.AMBER_WITHIN_SECONDS ? 'amber' : 'grey';
    return { agent: w, heartbeat: light, last_heartbeat_at: h ? h.last_persisted_at : null, active_claims: claims,
      assigned_open: tasks.rows.filter(t => t.status === 'open' && t.assigned_to === w).map(t => t.task_id) };
  });
  return { counts: Object.fromEntries(counts.rows.map(r => [r.status, r.n])), agents, tasks: tasks.rows,
    podium: { tasks: tp, blockers: bp }, swept };
}

// ---- HTTP ----
function makeRouter({ identify, send, readJson, CORS, WORKERS }) {
  const need = (res) => { if (!pool || !dbState.connected) { send(res, 503, { ok: false, error: 'hub postgres not connected', db: publicDb() }, CORS); return false; } return true; };
  return async function route(req, res, p, url) {
    if (!p.startsWith('/hub')) return false;
    try {
      if (req.method === 'GET' && p === '/hub/state') {
        if (!pool || !dbState.connected) return send(res, 200, { ok: true, db: publicDb(), rules: RULES, hub: null }, CORS), true;
        return send(res, 200, { ok: true, db: publicDb(), rules: RULES, ts: new Date().toISOString(), hub: await state(WORKERS) }, CORS), true;
      }
      if (req.method === 'GET' && p === '/hub/podium') {
        const mode = url.searchParams.get('mode') === 'blockers' ? 'blockers' : 'tasks';
        if (!need(res)) return true;
        return send(res, 200, { ok: true, mode, podium: await podium(mode) }, CORS), true;
      }
      if (req.method === 'GET' && p === '/hub/dead-letter') {
        if (!need(res)) return true;
        return send(res, 200, { ok: true, triage_owner: TRIAGE_OWNER, tasks: await deadLetter() }, CORS), true;
      }
      if (req.method !== 'POST') return send(res, 404, { ok: false, error: 'not found' }), true;
      const agent = identify(req);
      if (!agent) return send(res, 401, { ok: false, error: 'missing or invalid bearer token' }, CORS), true;
      if (!need(res)) return true;
      const body = await readJson(req); const b = body && typeof body === 'object' ? body : {};
      const tid = typeof b.task_id === 'string' ? b.task_id.trim() : '';
      let out;
      switch (p) {
        case '/hub/claim': out = await claim(agent, tid || null); break;
        case '/hub/complete': if (!tid) throw new HubError(400, 'VALIDATION', 'task_id required'); out = await complete(agent, tid, b.note); break;
        case '/hub/fail': if (!tid) throw new HubError(400, 'VALIDATION', 'task_id required'); out = await fail(agent, tid, b.reason); break;
        case '/hub/review':
          if (!tid || !['approve', 'reject'].includes(b.verdict)) throw new HubError(400, 'VALIDATION', 'task_id and verdict approve|reject required');
          out = await review(agent, tid, b.verdict, b.note); break;
        case '/hub/heartbeat': {
          out = await heartbeat(agent, tid || null);
          return send(res, out.persisted ? 200 : 202, Object.assign({ ok: true, agent }, out), CORS), true;
        }
        case '/hub/tasks': if (!CHIEFS.includes(agent)) throw new HubError(403, 'FORBIDDEN', 'only MASTER_GROK or DOT_CHIEF can create tasks'); out = await createTask(agent, b); break;
        case '/hub/requeue': if (!CHIEFS.includes(agent)) throw new HubError(403, 'FORBIDDEN', 'only DOT_CHIEF or MASTER_GROK can requeue'); if (!tid) throw new HubError(400, 'VALIDATION', 'task_id required'); out = await requeue(agent, tid); break;
        default: return send(res, 404, { ok: false, error: 'not found' }), true;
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

module.exports = { RULES, init, close, migrate, makeRouter, claim, complete, fail, review, heartbeat, createTask, requeue, sweepNow, podium, deadLetter, state, publicDb, _hbMemo: hbMemo, _pool: () => pool };
