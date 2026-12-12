'use strict';
// POST /hub/start-agents (OWNER ONLY) -> forwards an auto_start trigger to the "Hub V2 Heart Auto-Start" Grok Bot webhook.
// GET  /hub/start-agents (OWNER ONLY) -> status feedback: idle | starting | active (+ per-lane freshness).
// Secrets come ONLY from env: HEART_AUTO_START_WEBHOOK_URL, HEART_AUTO_START_WEBHOOK_SECRET. Never logged or returned.
const crypto = require('crypto');
const LANES = ['MASTER_GROK', 'DOT_CHIEF'];
const COOLDOWN_MS = 15000;      // repeat clicks inside this window do not re-fire the webhook
const STARTING_TTL_MS = 120000; // 'starting' reverts to 'idle' if no fresh heartbeats arrive in this window
const HEADERS = { 'Cache-Control': 'no-store, private', 'Vary': 'Authorization', 'X-Content-Type-Options': 'nosniff' };

function webhookConfig(env) {
  const raw = env.HEART_AUTO_START_WEBHOOK_URL;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let u; try { u = new URL(raw.trim()); } catch { return null; }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost'))) return null;
  const secret = typeof env.HEART_AUTO_START_WEBHOOK_SECRET === 'string' ? env.HEART_AUTO_START_WEBHOOK_SECRET : '';
  return { url: u.toString(), secret };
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
  const st = { startedAt: 0, lastFire: null };
  const getEnv = () => (typeof env === 'function' ? env() : env);
  function state() {
    const lanes = lanePresence(presence.snapshot());
    let s = 'idle';
    if (LANES.every(l => lanes[l].fresh)) s = 'active';
    else if (st.startedAt && clock() - st.startedAt < STARTING_TTL_MS) s = 'starting';
    return { state: s, lanes, last_trigger: st.lastFire };
  }
  async function trigger() {
    const cfg = webhookConfig(getEnv());
    if (!cfg) return { code: 503, body: Object.assign({ ok: false, error: 'start-agents webhook not configured' }, state()) };
    if (st.startedAt && clock() - st.startedAt < COOLDOWN_MS) return { code: 202, body: Object.assign({ ok: true, deduped: true }, state()) };
    const payload = JSON.stringify({ action: 'auto_start', source: 'hub_v2_heart_icon', triggered_at: new Date(clock()).toISOString() });
    const headers = { 'Content-Type': 'application/json' };
    if (cfg.secret) {
      headers['Authorization'] = 'Bearer ' + cfg.secret;
      headers['X-Hub-Signature-256'] = 'sha256=' + crypto.createHmac('sha256', cfg.secret).update(payload).digest('hex');
    }
    st.startedAt = clock();
    const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 8000);
    try {
      const r = await (fetchImpl || fetch)(cfg.url, { method: 'POST', headers, body: payload, signal: ac.signal });
      st.lastFire = { at: new Date(clock()).toISOString(), webhook_status: r.status };
      if (!r.ok) { st.startedAt = 0; return { code: 502, body: Object.assign({ ok: false, error: 'webhook rejected trigger', webhook_status: r.status }, state()) }; }
      return { code: 202, body: Object.assign({ ok: true, forwarded: true, webhook_status: r.status }, state()) };
    } catch (e) {
      st.startedAt = 0; st.lastFire = { at: new Date(clock()).toISOString(), webhook_status: null };
      return { code: 502, body: Object.assign({ ok: false, error: 'webhook unreachable' }, state()) };
    } finally { clearTimeout(t); }
  }
  return { state, trigger };
}
module.exports = { create, webhookConfig, lanePresence, HEADERS, LANES };
