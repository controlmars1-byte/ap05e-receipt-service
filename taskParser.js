'use strict';
// Per-lane task filtering for the Hub V2 dashboard cards.
// parseTasksByLane(markdown) -> { byLane, untagged }   (explicit lane tags only; never fuzzy-matched)
// resolveLaneTasks(agentsMap)  -> { source, lanes, untagged }  (TASKS.md when present + tagged, else Postgres pending_tasks)
const fs = require('fs');
const path = require('path');

const LANES = Object.freeze([
  { lane: 1, lane_id: 'LANE-1', agent: 'DOT_CHIEF', prefix: 'G-CD-' },
  { lane: 2, lane_id: 'LANE-2', agent: 'DOT_TWO', prefix: 'G-D2-' },
  { lane: 3, lane_id: 'LANE-3', agent: 'DOT_TWO_THREE', prefix: 'G-D23-' },
  { lane: 4, lane_id: 'LANE-4', agent: 'DOT_THREE', prefix: 'G-D3-' },
  { lane: 5, lane_id: 'LANE-5', agent: 'GEMINI', prefix: 'G-GM-' },
  { lane: 6, lane_id: 'LANE-6', agent: 'MASTER_GROK', prefix: 'G-MG-' },
  { lane: 7, lane_id: 'LANE-7', agent: 'GROK_BUILD', prefix: 'G-GB-' },
  { lane: 8, lane_id: 'LANE-8', agent: 'GROK_AGENT_3', prefix: 'G-D1-' },
]);
const BY_NUM = Object.fromEntries(LANES.map(l => [l.lane, l]));
const BY_AGENT = Object.fromEntries(LANES.map(l => [l.agent, l]));
const MAX_PER_LANE = 50;

const emptyByLane = () => Object.fromEntries(LANES.map(l => [l.agent, []]));

// Explicit tag priority: [LANE-N] > lane:N / lane_id:LANE-N > canonical task-id prefix (G-CD-*, ...).
function laneOfLine(text) {
  let m = /\[\s*LANE[-_ ]?([1-8])\s*\]/i.exec(text);
  if (m) return BY_NUM[+m[1]];
  m = /\blane(?:_id)?\s*[:=]\s*(?:LANE[-_ ]?)?([1-8])\b/i.exec(text);
  if (m) return BY_NUM[+m[1]];
  const up = text.toUpperCase();
  for (const l of LANES) {
    const i = up.search(new RegExp('(^|[^A-Z0-9])' + l.prefix.replace(/-/g, '\\-')));
    if (i >= 0) return l;
  }
  return null;
}
function taskIdOf(text, lane) {
  if (lane) { const m = new RegExp('\\b(' + lane.prefix.replace(/-/g, '\\-') + '[A-Z0-9][A-Z0-9-]*)', 'i').exec(text); if (m) return m[1].toUpperCase(); }
  const m = /\b([A-Z]{1,5}(?:-[A-Z0-9]+)+)\b/.exec(text);
  return m ? m[1] : null;
}
function cleanTitle(s) {
  return s.replace(/\[\s*LANE[-_ ]?[1-8]\s*\]/ig, '').replace(/\blane(?:_id)?\s*[:=]\s*(?:LANE[-_ ]?)?[1-8]\b/ig, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`]+/g, '').replace(/\s+/g, ' ').replace(/^[\s|:-]+|[\s|:-]+$/g, '').slice(0, 160);
}
// Entries = bullet / numbered items and table rows (header + separator rows skipped). Headings and prose are ignored.
function parseTasksByLane(markdown) {
  const byLane = emptyByLane(); const untagged = [];
  const lines = String(markdown == null ? '' : markdown).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]; const t = raw.trim(); if (!t) continue;
    let body = null;
    if (/^[-*+]\s+\S/.test(t)) body = t.replace(/^[-*+]\s+(\[[ xX]\]\s+)?/, '');
    else if (/^\d+[.)]\s+\S/.test(t)) body = t.replace(/^\d+[.)]\s+/, '');
    else if (t[0] === '|') {
      if (/^\|[\s:|-]+\|?$/.test(t)) continue;                 // separator row
      const next = (lines[i + 1] || '').trim(); if (/^\|[\s:|-]+\|?$/.test(next)) continue; // header row
      body = t.replace(/^\||\|$/g, '').split('|').map(s => s.trim()).filter(Boolean).join(' — ');
    }
    if (!body) continue;
    const lane = laneOfLine(body);
    const title = cleanTitle(body);
    const task = { task_id: taskIdOf(title, lane), title };
    if (!task.title && !task.task_id) continue;
    if (lane) byLane[lane.agent].push({ task_id: task.task_id, title: task.title, lane_id: lane.lane_id, lane_agent: lane.agent });
    else untagged.push(task);
  }
  for (const a of Object.keys(byLane)) byLane[a] = byLane[a].slice(0, MAX_PER_LANE);
  return { byLane, untagged };
}

let cache = { file: null, mtimeMs: -1, parsed: null };
function loadTasksMd() {
  const file = process.env.TASKS_MD_PATH || path.join(__dirname, 'TASKS.md');
  try {
    const st = fs.statSync(file); if (!st.isFile()) return null;
    if (cache.file === file && cache.mtimeMs === st.mtimeMs) return cache.parsed;
    const parsed = parseTasksByLane(fs.readFileSync(file, 'utf8'));
    cache = { file, mtimeMs: st.mtimeMs, parsed };
    return parsed;
  } catch { return null; }   // missing / unreadable -> Postgres fallback
}
const hasTagged = p => !!p && Object.keys(p.byLane).some(a => p.byLane[a].length);

// agentsMap: { AGENT_KEY: { pending_tasks: [{task_id,title}] } } (Postgres open tasks assigned to that agent).
function resolveLaneTasks(agentsMap, opts) {
  const parsed = opts && opts.parsed !== undefined ? opts.parsed : loadTasksMd();
  const useFile = hasTagged(parsed);
  const lanes = {};
  for (const a of Object.keys(agentsMap || {})) {
    const l = BY_AGENT[a];
    if (useFile) lanes[a] = (parsed.byLane[a] || []).map(t => Object.assign({}, t));
    else lanes[a] = ((agentsMap[a] && agentsMap[a].pending_tasks) || []).map(t => ({ task_id: t.task_id, title: t.title || t.task_id, lane_id: l ? l.lane_id : null, lane_agent: a }));
  }
  return { source: useFile ? 'tasks_md' : 'postgres_fallback', lanes, untagged: useFile ? parsed.untagged : [] };
}
// Single-agent convenience used by hub.js taskFields().
function laneTasksFor(agent, pendingTasks) {
  const r = resolveLaneTasks({ [agent]: { pending_tasks: pendingTasks } });
  return { lane_tasks: r.lanes[agent], lane_tasks_source: r.source };
}
module.exports = { LANES, parseTasksByLane, resolveLaneTasks, laneTasksFor, loadTasksMd, laneOfLine };
