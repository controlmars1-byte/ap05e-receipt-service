'use strict';
// COB-GROK-77: unnumbered top working position, numbered 1-4 cascade below it, 5-second green countdown hold.
const assert=require('node:assert/strict');
const r=require('./rollingQueue');
const clock=require('./boardClock');
const LANE={dot:'DOT_CHIEF',grok:'MASTER_GROK',astra:'ASTRA'};
const NOW=Date.now();
const iso=ms=>new Date(ms).toISOString();
for(const seat of Object.keys(LANE)){
  const mk=(n,status,extra)=>Object.assign({task_id:seat+'-'+n,title:'Task '+n,lane:LANE[seat],status,dashboard_push:true},extra||{});
  // newest-first file order for grok/astra: 8 open tasks, none claimed yet.
  const items=[8,7,6,5,4,3,2,1].map(n=>mk(n,'open'));
  const doc=(its,completed)=>({chief:seat,exclusive:true,window:20,active:its.map((x,i)=>Object.assign({slot:i+1},x)),backlog:[],completed:completed||[]});
  const compute=(its,completed)=>r.compute(seat,[],r.parseOrderFile(JSON.stringify(doc(its,completed)),seat),undefined,[]);
  // (1) auto-claimed first task sits UNNUMBERED at the top (blue = active); the 4 rows below are numbered 1-4 on Page 1.
  let q=compute(items);
  assert.equal(q.active[0].display_status,'active');assert.equal(q.active[0].top_working,true);assert.equal(q.active[0].unnumbered,true);assert.equal(q.active[0].queue_number,undefined);
  assert.deepEqual(q.active.slice(1,5).map(x=>x.queue_number),[1,2,3,4]);
  assert.deepEqual(q.active.slice(0,5).map(x=>x.slot),[1,2,3,4,5]);
  assert.deepEqual(q.active.slice(5).map(x=>x.queue_number),[5,6,7]); // Pages 2-4 keep counting
  assert.equal(q.top_occupied,true);
  assert.equal(q.active[1].display_status,'next');assert.equal(q.active.filter(x=>x.display_status==='next').length,1);
  const topBefore=q.active[0].task_id;
  // (2) claim a lower-slot task (slot 4): it snaps to the unnumbered top, previous top cascades to queue number 1, old 1 -> 2, ...
  const claimed=items.map(x=>Object.assign({},x));
  const lower=q.active[3].task_id; // slot 4
  claimed.find(x=>x.task_id===topBefore).status='in_progress';claimed.find(x=>x.task_id===topBefore).clocked_in_at=clock.aedt(NOW-60000);
  const c2=claimed.find(x=>x.task_id===lower);c2.status='in_progress';c2.clocked_in_at=clock.aedt(NOW);
  const q2=compute(claimed);
  assert.equal(q2.active[0].task_id,lower);assert.equal(q2.active[0].unnumbered,true);assert.equal(q2.active[0].display_status,'active');
  assert.equal(q2.active[1].task_id,topBefore);assert.equal(q2.active[1].queue_number,1);
  assert.deepEqual(q2.active.slice(1,5).map(x=>x.queue_number),[1,2,3,4]);
  assert.equal(new Set(q2.active.map(x=>x.task_id)).size,q2.active.length);
  // (3) 5-second green hold takes the unnumbered top over an active task; the active task cascades to queue number 1.
  const done=Object.assign(mk(9,'completed'),{completed:true,completed_at:iso(NOW-1500),clocked_out_at:iso(NOW-1500)});
  const q3=compute(claimed,[done]);
  const h=q3.active[0];
  assert.equal(h.display_status,'completed_hold');assert.equal(h.unnumbered,true);assert.equal(h.top_working,true);assert.equal(h.queue_number,undefined);
  assert.equal(h.hold_ms,5000);assert.equal(h.eject_at_ms-Date.parse(iso(NOW-1500)),5000);
  assert.ok(h.hold_remaining_ms>0&&h.hold_remaining_ms<=3600,'countdown remaining '+h.hold_remaining_ms);
  assert.equal(q3.active[1].display_status,'active');assert.equal(q3.active[1].queue_number,1);
  assert.deepEqual(q3.active.slice(1,5).map(x=>x.queue_number),[1,2,3,4]);
  // (4) after the hold expires it is gone from Page 1 (moves to Page 2 Completed Request).
  const old=Object.assign({},done,{completed_at:iso(NOW-9000),clocked_out_at:iso(NOW-9000)});
  const q4=compute(claimed,[old]);
  assert.ok(!q4.active.some(x=>x.task_id===old.task_id));assert.ok(q4.completed.some(x=>x.task_id===old.task_id));
  assert.equal(q4.active[0].unnumbered,true);
  // (5) nothing active and nothing held: no unnumbered row, numbering starts at 1 on row 1.
  const q5=r.layoutTop(seat,{active:[{task_id:'x',display_status:'next'},{task_id:'y',display_status:'queued'}]});
  assert.equal(q5.top_occupied,false);assert.deepEqual(q5.active.map(x=>x.queue_number),[1,2]);assert.ok(!q5.active.some(x=>x.unnumbered));
}
console.log('unnumbered top slot / 1-4 cascade / 5s hold tests passed');

