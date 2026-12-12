'use strict';
// Agent run tracing (detail layer beside heartbeats). Heartbeats stay the liveness signal; traces record WHAT each chief
// read, wrote, or stalled on, tied to task_id + lane, with timestamps.
//
// Storage ($0, no new paid accounts, no LangSmith):
//   1. Hub V2 Postgres (table agent_traces, created idempotently by hub.migrate) when the hub DB is connected, so traces
//      survive Render restarts and live beside hub_tasks / hub_heartbeats.
//   2. Local SQLite (node:sqlite; in-memory, or the file in TRACES_SQLITE_PATH) when DATABASE_URL is absent.
//   3. Pure in-memory store when node:sqlite is unavailable (Node < 22). Local/offline tests and dev runs need nothing external.
// Routes (mounted from server.js, never touching /hub/heartbeat or any heartbeat handler/table):
//   POST /hub/traces         worker Bearer (same identify() as /receipt) -> 401 / 400 / 201
//   GET  /hub/traces         read-only, filters chief|lane|task_id|run_id|step_type|status|limit (default 50, max 200)
//   GET  /hub/traces/stalls  read-only, recent stall/error steps per chief/task
const crypto = require('crypto');

const CHIEFS = Object.freeze(['dot', 'astra', 'grok', 'claude']);
const STEP_TYPES = Object.freeze(['read', 'write', 'stall', 'step', 'error']);
const STATUSES = Object.freeze(['ok', 'stalled', 'error']);
const LIMIT_DEFAULT = 50;
const LIMIT_MAX = 200;
const SUMMARY_MAX = 500;
const TARGET_MAX = 300;
const ID_MAX = 120;
const META_MAX_BYTES = 2048;
const HEADERS = { 'Cache-Control': 'no-store, private', 'X-Content-Type-Options': 'nosniff' };

// ---------------------------------------------------------------- lane + secret handling
let AGENTS = [];
let normAgent = () => null;
try { const q = require('./agentQueues'); AGENTS = q.AGENTS; normAgent = q.normAgent; } catch { /* lane keys still validate by shape */ }

// 1..99 or a lane key such as DOT_CHIEF / MASTER_GROK / GROK_AGENT_3 (aliases like CLAUDE resolve to the lane key).
function normLane(x) {
  if (typeof x === 'number') return Number.isInteger(x) && x >= 1 && x <= 99 ? { lane: String(x), lane_no: x } : null;
  if (typeof x !== 'string') return null;
  if (!/^[A-Za-z0-9 _.-]{1,40}$/.test(x.trim())) return null;
  const s = x.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (!s) return null;
  if (/^[0-9]{1,2}$/.test(s)) { const n = Number(s); return n >= 1 ? { lane: String(n), lane_no: n } : null; }
  const id = normAgent(s);
  if (id) { const a = AGENTS.find(v => v.id === id); return { lane: id, lane_no: a ? a.lane : null }; }
  return { lane: s, lane_no: null };
}

const SECRET_KEY = /token|secret|passw|authorization|api[_-]?key|private|credential|bearer|cookie|signature|webhook/i;
const SCRUBS = [
  [/Bearer\s+[A-Za-z0-9._~+\/=-]{8,}/gi, 'Bearer [redacted]'],
  [/\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/\S+/gi, '[redacted-url]'],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}/g, '[redacted]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[redacted]'],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, '[redacted]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '[redacted]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '[redacted-jwt]'],
  [/([?&](?:token|key|secret|password|sig|signature|access_token|api_key)=)[^&\s]+/gi, '$1[redacted]'],
];
function scrub(s, env) {
  let out = String(s);
  for (const [re, rep] of SCRUBS) out = out.replace(re, rep);
  const e = env || {};
  for (const [k, v] of Object.entries(e)) {
    if (typeof v === 'string' && v.length >= 12 && /^(TOKEN_|CHIEF_TASK_|.*SECRET|.*PASSWORD|DATABASE_URL|BLACK_LABEL_AI_)/.test(k) && out.includes(v)) out = out.split(v).join('[redacted]');
  }
  return out;
}
function cleanMeta(v, env, depth) {
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') return scrub(v.length > 200 ? v.slice(0, 200) + '…' : v, env);
  if (depth >= 3) return '[truncated]';
  if (Array.isArray(v)) return v.slice(0, 20).map(x => cleanMeta(x, env, depth + 1));
  if (typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).slice(0, 20)) out[k.slice(0, 40)] = SECRET_KEY.test(k) ? '[redacted]' : cleanMeta(v[k], env, depth + 1);
    return out;
  }
  return null;
}

// ---------------------------------------------------------------- validation
// Returns { errors } or { rec } (without id/created_at; the store stamps those).
function validate(body, ctx) {
  const env = (ctx && ctx.env) || {};
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  if (!b) return { errors: ['body must be a JSON object'] };
  const errors = [];
  const chief = typeof b.chief === 'string' ? b.chief.trim().toLowerCase() : '';
  if (!CHIEFS.includes(chief)) errors.push('chief must be ' + CHIEFS.join('|'));
  const laneRaw = b.lane !== undefined ? b.lane : undefined;
  const lane = laneRaw === undefined ? null : normLane(laneRaw);
  if (!lane) errors.push('lane required (number 1-99 or lane key such as MASTER_GROK)');
  const task_id = typeof b.task_id === 'string' ? b.task_id.trim() : '';
  if (!task_id || task_id.length > ID_MAX) errors.push('task_id required (non-empty string <=' + ID_MAX + ')');
  const step_type = typeof b.step_type === 'string' ? b.step_type.trim().toLowerCase() : '';
  if (!STEP_TYPES.includes(step_type)) errors.push('step_type must be ' + STEP_TYPES.join('|'));
  if (typeof b.summary !== 'string' || !b.summary.trim() || b.summary.length > SUMMARY_MAX) errors.push('summary required (string <=' + SUMMARY_MAX + ')');
  let run_id = null;
  if (b.run_id !== undefined && b.run_id !== null) { if (typeof b.run_id !== 'string' || !b.run_id.trim() || b.run_id.length > ID_MAX) errors.push('run_id must be a non-empty string <=' + ID_MAX); else run_id = b.run_id.trim(); }
  let target = null;
  if (b.target !== undefined && b.target !== null) { if (typeof b.target !== 'string' || b.target.length > TARGET_MAX) errors.push('target must be string <=' + TARGET_MAX); else target = b.target.trim() || null; }
  let agent = null;
  const agentRaw = b.agent !== undefined ? b.agent : b.worker;
  if (agentRaw !== undefined && agentRaw !== null) { if (typeof agentRaw !== 'string' || agentRaw.length > 80) errors.push('agent/worker must be string <=80'); else agent = agentRaw.trim() || null; }
  if (!agent && ctx && ctx.worker) agent = ctx.worker;
  let status = step_type === 'stall' ? 'stalled' : step_type === 'error' ? 'error' : 'ok';
  if (b.status !== undefined && b.status !== null) { const s = typeof b.status === 'string' ? b.status.trim().toLowerCase() : ''; if (!STATUSES.includes(s)) errors.push('status must be ' + STATUSES.join('|')); else status = s; }
  let duration_ms = null;
  if (b.duration_ms !== undefined && b.duration_ms !== null) { if (!Number.isInteger(b.duration_ms) || b.duration_ms < 0 || b.duration_ms > 2147483647) errors.push('duration_ms must be a non-negative integer'); else duration_ms = b.duration_ms; }
  let metadata = {};
  if (b.metadata !== undefined && b.metadata !== null) {
    if (typeof b.metadata !== 'object' || Array.isArray(b.metadata)) errors.push('metadata must be an object');
    else { metadata = cleanMeta(b.metadata, env, 0); if (Buffer.byteLength(JSON.stringify(metadata)) > META_MAX_BYTES) errors.push('metadata too large (max ' + META_MAX_BYTES + ' bytes after cleaning)'); }
  }
  if (errors.length) return { errors };
  return { rec: { chief, agent: agent ? scrub(agent, env) : null, lane: lane.lane, lane_no: lane.lane_no, task_id: scrub(task_id, env), run_id: run_id ? scrub(run_id, env) : null,
    step_type, summary: scrub(b.summary.trim(), env), target: target ? scrub(target, env) : null, status, duration_ms, metadata } };
}

// ---------------------------------------------------------------- query filter
function parseFilter(params) {
  const errors = []; const f = {};
  const get = k => { const v = params.get(k); return v === null ? null : v.trim(); };
  const chief = get('chief'); if (chief) { const c = chief.toLowerCase(); if (!CHIEFS.includes(c)) errors.push('chief must be ' + CHIEFS.join('|')); else f.chief = c; }
  const lane = get('lane'); if (lane) { const l = normLane(lane); if (!l) errors.push('invalid lane'); else f.lane = l; }
  const task = get('task_id'); if (task) f.task_id = task.slice(0, ID_MAX);
  const run = get('run_id'); if (run) f.run_id = run.slice(0, ID_MAX);
  const st = get('step_type'); if (st) { const s = st.toLowerCase(); if (!STEP_TYPES.includes(s)) errors.push('step_type must be ' + STEP_TYPES.join('|')); else f.step_type = [s]; }
  const status = get('status'); if (status) { const s = status.toLowerCase(); if (!STATUSES.includes(s)) errors.push('status must be ' + STATUSES.join('|')); else f.status = s; }
  const lim = params.get('limit');
  let limit = LIMIT_DEFAULT;
  if (lim !== null && lim !== '') { const n = parseInt(lim, 10); if (!Number.isFinite(n) || n < 1) errors.push('limit must be a positive integer'); else limit = Math.min(n, LIMIT_MAX); }
  return { errors, filter: f, limit };
}

const COLS = 'seq, id, chief, agent, lane, lane_no, task_id, run_id, step_type, summary, target, status, duration_ms, metadata, created_at';
function publicRow(r) {
  let md = r.metadata;
  if (typeof md === 'string') { try { md = JSON.parse(md); } catch { md = {}; } }
  return { id: String(r.id), chief: r.chief, agent: r.agent == null ? null : r.agent, lane: r.lane, lane_no: r.lane_no == null ? null : Number(r.lane_no), task_id: r.task_id,
    run_id: r.run_id == null ? null : r.run_id, step_type: r.step_type, summary: r.summary, target: r.target == null ? null : r.target, status: r.status,
    duration_ms: r.duration_ms == null ? null : Number(r.duration_ms), metadata: md || {}, created_at: new Date(r.created_at).toISOString() };
}
const newId = () => 'trc_' + crypto.randomBytes(9).toString('hex');

// Shared WHERE builder for SQL stores. ph(i) -> placeholder text for the i-th (1-based) parameter.
function whereSql(f, ph) {
  const w = []; const p = [];
  const add = (sql, v) => { p.push(v); w.push(sql.replace('?', ph(p.length))); };
  if (f.chief) add('chief = ?', f.chief);
  if (f.lane) { if (f.lane.lane_no != null) add('lane_no = ?', f.lane.lane_no); else add('lane = ?', f.lane.lane); }
  if (f.task_id) add('task_id = ?', f.task_id);
  if (f.run_id) add('run_id = ?', f.run_id);
  if (f.status) add('status = ?', f.status);
  if (f.step_type) { const ph2 = f.step_type.map(v => { p.push(v); return ph(p.length); }); w.push('step_type IN (' + ph2.join(',') + ')'); }
  return { where: w.length ? ' WHERE ' + w.join(' AND ') : '', params: p };
}
function summarize(rowsByChief, stalls) {
  const by_chief = {}; let total = 0;
  for (const [c, n] of rowsByChief) { by_chief[c] = Number(n); total += Number(n); }
  return { total, stalls: Number(stalls), by_chief };
}

// ---------------------------------------------------------------- stores
const SCHEMA_PG = [
  "CREATE TABLE IF NOT EXISTS agent_traces (seq BIGSERIAL, id text PRIMARY KEY, chief text NOT NULL CHECK (chief IN ('dot','astra','grok','claude')), agent text, lane text NOT NULL, lane_no smallint, " +
  "task_id text NOT NULL CHECK (length(task_id) BETWEEN 1 AND 120), run_id text, step_type text NOT NULL CHECK (step_type IN ('read','write','stall','step','error')), summary text NOT NULL CHECK (length(summary) BETWEEN 1 AND 500), " +
  "target text, status text NOT NULL CHECK (status IN ('ok','stalled','error')), duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0), metadata jsonb NOT NULL DEFAULT '{}'::jsonb, created_at timestamptz NOT NULL DEFAULT now())",
  'CREATE INDEX IF NOT EXISTS agent_traces_task_created ON agent_traces (task_id, created_at DESC)',
  'CREATE INDEX IF NOT EXISTS agent_traces_chief_created ON agent_traces (chief, created_at DESC)',
  'CREATE INDEX IF NOT EXISTS agent_traces_lane_created ON agent_traces (lane, created_at DESC)',
  'CREATE INDEX IF NOT EXISTS agent_traces_laneno_created ON agent_traces (lane_no, created_at DESC)',
  'CREATE INDEX IF NOT EXISTS agent_traces_run ON agent_traces (run_id) WHERE run_id IS NOT NULL',
];
const migrateState = { ok: null, error: null };
// Idempotent. Called from hub.migrate() with the migration client. Never throws: a tracing-table problem must not take the hub down.
async function migrate(c) {
  try { for (const sql of SCHEMA_PG) await c.query(sql); migrateState.ok = true; migrateState.error = null; }
  catch (e) { migrateState.ok = false; migrateState.error = String(e && e.message || e).replace(/postgres(ql)?:\/\/\S+/gi, '[redacted]').slice(0, 200); }
  return migrateState;
}

function pgStore(pool) {
  return {
    kind: 'postgres',
    async insert(r) {
      const { rows } = await pool.query('INSERT INTO agent_traces (id, chief, agent, lane, lane_no, task_id, run_id, step_type, summary, target, status, duration_ms, metadata) ' +
        'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb) RETURNING ' + COLS,
        [newId(), r.chief, r.agent, r.lane, r.lane_no, r.task_id, r.run_id, r.step_type, r.summary, r.target, r.status, r.duration_ms, JSON.stringify(r.metadata || {})]);
      return publicRow(rows[0]);
    },
    async query(f, limit) {
      const { where, params } = whereSql(f, i => '$' + i);
      const rows = (await pool.query('SELECT ' + COLS + ' FROM agent_traces' + where + ' ORDER BY created_at DESC, seq DESC LIMIT ' + (Number(limit) | 0), params)).rows;
      const agg = (await pool.query('SELECT chief, count(*)::int AS n, count(*) FILTER (WHERE step_type = \'stall\')::int AS s FROM agent_traces' + where + ' GROUP BY chief', params)).rows;
      return { rows: rows.map(publicRow), summary: summarize(agg.map(a => [a.chief, a.n]), agg.reduce((t, a) => t + a.s, 0)) };
    },
  };
}

function sqliteStore(path) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path || ':memory:');
  db.exec('CREATE TABLE IF NOT EXISTS agent_traces (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, chief TEXT NOT NULL, agent TEXT, lane TEXT NOT NULL, lane_no INTEGER, task_id TEXT NOT NULL, run_id TEXT, ' +
    'step_type TEXT NOT NULL, summary TEXT NOT NULL, target TEXT, status TEXT NOT NULL, duration_ms INTEGER, metadata TEXT NOT NULL DEFAULT \'{}\', created_at TEXT NOT NULL);' +
    'CREATE INDEX IF NOT EXISTS agent_traces_task_created ON agent_traces (task_id, created_at DESC);CREATE INDEX IF NOT EXISTS agent_traces_chief_created ON agent_traces (chief, created_at DESC);' +
    'CREATE INDEX IF NOT EXISTS agent_traces_lane_created ON agent_traces (lane, created_at DESC);');
  const ins = db.prepare('INSERT INTO agent_traces (id, chief, agent, lane, lane_no, task_id, run_id, step_type, summary, target, status, duration_ms, metadata, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  return {
    kind: 'sqlite',
    async insert(r) {
      const id = newId(); const at = new Date().toISOString();
      ins.run(id, r.chief, r.agent, r.lane, r.lane_no, r.task_id, r.run_id, r.step_type, r.summary, r.target, r.status, r.duration_ms, JSON.stringify(r.metadata || {}), at);
      return publicRow(Object.assign({ id, created_at: at }, r));
    },
    async query(f, limit) {
      const { where, params } = whereSql(f, () => '?');
      const rows = db.prepare('SELECT ' + COLS + ' FROM agent_traces' + where + ' ORDER BY created_at DESC, seq DESC LIMIT ' + (Number(limit) | 0)).all(...params);
      const agg = db.prepare('SELECT chief, count(*) AS n, sum(CASE WHEN step_type = \'stall\' THEN 1 ELSE 0 END) AS s FROM agent_traces' + where + ' GROUP BY chief').all(...params);
      return { rows: rows.map(publicRow), summary: summarize(agg.map(a => [a.chief, a.n]), agg.reduce((t, a) => t + Number(a.s || 0), 0)) };
    },
  };
}

const MEMORY_CAP = 5000;
function memoryStore() {
  const all = []; // oldest first
  return {
    kind: 'memory',
    async insert(r) {
      const row = Object.assign({ id: newId(), created_at: new Date().toISOString() }, r);
      all.push(row); if (all.length > MEMORY_CAP) all.shift();
      return publicRow(row);
    },
    async query(f, limit) {
      const m = all.filter(r => (!f.chief || r.chief === f.chief) && (!f.lane || (f.lane.lane_no != null ? r.lane_no === f.lane.lane_no : r.lane === f.lane.lane)) && (!f.task_id || r.task_id === f.task_id) &&
        (!f.run_id || r.run_id === f.run_id) && (!f.status || r.status === f.status) && (!f.step_type || f.step_type.includes(r.step_type)));
      const counts = new Map(); let stalls = 0;
      for (const r of m) { counts.set(r.chief, (counts.get(r.chief) || 0) + 1); if (r.step_type === 'stall') stalls++; }
      const rows = m.slice().reverse().slice(0, limit).map(publicRow); // later insert == newer (ties keep insertion order)
      return { rows, summary: summarize([...counts], stalls) };
    },
  };
}

// opts: { getPool: () => pool|null, isConnected: () => bool, env, sqlitePath, forceStore: 'memory'|'sqlite' }
function create(opts) {
  const o = opts || {};
  const env = o.env || process.env;
  let fallback = null; let pgCache = null;
  function fallbackStore() {
    if (fallback) return fallback;
    if (o.forceStore !== 'memory') { try { fallback = sqliteStore(o.sqlitePath || env.TRACES_SQLITE_PATH || null); } catch { fallback = null; } }
    if (!fallback) fallback = memoryStore();
    return fallback;
  }
  function store() {
    const pool = o.getPool ? o.getPool() : null;
    if (pool && (!o.isConnected || o.isConnected()) && migrateState.ok !== false && !o.forceStore) {
      if (!pgCache || pgCache.pool !== pool) pgCache = { pool, store: pgStore(pool) };
      return pgCache.store;
    }
    return fallbackStore();
  }
  async function stalls(f, limit) {
    const fl = Object.assign({}, f, { step_type: ['stall', 'error'] });
    const { rows, summary } = await store().query(fl, limit);
    const groups = new Map();
    for (const r of rows) {
      const k = r.chief + '|' + r.task_id;
      const g = groups.get(k) || { chief: r.chief, task_id: r.task_id, lane: r.lane, count: 0, stalls: 0, errors: 0, latest_at: r.created_at, latest_summary: r.summary, latest_step_type: r.step_type };
      g.count++; if (r.step_type === 'stall') g.stalls++; else g.errors++;
      groups.set(k, g);
    }
    return { rows, summary, per_task: [...groups.values()] };
  }
  // Returns true when the path belongs to tracing.
  async function route({ req, res, path, url, identify, send, readJson, CORS }) {
    if (path !== '/hub/traces' && path !== '/hub/traces/stalls') return false;
    const hdr = Object.assign({}, HEADERS, CORS || {});
    const reply = (code, body) => { send(res, code, body, hdr); return true; };
    if (path === '/hub/traces' && req.method === 'POST') {
      const worker = identify(req);
      if (!worker) return reply(401, { ok: false, error: 'missing or invalid bearer token' });
      const body = await readJson(req);
      const v = validate(body, { env, worker });
      if (v.errors) return reply(400, { ok: false, error: 'validation failed', details: v.errors });
      const s = store();
      try { const trace = await s.insert(v.rec); return reply(201, { ok: true, trace, storage: s.kind }); }
      catch { return reply(503, { ok: false, error: 'trace store unavailable' }); }
    }
    if (req.method !== 'GET') return reply(405, { ok: false, error: 'method not allowed' });
    const { errors, filter, limit } = parseFilter(url.searchParams);
    if (errors.length) return reply(400, { ok: false, error: 'invalid query', details: errors });
    const s = store();
    try {
      if (path === '/hub/traces/stalls') { const out = await stalls(filter, limit); return reply(200, { ok: true, storage: s.kind, limit, summary: out.summary, per_task: out.per_task, traces: out.rows }); }
      const out = await s.query(filter, limit);
      return reply(200, { ok: true, storage: s.kind, limit, summary: out.summary, traces: out.rows });
    } catch { return reply(503, { ok: false, error: 'trace store unavailable' }); }
  }
  return { route, store, validate: b => validate(b, { env }), insert: async rec => store().insert(rec), query: (f, l) => store().query(f, l || LIMIT_DEFAULT), stalls };
}

module.exports = { CHIEFS, STEP_TYPES, STATUSES, LIMIT_DEFAULT, LIMIT_MAX, SUMMARY_MAX, SCHEMA_PG, migrate, migrateState, validate, parseFilter, normLane, scrub, create, pgStore, sqliteStore, memoryStore };
