'use strict';
const assert=require('node:assert/strict');
const t=require('./chiefTasks');
const env={CHIEF_TASK_FEED_ENABLED:'true',CHIEF_TASK_OWNER_TOKEN:'o'.repeat(40),CHIEF_TASK_SYNC_TOKEN_ASTRA:'a'.repeat(40),CHIEF_TASK_SYNC_TOKEN_DOT:'d'.repeat(40),CHIEF_TASK_SYNC_TOKEN_GROK:'g'.repeat(40),TOKEN_ASTRA:'w'.repeat(40)};
const h=k=>({authorization:'Bearer '+k});
assert.equal(t.configured({}),false);
assert.equal(t.configured({...env,CHIEF_TASK_OWNER_TOKEN:env.TOKEN_ASTRA}),false);
assert.equal(t.configured({...env,CHIEF_TASK_SYNC_TOKEN_DOT:env.CHIEF_TASK_SYNC_TOKEN_ASTRA}),false);
assert.equal(t.configured(env),true);
// Owner key minimum is 4 chars; sync tokens still require 32.
assert.equal(t.configured({...env,CHIEF_TASK_OWNER_TOKEN:'ab1C'}),true);
assert.equal(t.configured({...env,CHIEF_TASK_OWNER_TOKEN:'ab1'}),false);
assert.equal(t.configured({...env,CHIEF_TASK_SYNC_TOKEN_DOT:'short'}),false);
assert.equal(t.authorize(h('ab1C'),{...env,CHIEF_TASK_OWNER_TOKEN:'ab1C'},null),true);
assert.equal(t.authorize(h('ab1D'),{...env,CHIEF_TASK_OWNER_TOKEN:'ab1C'},null),false);
assert.equal(t.authorize({},env,null),false);
assert.equal(t.authorize(h(env.TOKEN_ASTRA),env,null),false);
assert.equal(t.authorize(h(env.CHIEF_TASK_SYNC_TOKEN_ASTRA),env,null),false);
assert.equal(t.authorize(h(env.CHIEF_TASK_SYNC_TOKEN_ASTRA),env,'dot'),false);
assert.equal(t.authorize(h(env.CHIEF_TASK_SYNC_TOKEN_ASTRA),env,'astra'),true);
assert.equal(t.authorize(h(env.CHIEF_TASK_OWNER_TOKEN),env,null),true);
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
 for(const [e,header,expected] of [[{}, {},503],[env,{},401],[env,h(env.CHIEF_TASK_SYNC_TOKEN_ASTRA),401]]){
  let result;const res={destroyed:false};
  await t.route({req:{method:'GET',headers:header},res,p:'/hub/chief-tasks',url:{searchParams:{get:()=>null}},pool:null,tx:()=>{throw Error('unauthenticated DB access')},send:(_,status,body)=>{result={status,body}},readJson:null,ready:true,env:e});
  assert.equal(result.status,expected);assert.equal('queues'in result.body,false);
 }
 console.log('Private Chief feed tests passed');
}
module.exports=run();
