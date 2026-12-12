#!/usr/bin/env node
// Claude (Lane 8) - Hub V2 zero-dependency pre-flight verifier. Target runtime < 1s.
// Checks: dashboard.html balanced HTML tags, every inline <script> parses (vm.Script),
// required Hub V2 layout anchors (8 lanes, Master Chief, Chief Grok, Problems & Solutions,
// Milestone Spec Lock, no Overnight Control Panel), and node --check on server.js/hub.js/hooks.js.
// Read-only: never modifies files.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const t0 = process.hrtime.bigint();
const results = [];
const ok = (name, pass, detail = '') => results.push({ name, pass, detail });

const VOID = new Set(['area','base','br','col','embed','hr','img','input','link','meta','param','source','track','wbr']);
const RAW = new Set(['script', 'style', 'textarea', 'title']);

function checkBalanced(html) {
  const stack = [];
  const errors = [];
  let i = 0;
  const lineOf = (idx) => html.slice(0, idx).split('\n').length;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) break;
    if (html.startsWith('<!--', lt)) { const e = html.indexOf('-->', lt + 4); i = e === -1 ? html.length : e + 3; continue; }
    if (html[lt + 1] === '!' || html[lt + 1] === '?') { const e = html.indexOf('>', lt); i = e === -1 ? html.length : e + 1; continue; }
    const m = /^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)/.exec(html.slice(lt, lt + 40));
    if (!m) { i = lt + 1; continue; }
    const closing = m[1] === '/';
    const tag = m[2].toLowerCase();
    let j = lt + m[0].length, q = null;
    for (; j < html.length; j++) {
      const c = html[j];
      if (q) { if (c === q) q = null; }
      else if (c === '"' || c === "'") q = c;
      else if (c === '>') break;
    }
    const selfClosing = html[j - 1] === '/';
    i = j + 1;
    if (closing) {
      const top = stack[stack.length - 1];
      if (top && top.tag === tag) stack.pop();
      else {
        const k = stack.map(s => s.tag).lastIndexOf(tag);
        if (k === -1) errors.push('line ' + lineOf(lt) + ': stray </' + tag + '>');
        else { errors.push('line ' + lineOf(lt) + ': </' + tag + '> closes while <' + top.tag + '> (line ' + top.line + ') still open'); stack.length = k; }
      }
      continue;
    }
    if (VOID.has(tag) || selfClosing) continue;
    stack.push({ tag, line: lineOf(lt) });
    if (RAW.has(tag)) {
      const re = new RegExp('</' + tag + '\\s*>', 'i');
      const mm = re.exec(html.slice(i));
      if (!mm) { errors.push('line ' + lineOf(lt) + ': <' + tag + '> never closed'); break; }
      i += mm.index;
    }
  }
  for (const s of stack) errors.push('line ' + s.line + ': <' + s.tag + '> never closed');
  return errors;
}

const html = fs.readFileSync(path.join(ROOT, 'dashboard.html'), 'utf8');

const bal = checkBalanced(html);
ok('dashboard.html balanced HTML tags', bal.length === 0, bal.slice(0, 5).join('; '));

let scripts = 0; const bad = [];
for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
  const attrs = m[1] || '';
  if (/\bsrc\s*=/i.test(attrs)) continue;
  const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs);
  if (type && !/^(text\/javascript|application\/javascript|module)$/i.test(type[1])) continue;
  scripts++;
  try { new vm.Script(m[2], { filename: 'dashboard.html#script' + scripts }); }
  catch (e) { bad.push('script ' + scripts + ': ' + e.message); }
}
ok('dashboard.html inline <script> blocks parse (' + scripts + ' checked)', scripts > 0 && bad.length === 0, bad.join('; '));

const LANES = ['DOT_CHIEF', 'DOT_TWO', 'DOT_TWO_THREE', 'DOT_THREE', 'GEMINI', 'MASTER_GROK', 'GROK_BUILD', 'GROK_AGENT_3'];
const orderM = /\bORDER\s*=\s*\[([^\]]*)\]/.exec(html);
const order = orderM ? [...orderM[1].matchAll(/'([^']+)'|"([^"]+)"/g)].map(x => x[1] || x[2]) : [];
ok('8 lanes present (ORDER has all 8 lane agents)', LANES.every(l => order.includes(l)) && order.length === 8, 'ORDER=' + JSON.stringify(order));

const anchors = [
  ['Master Chief tab', /id="tab-master-chief"/],
  ['Master Chief 20 numbered ask boxes', /id="mc-ask-boxes"/],
  ['Chief Grok tab', /id="tab-chief-grok"/],
  ['Problems & Solutions table', /id="problems-solutions"/],
  ['Milestone Spec Lock panel', /id="p2-milestone-spec-lock"/],
  ['8-lane grid', /id="grid"/],
];
for (const [name, re] of anchors) ok('anchor: ' + name, re.test(html));
ok('anchor: Milestone Spec Lock text', /Milestone Spec Lock/.test(html));
ok('anchor: Problems & Solutions text', /Problems (&amp;|&) Solutions/.test(html));
ok('layout guard: no "Overnight Control Panel"', !/Overnight Control Panel/i.test(html));

for (const f of ['server.js', 'hub.js', 'hooks.js']) {
  const p = path.join(ROOT, f);
  if (!fs.existsSync(p)) { ok('node --check ' + f, false, 'missing'); continue; }
  const r = spawnSync(process.execPath, ['--check', p], { encoding: 'utf8' });
  ok('node --check ' + f, r.status === 0, (r.stderr || '').trim().split('\n').slice(0, 3).join(' '));
}

const ms = Number(process.hrtime.bigint() - t0) / 1e6;
let fails = 0;
for (const r of results) { if (!r.pass) fails++; console.log((r.pass ? 'PASS' : 'FAIL') + '  ' + r.name + (r.detail && !r.pass ? '  -> ' + r.detail : '')); }
console.log('verify-dashboard: ' + (results.length - fails) + '/' + results.length + ' checks passed in ' + ms.toFixed(0) + ' ms');
process.exit(fails ? 1 : 0);
