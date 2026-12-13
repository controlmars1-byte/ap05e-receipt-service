'use strict';
const assert=require('node:assert/strict'),{randomUUID}=require('node:crypto'),{test}=require('node:test');
const {run}=require('./dotWorkerRunner');
test('scoped Dot 2 child claims, persists a heartbeat, then clocks off on stop',{skip:!process.env.TEST_DATABASE_URL},async()=>{
  assert(!process.env.DATABASE_URL);
  const db=new URL(process.env.TEST_DATABASE_URL);
  assert(db.hostname==='127.0.0.1'&&db.pathname.startsWith('/dot_runner_test'));
  process.env.PGSSL='disable';
  const token=process.env.TOKEN_DOT_TWO=randomUUID();
  const other=process.env.TOKEN_DOT_THREE=randomUUID();
  const {hub,server}=require('./server');
  const ctl=new AbortController();let task,pending;
  try {
    assert((await hub.init(db.toString())).migrated);
    await new Promise((resolve,reject)=>server.listen(0,'127.0.0.1',resolve).once('error',reject));
    const origin='http://127.0.0.1:'+server.address().port;
    task='DOT2-FIXTURE-'+randomUUID();
    await hub.createTask('DOT_CHIEF',{task_id:task,title:'Fictional launcher smoke',assigned_to:'DOT_TWO'});
    const config={origin,agent:'DOT_TWO',id:task,token,command:process.execPath,args:['-e','setTimeout(()=>{},9000)'],signal:ctl.signal,interval:300};
    await assert.rejects(run(config),/HTTP 404/);
    process.env.HUB_DOT_RUNNER_ENABLED='true';
    await assert.rejects(run({...config,token:other}),/HTTP 403/);
    assert.equal((await hub.getControls()).agents.DOT_TWO.work_checkin_verified,false);
    pending=run(config);
    pending.catch(()=>{});
    let state;
    for(let n=0;n<30;n++){
      state=(await hub.getControls()).agents.DOT_TWO;
      if(state.work_checkin_verified)break;
      await new Promise(r=>setTimeout(r,100));
    }
    assert.equal(state.work_checkin_verified,true);
    assert.equal(state.work_started,false);
    assert.equal(state.last_task_id,task);
    await assert.rejects(run(config),/HTTP 409/);
    ctl.abort();
    await pending;
    state=(await hub.getControls()).agents.DOT_TWO;
    assert.equal(state.work_checkin_verified,false);
    assert.equal(state.clock_state,'CLOCKED OFF');
  }finally{
    ctl.abort();
    if(pending)await pending.catch(()=>{});
    if(server.listening)await new Promise(r=>{server.close(r);server.closeAllConnections();});
    await hub.close();
    delete process.env.HUB_DOT_RUNNER_ENABLED;
  }
});
