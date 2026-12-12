'use strict';
// Agent run tracing: local tests only (no DATABASE_URL, no Render, no network beyond 127.0.0.1). No secrets printed.
const assert = require('node:assert/strict');
const fs = require('node:fs');

const TOK = { MASTER_GROK: 'm'.repeat(24) + 'GROK-FIXTURE-TOKEN', DOT_CHIEF: 'd'.repeat(24) + 'DOT-FIXTURE-TOKEN' };
delete process.env.DATABASE_URL;
Object.assign(process.env, { TOKEN_MASTER_GROK: TOK.MASTER_GROK, TOKEN_DOT_CHIEF: TOK.DOT_CHIEF });

(async () => {
  const traces = require('./agentTraces');
  const { server } = require('./server');
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  // The preview does not serve old raw traces, even to a valid worker.
  for (const path of ['/hub/traces','/hub/traces/stalls','/hub/traces/stalls/']) {
    const r=await fetch(base+path);
    assert.equal(r.status,410);
    assert.deepEqual(await r.json(),{ok:false,error:'legacy trace route retired'});
  }
  const rejected=await fetch(base+'/hub/traces',{method:'POST',
    headers:{Authorization:'Bearer '+TOK.MASTER_GROK,'Content-Type':'application/json'},body:'{}'});
  assert.equal(rejected.status,410);

  // 6. Heartbeat functionality untouched (existing /receipt heartbeat flow still works, anonymous still rejected, traces don't alter it)
  const rc = (action, token) => fetch(base + '/receipt', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify({ worker: 'MASTER_GROK', action, task: 'BL-TRACE-HB', lane: 'MASTER_GROK', run_id: 'hb-1', attempt: 1 }) });
  assert.equal((await rc('clock-on', TOK.MASTER_GROK)).status, 200);
  assert.equal((await rc('heartbeat', TOK.MASTER_GROK)).status, 200);
  assert.equal((await rc('heartbeat', 'x'.repeat(40))).status, 401);
  assert.equal((await rc('clock-off', TOK.MASTER_GROK)).status, 200);
  assert.equal((await fetch(base + '/health')).status, 200);
  const hbRoute = await fetch(base + '/hub/heartbeat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.ok([401, 404, 503].includes(hbRoute.status), '/hub/heartbeat still handled by the hub router, not tracing');
  assert.equal((await fetch(base + '/hub/traces', { method: 'DELETE' })).status, 410);

  // 7. Store parity: memory + sqlite + (server default) produce the same results
  for (const forceStore of ['memory', 'sqlite']) {
    const c = traces.create({ forceStore, sqlitePath: null, env: {} });
    const st1 = c.store();
    if (forceStore === 'sqlite') { try { require('node:sqlite'); assert.equal(st1.kind, 'sqlite'); } catch { assert.equal(st1.kind, 'memory'); } } else assert.equal(st1.kind, 'memory');
    for (const chief of traces.CHIEFS) for (const step_type of ['read', 'write', 'stall']) {
      const v = c.validate({ chief, lane: 'MASTER_GROK', task_id: 'P-' + chief, step_type, summary: 'x' }); assert.ok(v.rec);
      await c.insert(v.rec);
    }
    const q = await c.query({ chief: 'astra' }); assert.equal(q.rows.length, 3); assert.equal(q.summary.total, 3); assert.equal(q.summary.stalls, 1);
    assert.equal((await c.query({ lane: traces.normLane('6') })).summary.total, 12);
    assert.equal((await c.stalls({}, 50)).rows.length, 4);
  }
  // sqlite file persistence (local dev)
  try {
    require('node:sqlite');
    const file = require('node:os').tmpdir() + '/agent-traces-test-' + process.pid + '.db';
    const a = traces.create({ sqlitePath: file, env: {} }); await a.insert(a.validate({ chief: 'dot', lane: 1, task_id: 'PERSIST', step_type: 'write', summary: 'persisted' }).rec);
    const b = traces.create({ sqlitePath: file, env: {} }); assert.equal((await b.query({ task_id: 'PERSIST' })).rows.length, 1);
    fs.rmSync(file, { force: true });
  } catch (e) { if (e.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw e; }

  // 8. Postgres path (mock pool): used when connected, parametrised SQL only, never inline user text
  const calls = [];
  const fakePool = { query: async (sql, params) => { calls.push({ sql, params }); if (/^INSERT/.test(sql)) return { rows: [{ seq: 1, id: 'trc_x', chief: params[1], agent: params[2], lane: params[3], lane_no: params[4], task_id: params[5], run_id: params[6], step_type: params[7], summary: params[8], target: params[9], status: params[10], duration_ms: params[11], metadata: JSON.parse(params[12]), created_at: new Date() }] }; return { rows: [] }; } };
  const pg = traces.create({ getPool: () => fakePool, isConnected: () => true, env: {} });
  assert.equal(pg.store().kind, 'postgres');
  await pg.insert(pg.validate({ chief: 'dot', lane: 1, task_id: "x'; DROP TABLE agent_traces;--", step_type: 'read', summary: 's' }).rec);
  await pg.query({ chief: 'dot', task_id: "y' OR '1'='1" });
  assert.ok(calls.every(c => !/DROP TABLE|OR '1'/.test(c.sql)), 'user text never interpolated into SQL');
  assert.ok(calls.some(c => /ORDER BY created_at DESC, seq DESC LIMIT/.test(c.sql)));
  assert.equal(traces.create({ getPool: () => fakePool, isConnected: () => false, env: {} }).store().kind !== 'postgres', true, 'fallback while hub DB not connected');
  const sqls = traces.SCHEMA_PG.join('\n');
  assert.ok(/CREATE TABLE IF NOT EXISTS agent_traces/.test(sqls) && /\(task_id, created_at DESC\)/.test(sqls) && /\(chief, created_at DESC\)/.test(sqls) && /\(lane, created_at DESC\)/.test(sqls));
  const mig = []; await traces.migrate({ query: async s => { mig.push(s); } }); await traces.migrate({ query: async s => { mig.push(s); } });
  assert.equal(mig.length, traces.SCHEMA_PG.length * 2); assert.ok(mig.every(s => /IF NOT EXISTS/.test(s)), 'idempotent DDL');
  const failed = await traces.migrate({ query: async () => { throw new Error('boom postgres://u:p@h/db'); } });
  assert.equal(failed.ok, false); assert.ok(!failed.error.includes('u:p')); // migration failure must not throw into hub.migrate
  await traces.migrate({ query: async () => {} });

  // 9. Optional real Postgres (disposable DB only): set TEST_DATABASE_URL to exercise the production store
  if (process.env.TEST_DATABASE_URL) {
    const { Pool } = require('pg');
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await traces.migrate(pool); await traces.migrate(pool);
    await pool.query('DELETE FROM agent_traces');
    const real = traces.create({ getPool: () => pool, isConnected: () => true, env: {} });
    assert.equal(real.store().kind, 'postgres');
    for (const chief of traces.CHIEFS) for (const step_type of ['read', 'write', 'stall']) await real.insert(real.validate({ chief, lane: chief === 'grok' ? 'MASTER_GROK' : 1, task_id: 'PG-' + chief, step_type, summary: 's', metadata: { n: 1 } }).rec);
    const all2 = await real.query({}, 50); assert.equal(all2.rows.length, 12); assert.equal(all2.summary.stalls, 4); assert.deepEqual(all2.summary.by_chief, { dot: 3, astra: 3, grok: 3, claude: 3 });
    assert.equal((await real.query({ lane: traces.normLane('6') }, 50)).rows.length, 3);
    assert.equal((await real.query({ task_id: 'PG-dot', step_type: ['read'] }, 50)).rows.length, 1);
    assert.equal((await real.stalls({}, 50)).rows.length, 4);
    await pool.query('DELETE FROM agent_traces'); await pool.end();
    console.log('agent traces: real Postgres checks passed');
  }
  server.close();
  console.log('agent traces: all tests passed');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
