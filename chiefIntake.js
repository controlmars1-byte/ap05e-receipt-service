'use strict';
// Chief intake: canonical write path for confirmed voice/chat requests (NPS-209 preview).
// Owner-only. Never add rows or text to /hub/state, hub_events, webhooks or public feeds.
//   write   : POST /hub/chief-intake            (write token)   -> atomically becomes #1
//   read    : GET  /hub/chief-intake?chief=dot  (owner token)   -> current + newest 20 (+ older_count)
//   stream  : GET  /hub/chief-intake/stream     (owner token)   -> SSE snapshot on every change (no polling)
//   history : GET  /hub/chief-intake/history    (owner token)   -> older entries, nothing is ever deleted
//   readback: POST /hub/chief-intake/readback   (owner token)   -> dashboard reports the card it rendered
//   confirm : POST /hub/chief-intake/confirm    (owner token)   -> 409 until readback; then "ping Mars" exactly once
const crypto = require('crypto');
const SEATS = Object.freeze(['astra', 'dot', 'grok', 'claude']);
const WINDOW = 20, HALF = 10;
const listeners = new Set();
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const same = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const goodKey = k => typeof k === 'string' && k.length >= 32;
function tokens(env) {
  const w = env.CHIEF_INTAKE_WRITE_TOKEN, o = env.CHIEF_INTAKE_OWNER_TOKEN;
  if (env.CHIEF_INTAKE_ENABLED !== 'true' || !goodKey(w) || !goodKey(o) || w === o) return null;
  const others = Object.entries(env).filter(([k, v]) => k !== 'CHIEF_INTAKE_WRITE_TOKEN' && k !== 'CHIEF_INTAKE_OWNER_TOKEN' && typeof v === 'string' && v.length >= 32).map(([, v]) => v);
  if (others.includes(w) || others.includes(o)) return null; // never reuse worker/sync/other credentials
  return { w, o };
}
function bearer(h) { const m = /^Bearer ([^\s]+)$/i.exec((h && h.authorization) || ''); return m ? m[1] : null; }
function role(headers, env) {
  const t = tokens(env), b = bearer(headers);
  if (!t || !b) return null;
  if (same(b, t.o)) return 'owner';
  if (same(b, t.w)) return 'writer';
  return null;
}
async function migrate(c) {
  await c.query("CREATE TABLE IF NOT EXISTS chief_intake (seq BIGSERIAL PRIMARY KEY, request_key TEXT NOT NULL UNIQUE, seat TEXT NOT NULL CHECK (seat IN ('astra','dot','grok','claude')), title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 300), status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','active','done','cancelled')), created_at TIMESTAMPTZ NOT NULL DEFAULT now(), readback_at TIMESTAMPTZ, readback_slot INT, pinged_at TIMESTAMPTZ)");
  // Existing deployments created the table with a three-seat CHECK: widen it so the fourth chief (claude) can write.
  await c.query("ALTER TABLE chief_intake DROP CONSTRAINT IF EXISTS chief_intake_seat_check");
  await c.query("ALTER TABLE chief_intake ADD CONSTRAINT chief_intake_seat_check CHECK (seat IN ('astra','dot','grok','claude'))").catch((e) => { if (!/already exists/i.test(String(e && e.message))) throw e; });
  await c.query("CREATE UNIQUE INDEX IF NOT EXISTS chief_intake_one_active ON chief_intake(seat) WHERE status='active'");
  await c.query("CREATE INDEX IF NOT EXISTS chief_intake_seat_seq ON chief_intake(seat, seq DESC)");
}
function validWrite(b) {
  if (!b || typeof b !== 'object' || b.confirmed !== true || !SEATS.includes(b.chief)) return null;
  if (typeof b.request_key !== 'string' || !/^[A-Za-z0-9:_-]{8,120}$/.test(b.request_key)) return null;
  if (typeof b.title !== 'string' || /[\x00-\x1f\x7f]/.test(b.title)) return null;
  const title = b.title.trim();
  if (!title || title.length > 300) return null;
  return { key: b.request_key, seat: b.chief, title };
}
// Canonical write. One statement-level atomic insert; seq is allocated by the database, so the newest confirmed
// request always has the highest seq and therefore is slot #1. A replay of the same request_key never inserts.
async function write(tx, w) {
  const out = await tx(async c => {
    await c.query("SELECT pg_advisory_xact_lock(20926, 1)"); // commit order == seq order
    const ins = await c.query("INSERT INTO chief_intake(request_key,seat,title) VALUES($1,$2,$3) ON CONFLICT (request_key) DO NOTHING RETURNING seq", [w.key, w.seat, w.title]);
    if (ins.rows.length) return { code: 201, body: { ok: true, duplicate: false, seq: String(ins.rows[0].seq), request_key: w.key, chief: w.seat } };
    const { rows: [p] } = await c.query("SELECT seq,seat,title FROM chief_intake WHERE request_key=$1", [w.key]);
    if (p.seat !== w.seat || p.title !== w.title) return { code: 409, body: { ok: false, error: 'request_key already used for a different request' } };
    return { code: 200, body: { ok: true, duplicate: true, seq: String(p.seq), request_key: w.key, chief: p.seat } };
  });
  if (out.code === 201) notify();
  return out;
}
const card = (r, slot, extra) => Object.assign({ slot, seq: String(r.seq), request_key: r.request_key, title: r.title, status: r.status, created_at: r.created_at, side: slot >= 1 ? (slot <= HALF ? 'left' : 'right') : null, rendered: !!r.readback_at }, extra);
// Display rule (Tiffany, 13 Dec 5:02 PM AEDT): the main board shows the 20 NEWEST queued tasks (1-10 left, 11-20 right).
// Older tasks are hidden from the board (but kept in the DB and the history endpoint) EXCEPT two that are always shown in
// the separate current-work section, however old they are: "current" = the one active task, "next" = the single next task in
// queue. Work order is FIFO, so next = the OLDEST queued task; display order is newest-first.
async function snapshot(q, seat) {
  const cur = (await q("SELECT * FROM chief_intake WHERE seat=$1 AND status='active' ORDER BY seq DESC LIMIT 1", [seat])).rows[0] || null;
  const rows = (await q("SELECT * FROM chief_intake WHERE seat=$1 AND status='queued' ORDER BY seq DESC LIMIT $2", [seat, WINDOW])).rows;
  const nx = (await q("SELECT * FROM chief_intake WHERE seat=$1 AND status='queued' ORDER BY seq ASC LIMIT 1", [seat])).rows[0] || null;
  const older = (await q("SELECT count(*)::int n FROM chief_intake WHERE seat=$1 AND status='queued' AND seq < $2", [seat, rows.length ? rows[rows.length - 1].seq : 0])).rows[0].n;
  const total = (await q("SELECT count(*)::int n FROM chief_intake WHERE seat=$1", [seat])).rows[0].n;
  const version = (await q("SELECT coalesce(max(seq),0)::text||':'||count(*)::text||':'||coalesce(sum(CASE WHEN status='queued' THEN 0 ELSE 1 END),0)::text||':'||count(readback_at)::text v FROM chief_intake WHERE seat=$1", [seat])).rows[0].v;
  const slotOf = nx ? rows.findIndex(r => r.seq === nx.seq) + 1 : 0; // 0 = older than the 20 newest, hidden from the board
  return { ok: true, chief: seat, version, window: WINDOW,
    current: cur ? card(cur, 0, { kind: 'current' }) : null,
    next: nx ? card(nx, 0, { kind: 'next', board_slot: slotOf || null, on_board: slotOf > 0 }) : null,
    overflow_count: Math.max(0, total - rows.length - (cur ? 1 : 0) - (nx && !slotOf ? 1 : 0)),
    slots: rows.map((r, i) => card(r, i + 1)), columns: { left: rows.slice(0, HALF).map(r => String(r.seq)), right: rows.slice(HALF).map(r => String(r.seq)) }, older_count: older, total };
}
async function history(q, seat, beforeSeq, limit) {
  const rows = (await q("SELECT * FROM chief_intake WHERE seat=$1 AND seq < $2 ORDER BY seq DESC LIMIT $3", [seat, beforeSeq, limit])).rows;
  return { ok: true, chief: seat, items: rows.map(r => ({ seq: String(r.seq), request_key: r.request_key, title: r.title, status: r.status, created_at: r.created_at })), next_before: rows.length === limit ? String(rows[rows.length - 1].seq) : null };
}
// The dashboard calls this after the card is really in its DOM. Accepted only if the card is in the visible window now.
async function readback(tx, seat, key) {
  return tx(async c => {
    const s = await snapshot((q, p) => c.query(q, p), seat);
    const hit = [s.current, s.next].filter(Boolean).find(x => x.request_key === key) || s.slots.find(x => x.request_key === key);
    if (!hit) return { code: 409, body: { ok: false, error: 'card is not on the board or in the current-work section' } };
    await c.query("UPDATE chief_intake SET readback_at=coalesce(readback_at,now()), readback_slot=$2 WHERE request_key=$1", [key, hit.slot]);
    const v = (await snapshot((q, p) => c.query(q, p), seat));
    return { code: 200, body: { ok: true, request_key: key, slot: hit.slot, version: v.version }, changed: true };
  });
}
// Mars is pinged only here, only after readback, and only once.
async function confirm(tx, key, ping) {
  const out = await tx(async c => {
    const { rows: [r] } = await c.query("SELECT seq,seat,readback_at,readback_slot,pinged_at FROM chief_intake WHERE request_key=$1 FOR UPDATE", [key]);
    if (!r) return { code: 404, body: { ok: false, error: 'unknown request' } };
    if (!r.readback_at) return { code: 409, body: { ok: false, error: 'not confirmed: dashboard readback has not happened', pinged: false } };
    if (r.pinged_at) return { code: 200, body: { ok: true, pinged: false, already_pinged: true, slot: r.readback_slot } };
    await c.query("UPDATE chief_intake SET pinged_at=now() WHERE request_key=$1", [key]);
    return { code: 200, body: { ok: true, pinged: true, slot: r.readback_slot, seat: r.seat, seq: String(r.seq) }, fire: true };
  });
  if (out.fire && typeof ping === 'function') { try { await ping(out.body); } catch { /* ping failure must not undo readback */ } }
  return out;
}
// Moves a card between queued/active/done/cancelled (writer role). One active card per chief; the active one is
// shown as "current work", separately from the 20 slots. Nothing is ever deleted.
async function setStatus(tx, key, status) {
  if (!['queued', 'active', 'done', 'cancelled'].includes(status)) return { code: 400, body: { ok: false, error: 'bad status' } };
  const out = await tx(async c => {
    const { rows: [r] } = await c.query("SELECT seat,status FROM chief_intake WHERE request_key=$1 FOR UPDATE", [key]);
    if (!r) return { code: 404, body: { ok: false, error: 'unknown request' } };
    if (status === 'active') {
      const { rows: [o] } = await c.query("SELECT request_key FROM chief_intake WHERE seat=$1 AND status='active' AND request_key<>$2", [r.seat, key]);
      if (o) return { code: 409, body: { ok: false, error: 'finish or block the current task before starting another' } };
    }
    await c.query("UPDATE chief_intake SET status=$2 WHERE request_key=$1", [key, status]);
    return { code: 200, body: { ok: true, request_key: key, status }, changed: true };
  });
  if (out.changed) notify();
  return out;
}
function notify() { for (const fn of [...listeners]) fn(); }
async function route({ req, res, p, url, pool, tx, send, readJson, ready, env = process.env, ping }) {
  const prefix = '/hub/chief-intake';
  if (p !== prefix && !p.startsWith(prefix + '/')) return false;
  const H = { 'Cache-Control': 'no-store, private', Vary: 'Authorization', 'X-Content-Type-Options': 'nosniff' };
  const reply = (s, b) => { if (!res.destroyed) send(res, s, b, H); return true; };
  if (env.CHIEF_INTAKE_ENABLED !== 'true' || !tokens(env)) return reply(503, { ok: false, error: 'chief intake disabled' });
  const r = role(req.headers, env);
  if (!r) return reply(401, { ok: false, error: 'unauthorized' }); // signed out: no data, no hints
  if (!ready) return reply(503, { ok: false, error: 'unavailable' });
  const q = (s, a) => pool.query(s, a);
  try {
    if (p === prefix && req.method === 'POST') {
      if (r !== 'writer') return reply(403, { ok: false, error: 'write token required' });
      const w = validWrite(await readJson(req));
      if (!w) return reply(400, { ok: false, error: 'invalid confirmed request' });
      const o = await write(tx, w);
      return reply(o.code, o.body);
    }
    if (p === prefix + '/status' && req.method === 'POST') {
      if (r !== 'writer') return reply(403, { ok: false, error: 'write token required' });
      const b = (await readJson(req)) || {};
      if (typeof b.request_key !== 'string') return reply(400, { ok: false, error: 'request_key required' });
      const o = await setStatus(tx, b.request_key, b.status);
      return reply(o.code, o.body);
    }
    if (r !== 'owner') return reply(403, { ok: false, error: 'owner token required' });
    const seat = url.searchParams.get('chief') || 'dot';
    if (!SEATS.includes(seat) && !(seat === 'all' && p === prefix + '/stream')) return reply(400, { ok: false, error: 'bad chief' });
    if (p === prefix && req.method === 'GET') return reply(200, await snapshot(q, seat));
    if (p === prefix + '/history' && req.method === 'GET') {
      const b = url.searchParams.get('before') || '9223372036854775807';
      if (!/^[0-9]{1,19}$/.test(b)) return reply(400, { ok: false, error: 'bad cursor' });
      const lim = Math.max(1, Math.min(100, Number(url.searchParams.get('limit')) || 20));
      return reply(200, await history(q, seat, b, lim));
    }
    if (p === prefix + '/readback' && req.method === 'POST') {
      const b = (await readJson(req)) || {};
      if (typeof b.request_key !== 'string') return reply(400, { ok: false, error: 'request_key required' });
      const o = await readback(tx, seat, b.request_key);
      if (o.changed) notify();
      return reply(o.code, o.body);
    }
    if (p === prefix + '/confirm' && req.method === 'POST') {
      const b = (await readJson(req)) || {};
      if (typeof b.request_key !== 'string') return reply(400, { ok: false, error: 'request_key required' });
      const o = await confirm(tx, b.request_key, ping);
      return reply(o.code, o.body);
    }
    if (p === prefix + '/stream' && req.method === 'GET') {
      res.writeHead(200, Object.assign({ 'Content-Type': 'text/event-stream', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' }, H));
      // chief=all multiplexes the three chiefs over ONE connection (browsers cap HTTP/1.1 connections per host at 6).
      const seats = seat === 'all' ? SEATS : [seat];
      const last = {}; let busy = false, closed = false;
      const push = async () => {
        if (busy || closed) return; busy = true;
        try {
          let sent = false;
          for (const sd of seats) { const s = await snapshot(q, sd); if (s.version !== last[sd]) { last[sd] = s.version; sent = true; res.write('event: snapshot\nid: ' + sd + ':' + s.version + '\ndata: ' + JSON.stringify(s) + '\n\n'); } }
          if (!sent) res.write(': keepalive\n\n');
        } catch { /* next change retries */ }
        busy = false;
      };
      const onChange = () => { push(); };
      listeners.add(onChange);
      const beat = setInterval(push, 15000); // keepalive + recovery after missed notify (e.g. another process wrote)
      const end = () => { closed = true; clearInterval(beat); listeners.delete(onChange); };
      res.on('close', end);
      await push();
      return true;
    }
    return reply(405, { ok: false, error: 'method not allowed' });
  } catch (e) { return reply(e.code === 400 || e.code === 413 ? e.code : 500, { ok: false, error: 'chief intake failed' }); }
}
module.exports = { setStatus, SEATS, WINDOW, HALF, migrate, validWrite, write, snapshot, history, readback, confirm, route, role, tokens, _listeners: listeners };
