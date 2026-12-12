'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const {read,HEADERS}=require('./stateVisibility');
const url=new URL('http://test/hub/state');
const row={task_id:'FAKE-1',title:'Fictional task',assigned_to:'FICTIONAL'};
const extras=()=>({db:{configured:true,connected:true,migrated:true},rules:{r:1},ts:'t'});
test('signed-out requests get the full hub with no key (with or without view=owner)',async()=>{
  for(const u of [url,new URL('http://test/hub/state?view=owner')]){
    let calls=0;
    const {code,body}=await read({headers:{}},u,{health:{connected:true},readDetails:async()=>{calls++;return {tasks:[row],agents:[1,2,3,4,5,6,7,8]};},extras});
    assert.equal(code,200);assert.equal(body.ok,true);
    assert.deepEqual(body.hub.tasks,[row]);assert.equal(body.hub.agents.length,8);
    assert.deepEqual(Object.keys(body).sort(),['db','hub','ok','rules','ts']);
    assert.equal(calls,1);
  }
});
test('disconnected database returns hub:null with 200 and never reads details',async()=>{
  let calls=0;
  const {code,body}=await read({headers:{}},url,{health:{connected:false},readDetails:async()=>{calls++;},extras});
  assert.equal(code,200);assert.equal(body.hub,null);assert.equal(calls,0);
});
test('response is not cached and the owner-key gate is gone',()=>{
  assert.match(HEADERS['Cache-Control'],/no-store/);
  assert.equal(Object.hasOwn(require('./stateVisibility'),'ownerLockEnabled'),false);
});
