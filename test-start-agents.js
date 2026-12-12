'use strict';
// Start/Stop Agents toggle: server state machine, webhook auth, failure handling and dashboard wiring.
// Local mock webhook only. Never touches real agents, Render or the live webhook. No secrets printed.
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const vm = require('node:vm');

const OWNER = 'o'.repeat(40) + 'OWNER-FIXTURE';
const DOT = 'd'.repeat(24) + 'DOT-FIXTURE-TOKEN';
const GROK = 'g'.repeat(24) + 'GROK-FIXTURE-TOKEN';
const SECRET = 'webhook-secret-fixture';

(async () => {
  const hits = [];
  let mockStatus = 200;
  const mock = http.createServer((req, res) => {
    const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => {
      hits.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(mockStatus, { 'Content-Type': 'application/json' }); res.end(mockStatus < 300 ? '{"ok":true}' : '{"ok":false}');
    });
  });
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  Object.assign(process.env, {
    CHIEF_TASK_OWNER_TOKEN: OWNER, TOKEN_DOT_CHIEF: DOT, TOKEN_MASTER_GROK: GROK,
    HEART_AUTO_START_WEBHOOK_URL: 'http://127.0.0.1:' + mock.address().port + '/automations/webhook/fixture',
    HEART_AUTO_START_WEBHOOK_SECRET: SECRET,
  });
  const { server } = require('./server');
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const get = () => fetch(base + '/hub/start-agents');
  const post = body => fetch(base + '/hub/start-agents', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const sigOk = h => h.headers['x-hub-signature-256'] === 'sha256=' + crypto.createHmac('sha256', SECRET).update(h.body).digest('hex');

  // 1. Cold boot: stopped, configured, ZERO webhook calls (GET never triggers anything).
  let sj = await (await get()).json();
  assert.equal(sj.ok, true); assert.equal(sj.configured, true); assert.equal(sj.running, false);
  assert.equal(sj.last_action, null); assert.equal(sj.last_triggered_at, null);
  assert.equal(hits.length, 0, 'cold boot / GET must not call the webhook');
  assert.equal((await fetch(base + '/hub/start-agents', { method: 'PUT' })).status, 405);
  assert.equal((await post({ action: 'explode' })).status, 400);
  assert.equal((await post({ action: 7 })).status, 400);
  assert.equal(hits.length, 0);

  // 2. START: authenticated, correct payload, 200, running flips true.
  const startRes = await post({ action: 'start' });
  assert.equal(startRes.status, 200);
  const startBody = await startRes.json();
  assert.equal(startBody.ok, true); assert.equal(startBody.action, 'start'); assert.equal(startBody.running, true);
  assert.equal(startBody.last_action, 'start'); assert.ok(Date.parse(startBody.last_triggered_at));
  assert.equal(hits.length, 1);
  const h1 = hits[0];
  assert.equal(h1.method, 'POST'); assert.equal(h1.headers['content-type'], 'application/json');
  assert.equal(h1.headers.authorization, 'Bearer ' + SECRET); assert.ok(sigOk(h1));
  const p1 = JSON.parse(h1.body);
  assert.equal(p1.action, 'start'); assert.equal(p1.legacy_action, 'auto_start'); assert.equal(p1.source, 'hub_v2_start_agents_button'); assert.ok(Date.parse(p1.triggered_at));
  assert.ok(!JSON.stringify(startBody).includes(SECRET), 'secret never returned');
  sj = await (await get()).json(); assert.equal(sj.running, true); assert.equal(sj.last_action, 'start');
  assert.equal(hits.length, 1, 'GET after start must not call the webhook');

  // 3. Repeat start inside the cooldown is deduped (still 200, no second webhook hit).
  const dup = await (await post({ action: 'start' })).json();
  assert.equal(dup.deduped, true); assert.equal(dup.running, true); assert.equal(hits.length, 1);

  // 4. Fresh heartbeats while running -> state 'active' (existing presence feedback preserved).
  const { presence } = require('./chiefPresence');
  assert.equal(presence.accept('MASTER_GROK', 'MASTER_GROK'), true);
  assert.equal(presence.accept('DOT_CHIEF', 'DOT_CHIEF'), true);
  assert.equal((await (await get()).json()).state, 'active');

  // 5. STOP via toggle (second press): authenticated, action 'stop', 200, running flips false.
  const stopRes = await post({ action: 'toggle' });
  assert.equal(stopRes.status, 200);
  const stopBody = await stopRes.json();
  assert.equal(stopBody.ok, true); assert.equal(stopBody.action, 'stop'); assert.equal(stopBody.running, false); assert.equal(stopBody.last_action, 'stop');
  assert.equal(hits.length, 2);
  const h2 = hits[1];
  assert.equal(h2.url, h1.url, 'stop uses the same webhook URL unless a stop URL is configured');
  assert.equal(h2.headers.authorization, 'Bearer ' + SECRET); assert.ok(sigOk(h2));
  const p2 = JSON.parse(h2.body); assert.equal(p2.action, 'stop'); assert.equal(p2.legacy_action, 'auto_stop');
  assert.equal((await (await get()).json()).running, false);
  assert.equal((await (await get()).json()).state, 'idle');

  // 6. Failed webhook never flips running (both directions).
  mockStatus = 500;
  let bad = await post({ action: 'start' });
  assert.equal(bad.status, 502); const badBody = await bad.json();
  assert.equal(badBody.ok, false); assert.equal(badBody.running, false);
  assert.equal((await (await get()).json()).running, false);
  mockStatus = 200;
  assert.equal((await post({ action: 'start' })).status, 200);
  assert.equal((await (await get()).json()).running, true);
  mockStatus = 401;
  bad = await post({ action: 'stop' });
  assert.equal(bad.status, 502); assert.equal((await bad.json()).running, true);
  assert.equal((await (await get()).json()).running, true, 'failed stop keeps running=true');
  mockStatus = 200;
  assert.equal((await post({ action: 'stop' })).status, 200);
  assert.equal((await (await get()).json()).running, false);

  // 7. Legacy / empty-body callers: {} and no body are toggles (stopped -> start).
  const before = hits.length;
  const legacy = await post({});
  assert.equal(legacy.status, 200); assert.equal((await legacy.json()).action, 'start');
  assert.equal(JSON.parse(hits[before].body).action, 'start');
  assert.equal((await post({ action: 'toggle' })).status, 200); // back to stopped
  assert.equal((await (await get()).json()).running, false);
  const noBody = await post(undefined); assert.equal(noBody.status, 200); assert.equal((await noBody.json()).action, 'start');
  assert.equal((await post({ action: 'stop' })).status, 200);

  // 8. Unit: config, separate stop webhook, unconfigured, error, never auto-fires on create.
  const sa = require('./startAgents');
  const fakePresence = { snapshot: () => ({}) };
  const calls = [];
  const f = async (url, opts) => { calls.push({ url, opts }); return { ok: true, status: 204 }; };
  const ctl = sa.create({ env: { HEART_AUTO_START_WEBHOOK_URL: 'https://start.example/h', HEART_AUTO_START_WEBHOOK_SECRET: 's1', HEART_AUTO_STOP_WEBHOOK_URL: 'https://stop.example/h', HEART_AUTO_STOP_WEBHOOK_SECRET: 's2' }, presence: fakePresence, fetchImpl: f });
  assert.equal(calls.length, 0); assert.equal(ctl.state().running, false);
  assert.equal((await ctl.trigger('start')).code, 200);
  assert.equal((await ctl.trigger('stop')).code, 200);
  assert.equal(calls[0].url, 'https://start.example/h'); assert.equal(calls[0].opts.headers.Authorization, 'Bearer s1');
  assert.equal(calls[1].url, 'https://stop.example/h'); assert.equal(calls[1].opts.headers.Authorization, 'Bearer s2');
  assert.equal(JSON.parse(calls[1].opts.body).action, 'stop');
  const unconf = sa.create({ env: {}, presence: fakePresence });
  assert.equal((await unconf.trigger('start')).code, 503); assert.equal(unconf.state().running, false); assert.equal(unconf.state().configured, false);
  assert.equal(sa.webhookConfig({ HEART_AUTO_START_WEBHOOK_URL: 'http://evil.example/x' }), null);
  const thrower = sa.create({ env: { HEART_AUTO_START_WEBHOOK_URL: 'https://example.invalid/x' }, presence: fakePresence, fetchImpl: async () => { throw new Error('net'); } });
  assert.equal((await thrower.trigger('start')).code, 502); assert.equal(thrower.state().running, false);
  // concurrent presses: second one is rejected while the first is in flight
  let release; const gate = new Promise(r => { release = r; });
  const slow = sa.create({ env: { HEART_AUTO_START_WEBHOOK_URL: 'https://example.invalid/x' }, presence: fakePresence, fetchImpl: async () => { await gate; return { ok: true, status: 200 }; } });
  const first = slow.trigger('start'); const second = await slow.trigger('stop');
  assert.equal(second.code, 409); release(); assert.equal((await first).code, 200); assert.equal(slow.state().running, true);

  // 9. Dashboard: heart untouched, ONE toggle button beside it, label only "On"/"Off", server-synced state.
  const html = fs.readFileSync(__dirname + '/dashboard.html', 'utf8');
  const heart = '<button type="button" id="grok-heart-check" class="fs-btn" aria-label="Heartbeat check" aria-pressed="false" title="Heartbeat check off"><span aria-hidden="true">\u2665</span></button><span id="grok-heart-result" role="status" class="grok-heart-result"></span>';
  assert.ok(html.includes(heart + '<button type="button" id="owner-start-agents" class="fs-btn" aria-label="On" aria-pressed="false" title="On" data-state="off">On</button></div>'), 'heart unchanged, toggle right beside it, initial label On');
  assert.equal((html.match(/id="owner-start-agents"/g) || []).length, 1);
  assert.ok(!/>\s*Start Agents\s*</.test(html) && !/>\s*Stop Agents\s*</.test(html) && !html.includes('Turn off agents'), 'no Start/Stop Agents labels');
  const heartOnly = html.slice(html.indexOf('<script id="grok-heart-check-script">'), html.indexOf('<script id="owner-start-agents-script">'));
  assert.ok(heartOnly.length > 100 && !heartOnly.includes('/hub/start-agents'), 'heart handler must not call start-agents');
  assert.ok(html.includes("fetch('/hub/start-agents',{cache:'no-store'})"), 'GET sync on load');
  assert.ok(html.includes('aria-pressed') && html.includes("dataset.state=running?'on':'off'"));
  assert.ok(html.includes('JSON.stringify({action:want})') && html.includes("running?'stop':'start'"));
  assert.match(html, /#owner-start-agents\[data-state=on\]/); assert.match(html, /#owner-start-agents\[data-state=off\]/);

  // 10. Run the real dashboard script against a stub DOM + fake server: load sync sends no POST; On -> Off -> On.
  const m = html.match(/<script id="owner-start-agents-script">([\s\S]*?)<\/script>/);
  const attrs = {}; const listeners = {};
  const btn = { textContent: 'On', dataset: { state: 'off' }, title: 'On', disabled: false, setAttribute: (k, v) => { attrs[k] = v; }, addEventListener: (e, fn) => { listeners[e] = fn; } };
  const result = { textContent: '' };
  let srvRunning = true; const reqs = [];
  const fakeFetch = async (url, o) => {
    reqs.push({ url, method: (o && o.method) || 'GET', body: o && o.body });
    if (!o || !o.method) return { ok: true, status: 200, json: async () => ({ ok: true, running: srvRunning }) };
    const want = JSON.parse(o.body).action; srvRunning = want === 'start';
    return { ok: true, status: 200, json: async () => ({ ok: true, running: srvRunning }) };
  };
  const ctx = { document: { getElementById: id => (id === 'owner-start-agents' ? btn : id === 'grok-heart-result' ? result : null) }, fetch: fakeFetch, JSON, String, Error };
  vm.runInNewContext(m[1], ctx);
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(reqs.map(r => r.method), ['GET'], 'page load only syncs state (GET), never POSTs');
  assert.equal(btn.textContent, 'Off'); assert.equal(btn.dataset.state, 'on'); assert.equal(attrs['aria-pressed'], 'true'); // server was running across reload
  await listeners.click(); // running -> press -> stop
  assert.equal(JSON.parse(reqs[1].body).action, 'stop'); assert.equal(btn.textContent, 'On'); assert.equal(btn.dataset.state, 'off'); assert.equal(attrs['aria-pressed'], 'false');
  await listeners.click(); // stopped -> press -> start
  assert.equal(JSON.parse(reqs[2].body).action, 'start'); assert.equal(btn.textContent, 'Off'); assert.equal(btn.dataset.state, 'on'); assert.equal(attrs['aria-pressed'], 'true');
  const failFetch = async (u, o) => (o && o.method ? { ok: false, status: 502, json: async () => ({ ok: false, running: true }) } : { ok: true, status: 200, json: async () => ({ ok: true, running: true }) });
  const ctx2 = { document: ctx.document, fetch: failFetch, JSON, String, Error };
  btn.textContent = 'On'; vm.runInNewContext(m[1], ctx2); await new Promise(r => setTimeout(r, 10));
  assert.equal(btn.textContent, 'Off'); await listeners.click();
  assert.equal(btn.textContent, 'Off', 'failed stop keeps the button on Off (agents still running)'); assert.equal(btn.dataset.state, 'error');

  await new Promise(r => server.close(r)); await new Promise(r => mock.close(r));
  console.log('start-agents tests passed');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
