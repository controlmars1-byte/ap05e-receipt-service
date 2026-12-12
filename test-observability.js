'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { eventOf, authOwner, create } = require('./hubObservability');
const { createPreviewTelemetry } = require('./previewTelemetryClient');

const OWNER='x'.repeat(43), W1='dot_two_fixture_'+randomUUID(), W2='dot_three_fixture_'+randomUUID();
const W0='dot_one_fixture_'+randomUUID();
const path='/hub/observability/events';
const app=(payload={})=>({id:randomUUID(),task_id:'OBS-FIXTURE-01',kind:'step',step:'read',status:'started',...payload});

test('only structured event fields can cross the API',()=>{
  assert.equal(eventOf(app()).step,'read');
  for (const payload of [{ stdout:'sensitive' }, { step:'curl https://anything' }, { task_id:'secret with whitespace' }, { reason:'timeout' }, { worker:'DOT_THREE' }, { id:'not-a-uuid' }])
    assert.throws(()=>eventOf(app(payload)),{status:400});
  assert.equal(eventOf(app({status:'blocked',reason:'dependency'})).reason,'dependency');
  assert.equal(eventOf({id:randomUUID(),task_id:'OBS-FIXTURE-01',kind:'usage',metric:'output_tokens',amount:0,receipt_id:'rcpt_1234567890abcdef'}).amount,0);
});
test('owner credentials are dedicated and API fails closed before hitting storage',async()=>{
  const req={headers:{authorization:'Bearer '+OWNER},method:'GET'};
  assert.equal(authOwner(req,{HUB_OBSERVABILITY_OWNER_TOKEN:OWNER}),200);
  assert.equal(authOwner(req,{HUB_OBSERVABILITY_OWNER_TOKEN:OWNER,TOKEN_DOT_TWO:OWNER}),503);
  assert.equal(authOwner(req,{HUB_OBSERVABILITY_OWNER_TOKEN:'short'}),503);
  assert.equal(authOwner({headers:{authorization:'Bearer '+W1}},{HUB_OBSERVABILITY_OWNER_TOKEN:OWNER}),401);
  const replies=[], options={pool:()=>{throw Error('must not query');},ready:()=>{throw Error('must not check');},
    identify:()=>null,send:(_,code,body,headers)=>replies.push({code,body,headers}),workers:['DOT_TWO']};
  const local=new URL(path,'http://localhost');
  assert.equal(await create({...options,env:()=>({})})(req,{},path,local),true);
  assert.equal(replies.at(-1).code,404);
  assert.equal(await create({...options,env:()=>({HUB_OBSERVABILITY_ENABLED:'true',HUB_OBSERVABILITY_OWNER_TOKEN:OWNER})})(
    {headers:{authorization:'Bearer '+W1},method:'GET'},{},path,local),true);
  assert.equal(replies.at(-1).code,401);
  assert.equal(replies.at(-1).headers['Cache-Control'],'private, no-store');
});
test('producer retries the same event payload and never follows redirects',async()=>{
  const calls=[], t=createPreviewTelemetry({origin:'http://127.0.0.1:38000',workerToken:W1,
    fetch:async (u,init)=>{calls.push([String(u),init]);return new Response('{"ok":true}',{status:201});}});
  const msg=t.step({task_id:'OBS-FIXTURE-01',step:'read',status:'ok'});
  await msg.send(); await msg.send();
  assert.equal(calls[0][0],'http://127.0.0.1:38000'+path);
  assert.equal(calls[0][1].redirect,'error');
  assert.equal(calls[0][1].body,calls[1][1].body);
  assert.equal(JSON.parse(calls[0][1].body).id,msg.id);
  assert.throws(()=>createPreviewTelemetry({origin:'https://owner:pass@example.invalid/',workerToken:W1}));
});
test('HTTP/Postgres preview stores an authorized trace and metered receipt and serves a redacted tail',
  {skip:!process.env.TEST_DATABASE_URL},async()=>{
    assert(!process.env.DATABASE_URL,'refusing to test with DATABASE_URL configured');
    const db=new URL(process.env.TEST_DATABASE_URL);
    assert(['127.0.0.1','localhost','[::1]'].includes(db.hostname) &&
      /^\/obs_preview_[a-zA-Z0-9_]+$/.test(db.pathname) && !db.search && !db.hash,'a fresh local obs_preview_* database is required');
    process.env.PGSSL='disable';
    process.env.HUB_OBSERVABILITY_ENABLED='true';
    process.env.HUB_OBSERVABILITY_OWNER_TOKEN=OWNER;
    process.env.TOKEN_GROK_AGENT_3=W0; process.env.TOKEN_DOT_TWO=W1; process.env.TOKEN_DOT_THREE=W2;
    const {server,hub}=require('./server');
    try {
      const init=await hub.init(db.toString());
      assert(init.migrated,'local migration must succeed');
      const pool=hub._pool();
      for(const [task,agent,interval] of [['OBS-FIXTURE-01','DOT_TWO','2 minutes'],['OBS-FIXTURE-02','DOT_THREE','2 minutes'],['OBS-FIXTURE-03','DOT_TWO','-1 second'],['OBS-FIXTURE-04','GROK_AGENT_3','2 minutes']])
        await pool.query("INSERT INTO hub_tasks(task_id,title,status,claimed_by,claimed_at,lease_expires_at,attempt_count) VALUES($1,'hidden fixture title','claimed',$2,now(),now()+$3::interval,1)",[task,agent,interval]);
      await new Promise((ok,bad)=>server.listen(0,'127.0.0.1',ok).once('error',bad));
      const origin='http://127.0.0.1:'+server.address().port;
      const call=async (route,bearer,body)=>{
        const headers={}; if (bearer) headers.authorization='Bearer '+bearer;
        if (body) headers['content-type']='application/json';
        const r=await fetch(origin+route,{method:body?'POST':'GET',headers,body:body?JSON.stringify(body):undefined});
        return [r.status,await r.json(),r.headers.get('cache-control')];
      };
      assert.equal((await call('/hub/traces'))[0],410);
      assert.equal((await call('/hub/traces/stalls',OWNER))[0],410);
      assert.equal((await call(path))[0],401);
      assert.equal((await call(path,W1))[0],401);
      assert.equal((await call(path,OWNER,app()))[0],401);
      assert.equal((await call(path,W2,app()))[0],403);
      assert.equal((await call(path,W1,app({task_id:'OBS-FIXTURE-03'})))[0],403);
      assert.equal((await call(path,W1,app({stdout:'never store me'})))[0],400);
      assert.equal((await call(path+'?after=9223372036854775808',OWNER))[0],400);
      const a=createPreviewTelemetry({origin,workerToken:W1});
      const first=a.step({task_id:'OBS-FIXTURE-01',step:'read',status:'started'});
      const saved=await first.send(), dupe=await first.send();
      assert.equal(saved.seq,dupe.seq); assert.equal(dupe.duplicate,true);
      assert.equal((await call(path,W1,app({id:first.id,step:'write'})))[0],409);
      assert.equal((await call(path,W1,{id:randomUUID(),task_id:'OBS-FIXTURE-01',kind:'usage',metric:'output_tokens',amount:4,receipt_id:'rcpt_1111111111111111'}))[0],403);
      const [status,rcpt]=await call('/receipt',W1,{worker:'DOT_TWO',action:'clock-on',task:'OBS-FIXTURE-01',lane:'2',run_id:'fixture',attempt:1});
      assert.equal(status,200);
      await a.usage({task_id:'OBS-FIXTURE-01',metric:'output_tokens',amount:17,receipt_id:rcpt.receipt_id}).send();
      await assert.rejects(a.usage({task_id:'OBS-FIXTURE-01',metric:'output_tokens',amount:17,receipt_id:rcpt.receipt_id}).send(),/409/);
      await a.usage({task_id:'OBS-FIXTURE-01',metric:'usd_micros',amount:0,receipt_id:rcpt.receipt_id}).send();
      await a.step({task_id:'OBS-FIXTURE-01',step:'run',status:'ok'}).send();
      await a.step({task_id:'OBS-FIXTURE-01',step:'handoff',status:'blocked',reason:'dependency'}).send();
      const [code,tail,cache]=await call(path+'?agent=DOT_TWO&limit=1',OWNER);
      assert.equal(code,200);assert.equal(tail.events.length,1); assert.equal(tail.more,true);
      assert.equal(tail.next_after,saved.seq); assert.equal(cache,'private, no-store');
      const next=(await call(path+'?agent=DOT_TWO&after='+tail.next_after,OWNER))[1].events;
      assert.equal(next.length,4); assert.equal(next[0].amount,'17');
      assert(!JSON.stringify(next).includes(rcpt.receipt_id));
      assert(!JSON.stringify(next).includes('hidden fixture title'));
      const usage=(await call('/hub/observability/usage?agent=DOT_TWO&task_id=OBS-FIXTURE-01',OWNER))[1].agents[0];
      assert.deepEqual(usage.metrics.output_tokens,{amount:'17',observations:1});
      assert.deepEqual(usage.metrics.usd_micros,{amount:'0',observations:1});
      assert.equal(usage.metrics.input_tokens,null); assert.equal(usage.observed_finished_runs,1);
      const diagnostics=(await call('/hub/observability/stalls',OWNER))[1].claims;
      assert.equal(diagnostics.find(x=>x.worker==='DOT_TWO').diagnostic,'blocked');
      assert.equal(diagnostics.find(x=>x.worker==='DOT_THREE').diagnostic,'no_trace');
      await pool.query("UPDATE hub_observability_events SET at=at-interval '1 hour' WHERE worker='DOT_TWO' AND step='handoff'");
      assert.equal((await call('/hub/observability/stalls?agent=DOT_TWO',OWNER))[1].claims[0].diagnostic,'blocked');
      await pool.query("UPDATE hub_observability_events SET status='started',reason=NULL WHERE worker='DOT_TWO' AND step='handoff'");
      assert.equal((await call('/hub/observability/stalls?agent=DOT_TWO',OWNER))[1].claims[0].diagnostic,'suspected_stall');
      // Dot 1 uses the deployed Lane 8 identity; Dot 2 and Dot 3 use their own identities.
      const lanes=[[W0,'OBS-FIXTURE-04','GROK_AGENT_3'],[W1,'OBS-FIXTURE-01','DOT_TWO'],[W2,'OBS-FIXTURE-02','DOT_THREE']];
      for (const [token,task_id,agent] of lanes) {
        const fixture=app({task_id,step:'write',status:'ok'});
        const other=lanes.find(([peer])=>peer!==token)[0];
        assert.equal((await call(path,other,fixture))[0],403);
        const [accepted]=await call(path,token,fixture);
        assert.equal(accepted,201);
        const [readStatus,readback]=await call(path+'?agent='+agent,OWNER);
        assert.equal(readStatus,200);
        assert(readback.events.some(x=>x.task_id===task_id && x.step==='write' && x.status==='ok'));
      }
    } finally {
      if (server.listening) await new Promise(ok=>{server.close(ok);server.closeAllConnections();});
      await hub.close();
    }
  });
