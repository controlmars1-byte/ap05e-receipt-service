'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const http = require('node:http');
const { create } = require('./voiceInbox');

const owner = 'preview-' + randomUUID();
const tokenForDot = 'worker-' + randomUUID();

function fixture() {
  const rows = [];
  let locked = Promise.resolve();
  const list = ([seat, cursor, limit]) => rows.filter(r => r.chief === seat && BigInt(r.cursor) > BigInt(cursor)).slice(0, limit)
    .map(({ cursor, task_id, chief }) => ({ cursor, task_id, chief }));
  return {
    rows, observedCommits: 0, failCommit: false,
    query: async (sql, args) => {
      if (sql.includes('ORDER BY change_id')) return { rows: list(args) };
      if (sql.includes('WHERE task_id=$1')) return { rows: rows.filter(r => r.task_id === args[0]).map(({task_id, chief, title, created_at}) => ({task_id, chief, title, created_at})) };
      throw Error('unexpected pool query');
    },
    connect: async function () {
      let lockRelease = () => {}, pending = null;
      return { release() { lockRelease(); }, query: async (sql, args) => {
        if (sql === 'BEGIN') return {};
        if (sql === 'ROLLBACK') { pending = null; return {}; }
        if (sql.includes('pg_advisory_xact_lock')) {
          const previous = locked;
          locked = new Promise(resolve => { lockRelease = resolve; });
          await previous;
          return {};
        }
        if (sql === 'COMMIT') {
          if (this.failCommit) { this.failCommit = false; throw Error('simulated commit refusal'); }
          if (pending) rows.push(pending);
          this.observedCommits++;
          return {};
        }
        if (sql.startsWith('SELECT')) return { rows: rows.filter(r => r.request === args[0] && r.action === args[1]) };
        if (sql.startsWith('INSERT')) {
          const [request, action, task_id, chief, title] = args;
          pending = { request, action, task_id, chief, title, cursor: String(rows.length + 1), created_at: new Date() };
          return { rows: [{ task_id, chief, cursor: pending.cursor }] };
        }
        throw Error('unexpected transaction query');
      } };
    }
  };
}

async function api(pool) {
  const env = {
    HUB_VOICE_INTAKE_ENABLED: 'true', HUB_VOICE_OWNER_TOKEN: owner, TOKEN_DOT_TWO: tokenForDot
  };
  const route = create({ getPool: () => pool, isConnected: () => true, env });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (response, code, value, headers) => {
      response.writeHead(code, { 'Content-Type': 'application/json', ...headers });
      response.end(JSON.stringify(value));
    };
    if (!(await route({
      req, res, path: url.pathname, url, send,
      readJson: async (r, limit) => {
        let body = '';
        for await (const chunk of r) body += chunk;
        if (Buffer.byteLength(body) > limit) throw Object.assign(Error('body too large'), { code: 413 });
        try { return JSON.parse(body); } catch { throw Object.assign(Error('malformed JSON'), { code: 400 }); }
      }
    }))) send(res, 404, { ok: false });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    env,
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }),
    request: async (path = '', { token = owner, data, method = data === undefined ? 'GET' : 'POST' } = {}) => {
      const heads = token ? { Authorization: 'Bearer ' + token } : {};
      if (data !== undefined) heads['Content-Type'] = 'application/json';
      const x = await fetch('http://127.0.0.1:' + server.address().port + '/hub/voice/tasks' + path,
        { method, headers: heads, body: data === undefined ? undefined : JSON.stringify(data) });
      return { code: x.status, body: await x.json(), cache: x.headers.get('Cache-Control') };
    }
  };
}
const task = () => ({
  confirmed: true, source_request_id: 'test:' + randomUUID(), action_index: 0,
  chief: 'dot', title: 'Fictional owner-confirmed task'
});

async function verifyRoundTrip(q, first, committed) {
  const signedOut = await q('', { token: null, data: first });
  assert.equal(signedOut.code, 401);
  assert.equal(signedOut.cache, 'private, no-store');
  assert.equal((await q('?chief=dot', { token: tokenForDot })).code, 401);
  assert.equal((await q('', {data:{...first, confirmed:false}})).code, 400);
  const data2 = {...first, action_index: 1, title: 'Distinct fictional action'};
  // No waiting between these requests: a replay plus a distinct action must
  // survive the same burst and expose two ordered rows, with no worker receipt.
  const write = await Promise.all([q('', {data:first}), q('', {data:first}), q('', {data:data2})]);
  assert.deepEqual([write[0].code, write[1].code].sort(), [200,201]);
  assert.equal(write[0].body.task_id, write[1].body.task_id);
  assert.equal(write[2].code, 201);
  assert.equal(new Set(write.map(x => x.body.task_id)).size, 2);
  assert.equal(await committed(), 2);
  assert.equal((await q('', {data:{...first,title:'Mismatched replay'}})).code, 409);
  const head = await q('?chief=dot&limit=1');
  assert.equal(head.code, 200);
  assert.equal(head.body.more, true);
  assert.deepEqual(Object.keys(head.body.changes[0]).sort(), ['chief','cursor','task_id']);
  const tail = await q('?chief=dot&after=' + head.body.next_cursor);
  assert.equal(tail.body.changes.length, 1);
  assert.equal(tail.body.more, false);
  assert.deepEqual(new Set([...head.body.changes,...tail.body.changes].map(x=>x.task_id)),
    new Set(write.map(x=>x.body.task_id)));
  assert.equal((await q('?chief=grok')).body.changes.length, 0);
  assert.equal((await q('?chief=dot&after=9223372036854775808')).code, 400);
  const id = '/'+write[0].body.task_id;
  const item = await q(id);
  assert.equal(item.body.task.title, first.title);
  assert.equal(item.body.task.status, 'inbox');
  assert.equal((await q(id, {token:null})).code,401);
  assert(!JSON.stringify(write).includes('worker'));
}

test('HTTP preview rejects unauthenticated writes and preserves two durable rows and ordered metadata-only hints', async () => {
  const pool = fixture();
  const a = await api(pool);
  try {
    const first = task();
    a.env.HUB_VOICE_INTAKE_ENABLED = 'false';
    assert.equal((await a.request('',{data:first})).code,404);
    a.env.HUB_VOICE_INTAKE_ENABLED = 'true';
    a.env.TOKEN_DOT_TWO = owner;
    assert.equal((await a.request('',{data:first})).code,401);
    a.env.TOKEN_DOT_TWO = tokenForDot;
    pool.failCommit = true;
    assert.equal((await a.request('',{data:first})).code,503);
    assert.equal(pool.rows.length,0);
    await verifyRoundTrip(a.request, first, async()=>pool.rows.length);
    assert.equal(pool.observedCommits,4);
  } finally { await a.close(); }
});

test('isolated local PostgreSQL persists exactly two committed voice inbox rows and zero worker events', {
  skip: !process.env.VOICE_INTAKE_TEST_DATABASE_URL
}, async () => {
  const { Pool } = require('pg');
  const url = new URL(process.env.VOICE_INTAKE_TEST_DATABASE_URL);
  assert(!process.env.DATABASE_URL && url.hostname === '127.0.0.1' && url.pathname === '/voice_intake_test',
    'test requires disposable voice_intake_test database on loopback');
  const pool = new Pool({ connectionString: url.toString() });
  const a = await api(pool);
  try {
    await pool.query(require('node:fs').readFileSync(require('node:path').join(__dirname,'sql/hub_v2_schema.sql'),'utf8'));
    const first = task();
    await verifyRoundTrip(a.request, first, async()=>{
      const r = await pool.query('SELECT count(*)::int AS n FROM hub_voice_inbox WHERE source_request_id=$1',[first.source_request_id]);
      return r.rows[0].n;
    });
    for (const table of ['hub_events','hub_heartbeats','hub_tasks']) {
      const r=await pool.query('SELECT count(*)::int AS n FROM '+table);
      assert.equal(r.rows[0].n,0);
    }
  } finally { await a.close(); await pool.end(); }
});
