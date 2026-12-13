'use strict';
// NPS-209 chief intake tests. Needs a DISPOSABLE Postgres: CHIEF_INTAKE_TEST_DATABASE_URL (refuses non-local hosts/anything not named *test*).
// Browser section runs when PLAYWRIGHT_PATH + CHROME_PATH are set.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { Pool } = require('pg');
const DB = process.env.CHIEF_INTAKE_TEST_DATABASE_URL;
if (!DB || !/@(127\.0\.0\.1|localhost)[:/]/.test(DB) || !/test/i.test(DB)) { console.error('refusing: need a local disposable *test* database'); process.exit(2); }
const W = 'w'.repeat(40), O = 'o'.repeat(40), PORT = 18300 + Math.floor(Math.random() * 200), B = 'http://127.0.0.1:' + PORT;
const res = []; const ok = (n) => { res.push(n); console.log('PASS ' + n); };
const call = (m, p, tok, body) => fetch(B + p, { method: m, headers: Object.assign({ 'Content-Type': 'application/json' }, tok ? { Authorization: 'Bearer ' + tok } : {}), body: body && m === 'POST' ? JSON.stringify(body) : undefined }).then(async r => ({ s: r.status, j: await r.json().catch(() => null), t: null }));
const wr = (chief, key, title) => call('POST', '/hub/chief-intake', W, { confirmed: true, chief, request_key: key, title });
const snap = (chief = 'dot') => call('GET', '/hub/chief-intake?chief=' + chief, O).then(r => r.j);
async function openStream(chief, tok) {
  const r = await fetch(B + '/hub/chief-intake/stream?chief=' + chief, { headers: { Authorization: 'Bearer ' + tok } });
  if (r.status !== 200) return { status: r.status };
  const rd = r.body.getReader(), dec = new TextDecoder(); let buf = ''; const events = []; const waiters = [];
  (async () => { try { for (;;) { const x = await rd.read(); if (x.done) break; buf += dec.decode(x.value, { stream: true }); let i; while ((i = buf.indexOf('\n\n')) >= 0) { const ev = buf.slice(0, i); buf = buf.slice(i + 2); const m = /^event: snapshot\nid: .*\ndata: (.*)$/m.exec(ev); if (m) { const d = JSON.parse(m[1]); events.push(d); waiters.splice(0).forEach(f => f()); } } } } catch {} })();
  const next = (pred, ms = 4000) => new Promise((resolve, reject) => { const t0 = Date.now(); const chk = () => { const e = events.find(pred); if (e) return resolve(e); if (Date.now() - t0 > ms) return reject(new Error('stream timeout')); waiters.push(chk); setTimeout(chk, 100); }; chk(); });
  return { status: 200, events, next, close: () => rd.cancel().catch(() => {}) };
}
(async () => {
  const pool = new Pool({ connectionString: DB });
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  const srv = spawn('node', ['server.js'], { env: Object.assign({}, process.env, { PORT: String(PORT), DATABASE_URL: DB, CHIEF_INTAKE_ENABLED: 'true', CHIEF_INTAKE_WRITE_TOKEN: W, CHIEF_INTAKE_OWNER_TOKEN: O, CHIEF_TASK_FEED_ENABLED: 'true', CHIEF_TASK_SYNC_TOKEN_ASTRA: 'a'.repeat(40), CHIEF_TASK_SYNC_TOKEN_DOT: 'd'.repeat(40), CHIEF_TASK_SYNC_TOKEN_GROK: 'g'.repeat(40) }), stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; srv.stdout.on('data', d => log += d); srv.stderr.on('data', d => log += d);
  try {
    for (let i = 0; i < 60; i++) { try { const r = await fetch(B + '/hub/chief-intake'); if (r.status) break; } catch {} await new Promise(r => setTimeout(r, 250)); }
    await new Promise(r => setTimeout(r, 800));

    // ---- signed-out / wrong-role visibility ----
    const SECRET = 'PRIVATE-OWNER-ONLY-TITLE';
    assert.equal((await wr('dot', 'req-seed-0001', SECRET)).s, 201);
    for (const [m, p] of [['GET', '/hub/chief-intake?chief=dot'], ['GET', '/hub/chief-intake/history?chief=dot'], ['POST', '/hub/chief-intake'], ['POST', '/hub/chief-intake/readback'], ['POST', '/hub/chief-intake/confirm'], ['POST', '/hub/chief-intake/status']]) {
      const a = await call(m, p, null, { confirmed: true }); assert.equal(a.s, 401, m + p); assert.ok(!JSON.stringify(a.j).includes(SECRET));
      const b = await call(m, p, 'x'.repeat(40), { confirmed: true }); assert.equal(b.s, 401);
    }
    assert.equal((await fetch(B + '/hub/chief-intake/stream?chief=dot')).status, 401);
    assert.equal((await call('GET', '/hub/chief-intake?chief=dot', W)).s, 403);   // write token cannot read
    assert.equal((await call('POST', '/hub/chief-intake', O, { confirmed: true, chief: 'dot', request_key: 'req-x-0000001', title: 'x' })).s, 403); // owner token cannot write
    for (const p of ['/hub/state', '/hub/chief-tasks', '/hub/dashboard']) { const r = await fetch(B + p); assert.ok(!(await r.text()).includes(SECRET), p + ' leaked'); }
    ok('signed-out + wrong-role: 401/403 on every intake route incl. stream; title absent from /hub/state, /hub/chief-tasks, /hub/dashboard');

    // ---- atomic #1 + live stream push, ordering (Panel 3 outranks Outlier) ----
    const st = await openStream('dot', O); assert.equal(st.status, 200);
    await st.next(e => e.slots.length === 1);
    assert.equal((await wr('dot', 'req-outlier-0001', 'Outlier 15-Filter NBA Market Screen (Coordinator)')).s, 201);
    await st.next(e => e.slots[0] && e.slots[0].request_key === 'req-outlier-0001');
    const t0 = Date.now();
    const w = await wr('dot', 'req-panel3-0001', 'Panel 3 Chief of Dots: Dot 1/2/3 progress bars above names');
    assert.equal(w.s, 201);
    const ev = await st.next(e => e.slots[0] && e.slots[0].request_key === 'req-panel3-0001');
    const ms = Date.now() - t0;
    assert.equal(ev.slots[0].slot, 1); assert.equal(ev.slots[1].request_key, 'req-outlier-0001'); assert.equal(ev.slots[1].slot, 2);
    assert.ok(ms < 1500, 'push latency ' + ms);
    assert.ok(w.j.seq > 0);
    ok('atomic #1: newest confirmed request is slot 1 and was PUSHED on the open SSE stream in ' + ms + ' ms (no polling, no refresh)');
    ok('ordering: Panel 3 request = #1, Outlier request = #2');

    // ---- duplicates ----
    const before = (await pool.query('SELECT count(*)::int n FROM chief_intake')).rows[0].n;
    const burst = await Promise.all(Array.from({ length: 25 }, () => wr('dot', 'req-dup-000001', 'Concurrent duplicate request')));
    assert.equal(burst.filter(x => x.s === 201).length, 1); assert.equal(burst.filter(x => x.s === 200 && x.j.duplicate).length, 24);
    assert.equal(new Set(burst.map(x => x.j.seq)).size, 1);
    assert.equal((await pool.query('SELECT count(*)::int n FROM chief_intake')).rows[0].n, before + 1);
    assert.equal((await snap()).slots.filter(c => c.request_key === 'req-dup-000001').length, 1);
    assert.equal((await wr('dot', 'req-dup-000001', 'Different text same key')).s, 409);
    assert.equal((await wr('astra', 'req-dup-000001', 'Concurrent duplicate request')).s, 409);
    assert.equal((await call('POST', '/hub/chief-intake', W, { chief: 'dot', request_key: 'req-unconf-0001', title: 'no confirmed flag' })).s, 400);
    ok('duplicates: 25 concurrent identical confirmed writes -> 1 row/1 card (1x201, 24x200 duplicate:true); same key with different text/chief -> 409; unconfirmed -> 400');
    st.close();
    const mux = await openStream('all', O); assert.equal(mux.status, 200);
    for (const c of ['dot', 'astra', 'grok']) await mux.next(e => e.chief === c);
    assert.equal((await wr('astra', 'req-all-000001', 'multiplexed stream card')).s, 201);
    await mux.next(e => e.chief === 'astra' && e.slots[0] && e.slots[0].request_key === 'req-all-000001');
    mux.close();
    ok('live stream chief=all: ONE connection carries all three chiefs (initial snapshot each) and pushes a new astra card instantly (avoids the 6-connection HTTP/1.1 cap)');

    // ---- overflow + history + columns ----
    for (let i = 1; i <= 45; i++) await wr('grok', 'req-ovf-' + String(i).padStart(4, '0'), 'Overflow request ' + i);
    const s = await snap('grok');
    assert.equal(s.slots.length, 20); assert.equal(s.total, 45); assert.equal(s.older_count, 25);
    assert.equal(s.slots[0].title, 'Overflow request 45'); assert.equal(s.slots[19].title, 'Overflow request 26');
    assert.equal(s.columns.left.length, 10); assert.equal(s.columns.right.length, 10);
    assert.deepEqual(s.slots.slice(0, 10).map(c => c.side), Array(10).fill('left')); assert.deepEqual(s.slots.slice(10).map(c => c.side), Array(10).fill('right'));
    assert.equal(s.slots[9].slot, 10); assert.equal(s.slots[10].slot, 11);
    const seen = []; let before_ = null;
    before_ = s.slots[19].seq;
    for (;;) { const h = await call('GET', '/hub/chief-intake/history?chief=grok&limit=10&before=' + before_, O); seen.push(...h.j.items); if (!h.j.next_before) break; before_ = h.j.next_before; }
    assert.equal(seen.length, 25); assert.equal(seen[0].title, 'Overflow request 25'); assert.equal(seen[24].title, 'Overflow request 1');
    ok('overflow: 45 entries -> exactly 20 slots (newest=#1 "Overflow request 45"), 1-10 left / 11-20 right, older_count=25');
    const all = (await pool.query("SELECT count(*)::int n FROM chief_intake WHERE seat='grok'")).rows[0].n;
    assert.equal(all, 45); assert.equal(seen.filter(i => /Overflow request/.test(i.title)).length, 25);
    ok('history preserved: all 45 rows still in DB; paged history endpoint returns every one of the remaining 25 older entries (nothing deleted/truncated)');

    // ---- current work separate + readback gate (server side) ----
    const g1 = await wr('dot', 'req-gate-00001', 'Gate test card');
    assert.equal(g1.s, 201);
    let c = await call('POST', '/hub/chief-intake/confirm?chief=dot', O, { request_key: 'req-gate-00001' });
    assert.equal(c.s, 409); assert.equal(c.j.pinged, false);
    ok('readback gate: confirm BEFORE dashboard readback -> 409, pinged:false (Mars is not told)');
    const old = await call('POST', '/hub/chief-intake/readback?chief=grok', O, { request_key: 'req-ovf-0010' });
    assert.equal(old.s, 409);
    c = await call('POST', '/hub/chief-intake/confirm?chief=grok', O, { request_key: 'req-ovf-0010' });
    assert.equal(c.s, 409);
    ok('readback gate: an old card that is neither on the board nor current/next cannot be marked rendered, so it cannot be confirmed');
    // next-in-queue on the board when the queue is short (dot has only a handful of cards)
    const d0 = await snap('dot');
    assert.equal(d0.next.request_key, 'req-seed-0001'); assert.equal(d0.next.on_board, true); assert.equal(d0.next.board_slot, d0.slots.length);
    // current + next OLDER than the 20 newest: hidden from the board, always in the current-work section
    assert.equal((await call('POST', '/hub/chief-intake/status', W, { request_key: 'req-ovf-0003', status: 'active' })).s, 200);
    assert.equal((await call('POST', '/hub/chief-intake/status', W, { request_key: 'req-ovf-0004', status: 'active' })).s, 409);
    const s2 = await snap('grok');
    assert.equal(s2.current.request_key, 'req-ovf-0003'); assert.equal(s2.current.title, 'Overflow request 3');
    assert.equal(s2.next.request_key, 'req-ovf-0001'); assert.equal(s2.next.on_board, false); assert.equal(s2.next.board_slot, null);
    for (const k of ['req-ovf-0003', 'req-ovf-0001']) assert.ok(!s2.slots.some(x => x.request_key === k), k + ' must be hidden from the 20-slot board');
    assert.equal(s2.slots.length, 20); assert.equal(s2.slots[0].title, 'Overflow request 45'); assert.equal(s2.slots[19].title, 'Overflow request 26');
    assert.equal(s2.total, 45); assert.equal(s2.older_count, 25 - 1 /* active #3 is not queued */);
    ok('display rule: current (#3) and single next (#1) are both older than the 20 newest -> absent from the 20 slots, present in current/next (current-work section); board still 45..26; nothing deleted (total 45)');
    // next advances; the old next is preserved in history
    assert.equal((await call('POST', '/hub/chief-intake/status', W, { request_key: 'req-ovf-0001', status: 'done' })).s, 200);
    const s3 = await snap('grok'); assert.equal(s3.next.request_key, 'req-ovf-0002'); assert.equal(s3.next.on_board, false);
    const h = await call('GET', '/hub/chief-intake/history?chief=grok&limit=100', O); assert.ok(h.j.items.some(i => i.request_key === 'req-ovf-0001' && i.status === 'done'));
    assert.equal((await pool.query("SELECT count(*)::int n FROM chief_intake WHERE seat='grok'")).rows[0].n, 45);
    ok('display rule: when next is marked done the next-oldest becomes next; finished task stays in history (45 rows)');
    // a new request outranks everything on the board but does not displace current/next
    assert.equal((await wr('grok', 'req-ovf-0046', 'Overflow request 46')).s, 201);
    const s4 = await snap('grok'); assert.equal(s4.slots[0].title, 'Overflow request 46'); assert.equal(s4.current.request_key, 'req-ovf-0003'); assert.equal(s4.next.request_key, 'req-ovf-0002');
    ok('display rule: new #1 (request 46) arrives; current and next are unchanged');
    // overflow area: everything older than the 20 newest, minus current/next, is pageable and complete
    assert.equal(s4.overflow_count, 24);
    const seenO = []; let bf = s4.slots[19].seq;
    for (;;) { const h = await call('GET', '/hub/chief-intake/history?chief=grok&limit=7&before=' + bf, O); seenO.push(...h.j.items.filter(i => i.request_key !== s4.current.request_key && i.request_key !== s4.next.request_key)); if (!h.j.next_before) break; bf = h.j.next_before; }
    assert.equal(seenO.length, 24); assert.equal(new Set(seenO.map(i => i.seq)).size, 24);
    assert.ok(seenO.every(i => !s4.slots.some(x => x.request_key === i.request_key)));
    assert.equal(s4.slots.length + 1 + 1 + seenO.length, s4.total); // board + current + next + overflow = every row, nothing lost
    ok('overflow area: 46 rows = 20 board + current + next + 24 overflow (paged 7 at a time, no duplicates, none missing, none on the board)');
  } finally {
    srv.kill(); await pool.end().catch(() => {});
  }
  if (process.env.PLAYWRIGHT_PATH) await require('./test-chief-intake-browser.js')({ B, W, O, DB, ok, call, wr, snap });
  console.log('\nALL ' + res.length + ' CHECK GROUPS PASSED');
})().catch(e => { console.error('FAIL', e); process.exit(1); });
