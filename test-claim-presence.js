'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const {describe,readClaims}=require('./claimPresence');
const hb={last_task_id:'FICTIONAL-1',age_s:1};
const claim={task_id:'FICTIONAL-1',claimed_by:'DOT_ONE',checked_in:false};
const good={...claim,checked_in:true};
const view=(worker,h,paused,claims)=>describe(worker,h,paused,claims,120);
test('claim alone reserves a task but does not report work',()=>{
 assert.deepEqual(view('DOT_ONE',hb,false,[claim]),{active_task:null,work_checkin_verified:false,claimed_waiting_for_checkin:true});
});
test('only the current claimant with a fresh check-in for that exact task shows as working',()=>{
 assert.deepEqual(view('DOT_ONE',hb,false,[good]),{active_task:'FICTIONAL-1',work_checkin_verified:true,claimed_waiting_for_checkin:false});
 assert.equal(view('DOT_TWO',hb,false,[good]).active_task,null);
 assert.equal(view('DOT_ONE',{...hb,last_task_id:'OTHER'},false,[good]).active_task,null);
 assert.equal(view('DOT_ONE',{...hb,age_s:121},false,[good]).active_task,null);
 assert.equal(view('DOT_ONE',{...hb,age_s:null},false,[good]).active_task,null);
 assert.equal(view('DOT_ONE',hb,true,[good]).active_task,null);
 assert.equal(view('DOT_ONE',hb,false,[]).active_task,null);
});
test('claim evidence selects only current leases and matching post-claim heartbeat events',async()=>{
 const rows=await readClaims({query:async(sql,values)=>{
  assert.deepEqual(values,[120]);
  assert.match(sql,/e.task_id = t.task_id AND e.agent = t.claimed_by/);
  assert.match(sql,/e.type = 'HEARTBEAT_BATCHED' AND e.ts > t.claimed_at/);
  assert.match(sql,/e.ts >= now\(\)/);
  assert.match(sql,/t.status = 'claimed' AND t.lease_expires_at > now\(\)/);
  return {rows:[good]};
 }},120);
 assert.deepEqual(rows,[good]);
});
