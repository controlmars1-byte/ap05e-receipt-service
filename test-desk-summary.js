'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {project,readOwnerDesk,readSnapshot}=require('./deskSummary.js');
const now=Date.parse('2026-12-25T10:00:00Z'),at=n=>new Date(now+n*1000).toISOString();
function fixture(){const result={connected:true,observedAt:at(0),sourceVersion:'a'.repeat(40),heartbeats:[
 {agent:'DOT_TWO',last_persisted_at:at(-20),last_task_id:'TASK-1',token:'PRIVATE_MARKER'},
 {agent:'DOT_CHIEF',last_persisted_at:at(-90),last_task_id:'TASK-2'},
 {agent:'DOT_THREE',last_persisted_at:at(-70),last_task_id:'TASK-3'},
 {agent:'GEMINI',last_persisted_at:at(12),last_task_id:'TASK-4'},
 {agent:'GROK_BUILD',last_persisted_at:at(-10),last_task_id:'TASK-5'},
 {agent:'MASTER_GROK',last_persisted_at:at(-10),last_task_id:'TASK-6'},
 {agent:'GROK_AGENT_3',last_persisted_at:at(-10),last_task_id:'TASK-7'}],
 controls:['DOT_TWO','DOT_CHIEF','DOT_THREE','GEMINI','GROK_BUILD','MASTER_GROK','GROK_AGENT_3'].map(agent=>({agent,paused:agent==='GROK_AGENT_3',sleeping:agent==='MASTER_GROK'})),
 tasks:[...['DOT_TWO','DOT_CHIEF','DOT_THREE','GEMINI','GROK_BUILD','MASTER_GROK','GROK_AGENT_3'].map((agent,i)=>({task_id:'TASK-'+(i+1),status:'claimed',claimed_by:agent,assigned_to:agent,lease_expires_at:at(i===4?-1:30),claimed_at:at(-120),claim_generation:1,title:'PRIVATE_MARKER',note:'PRIVATE_MARKER',updated_at:at(-5)})),{task_id:'OUTSIDE',status:'open',assigned_to:'OUTSIDE_AGENT',title:'PRIVATE_MARKER'}],
 counts:{open:140,completed:6,blocked:1,parked:2},progress:[{agent:'DOT_TWO',progress_pct:100,updated_at:at(-10)}]};result.claims=result.tasks.filter(t=>t.status==='claimed');result.blockedAgents=[];return result;}
const lane=(p,id)=>p.lanes.find(l=>l.agentId===id);
test('only owner can read; denied/unconfigured/POST never execute readSnapshot and disclose no details',async()=>{
 let calls=0;const readSnapshot=async()=>{calls++;return fixture();};
 for(const gate of ['denied','unconfigured']){const result=await readOwnerDesk({method:'GET'},{authorizeOwner:()=>gate,readSnapshot});assert.equal(result.status,gate==='unconfigured'?503:401);assert.equal(result.body.lanes,undefined);assert.equal(result.body.counts,undefined);assert.equal(result.headers['Cache-Control'],'no-store, private');}
 const post=await readOwnerDesk({method:'POST'},{authorizeOwner:()=> 'ok',readSnapshot});assert.equal(post.status,405);assert.equal(calls,0);
});
test('owner response has only 8 known lanes, bounded safe rows and explicit unknown metrics',async()=>{
 const result=await readOwnerDesk({method:'GET'},{authorizeOwner:()=> 'ok',readSnapshot:async()=>fixture()});
 assert.equal(result.status,200);assert.equal(result.body.lanes.length,8);
 assert.equal(result.body.additionalChiefs.length,1);assert.equal(result.body.additionalChiefs[0].agentId,'ASTRA');assert.equal(result.body.additionalChiefs[0].state,'unknown');
 assert.doesNotMatch(JSON.stringify(result.body),/PRIVATE_MARKER|OUTSIDE|token|title|note/);
 assert.equal(lane(result.body,'DOT_TWO').progressPct,null);assert.equal(lane(result.body,'DOT_TWO').usage,null);
 assert.equal(result.body.counts.dead_letter,null);
});
test('fresh valid matching claims only produce working; expired, stale, future, sleeping, paused are not working',()=>{
 const p=project(fixture(),now);
 assert.equal(lane(p,'DOT_TWO').state,'working');assert.equal(lane(p,'DOT_CHIEF').state,'working');
 assert.equal(lane(p,'DOT_THREE').state,'stale');assert.equal(lane(p,'DOT_THREE').taskId,null);
 assert.equal(lane(p,'GEMINI').state,'unknown');assert.equal(lane(p,'GEMINI').lastHeartbeatAt,null);
 assert.equal(lane(p,'GROK_BUILD').state,'checked_in');assert.equal(lane(p,'GROK_BUILD').taskId,null);
 assert.equal(lane(p,'MASTER_GROK').state,'sleeping');assert.equal(lane(p,'GROK_AGENT_3').state,'paused');
 assert.equal(lane(p,'DOT_TWO_THREE').state,'unknown');
});
test('blocked lane overrides fresh matching claim; malformed IDs and mismatches never count as working',()=>{
 const f=fixture();f.tasks.push({task_id:'BLOCK-1',status:'blocked',assigned_to:'DOT_TWO'}); f.blockedAgents.push('DOT_TWO');
 f.heartbeats[1].last_task_id='NOT-SAME';
 f.tasks.push({task_id:'<script>',status:'open',assigned_to:'DOT_TWO'});
 const p=project(f,now);
 assert.equal(lane(p,'DOT_TWO').state,'blocked');assert.equal(lane(p,'DOT_TWO').taskId,null);
 assert.equal(lane(p,'DOT_CHIEF').state,'checked_in');
 assert.ok(!p.taskRows.some(r=>r.taskId.includes('<')));
});
test('database failure or disconnect fails closed and suppresses exception text',async()=>{
 for(const readSnapshot of [async()=>{throw Error('PRIVATE_MARKER')},async()=>({connected:false})]){
  const r=await readOwnerDesk({method:'GET'},{authorizeOwner:()=> 'ok',readSnapshot});
  assert.equal(r.status,503);assert.deepEqual(r.body,{ok:false,error:'unavailable'});
 }
});

test('claim must be from current generation after claim timestamp; task list truncation cannot craft working state',()=>{
 const f=fixture();
 f.claims[0].claimed_at=at(-5); // persisted heartbeat predates this generation
 f.claims[1].claim_generation=0;
 f.tasks.unshift(...Array.from({length:201},(_,i)=>({task_id:'OTHER-'+i,status:'open',assigned_to:'DOT_TWO'})));
 const p=project(f,now);assert.equal(lane(p,'DOT_TWO').state,'checked_in');assert.equal(lane(p,'DOT_CHIEF').state,'checked_in');
 assert.equal(p.taskRows.length,200);
});
test('reader executes only bounded allowlisted SELECTs inside one read-only transaction, rolls back and releases on failure',async()=>{
 const queries=[];let releases=0;
 const db={connect:async()=>({query:async(sql,params)=>{
  queries.push({sql,params});
  if(sql.startsWith('SELECT now()'))return {rows:[{observed_at:new Date(now)}]};
  if(sql.includes('COUNT(*)'))return {rows:[{status:'open',n:5}]};
  return {rows:[]};
 },release:()=>{releases++}})};
 const snap=await readSnapshot(db,'a'.repeat(40));
 assert.equal(snap.counts.open,5);assert.equal(snap.counts.completed,0);assert.equal(snap.controls.length,8);
 assert.equal(snap.controls[0].paused,false);assert.equal(snap.observedAt.getTime(),now);
 const p=project(snap,now);assert.equal(p.lanes.length,8);assert.equal(p.lanes[0].state,'unknown');
 assert.equal(queries[0].sql,'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
 assert.equal(queries.at(-1).sql,'COMMIT');assert.equal(releases,1);
 for(const {sql} of queries.slice(1,-1)){assert.match(sql,/^SELECT /);assert.doesNotMatch(sql,/title|note|payload|secret|SELECT \*/i);assert.doesNotMatch(sql,/\b(UPDATE|INSERT|DELETE|ALTER|DROP)\b/i);}
 assert.match(queries.find(q=>q.sql.includes('ORDER BY priority')).sql,/LIMIT 200/);
 assert.match(queries.find(q=>q.sql.includes('JOIN hub_heartbeats')).sql,/h.last_persisted_at>=t.claimed_at/);
 const failing=[];const broken={connect:async()=>({query:async sql=>{failing.push(sql);if(sql.startsWith('SELECT'))throw Error('test');return {rows:[]};},release:()=>{releases++}})};
 await assert.rejects(()=>readSnapshot(broken,null));assert.equal(failing.at(-1),'ROLLBACK');assert.equal(releases,2);
});
test('real server routes guest, worker, invalid and query credentials fail closed without CORS or database reliance', async()=>{
 const {server}=require('./server');const crypto=require('node:crypto');const env=process.env;const old=[env.CHIEF_TASK_OWNER_TOKEN,env.TOKEN_DOT_CHIEF];
 const owner=crypto.randomBytes(32).toString('hex'),worker=crypto.randomBytes(32).toString('hex');
 try{
  env.CHIEF_TASK_OWNER_TOKEN=owner;env.TOKEN_DOT_CHIEF=worker;
  await new Promise(res=>server.listen(0,'127.0.0.1',res));
  const base='http://127.0.0.1:'+server.address().port+'/hub/desk-summary';
  for(const [method,key] of [['GET',null],['GET',worker],['GET','invalid'],['OPTIONS',null],['POST',null]]){
   const r=await fetch(base,{method,headers:key?{Authorization:'Bearer '+key}:{}});
   assert.equal(r.status,401);assert.equal(r.headers.get('Access-Control-Allow-Origin'),null);
   assert.match(r.headers.get('Cache-Control'),/private/);assert.equal((await r.json()).lanes,undefined);
  }
  const noDb=await fetch(base,{headers:{Authorization:'Bearer '+owner}});
  assert.equal(noDb.status,503);assert.deepEqual(await noDb.json(),{ok:false,error:'unavailable'});
  const query=await fetch(base+'?token=synthetic-invalid');assert.equal(query.status,401);
  const post=await fetch(base,{method:'POST',headers:{Authorization:'Bearer '+owner}});assert.equal(post.status,405);
  env.CHIEF_TASK_OWNER_TOKEN=worker;const collision=await fetch(base,{headers:{Authorization:'Bearer '+worker}});assert.equal(collision.status,503);
 }finally{
  if(server.listening){server.closeAllConnections?.();await new Promise(res=>server.close(res));}
  for(const [i,key] of ['CHIEF_TASK_OWNER_TOKEN','TOKEN_DOT_CHIEF'].entries())if(old[i]===undefined)delete env[key];else env[key]=old[i];
 }
});

test('canonical display lanes are exact and independent of hook positions; ASTRA never aliases DOT_CHIEF',()=>{
 const hub=require('./hub');
 const p=project(fixture(),now);
 assert.deepEqual(p.lanes.map(r=>[r.agentId,r.laneNumber,r.hookPosition]),[
  ['DOT_CHIEF',1,1],['DOT_TWO',2,2],['DOT_TWO_THREE',2.3,3],['DOT_THREE',3,4],['GEMINI',4,5],['MASTER_GROK',5,6],['GROK_BUILD',7,7],['GROK_AGENT_3',8,8]]);
 for(const r of p.lanes) {
  assert.equal(r.laneLabel,hub.LANES[r.agentId]);
  assert.equal(r.hookPosition,hub.HOOK_LANES.find(h=>h.agent===r.agentId).lane);
  assert.equal(r.classicDisplaySlot,r.agentId==='DOT_CHIEF'?null:r.hookPosition);
 }
 const f=fixture();
 f.heartbeats=f.heartbeats.filter(h=>h.agent!=='DOT_CHIEF');
 f.heartbeats.push({agent:'ASTRA',last_persisted_at:at(-10),last_task_id:'ASTRA-ONLY'});
 f.controls.push({agent:'ASTRA',paused:false,sleeping:false});
 f.claims.push({task_id:'ASTRA-ONLY',status:'claimed',claimed_by:'ASTRA',claimed_at:at(-30),lease_expires_at:at(30),claim_generation:1});
 const separate=project(f,now);
 assert.equal(lane(separate,'DOT_CHIEF').state,'unknown');
 assert.equal(lane(separate,'DOT_CHIEF').lastHeartbeatAt,null);
 const chief=separate.additionalChiefs[0];
 assert.equal(chief.agentId,'ASTRA');assert.equal(chief.laneNumber,null);assert.equal(chief.hookPosition,null);assert.equal(chief.classicDisplaySlot,1);
 const classic=require('node:fs').readFileSync(require.resolve('./dashboard.html'),'utf8');
 const actual=classic.match(/var ORDER=\[(.*?)\];/)[1].match(/'[^']+'/g).map(s=>s.slice(1,-1));
 assert.deepEqual([...separate.lanes,...separate.additionalChiefs].filter(r=>r.classicDisplaySlot!==null).sort((a,b)=>a.classicDisplaySlot-b.classicDisplaySlot).map(r=>r.agentId),actual);
 assert.equal(chief.state,'working');assert.equal(chief.taskId,'ASTRA-ONLY');
 f.controls=f.controls.filter(c=>c.agent!=='ASTRA');
 assert.equal(project(f,now).additionalChiefs[0].state,'unknown');
});
