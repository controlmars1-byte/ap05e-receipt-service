'use strict';
// Agent Swap tests: pure helpers always; HTTP round-trip when TEST_DATABASE_URL (disposable Postgres) is set.
const assert = require('assert');
const sw = require('./agentSwap');
// pure
let m = sw.meterView('QUINN', null); assert.strictEqual(m.label, 'local, no limit'); assert.strictEqual(m.measured, false);
m = sw.meterView('DOT_CHIEF', null); assert.strictEqual(m.label, 'ChatGPT, not measured');
m = sw.meterView('MASTER_GROK', { provider: 'Grok Bot', used_pct: '91.5', left_pct: '8.5', resets_at: '2026-12-18T07:07:00Z', as_of: '2026-12-14T04:15:00Z' });
assert.strictEqual(m.left_pct, 8.5); assert.strictEqual(m.used_pct, 91.5); assert.ok(/AEDT/.test(m.as_of_melbourne)); assert.ok(/18 Dec/.test(m.resets_at_melbourne) && /6:07/.test(m.resets_at_melbourne));
let a = sw.autoSleepView({ left_pct: 8.5, as_of: '2026-12-14T04:15:00Z' }, false);
assert.strictEqual(a.threshold_left_pct, 10); assert.strictEqual(a.target, 'QUINN'); assert.strictEqual(a.below_threshold, true); assert.strictEqual(a.armed, false); assert.strictEqual(a.action_due, false);
a = sw.autoSleepView({ left_pct: 8.5, auto_sleep_armed: true }, false); assert.strictEqual(a.action_due, true);
a = sw.autoSleepView({ left_pct: 8.5, auto_sleep_armed: true }, true); assert.strictEqual(a.action_due, false);
assert.strictEqual(sw.autoSleepView(null, false).current_left_pct, null);
assert.deepStrictEqual(sw.ESCALATE.QUINN, ['MASTER_GROK', 'DOT_CHIEF', 'GROK_AGENT_3']);
assert.strictEqual(sw.lowPowerView('QUINN', true).model, 'qwen3:4b-instruct'); assert.strictEqual(sw.lowPowerView('QUINN', true).poll_interval_s, 60);
console.log('agent swap pure tests passed');
const DB = process.env.TEST_DATABASE_URL;
if (!DB) { console.log('agent swap HTTP tests skipped (no TEST_DATABASE_URL)'); process.exit(0); }
for (const w of ['MASTER_GROK', 'DOT_CHIEF', 'DOT_THREE', 'QUINN']) process.env['TOKEN_' + w] = 'test-token-' + w + '-0123456789';
process.env.DATABASE_URL = DB;
const { server, hub } = require('./server');
const tk = w => 'test-token-' + w + '-0123456789';
(async () => {
  if (!hub.publicDb().connected) await hub.init(DB);
  await new Promise(r => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (meth, p, tok, body) => { const r = await fetch(base + p, { method: meth, headers: Object.assign({ 'Content-Type': 'application/json' }, tok ? { Authorization: 'Bearer ' + tok } : {}), body: body ? JSON.stringify(body) : undefined }); return [r.status, await r.json()]; };
  let [c, j] = await call('GET', '/hub/swap/state'); assert.strictEqual(c, 200); assert.ok(j.agents.find(x => x.agent === 'QUINN').usage.label === 'local, no limit');
  assert.strictEqual((await call('POST', '/hub/swap/sleep', null, { agent: 'DOT_THREE' }))[0], 401);
  assert.strictEqual((await call('POST', '/hub/usage', tk('DOT_THREE'), { agent: 'MASTER_GROK', left_pct: 5 }))[0], 403);
  [c, j] = await call('POST', '/hub/usage', tk('MASTER_GROK'), { agent: 'MASTER_GROK', used_pct: 91.5, left_pct: 8.5, resets_at: '2026-12-18T18:07:00+11:00', auto_sleep_threshold_left_pct: 10, auto_sleep_target: 'QUINN' });
  assert.strictEqual(c, 200, JSON.stringify(j)); assert.strictEqual(j.auto_sleep.below_threshold, true); assert.strictEqual(j.auto_sleep.action_due, false);
  [c, j] = await call('POST', '/hub/swap/sleep', tk('DOT_CHIEF'), { agent: 'DOT_THREE', decisions: ['d1'], note: 'test' }); assert.strictEqual(c, 200, JSON.stringify(j));
  assert.ok(j.handoff.id > 0 && /# Handoff: Dot 3/.test(j.handoff.markdown));
  assert.strictEqual(j.state.agents.find(x => x.agent === 'DOT_THREE').sleeping, true);
  const hid = j.handoff.id;
  [c, j] = await call('POST', '/hub/claim', tk('DOT_THREE'), {}); assert.strictEqual(c, 409);
  [c, j] = await call('POST', '/hub/swap/activate', tk('DOT_CHIEF'), { agent: 'DOT_THREE', low_power: true }); assert.strictEqual(c, 200, JSON.stringify(j));
  assert.strictEqual(j.woke, true); assert.strictEqual(j.pending_handoff_id, hid); assert.strictEqual(j.state.agents.find(x => x.agent === 'DOT_THREE').low_power, true);
  [c, j] = await call('GET', '/hub/swap/handoff?agent=DOT_THREE', tk('DOT_THREE')); assert.strictEqual(c, 200); assert.strictEqual(j.handoff.id, hid);
  [c, j] = await call('POST', '/hub/swap/handoff/ack', tk('DOT_THREE'), {}); assert.strictEqual(c, 200);
  // escalate: QN wakes an already-awake agent -> no wake, handoff from QN attached
  [c, j] = await call('POST', '/hub/swap/activate', tk('QUINN'), { agent: 'DOT_CHIEF', from: 'QUINN' }); assert.strictEqual(c, 200); assert.strictEqual(j.woke, false);
  [c, j] = await call('POST', '/hub/swap/activate', tk('DOT_CHIEF'), { agent: 'DOT_THREE', low_power: false }); assert.strictEqual(j.low_power, false);
  // legacy endpoints unchanged
  [c, j] = await call('POST', '/hub/sleep', tk('DOT_CHIEF'), { agent: 'DOT_THREE' }); assert.strictEqual(c, 200); assert.strictEqual(j.sleeping, true);
  [c, j] = await call('POST', '/hub/wake', tk('DOT_CHIEF'), { agent: 'DOT_THREE' }); assert.strictEqual(c, 200); assert.strictEqual(j.sleeping, false);
  const html = await (await fetch(base + '/hub/dashboard?view=classic')).text(); assert.ok(html.includes('id="swap-grid"') && html.includes('id="sleep-grid"'));
  console.log('agent swap HTTP tests passed'); server.close(); await hub.close(); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
