'use strict';
process.env.AUTOPILOT_REPO_FILE='/tmp/nps-test-autopilot-'+process.pid+'.json';process.env.AUTOPILOT_PATH='/tmp/nps-test-autopilot-box-'+process.pid+'.json';process.env.AUTOPILOT_NO_GITHUB='1'; // tests never touch the real watchdog file
// Owner Instructions #76/#77: completed tasks leave slots 1-20 and are routed into Chief Dot's completed section (completed.dot, tagged with the source chief);
// 10 visible at a time, laid out 5 left / 5 right on Page 2; box label is exactly "Completed Request".
const assert=require('node:assert/strict');
const fs=require('fs');
const r=require('./rollingQueue');
const ct=require('./chiefTasks');
const LABEL='Completed Request';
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
  for(const seat of ['dot','grok','astra'])assert.ok(Array.isArray(s.completed[seat]),'completed.'+seat+' key exists');
  // queues exclude completed; every completed task from all three chiefs is routed into completed.dot with its source chief tag
  assert.deepEqual(s.queues.dot.map(x=>x.task_id),['D2']);assert.deepEqual(s.queues.grok.map(x=>x.task_id),['G2']);
  assert.ok(!s.queues.astra.some(x=>x.task_id==='A1'));assert.ok(!s.queues.astra.some(x=>x.task_id==='HA9'));
  assert.deepEqual(s.completed.dot.map(x=>x.task_id).sort(),['A1','D1','G1','HA9']);
  assert.deepEqual(s.completed.grok,[]);assert.deepEqual(s.completed.astra,[]);
  const by=Object.fromEntries(s.completed.dot.map(x=>[x.task_id,x]));
  assert.equal(by.D1.source_seat,'dot');assert.equal(by.D1.chief_label,'Chief of Dots');
  assert.equal(by.G1.source_seat,'grok');assert.equal(by.G1.chief_label,'Chief of Grok');
  assert.equal(by.A1.source_seat,'astra');assert.equal(by.A1.chief_label,'Chief of ChatGPT');
  assert.equal(by.HA9.source_seat,'astra');
  for(const x of s.completed.dot){assert.equal(x.routed_to,'dot');assert.equal(x.status,'completed');}
  assert.equal(s.completed.dot[0].task_id,'HA9','newest completion first');
  assert.deepEqual(s.completed_view,{routed_to:'dot',visible:10,per_side:5,total:4,overflow:0,by_source:{dot:1,grok:1,astra:2,claude:0}});
  // 10 visible cap: 14 completed across the chiefs -> 14 in completed.dot, exactly slots 1-10 visible, overflow 4
  const many=(seat,n,day)=>Array.from({length:n},(_,i)=>({id:seat+i,task_id:seat+i,title:seat+' '+i,seat,completed_at:'2026-12-'+day+'T0'+i+':00:00+11:00'}));
  const rt=r.routeCompleted({dot:many('dot',5,'10'),grok:many('grok',5,'11'),astra:many('astra',4,'12')});
  assert.equal(rt.dot.length,10);assert.equal(rt.total,10);assert.deepEqual(rt.bySource,{dot:1,grok:5,astra:4,claude:0}); // Page 2 hard cap 10: oldest 4 permanently removed
  assert.equal(rt.dot.filter(x=>x.visible).length,10);assert.deepEqual(rt.dot.filter(x=>x.visible).map(x=>x.slot),[1,2,3,4,5,6,7,8,9,10]);
  assert.ok(rt.dot.slice(10).every(x=>!x.visible&&x.slot===null));assert.equal(rt.dot[0].source_seat,'astra','newest first');
  assert.equal(r.COMPLETED_VISIBLE,10);assert.equal(r.COMPLETED_PER_SIDE,5);
  // Dashboard: exact label, old wording gone, 10 visible 5+5 two-column grid, green styling, live wiring.
  const html=fs.readFileSync(__dirname+'/dashboard.html','utf8');
  assert.match(html,/<h2 id="completed-archive-title"[^>]*>Completed Request<\/h2>/,'label is exactly Completed Request');
  assert.ok(!/chief of staff requests/i.test(html),'no "chief of staff requests" wording left');
  assert.ok(!/<h2[^>]*>\s*Chief of Staff Requests/i.test(html));
  const titleTag=/<h2 id="completed-archive-title"[^>]*>/.exec(html)[0];assert.match(titleTag,/text-transform:none/);
  assert.match(html,/#completed-archive \.completed-entry\{[^}]*color:#4ade80[^}]*\}/);
  assert.match(html,/#completed-archive \.completed-entry\{[^}]*border:1\.5px solid #22c55e[^}]*background:rgba\(34,197,94/);
  assert.match(html,/\.completed-check\{[^}]*background:#22c55e/);
  assert.match(html,/#completed-archive \.completed-grid\{[^}]*grid-template-columns:repeat\(2,minmax\(0,1fr\)\)[^}]*grid-template-rows:repeat\(5,auto\)[^}]*grid-auto-flow:column/,'2 columns x 5 rows, column-major: slots 1-5 left, 6-10 right');
  assert.match(html,/var VISIBLE=10,PER_SIDE=5;/);
  assert.match(html,/applyChiefCompleted\(data\.completed\)/);
  assert.match(html,/id="completed-archive"/);
  assert.match(html,/Chief Dot completed section/);
  assert.ok(!/completed-overflow/.test(html.replace(/#completed-archive .completed-overflow[^}]*}/,'')));
  // Render the archive script against a stub DOM: 14 completed -> 10 cells in the grid (5 per column by CSS), tagged, green entries, 4 overflow; fewer -> placeholders.
  const m=/<script id="completed-archive-live">([\s\S]*?)<\/script>/.exec(html);
  const mkEl=tag=>({tag,children:[],attrs:{},className:'',_t:'',set textContent(v){this._t=v;if(v==='')this.children=[];},get textContent(){return this._t;},appendChild(c){this.children.push(c);return c;},setAttribute(k,v){this.attrs[k]=v;}});
  const box=mkEl('div'),cnt=mkEl('span');
  global.document={createElement:mkEl,createTextNode:v=>({text:v}),getElementById:i=>i==='completed-archive'?box:i==='astra-ask-count'?cnt:null};global.window={};
  new Function(m[1])();
  window.applyChiefCompleted({dot:rt.dot,grok:[],astra:[]});
  let sec=box.children[0],grid=sec.children[1];
  assert.equal(grid.children.length,10);assert.ok(grid.children.every(c=>c.className==='completed-entry'));
  assert.equal(sec.children.length,2,'no overflow badge');assert.equal(cnt._t,'(10 completed)');
  assert.deepEqual([...new Set(grid.children.map(c=>c.attrs['data-source-seat']))].sort(),['astra','dot','grok']);
  window.applyChiefCompleted({dot:rt.dot.slice(0,3)});
  grid=box.children[0].children[1];assert.equal(grid.children.length,10);
  assert.equal(grid.children.filter(c=>c.className==='completed-entry').length,3);assert.equal(grid.children.filter(c=>c.className==='completed-slot-empty').length,7);
  assert.equal(box.children[0].children.length,2,'no overflow note under 10');
  console.log('Completed archive (Owner Instructions #76/#77) tests passed');
})().catch(e=>{console.error(e);process.exit(1);});
