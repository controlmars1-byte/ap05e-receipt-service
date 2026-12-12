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
  const post = (body, token, raw) => fetch(base + '/hub/traces', { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}), body: raw !== undefined ? raw : JSON.stringify(body) });
  const get = async p => { const r = await fetch(base + p); return { status: r.status, body: await r.json() }; };

  // 1. Auth + validation
  assert.equal((await post({ chief: 'dot', lane: 1, task_id: 'T1', step_type: 'read', summary: 's' })).status, 401, 'anonymous POST -> 401');
  assert.equal((await post({ chief: 'dot', lane: 1, task_id: 'T1', step_type: 'read', summary: 's' }, 'x'.repeat(40))).status, 401, 'bad token -> 401');
  const good = { chief: 'grok', lane: 'MASTER_GROK', task_id: 'BL-TRACE-SMOKE', step_type: 'read', summary: 'read team-notes/TASKS.md', target: 'team-notes/TASKS.md' };
  const bad = async (patch, drop) => { const b = Object.assign({}, good, patch); for (const k of drop || []) delete b[k]; const r = await post(b, TOK.MASTER_GROK); assert.equal(r.status, 400, JSON.stringify(patch) + ' drop=' + drop); return r.json(); };
  await bad({}, ['task_id']); await bad({ task_id: '   ' }); await bad({ chief: 'gemini' }); await bad({}, ['chief']); await bad({ step_type: 'think' }); await bad({}, ['step_type']);
  await bad({}, ['lane']); await bad({ lane: 'bad lane!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!' }); await bad({ summary: 'x'.repeat(501) }); await bad({}, ['summary']);
  await bad({ status: 'weird' }); await bad({ duration_ms: -1 }); await bad({ duration_ms: 1.5 }); await bad({ metadata: [1] }); await bad({ metadata: { big: Array.from({ length: 20 }, () => 'y'.repeat(190)) } });
  assert.equal((await post(null, TOK.MASTER_GROK, '{not json')).status, 400);
  assert.equal((await get('/hub/traces')).body.summary.total, 0, 'rejected posts store nothing');

  // 2. All four chiefs log read / write / stall, tied to task_id + lane, with timestamps
  const plan = { dot: [1, 'DOT_CHIEF', 'G-D1-LOLNBA-KICK'], astra: [1, 'DOT_CHIEF', 'G-CD-CK11-ID'], grok: [6, 'MASTER_GROK', 'BL-29'], claude: [8, 'GROK_AGENT_3', 'BL-28'] };
  for (const [chief, [lane, key, task]] of Object.entries(plan)) {
    for (const step_type of ['read', 'write', 'stall']) {
      const r = await post({ chief: chief.toUpperCase(), lane: step_type === 'write' ? key : lane, task_id: task, run_id: 'run-' + chief, step_type, summary: step_type + ' step by ' + chief, target: 'team-notes/TASKS.md', duration_ms: 12, metadata: { attempt: 1 } }, TOK.MASTER_GROK);
      assert.equal(r.status, 201);
      const j = await r.json();
      assert.equal(j.ok, true); assert.equal(j.trace.chief, chief); assert.equal(j.trace.task_id, task); assert.equal(j.trace.step_type, step_type);
      assert.equal(j.trace.status, step_type === 'stall' ? 'stalled' : 'ok');
      assert.ok(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(j.trace.created_at) && Date.now() - Date.parse(j.trace.created_at) < 5000, 'ISO UTC timestamp');
      assert.ok(typeof j.trace.id === 'string' && j.trace.id.length > 4);
      assert.equal(j.trace.agent, 'MASTER_GROK', 'agent defaults to authenticated worker');
    }
  }
  const all = (await get('/hub/traces')).body;
  assert.equal(all.ok, true); assert.equal(all.summary.total, 12); assert.equal(all.summary.stalls, 4);
  assert.deepEqual(all.summary.by_chief, { dot: 3, astra: 3, grok: 3, claude: 3 });
  assert.equal(all.traces.length, 12);
  for (let i = 1; i < all.traces.length; i++) assert.ok(all.traces[i - 1].created_at >= all.traces[i].created_at, 'newest first');
  assert.equal(all.traces[0].chief, 'claude'); assert.equal(all.traces[0].step_type, 'stall');

  // 3. Filters
  const f = async q => (await get('/hub/traces?' + q)).body;
  assert.equal((await f('chief=grok')).traces.length, 3);
  assert.ok((await f('chief=grok')).traces.every(x => x.chief === 'grok' && x.task_id === 'BL-29'));
  assert.equal((await f('task_id=BL-28')).traces.length, 3);
  assert.equal((await f('lane=8')).traces.length, 3, 'lane number matches lane key rows');
  assert.equal((await f('lane=GROK_AGENT_3')).traces.length, 3);
  assert.equal((await f('lane=6')).summary.total, 3);
  assert.equal((await f('lane=1')).traces.length, 6, 'dot + astra share lane 1');
  assert.equal((await f('step_type=stall')).traces.length, 4);
  assert.equal((await f('step_type=write&chief=dot')).traces.length, 1);
  assert.equal((await f('run_id=run-astra')).traces.length, 3);
  assert.equal((await f('status=stalled')).traces.length, 4);
  assert.equal((await f('limit=2')).traces.length, 2);
  assert.equal((await f('limit=2')).summary.total, 12, 'summary counts ignore limit');
  assert.equal((await f('limit=99999')).limit, 200, 'limit capped at 200');
  assert.equal((await f('')).limit, 50, 'default limit 50');
  assert.equal((await get('/hub/traces?chief=nobody')).status, 400);
  assert.equal((await get('/hub/traces?step_type=zzz')).status, 400);
  assert.equal((await get('/hub/traces?limit=0')).status, 400);
  assert.equal((await f('task_id=NOPE')).traces.length, 0);

  // 4. /hub/traces/stalls
  await post({ chief: 'dot', lane: 1, task_id: 'G-D1-LOLNBA-KICK', step_type: 'error', summary: 'github 500 on contents read' }, TOK.DOT_CHIEF);
  const st = await get('/hub/traces/stalls');
  assert.equal(st.status, 200);
  assert.ok(st.body.traces.length === 5 && st.body.traces.every(x => x.step_type === 'stall' || x.step_type === 'error'));
  assert.equal(st.body.traces[0].status, 'error');
  assert.equal(st.body.traces[0].agent, 'DOT_CHIEF');
  const pt = st.body.per_task.find(x => x.chief === 'dot' && x.task_id === 'G-D1-LOLNBA-KICK');
  assert.equal(pt.count, 2); assert.equal(pt.stalls, 1); assert.equal(pt.errors, 1);
  assert.equal((await get('/hub/traces/stalls?chief=claude')).body.traces.length, 1);
  assert.equal((await get('/hub/traces/stalls?task_id=BL-29')).body.per_task.length, 1);

  // 5. Secrets never stored
  const sec = await (await post({ chief: 'claude', lane: 8, task_id: 'SEC', step_type: 'step', summary: 'called with Bearer abcdefghijklmnop1234 and ' + TOK.DOT_CHIEF, target: 'https://x.test/a?token=abc123def456',
    metadata: { api_key: 'sk-abcdefghijklmnopqrstuvwxyz', Authorization: 'Bearer zzzzzzzzzzzzzz', note: 'postgres://u:p@host/db', nested: { password: 'p', ok: 1 } } }, TOK.MASTER_GROK)).json();
  const dump = JSON.stringify(sec);
  for (const bad of ['abcdefghijklmnop1234', TOK.DOT_CHIEF, 'abc123def456', 'sk-abcdefghijklmnopqrstuvwxyz', 'zzzzzzzzzzzzzz', 'u:p@host']) assert.ok(!dump.includes(bad), 'leaked ' + bad.slice(0, 6));
  assert.equal(sec.trace.metadata.api_key, '[redacted]'); assert.equal(sec.trace.metadata.nested.ok, 1);

  // 6. Heartbeat functionality untouched (existing /receipt heartbeat flow still works, anonymous still rejected, traces don't alter it)
  const rc = (action, token) => fetch(base + '/receipt', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify({ worker: 'MASTER_GROK', action, task: 'BL-TRACE-HB', lane: 'MASTER_GROK', run_id: 'hb-1', attempt: 1 }) });
  assert.equal((await rc('clock-on', TOK.MASTER_GROK)).status, 200);
  assert.equal((await rc('heartbeat', TOK.MASTER_GROK)).status, 200);
  assert.equal((await rc('heartbeat', 'x'.repeat(40))).status, 401);
  assert.equal((await rc('clock-off', TOK.MASTER_GROK)).status, 200);
  assert.equal((await fetch(base + '/health')).status, 200);
  const hbRoute = await fetch(base + '/hub/heartbeat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.ok([401, 404, 503].includes(hbRoute.status), '/hub/heartbeat still handled by the hub router, not tracing');
  assert.equal((await fetch(base + '/hub/traces', { method: 'DELETE' })).status, 405);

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
