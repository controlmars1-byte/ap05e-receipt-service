'use strict';
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {setTimeout:sleep}=require('node:timers/promises');
const {parseCodexLine,noteCodexEvent}=require('./codexEvents');
const LANES=new Set(['GROK_AGENT_3','DOT_TWO','DOT_THREE']);
async function run({origin,agent,id,token,command,args=[],signal, interval=15000, fetcher=fetch}) {
  const u=new URL(origin);
  const local=['127.0.0.1','localhost','[::1]'].includes(u.hostname);
  if((u.protocol!=='https:'&&!(local&&u.protocol==='http:'))||u.username||u.password||u.pathname!=='/'||u.search||u.hash)throw Error('Invalid Hub origin');
  if(!LANES.has(agent)||!/^[-a-zA-Z0-9_:.]{1,100}$/.test(id)||typeof token!=='string'||token.length<16||!command)throw Error('Missing scoped worker configuration');
  const call=async(path,body)=>{
    const r=await fetcher(new URL(path,u),{method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),headers:{'Authorization':'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)});
    if(!r.ok)throw Error(path+' rejected with HTTP '+r.status);
    return await r.json();
  };
  if(signal?.aborted)throw Error('Stopped before claim');
  const claimed=await call('/hub/dot-worker-claim',{agent,task_id:id});
  if(claimed.agent!==agent||claimed.result?.task?.claimed_by!==agent||claimed.result?.task?.task_id!==id)throw Error('Claim response did not match the worker and task');
  const childEnv=Object.fromEntries(['PATH','HOME','LANG','LC_ALL','TZ','TMPDIR'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
  let job,ended,started=false,stopping=false,killTimer,exitCode=null;
  const stop=()=>{
    stopping=true;
    if(job&&job.exitCode===null&&!job.signalCode){
      job.kill('SIGTERM');
      killTimer=setTimeout(()=>{if(job.exitCode===null&&!job.signalCode)job.kill('SIGKILL');},3000);
      killTimer.unref();
    }
  };
  try {
    if(signal?.aborted)throw Error('Stopped after claim');
    job=spawn(command,args,{shell:false,env:{...childEnv,COURT_KINGZ_TASK_ID:id},stdio:['ignore','pipe','inherit']});
    let codexState={threadId:null,ready:false},startSent=false,outBuf='';
    const consider=line=>{
      const event=parseCodexLine(line);
      if(!event)return;
      codexState=noteCodexEvent(codexState,event);
      if(!codexState.ready||startSent)return;
      startSent=true;
      call('/hub/dot-worker-started',{agent,task_id:id,thread_id:codexState.threadId,event_type:'turn.started',claim_generation:claimed.result.task.claim_generation}).catch(e=>{console.error(e.message);});
    };
    const feed=chunk=>{
      process.stdout.write(chunk);
      outBuf+=chunk.toString('utf8');
      if(outBuf.length>1048576)outBuf=outBuf.slice(-65536);
      let nl;while((nl=outBuf.indexOf('\n'))>=0){const line=outBuf.slice(0,nl);outBuf=outBuf.slice(nl+1);consider(line);}
    };
    job.stdout.on('data',feed);
    job.stdout.on('end',()=>{if(outBuf.trim())consider(outBuf);outBuf='';});
    ended=new Promise(resolve=>{job.once('error',()=>resolve());job.once('exit',(code)=>{exitCode=code;resolve();});});
    await once(job,'spawn');
    started=true;
    signal?.addEventListener('abort',stop,{once:true});
    if(signal?.aborted)stop();
    while(!stopping&&job.exitCode===null&&!job.signalCode) {
      const beat=await call('/hub/heartbeat',{task_id:id});
      if(beat.agent!==agent||(beat.persisted===true&&!beat.leases_renewed?.includes(id)))throw Error('Worker check-in lost the matching claim');
      const tick=new AbortController();
      await Promise.race([sleep(interval,undefined,{signal:tick.signal}).catch(()=>{}),ended]);
      tick.abort();
    }
    await ended;
    if(!stopping&&exitCode!==0)throw Error('Configured worker exited with code '+exitCode);
    return {agent,task_id:id,exitCode};
  } finally {
    signal?.removeEventListener('abort',stop);
    if(job&&job.exitCode===null&&!job.signalCode){stop();await ended;}
    clearTimeout(killTimer);
    // Do not complete/reassign work automatically; evidence/review remains separate.
    // A failed clock-off is an error, and the UI must expire the last heartbeat.
    await call('/hub/clock-off',{agent,note:started?'Worker process exited':'Worker process did not start'});
  }
}
if(require.main===module){
  const [agent,id,sep,command,...args]=process.argv.slice(2);
  const stop=new AbortController();
  process.once('SIGTERM',()=>stop.abort());
  process.once('SIGINT',()=>stop.abort());
  if(sep!=='--') { console.error('Usage: node dotWorkerRunner.js AGENT TASK_ID -- configured-program [args]');process.exitCode=2; }
  else run({origin:process.env.HUB_ORIGIN,token:process.env.HUB_WORKER_TOKEN,agent,id,command,args,signal:stop.signal})
    .then(result=>console.log(JSON.stringify(result)))
    .catch(e=>{console.error(e.message);process.exitCode=1;});
}
module.exports={run};
