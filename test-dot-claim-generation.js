'use strict';
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const hub = require('./hub');

test('one ticket; only the new Dot 2 claim can finish after expiry', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  assert(!process.env.DATABASE_URL);
  const db = new URL(process.env.TEST_DATABASE_URL);
  assert.equal(db.hostname, '127.0.0.1');
  assert.match(db.pathname, /^\/dot_runner_test/);
  process.env.PGSSL = 'disable';
  const task_id = 'DOT2-GENERATION-' + randomUUID();
  const input = { task_id, title: 'Fictional claim recovery test', assigned_to: 'DOT_TWO' };
  try {
    const ready = await hub.init(db.toString());
    assert(ready.migrated, ready.error);
    await hub.createTask('DOT_CHIEF', input);
    await assert.rejects(hub.createTask('DOT_CHIEF', input), { code: 'EXISTS' });
    const old = (await hub.claim('DOT_TWO', task_id, true)).task.claim_generation;
    assert.match(old, /^[a-f0-9-]{36}$/i);
    await hub._pool().query("UPDATE hub_tasks SET lease_expires_at = now() - interval '1 second' WHERE task_id = $1", [task_id]);
    await hub.sweepNow();
    const replacement = (await hub.claim('DOT_TWO', task_id, true)).task.claim_generation;
    assert.notEqual(old, replacement);
    await assert.rejects(hub.complete('DOT_TWO', task_id, 'stale completion', old), { code: 'STALE_CLAIM' });
    await assert.rejects(hub.complete('DOT_TWO', task_id, 'missing generation'), { code: 'STALE_CLAIM' });
    await assert.rejects(hub.fail('DOT_TWO', task_id, 'stale failure', old), { code: 'STALE_CLAIM' });
    const result = await hub.complete('DOT_TWO', task_id, 'verified fixture result', replacement);
    assert.equal(result.completed_by, 'DOT_TWO');
    assert.equal(result.status, 'completed');
    const { rows } = await hub._pool().query('SELECT type FROM hub_events WHERE task_id = $1 ORDER BY event_id', [task_id]);
    assert.deepEqual(rows.map(r => r.type), ['TASK_CREATED', 'TASK_CLAIMED', 'LEASE_EXPIRED', 'TASK_CLAIMED', 'TASK_COMPLETED']);
  } finally {
    await hub.close();
  }
});
