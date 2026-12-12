'use strict';
// POST /hub/start-agents -> Start / Stop / Toggle the local agent desk via the "Hub V2 Heart Auto-Start" Grok Bot webhook.
//   body: { action: "start" | "stop" | "toggle" }  (missing/empty body = "toggle"; the legacy {} / "start" callers still work)
// GET  /hub/start-agents -> { ok, configured, running, last_action, last_triggered_at, state, lanes, ... }  (read-only, never triggers anything)
// 'running' is in-memory, starts FALSE on every cold boot (never auto-start / auto-stop on boot or deploy) and only flips
// after the webhook answers HTTP 2xx. Secrets come ONLY from env and are never logged or returned:
//   HEART_AUTO_START_WEBHOOK_URL, HEART_AUTO_START_WEBHOOK_SECRET  (start; also used for stop unless overridden)
//   HEART_AUTO_STOP_WEBHOOK_URL, HEART_AUTO_STOP_WEBHOOK_SECRET    (optional separate stop webhook)
const crypto = require('crypto');
const LANES = ['MASTER_GROK', 'DOT_CHIEF'];
const ACTIONS = ['start', 'stop', 'toggle'];
const COOLDOWN_MS = 15000;      // repeating the SAME successful action inside this window does not re-fire the webhook
const STARTING_TTL_MS = 120000; // 'starting' reverts to 'idle' if no fresh heartbeats arrive in this window
const HEADERS = { 'Cache-Control': 'no-store, private', 'Vary': 'Authorization', 'X-Content-Type-Options': 'nosniff' };

function parseUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let u; try { u = new URL(raw.trim()); } catch { return null; }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost'))) return null;
  return u.toString();
}
function webhookConfig(env, action) {
  const stop = action === 'stop';
  const startUrl = parseUrl(env.HEART_AUTO_START_WEBHOOK_URL);
  const startSecret = typeof env.HEART_AUTO_START_WEBHOOK_SECRET === 'string' ? env.HEART_AUTO_START_WEBHOOK_SECRET : '';
  if (!stop) return startUrl ? { url: startUrl, secret: startSecret } : null;
  const stopRaw = env.HEART_AUTO_STOP_WEBHOOK_URL;
  if (typeof stopRaw === 'string' && stopRaw.trim()) {
    const url = parseUrl(stopRaw); if (!url) return null;
    const own = typeof env.HEART_AUTO_STOP_WEBHOOK_SECRET === 'string' ? env.HEART_AUTO_STOP_WEBHOOK_SECRET : '';
    return { url, secret: own || startSecret };
  }
  return startUrl ? { url: startUrl, secret: startSecret } : null;
}

function lanePresence(snapshot) {
  const bySource = {};
  for (const v of Object.values(snapshot || {})) if (v && v.source) bySource[v.source] = v;
  const out = {};
  for (const l of LANES) { const v = bySource[l]; out[l] = { fresh: !!(v && v.fresh), age_s: v && v.age_s != null ? Math.round(v.age_s) : null }; }
  return out;
}

function create({ env, presence, fetchImpl, now }) {
  const clock = now || Date.now;
  const st = { running: false, startedAt: 0, lastAction: null, lastTriggeredAt: null, lastFire: null, lastFireAt: 0, busy: false };
  const getEnv = () => (typeof env === 'function' ? env() : env);
  function state() {
    const lanes = lanePresence(presence.snapshot());
    let s = 'idle';
    if (st.running && LANES.every(l => lanes[l].fresh)) s = 'active';
    else if (st.running && st.startedAt && clock() - st.startedAt < STARTING_TTL_MS) s = 'starting';
    const e = getEnv();
    return {
      configured: !!webhookConfig(e, 'start'), running: st.running, last_action: st.lastAction, last_triggered_at: st.lastTriggeredAt,
      state: s, lanes, last_trigger: st.lastFire,
    };
  }
  function normalise(a) {
    if (a === undefined || a === null || a === '') return 'toggle';
    if (typeof a === 'string' && a === 'auto_start') return 'start'; // legacy payload name
    return typeof a === 'string' && ACTIONS.includes(a.toLowerCase()) ? a.toLowerCase() : null;
  }
  async function trigger(requested) {
    const act = normalise(requested);
    if (!act) return { code: 400, body: Object.assign({ ok: false, error: 'action must be start, stop or toggle' }, state()) };
    const action = act === 'toggle' ? (st.running ? 'stop' : 'start') : act;
    const cfg = webhookConfig(getEnv(), action);
    if (!cfg) return { code: 503, body: Object.assign({ ok: false, action, error: 'start-agents webhook not configured' }, state()) };
    if (st.busy) return { code: 409, body: Object.assign({ ok: false, action, error: 'another start/stop call is in progress' }, state()) };
    if (st.lastAction === action && st.lastFireAt && clock() - st.lastFireAt < COOLDOWN_MS)
      return { code: 200, body: Object.assign({ ok: true, action, deduped: true }, state()) };
    const triggeredAt = new Date(clock()).toISOString();
    const payload = JSON.stringify(Object.assign(
      { action, source: 'hub_v2_start_agents_button', triggered_at: triggeredAt },
      action === 'start' ? { legacy_action: 'auto_start' } : { legacy_action: 'auto_stop' }));
    const headers = { 'Content-Type': 'application/json' };
    if (cfg.secret) {
      headers['Authorization'] = 'Bearer ' + cfg.secret;
      headers['X-Hub-Signature-256'] = 'sha256=' + crypto.createHmac('sha256', cfg.secret).update(payload).digest('hex');
    }
    st.busy = true;
    const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 8000);
    try {
      const r = await (fetchImpl || fetch)(cfg.url, { method: 'POST', headers, body: payload, signal: ac.signal });
      st.lastFire = { action, at: new Date(clock()).toISOString(), webhook_status: r.status };
      if (!r.ok) return { code: 502, body: Object.assign({ ok: false, action, error: 'webhook rejected ' + action, webhook_status: r.status }, state()) };
      st.running = action === 'start'; st.startedAt = st.running ? clock() : 0;
      st.lastAction = action; st.lastTriggeredAt = triggeredAt; st.lastFireAt = clock();
      return { code: 200, body: Object.assign({ ok: true, action, forwarded: true, webhook_status: r.status }, state()) };
    } catch (e) {
      st.lastFire = { action, at: new Date(clock()).toISOString(), webhook_status: null };
      return { code: 502, body: Object.assign({ ok: false, action, error: 'webhook unreachable' }, state()) };
    } finally { clearTimeout(t); st.busy = false; }
  }
  return { state, trigger };
}
module.exports = { create, webhookConfig, lanePresence, HEADERS, LANES, ACTIONS };
