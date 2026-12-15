'use strict';
// Mira workforce feed: auth, allowlist, duplicate rejection, staleness → unknown, events, live stream, bridge mapping.
const assert = require('node:assert/strict');
const http = require('node:http');
const miraFeed = require('./miraFeed');
const { buildSnapshot } = require('./scripts/mira-bridge');

const TOKEN = 'b'.repeat(40);
let clock = Date.parse('2026-12-15T12:00:00Z');
const now = () => clock;
const env = { TOKEN_MIRA_BRIDGE: TOKEN, TOKEN_DOT_CHIEF: 'd'.repeat(40) };
const feed = miraFeed.create({ env: () => env, now });

function snap(seq, over) {
  return Object.assign({
    seq, captured_at: new Date(clock).toISOString(),
    workers: [{ id: 'developer', name: 'Product builder', engine: 'claude', model: 'claude-opus-5-5', funding: 'default', indicator: 'working', prompt: 'SECRET PROMPT' }],
    assignments: [{ id: 'a_1', worker_id: 'developer', title: 'QA audit', project: 'COURT KINGZ · Members site', state: 'working', started_at: '2026-12-15T11:00:00Z', session_key: 'claude:abc', text: 'private message' }],
    usage: [{ engine: 'claude', plan: 'Claude Pro', status: 'allowed', windows: [{ label: '5h', remaining_pct: 80, reset_at: '2026-12-15T15:00:00Z', status: 'allowed' }] }],
    credits: { remaining_pct: 62.3, used: 3389.6, budget: 9000, window: '30d' },
    schedules: [],
  }, over || {});
}

// ---- auth (own identity) ----
const req = h => ({ headers: { authorization: h } });
assert.equal(feed.authorize(req('Bearer ' + TOKEN)), 'ok');
assert.equal(feed.authorize(req('Bearer ' + env.TOKEN_DOT_CHIEF)), 'denied', 'worker token cannot push the feed');
assert.equal(feed.authorize(req('')), 'denied');
assert.equal(miraFeed.create({ env: () => ({}) }).authorize(req('Bearer ' + TOKEN)), 'unconfigured');
assert.equal(miraFeed.create({ env: () => ({ TOKEN_MIRA_BRIDGE: TOKEN, TOKEN_GEMINI: TOKEN }) }).authorize(req('Bearer ' + TOKEN)), 'unconfigured', 'shared credential refused');
assert.equal(miraFeed.create({ env: () => ({ TOKEN_MIRA_BRIDGE: 'short' }) }).authorize(req('Bearer short')), 'unconfigured');

// ---- empty feed is unknown, not invented ----
let v = feed.view();
assert.equal(v.connected, false); assert.equal(v.stale, true); assert.deepEqual(v.workers, []);

// ---- accept + allowlist ----
let out = feed.accept(snap(1000));
assert.equal(out.code, 200);
v = feed.view();
const raw = JSON.stringify(v);
for (const leak of ['SECRET PROMPT', 'private message', 'claude:abc', 'session_key', TOKEN]) assert.ok(!raw.includes(leak), 'leaked ' + leak);
assert.equal(v.workers[0].indicator, 'working');
assert.equal(v.assignments[0].indicator, 'working');
assert.equal(v.assignments[0].blocker, null);
assert.equal(v.events[0].kind, 'feed_connected');

// ---- duplicates / older / skew / validation ----
assert.equal(feed.accept(snap(1000)).code, 409, 'duplicate seq');
assert.equal(feed.accept(snap(999)).code, 409, 'older seq');
assert.equal(feed.accept(snap(1001, { captured_at: new Date(clock - 6 * 60000).toISOString() })).code, 409, 'skewed');
assert.equal(feed.accept({ seq: 'x' }).code, 400);
assert.equal(feed.accept(snap(1002, { assignments: [{ id: 'a_9', worker_id: 'nobody', title: 'orphan', state: 'working' }] })).code, 200);
assert.equal(feed.view().assignments.length, 0, 'assignment for unknown worker dropped');
// bad enum → unknown, never a made-up colour
feed.accept(snap(1003, { workers: [{ id: 'developer', name: 'Product builder', engine: 'claude', indicator: 'sparkly' }], assignments: [] }));
assert.equal(feed.view().workers[0].indicator, 'unknown');

// ---- events: assigned, usage exhausted, completed, resumed, funding switch ----
feed.accept(snap(1004));
feed.accept(snap(1005, { assignments: [snap(0).assignments[0], { id: 'a_2', worker_id: 'developer', title: 'Next job', state: 'working' }] }));
feed.accept(snap(1006, {
  workers: [Object.assign({}, snap(0).workers[0], { funding: 'mira_credit' })],
  assignments: [Object.assign({}, snap(0).assignments[0], { state: 'done' }), { id: 'a_2', worker_id: 'developer', title: 'Next job', state: 'usage_reset' }],
  usage: [{ engine: 'claude', status: 'limit_reached', windows: [] }],
}));
feed.accept(snap(1007, {
  workers: [Object.assign({}, snap(0).workers[0], { funding: 'mira_credit' })],
  assignments: [Object.assign({}, snap(0).assignments[0], { state: 'done' }), { id: 'a_2', worker_id: 'developer', title: 'Next job', state: 'working' }],
}));
const kinds = feed.view().events.map(e => e.kind);
for (const k of ['assigned', 'completed', 'usage_paused', 'usage_exhausted', 'funding_switch', 'resumed', 'usage_restored']) assert.ok(kinds.includes(k), 'event ' + k + ' in ' + kinds.join(','));
const blocker = feed.view().assignments.find(a => a.id === 'a_1');
assert.equal(blocker.indicator, 'done');
// unchanged content → no new events
const n = feed.view().events.length;
const same = snap(1008, { workers: [Object.assign({}, snap(0).workers[0], { funding: 'mira_credit' })], assignments: [Object.assign({}, snap(0).assignments[0], { state: 'done' }), { id: 'a_2', worker_id: 'developer', title: 'Next job', state: 'working' }] });
assert.equal(feed.accept(same).body.changed, false);
assert.equal(feed.view().events.length, n);

// ---- staleness: bridge silent → every indicator unknown (grey), last state kept separately ----
clock += miraFeed.STALE_MS + 1000;
v = feed.view();
assert.equal(v.stale, true);
assert.ok(v.workers.every(w => w.indicator === 'unknown'));
assert.ok(v.assignments.every(a => a.indicator === 'unknown' && a.last_known));
// reconnection is recorded
feed.accept(Object.assign(same, { seq: 1009, captured_at: new Date(clock).toISOString() }));
assert.equal(feed.view().stale, false);
assert.equal(feed.view().events[0].kind, 'feed_reconnected');

// ---- bridge mapping from Mira records (fixture shaped like ui-cli output) ----
const T = Date.parse('2026-12-15T12:00:00Z');
const s = buildSnapshot({
  assistants: [
    { id: 'developer', name: 'Product builder', agent: 'claude', model: null, credit: null },
    { id: 'grok', name: 'Grok Bot', agent: 'grok', model: 'grok-4.7', credit: 'account' },
    { id: 'idle', name: 'Idle helper', agent: 'claude' },
  ],
  dispatched: { tasks: {
    'claude:s1': { assistant: 'ai-developer', title: 'Run QA', workdir: '/w/members-site', at: T - 60000 },
    'claude:s2': { assistant: 'ai-developer', title: 'Old done', workdir: '/w/hub', at: T - 3600000, collected: { state: 'done', at: T - 1800000 } },
    'claude:s3': { assistant: 'ai-developer', title: 'Ancient', at: T - 9e8, collected: { state: 'done', at: T - 9e8 } },
    'claude:s4': { assistant: 'ai-developer', title: 'Virtual Desk AI thing', at: T - 1000 },
    'grok:g1': { assistant: 'ai-grok', title: 'Needs reply', at: T - 5000, report: { n: 1 } },
    'grok:g2': { assistant: 'ai-grok', title: 'Cut off', at: T - 4000 },
  } },
  sessions: [
    { sessionKey: 'claude:s1', runState: 'running', model: 'claude-opus-5-5[1m]', updatedAt: T - 1000 },
    { sessionKey: 'grok:g2', runState: 'incomplete', model: 'grok-4.7' },
  ],
  usage: [
    { ok: true, agent: 'claude', status: 'allowed', planType: 'Claude Pro', windows: [{ label: '5h', remainingPercent: 100, resetAt: null, status: 'allowed' }] },
    { ok: true, agent: 'grok', status: 'limit_reached', windows: [{ label: '7d', remainingPercent: 0, resetAt: '2026-12-18T07:07:49Z', status: 'limit_reached' }] },
    { ok: false, agent: 'kimi', windows: [] },
  ],
  relay: { usage: { ok: true, windows: [{ label: '30d', usedPercent: 37.7, remainingPercent: 62.3, used: 3389, budget: 9000, resetAt: '2126-11-20T14:32:48Z' }] } },
  workspaces: [{ name: 'COURT KINGZ · Members site', path: '/w/members-site' }],
  schedule: [],
}, T);
const byTitle = Object.fromEntries(s.assignments.map(a => [a.title, a]));
assert.equal(byTitle['Run QA'].state, 'working');
assert.equal(byTitle['Run QA'].model, 'claude-opus-5-5');
assert.equal(byTitle['Run QA'].project, 'COURT KINGZ · Members site');
assert.equal(byTitle['Old done'].state, 'done');
assert.ok(!byTitle['Ancient'], 'completed work older than 48 h drops off');
assert.ok(!byTitle['Virtual Desk AI thing'], 'Virtual Desk AI is not Mira work');
assert.equal(byTitle['Needs reply'].state, 'approval');
assert.equal(byTitle['Cut off'].state, 'usage_reset', 'own-account allowance gone → waiting for reset');
assert.ok(s.assignments.every(a => /^a_[0-9a-f]{16}$/.test(a.id)), 'session keys are never sent');
const W = Object.fromEntries(s.workers.map(w => [w.id, w]));
assert.equal(W.developer.indicator, 'working');
assert.equal(W.grok.indicator, 'usage_reset');
assert.equal(W.idle.indicator, 'available');
assert.equal(s.credits.reset_at, null, 'implausible ledger reset date is not shown');
assert.ok(s.usage.find(u => u.engine === 'claude').windows[0].remaining_pct === 100);
assert.ok(!JSON.stringify(s).includes('claude:s1'));
// bridge output passes the hub's own validation untouched
const f2 = miraFeed.create({ env: () => env, now: () => T });
assert.equal(f2.accept(s).code, 200);
assert.equal(f2.view().workers.length, 3);

// ---- HTTP: routes, live stream, CORS, read-only for viewers ----
(async () => {
  const send = (res, code, obj, extra) => { const b = JSON.stringify(obj); res.writeHead(code, Object.assign({ 'Content-Type': 'application/json' }, extra || {})); res.end(b); };
  const readJson = r => new Promise(ok => { const c = []; r.on('data', x => c.push(x)); r.on('end', () => ok(JSON.parse(Buffer.concat(c).toString() || '{}'))); });
  clock = Date.now();
  const live = miraFeed.create({ env: () => env, now: () => Date.now() });
  const srv = http.createServer(async (rq, rs) => { const p = new URL(rq.url, 'http://x').pathname; if (!(await live.route({ req: rq, res: rs, path: p, send, readJson, CORS: { 'Access-Control-Allow-Origin': '*' } }))) send(rs, 404, {}); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + srv.address().port;
  const got = await fetch(base + '/hub/mira-feed'); assert.equal(got.status, 200); assert.equal(got.headers.get('access-control-allow-origin'), '*');
  assert.equal((await fetch(base + '/hub/mira-feed', { method: 'POST', body: '{}' })).status, 401, 'viewer without token cannot write');
  assert.equal((await fetch(base + '/hub/mira-feed', { method: 'POST', headers: { Authorization: 'Bearer ' + env.TOKEN_DOT_CHIEF }, body: '{}' })).status, 401);
  // stream receives the initial snapshot and then a pushed one
  const ctl = new AbortController();
  const st = await fetch(base + '/hub/mira-feed/stream', { signal: ctl.signal });
  assert.equal(st.headers.get('content-type'), 'text/event-stream');
  const reader = st.body.getReader(); let buf = '';
  const waitFor = async pred => { const end = Date.now() + 3000; while (!pred(buf) && Date.now() < end) { const { value } = await reader.read(); buf += Buffer.from(value).toString(); } return pred(buf); };
  assert.ok(await waitFor(b => b.includes('event: snapshot')), 'initial snapshot');
  buf = '';
  const p = await fetch(base + '/hub/mira-feed', { method: 'POST', headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign(snap(Date.now()), { captured_at: new Date().toISOString() })) });
  assert.equal(p.status, 200);
  assert.ok(await waitFor(b => b.includes('"Product builder"')), 'pushed snapshot reaches live viewers');
  ctl.abort();
  await new Promise(r => setTimeout(r, 50));
  srv.close();
  console.log('Mira feed tests passed');
})().catch(e => { console.error(e); process.exit(1); });
