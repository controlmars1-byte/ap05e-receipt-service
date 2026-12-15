#!/usr/bin/env node
'use strict';
// COURT KINGZ team autopilot CLI. Master Grok's scheduled wake-up runs `tick`; everything else is for people and tests.
//   status [--agent A]            queue, lanes, last wake-ups (A: one agent's assignment, inputs, result location)
//   add --title T --workspace W --plan LOCAL_QWEN:format,CLOUD_REVIEW:review [--id ID] [--input PATH ...]
//   tick [--trigger T]            one dispatcher pass: hold check, stale-run reaping, start one task per free lane
//   hold on [why] | hold off      local emergency hold (pauses autopilot without touching the schedule)
//   run TASK RUN                  internal: one lane process (spawned detached by tick)
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const q = require('../teamQueue');

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : d; };
const opts = k => args.reduce((a, v, i) => (v === '--' + k ? a.concat(args[i + 1]) : a), []);
const sydney = iso => iso ? new Date(iso).toLocaleString('en-AU', { timeZone: 'Australia/Sydney', hour12: false }) : null;
const out = o => process.stdout.write(JSON.stringify(o, null, 1) + '\n');

function hubUrl() {
  if (process.env.HUB_URL) return process.env.HUB_URL;
  try { const m = /^HUB=(.+)$/m.exec(fs.readFileSync(path.join(require('os').homedir(), '.config', 'quinn', 'quinn.env'), 'utf8')); if (m) return m[1].trim(); } catch (_) {}
  return 'https://ap05e-receipt-service.onrender.com';
}

// Agent Desk per-agent Pause (read-only GET /hub/state). Unreachable desk => lanes with a desk identity stay held.
async function deskPaused() {
  if (process.env.TEAM_DESK === 'off') return { paused: new Set(), note: 'desk check off (test)' };
  try {
    const r = await fetch(hubUrl() + '/hub/state', { signal: AbortSignal.timeout(Number(process.env.TEAM_DESK_TIMEOUT_MS) || 70000) });
    const j = await r.json(); const ag = (j.hub && j.hub.controls && j.hub.controls.agents) || {};
    const paused = new Set(Object.entries(ag).filter(([, v]) => v && v.paused).map(([k]) => k));
    return { paused, note: 'desk read ok' };
  } catch (e) {
    const desks = Object.values(q.AGENTS).map(a => a.desk).filter(Boolean);
    return { paused: new Set(desks), note: 'desk unreachable (' + e.message + '); desk-linked lanes held' };
  }
}

function inboxes(s) {
  const d = path.join(q.dir(), 'inbox'); fs.mkdirSync(d, { recursive: true });
  for (const [a, info] of Object.entries(q.AGENTS)) {
    const mine = Object.values(s.tasks).filter(t => t.owner === a && ['active', 'pending', 'waiting'].includes(t.status));
    const esc = info.role === 'support' || info.role === 'decisions' ? s.escalations.filter(e => e.status === 'needs-decision') : [];
    const lines = ['# ' + info.name + ' (' + a + ') - ' + info.role, 'Reached via: ' + info.reach, ''];
    if (!mine.length && !esc.length) lines.push('No assignment.');
    for (const t of mine) {
      lines.push('## ' + t.id + ' [' + t.status + '] ' + t.title, '- Workspace: ' + t.workspace, '- Your step: ' + t.plan[t.step].action + ' (step ' + (t.step + 1) + '/' + t.plan.length + ')');
      lines.push('- Inputs: ' + (t.results.length ? t.results[t.results.length - 1].result_path : t.inputs.join(', ')));
      lines.push('- Leave result in: ' + t.evidence_dir, '');
    }
    for (const e of esc) lines.push('## Escalation ' + e.id + ' for ' + e.task_id + ': ' + e.reason + ' (decision: ' + e.decision_owner + ')');
    fs.writeFileSync(path.join(d, a + '.md'), lines.join('\n') + '\n');
  }
}

async function tick() {
  const desk = await deskPaused();
  const plan = q.withLock(s => { const t = q.planTick(s, { trigger: opt('trigger', 'manual'), deskPaused: desk.paused }); t.desk = desk.note; return t; });
  for (const st of plan.start) {
    const log = fs.openSync(path.join(q.dir(), st.run_id + '.log'), 'a');
    const child = spawn(process.execPath, [__filename, 'run', st.task_id, st.run_id], { detached: true, stdio: ['ignore', log, log], env: process.env });
    child.unref(); st.pid = child.pid;
    q.withLock(s => q.setPid(s, st.task_id, st.run_id, child.pid));
  }
  q.withLock(s => { const last = s.ticks[s.ticks.length - 1]; if (last && last.at === plan.at) { last.desk = desk.note; last.start = plan.start; } inboxes(s); });
  out(Object.assign({ result: plan.held ? 'HELD' : plan.empty ? 'QUEUE EMPTY' : plan.start.length ? 'STARTED' : 'NOTHING TO START', at_sydney: sydney(plan.at) }, plan));
}

const strip = t => String(t || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
const RATE = /rate.?limit|429|usage limit|quota|too many requests/i;

function a8Template() {
  const spec = fs.readFileSync(path.join(q.WORKSPACES['NBA Props Research'].path, 'DOT-CHIEF-15-FILTER-SPEC.md'), 'utf8');
  const m = /### A8[\s\S]*?```\n([\s\S]*?)```/.exec(spec); return m ? m[1] : '';
}

async function localQwenFormat(t) {
  const src = t.inputs.map(p => '--- ' + p + ' ---\n' + fs.readFileSync(p, 'utf8')).join('\n');
  const prompt = 'You format COURT KINGZ NBA prop research notes. Rules: copy only facts that appear in the source note; never invent a stat, line, odds or player; ' +
    'for every template field the source does not give, write "not shown"; keep every source URL exactly; end with a "DATA GAPS" list naming each missing item. ' +
    'No betting advice, no bet slip.\n\nTEMPLATE (A8 exact report format):\n' + a8Template() + '\nSOURCE NOTE:\n' + src + '\n\nWrite the formatted note now.';
  const url = (process.env.QUINN_OLLAMA || 'http://127.0.0.1:11435') + '/api/generate';
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(600000),
    // stream: a CPU run can take longer than fetch's 5-minute header timeout
    body: JSON.stringify({ model: process.env.LOCAL_QWEN_MODEL || 'qwen-props-8k', prompt, stream: true, options: { temperature: 0, num_ctx: 8192 } }) });
  if (!r.ok) { const e = new Error('ollama ' + r.status + ': ' + (await r.text()).slice(0, 200)); e.rate = r.status === 429; throw e; }
  let buf = '', text = '', j = {};
  for await (const chunk of r.body) {
    buf += Buffer.from(chunk).toString('utf8'); let nl;
    while ((nl = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1); if (!line) continue; const o = JSON.parse(line); if (o.error) throw new Error('ollama: ' + o.error); text += o.response || ''; if (o.done) j = o; }
  }
  j.model = j.model || process.env.LOCAL_QWEN_MODEL || 'qwen-props-8k';
  const body = strip(text);
  if (!body) throw new Error('empty model output');
  const file = path.join(t.evidence_dir, (t.step + 1) + '-local-qwen-formatted.md');
  fs.writeFileSync(file, '<!-- ' + t.id + ' · Local Qwen (' + j.model + ') · ' + new Date().toISOString() + ' · inputs: ' + t.inputs.join(', ') + ' · LOCAL, UNPUBLISHED -->\n' + body + '\n');
  return { result_path: file, summary: 'formatted ' + body.length + ' chars with ' + j.model + ' in ' + Math.round((j.total_duration || 0) / 1e9) + 's' };
}

function cloudReview(t) {
  const prev = t.results[t.results.length - 1].result_path;
  const file = path.join(t.evidence_dir, (t.step + 1) + '-cloud-review.md');
  const prompt = 'You are Cloud Review for COURT KINGZ NBA prop research. Open the file ' + prev + ' with the Read tool (read it; do not rely on this prompt). ' +
    'Check it against the evidence rule in ' + path.join(q.WORKSPACES['NBA Props Research'].path, 'README.md') + ': each prop needs the exact line, L5, L10, season, head-to-head and matchup grade, ' +
    'plus separately verified odds with book and timestamp, each with its source. Missing evidence is NO-GO. Also flag any stat that is not in its cited source. ' +
    'Your first line must be exactly "VERDICT: VERIFIED" or "VERDICT: NO-GO". Then a short "Opened:" line with the file path and its first heading, then "Missing evidence:" as a list. No betting advice.';
  const env = Object.assign({}, process.env); for (const k of Object.keys(env)) if (k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_')) delete env[k];
  return new Promise((resolve, reject) => {
    const c = spawn(process.env.CLOUD_REVIEW_BIN || 'claude', ['-p', prompt, '--model', process.env.CLOUD_REVIEW_MODEL || 'sonnet', '--allowedTools', 'Read',
      '--add-dir', t.evidence_dir, '--add-dir', q.WORKSPACES['NBA Props Research'].path], { cwd: t.evidence_dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let so = '', se = ''; c.stdout.on('data', d => { so += d; }); c.stderr.on('data', d => { se += d; });
    const kill = setTimeout(() => c.kill('SIGTERM'), 600000);
    c.on('close', code => {
      clearTimeout(kill);
      if (code !== 0 || !so.trim()) { const e = new Error('claude exit ' + code + ': ' + (se || so).slice(0, 300)); e.rate = RATE.test(se + so); return reject(e); }
      const v = /VERDICT:\s*(VERIFIED|NO-GO)/i.exec(so);
      if (!v) return reject(new Error('no verdict line in review'));
      fs.writeFileSync(file, '<!-- ' + t.id + ' · Cloud Review (claude ' + (process.env.CLOUD_REVIEW_MODEL || 'sonnet') + ') · ' + new Date().toISOString() + ' · reviewed ' + prev + ' -->\n' + so.trim() + '\n');
      resolve({ result_path: file, verdict: v[1].toUpperCase(), summary: so.trim().split('\n').slice(0, 1).join(' ') });
    });
  });
}

async function run(id, runId) {
  const t = q.withLock(s => JSON.parse(JSON.stringify(s.tasks[id])));
  if (!t || !t.run || t.run.run_id !== runId) throw new Error('run ' + runId + ' does not hold ' + id);
  const ws = q.WORKSPACES[t.workspace];
  fs.mkdirSync(t.evidence_dir, { recursive: true });
  const hb = setInterval(() => { try { q.withLock(s => q.heartbeat(s, id, runId)); } catch (e) { console.error('heartbeat', e.message); } }, q.HEARTBEAT_MS);
  q.withLock(s => q.heartbeat(s, id, runId));
  try {
    if (ws.branch) { // project boundary: never run on the wrong branch
      const head = fs.readFileSync(path.join(ws.path, '.git'), 'utf8');
      const gd = head.startsWith('gitdir:') ? head.slice(7).trim() : path.join(ws.path, '.git');
      const br = fs.readFileSync(path.join(gd, 'HEAD'), 'utf8').trim().replace('ref: refs/heads/', '');
      if (br !== ws.branch) throw new Error('boundary: ' + t.workspace + ' is on ' + br + ', expected ' + ws.branch);
    }
    const step = t.plan[t.step];
    let res;
    if (t.owner === 'LOCAL_QWEN' && step.action === 'format') res = await localQwenFormat(t);
    else if (t.owner === 'CLOUD_REVIEW' && step.action === 'review') res = await cloudReview(t);
    else throw new Error('no runner for ' + t.owner + ':' + step.action);
    clearInterval(hb);
    const done = q.withLock(s => q.finishStep(s, id, runId, res));
    console.log(new Date().toISOString(), 'done', id, done.status, done.owner, res.result_path);
  } catch (e) {
    clearInterval(hb);
    console.error(new Date().toISOString(), 'fail', id, e.message);
    q.withLock(s => q.failStep(s, id, runId, e.message.slice(0, 300), { rateLimited: !!e.rate || RATE.test(e.message) }));
  }
}

function status() {
  const s = q.load(); const a = opt('agent');
  if (a) { try { process.stdout.write(fs.readFileSync(path.join(q.dir(), 'inbox', a.toUpperCase() + '.md'), 'utf8')); } catch (_) { console.log('no inbox yet for ' + a); } return; }
  out({ hold: q.localHold(), state_file: q.stateFile(), lanes: s.lanes, escalations: s.escalations,
    tasks: Object.values(s.tasks).map(t => ({ id: t.id, workspace: t.workspace, owner: t.owner, status: t.status, step: t.step + 1 + '/' + t.plan.length, verdict: t.verdict,
      evidence_dir: t.evidence_dir, heartbeat_at_sydney: t.run ? sydney(t.run.heartbeat_at) : null, heartbeats: t.run ? t.run.heartbeats : null })),
    last_ticks: s.ticks.slice(-5).map(k => ({ at_sydney: sydney(k.at), trigger: k.trigger, held: k.held || null, empty: !!k.empty, start: k.start.map(x => x.task_id + '@' + x.lane), busy: k.busy.map(x => x.task_id + '@' + x.lane), desk: k.desk })) });
}

(async () => {
  const cmd = args[0];
  try {
    if (cmd === 'tick') await tick();
    else if (cmd === 'run') await run(args[1], args[2]);
    else if (cmd === 'status') status();
    else if (cmd === 'hold') { q.setHold(args[1] === 'on', args.slice(2).join(' ')); out({ hold: q.localHold() }); }
    else if (cmd === 'add') {
      const plan = String(opt('plan', '')).split(',').filter(Boolean).map(x => { const [owner, action] = x.split(':'); return { owner, action }; });
      out(q.withLock(s => q.addTask(s, { id: opt('id'), title: opt('title'), workspace: opt('workspace'), plan, inputs: opts('input').map(p => path.resolve(p)), by: opt('by', 'MASTER_GROK') })));
    } else { console.error('usage: status|add|tick|hold|run'); process.exit(2); }
  } catch (e) { console.error(e.code || 'ERROR', e.message); process.exit(1); }
})();
