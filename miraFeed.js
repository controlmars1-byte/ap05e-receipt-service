'use strict';
// Mira workforce feed (preview). A local bridge on the owner's PC reads Mira's documented, scriptable CLI
// (`mirasim ui-cli usage|sessions|relay|schedule`) plus the space's own task records, reduces them to an
// allowlisted, non-private snapshot, and pushes it here with its OWN bearer token (TOKEN_MIRA_BRIDGE).
// The hub never talks to Mira, never stores message text, and never invents activity: a snapshot older than
// STALE_MS turns every indicator to "unknown" (grey) until a fresh one arrives.
const crypto = require('crypto');

const STALE_MS = Math.max(30000, parseInt(process.env.MIRA_FEED_STALE_MS, 10) || 180000);
const MAX_SKEW_MS = 5 * 60 * 1000;
const MAX_BODY = 64 * 1024;
const MAX_EVENTS = 200;
const MAX_STREAMS = 50;
const KEEPALIVE_MS = 25000;
const BRIDGE_TOKEN_MIN = 32;

const INDICATORS = ['working', 'available', 'approval', 'usage_reset', 'blocked', 'unknown', 'review', 'done'];
const STATES = INDICATORS;
const ENGINES = ['claude', 'codex', 'grok', 'gemini', 'kimi', 'qwen', 'antigravity', 'opencode', 'pi', 'zcode', 'dsh', 'minimax', 'other'];
const FUNDING = ['mira_credit', 'space_credit', 'own_account', 'default', 'unknown'];
const USAGE_STATUS = ['allowed', 'warning', 'limit_reached', 'unknown'];
const BLOCKERS = {
  approval: 'Report delivered; waiting for Mars Control to confirm',
  usage_reset: 'Agent allowance used up; waiting for the reset',
  blocked: 'Stopped before delivering a report',
};

const ID = /^[a-z0-9][a-z0-9_.:-]{0,63}$/i;
function str(v, max) { return typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : null; }
function iso(v) { if (v == null) return null; const t = Date.parse(v); return Number.isFinite(t) ? new Date(t).toISOString() : null; }
function pct(v) { const n = Number(v); return v == null || !Number.isFinite(n) ? null : Math.max(0, Math.min(100, Math.round(n * 10) / 10)); }
function num(v) { const n = Number(v); return v == null || !Number.isFinite(n) || n < 0 ? null : Math.round(n * 100) / 100; }
function oneOf(v, list, dflt) { return list.includes(v) ? v : dflt; }
function id(v) { return typeof v === 'string' && ID.test(v) ? v : null; }

// Allowlist every field. Anything not named here (prompts, message text, session keys, tokens) is dropped.
function sanitize(body) {
  const errs = [];
  if (!body || typeof body !== 'object') return { errs: ['body must be an object'] };
  const seq = Number(body.seq);
  if (!Number.isSafeInteger(seq) || seq < 1) errs.push('seq must be a positive integer');
  const captured = iso(body.captured_at);
  if (!captured) errs.push('captured_at must be ISO time');
  const workers = (Array.isArray(body.workers) ? body.workers : []).slice(0, 40).map(w => ({
    id: id(w && w.id), name: str(w && w.name, 60), engine: oneOf(w && w.engine, ENGINES, 'other'),
    model: str(w && w.model, 60) || null, funding: oneOf(w && w.funding, FUNDING, 'unknown'),
    indicator: oneOf(w && w.indicator, INDICATORS, 'unknown'), enabled: !(w && w.enabled === false),
  })).filter(w => w.id && w.name);
  const workerIds = new Set(workers.map(w => w.id));
  const assignments = (Array.isArray(body.assignments) ? body.assignments : []).slice(0, 80).map(a => {
    const state = oneOf(a && a.state, STATES, 'unknown');
    return {
      id: id(a && a.id), worker_id: id(a && a.worker_id), title: str(a && a.title, 120), project: str(a && a.project, 80) || 'Unknown',
      model: str(a && a.model, 60) || null, state, started_at: iso(a && a.started_at), updated_at: iso(a && a.updated_at),
      completed_at: iso(a && a.completed_at), blocker: BLOCKERS[state] || null,
    };
  }).filter(a => a.id && a.title && workerIds.has(a.worker_id));
  const usage = (Array.isArray(body.usage) ? body.usage : []).slice(0, 20).map(u => ({
    engine: oneOf(u && u.engine, ENGINES, 'other'), plan: str(u && u.plan, 40) || null,
    status: oneOf(u && u.status, USAGE_STATUS, 'unknown'), checked_at: iso(u && u.checked_at),
    windows: (Array.isArray(u && u.windows) ? u.windows : []).slice(0, 4).map(x => ({
      label: str(x && x.label, 8) || '?', remaining_pct: pct(x && x.remaining_pct), reset_at: iso(x && x.reset_at),
      status: oneOf(x && x.status, USAGE_STATUS, 'unknown'),
    })),
  }));
  const c = body.credits && typeof body.credits === 'object' ? body.credits : null;
  const credits = c ? { remaining_pct: pct(c.remaining_pct), used: num(c.used), budget: num(c.budget), window: str(c.window, 8) || null, reset_at: iso(c.reset_at), checked_at: iso(c.checked_at) } : null;
  const schedules = (Array.isArray(body.schedules) ? body.schedules : []).slice(0, 20).map(s => ({ title: str(s && s.title, 80), next_run_at: iso(s && s.next_run_at), enabled: !(s && s.enabled === false) })).filter(s => s.title);
  return { errs, snap: { seq, captured_at: captured, workers, assignments, usage, credits, schedules } };
}

function contentHash(s) {
  const { seq, captured_at, ...rest } = s; // eslint-disable-line no-unused-vars
  // Exclude per-capture timestamps so an idle workforce does not look like change.
  const stable = JSON.stringify(rest, (k, v) => (k === 'checked_at' ? undefined : v));
  return crypto.createHash('sha256').update(stable).digest('hex');
}

// Compare two snapshots and describe what changed, in owner-readable words. No text from conversations.
function diffEvents(prev, next, at) {
  const ev = [];
  const name = wid => (next.workers.find(w => w.id === wid) || (prev && prev.workers.find(w => w.id === wid)) || {}).name || wid;
  const before = new Map((prev ? prev.assignments : []).map(a => [a.id, a]));
  for (const a of next.assignments) {
    const p = before.get(a.id);
    if (!p) { if (prev) ev.push({ at, kind: 'assigned', worker: name(a.worker_id), title: a.title, to: a.state }); continue; }
    if (p.state !== a.state) {
      const kind = a.state === 'done' ? 'completed' : (p.state === 'usage_reset' && a.state === 'working') ? 'resumed' : a.state === 'usage_reset' ? 'usage_paused' : 'state';
      ev.push({ at, kind, worker: name(a.worker_id), title: a.title, from: p.state, to: a.state });
    }
    if (p.worker_id !== a.worker_id) ev.push({ at, kind: 'reassigned', worker: name(a.worker_id), title: a.title, from: name(p.worker_id), to: name(a.worker_id) });
  }
  const pu = new Map((prev ? prev.usage : []).map(u => [u.engine, u]));
  for (const u of next.usage) {
    const p = pu.get(u.engine);
    if (prev && p && p.status !== u.status) {
      if (u.status === 'limit_reached') ev.push({ at, kind: 'usage_exhausted', worker: u.engine, from: p.status, to: u.status });
      else if (p.status === 'limit_reached') ev.push({ at, kind: 'usage_restored', worker: u.engine, from: p.status, to: u.status });
    }
  }
  const pw = new Map((prev ? prev.workers : []).map(w => [w.id, w]));
  for (const w of next.workers) {
    const p = pw.get(w.id);
    if (p && p.funding !== w.funding) ev.push({ at, kind: 'funding_switch', worker: w.name, from: p.funding, to: w.funding });
  }
  return ev;
}

function create(opts) {
  const env = (opts && opts.env) || (() => process.env);
  const now = (opts && opts.now) || (() => Date.now());
  let latest = null, lastHash = '', events = [];
  const streams = new Set();

  function bridgeToken() {
    const e = env();
    const t = e.TOKEN_MIRA_BRIDGE;
    if (typeof t !== 'string' || /\s/.test(t) || t.length < BRIDGE_TOKEN_MIN) return '';
    // Its own identity: refuse a value shared with any other credential on this service.
    for (const [k, v] of Object.entries(e)) {
      if (k === 'TOKEN_MIRA_BRIDGE' || typeof v !== 'string' || !v) continue;
      if ((k.startsWith('TOKEN_') || k.startsWith('CHIEF_TASK_') || k === 'BLACK_LABEL_AI_github_readonly_token') && v === t) return '';
    }
    return t;
  }
  function authorize(req) {
    const t = bridgeToken();
    if (!t) return 'unconfigured';
    const m = /^Bearer ([^\s]+)$/i.exec((req.headers && req.headers.authorization) || '');
    if (!m) return 'denied';
    const a = crypto.createHash('sha256').update(m[1]).digest(), b = crypto.createHash('sha256').update(t).digest();
    return crypto.timingSafeEqual(a, b) ? 'ok' : 'denied';
  }

  function view() {
    const t = now();
    if (!latest) return { ok: true, connected: false, stale: true, server_now: new Date(t).toISOString(), stale_after_ms: STALE_MS, workers: [], assignments: [], usage: [], credits: null, schedules: [], events: events.slice(-50).reverse() };
    const age = t - Date.parse(latest.received_at);
    const stale = age > STALE_MS;
    const mask = x => (stale ? Object.assign({}, x, { indicator: 'unknown', last_known: x.indicator || x.state }) : x);
    return {
      ok: true, connected: true, stale, server_now: new Date(t).toISOString(), stale_after_ms: STALE_MS,
      seq: latest.seq, captured_at: latest.captured_at, received_at: latest.received_at,
      workers: latest.workers.map(mask),
      assignments: latest.assignments.map(a => Object.assign({}, a, { indicator: stale ? 'unknown' : a.state }, stale ? { last_known: a.state } : {})),
      usage: latest.usage, credits: latest.credits, schedules: latest.schedules,
      events: events.slice(-50).reverse(),
    };
  }

  function broadcast() {
    if (!streams.size) return;
    const data = 'event: snapshot\ndata: ' + JSON.stringify(view()) + '\n\n';
    for (const res of streams) { try { res.write(data); } catch (_) { streams.delete(res); } }
  }

  function accept(body) {
    const { errs, snap } = sanitize(body);
    if (errs.length) return { code: 400, body: { ok: false, error: 'validation failed', details: errs } };
    const t = now();
    if (Math.abs(t - Date.parse(snap.captured_at)) > MAX_SKEW_MS) return { code: 409, body: { ok: false, error: 'stale snapshot (captured_at outside 5 min window)' } };
    if (latest && snap.seq <= latest.seq) return { code: 409, body: { ok: false, error: snap.seq === latest.seq ? 'duplicate snapshot' : 'older snapshot', latest_seq: latest.seq } };
    const hash = contentHash(snap);
    const changed = hash !== lastHash;
    const at = new Date(t).toISOString();
    if (changed) {
      const ev = diffEvents(latest, snap, at);
      if (!latest) ev.push({ at, kind: 'feed_connected', worker: 'Mira bridge' });
      else if (t - Date.parse(latest.received_at) > STALE_MS) ev.push({ at, kind: 'feed_reconnected', worker: 'Mira bridge' });
      events = events.concat(ev).slice(-MAX_EVENTS);
    } else if (latest && t - Date.parse(latest.received_at) > STALE_MS) {
      events = events.concat([{ at, kind: 'feed_reconnected', worker: 'Mira bridge' }]).slice(-MAX_EVENTS);
    }
    latest = Object.assign(snap, { received_at: at });
    lastHash = hash;
    broadcast();
    return { code: 200, body: { ok: true, seq: snap.seq, changed, events: events.length } };
  }

  // Returns true when it handled the request.
  async function route({ req, res, path, send, readJson, CORS }) {
    if (path === '/hub/mira-feed' && req.method === 'GET') { send(res, 200, view(), CORS); return true; }
    if (path === '/hub/mira-feed' && req.method === 'POST') {
      const gate = authorize(req);
      if (gate === 'unconfigured') { send(res, 503, { ok: false, error: 'bridge credential not configured' }); return true; }
      if (gate !== 'ok') { send(res, 401, { ok: false, error: 'missing or invalid bridge token' }); return true; }
      const body = await readJson(req, MAX_BODY);
      const out = accept(body);
      send(res, out.code, out.body); return true;
    }
    if (path === '/hub/mira-feed/stream' && req.method === 'GET') {
      if (streams.size >= MAX_STREAMS) { send(res, 503, { ok: false, error: 'too many live viewers' }); return true; }
      res.writeHead(200, Object.assign({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' }, CORS || {}));
      res.write('retry: 5000\n\nevent: snapshot\ndata: ' + JSON.stringify(view()) + '\n\n');
      streams.add(res);
      const ka = setInterval(() => { try { res.write(': ka ' + Date.now() + '\n\n'); } catch (_) { /* closed */ } }, KEEPALIVE_MS);
      if (ka.unref) ka.unref();
      req.on('close', () => { clearInterval(ka); streams.delete(res); });
      return true;
    }
    return false;
  }

  return { route, accept, view, authorize, _streams: streams, _reset() { latest = null; lastHash = ''; events = []; } };
}

module.exports = { create, sanitize, diffEvents, contentHash, STALE_MS, INDICATORS, BLOCKERS };
