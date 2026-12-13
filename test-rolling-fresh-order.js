'use strict';
process.env.AUTOPILOT_REPO_FILE='/tmp/nps-test-autopilot-'+process.pid+'.json';process.env.AUTOPILOT_PATH='/tmp/nps-test-autopilot-box-'+process.pid+'.json';process.env.AUTOPILOT_NO_GITHUB='1'; // tests never touch the real watchdog file
// NPS-209: a fresh request (created after the ranked order file) must outrank ranked tasks such as the Outlier request.
const assert = require('node:assert/strict');
const r = require('./rollingQueue');
const order = r.parseOrderFile(JSON.stringify(require('./test-fixtures/dot-legacy-non-exclusive.json')), 'dot'); // legacy non-exclusive dot list fixture: BL-20 Outlier is ranked #1 (live dot.json is now exclusive, Owner Instruction #74)
assert.equal(order.ids[0], 'BL-20');
const row = (id, title, at) => ({ task_id: id, title, status: 'open', assigned_to: 'DOT_CHIEF', created_at: at });
const ranked = order.ids.slice(0, 22).map((id, i) => row(id, 'ranked ' + id, '2026-12-13T01:00:00+11:00'));
// BEFORE the fix this request sorted after every ranked task (Infinity rank) i.e. below slot 20
const panel3 = row('PANEL3-REQ', 'Panel 3 Chief of Dots request', '2026-12-13T18:00:00+11:00');
const q = r.compute('dot', [...ranked, panel3], order);
assert.equal(q.active[0].task_id, 'PANEL3-REQ'); assert.equal(q.active[0].slot, 1);
assert.equal(q.active[1].task_id, 'BL-20'); assert.equal(q.active[1].slot, 2);
// newest of several fresh requests first
const newer = row('NEWER-REQ', 'newer', '2026-12-13T18:10:00+11:00');
assert.deepEqual(r.compute('dot', [...ranked, panel3, newer], order).active.slice(0, 3).map(x => x.task_id), ['NEWER-REQ', 'PANEL3-REQ', 'BL-20']);
// legacy unranked tasks created BEFORE the order file keep the old position (after ranked), so existing queues do not reshuffle
const legacy = row('OLD-UNRANKED', 'old', '2026-12-10T09:00:00+11:00');
const q2 = r.compute('dot', [legacy, ...ranked], order);
assert.equal(q2.active[0].task_id, 'BL-20'); assert.equal(q2.backlog[q2.backlog.length - 1].task_id, 'OLD-UNRANKED');
// the one unranked live task (G-CD-LOLNBA-KICK, created 13 Dec 10:28) must NOT jump ahead of ranked tasks
const kick = row('G-CD-LOLNBA-KICK', 'kick', '2026-12-13T10:28:00+11:00');
assert.equal(r.compute('dot', [kick, ...ranked], order).active[0].task_id, 'BL-20');
// date-only "updated" never makes a same-day task fresh
assert.equal(r.parseOrderFile(JSON.stringify({ chief: 'dot', updated: '2026-12-13 AEDT', active: [{ task_id: 'X' }] }), 'dot').updatedMs, Date.parse('2026-12-13T23:59:59+11:00'));
console.log('Fresh-request ordering tests passed');
