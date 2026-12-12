'use strict';
const crypto = require('crypto');

const DEDUPE_MS = 5000;
const TIMEOUT_MS = 3000;
const RECENT_MAX = 40;

const seen = new Map();
const recent = [];
let delivered = 0;
let failed = 0;
let lastMilestones = null;

// Capability matrix for smart Block Queue auto-routing
const CAPABILITIES = {
  GROK_BUILD:    ['code', 'build', 'deploy', 'decimate', 'lod', 'android', 'glb', 'shader', 'api', 'backend', 'bug', 'fix', 'git', 'render'],
  MASTER_GROK:   ['coord', 'hub', 'dashboard', 'props', 'odds', 'gambl', 'outlier', 'webhook', 'route', 'api', 'deploy', 'site'],
  DOT_CHIEF:     ['meshy', '3d', 'character', 'court kingz', 'face', 'rig', 'model', 'reaper', 'curry', 'alien'],
  DOT_TWO:       ['lod1', '3d', 'model', 'lol nba', 'curry', 'alien', 'reaper', 'mesh', 'texture', 'export'],
  DOT_TWO_THREE: ['lod1', '3d', 'model', 'nba street', 'runtime', 'mesh', 'export', 'court kingz'],
  DOT_THREE:     ['qa', 'loader', 'jpeg', 'png', 'verify', 'asset', 'compatibility', 'test', 'threejs'],
  GEMINI:        ['research', 'plan', 'design', 'spec', 'balance', 'curve', 'props', 'qa', 'audit', 'doc'],
  GROK_AGENT_3:  ['dashboard', 'ui', 'hub', 'css', 'theme', 'layout', 'qa', 'verify'],
};


// Owner instruction #22: every push payload starts with the canonical "<Agent Name> (lane <N>)" label.
const CANON_LANES = Object.freeze({
  DOT_CHIEF: [1, 'Astra'], DOT_TWO: [2, 'Dot 2'], DOT_TWO_THREE: [3, 'Dot 2.3'], DOT_THREE: [4, 'Dot 3'],
  GEMINI: [5, 'Gemini'], MASTER_GROK: [6, 'Master Bot'], GROK_BUILD: [7, 'Grok 4.7 Build'], GROK_AGENT_3: [8, 'Claude'],
  CLAUDE: [8, 'Claude'], DOT_1: [8, 'Claude'], DOT1: [8, 'Claude'], GROK_AGENT_FREE: [8, 'Claude'], ASTRA: [1, 'Astra'],
});
const canonLabel = (n, name) => name + ' (lane ' + n + ')';
function resolveLaneAgent(d) {
  const cands = [d.agent, d.lane_agent, d.assigned_to, d.from_agent, d.completed_by, d.claimed_by];
  for (const c of cands) { const k = String(c || '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_'); if (CANON_LANES[k]) return k; }
  if (typeof d.lane === 'number' || /^\d+$/.test(String(d.lane || ''))) { const n = Number(d.lane); const hit = Object.keys(CANON_LANES).find(k => CANON_LANES[k][0] === n && !['CLAUDE','DOT_1','DOT1','GROK_AGENT_FREE','ASTRA'].includes(k)); if (hit) return hit; }
  const m = /lane\s*(\d+(?:\.\d+)?)/i.exec(String(d.lane || ''));
  if (m) { const txt = String(d.lane).toLowerCase(); for (const k of ['DOT_CHIEF','DOT_TWO_THREE','DOT_TWO','DOT_THREE','GEMINI','MASTER_GROK','GROK_BUILD','GROK_AGENT_3']) if (txt.includes(CANON_LANES[k][1].toLowerCase())) return k; }
  return null;
}
function withAgentLabel(eventType, data) {
  const d = Object.assign({}, data);
  // scrub legacy slot-8 names everywhere in the payload
  for (const k of Object.keys(d)) if (typeof d[k] === 'string' && /dot 1\b|grok agent free|grok agent 3/i.test(d[k])) d[k] = d[k].replace(/Dot 1\b/gi, 'Claude').replace(/Grok Agent Free/gi, 'Claude').replace(/Grok Agent 3/gi, 'Claude');
  let label;
  const key = resolveLaneAgent(d);
  if (key) label = canonLabel(CANON_LANES[key][0], CANON_LANES[key][1]);
  else if (eventType === 'drive.changed' || eventType === 'drive.event') label = canonLabel(6, 'Master Bot') + ' · Drive monitor';
  else if (eventType === 'deploy.failed') label = canonLabel(7, 'Grok 4.7 Build') + ' · Render deploy';
  else label = canonLabel(6, 'Master Bot') + ' · Hub V2';
  const headline = label + ' — ' + eventType + (d.test ? ' (test)' : '');
  return { agent_label: label, headline, data: d };
}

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

function computeQueueDepth(tasks) {
  const tList = Array.isArray(tasks) ? tasks : [];
  let pending = 0, in_progress = 0, completed = 0, blocked = 0;
  const by_agent = {};
  for (const t of tList) {
    const st = String(t.status || '').toLowerCase();
    const isBlk = st === 'blocked' || String(t.task_id || '').startsWith('BLK-');
    if (isBlk && st !== 'done' && st !== 'completed' && st !== 'resolved') blocked++;
    if (st === 'done' || st === 'completed' || st === 'resolved' || st === 'closed') completed++;
    else if (st === 'in_progress' || st === 'claimed' || st === 'active') in_progress++;
    else pending++;
    const owner = t.assigned_to || t.claimed_by || 'UNASSIGNED';
    if (st !== 'done' && st !== 'completed' && st !== 'resolved') {
      by_agent[owner] = (by_agent[owner] || 0) + 1;
    }
  }
  return { total: tList.length, pending, in_progress, completed, blocked, by_agent };
}

function matchCapableAgent(text, agents, excludeAgent) {
  const hay = String(text || '').toLowerCase();
  const list = Array.isArray(agents) ? agents : [];
  const candidates = list.filter((a) => a && a.agent && a.agent !== excludeAgent);

  let best = null;
  let bestScore = -1e9;
  for (const a of candidates) {
    const kws = CAPABILITIES[a.agent] || [];
    let kwScore = 0;
    const matched = [];
    for (const kw of kws) {
      if (hay.includes(kw)) { kwScore += 10; matched.push(kw); }
    }
    const available = !a.sleeping && !a.paused && (a.clock_state === 'CLOCKED ON' || a.status === 'active');
    const availBonus = available ? 25 : -10;
    const loadPenalty = Math.min(15, (Array.isArray(a.pending_tasks) ? a.pending_tasks.length : 0));
    const score = kwScore + availBonus - loadPenalty;
    if (score > bestScore) {
      bestScore = score;
      best = { agent: a.agent, score, available, matched_capabilities: matched };
    }
  }
  return best || { agent: 'MASTER_GROK', score: 0, available: true, matched_capabilities: [] };
}

async function emitHubEvent(eventType, data, opts = {}) {
  const url = (process.env.HUB_WEBHOOK_URL || '').trim();
  const secret = (process.env.HUB_WEBHOOK_SECRET || '').trim();
  const ts = new Date().toISOString();
  const labeled = withAgentLabel(eventType, data || {});
  const payload = Object.assign({ agent_label: labeled.agent_label, headline: labeled.headline, message: labeled.headline, event: eventType, ts, source: 'hub-v2' }, labeled.data);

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
    recent: recent.slice(0, 15),
  };
}

// hooks.fire(): awaited delivery (returns the delivery result)
const fire = (eventType, data, opts) => emitHubEvent(eventType, data, opts);

module.exports = { withAgentLabel, CANON_LANES, emitHubEvent, fire, fireAsync, computeMilestones, computeQueueDepth, matchCapableAgent, checkMilestones, getStatus, signStripeStyle, CAPABILITIES };
