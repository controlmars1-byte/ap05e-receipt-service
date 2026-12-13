'use strict';
// Per-chief Watchdog ON chat pings + Claude label (13 Dec 2026).
const os = require('os'); const path = require('path'); const fs = require('fs'); const http = require('http');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nps-chief-chat-'));
process.env.AUTOPILOT_REPO_FILE = path.join(tmp, 'autopilot.json'); process.env.AUTOPILOT_PATH = path.join(tmp, 'box.json');
process.env.AUTOPILOT_NO_GITHUB = '1'; process.env.CHIEF_OF_STAFF_PATH = path.join(tmp, 'cos.json');
for (const k of Object.keys(process.env)) if (k.startsWith('CHIEF_CHAT_WEBHOOK_')) delete process.env[k];
const assert = require('node:assert/strict');
const ap = require('./autopilot'); const cc = require('./chiefChat'); const hooks = require('./hooks');
(async () => {
  // 1. the Claude label never turns into "Dot 1"
  const w = hooks.withAgentLabel('watchdog.armed', { board: 'claude', board_name: 'Chief of Claude', headline: 'Chief of Claude Watchdog is now ON', message: 'Chief of Claude Watchdog is now ON and actively working through tasks.' });
  assert.ok(!/Dot 1/.test(JSON.stringify(w)), 'no Dot 1'); assert.equal(w.data.headline, 'Chief of Claude Watchdog is now ON');
  assert.ok(!/Dot 1/.test(JSON.stringify(hooks.CANON_LANES)));
  assert.equal(hooks.withAgentLabel('lane.task_changed', { agent: 'GROK_AGENT_3' }).agent_label, 'Claude (lane 8)');
  assert.equal(hooks.withAgentLabel('x', { message: 'Dot 1 finished' }).data.message, 'Claude finished');
  assert.equal(ap.BOARD.claude, 'Chief of Claude');
  // 2. no webhook configured: inbox delivers, webhook reports the exact missing env var, nothing throws
  const seen = [];
  ap.configure({ emit: async (ev, payload) => { seen.push({ ev, payload }); return { ok: true, http_status: 200 }; }, notify: async () => ({ ok: false }) });
  const want = { grok: 'CHIEF_CHAT_WEBHOOK_GROK', astra: 'CHIEF_CHAT_WEBHOOK_CHATGPT', claude: 'CHIEF_CHAT_WEBHOOK_CLAUDE', dot: 'CHIEF_CHAT_WEBHOOK_DOT' };
  for (const s of ['grok', 'astra', 'claude', 'dot']) {
    ap.set(s, false); ap.set(s, true);
    const ev = await ap._armedPings[ap._armedPings.length - 1];
    assert.equal(ev.chief_chat.chief, s); assert.equal(ev.chief_chat.status, 'delivered'); assert.equal(ev.chief_chat.inbox.status, 'delivered');
    assert.equal(ev.chief_chat.webhook.status, 'unconfigured'); assert.equal(ev.chief_chat.webhook.missing_env, want[s]);
    assert.deepEqual(ev.channels.map((c) => c.channel), ['ubuntu_desktop', 'chat', 'voice']); assert.equal(ev.channels[1].status, 'delivered');
    const inbox = await cc.read(s); assert.ok(inbox.messages[0].message.includes(ap.BOARD[s] + ' Watchdog is now ON'));
    assert.equal(ap.getAll().recent_alerts[0].chief_chat.chief, s);
  }
  assert.ok(!seen.some((x) => /Dot 1/.test(JSON.stringify(x))));
  // 3. a configured webhook is called; aliases work; a failing one does not break the other chiefs; no URL leaks
  const got = []; let mode = 'ok';
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { got.push(JSON.parse(b)); res.statusCode = mode === 'ok' ? 200 : 500; res.end('x'); }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); const url = 'http://127.0.0.1:' + srv.address().port + '/secret-token';
  const real = global.fetch; global.fetch = (u, o) => real(String(u).replace(/^https:/, 'http:'), o); // test server is plain http; production requires https
  process.env.CHIEF_CHAT_WEBHOOK_ASTRA = url.replace(/^http:/, 'https:'); process.env.CHIEF_CHAT_WEBHOOK_CLAUDE = url.replace(/^http:/, 'https:');
  let p = await cc.ping('astra', { message: 'hello astra' }); assert.equal(p.webhook.status, 'delivered'); assert.equal(p.webhook.env, 'CHIEF_CHAT_WEBHOOK_ASTRA'); assert.equal(got[0].chief, 'astra');
  mode = 'fail'; p = await cc.ping('claude', { message: 'hello claude' }); assert.equal(p.webhook.status, 'failed'); assert.equal(p.inbox.status, 'delivered'); assert.equal(p.status, 'delivered');
  p = await cc.ping('grok', { message: 'g' }); assert.equal(p.webhook.status, 'unconfigured');
  process.env.CHIEF_CHAT_WEBHOOK_DOT = 'http://insecure.example/x'; p = await cc.ping('dot', { message: 'd' }); assert.equal(p.webhook.status, 'failed'); assert.ok(!JSON.stringify(p).includes('insecure.example'));
  assert.ok(!JSON.stringify(cc.status()).includes('secret-token')); assert.equal(cc.status().astra.chat_webhook, 'configured');
  global.fetch = real; srv.close();
  // 4. route
  const sent = []; const send = (res, code, body) => sent.push([code, body]);
  assert.equal(await cc.route({ req: { method: 'GET' }, res: {}, p: '/hub/chief-chat/inbox', url: new URL('http://x/hub/chief-chat/inbox?chief=chatgpt'), send }), true);
  assert.equal(sent[0][0], 200); assert.equal(sent[0][1].chief, 'astra'); assert.ok(sent[0][1].messages.length >= 1);
  await cc.route({ req: { method: 'GET' }, res: {}, p: '/hub/chief-chat/inbox', url: new URL('http://x/hub/chief-chat/inbox?chief=nope'), send }); assert.equal(sent[1][0], 400);
  assert.equal(await cc.route({ req: { method: 'GET' }, res: {}, p: '/hub/other', url: new URL('http://x/hub/other'), send }), false);
  console.log('test-chief-chat: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
