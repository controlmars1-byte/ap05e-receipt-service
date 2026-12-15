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
assert.equal(k.start.length, 1, 'one active worker in total');
assert.equal(k.active_workers, 1);
assert.equal(k.start[0].lane, 'LOCAL_QWEN', 'formatter stays on duty for the next format');
assert.equal(k.start[0].task_id, 'T2');
assert.equal(task('T1').status, 'pending', 'review waits until the formatter is free');
const run2 = k.start[0].run_id;
q.withLock(s => q.setPid(s, 'T2', run2, process.pid));
q.withLock(s => q.finishStep(s, 'T2', run2, { result_path: '/tmp/t2.md', summary: 'formatted' }));
k = tick();
assert.equal(k.start[0].lane + ':' + k.start[0].task_id, 'LOCAL_QWEN:T3', 'formatter keeps the next eligible format');
const run3 = k.start[0].run_id;
q.withLock(s => q.setPid(s, 'T3', run3, process.pid));
q.withLock(s => q.finishStep(s, 'T3', run3, { result_path: '/tmp/t3.md', summary: 'formatted' }));
k = tick();
assert.equal(k.start.length, 1);
assert.equal(k.active_workers, 1);
assert.equal(k.start[0].lane + ':' + k.start[0].task_id, 'CLOUD_REVIEW:T1', 'separate reviewer checks the formatted note after format work is clear');
const rv = k.start[0].run_id;
q.withLock(s => q.setPid(s, 'T1', rv, process.pid));
t = q.withLock(s => q.finishStep(s, 'T1', rv, { result_path: '/tmp/r2.md', verdict: 'NO-GO', summary: 'missing L5' }));
assert.equal(t.status, 'no-go'); assert.equal(t.verdict, 'NO-GO'); assert.equal(t.results.length, 2);

// Rate limit on one lane: that lane backs off, the other lane keeps going. One worker still.
q.withLock(s => { for (const tk of Object.values(s.tasks)) if (tk.status === 'pending' || tk.status === 'waiting') tk.status = 'done'; s.duty = null; s.lanes = {}; });
add('Q1', [{ owner: 'LOCAL_QWEN', action: 'format' }]);
k = tick();
assert.equal(k.start[0].task_id, 'Q1');
const q1 = k.start[0].run_id;
q.withLock(s => q.setPid(s, 'Q1', q1, process.pid));
q.withLock(s => q.failStep(s, 'Q1', q1, '429 rate limit', { rateLimited: true }));
assert.equal(task('Q1').status, 'pending');
add('R1', [{ owner: 'CLOUD_REVIEW', action: 'review' }]);
k = tick();
assert.equal(k.backoff[0].lane, 'LOCAL_QWEN'); assert.deepEqual(k.start.map(x => x.lane), ['CLOUD_REVIEW']);
const r1 = k.start[0].run_id; q.withLock(s => q.setPid(s, 'R1', r1, process.pid));

// Missed heartbeat alone does not release the claim. A dead writer does.
q.withLock(s => { s.tasks.R1.run.heartbeat_at = new Date(Date.now() - 120000).toISOString(); s.lanes = {}; });
k = tick();
assert.ok(k.heartbeat_miss.includes('R1'));
assert.equal(task('R1').status, 'active', 'heartbeat miss keeps the claim');
assert.equal(k.start.length, 0);
q.withLock(s => { s.tasks.R1.run.pid = 999999; s.lanes = {}; });
k = tick();
assert.ok(k.reaped.includes('R1'), 'dead writer is released');
assert.equal(q.load().runs.find(r => r.run_id === r1).outcome, 'stopped');
assert.ok(task('R1').checkpoint && task('R1').checkpoint.task_id === 'R1');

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

// ---- Shift Desk reporting + one-worker amendment follow-ups (fresh queue) ----
process.env.TEAM_QUEUE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'team-report-'));
const kinds = () => q.load().outbox.map(e => e.kind);
const textOf = kind => q.load().outbox.filter(e => e.kind === kind).map(e => e.text);
assert.equal(tick().empty, true); assert.equal(tick().empty, true);
assert.deepEqual(q.load().outbox || [], [], 'empty-queue wake-ups stay quiet');

// A resumed task that fails once more must stay claimable (a used checkpoint never blocks a claim).
add('P1', [{ owner: 'LOCAL_QWEN', action: 'format' }, { owner: 'CLOUD_REVIEW', action: 'review' }]);
k = tick(); const p1 = k.start[0].run_id; q.withLock(s => q.setPid(s, 'P1', p1, process.pid));
assert.deepEqual(kinds(), ['start']);
q.withLock(s => q.stopWriter(s, 'P1', p1, { simulated: true, reason: 'SIMULATED exhaustion', balance: 'local-qwen-sim' }));
k = tick(); assert.ok(k.reaped.includes('P1')); assert.equal(k.start[0].task_id, 'P1');
assert.ok(kinds().includes('credit-handoff'), 'checkpoint and resume are reported as credit handoffs');
assert.equal(textOf('credit-handoff').length, 2);
const p1b = k.start[0].run_id; q.withLock(s => q.setPid(s, 'P1', p1b, process.pid));
q.withLock(s => q.failStep(s, 'P1', p1b, 'transient'));
assert.equal(task('P1').status, 'pending');
k = tick(); assert.equal(k.start[0] && k.start[0].task_id, 'P1', 'resumed task can be retried after a failure');
const p1c = k.start[0].run_id; q.withLock(s => q.setPid(s, 'P1', p1c, process.pid));
q.withLock(s => q.finishStep(s, 'P1', p1c, { result_path: '/tmp/p1.md' }));
assert.equal(task('P1').checkpoint, null, 'used checkpoint is archived on handoff');
k = tick(); assert.equal(k.start[0] && k.start[0].lane + ':' + k.start[0].task_id, 'CLOUD_REVIEW:P1', 'handed-off task is claimable by the reviewer');
const p1d = k.start[0].run_id; q.withLock(s => q.setPid(s, 'P1', p1d, process.pid));
q.withLock(s => q.finishStep(s, 'P1', p1d, { result_path: '/tmp/p1r.md', verdict: 'NO-GO' }));
assert.ok(textOf('completed')[0].includes('NO-GO'));

// A/B/C decision report carries card revision, letter, option text, reviewer and reason; missing fields are refused.
q.withLock(s => q.addTask(s, { id: 'D1', title: 'card', workspace: W, plan: [{ owner: 'GEMINI', action: 'decide' }] }));
k = tick({ catalog: { GEMINI: { reachable: true, authorised: true } } });
assert.equal(k.start[0].lane, 'GEMINI'); const d1 = k.start[0].run_id; q.withLock(s => q.setPid(s, 'D1', d1, process.pid));
assert.throws(() => q.withLock(s => q.finishStep(s, 'D1', d1, { decision: { card_id: 'C1', letter: 'B' } })), { code: 'DECISION' });
q.withLock(s => q.finishStep(s, 'D1', d1, { decision: { card_id: 'CK-CARD-1', card_revision: 2, letter: 'B', option_text: 'prepare a private draft for review', reviewer: 'Gemini', reason: 'feedback first' } }));
const dt = textOf('decision')[0];
for (const part of ['CK-CARD-1', 'rev 2', 'B: prepare a private draft for review', 'reviewer Gemini', 'reason: feedback first']) assert.ok(dt.includes(part), part);

// Verified reset time and hold changes are reported once, not on every wake-up.
q.withLock(s => q.markExhausted(s, 'gemini', { simulated: true, until: new Date(Date.now() + 3600000).toISOString() }));
{ const r = textOf('reset').pop(); assert.ok(r.includes('verified reset') && r.includes('Sydney') && r.startsWith('SIMULATED'), r); }
q.setHold(true, 'test'); tick(); tick(); q.setHold(false); tick();
assert.equal(textOf('blocker').filter(x => x.includes('hold')).length, 2, 'hold on + lifted, once each');
console.log('team queue tests passed');
