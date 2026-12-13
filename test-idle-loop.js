'use strict';
process.env.AUTOPILOT_REPO_FILE='/tmp/nps-test-autopilot-'+process.pid+'.json';process.env.AUTOPILOT_PATH='/tmp/nps-test-autopilot-box-'+process.pid+'.json';process.env.AUTOPILOT_NO_GITHUB='1'; // tests never touch the real watchdog file
process.env.CHIEF_OF_STAFF_PATH='/tmp/nps-cos-test.json';
const assert=require('node:assert/strict');
const clock=require('./boardClock');const r=require('./rollingQueue');const cos=require('./chiefOfStaff');
(async()=>{
  // pure decisions
  assert.equal(clock.idleDecision({seat:'grok',items:[{task_id:'A',status:'open'},{task_id:'B',status:'open'}]}).task_id,'A');
  assert.equal(clock.idleDecision({seat:'grok',items:[{task_id:'A',status:'in_progress'},{task_id:'B',status:'open'}]}).reason,'active_task_running');
  assert.equal(clock.idleDecision({seat:'grok',items:[{task_id:'A',status:'open'}],laneBusy:true}).action,'none');
  assert.equal(clock.idleDecision({seat:'dot',items:[{task_id:'A',status:'open'}]}).claimed_by,'DOT_CHIEF');
  assert.equal(clock.idleDecision({seat:'astra',items:[]}).reason,'no_pending_task');
  // live loop across all three boards (chief-only owners), then lane-busy guard and circuit breaker
  const mk=(seat,ids)=>r.parseOrderFile(JSON.stringify({chief:seat,exclusive:true,active:ids.map(id=>({task_id:id,title:id,status:'open'}))}),seat);
  for(const s of ['dot','grok','astra'])r._state.orders[s]=mk(s,[s+'-1',s+'-2']);
  let busy=false;r.setLaneProbe(async seat=>busy&&seat==='grok');
  busy=true;let o=await r.idleTick();assert.equal(o.grok.decision,'lane_busy_active_or_pending_in_flight');assert.equal(o.dot.task_id,'dot-1');assert.equal(o.astra.task_id,'astra-1');
  busy=false;o=await r.idleTick();assert.equal(o.grok.task_id,'grok-1');
  o=await r.idleTick();assert.equal(o.grok.decision,'already_claimed_by_chief');
  // circuit breaker: 2 failures -> skipped, flagged, next task claimed
  assert.equal(r.recordFailure('grok','grok-1','boom').circuit_broken,false);
  const f=r.recordFailure('grok','grok-1','boom again');assert.equal(f.circuit_broken,true);assert.equal(f.flagged_for_owner,true);
  o=await r.idleTick();assert.equal(o.grok.task_id,'grok-2');
  const st=r.idleStatus();assert.deepEqual(st.circuit_broken.map(x=>x.task_id),['grok-1']);assert.ok(st.alerts.some(a=>a.type==='task.circuit_broken'&&a.flagged_for_owner));
  const q=r.compute('grok',[],r._state.orders.grok);assert.equal(q.active.find(x=>x.task_id==='grok-1').circuit_broken,true);assert.equal(q.active[0].task_id,'grok-2');
  // slot 1 pin: single active task sits in slot 1
  const pin=r.parseOrderFile(JSON.stringify({chief:'dot',exclusive:true,active:[{task_id:'P1',title:'p1',status:'open'},{task_id:'P2',title:'p2',status:'in_progress'},{task_id:'P3',title:'p3',status:'open'}]}),'dot');
  const pq=r.compute('dot',[],pin);assert.equal(pq.active[0].task_id,'P2');assert.equal(pq.active[0].display_status,'active');assert.deepEqual(pq.active.map(x=>x.slot),[1,2,3]);assert.ok(pq.active.slice(1).every(x=>x.display_status!=='active'));
  // chief of staff: one active, switch only by explicit set, default grok
  assert.equal(cos.get().seat,'grok');assert.equal(cos.set('dot').seat,'dot');assert.equal(cos.get().board,'Chief of Dots');assert.equal(cos.set('chatgpt').seat,'astra');assert.equal(cos.set('Master Bot').seat,'grok');assert.equal(cos.set('nope').ok,false);
  require('node:fs').writeFileSync(__dirname+'/chief-backlog/chief-of-staff.json',JSON.stringify({active_chief:'Master Bot',seat:'grok',board:'Chief of Grok',lane:6,updated_at:'2026-12-13T08:32:00Z',updated_aedt:'2026-12-13 7:32:00 PM AEDT'},null,2)+'\n');
  console.log('idle loop / circuit breaker / slot-1 pin / chief-of-staff tests passed');
})().catch(e=>{console.error(e);process.exit(1);});
