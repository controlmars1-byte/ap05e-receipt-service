#!/usr/bin/env node
'use strict';
// COURT KINGZ team autopilot CLI. Master Grok's scheduled wake-up runs `tick`; everything else is for people and tests.
//   status [--agent A]            queue, lanes, last wake-ups (A: one agent's assignment, inputs, result location)
//   add --title T --workspace W --plan LOCAL_QWEN:format,CLOUD_REVIEW:review [--id ID] [--input PATH ...]
//   tick [--trigger T]            one dispatcher pass: hold check, stopped-writer release, start at most one worker
//   report | report-test [--id ID] send undelivered events to Shift Desk (report.json room, else session) and verify they arrived
//   desk                          Shift Desk state: who is on duty, messages handed out (tick reads the room; see shiftDesk.js)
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

// ---- Shift Desk reporting ----
// Undelivered queue events are sent as ONE message into the Shift Desk session (report.json: {session, port}) through
// Mira's own `mirasim ui-cli send`, then read back from that session's history before they count as delivered.
// TEAM_REPORT=off keeps everything in the outbox (tests). Empty-queue wake-ups emit nothing, so they stay quiet.
const MIRASIM = process.env.MIRASIM_BIN || path.join(require('os').homedir(), '.mirasim', 'bin', 'mirasim');
function reportConfig() { try { return JSON.parse(fs.readFileSync(path.join(q.dir(), 'report.json'), 'utf8')); } catch (_) { return null; } }
function ui(argv, timeoutMs) {
  const r = require('child_process').spawnSync(MIRASIM, argv, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 32 << 20 });
  if (r.status !== 0) throw new Error(('ui-cli ' + argv[2] + ': ' + (r.stderr || r.stdout || r.error || 'exit ' + r.status)).slice(0, 300));
  return JSON.parse(r.stdout);
}
function kickReport() {
  if (process.env.TEAM_REPORT === 'off' || !reportConfig()) return;
  if (!q.load().outbox || !q.load().outbox.some(e => !e.delivered)) return;
  const log = fs.openSync(path.join(q.dir(), 'report.log'), 'a');
  spawn(process.execPath, [__filename, 'report'], { detached: true, stdio: ['ignore', log, log], env: process.env }).unref();
}
// report.json {room: "g-…"} posts the report into that Mira chat room (the Shift Desk group) with the machine's own chat
// CLI, then reads the room back for the report ID. Run from a Mira session (the schedule's), the post speaks as that agent
// session for the person it works for. The CLI's --cid makes a retried send land once.
const CHAT = process.env.MIRASIM_CHAT_BIN || path.join(require('os').homedir(), '.mirasim', 'chat', 'bin', 'mirasim-chat');
function chat(argv, input, timeoutMs) {
  const r = require('child_process').spawnSync(CHAT, argv, { input, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 32 << 20 });
  const txt = String(r.stdout || '');
  if (r.status !== 0) throw new Error(('chat ' + argv[0] + ': ' + (r.stderr || txt || r.error || 'exit ' + r.status)).slice(0, 300));
  return txt;
}
function postToRoom(room, repId, text) {
  let posted;
  try { posted = JSON.parse(chat(['post', room, '--name', 'Master Grok · autopilot', '--cid', 'ck-autopilot-' + repId, '--json', '-'], text, 60000)); }
  catch (e) { return { err: e.message }; }
  if (!posted || !posted.ok) return { err: 'chat post refused: ' + String(posted ? posted.reason + ' ' + (posted.detail || '') : 'no answer').slice(0, 200) };
  const lines = chat(['read', room, '--last', '20', '--format', 'jsonl'], '', 60000).split('\n');
  const arrived = lines.some(l => { try { const m = JSON.parse(l); return m.seq === posted.seq && String(m.text || '').includes(repId); } catch (_) { return false; } });
  return { arrived, address: posted.address, err: arrived ? null : 'posted, but ' + repId + ' is not in ' + room };
}
async function report() {
  const cfg = reportConfig();
  if (!cfg || !(cfg.session || cfg.room)) throw new Error('no report.json with a Shift Desk room or session in ' + q.dir());
  if (process.env.TEAM_REPORT === 'off') return out({ sent: false, reason: 'TEAM_REPORT=off' });
  const lock = path.join(q.dir(), 'report.lock');
  try { fs.mkdirSync(lock); } catch (e) { // one sender at a time; a lock left by a dead sender is taken over
    let pid = 0; try { pid = Number(fs.readFileSync(path.join(lock, 'pid'), 'utf8')); } catch (_) {}
    try { if (pid) process.kill(pid, 0); return out({ sent: false, reason: 'another report sender is running' }); } catch (_) { fs.rmSync(lock, { recursive: true, force: true }); fs.mkdirSync(lock); }
  }
  fs.writeFileSync(path.join(lock, 'pid'), String(process.pid));
  try {
    const repId = 'REP-' + require('crypto').randomBytes(3).toString('hex').toUpperCase();
    const events = q.withLock(s => { const ev = (s.outbox || []).filter(e => !e.delivered).slice(0, 30); for (const e of ev) e.sending = repId; return ev; });
    if (!events.length) return out({ sent: false, reason: 'nothing to report' });
    const label = { test: 'TEST', start: 'START', 'credit-handoff': 'CREDIT HANDOFF', decision: 'DECISION', completed: 'COMPLETED', blocker: 'BLOCKER', reset: 'RESET' };
    const body = events.map(e => '- ' + sydney(e.at) + ' · ' + label[e.kind] + ' · ' + e.text).join('\n');
    const head = '[COURT KINGZ autopilot report ' + repId + ' · ' + sydney(new Date().toISOString()) + ' Sydney]\n';
    let res, err = null;
    let arrived = false;
    if (cfg.room) {
      const r = postToRoom(cfg.room, repId, head + 'Report only from court-kingz-autopilot (Master Grok). No reply needed.\n\n' + body);
      arrived = !!r.arrived; err = r.err; res = r.address ? { text: 'posted ' + r.address } : null;
    } else {
      const text = head + 'Report only from court-kingz-autopilot. Take no action and run nothing; reply with just: noted ' + repId + '\n\n' + body;
      try { res = ui(['ui-cli', '--port', String(cfg.port || 4970), 'send', '--session', cfg.session, '--text', text, '--timeout', '600000'], 660000); } catch (e) { err = e.message; }
    }
    if (!cfg.room && !err) { // read it back from the session itself
      const h = ui(['ui-cli', '--port', String(cfg.port || 4970), 'history', '--session', cfg.session, '--limit', '5'], 60000);
      const turns = Array.isArray(h) ? h : (h.turns || []);
      arrived = turns.some(t => String(t.prompt || '').includes(repId));
      if (!arrived) err = 'sent, but ' + repId + ' is not in the Shift Desk history';
    }
    const at = new Date().toISOString();
    q.withLock(s => { for (const e of s.outbox || []) if (e.sending === repId) { delete e.sending; if (arrived) e.delivered = { report_id: repId, at, room: cfg.room || null, session: cfg.room ? null : cfg.session, reply: res && String(res.text || '').slice(-200) }; else e.last_error = err; }
      s.report_last = { report_id: repId, at, events: events.length, arrived, error: err, reply: res && String(res.text || '').slice(-200) }; });
    out({ report_id: repId, at_sydney: sydney(at), events: events.length, arrived, error: err, reply: res && res.text });
    if (!arrived) process.exitCode = 1;
  } finally { fs.rmSync(lock, { recursive: true, force: true }); }
}

function routeCatalog() {
  const file = path.join(q.dir(), 'routes.json');
  try { return JSON.parse(fs.readFileSync(file, 'utf8')).routes || {}; } catch (_) { return {}; }
}

// ---- Shift Desk: read the room, keep one agent on duty, hand each message to it (shiftDesk.js) ----
const sd = require('../shiftDesk');
function roomOwner(room) {
  try { return JSON.parse(fs.readFileSync(path.join(process.env.MIRASIM_CHAT_DIR || path.join(require('os').homedir(), '.mirasim', 'chat'), 'rooms', room, 'room.json'), 'utf8')).createdBy; } catch (_) { return null; }
}
function roomLines(room, last) {
  return chat(['read', room, '--last', String(last || 50), '--format', 'jsonl'], '', 60000).split('\n').map(l => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
}
function deskPost(room, p, name) {
  try {
    const r = JSON.parse(chat(['post', room, '--reply', String(p.reply), '--name', name || 'Shift Desk', '--cid', p.cid, '--json', '-'], p.text, 60000));
    return r && r.ok ? { ok: true, address: r.address, seq: r.seq } : { ok: false, error: String(r ? r.reason + ' ' + (r.detail || '') : 'no answer').slice(0, 200) };
  } catch (e) { return { ok: false, error: e.message }; }
}
function alivePid(pid) { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
function deskPass() {
  const cfg = reportConfig();
  if (!cfg || !cfg.room || process.env.TEAM_SHIFT_DESK === 'off') return { desk: 'off' };
  const owner = roomOwner(cfg.room);
  if (!owner) return { desk: 'no owner for ' + cfg.room };
  let lines; try { lines = roomLines(cfg.room, 50); } catch (e) { return { desk: 'read failed: ' + e.message }; }
  const nowMs = Date.now();
  const r = q.withLock(s => { const posts = sd.readLines(s, lines, { owner, nowMs }); const p = sd.plan(s, { alive: alivePid, held: !!q.localHold(), nowMs }); return { posts: posts.concat(p.posts), start: p.start, why: p.why, on_duty: s.shift.on_duty }; });
  for (const p of r.posts) deskPost(cfg.room, p);
  if (r.start) {
    const log = fs.openSync(path.join(q.dir(), 'desk-' + r.start.seq + '.log'), 'a');
    const child = spawn(process.execPath, [__filename, 'desk-run', String(r.start.seq)], { detached: true, stdio: ['ignore', log, log], env: process.env });
    child.unref();
    q.withLock(s => { if (s.shift.handling && s.shift.handling.seq === r.start.seq) s.shift.handling.pid = child.pid; });
  }
  return { desk: r.why, on_duty: r.on_duty, posted: r.posts.length };
}
async function deskRun(seq) {
  const cfg = reportConfig();
  const job = q.withLock(s => { const d = sd.state(s); const h = d.handling; const p = d.pending.find(x => x.seq === seq);
    return h && h.seq === seq && p ? { agent: h.agent, text: p.text, session: d.sessions[h.agent] || null } : null; });
  if (!job) throw new Error('desk message ' + seq + ' is not the one being handled');
  const a = sd.AGENTS[job.agent]; const port = String(cfg.port || 4970);
  const text = sd.prompt(job.agent, cfg.room, seq, job.text);
  let res = null, err = null;
  try {
    if (job.session) res = ui(['ui-cli', '--port', port, 'send', '--session', job.session, '--text', text, '--timeout', '900000'], 960000);
    else {
      const argv = ['ui-cli', '--port', port, 'prompt', '--agent', a.agent, '--cwd', q.WORKSPACES['Agent Desk Hub v2 Test'].path, '--text', text, '--timeout', '900000'];
      if (a.model) argv.push('--model', a.model);
      if (a.effort) argv.push('--effort', a.effort);
      if (a.assistant) argv.push('--assistant', a.assistant);
      res = ui(argv, 960000);
      if (res && res.sessionKey) try { ui(['ui-cli', '--port', port, 'session', 'rename', '--session', res.sessionKey, '--title', 'Shift Desk · ' + a.name], 30000); } catch (_) {}
    }
  } catch (e) { err = e.message; }
  const answer = res && String(res.text || '').trim();
  if (!err && res && res.error) err = String(res.error).slice(0, 300);
  if (!err && !answer) err = res && res.settled === false ? 'still working after 15 minutes' : 'empty answer';
  const body = err ? a.name + ' could not answer this message: ' + err + (res && res.sessionKey ? ' (session ' + res.sessionKey + ')' : '')
    : a.name + ' (on duty): ' + (answer.length > sd.MAX_TEXT ? answer.slice(0, sd.MAX_TEXT) + '\n… (cut; the whole answer is in the "Shift Desk · ' + a.name + '" session)' : answer);
  const post = deskPost(cfg.room, { reply: seq, cid: 'desk-answer-' + seq, text: body }, a.name + ' · Shift Desk');
  let arrived = false;
  if (post.ok) arrived = roomLines(cfg.room, 30).some(m => m.seq === post.seq && m.reply === seq);
  const session = (res && res.sessionKey) || job.session;
  q.withLock(s => sd.finish(s, seq, { agent: job.agent, ok: !err && arrived, error: err || (post.ok ? (arrived ? null : 'reply not found in room') : post.error), session, reply: post.address || null }));
  out({ seq, agent: job.agent, session, reply: post.address || null, arrived, error: err });
}

async function tick() {
  let deskNote; try { deskNote = deskPass(); } catch (e) { deskNote = { desk: 'error: ' + e.message }; }
  const desk = await deskPaused();
  const catalog = routeCatalog();
  const plan = q.withLock(s => { const t = q.planTick(s, { trigger: opt('trigger', 'manual'), deskPaused: desk.paused, catalog }); t.desk = desk.note; t.performance_actual = (catalog.GROK && catalog.GROK.effort_actual) || null; return t; });
  for (const st of plan.start || []) {
    if (process.env.TEAM_TICK_DRY === '1') {
      const pid = process.env.TEAM_DRY_PID ? Number(process.env.TEAM_DRY_PID) : null;
      if (pid) q.withLock(s => q.setPid(s, st.task_id, st.run_id, pid));
      st.dry = true; st.pid = pid;
      continue;
    }
    const log = fs.openSync(path.join(q.dir(), st.run_id + '.log'), 'a');
    const child = spawn(process.execPath, [__filename, 'run', st.task_id, st.run_id], { detached: true, stdio: ['ignore', log, log], env: process.env });
    child.unref(); st.pid = child.pid;
    q.withLock(s => q.setPid(s, st.task_id, st.run_id, child.pid));
  }
  q.withLock(s => { const last = s.ticks[s.ticks.length - 1]; if (last && last.at === plan.at) { last.desk = desk.note; last.start = plan.start; } inboxes(s); });
  kickReport();
  out(Object.assign({ result: plan.held ? 'HELD' : plan.empty ? 'QUEUE EMPTY' : plan.start.length ? 'STARTED' : 'NOTHING TO START', at_sydney: sydney(plan.at), shift_desk: deskNote }, plan));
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
    kickReport();
  } catch (e) {
    clearInterval(hb);
    console.error(new Date().toISOString(), 'fail', id, e.message);
    q.withLock(s => q.failStep(s, id, runId, e.message.slice(0, 300), { rateLimited: !!e.rate || RATE.test(e.message) }));
    kickReport();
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
    else if (cmd === 'report') await report();
    else if (cmd === 'desk-run') await deskRun(Number(args[1]));
    else if (cmd === 'desk') out(Object.assign({ room: (reportConfig() || {}).room || null }, q.load().shift || {}));
    else if (cmd === 'report-test') { q.withLock(s => q.emit(s, 'test', 'Shift Desk is now the reporting chat for court-kingz-autopilot (' + (opt('id') || 'CK-SHIFT-TEST') + '). Schedule and queue unchanged. Reports: starts, credit handoffs, completed decisions, blockers, verified reset times, in Sydney time. Empty-queue wake-ups stay quiet.')); await report(); }
    else if (cmd === 'hold') { q.setHold(args[1] === 'on', args.slice(2).join(' ')); out({ hold: q.localHold() }); }
    else if (cmd === 'exhaust') {
      const live = path.join(require('os').homedir(), '.local', 'state', 'court-kingz-autopilot');
      if (!args.includes('--simulated') || path.resolve(q.dir()) === path.resolve(live)) throw new Error('exhaust is private-test only: set TEAM_QUEUE_DIR and pass --simulated');
      out(q.withLock(s => q.stopWriter(s, opt('task'), opt('run'), { simulated: true, reason: opt('reason', 'SIMULATED exhaustion'), balance: opt('balance') })));
    }
    else if (cmd === 'add') {
      const plan = String(opt('plan', '')).split(',').filter(Boolean).map(x => { const [owner, action] = x.split(':'); return { owner, action }; });
      out(q.withLock(s => q.addTask(s, { id: opt('id'), title: opt('title'), workspace: opt('workspace'), plan, inputs: opts('input').map(p => path.resolve(p)), by: opt('by', 'MASTER_GROK') })));
    } else { console.error('usage: status|add|tick|hold|run'); process.exit(2); }
  } catch (e) { console.error(e.code || 'ERROR', e.message); process.exit(1); }
})();
