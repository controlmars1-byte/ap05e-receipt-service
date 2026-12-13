'use strict';
// Owner Instruction #76: completed tasks leave slots 1-20 and land in completed.<seat> (Page 2 archive) for all three chiefs.
const assert=require('node:assert/strict');
const fs=require('fs');
const r=require('./rollingQueue');
const ct=require('./chiefTasks');
const LABEL='completed request, chief of staff requests';
const LANE={dot:'DOT_CHIEF',grok:'MASTER_GROK',astra:'ASTRA'};
const mk=(lane,n,p)=>Array.from({length:n},(_,i)=>({task_id:p+String(i+1).padStart(2,'0'),title:'Task '+(i+1),status:'open',assigned_to:lane}));

// 1) Pure compute: file-completed and hub-completed tasks leave queues and appear in completed, for every seat and both list modes.
for(const seat of Object.keys(LANE)){
  for(const exclusive of [false,true]){
    const lane=LANE[seat],p=seat.toUpperCase()+'-';
    const rows=mk(lane,22,p);
    const doc={chief:seat,exclusive,active:rows.map(x=>({task_id:x.task_id,title:x.title,status:x.task_id===p+'03'?'done':x.task_id===p+'04'?'complete':x.task_id===p+'05'?'completed':'open',completed_at:x.task_id===p+'05'?'2026-12-13T17:50:00+11:00':undefined})),backlog:[]};
    const order=r.parseOrderFile(JSON.stringify(doc),seat);
    // hub_tasks completion of slot task 01 (row is no longer open, shows only in the completed rows)
    const openRows=rows.filter(x=>x.task_id!==p+'01');
    const done=[{task_id:p+'01',title:'Task 1',status:'completed',assigned_to:lane,completed_at:new Date('2026-12-13T18:00:00+11:00')}];
    const q=r.compute(seat,openRows,order,new Set(rows.map(x=>x.task_id)),done);
    const ids=q.active.map(x=>x.task_id).concat(q.backlog.map(x=>x.task_id));
    for(const gone of ['01','03','04','05'])assert.ok(!ids.includes(p+gone),seat+' exclusive='+exclusive+': '+gone+' must leave slots 1-20 / backlog');
    assert.ok(q.active.length<=20);
    assert.deepEqual(q.completed.map(x=>x.task_id).sort(),[p+'01',p+'03',p+'04',p+'05']);
    assert.equal(q.completed[0].task_id,p+'01','newest completion first');
    for(const c of q.completed){assert.equal(c.seat,seat);assert.equal(c.status,'completed');assert.equal(c.display_status,'completed');assert.ok(c.title&&c.task_id&&c.ask);}
    assert.ok(q.completed.find(x=>x.task_id===p+'05').completed_at);
  }
}
// 2) Exclusive seat never archives hub rows of tasks its file does not list (no leak of historic lane tasks); non-exclusive does.
const exOrder=r.parseOrderFile(JSON.stringify({chief:'dot',exclusive:true,active:[{task_id:'X-1',title:'x',status:'open'}],backlog:[]}),'dot');
assert.equal(r.compute('dot',[],exOrder,undefined,[{task_id:'OLD-1',title:'old',status:'completed',assigned_to:'DOT_CHIEF'}]).completed.length,0);
assert.equal(r.compute('astra',[],null,undefined,[{task_id:'OLD-1',title:'old',status:'completed',assigned_to:'ASTRA'}]).completed.length,1);

// 3) Chief of Dots slot 1 (bundled board) is intact: 1 active slot, 0 overflow, no completed entries.
const b=r.loadBundled();
const dq=r.compute('dot',[],b.dot,undefined,[]);
assert.equal(dq.active.length,1);assert.equal(dq.backlogCount,0);assert.equal(dq.active[0].title,'Bring Dot 1, Dot 2, and Dot 3 online. Assign jobs to complete the NBA LOL game.');
assert.equal(dq.active[0].slot,1);assert.equal(dq.completed.length,0);

// 4) Snapshot integration: /hub/chief-tasks payload has completed.dot/grok/astra, and queues exclude completed tasks.
async function snap(){
  r._setOrders({dot:r.parseOrderFile(JSON.stringify({chief:'dot',exclusive:true,active:[{task_id:'D1',title:'dot one',status:'completed'},{task_id:'D2',title:'dot two',status:'open'}],backlog:[]}),'dot'),
    grok:r.parseOrderFile(JSON.stringify({chief:'grok',exclusive:true,active:[{task_id:'G1',title:'grok one',status:'done'},{task_id:'G2',title:'grok two',status:'open'}],backlog:[]}),'grok'),
    astra:r.parseOrderFile(JSON.stringify({chief:'astra',active:[{task_id:'A1',title:'astra one',status:'complete'},{task_id:'A2',title:'astra two',status:'open'}],backlog:[]}),'astra')});
  r._state.refreshedAt=Date.now();
  const tx=fn=>fn({query:async(sql,p)=>{
    if(/FROM chief_private_cursor/.test(sql))return {rows:[{version:'1'}]};
    if(/FROM hub_tasks/.test(sql)&&/status IN \('completed'/.test(sql))return {rows:[{task_id:'HA9',title:'astra hub done',status:'completed',assigned_to:'ASTRA',completed_at:new Date('2026-12-13T18:05:00+11:00')}]};
    if(/FROM hub_tasks/.test(sql)&&/count\(\*\)/.test(sql))return {rows:[{n:'0',m:'0',s:''}]};
    if(/FROM hub_tasks WHERE assigned_to/.test(sql)&&/status IN \('open'/.test(sql))return {rows:[{task_id:'HA2',title:'hub open astra',status:'open',assigned_to:'ASTRA',created_at:new Date('2026-01-01')}]};
    return {rows:[]};
  }});
  return ct.snapshot(tx);
}
(async()=>{
  const s=await snap();
  for(const seat of ['dot','grok','astra'])assert.ok(Array.isArray(s.completed[seat]),'completed.'+seat);
  assert.deepEqual(s.queues.dot.map(x=>x.task_id),['D2']);assert.deepEqual(s.completed.dot.map(x=>x.task_id),['D1']);
  assert.deepEqual(s.queues.grok.map(x=>x.task_id),['G2']);assert.deepEqual(s.completed.grok.map(x=>x.task_id),['G1']);
  assert.ok(!s.queues.astra.some(x=>x.task_id==='A1'));assert.deepEqual(s.completed.astra.map(x=>x.task_id).sort(),['A1','HA9']);
  // 5) Dashboard: exact renamed label + green completed styling + live wiring; old label gone.
  const html=fs.readFileSync(__dirname+'/dashboard.html','utf8');
  assert.ok(html.includes(LABEL),'renamed label present');
  assert.ok(!/Chief of Staff Requests\s*<span/.test(html),'old label removed');
  assert.match(html,/#completed-archive \.completed-entry\{[^}]*color:#4ade80[^}]*\}/);
  assert.match(html,/#completed-archive \.completed-entry\{[^}]*border:1\.5px solid #22c55e[^}]*background:rgba\(34,197,94/);
  assert.match(html,/\.completed-check\{[^}]*background:#22c55e/);
  assert.match(html,/applyChiefCompleted\(data\.completed\)/);
  assert.match(html,/id="completed-archive"/);
  for(const seat of ['dot','grok','astra'])assert.ok(html.includes("['"+seat+"',"),'archive renders seat '+seat);
  console.log('Completed archive (Owner Instruction #76) tests passed');
})().catch(e=>{console.error(e);process.exit(1);});
