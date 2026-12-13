'use strict';
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { test, before, after } = require('node:test');
const { parseCodexLine, noteCodexEvent } = require('./codexEvents');

const THREAD = '11111111-2222-4333-8444-555555555555';
const THREAD_B = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

test('Codex 0.177.3 JSONL: turn.started counts only after thread.started', () => {
  assert.equal(parseCodexLine('turn.started'), null);
  assert.equal(parseCodexLine('Reading additional input from stdin...'), null);
  assert.equal(parseCodexLine('{"type":"thread.started"}'), null);
  const item = parseCodexLine('{"type":"item.started","item":{"id":"item_1","type":"command_execution"}}');
  assert.equal(item.type, 'item.started');
  let state = noteCodexEvent({}, item);
  assert.equal(state.ready, false);
  state = noteCodexEvent(state, parseCodexLine('{"type":"turn.started"}'));
  assert.equal(state.ready, false, 'turn.started before a run id is not a task start');
  state = noteCodexEvent(state, parseCodexLine(JSON.stringify({ type: 'thread.started', thread_id: THREAD })));
  assert.equal(state.ready, false);
  assert.equal(state.threadId, THREAD);
  state = noteCodexEvent(state, parseCodexLine('{"type":"turn.started"}'));
  assert.equal(state.ready, true);
  assert.equal(state.threadId, THREAD);
});

let hub, server, origin, browser, page;
const token = {};

function post(path, bearer, body) {
  return fetch(origin + path, {
    method: 'POST', redirect: 'error',
    headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

function capture(pending) {
  const box = { error: null };
  pending.catch(err => { box.error = err; });
  return box;
}

async function waitFor(fn, ms, runBox) {
  const start = Date.now();
  let last;
  while (Date.now() - start < ms) {
    if (runBox && runBox.error) throw runBox.error;
    last = await fn();
    if (last) return last;
    await new Promise(r => setTimeout(r, 100));
  }
  if (runBox && runBox.error) throw runBox.error;
  throw new Error('timed out waiting: ' + JSON.stringify(last));
}

function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let seq = 0;
  const pending = new Map();
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', reject);
  });
  ws.addEventListener('message', ev => {
    const msg = JSON.parse(ev.data);
    if (!msg.id || !pending.has(msg.id)) return;
    const slot = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) slot.reject(new Error(JSON.stringify(msg.error)));
    else slot.resolve(msg.result);
  });
  return {
    send(method, params) {
      const id = ++seq;
      return ready.then(() => new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      }));
    },
    close() { ws.close(); }
  };
}

async function roster() {
  await page.send('Page.reload', { ignoreCache: true }).catch(() => {});
  return waitFor(async () => {
    try {
      const out = await page.send('Runtime.evaluate', {
        expression: `(() => {
          const rows = [...document.querySelectorAll('#grid .chief-dots-roster li')];
          if (rows.length !== 3) return null;
          return rows.map(li => {
            const state = li.querySelector('.dot-worker-state');
            const border = getComputedStyle(li).borderLeftColor;
            return { id: li.dataset.dotWorker, working: li.dataset.working, state: state ? state.textContent : '', border };
          });
        })()`,
        returnByValue: true
      });
      return out.result && out.result.value;
    } catch { return null; }
  }, 8000);
}

function row(rows, id) {
  const found = rows.find(r => r.id === id);
  assert.ok(found, id);
  return found;
}

function child(source) {
  return { command: process.execPath, args: ['-e', source] };
}

before(async () => {
  assert.equal(process.env.DATABASE_URL, undefined);
  const db = new URL(process.env.TEST_DATABASE_URL);
  assert.equal(db.hostname, '127.0.0.1');
  assert.ok(db.pathname.startsWith('/dot_runner_test'));
  process.env.PGSSL = 'disable';
  process.env.HUB_DOT_RUNNER_ENABLED = 'true';
  token.DOT_TWO = process.env.TOKEN_DOT_TWO = randomUUID();
  token.DOT_THREE = process.env.TOKEN_DOT_THREE = randomUUID();
  token.GROK_AGENT_3 = process.env.TOKEN_GROK_AGENT_3 = randomUUID();
  token.DOT_CHIEF = process.env.TOKEN_DOT_CHIEF = randomUUID();
  ({ hub, server } = require('./server'));
  assert.equal((await hub.init(db.toString())).migrated, true);
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  origin = 'http://127.0.0.1:' + server.address().port;
  const profile = process.env.HOME + '/snap/chromium/common/dot2-start-gate';
  require('node:fs').rmSync(profile, { recursive: true, force: true });
  browser = spawn('/snap/bin/chromium', [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--user-data-dir=' + profile, '--remote-debugging-port=9224', '--remote-debugging-address=127.0.0.1',
    origin + '/hub/dashboard#page1'
  ], { stdio: 'ignore' });
  const version = await waitFor(async () => {
    try { return await (await fetch('http://127.0.0.1:9224/json/version')).json(); } catch { return null; }
  }, 10000);
  const list = await waitFor(async () => {
    const rows = await (await fetch('http://127.0.0.1:9224/json/list')).json();
    return rows.find(r => r.type === 'page' && r.webSocketDebuggerUrl) || null;
  }, 8000);
  page = cdp(list.webSocketDebuggerUrl);
  await page.send('Runtime.enable');
  await roster();
});

after(async () => {
  if (page) page.close();
  if (browser) browser.kill('SIGKILL');
  if (server && server.listening) await new Promise(r => { server.close(r); server.closeAllConnections(); });
  if (hub) await hub.close();
  delete process.env.HUB_DOT_RUNNER_ENABLED;
  require('node:fs').rmSync(process.env.HOME + '/snap/chromium/common/dot2-start-gate', { recursive: true, force: true });
});

async function dot2() {
  return (await hub.getControls()).agents.DOT_TWO;
}

async function taskRow(id) {
  const { rows } = await hub._pool().query('SELECT status, claimed_by FROM hub_tasks WHERE task_id=$1', [id]);
  return rows[0];
}

async function claimCount(id) {
  const { rows } = await hub._pool().query("SELECT COUNT(*)::int n FROM hub_events WHERE type='TASK_CLAIMED' AND task_id=$1", [id]);
  return rows[0].n;
}

async function releaseOpenClaims() {
  await hub._pool().query("UPDATE hub_tasks SET lease_expires_at = now() - interval '1 second' WHERE status = 'claimed'");
  await hub.sweepNow();
}

async function resume(agent) {
  await hub._pool().query(`INSERT INTO hub_role_controls (role_key, holder, mode, updated_by, payload, updated_at)
    VALUES ($1, $2, 'active', $2, '{"paused":false}'::jsonb, now())
    ON CONFLICT (role_key) DO UPDATE SET mode = 'active', updated_by = EXCLUDED.updated_by, payload = EXCLUDED.payload, updated_at = now()`,
  ['agent_run:' + agent, agent]);
  await hub._pool().query('DELETE FROM hub_heartbeats WHERE agent = $1', [agent]);
  hub._hbMemo.delete(agent);
}

test('heartbeat without Codex turn.started stays Starting and clears when the child times out', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const { run } = require('./dotWorkerRunner');
  const id = 'DOT2-STARTING-' + randomUUID();
  await hub.createTask('DOT_CHIEF', { task_id: id, title: 'Fictional stuck launch', assigned_to: 'DOT_TWO' });
  const pending = run({
    origin, agent: 'DOT_TWO', id, token: token.DOT_TWO, interval: 200,
    ...child("console.log('turn.started'); setTimeout(()=>process.exit(124), 12000);")
  });
  const runBox = capture(pending);
  const live = await waitFor(async () => {
    const state = await dot2();
    return state.work_checkin_verified && state.work_started === false ? state : null;
  }, 5000, runBox);
  assert.equal(live.work_started, false);
  assert.equal(live.last_task_id, id);
  let panel = await roster();
  console.log('PANEL_STUCK', JSON.stringify(panel));
  const dot = row(panel, 'DOT_TWO');
  assert.equal(dot.state, 'Starting');
  assert.equal(dot.working, 'false');
  assert.notEqual(dot.border, 'rgb(74, 222, 128)');
  for (const other of ['GROK_AGENT_3', 'DOT_THREE']) {
    assert.equal(row(panel, other).working, 'false');
    assert.notEqual(row(panel, other).state, 'Working');
  }
  await assert.rejects(pending, /exited with code 124/);
  const cleared = await dot2();
  assert.equal(cleared.work_started, false);
  assert.equal(cleared.work_checkin_verified, false);
  assert.equal(cleared.clock_state, 'CLOCKED OFF');
  panel = await roster();
  console.log('PANEL_CLEARED_TIMEOUT', JSON.stringify(panel));
  assert.equal(row(panel, 'DOT_TWO').working, 'false');
  assert.notEqual(row(panel, 'DOT_TWO').state, 'Working');
  assert.notEqual(row(panel, 'DOT_TWO').state, 'Starting');
  const stored = await taskRow(id);
  assert.equal(stored.status, 'claimed');
  assert.notEqual(stored.status, 'completed');
});

test("another worker's heartbeat cannot light Dot 2", { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const { run } = require('./dotWorkerRunner');
  await releaseOpenClaims();
  await resume('DOT_TWO');
  const id = 'DOT2-OTHER-' + randomUUID();
  await hub.createTask('DOT_CHIEF', { task_id: id, title: 'Fictional other-lane check', assigned_to: 'DOT_TWO' });
  const ctl = new AbortController();
  const pending = run({
    origin, agent: 'DOT_TWO', id, token: token.DOT_TWO, interval: 200, signal: ctl.signal,
    ...child('setInterval(()=>{}, 1000);')
  });
  const runBox = capture(pending);
  await waitFor(async () => {
    const state = await dot2();
    return state.work_checkin_verified && state.last_task_id === id && state.work_started === false ? state : null;
  }, 5000, runBox);
  const beat = await post('/hub/heartbeat', token.DOT_THREE, { task_id: id });
  assert.ok(beat.status === 200 || beat.status === 202, 'dot 3 heartbeat ' + beat.status);
  const wrong = await post('/hub/dot-worker-started', token.DOT_THREE, { agent: 'DOT_THREE', task_id: id, thread_id: THREAD, event_type: 'turn.started' });
  assert.equal(wrong.status, 403);
  const state = await dot2();
  assert.equal(state.work_started, false);
  assert.equal(state.last_task_id, id);
  const panel = await roster();
  console.log('PANEL_OTHER', JSON.stringify(panel));
  assert.equal(row(panel, 'DOT_TWO').state, 'Starting');
  assert.equal(row(panel, 'DOT_TWO').working, 'false');
  assert.notEqual(row(panel, 'DOT_THREE').state, 'Working');
  ctl.abort();
  await pending;
  assert.equal((await dot2()).work_started, false);
});

test('matched Codex turn.started turns only Dot 2 green; stop and expiry clear it', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const { run } = require('./dotWorkerRunner');
  await releaseOpenClaims();
  await resume('DOT_TWO');
  const id = 'DOT2-READY-' + randomUUID();
  await hub.createTask('DOT_CHIEF', { task_id: id, title: 'Fictional matched start', assigned_to: 'DOT_TWO' });
  const source = [
    "console.log('turn.started');",
    'console.log(' + JSON.stringify(JSON.stringify({ type: 'thread.started', thread_id: THREAD })) + ');',
    "console.log(JSON.stringify({type:'turn.started'}));",
    'setInterval(()=>{}, 1000);'
  ].join('');
  const ctl = new AbortController();
  const pending = run({
    origin, agent: 'DOT_TWO', id, token: token.DOT_TWO, interval: 200, signal: ctl.signal,
    ...child(source)
  });
  const runBox = capture(pending);
  const live = await waitFor(async () => {
    const state = await dot2();
    return state.work_started && state.start_thread_id === THREAD ? state : null;
  }, 5000, runBox);
  assert.equal(live.last_task_id, id);
  assert.equal((await taskRow(id)).status, 'claimed');
  let panel = await roster();
  console.log('PANEL_WORKING', JSON.stringify(panel));
  assert.equal(row(panel, 'DOT_TWO').state, 'Working');
  assert.equal(row(panel, 'DOT_TWO').working, 'true');
  assert.equal(row(panel, 'DOT_TWO').border, 'rgb(74, 222, 128)');
  assert.equal(row(panel, 'GROK_AGENT_3').working, 'false');
  assert.equal(row(panel, 'DOT_THREE').working, 'false');
  ctl.abort();
  await pending;
  assert.equal((await dot2()).work_started, false);
  panel = await roster();
  console.log('PANEL_STOPPED', JSON.stringify(panel));
  assert.equal(row(panel, 'DOT_TWO').working, 'false');
  assert.notEqual(row(panel, 'DOT_TWO').state, 'Working');

  await releaseOpenClaims();
  await resume('DOT_TWO');
  const expiredId = 'DOT2-EXPIRE-' + randomUUID();
  await hub.createTask('DOT_CHIEF', { task_id: expiredId, title: 'Fictional lease expiry', assigned_to: 'DOT_TWO' });
  const again = [
    'console.log(' + JSON.stringify(JSON.stringify({ type: 'thread.started', thread_id: THREAD_B })) + ');',
    "console.log(JSON.stringify({type:'turn.started'}));",
    'setInterval(()=>{}, 1000);'
  ].join('');
  const ctl2 = new AbortController();
  const pending2 = run({
    origin, agent: 'DOT_TWO', id: expiredId, token: token.DOT_TWO, interval: 15000, signal: ctl2.signal,
    ...child(again)
  });
  const runBox2 = capture(pending2);
  await waitFor(async () => {
    const state = await dot2();
    return state.work_started && state.start_thread_id === THREAD_B && state.last_task_id === expiredId ? state : null;
  }, 5000, runBox2);
  await hub._pool().query("UPDATE hub_tasks SET lease_expires_at = now() - interval '1 second' WHERE task_id=$1", [expiredId]);
  await hub.sweepNow();
  const released = await taskRow(expiredId);
  assert.equal(released.status, 'open');
  assert.equal(released.claimed_by, null);
  assert.equal(await claimCount(expiredId), 1);
  const { rows: completed } = await hub._pool().query("SELECT COUNT(*)::int n FROM hub_events WHERE type='TASK_COMPLETED' AND task_id=$1", [expiredId]);
  assert.equal(completed[0].n, 0);
  assert.equal((await dot2()).work_started, false);
  panel = await roster();
  console.log('PANEL_EXPIRED', JSON.stringify(panel));
  assert.equal(row(panel, 'DOT_TWO').working, 'false');
  assert.notEqual(row(panel, 'DOT_TWO').state, 'Working');
  ctl2.abort();
  await pending2;
  assert.equal((await taskRow(expiredId)).status, 'open');
  assert.equal(await claimCount(expiredId), 1);
});
