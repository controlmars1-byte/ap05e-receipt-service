'use strict';
// Chief board clock-in / clock-out cycle across all three chiefs.
const assert=require('node:assert/strict');
const clock=require('./boardClock');
const r=require('./rollingQueue');
const LANE={dot:'DOT_CHIEF',grok:'MASTER_GROK',astra:'ASTRA'};
const T0=Date.parse('2026-12-13T19:10:00+11:00');
assert.equal(clock.aedt(T0),'2026-12-13T19:10:00+11:00');
for(const seat of Object.keys(LANE)){
  for(const exclusive of [true,false]){
    const mk=(id,status,extra)=>Object.assign({task_id:seat+'-'+id,title:'T'+id,lane:LANE[seat],status,dashboard_push:true},extra||{});
    const doc={chief:seat,exclusive,active:[mk(1,'open'),mk(2,'in_progress'),mk(3,'done'),mk(4,'open'),mk(5,'completed',{completed_at:'2026-12-13T07:01:11Z'})],backlog:[]};
    // clock-out + archive + slot shift
    const n=clock.normalizeDoc(doc,T0);
    assert.ok(n.changed);
    assert.deepEqual(n.doc.active.map(x=>x.slot),[1,2,3]);
    assert.deepEqual(n.doc.active.map(x=>x.task_id),[seat+'-1',seat+'-2',seat+'-4']);
    assert.ok(n.doc.active.every(x=>x.completed===false));
    assert.equal(n.doc.active[1].status,'in_progress');assert.equal(n.doc.active[1].clocked_in_at,'2026-12-13T19:10:00+11:00');
    assert.deepEqual(n.doc.completed.map(x=>x.task_id).sort(),[seat+'-3',seat+'-5']);
    for(const c of n.doc.completed){assert.equal(c.status,'completed');assert.equal(c.completed,true);assert.ok(/\+11:00$/.test(c.completed_at));assert.equal(c.clocked_out_at,c.completed_at);assert.equal(c.slot,undefined);}
    assert.equal(n.doc.completed.find(x=>x.task_id===seat+'-5').completed_at,'2026-12-13T18:01:11+11:00');
    // idempotent
    assert.equal(clock.normalizeDoc(n.doc,T0+60000).changed,false);
    // server view of the NORMALIZED and the RAW file are identical for active/completed
    for(const d of [doc,n.doc]){
      const o=r.parseOrderFile(JSON.stringify(d),seat);
      const q=r.compute(seat,[],o,undefined,[]);
      if(exclusive){
        assert.deepEqual(q.active.map(x=>x.slot),[1,2,3]);
        assert.equal(q.active[1].display_status,'active');assert.equal(q.active[1].in_progress,true);assert.equal(q.active[1].completed,false);assert.ok(q.active[1].clocked_in_at);
      }
      assert.deepEqual(q.completed.map(x=>x.task_id).sort(),[seat+'-3',seat+'-5']);
      assert.ok(q.completed.every(c=>c.completed===true));
      if(d===n.doc)assert.ok(q.completed.every(c=>c.clocked_out_at&&c.completed_at));
      assert.ok(!q.active.some(x=>/-(3|5)$/.test(x.task_id)));
    }
    // CLI transitions
    const a=clock.setTaskStatus(doc,seat+'-1','clock-in',T0);assert.equal(a.doc.active[0].status,'in_progress');assert.equal(a.doc.active[0].completed,false);
    const b=clock.setTaskStatus(a.doc,seat+'-1','complete',T0+1000);const nb=clock.normalizeDoc(b.doc,T0+2000);
    assert.ok(nb.doc.completed.some(x=>x.task_id===seat+'-1'&&x.clocked_out_at==='2026-12-13T19:10:01+11:00'));
    assert.ok(!nb.doc.active.some(x=>x.task_id===seat+'-1'));
  }
}
// Page 2 routing: archive from all three boards lands in completed.dot, 5 per side, 10 visible.
const per={};for(const seat of Object.keys(LANE))per[seat]=r.compute(seat,[],r.parseOrderFile(JSON.stringify({chief:seat,exclusive:true,active:[{task_id:seat+'-9',title:'x',status:'completed',completed_at:'2026-12-13T19:00:00+11:00'}],backlog:[]}),seat),undefined,[]).completed;
const routed=r.routeCompleted(per);assert.equal(routed.total,3);assert.deepEqual(new Set(routed.dot.map(x=>x.source_seat)),new Set(['dot','grok','astra']));
assert.equal(r.COMPLETED_PER_SIDE,5);assert.equal(r.COMPLETED_VISIBLE,10);
console.log('board clock tests passed');
