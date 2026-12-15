'use strict';
// Team autopilot queue rules, on a throwaway state dir: caps, exclusive claim, no duplicate job on a second wake-up,
// handoff keeps the task ID, emergency hold, rate-limit back-off per lane, stale heartbeat, escalation Chief Dot -> Astra.
const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.TEAM_QUEUE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'team-queue-'));
const q = require('./teamQueue');
const W = 'Agent Desk Hub v2 Test';
const add = (id, plan) => q.withLock(s => q.addTask(s, { id, title: id, workspace: W, plan, inputs: [] }));
const tick = opts => q.withLock(s => q.planTick(s, opts || {}));
const task = id => q.load().tasks[id];

assert.equal(tick().empty, true, 'empty queue ends the run');
const two = [{ owner: 'LOCAL_QWEN', action: 'format' }, { owner: 'CLOUD_REVIEW', action: 'review' }];
assert.equal(add('T1', two).created, true);
assert.equal(add('T1', two).duplicate, true, 'same ID is never added twice');
add('T2', two);
assert.throws(() => add('T3', two), { code: 'QUEUE_FULL' }, 'max 2 pending per agent');

let k = tick({ trigger: 'test-1' });
assert.deepEqual(k.start.map(x => x.task_id), ['T1'], 'one active task per agent');
const run1 = k.start[0].run_id;
q.withLock(s => q.setPid(s, 'T1', run1, process.pid));
k = tick({ trigger: 'test-2' });
assert.equal(k.start.length, 0, 'second wake-up while active starts nothing');
assert.equal(k.busy[0].task_id, 'T1');
assert.equal(q.load().runs.filter(r => r.task_id === 'T1').length, 1, 'exactly one job for T1');
add('T3', two); // pending: T2, T3 (T1 is active)
assert.throws(() => add('T4', two), { code: 'QUEUE_FULL' });
assert.throws(() => q.withLock(s => q.heartbeat(s, 'T1', 'RUN-OTHER')), { code: 'NOT_CLAIMANT' }, 'only the claimant may heartbeat');
assert.equal(q.withLock(s => q.heartbeat(s, 'T1', run1)).heartbeats, 1);

// Handoff: same ID, result attached, next owner.
let t = q.withLock(s => q.finishStep(s, 'T1', run1, { result_path: '/tmp/r1.md', summary: 'ok' }));
assert.equal(t.id, 'T1'); assert.equal(t.owner, 'CLOUD_REVIEW'); assert.equal(t.status, 'pending'); assert.equal(t.results[0].result_path, '/tmp/r1.md');
k = tick();
assert.deepEqual(k.start.map(x => x.lane + ':' + x.task_id).sort(), ['CLOUD_REVIEW:T1', 'LOCAL_QWEN:T2']);
const rv = k.start.find(x => x.task_id === 'T1').run_id, run2 = k.start.find(x => x.task_id === 'T2').run_id;
q.withLock(s => { q.setPid(s, 'T1', rv, process.pid); q.setPid(s, 'T2', run2, process.pid); });
t = q.withLock(s => q.finishStep(s, 'T1', rv, { result_path: '/tmp/r2.md', verdict: 'NO-GO', summary: 'missing L5' }));
assert.equal(t.status, 'no-go'); assert.equal(t.verdict, 'NO-GO'); assert.equal(t.results.length, 2);

// Rate limit on one lane: that lane backs off, the other lane keeps going.
q.withLock(s => q.failStep(s, 'T2', run2, '429 rate limit', { rateLimited: true }));
assert.equal(task('T2').status, 'pending');
add('R1', [{ owner: 'CLOUD_REVIEW', action: 'review' }]);
k = tick();
assert.equal(k.backoff[0].lane, 'LOCAL_QWEN'); assert.deepEqual(k.start.map(x => x.lane), ['CLOUD_REVIEW']);
const r1 = k.start[0].run_id; q.withLock(s => q.setPid(s, 'R1', r1, process.pid));

// Stale heartbeat: claim is lost, task returns to pending with the same ID.
q.withLock(s => { s.tasks.R1.run.heartbeat_at = new Date(Date.now() - 120000).toISOString(); });
q.withLock(s => { s.lanes = {}; });
k = tick();
assert.ok(k.reaped.includes('R1'));
assert.equal(q.load().runs.find(r => r.run_id === r1).outcome, 'failed');

// Second failure blocks and escalates Chief Dot -> Astra.
const r1b = k.start.find(x => x.task_id === 'R1').run_id;
q.withLock(s => q.failStep(s, 'R1', r1b, 'broken'));
assert.equal(task('R1').status, 'blocked');
const e = q.load().escalations[0]; assert.equal(e.support, 'CHIEF_DOT'); assert.equal(e.decision_owner, 'ASTRA');

// Emergency hold: nothing starts. Desk pause of QUINN holds only the Local Qwen lane.
q.setHold(true, 'test hold');
assert.ok(tick().held); q.setHold(false);
k = tick({ deskPaused: new Set(['QUINN']) });
assert.deepEqual(k.held_lanes, ['LOCAL_QWEN']);
assert.equal(k.start.filter(x => x.lane === 'LOCAL_QWEN').length, 0);
for (const [id, tk] of Object.entries(q.load().tasks)) if (tk.status === 'active') assert.ok(tk.run && tk.run.run_id, id + ' active has a run');
console.log('team queue tests passed');
