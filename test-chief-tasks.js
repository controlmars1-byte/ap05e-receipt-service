'use strict';
const assert=require('node:assert/strict');
const t=require('./chiefTasks');
const env={CHIEF_TASK_FEED_ENABLED:'true',CHIEF_TASK_SYNC_TOKEN_ASTRA:'a'.repeat(40),CHIEF_TASK_SYNC_TOKEN_DOT:'d'.repeat(40),CHIEF_TASK_SYNC_TOKEN_GROK:'g'.repeat(40),TOKEN_ASTRA:'w'.repeat(40)};
const h=k=>({authorization:'Bearer '+k});
assert.equal(t.configured({}),false);
assert.equal(t.configured({...env,CHIEF_TASK_SYNC_TOKEN_ASTRA:env.TOKEN_ASTRA}),false);
assert.equal(t.configured({...env,CHIEF_TASK_SYNC_TOKEN_DOT:env.CHIEF_TASK_SYNC_TOKEN_ASTRA}),false);
assert.equal(t.configured(env),true);
assert.equal(t.configured({...env,CHIEF_TASK_SYNC_TOKEN_DOT:'short'}),false);
// No owner key exists any more: sync tokens authorize only their own seat; nothing authorizes a null (owner) seat.
assert.equal(t.authorize({},env,'astra'),false);
assert.equal(t.authorize(h(env.TOKEN_ASTRA),env,'astra'),false);
assert.equal(t.authorize(h(env.CHIEF_TASK_SYNC_TOKEN_ASTRA),env,null),false);
assert.equal(t.authorize(h(env.CHIEF_TASK_SYNC_TOKEN_ASTRA),env,'dot'),false);
assert.equal(t.authorize(h(env.CHIEF_TASK_SYNC_TOKEN_ASTRA),env,'astra'),true);
const b={id:'COS-021',ask:'Fictional test only',status:'queued',revision:1,drive_saved:true};
assert.equal(t.validate({...b,id:'COS-020'}),null);
assert.equal(t.validate({...b,id:'COS-0021'}),null);
assert.equal(t.validate({...b,drive_saved:false}),null);
assert.equal(t.validate({...b,status:'unknown'}),null);
assert.equal(t.validate(b).id,'COS-021');
const rows=t.view([{id:'COS-022',ask:'Example A',status:'active'},{id:'COS-021',ask:'Example B',status:'queued'}],'COS-021');
assert.equal(rows[0].display_status,'active');
assert.equal(rows[1].display_status,'next');
assert.equal(rows[1].slot,2);
async function run(){
 const map=new Map();let version=0;
 const tx=fn=>fn({query:async(q,p=[])=>{
  if(q.startsWith('SELECT version'))return {rows:[{version:String(version)}]};
  if(q.startsWith('SELECT seat,ask'))return {rows:map.has(p[0])?[map.get(p[0])]:[]};
  if(q.startsWith('SELECT id FROM chief_private_tasks WHERE seat=$1 AND status='))return {rows:[...map].filter(([id,r])=>r.seat===p[0]&&r.status==='active'&&id!==p[1]).map(([id])=>({id}))};
  if(q.startsWith('INSERT INTO chief_private_tasks')){map.set(p[0],{seat:p[1],ask:p[2],status:p[3],revision:p[4]});return {rows:[]};}
  if(q.startsWith('UPDATE chief_private_cursor'))return {rows:[{version:String(++version)}]};
  throw Error('unexpected query');
 }});
 let r=await t.save(tx,'astra',t.validate(b));assert.equal(r.status,200);
 r=await t.save(tx,'astra',t.validate(b));assert.equal(r.body.duplicate,true);
 assert.equal(version,1);
 r=await t.save(tx,'dot',t.validate(b));assert.equal(r.status,409);
 r=await t.save(tx,'astra',t.validate({...b,status:'active',revision:2}));assert.equal(r.status,200);
 r=await t.save(tx,'astra',t.validate({...b,id:'COS-022',status:'active'}));assert.equal(r.status,409);
 r=await t.save(tx,'astra',t.validate(b));assert.equal(r.status,409);
 assert.equal(map.size,1);assert.equal(version,2);
 const snapTx=fn=>fn({query:async(q)=>{
  if(q.startsWith('SELECT version'))return {rows:[{version:'7'}]};
  return {rows:[]};
 }});
 const call=async(e,method,p,header,after)=>{let result;const res={destroyed:false};
  await t.route({req:{method,headers:header},res,p,url:{searchParams:{get:k=>k==='after'?after:(k==='chief'?null:null)}},pool:{query:async()=>({rows:[{version:'7'}]})},tx:snapTx,send:(_,status,body)=>{result={status,body}},readJson:async()=>({}),ready:true,env:e});return result;};
 // Reads are public: 200 with no key whenever the feed flag is on; 503 when it is off.
 let o=await call(env,'GET','/hub/chief-tasks',{});
 assert.equal(o.status,200);assert.equal(o.body.ok,true);assert.ok(o.body.queues);
 o=await call(env,'GET','/hub/chief-tasks/changes',{},'1');
 assert.equal(o.status,200);assert.match(o.body.version,/^[0-9]{1,20}$/);
 o=await call({CHIEF_TASK_FEED_ENABLED:'true'},'GET','/hub/chief-tasks',{});
 assert.equal(o.status,200);
 o=await call({},'GET','/hub/chief-tasks',{});
 assert.equal(o.status,503);
 // Writes (sync) still need their seat token.
 o=await call(env,'POST','/hub/chief-tasks/sync',{});
 assert.equal(o.status,401);
 console.log('Private Chief feed tests passed');
}
module.exports=run();
