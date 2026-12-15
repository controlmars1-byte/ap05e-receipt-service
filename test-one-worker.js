'use strict';
// Private proof of the one-worker amendment. Throwaway queue only. Exhaustion is simulated.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-one-worker-'));
process.env.TEAM_QUEUE_DIR = dir;
const q = require('./teamQueue');
const catalog = {
  GEMINI: { reachable: true, authorised: true, balance: 'gemini', effort: 'medium' },
  ASTRA: { reachable: true, authorised: true, balance: 'astra', effort: 'medium' },
  GROK: { reachable: true, authorised: false, balance: 'grok', effort: 'medium' },
};
const plan = [{ owner: 'GEMINI', action: 'decide', kind: 'abc' }];
const add = id => q.withLock(s => q.addTask(s, { id, title: id, workspace: 'Agent Desk Hub v2 Test', plan, inputs: [] }));
const tick = trigger => q.withLock(s => q.planTick(s, { trigger, catalog }));

add('CK-ONE-1');
add('CK-ONE-2');
let k = tick('private-1');
assert.equal(k.start.length, 1);
assert.equal(k.start[0].task_id, 'CK-ONE-1');
assert.equal(k.start[0].lane, 'GEMINI');
assert.equal(k.start[0].effort, 'medium');
assert.equal(k.active_workers, 1);
const run1 = k.start[0].run_id;
q.withLock(s => q.setPid(s, 'CK-ONE-1', run1, process.pid));

k = tick('private-2-while-running');
assert.equal(k.start.length, 0, 'second tick starts nothing while the first task is running');
assert.equal(k.busy[0].task_id, 'CK-ONE-1');
assert.equal(q.load().tasks['CK-ONE-2'].status, 'pending', 'second task waits');
assert.equal(q.activeCount(q.load()), 1);

q.withLock(s => { s.tasks['CK-ONE-1'].run.heartbeat_at = new Date(Date.now() - 120000).toISOString(); });
k = tick('private-heartbeat-miss');
assert.equal(q.load().tasks['CK-ONE-1'].status, 'active', 'missed heartbeat alone does not replace the worker');
assert.equal(k.start.length, 0);

q.withLock(s => q.stopWriter(s, 'CK-ONE-1', run1, { simulated: true, reason: 'SIMULATED exhaustion of gemini', balance: 'gemini' }));
k = tick('private-replace');
assert.equal(k.reaped[0], 'CK-ONE-1');
assert.equal(k.start.length, 1, 'replacement resumes the first task');
assert.equal(k.start[0].task_id, 'CK-ONE-1');
assert.equal(k.start[0].lane, 'ASTRA', 'Astra is the next authorised route');
assert.equal(k.start[0].balance, 'astra');
assert.notEqual(k.start[0].balance, 'gemini', 'exhausted balance is skipped');
assert.equal(q.load().tasks['CK-ONE-2'].status, 'pending');
assert.equal(q.activeCount(q.load()), 1);
assert.equal(q.load().tasks['CK-ONE-1'].replacements, 1, 'resumed exactly once');
const cp = q.load().tasks['CK-ONE-1'].checkpoint;
assert.equal(cp.simulated, true);
assert.equal(cp.task_id, 'CK-ONE-1');
assert.equal(cp.evidence, q.load().tasks['CK-ONE-1'].evidence_dir);
assert.equal(cp.next_action, 'decide');
assert.match(cp.reason, /SIMULATED/);
assert.equal(q.load().balances.gemini.simulated, true);
const resume = k.start[0].run_id;
assert.equal(q.load().runs.filter(r => r.task_id === 'CK-ONE-1').length, 2);

k = tick('private-no-second-resume');
assert.equal(k.start.length, 0, 'a further tick does not resume again or start the waiting task');
assert.equal(k.busy[0].run_id, resume);
assert.equal(q.activeCount(q.load()), 1);
assert.equal(q.load().tasks['CK-ONE-1'].replacements, 1);

// Same exhausted balance cannot be selected again. Grok is unauthorised in this catalog, so nobody remains.
q.withLock(s => q.stopWriter(s, 'CK-ONE-1', resume, { simulated: true, reason: 'SIMULATED exhaustion of astra', balance: 'astra' }));
k = tick('private-nobody');
assert.equal(k.start.length, 0);
assert.equal(k.unknown_reset, true);
assert.equal(q.load().tasks['CK-ONE-1'].status, 'pending');
assert.equal(q.activeCount(q.load()), 0);

const cli = spawnSync(process.execPath, [path.join(__dirname, 'scripts', 'team-autopilot.js'), 'tick', '--trigger', 'cli-while-running'], {
  env: Object.assign({}, process.env, { TEAM_QUEUE_DIR: dir, TEAM_DESK: 'off', TEAM_TICK_DRY: '1', TEAM_DRY_PID: String(process.pid) }),
  encoding: 'utf8',
});
assert.equal(cli.status, 0, cli.stderr);
const body = JSON.parse(cli.stdout);
assert.ok(body.active_workers <= 1);
fs.writeFileSync(path.join(dir, 'routes.json'), JSON.stringify({ routes: catalog }));
console.log('one-worker private test passed');
console.log(JSON.stringify({ dir, first: 'CK-ONE-1', waited: 'CK-ONE-2', replacement: 'ASTRA', simulated: ['gemini', 'astra'], active_cap: 1 }));
