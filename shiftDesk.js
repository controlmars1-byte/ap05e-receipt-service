'use strict';
// Shift Desk: the Mira group (report.json "room") where Mars Control talks to the team.
// The existing dispatcher tick reads the room and keeps ONE agent on duty:
//   "Switch to Gemini" | "Switch to Astra" | "Switch to Grok"  -> that agent is on duty from now on (confirmed in the room)
//   any other message from the room's owner                    -> handed to the on-duty agent only, as a turn in its own
//                                                                 Mira session; the answer is posted back as a reply
//   a message that @-mentions a Mira assistant                 -> left to that assistant (Mira routes it), never handed on
// Exactly once: every message is read once (read_seq), handled at most once (handled[]), one desk turn at a time, and
// never while a queue worker is active (one worker in the whole team). Lines from agents and reports are never work.
const AGENTS = Object.freeze({
  GEMINI: { name: 'Gemini', agent: 'antigravity', model: null, effort: null, assistant: null },
  ASTRA: { name: 'Astra', agent: 'codex', model: 'gpt-6.3-astra', effort: 'medium', assistant: null },
  GROK: { name: 'Grok', agent: 'grok', model: null, effort: null, assistant: 'ai-grok' },
});
const SWITCH = /^\s*switch\s+to\s+(gemini|astra|grok)\b[\s.!]*$/i;
const MAX_TEXT = 3500;

function state(s) {
  const d = s.shift = s.shift || {};
  d.read_seq = d.read_seq || 0; d.on_duty = d.on_duty || null; d.sessions = d.sessions || {};
  if (!Array.isArray(d.pending)) d.pending = [];
  if (!Array.isArray(d.handled)) d.handled = [];
  d.handling = d.handling || null;
  return d;
}

// Who counts as the person: the room's creator (its first line), plus an expiring test sender set by hand in queue.json.
function isPerson(m, owner, d, nowMs) {
  if (m.by === owner) return true;
  const t = d.test_from; return !!(t && t.uid === m.by && Date.parse(t.until) > nowMs);
}

// Read new room lines into the desk state. Returns the posts the caller must make (switch confirmations).
function readLines(s, lines, { owner, nowMs }) {
  const d = state(s); const posts = [];
  for (const m of lines.slice().sort((a, b) => a.seq - b.seq)) {
    if (!(m.seq > d.read_seq)) continue;
    d.read_seq = m.seq;
    if (m.kind !== 'message' || m.retracted || !isPerson(m, owner, d, nowMs)) continue;
    const text = String(m.text || '').trim();
    if (!text) continue;
    if ((m.mentions || []).some(u => String(u).startsWith('ai-'))) continue; // Mira's own assistant routing takes it
    const sw = SWITCH.exec(text);
    if (sw) {
      const id = sw[1].toUpperCase(); const was = d.on_duty; d.on_duty = id;
      d.switches = (d.switches || []).concat({ seq: m.seq, from: was, to: id, at: new Date(nowMs).toISOString() }).slice(-20);
      posts.push({ reply: m.seq, cid: 'desk-switch-' + m.seq,
        text: AGENTS[id].name + ' is on duty now' + (was && was !== id ? ' (was ' + AGENTS[was].name + ')' : '') + '. Your next messages here go to ' + AGENTS[id].name + ' only. Replies come within about 10 minutes (the autopilot checks every 10 minutes).' });
      continue;
    }
    if (d.handled.some(h => h.seq === m.seq) || d.pending.some(p => p.seq === m.seq)) continue;
    d.pending.push({ seq: m.seq, text: text.slice(0, 16000), at: m.ts });
  }
  return posts;
}

// Decide what the desk does on this tick. Caller holds the queue lock. alive(pid) tells a live desk turn.
function plan(s, { alive, held, nowMs }) {
  const d = state(s); const posts = [];
  if (d.handling && !alive(d.handling.pid)) {
    if (!d.handled.some(h => h.seq === d.handling.seq)) { // the turn died without recording: leave it failed, say so once
      d.handled.push({ seq: d.handling.seq, agent: d.handling.agent, ok: false, error: 'desk turn stopped without an answer', at: new Date(nowMs).toISOString() });
      posts.push({ reply: d.handling.seq, cid: 'desk-dead-' + d.handling.seq, text: AGENTS[d.handling.agent].name + ' stopped before answering this message. Send it again to retry.' });
    }
    d.pending = d.pending.filter(p => p.seq !== d.handling.seq); d.handling = null;
  }
  if (d.handling || !d.pending.length) return { start: null, posts, why: d.handling ? 'desk turn running' : 'nothing new' };
  if (held) return { start: null, posts, why: 'hold on' };
  if (!d.on_duty) {
    const p = d.pending[0];
    if (!p.asked_duty) { p.asked_duty = true; posts.push({ reply: p.seq, cid: 'desk-noduty-' + p.seq, text: 'Nobody is on duty yet. Say "Switch to Gemini", "Switch to Astra" or "Switch to Grok" and this message goes to that agent.' }); }
    return { start: null, posts, why: 'no agent on duty' };
  }
  const busy = Object.values(s.tasks || {}).some(t => t.status === 'active');
  if (busy) return { start: null, posts, why: 'a queue worker is active (one worker at a time)' };
  const p = d.pending[0];
  d.handling = { seq: p.seq, agent: d.on_duty, started_at: new Date(nowMs).toISOString(), pid: null };
  return { start: { seq: p.seq, agent: d.on_duty, text: p.text, session: d.sessions[d.on_duty] || null }, posts, why: 'handing #' + p.seq + ' to ' + AGENTS[d.on_duty].name };
}

function prompt(agentId, room, seq, text) {
  return 'You are ' + AGENTS[agentId].name + ', on duty at COURT KINGZ Shift Desk (Mira group ' + room + '). Mars Control wrote message #' + seq + ' there:\n\n' +
    text + '\n\nAnswer Mars Control directly; your final answer is posted back into Shift Desk as your reply. Keep it short and plain. ' +
    'Never merge, deploy, publish, post anywhere else, spend money, place bets or touch bet slips. If the message asks for one of those, say what you would do and that it needs Mars Control.';
}

function finish(s, seq, res) {
  const d = state(s);
  if (res.session) d.sessions[res.agent] = res.session;
  d.handled = d.handled.filter(h => h.seq !== seq).concat(Object.assign({ seq, at: new Date().toISOString() }, res)).slice(-200);
  d.pending = d.pending.filter(p => p.seq !== seq);
  if (d.handling && d.handling.seq === seq) d.handling = null;
}

module.exports = { AGENTS, SWITCH, MAX_TEXT, state, readLines, plan, prompt, finish };
