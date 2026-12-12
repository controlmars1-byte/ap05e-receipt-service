'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const {read,HEADERS}=require('./stateVisibility');
const publicUrl=new URL('http://test/hub/state'), ownerUrl=new URL('http://test/hub/state?view=owner');
const fake='Owner-fictional-key-not-real-00000000000';
const privateRow={task_id:'FAKE-1',title:'Fictional private task',assigned_to:'FICTIONAL',clock_events:['fixture'],heartbeats:['fixture']};
function fixture(overrides={}){
  const calls=[];
  const opts={
    authorizeOwner:req=>req.headers.authorization==='Bearer '+fake?'ok':'denied',
    health:{configured:true,connected:true,migrated:true,error:'internal fixture'},
    readCounts:async()=>{calls.push('counts');return [{status:'open',n:2},{status:'completed',n:1},{status:'not a known status',n:8}];},
    readDetails:async()=>{calls.push('details');return {tasks:[privateRow]};}, ...overrides
  };
  return {opts,calls};
}
test('signed-out and authenticated requests without an explicit owner view get only health and counts',async()=>{
  const {opts,calls}=fixture();
  for(const headers of [{},{authorization:'Bearer '+fake}]){
    const {code,body}=await read({headers},publicUrl,opts);
    assert.equal(code,200);
    assert.deepEqual(Object.keys(body).sort(),['counts','db','hub','ok','visibility']);
    assert.deepEqual(Object.keys(body.db).sort(),['configured','connected','migrated']);
    assert.equal(body.hub,null);
    assert.equal(body.counts.open,2);
    assert(!JSON.stringify(body).includes('Fictional private task'));
    assert(!JSON.stringify(body).includes('internal fixture'));
    assert(!Object.hasOwn(body.counts,'not a known status'));
  }
  assert.deepEqual(calls,['counts','counts']);
});
test('owner view denies signed-out, bogus, and worker credentials before any task read',async()=>{
  const {opts,calls}=fixture();
  for(const headers of [{},{authorization:'Bearer wrong'},{authorization:'Bearer worker-fixture'}]){
    assert.deepEqual(await read({headers},ownerUrl,opts),{code:401,body:{ok:false,error:'unauthorized'}});
  }
  assert.deepEqual(calls,[]);
});
test('validated owner sees details and response must not be cached',async()=>{
  const {opts,calls}=fixture();
  const {code,body}=await read({headers:{authorization:'Bearer '+fake}},ownerUrl,opts);
  assert.equal(code,200);
  assert.equal(body.visibility,'owner');
  assert.deepEqual(body.hub.tasks,[privateRow]);
  assert.deepEqual(calls,['details']);
  assert.match(HEADERS['Cache-Control'],/no-store/);
  assert.equal(HEADERS.Vary,'Authorization');
});
test('unconfigured owner and disconnected database fail closed',async()=>{
  const x=fixture({authorizeOwner:()=> 'unconfigured'});
  assert.equal((await read({headers:{authorization:'Bearer '+fake}},ownerUrl,x.opts)).code,401);
  assert.deepEqual(x.calls,[]);
  const {opts,calls}=fixture({health:{connected:false,error:'fixture'}});
  const anon=await read({headers:{}},publicUrl,opts);
  assert.equal(anon.body.db.connected,false);
  assert.equal(anon.body.counts.open,0);
  assert.equal((await read({headers:{authorization:'Bearer '+fake}},ownerUrl,opts)).code,503);
  assert.deepEqual(calls,[]);
});
