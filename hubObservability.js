'use strict';
// Preview telemetry uses structured events only; never forward tool output, logs, or prompts.
const { createHash, timingSafeEqual } = require('node:crypto');

const PATHS = new Set(['/hub/observability/events', '/hub/observability/stalls', '/hub/observability/usage']);
const HEADERS = { 'Cache-Control': 'private, no-store', 'Vary': 'Authorization', 'X-Content-Type-Options': 'nosniff' };
const STEPS = ['run', 'read', 'write', 'tool', 'handoff', 'verify', 'export'];
const STATUSES = ['started', 'ok', 'failed', 'blocked'];
const REASONS = ['timeout', 'permission', 'dependency', 'validation', 'quota', 'unknown'];
const METRICS = ['input_tokens', 'output_tokens', 'meshy_millicredits', 'usd_micros'];
const TASK = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RECEIPT = /^rcpt_[0-9a-f]{16}$/;
const AUTH = /^[A-Za-z0-9_-]{32,128}$/;
const VALID = (x, pattern) => typeof x === 'string' && pattern.test(x);
const inList = (x, list) => typeof x === 'string' && list.includes(x);
const hash = x => createHash('sha256').update(x).digest();
const same = (a,b) => typeof a === 'string' && typeof b === 'string' && timingSafeEqual(hash(a),hash(b));
const deny = status => Object.assign(new Error('observability request rejected'), { status });

function authOwner(req, env) {
  const secret = env.HUB_OBSERVABILITY_OWNER_TOKEN;
  if (!VALID(secret, AUTH)) return 503;
  for (const [key, value] of Object.entries(env)) {
    if ((/^TOKEN_|^CHIEF_TASK_SYNC_TOKEN_|^HEART_.*SECRET$|^BLACK_LABEL_AI.*TOKEN$/i.test(key) ||
      key === 'CHIEF_TASK_OWNER_TOKEN') && same(secret, value)) return 503;
  }
  const presented = /^Bearer ([A-Za-z0-9_-]{32,128})$/i.exec(req.headers.authorization || '');
  return presented && same(secret, presented[1]) ? 200 : 401;
}

function eventOf(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b) || !VALID(b.id, UUID) || !VALID(b.task_id, TASK)) throw deny(400);
  const out = { id:b.id, task_id:b.task_id, kind:b.kind, step:null, status:null, reason:null, metric:null, amount:null, receipt_id:null };
  const allowed = ['id', 'task_id', 'kind'];
  if (b.kind === 'step') {
    allowed.push('step', 'status', 'reason');
    if (!inList(b.step, STEPS) || !inList(b.status, STATUSES)) throw deny(400);
    if (b.reason !== undefined && (!inList(b.reason, REASONS) || !['failed','blocked'].includes(b.status))) throw deny(400);
    Object.assign(out,{step:b.step,status:b.status,reason:b.reason ?? null});
  } else if (b.kind === 'usage') {
    allowed.push('metric','amount','receipt_id');
    if (!inList(b.metric,METRICS) || !Number.isSafeInteger(b.amount) || b.amount < 0 || b.amount > 1e9 || !VALID(b.receipt_id,RECEIPT)) throw deny(400);
    Object.assign(out,{metric:b.metric,amount:b.amount,receipt_id:b.receipt_id});
  } else throw deny(400);
  if (Object.keys(b).some(k=>!allowed.includes(k))) throw deny(400);
  return out;
}

function laneParams(url, keys, workers) {
  const params = url.searchParams;
  for (const key of params.keys()) if (!keys.includes(key) || params.getAll(key).length !== 1) throw deny(400);
  const agent=params.get('agent'), task=params.get('task_id');
  if (agent !== null && !workers.includes(agent)) throw deny(400);
  if (task !== null && !VALID(task,TASK)) throw deny(400);
  return {agent,task};
}

const EVENT_TABLE_SQL = [
  'CREATE TABLE IF NOT EXISTS hub_observability_events (',
  'seq bigserial PRIMARY KEY, worker text NOT NULL CHECK(length(worker) BETWEEN 1 AND 40),',
  'id uuid NOT NULL, task_id text NOT NULL CHECK(length(task_id) BETWEEN 1 AND 120),',
  'attempt integer NOT NULL CHECK(attempt > 0), at timestamptz NOT NULL DEFAULT clock_timestamp(),',
  "kind text NOT NULL CHECK(kind IN ('step','usage')),",
  "step text CHECK(step IN ('run','read','write','tool','handoff','verify','export')),",
  "status text CHECK(status IN ('started','ok','failed','blocked')),",
  "reason text CHECK(reason IN ('timeout','permission','dependency','validation','quota','unknown')),",
  "metric text CHECK(metric IN ('input_tokens','output_tokens','meshy_millicredits','usd_micros')),",
  'amount bigint CHECK(amount BETWEEN 0 AND 1000000000), receipt_id text,',
  'UNIQUE(worker,id),',
  "CHECK((kind='step' AND step IS NOT NULL AND status IS NOT NULL AND metric IS NULL AND amount IS NULL AND receipt_id IS NULL",
  "AND (reason IS NULL OR status IN ('failed','blocked'))) OR",
  "(kind='usage' AND metric IS NOT NULL AND amount IS NOT NULL AND receipt_id IS NOT NULL AND receipt_id ~ '^rcpt_[0-9a-f]{16}$'",
  'AND step IS NULL AND status IS NULL AND reason IS NULL)));',
  "CREATE UNIQUE INDEX IF NOT EXISTS hub_obs_receipt_metric ON hub_observability_events(worker,receipt_id,metric) WHERE kind='usage';",
  'CREATE INDEX IF NOT EXISTS hub_obs_worker_seq ON hub_observability_events(worker,seq);',
  'CREATE INDEX IF NOT EXISTS hub_obs_at ON hub_observability_events(at);',
  'CREATE INDEX IF NOT EXISTS hub_obs_worker_at ON hub_observability_events(worker,at);',
  "CREATE INDEX IF NOT EXISTS hub_obs_task_step ON hub_observability_events(task_id,worker,attempt,seq DESC) WHERE kind='step';"
].join('\n');
async function migrate(client) { await client.query(EVENT_TABLE_SQL); }

const EVENT_VIEW = 'seq::text, worker, task_id, attempt, at, kind, step, status, reason, metric, amount';
const WINDOW = "at >= now() - interval '7 days'";
async function write(pool, worker, input, receiptMatches) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    // Serialize only trace writers so no later sequence can commit ahead of an earlier one.
    await c.query("SELECT pg_advisory_xact_lock(hashtext('hub_observability_commit_order'))");
    const old=(await c.query('SELECT * FROM hub_observability_events WHERE worker=$1 AND id=$2',[worker,input.id])).rows[0];
    if (old) {
      const equal=['task_id','kind','step','status','reason','metric','receipt_id'].every(k=>old[k]===input[k]) &&
        (old.amount===null ? input.amount===null : old.amount===String(input.amount));
      if (!equal) throw deny(409);
      await c.query('COMMIT');
      return { seq:old.seq, duplicate:true };
    }
    const claim=(await c.query("SELECT attempt_count FROM hub_tasks WHERE task_id=$1 AND claimed_by=$2 AND status='claimed' AND lease_expires_at > clock_timestamp() FOR UPDATE",
      [input.task_id,worker])).rows[0];
    if (!claim || claim.attempt_count < 1) throw deny(403);
    if (input.kind==='usage' && !receiptMatches(worker,input.task_id,claim.attempt_count,input.receipt_id)) throw deny(403);
    const recent=(await c.query("SELECT count(*)::int AS day, count(*) FILTER (WHERE at > clock_timestamp()-interval '1 minute')::int AS minute FROM hub_observability_events WHERE worker=$1 AND at > clock_timestamp()-interval '1 day'",[worker])).rows[0];
    if (recent.minute >= 60 || recent.day >= 2400) throw deny(429);
    const r=await c.query(['INSERT INTO hub_observability_events(worker,id,task_id,attempt,kind,step,status,reason,metric,amount,receipt_id)',
      'VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING RETURNING seq::text'].join(' '),
      [worker,input.id,input.task_id,claim.attempt_count,input.kind,input.step,input.status,input.reason,input.metric,input.amount,input.receipt_id]);
    if (r.rowCount!==1) throw deny(409);
    await c.query("DELETE FROM hub_observability_events WHERE seq IN (SELECT seq FROM hub_observability_events WHERE at < clock_timestamp()-interval '7 days' ORDER BY at LIMIT 200)");
    await c.query('COMMIT');
    return {seq:r.rows[0].seq,duplicate:false};
  } catch(e) {
    await c.query('ROLLBACK').catch(()=>{});
    throw e;
  } finally { c.release(); }
}
async function readTail(pool, url, workers) {
  const {agent,task}=laneParams(url,['agent','task_id','after','limit'],workers);
  const s=url.searchParams;
  const after=s.get('after')??'0', limit=s.get('limit')??'50';
  if (!/^(0|[1-9][0-9]{0,18})$/.test(after) || BigInt(after)>9223372036854775807n ||
      !/^[1-9][0-9]{0,2}$/.test(limit) || Number(limit)>100) throw deny(400);
  const {rows}=await pool.query('SELECT '+EVENT_VIEW+' FROM hub_observability_events WHERE '+WINDOW+
    ' AND seq>$1::bigint AND ($2::text IS NULL OR worker=$2) AND ($3::text IS NULL OR task_id=$3) ORDER BY seq LIMIT $4',
    [after,agent,task,Number(limit)+1]);
  const events=rows.slice(0,Number(limit));
  return { events, next_after:events.at(-1)?.seq??after, more:rows.length>Number(limit), window_days:7 };
}
async function readStalls(pool,url,workers) {
  const {agent,task}=laneParams(url,['agent','task_id','seconds'],workers);
  const sec=url.searchParams.get('seconds')??'180';
  if (!/^[1-9][0-9]{1,3}$/.test(sec) || Number(sec)<30 || Number(sec)>3600) throw deny(400);
  const {rows}=await pool.query([
    'SELECT t.task_id, t.claimed_by AS worker, t.attempt_count AS attempt, e.at AS last_step_at, e.step, e.status, e.reason,',
    "CASE WHEN e.seq IS NULL THEN 'no_trace' WHEN e.status='blocked' THEN 'blocked'",
    "WHEN e.status='failed' THEN 'failed' WHEN e.at < now()-make_interval(secs => $3::int) THEN 'suspected_stall' ELSE 'progress_observed' END AS diagnostic,",
    'floor(extract(epoch FROM now()-coalesce(e.at,t.claimed_at)))::int AS seconds_since_step_or_claim',
    'FROM hub_tasks t LEFT JOIN LATERAL (SELECT seq,at,step,status,reason FROM hub_observability_events',
    "WHERE kind='step' AND task_id=t.task_id AND worker=t.claimed_by AND attempt=t.attempt_count AND "+WINDOW+' ORDER BY seq DESC LIMIT 1) e ON true',
    "WHERE t.status='claimed' AND t.lease_expires_at>now() AND ($1::text IS NULL OR t.claimed_by=$1)",
    'AND ($2::text IS NULL OR t.task_id=$2) ORDER BY t.claimed_at DESC, t.task_id LIMIT 101'
  ].join(' '),[agent,task,Number(sec)]);
  return { claims:rows.slice(0,100), truncated:rows.length>100, stall_after_seconds:Number(sec) };
}
async function readUsage(pool,url,workers) {
  const {agent,task}=laneParams(url,['agent','task_id'],workers);
  const {rows}=await pool.query([
    'SELECT worker, metric, count(*)::int AS observations, sum(amount)::text AS amount',
    "FROM hub_observability_events WHERE kind='usage' AND "+WINDOW,
    'AND ($1::text IS NULL OR worker=$1) AND ($2::text IS NULL OR task_id=$2) GROUP BY worker,metric',
    'UNION ALL SELECT worker, NULL, count(*)::int, NULL FROM (',
    'SELECT DISTINCT worker,task_id,attempt FROM hub_observability_events WHERE '+WINDOW+
      " AND kind='step' AND step='run' AND status IN ('ok','failed')",
    'AND ($1::text IS NULL OR worker=$1) AND ($2::text IS NULL OR task_id=$2)) observed GROUP BY worker'
  ].join(' '),[agent,task]);
  return { window_days:7, verification:'authenticated_receipt_linked_worker_report_not_provider_billing',
    agents:(agent?[agent]:workers).map(worker=>({worker,
      observed_finished_runs:rows.find(x=>x.worker===worker && x.metric===null)?.observations??null,
      metrics:Object.fromEntries(METRICS.map(m=>{const r=rows.find(x=>x.worker===worker&&x.metric===m);return [m,r?{amount:r.amount,observations:r.observations}:null];}))})) };
}

function create({ pool, ready, identify, send, readJson, env, workers, receiptMatches }) {
  return async function route(req,res,path,url) {
    if (!PATHS.has(path)) return false;
    const reply=(code,b)=>{send(res,code,b,HEADERS);return true;};
    if (env().HUB_OBSERVABILITY_ENABLED!=='true') return reply(404,{ok:false,error:'not found'});
    const post=req.method==='POST' && path==='/hub/observability/events';
    if (!post && req.method!=='GET') return reply(405,{ok:false,error:'method not allowed'});
    const worker=post?identify(req):null;
    const auth=post?(worker && workers.includes(worker)?200:401):authOwner(req,env());
    if (auth!==200) return reply(auth,{ok:false,error:auth===503?'observability unavailable':'unauthorized'});
    if (!ready() || !pool()) return reply(503,{ok:false,error:'observability unavailable'});
    try {
      const db=pool();
      if (post) {
        if (url.search) throw deny(400);
        if (!/^application\/json(?:;.*)?$/i.test(req.headers['content-type']||'')) throw deny(415);
        const event=eventOf(await readJson(req,2048));
        const saved=await write(db,worker,event,receiptMatches);
        return reply(saved.duplicate?200:201,{ok:true,...saved});
      }
      const result=path.endsWith('/events')?await readTail(db,url,workers):
        path.endsWith('/stalls')?await readStalls(db,url,workers):await readUsage(db,url,workers);
      return reply(200,{ok:true,...result});
    } catch(e) {
      const status=[400,403,409,413,415,429].includes(e.status)?e.status:
        [400,413].includes(e.code)?e.code:503;
      return reply(status,{ok:false,error:status===503?'observability unavailable':'observability request rejected'});
    }
  };
}

module.exports = { create, migrate, eventOf, authOwner };
