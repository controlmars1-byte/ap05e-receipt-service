#!/usr/bin/env node
'use strict';
// Mira → Agent Desk bridge (preview). Runs on the owner's PC only.
//
// Reads, read-only, through Mira's documented scriptable CLI ("mirasim ui-cli", the scriptable twin of the app):
//   usage     per-agent 5h / 7d windows and reset times
//   sessions  each session's run state (running / completed / incomplete) and model
//   relay     Mira plan ledger (used / budget)
//   schedule  Mira automations and their next run
// plus this space's own task records on this disk (~/.mirasim/chat/assistants.json, assistants/dispatched.json).
// It sends ONLY an allowlisted summary (names, models, task titles, states, times, percentages) — never prompts,
// message text, session keys, tokens or file contents — to POST /hub/mira-feed with its own bridge token.
// It never starts, stops or changes Mira work.
//
// Usage:
//   node scripts/mira-bridge.js --dry-run            print the snapshot, send nothing
//   node scripts/mira-bridge.js                      send once  (HUB_URL, MIRA_BRIDGE_TOKEN or MIRA_BRIDGE_TOKEN_FILE)
//   node scripts/mira-bridge.js --watch 60           send every 60 s (preview testing; production = one Mira Command automation)
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const HOME = os.homedir();
const MIRASIM = process.env.MIRASIM_BIN || path.join(HOME, '.mirasim/bin/mirasim');
const CHAT = process.env.MIRASIM_CHAT_DIR || path.join(HOME, '.mirasim/chat');
const PORT = process.env.MIRASIM_PORT || '4970';
const DONE_KEEP_MS = 48 * 3600 * 1000;
// Work run outside Mira (Virtual Desk AI is built in the owner's own Codex) is never shown as Mira work.
const EXCLUDE = new RegExp(process.env.MIRA_BRIDGE_EXCLUDE || 'virtual desk', 'i');

function cli(args) {
  return new Promise((resolve) => {
    execFile(MIRASIM, ['ui-cli', '--port', PORT].concat(args), { timeout: 30000, maxBuffer: 8 * 1024 * 1024, env: Object.assign({}, process.env) }, (err, out) => {
      if (err) return resolve(null);
      try { resolve(JSON.parse(out)); } catch (_) { resolve(null); }
    });
  });
}
function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return null; } }

const ENGINE = { claude: 'claude', codex: 'codex', grok: 'grok', gemini: 'gemini', antigravity: 'antigravity', kimi: 'kimi', qwen: 'qwen', opencode: 'opencode', pi: 'pi', zcode: 'zcode', dsh: 'dsh', minimax: 'minimax' };
const FUNDING = { credit: 'mira_credit', space: 'space_credit', account: 'own_account' };
function engineOf(agent) { return ENGINE[agent] || 'other'; }
function cleanModel(m) { return typeof m === 'string' && m ? m.replace(/\[[^\]]*\]$/, '') : null; }
function anonId(key) { return 'a_' + crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 16); }
function isoMs(ms) { return Number.isFinite(ms) ? new Date(ms).toISOString() : null; }

function projectName(workdir, workspaces) {
  if (!workdir) return 'Unknown';
  let best = null;
  for (const w of workspaces || []) {
    if (w && w.path && (workdir === w.path || workdir.startsWith(w.path + '/')) && (!best || w.path.length > best.path.length)) best = w;
  }
  if (best) return best.name;
  if (/\/\.mirasim\/assistants(\/|$)/.test(workdir)) return 'Mira space (no project folder)';
  return 'Unknown';
}

// Pure: inputs → snapshot. Every state is derived from a recorded fact; anything unproven is "unknown".
function buildSnapshot(input, nowMs) {
  const assistantsRaw = input.assistants;
  const assistants = Array.isArray(assistantsRaw) ? assistantsRaw : (assistantsRaw && (assistantsRaw.assistants || Object.values(assistantsRaw))) || [];
  const tasks = (input.dispatched && input.dispatched.tasks) || {};
  const sessions = new Map((input.sessions || []).map(s => [s.sessionKey, s]));
  const usageByEngine = new Map();
  for (const u of input.usage || []) {
    const engine = engineOf(u && u.agent);
    if (engine === 'other') continue;
    const windows = (u.ok && Array.isArray(u.windows) ? u.windows : []).map(w => ({ label: w.label, remaining_pct: w.remainingPercent, reset_at: w.resetAt, status: w.status === 'limit_reached' ? 'limit_reached' : w.status === 'warning' ? 'warning' : w.status === 'allowed' ? 'allowed' : 'unknown' }));
    usageByEngine.set(engine, { engine, plan: u.ok ? (u.planType || null) : null, status: u.ok ? (u.status === 'limit_reached' || u.status === 'warning' || u.status === 'allowed' ? u.status : 'unknown') : 'unknown', checked_at: u.capturedAt || null, windows });
  }

  const workers = [];
  const assignments = [];
  for (const a of assistants) {
    if (!a || !a.id || !a.name) continue;
    const wid = String(a.id);
    const engine = engineOf(a.agent);
    const funding = FUNDING[a.credit] || (a.credit == null || a.credit === 'auto' ? 'default' : 'unknown');
    const mine = Object.entries(tasks).filter(([, t]) => t && t.assistant === 'ai-' + wid).sort((x, y) => (y[1].at || 0) - (x[1].at || 0));
    let latestModel = null;
    const states = [];
    for (const [key, t] of mine) {
      if (EXCLUDE.test(t.title || '')) continue;
      const s = sessions.get(key);
      if (!latestModel && s && s.model) latestModel = cleanModel(s.model);
      let state = 'unknown';
      let completedMs = null;
      if (s && s.runState === 'running') state = 'working';
      else if (t.wrap || (t.collected && t.collected.state === 'done')) { state = 'done'; completedMs = (t.collected && t.collected.at) || (t.wrap && t.wrap.at) || null; }
      else if (t.report && t.report.n > 0) state = 'approval';
      else if (s && s.runState === 'incomplete') state = 'blocked';
      // A lapsed own-account allowance pauses unfinished, non-running work for that engine.
      const u = usageByEngine.get(engine);
      if ((state === 'blocked' || state === 'unknown') && funding === 'own_account' && u && u.status === 'limit_reached') state = 'usage_reset';
      if (state === 'done' && completedMs && nowMs - completedMs > DONE_KEEP_MS) continue;
      if (state === 'done' && !completedMs && t.at && nowMs - t.at > DONE_KEEP_MS) continue;
      states.push(state);
      assignments.push({
        id: anonId(key), worker_id: wid, title: t.title || 'Untitled task', project: projectName(t.workdir, input.workspaces),
        model: cleanModel(s && s.model) || cleanModel(a.model), state,
        started_at: isoMs(t.at), updated_at: isoMs(s && s.updatedAt), completed_at: isoMs(completedMs),
      });
    }
    const u = usageByEngine.get(engine);
    let indicator = 'unknown';
    if (states.includes('working')) indicator = 'working';
    else if (funding === 'own_account' && u && u.status === 'limit_reached') indicator = 'usage_reset';
    else if (states.includes('approval')) indicator = 'approval';
    else if (states.includes('blocked')) indicator = 'blocked';
    else if (a.on !== false) indicator = 'available';
    workers.push({ id: wid, name: a.name, engine, model: cleanModel(a.model) || latestModel, funding, indicator, enabled: a.on !== false });
  }

  const usedEngines = new Set(workers.map(w => w.engine));
  const usage = [];
  for (const e of usedEngines) usage.push(usageByEngine.get(e) || { engine: e, plan: null, status: 'unknown', checked_at: null, windows: [] });
  for (const [e, u] of usageByEngine) if (!usedEngines.has(e) && u.status !== 'unknown') usage.push(u);

  let credits = null;
  const r = input.relay && input.relay.usage;
  const w0 = r && r.ok && Array.isArray(r.windows) ? r.windows[0] : null;
  if (w0) {
    const reset = Date.parse(w0.resetAt);
    credits = { remaining_pct: w0.remainingPercent, used: w0.used, budget: w0.budget, window: w0.label, reset_at: Number.isFinite(reset) && reset - nowMs < 400 * 86400000 ? w0.resetAt : null, checked_at: r.capturedAt || null };
  }
  const schedules = (Array.isArray(input.schedule) ? input.schedule : []).map(s => ({ title: s.title || s.name, next_run_at: s.nextRunAt || s.nextRun || null, enabled: s.enabled !== false }));

  return { seq: nowMs, captured_at: new Date(nowMs).toISOString(), workers, assignments, usage, credits, schedules };
}

async function collect() {
  const [usage, sessions, relay, schedule, workspaces] = await Promise.all([
    cli(['usage']), cli(['sessions', '--scope', 'global', '--limit', '200']), cli(['relay']), cli(['schedule']), cli(['workspaces']),
  ]);
  return {
    usage: usage || [], sessions: sessions || [], relay, schedule: schedule || [], workspaces: workspaces || [],
    assistants: readJson(path.join(CHAT, 'assistants.json')), dispatched: readJson(path.join(CHAT, 'assistants/dispatched.json')),
  };
}

function bridgeToken() {
  if (process.env.MIRA_BRIDGE_TOKEN) return process.env.MIRA_BRIDGE_TOKEN.trim();
  const f = process.env.MIRA_BRIDGE_TOKEN_FILE || path.join(HOME, '.config/court-kingz/mira-bridge.token');
  try { return fs.readFileSync(f, 'utf8').trim(); } catch (_) { return ''; }
}

async function pushOnce(opts) {
  const snap = buildSnapshot(await collect(), Date.now());
  if (opts.dryRun) { process.stdout.write(JSON.stringify(snap, null, 2) + '\n'); return 0; }
  const token = bridgeToken();
  if (!token) { console.error('mira-bridge: no bridge token (MIRA_BRIDGE_TOKEN or token file)'); return 2; }
  const hub = (process.env.HUB_URL || 'http://127.0.0.1:10000').replace(/\/+$/, '');
  try {
    const r = await fetch(hub + '/hub/mira-feed', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify(snap), signal: AbortSignal.timeout(20000) });
    const j = await r.json().catch(() => ({}));
    console.log(new Date().toISOString() + ' mira-bridge: HTTP ' + r.status + ' seq=' + snap.seq + ' workers=' + snap.workers.length + ' assignments=' + snap.assignments.length + (j.changed === false ? ' (unchanged)' : '') + (j.error ? ' error=' + j.error : ''));
    return r.ok ? 0 : 1;
  } catch (e) { console.error('mira-bridge: hub unreachable: ' + e.message); return 1; }
}

async function main() {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const wi = argv.indexOf('--watch');
  if (wi === -1) { process.exitCode = await pushOnce({ dryRun }); return; }
  const every = Math.max(15, parseInt(argv[wi + 1], 10) || 60) * 1000;
  for (;;) { await pushOnce({ dryRun }); await new Promise(r => setTimeout(r, every)); }
}

if (require.main === module) main();
module.exports = { buildSnapshot, projectName, anonId };
