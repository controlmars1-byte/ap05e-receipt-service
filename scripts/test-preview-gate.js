'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');
const { dashboardPolicy } = require('../dashboardSecurity');

const SYNTAX = /<!--[\s\S]*?-->|<script\b([^>]*?)>([\s\S]*?)<\/script\s*>|<script\b[^>]*>/gi;
function compileInlineScripts(html) {
  const scripts = [...html.matchAll(SYNTAX)].filter(m => !m[0].startsWith('<!--'));
  const chief = scripts.find(m => /\bid=(["'])chief-task-feed\1/.test(m[1] ?? m[0]));
  assert.ok(chief && chief[2] !== undefined, 'Chief feed script must have a real closing tag');
  for (const script of scripts) {
    assert.notEqual(script[2], undefined, 'Unclosed dashboard script');
    // The dashboard contains classic inline scripts; compile, don't run here.
    if (!/\bsrc\s*=/.test(script[1]) && !/\btype\s*=/.test(script[1])) new Function(script[2]);
  }
  return chief;
}

function validateFixtureGLB(buf, limits) {
  assert.ok(buf.length <= limits.bytes, 'Fixture GLB exceeds byte cap');
  assert.ok(buf.length >= 20 && buf.toString('ascii', 0, 4) === 'glTF'
    && buf.readUInt32LE(4) === 2 && buf.readUInt32LE(8) === buf.length,
  'Invalid GLB 2 header');
  const size = buf.readUInt32LE(12);
  assert.ok(size % 4 === 0 && 20 + size <= buf.length
    && buf.toString('ascii', 16, 20) === 'JSON', 'Invalid GLB JSON chunk');
  const json = JSON.parse(buf.toString('utf8', 20, 20 + size));
  let triangles = 0;
  for (const mesh of json.meshes ?? []) {
    for (const primitive of mesh.primitives ?? []) {
      const mode = primitive.mode ?? 4;
      if (mode < 4 && Number.isInteger(mode) && mode >= 0) continue;
      assert.ok([4,5,6].includes(mode), 'Unsupported fixture primitive mode');
      const index = primitive.indices ?? primitive.attributes?.POSITION;
      const count = json.accessors?.[index]?.count;
      assert.ok(Number.isSafeInteger(count) && count >= 0, 'Invalid fixture accessor count');
      if (mode === 4) assert.ok(count % 3 === 0, 'Incomplete fixture triangle');
      triangles += mode === 4 ? count / 3 : Math.max(0, count - 2);
      assert.ok(triangles <= limits.triangles, 'Fixture GLB exceeds triangle cap');
    }
  }
  return triangles;
}

function fixtureGLB(count) {
  const doc = JSON.stringify({ asset: { version: '2.0' }, accessors: [{ count }], meshes: [
    { primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] },
  ]});
  const json = Buffer.from(doc.padEnd(Math.ceil(doc.length / 4) * 4));
  const out = Buffer.alloc(20 + json.length);
  out.write('glTF');
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(out.length, 8);
  out.writeUInt32LE(json.length, 12);
  out.write('JSON', 16);
  json.copy(out, 20);
  return out;
}

// These numbers are deliberately synthetic, not game or release policy.
function staticSmoke(html) {
  const chief = compileInlineScripts(html);
  assert.throws(() => compileInlineScripts(html.slice(0, chief.index)
    + chief[0].replace(/<\/script\s*>$/i, '<\\/script>')
    + html.slice(chief.index + chief[0].length)), /Chief feed script must have a real closing tag/);
  const limits = { bytes: 512, triangles: 2 };
  const small = fixtureGLB(6);
  assert.equal(validateFixtureGLB(small, limits), 2);
  assert.throws(() => validateFixtureGLB(fixtureGLB(9), limits), /triangle cap/);
  assert.throws(() => validateFixtureGLB(small, { ...limits, bytes: small.length - 1 }), /byte cap/);
  assert.throws(() => validateFixtureGLB(small.subarray(0, -1), limits), /Invalid GLB 2 header/);
}

function fixtureSetup() {
  const ask = s => ({ slot: 1, id: 'FIXTURE-' + s, ask: 'Preview ' + s + ' only', status: 'queued', display_status: 'next' });
  const queues = { dot: [ask('dot')], grok: [ask('grok')], astra: [] };
  let reads = 0;
  window.fetch = async p => {
    if (p === '/hub/chief-tasks') { reads++; return {ok:true, json:async () => ({ok:true, version:'1', queues})}; }
    if (p === '/hub/chief-tasks/changes?after=1') return new Promise(() => {});
    return {ok:true, json:async () => ({ok:true, hub:null})};
  };
  window.__previewFeedReads = () => reads;
  window.addEventListener('error', () => document.documentElement.setAttribute('data-preview-error', '1'));
}

function fixtureProbe() {
  const root = document.documentElement;
  const dot = document.querySelector('[data-chief-seat="dot"]');
  const grok = document.querySelector('#tab-chief-grok');
  const slot = () => document.querySelector('#mc-ask-left [data-slot="1"]')?.title ?? '';
  const verify = () => {
    if (window.__previewFeedReads() !== 1 || !slot().includes('Preview dot only')
        || slot().includes('Preview grok only') || !dot || !grok) {
      root.setAttribute('data-preview-gate', 'failed');
      return;
    }
    grok.click();
    const ok = slot().includes('Preview grok only') && !slot().includes('Preview dot only');
    root.setAttribute('data-preview-gate', ok ? 'passed' : 'failed');
  };
  setTimeout(verify, 50);
}

// Chrome's debugger pipe is local to this process; no debugging port is exposed.
function chromeClient(chrome, args) {
  const proc = spawn(chrome, args, {stdio:['ignore','ignore','ignore','pipe','pipe']});
  const done = new Promise(resolve => { proc.once('exit', resolve); proc.once('error', resolve); });
  const pending = new Map();
  let seq = 0, input = '', failure;
  function fail(err) {
    failure = err;
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  }
  proc.once('error', err => fail(new Error(err.code === 'ENOENT'
    ? 'Chrome not found: set CHROME_BIN to its executable' : 'Could not start Chrome')));
  proc.once('exit', () => fail(new Error('Chrome exited before smoke completed')));
  proc.stdio[3].on('error', () => fail(new Error('Chrome debugger pipe closed')));
  proc.stdio[4].on('error', () => fail(new Error('Chrome debugger pipe closed')));
  proc.stdio[4].setEncoding('utf8').on('data', data => {
    input += data;
    for (let end; (end = input.indexOf('\0')) !== -1;) {
      const msg = JSON.parse(input.slice(0, end));
      input = input.slice(end + 1);
      const sent = pending.get(msg.id);
      if (!sent) continue;
      pending.delete(msg.id);
      if (msg.error) sent.reject(new Error('Chrome debugger rejected ' + sent.method));
      else sent.resolve(msg.result);
    }
  });
  const request = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (failure) { reject(failure); return; }
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('Chrome timed out on ' + method)); }, 8000);
    pending.set(id, {method, resolve: value => {clearTimeout(timer); resolve(value);},
      reject: err => {clearTimeout(timer); reject(err);}});
    proc.stdio[3].write(JSON.stringify({id, method, params, sessionId}) + '\0');
  });
  return {request, close: async () => { proc.kill(); await done; }};
}

async function browserSmoke(html) {
  const chrome = process.env.CHROME_BIN || 'google-chrome';
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-preview-chrome-'));
  const wrapped = html.replace(/<head\b[^>]*>/i, x => x + '<script>(' + fixtureSetup + ')();</script>')
    .replace(/<\/body>/i, '<script>(' + fixtureProbe + ')();</script></body>');
  const server = http.createServer((req, res) => {
    if (req.url !== '/fixture') { res.writeHead(404).end(); return; }
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': dashboardPolicy(wrapped)});
    res.end(wrapped);
  });
  let client;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const args = ['--headless', '--disable-gpu', '--disable-background-networking',
      '--no-first-run', '--no-default-browser-check', '--user-data-dir=' + profile,
      '--no-proxy-server', '--disable-dev-shm-usage', '--remote-debugging-pipe', '--no-startup-window'];
    if (process.env.CHROME_NO_SANDBOX === '1') args.unshift('--no-sandbox');
    client = chromeClient(chrome, args);
    const {targetId} = await client.request('Target.createTarget', {url:'about:blank'});
    const {sessionId} = await client.request('Target.attachToTarget', {targetId, flatten:true});
    await client.request('Page.navigate', {url:'http://127.0.0.1:' + server.address().port + '/fixture'}, sessionId);
    const deadline = Date.now() + 5000;
    let state;
    do {
      const {result} = await client.request('Runtime.evaluate', {expression:
        'document.documentElement?.getAttribute("data-preview-error") ? "error" : document.documentElement?.getAttribute("data-preview-gate")',
        returnByValue:true}, sessionId);
      state = result?.value;
      if (state) break;
      await wait(50);
    } while (Date.now() < deadline);
    assert.notEqual(state, 'error', 'Dashboard raised an uncaught browser error');
    assert.equal(state, 'passed', 'Chief tabs did not render their distinct fixture rows');
  } finally {
    if (client) await client.close();
    server.close();
    server.closeAllConnections();
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

async function main() {
  const html = fs.readFileSync(path.join(__dirname, '..', 'dashboard.html'), 'utf8');
  staticSmoke(html);
  console.log('PASS: dashboard script integrity, exact escaped-tag regression, and synthetic GLB budgets');
  if (process.argv[2] !== '--static-only') {
    await browserSmoke(html);
    console.log('PASS: Dot/Grok browser rendering with distinct loopback fixture rows');
  }
}

if (require.main === module) main().catch(err => { console.error(err.message); process.exitCode = 1; });
module.exports = { staticSmoke, browserSmoke };
