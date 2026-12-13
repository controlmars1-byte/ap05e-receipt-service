'use strict';
// Chief of Grok exclusive five-task list (preview/chief-grok-five-tasks). Fictional DB rows + bundled file.
const assert=require('node:assert/strict');
const r=require('./rollingQueue');
const bundled=r.loadBundled();
const legacy=['G-MG-05','G-MG-06','G-MG-07','G-MG-01','G-MG-03','COS-Grok-001'].map(id=>({task_id:id,title:'legacy '+id,status:'open',assigned_to:'MASTER_GROK'}));
// The file grows as voice-to-task entries (COB-GROK-06+) are appended, so the expected list is the bundled file itself; the original
// five handover tasks must all still be present, in order.
const want=bundled.grok.ids.slice();
assert.deepEqual(want.filter(x=>/^COB-GROK-0[1-5]$/.test(x)),['COB-GROK-01','COB-GROK-02','COB-GROK-03','COB-GROK-04','COB-GROK-05']);
assert.equal(bundled.grok.exclusive,true);
// Legacy open MASTER_GROK rows are not shown; exactly the five handover tasks, in order.
let q=r.compute('grok',legacy,bundled.grok);
assert.deepEqual(q.active.map(x=>x.task_id),want);assert.equal(q.active.length,want.length);assert.equal(q.backlogCount,0);
assert.deepEqual(q.active.map(x=>x.slot),want.map((_,i)=>i+1));
// Duplicates in the file collapse to one entry.
const dup=r.parseOrderFile(JSON.stringify({chief:'grok',exclusive:true,active:[{task_id:'A',title:'a'},{task_id:'A',title:'a again'},{task_id:'B',title:'b'}]}),'grok');
q=r.compute('grok',[],dup);assert.deepEqual(q.active.map(x=>x.task_id),['A','B']);
// Overflow: 23 exclusive entries -> 20 slots + 3 backlog.
const many=r.parseOrderFile(JSON.stringify({chief:'grok',exclusive:true,active:Array.from({length:23},(_,i)=>({task_id:'X'+i,title:'t'+i}))}),'grok');
q=r.compute('grok',legacy,many);assert.equal(q.active.length,20);assert.equal(q.backlogCount,3);
// A listed task completed in hub_tasks leaves the list; the rest keep order.
q=r.compute('grok',[{task_id:'COB-GROK-02',status:'completed'}],bundled.grok);
assert.deepEqual(q.active.map(x=>x.task_id),want.filter(x=>x!=='COB-GROK-02'));
// Non-exclusive seats (Chief of Dot) are unchanged: unlisted open rows still follow.
assert.equal(bundled.dot.exclusive,false);
const dotRows=Array.from({length:3},(_,i)=>({task_id:'UNLISTED-'+i,title:'u',status:'open',assigned_to:'DOT_CHIEF'}));
assert.equal(r.compute('dot',dotRows,bundled.dot).active.length,3);
// A non-exclusive GitHub main copy cannot replace the exclusive bundled Grok list.
(async()=>{
 const files={dot:JSON.stringify({chief:'dot',active:[],backlog:[]}),grok:JSON.stringify({chief:'grok',active:legacy.map(x=>({task_id:x.task_id})),backlog:[]}),astra:JSON.stringify({chief:'astra',active:[],backlog:[]})};
 const f=async u=>{const seat=/chief-backlog\/(\w+)\.json/.exec(String(u))[1];return {status:200,ok:true,text:async()=>files[seat]};};
 const res=await r.refresh({fetch:f});assert.equal(res.ok,true);
 assert.equal(r._state.orders.grok.exclusive,true);assert.deepEqual(r._state.orders.grok.ids,want);
 assert.deepEqual(r._state.orders.dot.ids,[]);
 console.log('Chief of Grok exclusive list tests passed');
})().catch(e=>{console.error(e);process.exit(1);});
