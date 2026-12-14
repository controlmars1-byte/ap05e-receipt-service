'use strict';
// Agent Swap (Sleep/Wake page): handoff snapshots, replacement activation, low-power mode, usage meters,
// escalation targets and the Master Bot auto-sleep threshold. Additive module: own tables, own /hub/swap/* + /hub/usage routes.
// Never invents usage numbers: meters are manual values with an "as of" time, or an honest "not measured" label.

const AGENT_INFO = Object.freeze({
  MASTER_GROK:   { name: 'Master Bot',      kind: 'cloud', provider: 'Grok Bot',   meter: 'manual',     where: 'Cloud Grok Bot agent (not a laptop process)' },
  DOT_CHIEF:     { name: 'Chief of Dot',    kind: 'cloud', provider: 'ChatGPT',    meter: 'not_measured', where: 'ChatGPT agent with a Hub token' },
  GROK_AGENT_3:  { name: 'Claude',          kind: 'cloud', provider: 'Claude',     meter: 'not_measured', where: 'Cloud agent' },
  GEMINI:        { name: 'Gemini',          kind: 'cloud', provider: 'Gemini',     meter: 'not_measured', where: 'Cloud agent' },
  GROK_BUILD:    { name: 'Grok 4.7 Build',  kind: 'cloud', provider: 'Grok',       meter: 'not_measured', where: 'Cloud agent' },
  QUINN:         { name: 'Quinn (QN)',      kind: 'local', provider: 'local Qwen (qwen3.5:4b)', meter: 'local', where: 'mars-Latitude-5300 user services quinn-ollama, quinn-hub-worker, quinn-voice',
                   low_power_model: 'qwen3:4b-instruct', files: ['~/research-inbox/qn/', '~/.local/state/quinn/hub-worker.log', '~/.config/quinn/quinn.env'] },
  DOT_TWO:       { name: 'Dot 2',           kind: 'lane',  provider: 'Hub lane worker', meter: 'not_measured', where: 'Hub lane worker (box /workspace/workers/dot-two)', files: ['/workspace/workers/dot-two/'] },
  DOT_TWO_THREE: { name: 'Dot 2.3',         kind: 'lane',  provider: 'Hub lane worker', meter: 'not_measured', where: 'Hub lane worker (box /workspace/workers/dot-two-three)', files: ['/workspace/workers/dot-two-three/'] },
  DOT_THREE:     { name: 'Dot 3',           kind: 'lane',  provider: 'Hub lane worker', meter: 'not_measured', where: 'Hub lane worker (box /workspace/workers/dot-three)', files: ['/workspace/workers/dot-three/'] },
});
// Escalate / wake targets per tile. QN (local) escalates to the cloud agents when a task is too hard or usage is low.
const ESCALATE = Object.freeze({
  QUINN: ['MASTER_GROK', 'DOT_CHIEF', 'GROK_AGENT_3'],
  MASTER_GROK: ['QUINN', 'DOT_CHIEF', 'GROK_AGENT_3'],
  DOT_CHIEF: ['QUINN', 'MASTER_GROK', 'GROK_AGENT_3'],
});
const DEFAULT_REPLACEMENT = Object.freeze({ MASTER_GROK: 'DOT_CHIEF' });
const AUTO_SLEEP_DEFAULT = Object.freeze({ agent: 'MASTER_GROK', threshold_left_pct: 10, target: 'QUINN', armed: false });
const POLL = Object.freeze({ normal: { poll_interval_s: 10, heartbeat_interval_s: 20, background_checks: 'normal' }, low: { poll_interval_s: 60, heartbeat_interval_s: 60, background_checks: 'reduced' } });

const num = v => { if (v === undefined || v === null || v === '') return null; const n = Number(v); return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n * 10) / 10)) : null; };
const iso = v => v ? new Date(v).toISOString() : null;
const mel = v => v ? new Date(v).toLocaleString('en-AU', { timeZone: 'Australia/Melbourne', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }) + ' AEDT' : null;
const str = (v, max) => (v === undefined || v === null || v === '') ? null : String(v).slice(0, max);
const list = (v, maxItems, maxLen) => (Array.isArray(v) ? v : (typeof v === 'string' && v.trim() ? v.split(/\n+/) : [])).map(x => String(x).trim().slice(0, maxLen)).filter(Boolean).slice(0, maxItems);

function meterView(agent, row) {
  const info = AGENT_INFO[agent] || { meter: 'not_measured', provider: 'unknown' };
  if (row && (row.left_pct !== null || row.used_pct !== null)) {
    const left = row.left_pct !== null && row.left_pct !== undefined ? Number(row.left_pct) : (row.used_pct !== null ? Math.round((100 - Number(row.used_pct)) * 10) / 10 : null);
    const used = row.used_pct !== null && row.used_pct !== undefined ? Number(row.used_pct) : (left !== null ? Math.round((100 - left) * 10) / 10 : null);
    return { measured: true, label: (row.provider || info.provider) + ' weekly usage', used_pct: used, left_pct: left, resets_at: iso(row.resets_at), resets_at_melbourne: mel(row.resets_at),
      as_of: iso(row.as_of), as_of_melbourne: mel(row.as_of), note: row.note || null, source: 'manual (POST /hub/usage)' };
  }
  if (info.meter === 'local') return { measured: false, label: 'local, no limit' };
  if (info.meter === 'manual') return { measured: false, label: info.provider + ', no figure entered yet' };
  return { measured: false, label: info.provider + ', not measured' };
}
function autoSleepView(meterRow, asleep) {
  const cfg = Object.assign({}, AUTO_SLEEP_DEFAULT);
  if (meterRow) {
    if (meterRow.auto_sleep_threshold_left_pct !== null && meterRow.auto_sleep_threshold_left_pct !== undefined) cfg.threshold_left_pct = Number(meterRow.auto_sleep_threshold_left_pct);
    if (meterRow.auto_sleep_target) cfg.target = meterRow.auto_sleep_target;
    if (meterRow.auto_sleep_armed !== null && meterRow.auto_sleep_armed !== undefined) cfg.armed = !!meterRow.auto_sleep_armed;
  }
  const m = meterView(cfg.agent, meterRow);
  const left = m.measured ? m.left_pct : null;
  const below = left !== null && left < cfg.threshold_left_pct;
  return Object.assign(cfg, { current_left_pct: left, as_of: m.as_of || null, below_threshold: below, already_asleep: !!asleep,
    action_due: below && cfg.armed && !asleep,
    rule: 'When ' + cfg.agent + ' weekly usage left < ' + cfg.threshold_left_pct + '% and armed=true: write handoff, sleep ' + cfg.agent + ', activate ' + cfg.target + '. A laptop watcher (agent-swap-controller) performs it; the Hub never auto-sleeps by itself.' });
}
function lowPowerView(agent, low) {
  const p = Object.assign({}, low ? POLL.low : POLL.normal, { low_power: !!low });
  const info = AGENT_INFO[agent];
  if (info && info.low_power_model) p.model = low ? info.low_power_model : null;
  return p;
}
function renderMarkdown(s) {
  const L = [];
  L.push('# Handoff: ' + s.agent_name + ' (' + s.agent + ')', '', '- Written: ' + s.created_at_melbourne + ' (' + s.created_at + ')', '- By: ' + s.created_by + (s.reason ? ' — ' + s.reason : ''));
  if (s.replacement) L.push('- Replacement: ' + s.replacement + (s.low_power ? ' (low power)' : ''));
  L.push('', '## Current task', '- ' + (s.current_task || 'Idle / none reported') + (s.progress_pct !== null && s.progress_pct !== undefined ? ' — ' + s.progress_pct + '%' : '') + (s.progress_label ? ' — ' + s.progress_label : ''));
  L.push('', '## Recent decisions'); (s.decisions.length ? s.decisions : ['(none supplied)']).forEach(x => L.push('- ' + x));
  L.push('', '## Open items'); (s.open_items.length ? s.open_items.map(t => typeof t === 'string' ? t : (t.task_id + ' [' + t.status + '] ' + (t.title || ''))) : ['(none)']).forEach(x => L.push('- ' + x));
  L.push('', '## Recent activity / heartbeat');
  L.push('- Last heartbeat: ' + (s.heartbeat_age_s === null ? 'none recorded' : s.heartbeat_age_s + ' s before sleep'));
  s.recent_activity.forEach(x => L.push('- ' + x));
  if (s.note) L.push('', '## Note', s.note);
  L.push('', '## File paths'); (s.files.length ? s.files : ['(none)']).forEach(x => L.push('- ' + x));
  L.push('', '_Incoming agent: read this before acting, then POST /hub/swap/handoff/ack._');
  return L.join('\n');
}

function create({ CONTROL_AGENTS, normAgent, readControls, sleepWake, CHIEFS }) {
  let ensured = false;
  async function ensure(pool) {
    if (ensured) return;
    await pool.query('CREATE TABLE IF NOT EXISTS hub_agent_handoffs (id bigserial PRIMARY KEY, agent text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), created_by text NOT NULL, reason text, snapshot jsonb NOT NULL DEFAULT \'{}\'::jsonb, markdown text NOT NULL DEFAULT \'\')');
    await pool.query('CREATE INDEX IF NOT EXISTS hub_agent_handoffs_agent_idx ON hub_agent_handoffs (agent, id DESC)');
    await pool.query('CREATE TABLE IF NOT EXISTS hub_agent_swap (agent text PRIMARY KEY, low_power boolean NOT NULL DEFAULT false, replaced_by text, replacing text, pending_handoff_id bigint, handoff_acked_at timestamptz, updated_by text, updated_at timestamptz NOT NULL DEFAULT now())');
    await pool.query('CREATE TABLE IF NOT EXISTS hub_usage_meters (agent text PRIMARY KEY, provider text, used_pct numeric, left_pct numeric, resets_at timestamptz, as_of timestamptz, note text, auto_sleep_threshold_left_pct numeric, auto_sleep_target text, auto_sleep_armed boolean, updated_by text, updated_at timestamptz NOT NULL DEFAULT now())');
    ensured = true;
  }
  const valid = a => CONTROL_AGENTS.includes(a);
  async function buildSnapshot(pool, agent, by, b, extra) {
    const q = (s, v) => pool.query(s, v).then(r => r.rows).catch(() => []);
    const [hb, prg, tasks, clk, evs] = await Promise.all([
      q('SELECT last_task_id, EXTRACT(EPOCH FROM now() - last_persisted_at)::int AS age_s FROM hub_heartbeats WHERE agent = $1', [agent]),
      q('SELECT progress_pct, progress_label FROM hub_agent_progress WHERE agent = $1', [agent]),
      q("SELECT task_id, title, status FROM hub_tasks WHERE (assigned_to = $1 AND status = 'open') OR (claimed_by = $1 AND status = 'claimed') ORDER BY created_at DESC LIMIT 15", [agent]),
      q('SELECT action, note, created_at FROM hub_clock_events WHERE agent = $1 ORDER BY created_at DESC, id DESC LIMIT 5', [agent]),
      q('SELECT ts, type, task_id FROM hub_events WHERE agent = $1 ORDER BY event_id DESC LIMIT 8', [agent]),
    ]);
    const now = new Date();
    const info = AGENT_INFO[agent] || { name: agent, files: [] };
    const s = {
      agent, agent_name: info.name || agent, created_at: now.toISOString(), created_at_melbourne: mel(now), created_by: by, reason: str(b.reason, 200) || (extra && extra.reason) || 'Sleep button',
      replacement: extra && extra.replacement || null, low_power: !!(extra && extra.low_power),
      current_task: str(b.task_id, 120) || (hb[0] && hb[0].last_task_id) || null,
      progress_pct: prg[0] ? Number(prg[0].progress_pct) : null, progress_label: prg[0] ? prg[0].progress_label : null,
      decisions: list(b.decisions, 20, 300),
      open_items: list(b.open_items, 20, 300).concat(tasks.map(t => ({ task_id: t.task_id, title: String(t.title || '').slice(0, 160), status: t.status }))),
      heartbeat_age_s: hb[0] ? hb[0].age_s : null,
      recent_activity: clk.map(c => mel(c.created_at) + ' clock ' + c.action + (c.note ? ': ' + String(c.note).slice(0, 160) : ''))
        .concat(evs.map(e => mel(e.ts) + ' event ' + e.type + (e.task_id ? ' ' + e.task_id : ''))),
      note: str(b.note, 1500), files: list(b.files, 20, 200).concat(info.files || []), where: info.where || null,
    };
    s.markdown = renderMarkdown(s);
    return s;
  }
  async function writeHandoff(pool, agent, by, b, extra) {
    const s = await buildSnapshot(pool, agent, by, b, extra);
    const md = s.markdown; delete s.markdown;
    const { rows: [r] } = await pool.query('INSERT INTO hub_agent_handoffs (agent, created_by, reason, snapshot, markdown) VALUES ($1,$2,$3,$4::jsonb,$5) RETURNING id, created_at', [agent, by, s.reason, JSON.stringify(s), md]);
    return { id: Number(r.id), agent, created_at: iso(r.created_at), created_at_melbourne: mel(r.created_at), snapshot: s, markdown: md };
  }
  async function upsertSwap(pool, agent, by, fields) {
    const cols = Object.keys(fields);
    const sets = cols.map((c, i) => c + ' = $' + (i + 3)).join(', ');
    await pool.query('INSERT INTO hub_agent_swap (agent, updated_by, updated_at' + (cols.length ? ', ' + cols.join(', ') : '') + ') VALUES ($1,$2,now()' + cols.map((c, i) => ', $' + (i + 3)).join('') + ') ' +
      'ON CONFLICT (agent) DO UPDATE SET updated_by = EXCLUDED.updated_by, updated_at = now()' + (sets ? ', ' + sets : ''), [agent, by].concat(cols.map(c => fields[c])));
  }
  async function readState(pool) {
    await ensure(pool);
    const [ctl, swaps, meters, lastHo] = await Promise.all([readControls(pool), pool.query('SELECT * FROM hub_agent_swap'), pool.query('SELECT * FROM hub_usage_meters'),
      pool.query('SELECT DISTINCT ON (agent) agent, id, created_at, created_by, reason FROM hub_agent_handoffs ORDER BY agent, id DESC')]);
    const sw = Object.fromEntries(swaps.rows.map(r => [r.agent, r]));
    const mt = Object.fromEntries(meters.rows.map(r => [r.agent, r]));
    const ho = Object.fromEntries(lastHo.rows.map(r => [r.agent, r]));
    const agents = CONTROL_AGENTS.map(a => {
      const c = ctl.agents[a] || {}; const s = sw[a] || {}; const info = AGENT_INFO[a] || { name: a, kind: 'unknown', provider: 'unknown' };
      return { agent: a, name: info.name, kind: info.kind, provider: info.provider, where: info.where || null, run_state: c.run_state || 'active', sleeping: !!c.sleeping, paused: !!c.paused,
        low_power: !!s.low_power, power: lowPowerView(a, !!s.low_power), replaced_by: s.replaced_by || null, replacing: s.replacing || null,
        pending_handoff_id: s.pending_handoff_id ? Number(s.pending_handoff_id) : null, handoff_acked_at: iso(s.handoff_acked_at),
        last_handoff: ho[a] ? { id: Number(ho[a].id), created_at: iso(ho[a].created_at), created_at_melbourne: mel(ho[a].created_at), by: ho[a].created_by, reason: ho[a].reason } : null,
        usage: meterView(a, mt[a]), escalate_to: ESCALATE[a] || CONTROL_AGENTS.filter(x => x !== a), default_replacement: DEFAULT_REPLACEMENT[a] || a,
        sleep_effect: sleepEffect(a), updated_at: iso(s.updated_at) };
    });
    const ms = agents.find(x => x.agent === 'MASTER_GROK');
    return { ok: true, ts: new Date().toISOString(), agents, auto_sleep: autoSleepView(mt.MASTER_GROK, ms && ms.sleeping), escalate: ESCALATE };
  }
  function sleepEffect(a) {
    const info = AGENT_INFO[a] || {};
    if (info.kind === 'local') return 'Hub: claims blocked. Laptop controller stops quinn-hub-worker, quinn-voice and quinn-ollama within ~30 s; Activate starts them again (low power: smaller model ' + info.low_power_model + ', 60 s poll).';
    if (a === 'MASTER_GROK') return 'Hub flag only: Master Bot lane stops claiming Hub tasks and shows asleep. It cannot pause Grok Bot routines or stop the app answering if Tiffany talks to it directly.';
    if (info.kind === 'cloud') return 'Hub flag only: its Hub token can no longer claim tasks. The ' + info.provider + ' service itself is not stopped.';
    return 'Hub: claims blocked (worker gets 409 SLEEPING). The box worker process keeps running idle.';
  }
  async function doSleep(pool, by, target, b, extra) {
    await ensure(pool);
    const handoff = await writeHandoff(pool, target, by, b, extra);
    const ctl = await readControls(pool);
    if (!(ctl.agents[target] && ctl.agents[target].sleeping)) {
      await sleepWake(by, target, true, { task_id: b.task_id, note: 'Swap sleep; handoff #' + handoff.id + ' written', context: 'handoff #' + handoff.id });
    }
    await upsertSwap(pool, target, by, extra && extra.replacement ? { replaced_by: extra.replacement } : {});
    return handoff;
  }
  async function doActivate(pool, by, target, from, low) {
    await ensure(pool);
    const ctl = await readControls(pool);
    const rec = ctl.agents[target] || {};
    let woke = false;
    if (rec.sleeping || rec.paused) { await sleepWake(by, target, false, {}); woke = true; }
    let ho = null;
    const src = from && from !== target ? from : target;
    const { rows: [h] } = await pool.query('SELECT id FROM hub_agent_handoffs WHERE agent = $1 ORDER BY id DESC LIMIT 1', [src]);
    if (h) ho = Number(h.id);
    await upsertSwap(pool, target, by, { low_power: !!low, replacing: from && from !== target ? from : null, replaced_by: null, pending_handoff_id: ho, handoff_acked_at: null });
    if (from && from !== target) await upsertSwap(pool, from, by, { replaced_by: target });
    return { agent: target, woke, was_already_awake: !woke, low_power: !!low, power: lowPowerView(target, !!low), pending_handoff_id: ho, handoff_from: ho ? src : null };
  }
  async function readHandoff(pool, agent, id) {
    await ensure(pool);
    let hid = id;
    if (!hid) { const { rows: [s] } = await pool.query('SELECT pending_handoff_id FROM hub_agent_swap WHERE agent = $1', [agent]); hid = s && s.pending_handoff_id; }
    const { rows: [h] } = hid ? await pool.query('SELECT * FROM hub_agent_handoffs WHERE id = $1', [hid]) : await pool.query('SELECT * FROM hub_agent_handoffs WHERE agent = $1 ORDER BY id DESC LIMIT 1', [agent]);
    if (!h) return null;
    return { id: Number(h.id), agent: h.agent, created_at: iso(h.created_at), created_at_melbourne: mel(h.created_at), created_by: h.created_by, reason: h.reason, snapshot: h.snapshot, markdown: h.markdown };
  }

  async function route({ req, res, p, url, pool, send, readJson, identify, CORS, ready }) {
    if (!(p === '/hub/usage' || p.startsWith('/hub/swap/'))) return false;
    if (!ready) return send(res, 503, { ok: false, error: 'hub postgres not connected' }, CORS), true;
    if (req.method === 'GET' && p === '/hub/swap/state') return send(res, 200, await readState(pool), Object.assign({ 'Cache-Control': 'no-store' }, CORS)), true;
    if (req.method === 'GET' && p === '/hub/usage') { const st = await readState(pool); return send(res, 200, { ok: true, meters: Object.fromEntries(st.agents.map(a => [a.agent, a.usage])), auto_sleep: st.auto_sleep }, CORS), true; }
    const by = identify(req);
    if (!by) return send(res, 401, { ok: false, error: 'missing or invalid bearer token' }, CORS), true;
    if (req.method === 'GET' && p === '/hub/swap/handoff') {
      const a = normAgent(url.searchParams.get('agent') || by); const id = parseInt(url.searchParams.get('id') || '', 10) || null;
      if (!valid(a)) return send(res, 400, { ok: false, error: 'unknown agent' }, CORS), true;
      const h = await readHandoff(pool, a, id);
      return send(res, 200, { ok: true, agent: a, handoff: h }, CORS), true;
    }
    if (req.method !== 'POST') return send(res, 404, { ok: false, error: 'not found' }, CORS), true;
    const body = await readJson(req); const b = body && typeof body === 'object' ? body : {};
    const target = normAgent(b.agent || by);
    if (!valid(target)) return send(res, 400, { ok: false, error: 'agent must be one of ' + CONTROL_AGENTS.join(', ') }, CORS), true;
    if (p === '/hub/swap/sleep') {
      const repl = b.replacement ? normAgent(b.replacement) : null;
      if (repl && !valid(repl)) return send(res, 400, { ok: false, error: 'unknown replacement' }, CORS), true;
      const handoff = await doSleep(pool, by, target, b, { replacement: repl, low_power: !!b.low_power, reason: str(b.reason, 200) });
      let activated = null;
      if (repl && repl !== target) activated = await doActivate(pool, by, repl, target, !!b.low_power);
      return send(res, 200, { ok: true, agent: target, sleeping: true, handoff: { id: handoff.id, created_at: handoff.created_at, created_at_melbourne: handoff.created_at_melbourne, markdown: handoff.markdown }, activated, state: await readState(pool) }, CORS), true;
    }
    if (p === '/hub/swap/activate') {
      const from = b.from ? normAgent(b.from) : null;
      if (from && !valid(from)) return send(res, 400, { ok: false, error: 'unknown from agent' }, CORS), true;
      const out = await doActivate(pool, by, target, from, !!b.low_power);
      return send(res, 200, Object.assign({ ok: true }, out, { state: await readState(pool) }), CORS), true;
    }
    if (p === '/hub/swap/handoff/ack') {
      await ensure(pool); await upsertSwap(pool, target, by, { handoff_acked_at: new Date().toISOString() });
      return send(res, 200, { ok: true, agent: target, acked: true }, CORS), true;
    }
    if (p === '/hub/usage') {
      if (!(CHIEFS.includes(by) || by === target)) return send(res, 403, { ok: false, error: 'only a chief token or the agent itself may update its usage meter' }, CORS), true;
      await ensure(pool);
      const asOf = b.as_of ? new Date(b.as_of) : new Date();
      const resets = b.resets_at ? new Date(b.resets_at) : null;
      if (isNaN(asOf) || (resets && isNaN(resets))) return send(res, 400, { ok: false, error: 'invalid as_of or resets_at' }, CORS), true;
      const thr = b.auto_sleep_threshold_left_pct !== undefined ? num(b.auto_sleep_threshold_left_pct) : undefined;
      const tgt = b.auto_sleep_target ? normAgent(b.auto_sleep_target) : undefined;
      if (tgt && !valid(tgt)) return send(res, 400, { ok: false, error: 'unknown auto_sleep_target' }, CORS), true;
      const used = num(b.used_pct), left = num(b.left_pct);
      await pool.query('INSERT INTO hub_usage_meters (agent, provider, used_pct, left_pct, resets_at, as_of, note, auto_sleep_threshold_left_pct, auto_sleep_target, auto_sleep_armed, updated_by, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now()) ' +
        'ON CONFLICT (agent) DO UPDATE SET provider = COALESCE(EXCLUDED.provider, hub_usage_meters.provider), used_pct = COALESCE(EXCLUDED.used_pct, hub_usage_meters.used_pct), left_pct = COALESCE(EXCLUDED.left_pct, hub_usage_meters.left_pct), resets_at = COALESCE(EXCLUDED.resets_at, hub_usage_meters.resets_at), ' +
        'as_of = CASE WHEN EXCLUDED.used_pct IS NOT NULL OR EXCLUDED.left_pct IS NOT NULL THEN EXCLUDED.as_of ELSE hub_usage_meters.as_of END, note = COALESCE(EXCLUDED.note, hub_usage_meters.note), auto_sleep_threshold_left_pct = COALESCE(EXCLUDED.auto_sleep_threshold_left_pct, hub_usage_meters.auto_sleep_threshold_left_pct), ' +
        'auto_sleep_target = COALESCE(EXCLUDED.auto_sleep_target, hub_usage_meters.auto_sleep_target), auto_sleep_armed = COALESCE(EXCLUDED.auto_sleep_armed, hub_usage_meters.auto_sleep_armed), updated_by = EXCLUDED.updated_by, updated_at = now()',
        [target, str(b.provider, 60) || (AGENT_INFO[target] && AGENT_INFO[target].provider) || null, used, left, resets, (used !== null || left !== null) ? asOf : null, str(b.note, 300), thr === undefined ? null : thr, tgt || null, typeof b.auto_sleep_armed === 'boolean' ? b.auto_sleep_armed : null, by]);
      const st = await readState(pool);
      return send(res, 200, { ok: true, agent: target, usage: st.agents.find(x => x.agent === target).usage, auto_sleep: st.auto_sleep }, CORS), true;
    }
    return send(res, 404, { ok: false, error: 'not found' }, CORS), true;
  }
  return { route, readState, ensure };
}
module.exports = { create, meterView, autoSleepView, lowPowerView, renderMarkdown, AGENT_INFO, ESCALATE, AUTO_SLEEP_DEFAULT };
