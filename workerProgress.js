'use strict';
const { createHash, timingSafeEqual } = require('node:crypto');

const WRITE = '/hub/worker-progress';
const READ = WRITE + '/read';
const HEADERS = { 'Cache-Control': 'private, no-store', Vary: 'Authorization', 'X-Content-Type-Options': 'nosniff' };

async function migrate(db) {
  await db.query("CREATE TABLE IF NOT EXISTS hub_worker_progress (" +
    "task_id text PRIMARY KEY REFERENCES hub_tasks(task_id) ON DELETE CASCADE, " +
    "claim_id bigint NOT NULL REFERENCES hub_events(event_id), " +
    "worker text NOT NULL, seq integer NOT NULL CHECK (seq > 0), " +
    "pct smallint NOT NULL CHECK (pct BETWEEN 0 AND 100), " +
    "reported_at timestamptz NOT NULL DEFAULT clock_timestamp())");
}

class ProgressError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

function validate(body, write) {
  const allowed = write ? ['task_id', 'claim_id', 'seq', 'pct'] : ['task_id'];
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(k => !allowed.includes(k)) ||
      typeof body.task_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(body.task_id)) {
    throw new ProgressError(400, 'INVALID_PROGRESS', 'Expected a task ID and no extra fields.');
  }
  if (write && (typeof body.claim_id !== 'string' || !/^[1-9]\d{0,18}$/.test(body.claim_id) ||
      !Number.isInteger(body.seq) || body.seq < 1 || body.seq > 2147483647 ||
      !Number.isInteger(body.pct) || body.pct < 0 || body.pct > 100)) {
    throw new ProgressError(400, 'INVALID_PROGRESS', 'Expected claim_id, a positive integer seq, and integer pct from 0 to 100.');
  }
  return body;
}

function ownerOK(req, env, worker) {
  if (worker) return false; // A worker credential must never confer owner read access.
  const token = env.HUB_WORKER_PROGRESS_OWNER_TOKEN;
  if (typeof token !== 'string' || !/^[!-~]{32,256}$/.test(token)) return false;
  if (Object.entries(env).some(([k, value]) =>
    k !== 'HUB_WORKER_PROGRESS_OWNER_TOKEN' && /TOKEN|SECRET|API_KEY/.test(k) && value === token)) return false;
  const match = /^Bearer\s+([!-~]{32,256})$/i.exec(req.headers.authorization || '');
  if (!match) return false;
  const hash = value => createHash('sha256').update(value).digest();
  return timingSafeEqual(hash(token), hash(match[1]));
}

async function snapshot(db, worker, input, write) {
  // Serialize with claims, sweeps, and completions on the same existing task row.
  const { rows: [task] } = await db.query(
    'SELECT claimed_by, status FROM hub_tasks WHERE task_id=$1 FOR UPDATE', [input.task_id]);
  if (!task || (worker && task.claimed_by !== worker)) {
    throw new ProgressError(404, 'TASK_NOT_AVAILABLE', 'Task is not available to this identity.');
  }

  const { rows: [active] } = await db.query(
    "SELECT e.event_id::text AS claim_id FROM hub_tasks t " +
    "JOIN hub_events e ON e.task_id=t.task_id AND e.agent=t.claimed_by " +
    "AND e.type='TASK_CLAIMED' AND e.ts=t.claimed_at " +
    "WHERE t.task_id=$1 AND t.status='claimed' AND t.lease_expires_at>clock_timestamp() " +
    "ORDER BY e.event_id DESC LIMIT 1", [input.task_id]);
  if (!active) {
    if (write) throw new ProgressError(409, 'NO_ACTIVE_CLAIM', 'A live claim is required.');
    return { task_id: input.task_id, worker: null, claim_id: null, progress: null, state: 'no_active_claim' };
  }
  if (write && input.claim_id !== active.claim_id) {
    throw new ProgressError(409, 'CLAIM_CHANGED', 'This update is not for the current claim.');
  }

  const { rows: [prior] } = await db.query(
    'SELECT seq,pct,reported_at FROM hub_worker_progress WHERE task_id=$1 AND claim_id=$2 AND worker=$3',
    [input.task_id, active.claim_id, task.claimed_by]);
  const reply = row => ({ task_id: input.task_id, worker: task.claimed_by, claim_id: active.claim_id,
    progress: row ? { pct: row.pct, seq: row.seq, reported_at: row.reported_at } : null,
    state: row ? 'reported' : 'unreported' });
  if (!write) return reply(prior);

  if (prior) {
    if (input.seq === prior.seq && input.pct === prior.pct) return { ...reply(prior), duplicate: true };
    if (input.seq <= prior.seq || input.pct < prior.pct) {
      throw new ProgressError(409, 'STALE_PROGRESS', 'Sequence and progress must not go backward.');
    }
  }

  const { rows: [saved] } = await db.query(
    "INSERT INTO hub_worker_progress(task_id,claim_id,worker,seq,pct) " +
    "SELECT task_id,$2,claimed_by,$3,$4 FROM hub_tasks WHERE task_id=$1 " +
    "AND status='claimed' AND claimed_by=$5 AND lease_expires_at>clock_timestamp() " +
    "ON CONFLICT(task_id) DO UPDATE SET claim_id=EXCLUDED.claim_id,worker=EXCLUDED.worker," +
    "seq=EXCLUDED.seq,pct=EXCLUDED.pct,reported_at=clock_timestamp() RETURNING seq,pct,reported_at",
    [input.task_id, active.claim_id, input.seq, input.pct, worker]);
  if (!saved) throw new ProgressError(409, 'NO_ACTIVE_CLAIM', 'A live claim is required.');
  return { ...reply(saved), duplicate: false };
}

async function route({ req, res, p, tx, identify, send, readJson, ready, env = process.env }) {
  if (p !== WRITE && p !== READ) return false;
  const respond = (status, body) => { send(res, status, body, HEADERS); return true; };
  if (env.HUB_WORKER_PROGRESS_ENABLED !== 'true') {
    return respond(404, { ok: false, error: 'not found' });
  }
  if (req.method !== 'POST') return respond(405, { ok: false, error: 'POST required' });
  const worker = identify(req);
  const write = p === WRITE;
  if (!worker && (write || !ownerOK(req, env, worker))) {
    return respond(401, { ok: false, error: 'Invalid progress credential' });
  }
  if (!ready) return respond(503, { ok: false, error: 'Progress storage unavailable' });

  try {
    const input = validate(await readJson(req, 2048), write);
    const progress = await tx(db => snapshot(db, worker, input, write));
    return respond(200, { ok: true, ...progress });
  } catch (e) {
    if (e instanceof ProgressError) return respond(e.status, { ok: false, code: e.code, error: e.message });
    if (e.code === 400 || e.code === 413) return respond(e.code, { ok: false, error: 'Invalid progress request' });
    return respond(500, { ok: false, error: 'Progress storage failed' });
  }
}

module.exports = { migrate, route };
