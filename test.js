'use strict';
const assert = require('assert');
process.env.RESUME_WINDOW_MS = '1'; // strict mode for legacy assertions
for (const w of ['GROK_AGENT_3','DOT_CHIEF','MASTER_GROK']) process.env['TOKEN_' + w] = 'test-token-' + w + '-0123456789';
const { server } = require('./server');
server.listen(0, async () => {
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (m, p, tok, body) => { const r = await fetch(base + p, { method: m, headers: Object.assign({ 'Content-Type': 'application/json' }, tok ? { Authorization: 'Bearer ' + tok } : {}), body: body ? JSON.stringify(body) : undefined }); return [r.status, await r.json()]; };
  const T3 = 'test-token-GROK_AGENT_3-0123456789', TD = 'test-token-DOT_CHIEF-0123456789', TM = 'test-token-MASTER_GROK-0123456789';
  const b = (o) => Object.assign({ worker: 'grok-agent-3', action: 'clock-on', task: 'AP-05E-236', lane: 'emergency', run_id: 'r1', attempt: 1 }, o);
  assert.strictEqual((await call('GET', '/health'))[0], 200);
  assert.strictEqual((await call('POST', '/receipt', null, b()))[0], 401);
  assert.strictEqual((await call('POST', '/receipt', 'bad', b()))[0], 401);
  assert.strictEqual((await call('POST', '/receipt', TD, b()))[0], 403);
  assert.strictEqual((await call('POST', '/receipt', TM, b()))[0], 403);
  assert.strictEqual((await call('POST', '/receipt', T3, b({ action: 'heartbeat' })))[0], 409);
  let [c, j] = await call('POST', '/receipt/emergency', T3, b()); assert.strictEqual(c, 200); assert.strictEqual(j.fast_path, true);
  assert.strictEqual((await call('POST', '/receipt', T3, b()))[0], 409);
  assert.strictEqual((await call('POST', '/receipt', T3, b({ action: 'heartbeat' })))[0], 200);
  assert.strictEqual((await call('POST', '/receipt', T3, b({ task: 'X-1', fast_path: true })))[0], 400);
  assert.strictEqual((await call('POST', '/receipt', T3, b({ action: 'clock-off' })))[0], 200);
  assert.strictEqual((await call('POST', '/receipt', T3, b({ action: 'heartbeat' })))[0], 409);
  assert.strictEqual((await call('POST', '/receipt', T3, b({ run_id: 'r0', attempt: 1, ts: '2020-01-01T00:00:00Z' })))[0], 409);
  assert.strictEqual((await call('GET', '/receipts'))[0], 401);
  [c, j] = await call('GET', '/receipts', TD); assert.strictEqual(c, 200); assert.ok(j.receipts.length === 3);
  [c, j] = await call('GET', '/status'); assert.strictEqual(c, 200); assert.ok(j.workers.GROK_AGENT_3 && !('note' in j.workers.GROK_AGENT_3));
  console.log('all tests passed'); server.close();
});
