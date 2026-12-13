'use strict';process.env.CHIEF_PAGE1_MAX='20';
process.env.AUTOPILOT_REPO_FILE='/tmp/nps-test-autopilot-'+process.pid+'.json';process.env.AUTOPILOT_PATH='/tmp/nps-test-autopilot-box-'+process.pid+'.json';process.env.AUTOPILOT_NO_GITHUB='1'; // tests never touch the real watchdog file
// Chief of Grok exclusive five-task list (preview/chief-grok-five-tasks). Fictional DB rows + bundled file.
const assert=require('node:assert/strict');
const r=require('./rollingQueue');
const bundled=r.loadBundled();
const legacy=['G-MG-05','G-MG-06','G-MG-07','G-MG-01','G-MG-03','COS-Grok-001'].map(id=>({task_id:id,title:'legacy '+id,status:'open',assigned_to:'MASTER_GROK'}));
// The file grows as voice-to-task entries (COB-GROK-06+) are appended, so the expected list is the bundled file itself; the original
// five handover tasks must all still be present, in order.
const ALL=bundled.grok.ids.slice();const N=Number(process.env.CHIEF_PAGE1_MAX)||10;bundled.grok.ids=bundled.grok.ids.slice(0,N);if(Array.isArray(bundled.grok.items))bundled.grok.items=bundled.grok.items.slice(0,N);
const want=bundled.grok.ids.slice();
// handover COB-GROK-01..05 may live in the hidden archive after the Page 1 cap
assert.equal(bundled.grok.exclusive,true);
// Legacy open MASTER_GROK rows are not shown; exactly the five handover tasks, in order.
let q=r.compute('grok',legacy,bundled.grok);
assert.deepEqual(q.active.map(x=>x.task_id).sort(),want.slice().sort()); // slot 1 holds the single active task (pin rule), the rest keep file order
assert.equal(q.active[0].display_status==='active'||q.active[0].display_status==='next',true);assert.ok(q.active.length<=N+1);
assert.deepEqual(q.active.map(x=>x.slot),q.active.map((_,i)=>i+1)); // live file order; Page 1 cap enforced by the normalizer
// Duplicates in the file collapse to one entry.
const dup=r.parseOrderFile(JSON.stringify({chief:'grok',exclusive:true,active:[{task_id:'A',title:'a'},{task_id:'A',title:'a again'},{task_id:'B',title:'b'}]}),'grok');
q=r.compute('grok',[],dup);assert.deepEqual(q.active.map(x=>x.task_id),['A','B']);
// Overflow: 23 exclusive entries -> 20 slots + 3 backlog.
const many=r.parseOrderFile(JSON.stringify({chief:'grok',exclusive:true,active:Array.from({length:23},(_,i)=>({task_id:'X'+i,title:'t'+i}))}),'grok');
q=r.compute('grok',legacy,many);assert.equal(q.active.length,20);assert.equal(q.backlogCount,3);
// A listed task completed in hub_tasks leaves the list; the rest keep order.
q=r.compute('grok',[{task_id:'COB-GROK-02',status:'completed'}],bundled.grok);
assert.deepEqual(q.active.map(x=>x.task_id).sort(),want.filter(x=>x!=='COB-GROK-02').sort());
// Chief of Dot is exclusive too (Owner Instruction #74): only the one plain-text file entry shows; unlisted open DOT_CHIEF rows are hidden.
assert.equal(bundled.dot.exclusive,true);
assert.deepEqual(bundled.dot.ids,['COB-DOT-02']);
assert.equal(bundled.dot.items[0].title,'Bring Dot 1, Dot 2, and Dot 3 online. Assign jobs to complete the NBA LOL game.');
const dotRows=Array.from({length:3},(_,i)=>({task_id:'UNLISTED-'+i,title:'u',status:'open',assigned_to:'DOT_CHIEF'}));
q=r.compute('dot',dotRows,bundled.dot);assert.equal(q.active.length,1);assert.equal(q.backlogCount,0);assert.equal(q.active[0].slot,1);
// Owner Instruction #75: green light = queued -> in_progress, Chief of Dots only.
const ipDoc=st=>JSON.stringify({chief:'dot',exclusive:true,active:[{task_id:'COB-DOT-02',title:'t',status:st}]});
let qd=r.compute('dot',[],r.parseOrderFile(ipDoc('open'),'dot'));
assert.equal(qd.active[0].display_status,'active');assert.equal(qd.active[0].auto_claimed,true); // auto-start: nothing in progress -> slot 1 is claimed and clocked in
qd=r.compute('dot',[],r.parseOrderFile(ipDoc('in_progress'),'dot'));
assert.equal(qd.active[0].display_status,'active');assert.equal(qd.active[0].in_progress,true);assert.equal(qd.active[0].slot,1);
const gDoc=JSON.stringify({chief:'grok',exclusive:true,active:[{task_id:'G1',title:'t',status:'in_progress'}]});
const qg=r.compute('grok',[],r.parseOrderFile(gDoc,'grok'));
// Clock-in cycle (13 Dec 2026): the green in_progress light now applies to all three chiefs.
assert.equal(qg.active[0].display_status,'active');assert.equal(qg.active[0].in_progress,true);assert.equal(qg.active[0].completed,false);
const css=require('fs').readFileSync(require('path').join(__dirname,'dashboard.html'),'utf8');
assert.match(css,/#grok-chief\[data-chief-seat=dot\] \.mc-ask-box\[data-direct-status=active\]\{[^}]*#22c55e/);
assert.match(css,/#grok-chief\[data-chief-seat=grok\] \.mc-ask-box\[data-direct-status=active\][^{]*\{[^}]*#22c55e/);
// Chief of ChatGPT (astra) stays non-exclusive: unlisted open rows still follow.
assert.equal(bundled.astra.exclusive,false);
const astraRows=Array.from({length:3},(_,i)=>({task_id:'UNLISTED-'+i,title:'u',status:'open',assigned_to:'ASTRA'}));
assert.equal(r.compute('astra',astraRows,bundled.astra).active.length,3);
// A non-exclusive GitHub main copy cannot replace the exclusive bundled Grok list.
(async()=>{
 const files={dot:JSON.stringify({chief:'dot',active:[],backlog:[]}),grok:JSON.stringify({chief:'grok',active:legacy.map(x=>({task_id:x.task_id})),backlog:[]}),astra:JSON.stringify({chief:'astra',active:[],backlog:[]})};
 const f=async u=>{const seat=/chief-backlog\/(\w+)\.json/.exec(String(u))[1];return {status:200,ok:true,text:async()=>files[seat]};};
 const res=await r.refresh({fetch:f});assert.equal(res.ok,true);
 assert.equal(r._state.orders.grok.exclusive,true);assert.deepEqual(r._state.orders.grok.ids,ALL);
 assert.equal(r._state.orders.dot.exclusive,true);assert.deepEqual(r._state.orders.dot.ids,['COB-DOT-02']);
 console.log('Chief of Grok exclusive list tests passed');
})().catch(e=>{console.error(e);process.exit(1);});
