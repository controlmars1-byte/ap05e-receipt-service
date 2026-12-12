'use strict';
const crypto = require('crypto');

const DEDUPE_MS = 5000;
const TIMEOUT_MS = 3000;
const RECENT_MAX = 25;

const seen = new Map();
const recent = [];
let delivered = 0;
let failed = 0;
let lastMilestones = null;

function signStripeStyle(secret, tsSec, bodyStr) {
  const mac = crypto.createHmac('sha256', secret).update(`${tsSec}.${bodyStr}`).digest('hex');
  return `t=${tsSec},v1=${mac}`;
}

function signSha256(secret, bodyStr) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(bodyStr).digest('hex');
}

function computeMilestones(tasks, agents) {
  const tList = Array.isArray(tasks) ? tasks : [];
  const agMap = {};
  (Array.isArray(agents) ? agents : []).forEach((a) => { if (a && a.agent) agMap[a.agent] = a; });

  function wsPct(fn) {
    let tot = 0, dn = 0;
    for (const t of tList) {
      const txt = (String(t.title || '') + ' ' + String(t.task_id || '')).toLowerCase();
      if (fn(txt)) {
        tot++;
        const st = String(t.status || '').toLowerCase();
        if (st === 'done' || st === 'completed' || st === 'resolved' || st === 'closed') dn++;
      }
    }
    return tot ? Math.round((dn / tot) * 1000) / 10 : 0;
  }

  const pTv = wsPct((s) => s.includes('tv') || s.includes('dashboard') || s.includes('hub') || s.includes('site'));
  const pGamble = wsPct((s) => s.includes('gambl') || s.includes('prop') || s.includes('bookie') || s.includes('outlier') || s.includes('bet') || s.includes('odds'));
  const pLol = wsPct((s) => s.includes('lol nba') || s.includes('kart') || s.includes('cart') || s.includes('card game') || s.includes('court kingz'));
  const pStreet = wsPct((s) => s.includes('nba street') || s.includes('street') || s.includes('wall-run') || s.includes('gamebreaker'));

  const pD2 = Number((agMap.DOT_TWO && agMap.DOT_TWO.progress_pct) || 0);
  const pD23 = Number((agMap.DOT_TWO_THREE && agMap.DOT_TWO_THREE.progress_pct) || 0);
  const pGem = Number((agMap.GEMINI && agMap.GEMINI.progress_pct) || 0);
  const pMb = Number((agMap.MASTER_GROK && agMap.MASTER_GROK.progress_pct) || 0);

  return {
    nba_street: Math.min(95, Math.round((pStreet * 0.3 + pD23 * 0.5 + pGem * 0.2) * 10) / 10),
    lol_nba: Math.min(95, Math.round((pLol * 0.3 + pD2 * 0.7) * 10) / 10),
    tv_mode: Math.min(95, Math.round((pTv * 0.4 + pMb * 0.6) * 10) / 10),
    gambling_website: Math.min(95, Math.round(pGamble * 10) / 10),
  };
}

async function emitHubEvent(eventType, data, opts = {}) {
  const url = (process.env.HUB_WEBHOOK_URL || '').trim();
  const secret = (process.env.HUB_WEBHOOK_SECRET || '').trim();
  const ts = new Date().toISOString();
  const payload = Object.assign({ event: eventType, ts, source: 'hub-v2' }, data || {});

  const dedupeKey = opts.dedupeKey || `${eventType}:${JSON.stringify(data || {})}`;
  const now = Date.now();
  if (!opts.force && seen.has(dedupeKey) && now - seen.get(dedupeKey) < DEDUPE_MS) {
    return { ok: true, skipped: 'deduped', event: eventType };
  }
  seen.set(dedupeKey, now);
  if (seen.size > 200) {
    for (const [k, t] of seen) if (now - t > DEDUPE_MS * 2) seen.delete(k);
  }

  const entry = { event: eventType, ts, status: 'pending', http_status: null };
  recent.unshift(entry);
  if (recent.length > RECENT_MAX) recent.length = RECENT_MAX;

  if (!url) {
    entry.status = 'unconfigured';
    return { ok: false, skipped: 'unconfigured', event: eventType };
  }

  const bodyStr = JSON.stringify(payload);
  const tsSec = Math.floor(now / 1000);
  const headers = { 'Content-Type': 'application/json', 'User-Agent': 'hub-v2-push-hook/1.0' };
  if (secret) {
    headers['X-Hub-Signature'] = signStripeStyle(secret, tsSec, bodyStr);
    headers['X-Hub-Signature-256'] = signSha256(secret, bodyStr);
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    const resp = await fetch(url, { method: 'POST', headers, body: bodyStr, signal: ac.signal });
    clearTimeout(timer);
    entry.http_status = resp.status;
    entry.status = resp.ok ? 'delivered' : 'http_error';
    if (resp.ok) delivered++; else failed++;
    return { ok: resp.ok, http_status: resp.status, event: eventType, ts, payload };
  } catch (e) {
    clearTimeout(timer);
    entry.status = 'network_error';
    entry.error = e.message;
    failed++;
    return { ok: false, error: e.message, event: eventType, ts };
  }
}

function fireAsync(eventType, data, opts) {
  emitHubEvent(eventType, data, opts).catch(() => {});
}

function checkMilestones(tasks, agents) {
  const cur = computeMilestones(tasks, agents);
  if (!lastMilestones) {
    lastMilestones = cur;
    return null;
  }
  const diffs = {};
  let changed = false;
  for (const k of Object.keys(cur)) {
    if (Math.abs(cur[k] - lastMilestones[k]) >= 0.5) {
      diffs[k] = { prev: lastMilestones[k], next: cur[k] };
      changed = true;
    }
  }
  if (changed) {
    lastMilestones = cur;
    fireAsync('milestone.changed', { diffs, milestones: cur }, { dedupeKey: 'milestone:' + JSON.stringify(cur) });
    return diffs;
  }
  return null;
}

function getStatus() {
  return {
    configured: Boolean((process.env.HUB_WEBHOOK_URL || '').trim()),
    signed: Boolean((process.env.HUB_WEBHOOK_SECRET || '').trim()),
    delivered,
    failed,
    last_milestones: lastMilestones,
    recent: recent.slice(0, 10),
  };
}

module.exports = { emitHubEvent, fireAsync, computeMilestones, checkMilestones, getStatus, signStripeStyle };
