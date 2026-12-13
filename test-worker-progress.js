'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const progress = require('./workerProgress');

const WRITE = '/hub/worker-progress';
const READ = WRITE + '/read';
const worker = 'DOT_TWO';
const workerKey = 'worker-fixture';
const ownerKey = '0123456789-owner-only-fixture-key-abcdefghij';
const env = { HUB_WORKER_PROGRESS_ENABLED: 'true', HUB_WORKER_PROGRESS_OWNER_TOKEN: ownerKey };

function call({ p = READ, method = 'POST', token, body = { task_id: 'fixture' }, config = env, tx, ready = true }) {
  const req = { method, headers: token ? { authorization: 'Bearer ' + token } : {} };
  const identify = r => r.headers.authorization === 'Bearer ' + workerKey ? worker :
    r.headers.authorization === 'Bearer other-fixture' ? 'DOT_THREE' : null;
  let result;
  return progress.route({ req, res: {}, p, tx, env: config, ready, identify, readJson: async () => body,
    send: (_, status, body, headers) => { result = { status, body, headers }; }
  }).then(handled => ({ handled, ...result }));
}

test('disabled, unauthenticated, malformed, wrong method and unrelated requests do not touch storage', async () => {
  const tx = () => { throw Error('unexpected storage access'); };
  assert.equal((await call({ p: '/hub/state', tx })).handled, false);
  assert.equal((await call({ config: {}, token: ownerKey, tx })).status, 404);
  assert.equal((await call({ method: 'GET', token: ownerKey, tx })).status, 405);
  assert.equal((await call({ tx })).status, 401);
  assert.equal((await call({ p: WRITE, token: ownerKey, tx })).status, 401);
  assert.equal((await call({ token: ownerKey, tx, config: { ...env, TOKEN_DOT_THREE: ownerKey } })).status, 401);
  assert.equal((await call({ token: ownerKey, ready: false, tx })).status, 503);
  assert.equal((await call({ p: WRITE, token: workerKey, tx,
    body: { task_id: 'fixture', claim_id: '1', seq: 1, pct: '0' } })).status, 400);
  assert.equal((await call({ p: WRITE, token: workerKey, tx,
    body: { task_id: 'fixture', claim_id: '1', seq: 1, pct: 0, worker: 'DOT_THREE' } })).status, 400);
});

async function exercise(tx, expired, reClaim) {
  const key = { task_id: 'fixture' };
  const read = (token = ownerKey) => call({ token, tx, body: key });
  const write = (seq, pct, claim_id = '1', token = workerKey) =>
    call({ p: WRITE, token, tx, body: { ...key, claim_id, seq, pct } });

  const empty = await read();
  assert.equal(empty.status, 200);
  assert.equal(empty.headers['Cache-Control'], 'private, no-store');
  assert.equal(empty.body.state, 'unreported');
  assert.equal(empty.body.progress, null);
  assert.equal((await read('other-fixture')).status, 404);
  assert.equal((await write(1, 0, '1', 'other-fixture')).status, 404);
  assert.equal((await read(workerKey)).body.progress, null);

  const zero = await write(1, 0);
  assert.equal(zero.body.progress.pct, 0);
  assert.equal(zero.body.state, 'reported');
  assert.equal((await write(1, 0)).body.duplicate, true);
  assert.equal((await write(1, 1)).body.code, 'STALE_PROGRESS');
  assert.equal((await write(2, 50)).body.progress.pct, 50);
  assert.equal((await write(1, 80)).body.code, 'STALE_PROGRESS');
  assert.equal((await write(3, 49)).body.code, 'STALE_PROGRESS');
  assert.equal((await read()).body.progress.pct, 50);

  await expired();
  assert.equal((await write(3, 75)).body.code, 'NO_ACTIVE_CLAIM');
  assert.equal((await read()).body.state, 'no_active_claim');
  assert.equal((await read()).body.progress, null);

  await reClaim();
  assert.equal((await read()).body.progress, null);
  assert.equal((await write(4, 80, '1')).body.code, 'CLAIM_CHANGED');
  assert.equal((await write(1, 10, '2')).body.progress.pct, 10);
}

test('claim ownership, zero, duplicates, stale writes, expiry and replacement are distinguished', async () => {
  let task = { claimed_by: worker, status: 'claimed' }, claim = '1', row;
  const tx = f => f({ query: async (sql, args) => {
    if (sql.includes('FOR UPDATE')) return { rows: [task] };
    if (sql.includes('JOIN hub_events')) {
      assert(sql.includes('e.ts=t.claimed_at'));
      assert(sql.includes('lease_expires_at>clock_timestamp()'));
      return { rows: claim ? [{ claim_id: claim }] : [] };
    }
    if (sql.startsWith('SELECT seq,pct')) return { rows: row && row.claim_id === args[1] ? [row] : [] };
    assert(sql.includes('AND status=\'claimed\''));
    row = { claim_id: args[1], seq: args[2], pct: args[3], reported_at: 'fixture' };
    return { rows: [row] };
  }});
  await exercise(tx, async () => { claim = null; }, async () => { claim = '2'; });
});

test('transactional progress lifecycle with disposable Postgres', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const url = new URL(process.env.TEST_DATABASE_URL);
  assert(!process.env.DATABASE_URL && url.hostname === '127.0.0.1' &&
    /^\/dot_progress_test_[A-Za-z0-9_]+$/.test(url.pathname), 'Loopback dot_progress_test_* database only');
  const { Client } = require('pg');
  const db = new Client({ connectionString: url.toString() });
  await db.connect();
  const schema = 'progress_' + randomUUID().replaceAll('-', '');
  try {
    await db.query('BEGIN');
    await db.query('CREATE SCHEMA ' + schema);
    await db.query('SET LOCAL search_path TO ' + schema);
    await db.query("CREATE TABLE hub_tasks(task_id text PRIMARY KEY, claimed_by text, status text, claimed_at timestamptz, lease_expires_at timestamptz)");
    await db.query("CREATE TABLE hub_events(event_id bigint PRIMARY KEY, task_id text, agent text, type text, ts timestamptz)");
    await progress.migrate(db);
    await db.query("INSERT INTO hub_tasks VALUES ('fixture','DOT_TWO','claimed',now(),clock_timestamp()+interval '10 minutes')");
    await db.query("INSERT INTO hub_events SELECT 1,task_id,claimed_by,'TASK_CLAIMED',claimed_at FROM hub_tasks");
    const tx = async fn => {
      await db.query('SAVEPOINT request');
      try { const value = await fn(db); await db.query('RELEASE SAVEPOINT request'); return value; }
      catch (error) { await db.query('ROLLBACK TO SAVEPOINT request'); await db.query('RELEASE SAVEPOINT request'); throw error; }
    };
    await exercise(tx, () => db.query("UPDATE hub_tasks SET lease_expires_at=clock_timestamp()-interval '1 second'"),
      async () => {
        await db.query("UPDATE hub_tasks SET claimed_at=clock_timestamp(),lease_expires_at=clock_timestamp()+interval '10 minutes'");
        await db.query("INSERT INTO hub_events SELECT 2,task_id,claimed_by,'TASK_CLAIMED',claimed_at FROM hub_tasks");
      });
  } finally { await db.query('ROLLBACK').catch(() => {}); await db.end(); }
});
