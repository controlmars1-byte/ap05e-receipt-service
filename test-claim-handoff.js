'use strict';
// Use only a disposable localhost PostgreSQL. No credential or live Hub required.
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const hub=require('./hub');
const db=process.env.TEST_DATABASE_URL;
if(!db||!['127.0.0.1','localhost'].includes(new URL(db).hostname)||process.env.DATABASE_URL)throw Error('Set TEST_DATABASE_URL to an isolated localhost PostgreSQL database; do not set DATABASE_URL.');
(async()=>{
  try{
    const st=await hub.init(db);
    assert(st.connected && st.migrated,JSON.stringify(st));
    const duo=['DOT_TWO','DOT_THREE'];
    const id='FIXTURE-CLAIM-'+randomUUID();
    await hub.createTask('MASTER_GROK',{task_id:id,title:'Fictional claim race'});
    const attempts=await Promise.allSettled(duo.map(agent=>hub.claim(agent,id)));
    const winnerIndex=attempts.findIndex(r=>r.status==='fulfilled');
    assert.equal(attempts.filter(r=>r.status==='fulfilled').length,1);
    const winner=duo[winnerIndex], other=duo[1-winnerIndex];
    assert.equal(attempts[1-winnerIndex].reason.status,409);
    const stateView=async agent=>(await hub.state(duo)).agents.find(a=>a.agent===agent);
    const ctlView=async agent=>(await hub.getControls()).agents[agent];
    for(const fn of [stateView,ctlView]){
      const before=await fn(winner);
      assert.equal(before.active_task,null);
      assert.equal(before.claimed_waiting_for_checkin,true);
    }
    await hub.heartbeat(other,id);
    assert.equal((await stateView(winner)).active_task,null);
    assert.equal((await stateView(other)).active_task,null);
    let beat=await hub.heartbeat(winner,id);
    assert.equal(beat.persisted,true);
    for(const fn of [stateView,ctlView]){
      const during=await fn(winner);
      assert.equal(during.active_task,id);
      assert.equal(during.work_checkin_verified,true);
      assert.equal(during.claimed_waiting_for_checkin,false);
    }
    await hub._pool().query("UPDATE hub_tasks SET lease_expires_at=now()-interval '1 second' WHERE task_id=$1",[id]);
    assert.equal((await stateView(winner)).active_task,null);
    assert.equal((await ctlView(winner)).active_task,null);
    console.log('PASS: Two concurrent PostgreSQL claims, one winner and one 409; only winner check-in activates; expired lease clears.');
  }finally{await hub.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
