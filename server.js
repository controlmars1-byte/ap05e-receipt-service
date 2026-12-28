'use strict';
// AP-05E receipt service. Zero dependencies. Tokens come ONLY from environment variables.
const http = require('http');
const crypto = require('crypto');

const SERVICE = 'ap05e-receipt-service';
const WORKERS = ['GROK_AGENT_3', 'DOT_CHIEF', 'DOT_TWO', 'DOT_TWO_THREE', 'DOT_THREE', 'GEMINI', 'ASTRA', 'GROK_BUILD', 'GROK_AGENT_6', 'MASTER_GROK', 'QUINN', 'GROK_BOT_1', 'GROK_BOT_2', 'GROK_BOT_3'];
const ACTIONS = ['clock-on', 'heartbeat', 'clock-off'];
const MAX_BODY = 16 * 1024;
const MAX_RECEIPTS = 500;
const MAX_SKEW_MS = 5 * 60 * 1000;
const EMERGENCY_PREFIX = 'AP-05E';
// Receipt state is in memory, so a redeploy/restart forgets clock-ons. Within this window after process start,
// an authenticated heartbeat for a run this process has never seen re-attaches the run (marked resumed:true)
// instead of 409, so long-running loops (e.g. Master Grok's 3-min cycle) survive a deploy. Auth is unchanged.
const RESUME_WINDOW_MS = parseInt(process.env.RESUME_WINDOW_MS, 10) || 10 * 60 * 1000;
const STARTED_AT = Date.now();
const hub = require('./hub');
const { presence: chiefPresence } = require('./chiefPresence');
const githubReader = require('./githubReader');
const startAgents = require('./startAgents');
const agentTraces = require('./agentTraces');
const tracesCtl = agentTraces.create({ getPool: () => hub._pool(), isConnected: () => hub.publicDb().connected, env: process.env });
const startAgentsCtl = startAgents.create({ env: () => process.env, presence: chiefPresence });
const START_AGENTS_PATH = '/hub/start-agents';
const miraFeed = require('./miraFeed').create(); // Mira workforce feed (preview): bridge-only POST, public read-only GET + live stream

const receipts = [];            // newest last
const runs = new Map();         // key worker|task -> { attempt, run_id, state: 'on'|'off', keys:Set }
const latestByWorker = {};      // worker -> last receipt (public-safe subset)

function tokenFor(worker) { const t = process.env['TOKEN_' + worker]; return t && t.length >= 16 ? t : null; }
function safeEq(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
// Returns the worker identity that owns the presented token, or null.
function identify(req) {
  const h = req.headers['authorization'] || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (!m) return null;
  let found = null;
  for (const w of WORKERS) { const t = tokenFor(w); if (t && safeEq(m[1].trim(), t)) { if (found) return null; found = w; } }
  return found;
}
function normWorker(x) { return String(x || '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, ''); }

function send(res, code, obj, extra) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) }, extra || {}));
  res.end(body);
}
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Authorization, Content-Type' };

function readJson(req, maxBody) {
  const limit = maxBody || MAX_BODY;
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(Object.assign(new Error('body too large'), { code: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(Object.assign(new Error('invalid JSON'), { code: 400 })); } });
    req.on('error', reject);
  });
}

function handleReceipt(res, id, body, forceFast) {
  if (!id) return send(res, 401, { ok: false, error: 'missing or invalid bearer token' });
  const errs = [];
  const worker = normWorker(body.worker);
  if (!worker) errs.push('worker required');
  if (!ACTIONS.includes(body.action)) errs.push('action must be clock-on|heartbeat|clock-off');
  for (const f of ['task', 'lane', 'run_id']) if (typeof body[f] !== 'string' || !body[f].trim() || body[f].length > 120) errs.push(f + ' required (string <=120)');
  if (!Number.isInteger(body.attempt) || body.attempt < 1 || body.attempt > 1000) errs.push('attempt must be integer >=1');
  if (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 500)) errs.push('note must be string <=500');
  if (body.ts !== undefined && !Number.isFinite(Date.parse(body.ts))) errs.push('ts must be ISO time');
  if (errs.length) return send(res, 400, { ok: false, error: 'validation failed', details: errs });
  if (worker !== id) return send(res, 403, { ok: false, error: 'token does not belong to claimed worker' });

  const fast = forceFast || body.fast_path === true;
  const task = body.task.trim();
  if (fast && !task.toUpperCase().startsWith(EMERGENCY_PREFIX)) return send(res, 400, { ok: false, error: 'fast_path only for ' + EMERGENCY_PREFIX + '-prefixed tasks' });
  if (body.ts && Math.abs(Date.now() - Date.parse(body.ts)) > MAX_SKEW_MS) return send(res, 409, { ok: false, error: 'stale receipt (ts outside 5 min window)' });

  const key = worker + '|' + task;
  const run = runs.get(key);
  const dupKey = [body.action, body.run_id, body.attempt].join('|');
  if (run) {
    if (body.attempt < run.attempt) return send(res, 409, { ok: false, error: 'stale receipt (older attempt)' });
    if (body.attempt === run.attempt && run.run_id === body.run_id && run.keys.has(dupKey) && body.action !== 'heartbeat') return send(res, 409, { ok: false, error: 'duplicate receipt' });
  }
  let cur = run;
  let resumed = false;
  if (!cur && body.action === 'heartbeat' && Date.now() - STARTED_AT < RESUME_WINDOW_MS) {
    cur = { attempt: body.attempt, run_id: body.run_id, state: 'on', keys: new Set() };
    runs.set(key, cur); resumed = true;
  }
  if (body.action === 'clock-on') {
    if (cur && cur.state === 'on' && body.attempt === cur.attempt && body.run_id === cur.run_id) return send(res, 409, { ok: false, error: 'duplicate receipt' });
    cur = { attempt: body.attempt, run_id: body.run_id, state: 'on', keys: new Set() };
    runs.set(key, cur);
  } else {
    if (!cur || cur.run_id !== body.run_id || cur.attempt !== body.attempt) return send(res, 409, { ok: false, error: 'no matching clock-on for this worker/task/run_id/attempt' });
    if (cur.state !== 'on') return send(res, 409, { ok: false, error: 'stale receipt (run already clocked off)' });
    if (body.action === 'clock-off') cur.state = 'off';
  }
  cur.keys.add(dupKey);

  const rec = {
    receipt_id: 'rcpt_' + crypto.randomBytes(8).toString('hex'),
    worker, action: body.action, task, lane: body.lane.trim(), run_id: body.run_id, attempt: body.attempt,
    note: body.note || '', fast_path: fast, accepted_at: new Date().toISOString()
  };
  if (resumed) rec.resumed = true;
  if (body.action === 'heartbeat') chiefPresence.accept(id, worker);
  if (body.action === 'clock-off') chiefPresence.clear(worker);
  receipts.push(rec); if (receipts.length > MAX_RECEIPTS) receipts.shift();
  latestByWorker[worker] = { task: rec.task, lane: rec.lane, action: rec.action, receipt_id: rec.receipt_id, accepted_at: rec.accepted_at, fast_path: rec.fast_path };
  return send(res, 200, { ok: true, receipt_id: rec.receipt_id, worker, action: rec.action, task, fast_path: fast, accepted_at: rec.accepted_at, ...(resumed ? { resumed: true } : {}) });
}

const hubRoute = hub.makeRouter({ identify, send, readJson, CORS, WORKERS });
const exactDesk = require('./exact-desk-router.cjs').createExactDeskHandler();
const publicTvDesk = require('./tv-router.cjs').createPublicTvHandler({
  enabled: process.env.ROBOT_DESK_TV_MODE === 'public-demo',
  fixtureFile: '/etc/secrets/robot-desk-tv.html',
  fixtureSha256: process.env.ROBOT_DESK_TV_SHA256
});
const GITHUB_COUNTS_PATH = '/hub/github-reader/counts';
const DESK_SUMMARY_PATH = '/hub/desk-summary';
const deskSummary = require('./deskSummary');
const GITHUB_COUNTS_HEADERS = { 'Cache-Control': 'no-store, private', 'Vary': 'Authorization', 'X-Content-Type-Options': 'nosniff' };
// Test hook only. Production leaves fetch null so the reader uses global fetch. Never a token.
const githubReaderRuntime = { fetch: null };

const OWNER_TOKEN_MIN_LENGTH = 32;
function ownerToken(env) {
  const source = env || process.env;
  const token = source === process.env ? process.env.CHIEF_TASK_OWNER_TOKEN : source.CHIEF_TASK_OWNER_TOKEN;
  if (typeof token !== 'string' || /\s/.test(token) || token.length < OWNER_TOKEN_MIN_LENGTH) return '';
  const githubToken = source === process.env ? process.env.BLACK_LABEL_AI_github_readonly_token : source.BLACK_LABEL_AI_github_readonly_token;
  if (typeof githubToken === 'string' && githubToken.length > 0 && safeEq(githubToken, token)) return '';
  for (const [key, value] of Object.entries(source)) {
    if (typeof value !== 'string' || value.length === 0) continue;
    if ((key.startsWith('TOKEN_') || key.startsWith('CHIEF_TASK_SYNC_TOKEN_')) && safeEq(value, token)) return '';
  }
  return token;
}

// Owner bearer only. A matching GitHub read token, CHIEF_TASK_SYNC_TOKEN_*, or worker TOKEN_* is refused.
// The count check still runs while the feed flag is false; syncEnabled reports that flag, it does not change it.
function authorizeOwner(req, env) {
  const token = ownerToken(env);
  if (!token) return 'unconfigured';
  const match = /^Bearer ([^\s]+)$/i.exec((req.headers && req.headers.authorization) || '');
  if (!match || !safeEq(match[1], token)) return 'denied';
  return 'ok';
}

function finiteCount(row) {
  if (!row) return null;
  const out = {};
  for (const key of ['items', 'populated', 'template', 'empty']) {
    if (!Number.isInteger(row[key]) || row[key] < 0) return null;
    out[key] = row[key];
  }
  return out;
}

function publicGithubCounts(body) {
  if (!body || body.repo !== githubReader.REPO || body.branch !== 'main' || !/^[0-9a-f]{40}$/.test(body.commit || '')) return null;
  const counts = {};
  for (const chief of githubReader.CHIEFS) {
    const row = finiteCount(body.counts && body.counts[chief]);
    if (!row) return null;
    counts[chief] = row;
  }
  const total = finiteCount(body.counts && body.counts.total);
  if (!total) return null;
  counts.total = total;
  return { ok: true, repo: body.repo, branch: 'main', commit: body.commit, readOnly: true, syncEnabled: githubReader.feedSyncEnabled(process.env), counts };
}

async function handleGithubChiefCounts(req, res) {
  const gate = authorizeOwner(req, process.env);
  if (gate === 'unconfigured') return send(res, 503, { ok: false, error: 'owner credential not configured' }, GITHUB_COUNTS_HEADERS);
  if (gate !== 'ok') return send(res, 401, { ok: false, error: 'unauthorized' }, GITHUB_COUNTS_HEADERS);
  if (req.method !== 'GET') return send(res, 405, { ok: false, error: 'method not allowed' }, GITHUB_COUNTS_HEADERS);
  try {
    const raw = await githubReader.readChiefCounts({ env: process.env, fetch: githubReaderRuntime.fetch || undefined });
    const body = publicGithubCounts(raw);
    if (!body) return send(res, 502, { ok: false, error: 'github contents read failed' }, GITHUB_COUNTS_HEADERS);
    return send(res, 200, body, GITHUB_COUNTS_HEADERS);
  } catch (err) {
    const missing = err && err.code === 'missing_token';
    return send(res, missing ? 503 : 502, { ok: false, error: missing ? 'github reader credential missing' : 'github contents read failed' }, GITHUB_COUNTS_HEADERS);
  }
}

async function handleStartAgents(req, res) {
  if (req.method === 'GET') return send(res, 200, Object.assign({ ok: true }, startAgentsCtl.state()), startAgents.HEADERS);
  if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method not allowed' }, startAgents.HEADERS);
  const out = await startAgentsCtl.trigger();
  return send(res, out.code, out.body, startAgents.HEADERS);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const path = url.pathname.replace(/\/+$/, '') || '/';
  try {
    if (path === '/hub/lolnba/message-speed') return require('./lolnba-message-speed').route({
      req,res,send,authorizeOwner,getPool:()=>hub.publicDb().connected ? hub._pool() : null,readJson,
      enabled:process.env.LOLNBA_ENABLE_MESSAGE_SPEED === 'true'
    });
    if (path === DESK_SUMMARY_PATH) {
      const out = await deskSummary.readOwnerDesk(req, {
        authorizeOwner: request => authorizeOwner(request, process.env),
        readSnapshot: () => hub.publicDb().connected && hub.publicDb().migrated
          ? deskSummary.readSnapshot(hub._pool(), process.env.RENDER_GIT_COMMIT)
          : null,
        threshold: agent => hub.laneRules.heartbeatThreshold(agent, hub.RULES.GREEN_WITHIN_SECONDS)
      });
      return send(res, out.status, out.body, out.headers);
    }
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
    if (req.method === 'GET' && path === '/health') return send(res, 200, { ok: true, service: SERVICE, ts: new Date().toISOString() }, CORS);
    if (req.method === 'GET' && path === '/status') {
      const workers = {}; for (const w of WORKERS) if (latestByWorker[w]) workers[w] = latestByWorker[w];
      return send(res, 200, { ok: true, service: SERVICE, ts: new Date().toISOString(), workers }, CORS);
    }
    if (req.method === 'GET' && path === '/receipts') {
      if (!identify(req)) return send(res, 401, { ok: false, error: 'missing or invalid bearer token' }, CORS);
      const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit'), 10) || 100, 1), MAX_RECEIPTS);
      return send(res, 200, { ok: true, receipts: receipts.slice(-limit).reverse() }, CORS);
    }
    if (path === GITHUB_COUNTS_PATH) return handleGithubChiefCounts(req, res);
    if (req.method === 'POST' && (path === START_AGENTS_PATH || path === '/hub/chief-of-staff' ||
        path === '/hub/autopilot' || path.startsWith('/hub/autopilot/'))) {
      const gate = authorizeOwner(req);
      if (gate !== 'ok') return send(res, gate === 'unconfigured' ? 503 : 401,
        { ok: false, error: 'Owner authorization required' });
    }
    if (path === START_AGENTS_PATH) return handleStartAgents(req, res);
    if (path.startsWith('/hub/mira-feed') && await miraFeed.route({ req, res, path, send, readJson, CORS })) return;
    if (await tracesCtl.route({ req, res, path, url, identify, send, readJson, CORS })) return;
    if (exactDesk(req, res, path, url)) return;
    if (publicTvDesk(req, res, path, url)) return;
    if (await hubRoute(req, res, path, url)) return;
    if (req.method === 'POST' && (path === '/receipt' || path === '/receipt/emergency')) {
      const id = identify(req);
      if (!id) return send(res, 401, { ok: false, error: 'missing or invalid bearer token' });
      const body = await readJson(req);
      return handleReceipt(res, id, body && typeof body === 'object' ? body : {}, path === '/receipt/emergency');
    }
    return send(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    return send(res, e.code === 413 || e.code === 400 ? e.code : 500, { ok: false, error: e.code ? e.message : 'internal error' });
  }
});

if (require.main === module) {
  const port = process.env.PORT || 10000;
  server.listen(port, '0.0.0.0', () => console.log(SERVICE + ' listening on ' + port + ' (workers with tokens: ' + WORKERS.filter(tokenFor).length + ')'));
  require('./rollingQueue').startIdleLoop(); // universal 30s idle loop (CHIEF_IDLE_POLL_MS) for dot/grok/astra
  require('./autopilot').startWatchdog(); // 2-minute chief watchdog, checked every 30s
  require('./rollingQueue').startBackgroundSync(); // self-running chief board clock sync (60s), alongside the GitHub push webhook
  hub.init(process.env.DATABASE_URL).then(async d => { try { const w = await require('./autopilot').loadDb(() => hub._pool()); console.log('watchdog state from database: ' + JSON.stringify(w)); } catch (_) {} return d; }).then(d => console.log('hub v2 postgres: configured=' + d.configured + ' connected=' + d.connected + ' migrated=' + d.migrated + (d.error ? ' error=' + d.error : '')));
}
module.exports = { server, hub, miraFeed, WORKERS, githubReaderRuntime, GITHUB_COUNTS_PATH, ownerToken };
