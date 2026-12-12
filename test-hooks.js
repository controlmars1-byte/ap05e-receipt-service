'use strict';
// NPS-160: hooks.js diagnostics, throttling, circuit breaker, dead-webhook alert (local mock webhook; no network)
const http = require('http');
const assert = require('assert');
let mode = 400, hits = 0;
const srv = http.createServer((q, s) => { hits++; q.resume(); q.on('end', () => { s.statusCode = mode; s.end(mode === 400 ? '{"code":"bad_request","message":"mock reject"}' : '{"ok":true}'); }); });
srv.listen(0, async () => {
  process.env.HUB_WEBHOOK_URL = 'http://127.0.0.1:' + srv.address().port + '/x';
  process.env.HUB_WEBHOOK_SECRET = 'unit-secret';
  const hooks = require('./hooks');
  assert.strictEqual(hooks.getStatus().dead_webhook.active, false);
  // failures: 400 body captured, dead alert after 3, breaker opens after 5
  for (let i = 0; i < 3; i++) await hooks.fire('lane.task_changed', { agent: 'MASTER_GROK', n: i }, { force: true });
  let st = hooks.getStatus();
  assert.strictEqual(st.failed, 3); assert.strictEqual(st.delivered, 0);
  assert.strictEqual(st.last_error.http_status, 400); assert.ok(/mock reject/.test(st.last_error.body));
  assert.strictEqual(st.dead_webhook.active, true);
  for (let i = 3; i < 5; i++) await hooks.fire('lane.task_changed', { agent: 'MASTER_GROK', n: i }, { force: true });
  const before = hits;
  const r = await hooks.fire('lane.task_changed', { agent: 'MASTER_GROK', n: 99 }, { force: true });
  assert.strictEqual(r.skipped, 'circuit_open'); assert.strictEqual(hits, before);
  // a test push bypasses the breaker and recovers it
  mode = 200;
  const t = await hooks.fire('hub.test', { test: true }, { force: true });
  assert.strictEqual(t.http_status, 200);
  st = hooks.getStatus();
  assert.strictEqual(st.delivered, 1); assert.strictEqual(st.consecutive_failures, 0); assert.strictEqual(st.circuit_open, false);
  // heartbeat flood: 50 pushes for one agent => at most 1 delivered; meaningful events never throttled
  const h0 = hits;
  for (let i = 0; i < 50; i++) await hooks.fire('heartbeat.received', { agent: 'DOT_TWO', i }, { force: true });
  assert.strictEqual(hits - h0, 1);
  const h1 = hits;
  for (let i = 0; i < 8; i++) await hooks.fire('lane.task_changed', { agent: 'DOT_TWO', i }, { force: true });
  assert.strictEqual(hits - h1, 8);
  // flood across many agents: shared bucket caps the burst
  const h2 = hits;
  for (let i = 0; i < 40; i++) await hooks.fire('heartbeat.received', { agent: 'A' + i }, { force: true });
  assert.ok(hits - h2 <= 11, 'bucket burst capped, got ' + (hits - h2));
  assert.ok(hooks.getStatus().throttled > 40);
  const hs = hooks.getStatus();
  assert.ok(hs.hourly.total <= hs.hourly.hard_cap && hs.hourly.low <= hs.hourly.low_cap);
  // hourly budget: non-critical events stop at the soft cap, critical ones still pass
  let skipped = 0;
  for (let i = 0; i < 200; i++) { const x = await hooks.fire('milestone.changed', { i }, { force: true }); if (x.skipped === 'hourly_budget') skipped++; }
  assert.ok(skipped > 0 && hooks.getStatus().hourly.total <= hs.hourly.soft_cap, 'soft cap holds');
  const cr = await hooks.fire('deploy.failed', { commit_hash: 'x' }, { force: true });
  assert.strictEqual(cr.http_status, 200);
  console.log('hooks tests passed');
  srv.close();
});
