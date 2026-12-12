'use strict';
// Owner-only Start Agents: access-control + forwarding + dashboard wiring. Local mock webhook only. No secrets printed.
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');

const OWNER = 'o'.repeat(40) + 'OWNER-FIXTURE';
const DOT = 'd'.repeat(24) + 'DOT-FIXTURE-TOKEN';
const GROK = 'g'.repeat(24) + 'GROK-FIXTURE-TOKEN';
const SECRET = 'webhook-secret-fixture';

(async () => {
  const hits = [];
  const mock = http.createServer((req, res) => {
    const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => {
      hits.push({ method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}');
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
  const call = (method, auth) => fetch(base + '/hub/start-agents', { method, headers: auth ? { Authorization: 'Bearer ' + auth, 'Content-Type': 'application/json' } : {}, body: method === 'POST' ? '{}' : undefined });

  // 1. Non-owner callers are refused and never reach the webhook.
  for (const [label, tok] of [['anonymous', null], ['DOT_CHIEF worker token', DOT], ['MASTER_GROK worker token', GROK], ['garbage token', 'nope'], ['webhook secret', SECRET]]) {
    for (const m of ['POST', 'GET']) { const r = await call(m, tok); assert.equal(r.status, 401, label + ' ' + m + ' must be 401'); }
  }
  assert.equal(hits.length, 0, 'webhook must not be hit by non-owner');
  assert.equal((await call('PUT', OWNER)).status, 405);

  // 2. Owner succeeds, webhook gets signed payload.
  const ok = await call('POST', OWNER);
  assert.equal(ok.status, 202);
  const body = await ok.json();
  assert.equal(body.ok, true); assert.equal(body.forwarded, true); assert.equal(body.state, 'starting');
  assert.equal(hits.length, 1);
  const h = hits[0];
  assert.equal(h.method, 'POST'); assert.equal(h.headers['content-type'], 'application/json');
  assert.equal(h.headers.authorization, 'Bearer ' + SECRET);
  const payload = JSON.parse(h.body);
  assert.equal(payload.action, 'auto_start'); assert.equal(payload.source, 'hub_v2_heart_icon'); assert.ok(Date.parse(payload.triggered_at));
  assert.equal(h.headers['x-hub-signature-256'], 'sha256=' + crypto.createHmac('sha256', SECRET).update(h.body).digest('hex'));
  assert.ok(!JSON.stringify(body).includes(SECRET), 'secret never returned');

  // 3. Rapid second click is deduped (no second webhook hit).
  const again = await (await call('POST', OWNER)).json();
  assert.equal(again.deduped, true); assert.equal(hits.length, 1);

  // 4. Owner status feedback.
  const st = await call('GET', OWNER); assert.equal(st.status, 200);
  const sj = await st.json(); assert.ok(['starting', 'idle', 'active'].includes(sj.state)); assert.ok('MASTER_GROK' in sj.lanes && 'DOT_CHIEF' in sj.lanes);

  // 5. Fresh authenticated heartbeats flip state to active (presence module, no live Hub DB).
  const { presence } = require('./chiefPresence');
  assert.equal(presence.accept('MASTER_GROK', 'MASTER_GROK'), true);
  assert.equal(presence.accept('DOT_CHIEF', 'DOT_CHIEF'), true);
  assert.equal((await (await call('GET', OWNER)).json()).state, 'active');

  // 6. Unit: unconfigured webhook -> 503; webhook error -> 502; non-https remote URL refused.
  const sa = require('./startAgents');
  const fakePresence = { snapshot: () => ({}) };
  assert.equal((await sa.create({ env: {}, presence: fakePresence }).trigger()).code, 503);
  assert.equal(sa.webhookConfig({ HEART_AUTO_START_WEBHOOK_URL: 'http://evil.example/x' }), null);
  assert.equal((await sa.create({ env: { HEART_AUTO_START_WEBHOOK_URL: 'https://example.invalid/x' }, presence: fakePresence, fetchImpl: async () => ({ ok: false, status: 401 }) }).trigger()).code, 502);

  // 7. Dashboard: heart untouched, new button next to it, owner-gated, no layout/panels added.
  const html = fs.readFileSync(__dirname + '/dashboard.html', 'utf8');
  assert.match(html, /<span id="grok-heart-result"[^>]*><\/span><button type="button" id="owner-start-agents"[^>]*hidden="hidden"[^>]*>Start Agents<\/button>/);
  const heartOnly = html.slice(html.indexOf('<script id="grok-heart-check-script">'), html.indexOf('<script id="owner-start-agents-script">'));
  assert.ok(!heartOnly.includes('/hub/start-agents'), 'heart handler must not call start-agents');
  assert.ok(html.includes("fetch('/hub/start-agents',{method:'POST'"));
  assert.equal((html.match(/id="owner-start-agents"/g) || []).length, 1);

  await new Promise(r => server.close(r)); await new Promise(r => mock.close(r));
  console.log('start-agents tests passed');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
