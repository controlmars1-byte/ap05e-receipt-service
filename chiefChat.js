'use strict';
// Per-chief chat pings (Tiffany, 13 Dec 2026): when a Watchdog is switched ON, that chief gets its own chat message.
// Two routes, both best-effort and independent (one failing never blocks the other or any Tiffany alert):
//   1. Hub V2 chief inbox  - always on. Each chief reads its own feed at GET /hub/chief-chat/inbox?chief=grok|astra|claude|dot (memory + Postgres table chief_chat_inbox).
//   2. Per-chief chat webhook - only when the env var is set: CHIEF_CHAT_WEBHOOK_GROK, CHIEF_CHAT_WEBHOOK_CHATGPT (alias _ASTRA), CHIEF_CHAT_WEBHOOK_CLAUDE, CHIEF_CHAT_WEBHOOK_DOT (alias _DOTS).
// Webhook URLs and secrets are never logged, returned or stored. A missing webhook is reported as status 'unconfigured' plus the exact env var name.
const SEATS = ['grok', 'astra', 'claude', 'dot'];
const NAMES = { grok: 'Chief of Grok', astra: 'Chief of ChatGPT', claude: 'Chief of Claude', dot: 'Chief of Dots' };
const ENV_NAMES = { grok: ['CHIEF_CHAT_WEBHOOK_GROK'], astra: ['CHIEF_CHAT_WEBHOOK_CHATGPT', 'CHIEF_CHAT_WEBHOOK_ASTRA'], claude: ['CHIEF_CHAT_WEBHOOK_CLAUDE'], dot: ['CHIEF_CHAT_WEBHOOK_DOT', 'CHIEF_CHAT_WEBHOOK_DOTS'] };
const MAX_PER_CHIEF = 50;
const box = {}; for (const s of SEATS) box[s] = [];
let seq = 0; let poolGetter = () => null; let tableReady = false;
function setPool(g) { poolGetter = typeof g === 'function' ? g : () => null; tableReady = false; }
async function ensureTable(pool) {
  if (tableReady) return;
  await pool.query('CREATE TABLE IF NOT EXISTS chief_chat_inbox (id bigserial PRIMARY KEY, seat text NOT NULL, event text NOT NULL, message text NOT NULL, at_aedt text, created_at timestamptz NOT NULL DEFAULT now())');
  tableReady = true;
}
function webhookEnv(seat) { for (const n of ENV_NAMES[seat]) { const v = process.env[n]; if (v && String(v).trim()) return { name: n, url: String(v).trim() }; } return null; }
async function postWebhook(url, body) {
  const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), 2500);
  try { const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ac.signal }); return { ok: r.ok, http_status: r.status }; }
  catch (e) { return { ok: false, error: e && e.name === 'AbortError' ? 'timeout' : 'request_failed' }; } finally { clearTimeout(tm); }
}
// Delivers one chat ping to one chief. Never throws.
async function ping(seat, o) {
  const opts = o || {};
  if (!SEATS.includes(seat)) return { chief: seat, status: 'failed', error: 'unknown chief' };
  const message = String(opts.message || '');
  const entry = { id: ++seq, chief: seat, chief_name: NAMES[seat], event: opts.event || 'watchdog.armed', message, at: new Date(opts.now == null ? Date.now() : opts.now).toISOString(), at_aedt: opts.at_aedt || null };
  box[seat].unshift(entry); if (box[seat].length > MAX_PER_CHIEF) box[seat].length = MAX_PER_CHIEF;
  const inbox = { route: 'hub_inbox', status: 'delivered', id: entry.id, read_at: '/hub/chief-chat/inbox?chief=' + seat };
  try { const pool = poolGetter(); if (pool) { await ensureTable(pool); await pool.query('INSERT INTO chief_chat_inbox (seat, event, message, at_aedt) VALUES ($1,$2,$3,$4)', [seat, entry.event, message, entry.at_aedt]); inbox.persisted = true; } else inbox.persisted = false; }
  catch (_) { inbox.persisted = false; }
  let webhook;
  const w = webhookEnv(seat);
  if (!w) webhook = { route: 'chat_webhook', status: 'unconfigured', missing_env: ENV_NAMES[seat][0], accepted_env: ENV_NAMES[seat].slice() };
  else if (!/^https:\/\//i.test(w.url)) webhook = { route: 'chat_webhook', status: 'failed', env: w.name, error: 'webhook must be https' };
  else {
    const res = await postWebhook(w.url, { event: entry.event, chief: seat, chief_name: NAMES[seat], headline: NAMES[seat] + ' Watchdog is now ON', message, spoken_text: message, at_aedt: entry.at_aedt, urgency: 'high' });
    webhook = res.ok ? { route: 'chat_webhook', status: 'delivered', env: w.name, http_status: res.http_status } : { route: 'chat_webhook', status: 'failed', env: w.name, http_status: res.http_status || null, error: res.error || 'http_' + res.http_status };
  }
  // Overall: delivered when at least one route reached the chief's own chat; the webhook detail stays visible next to it.
  const status = webhook.status === 'delivered' || inbox.status === 'delivered' ? 'delivered' : 'failed';
  return { chief: seat, chief_name: NAMES[seat], status, inbox, webhook };
}
async function read(seat, limit) {
  const n = Math.max(1, Math.min(MAX_PER_CHIEF, Number(limit) || 20));
  try { const pool = poolGetter(); if (pool) { await ensureTable(pool); const r = await pool.query('SELECT id, seat, event, message, at_aedt, created_at FROM chief_chat_inbox WHERE seat=$1 ORDER BY id DESC LIMIT $2', [seat, n]);
    return { source: 'database', messages: (r.rows || []).map((x) => ({ id: Number(x.id), chief: x.seat, chief_name: NAMES[x.seat], event: x.event, message: x.message, at: new Date(x.created_at).toISOString(), at_aedt: x.at_aedt })) }; } } catch (_) { /* fall through to memory */ }
  return { source: 'memory', messages: box[seat].slice(0, n) };
}
// Static status: which chiefs have a chat webhook configured (names only, never values).
function status() { return Object.fromEntries(SEATS.map((s) => { const w = webhookEnv(s); return [s, { chief_name: NAMES[s], hub_inbox: 'ready', chat_webhook: w ? 'configured' : 'unconfigured', env: w ? w.name : ENV_NAMES[s][0] }]; })); }
function resolveSeat(v) { const s = String(v || '').trim().toLowerCase(); if (SEATS.includes(s)) return s; if (s === 'chatgpt') return 'astra'; if (s === 'dots') return 'dot'; return null; }
async function route({ req, res, p, url, send }) {
  if (p !== '/hub/chief-chat/inbox' && p !== '/hub/chief-chat/status') return false;
  const headers = { 'Cache-Control': 'no-store, private', 'X-Content-Type-Options': 'nosniff' };
  if (req.method !== 'GET') { send(res, 405, { ok: false, error: 'method not allowed' }, headers); return true; }
  if (p === '/hub/chief-chat/status') { send(res, 200, { ok: true, chiefs: status() }, headers); return true; }
  const seat = resolveSeat(url && url.searchParams ? url.searchParams.get('chief') : null);
  if (!seat) { send(res, 400, { ok: false, error: 'chief must be grok, astra (chatgpt), claude or dot (dots)' }, headers); return true; }
  const out = await read(seat, url.searchParams.get('limit'));
  send(res, 200, Object.assign({ ok: true, chief: seat, chief_name: NAMES[seat] }, out), headers); return true;
}
module.exports = { SEATS, NAMES, ENV_NAMES, setPool, ping, read, status, route, resolveSeat, _box: box };
