'use strict';
// Owner-only, read-only projection. Never call hub.state(): it can sweep expired leases.
// Canonical UI display lane labels and separate hook-transport positions are
// intentionally distinct in the existing Hub. Do not renumber or alias records.
const {LANES:DISPLAY_LANES, HOOK_LANES} = require('./hub');
const laneNumber=label=>{const m=typeof label==='string'&&/^Lane (\d+(?:\.\d+)?)\b/.exec(label);return m?Number(m[1]):null;};
// The classic dashboard ORDER starts with ASTRA, not DOT_CHIEF. This dimension
// is visual metadata only; never use it to select a heartbeat or claim.
const classicOrder=Object.freeze(['ASTRA',...HOOK_LANES.filter(h=>h.agent!=='DOT_CHIEF').map(h=>h.agent)]);
const classicDisplaySlot=id => {const i=classicOrder.indexOf(id);return i<0?null:i+1;};
const LANES=Object.freeze(HOOK_LANES.map(hook=>Object.freeze({
 agentId:hook.agent, laneNumber:laneNumber(DISPLAY_LANES[hook.agent]),
 laneLabel:DISPLAY_LANES[hook.agent]||null, hookPosition:hook.lane, classicDisplaySlot:classicDisplaySlot(hook.agent),
 fallback:['DOT_CHIEF','MASTER_GROK'].includes(hook.agent)?120:60
})));
// ASTRA is a distinct registered Chief owner, not DOT_CHIEF's heartbeat.
// No canonical hub.LANES label or hook position for ASTRA: don't guess one.
const ADDITIONAL_CHIEFS=Object.freeze([{agentId:'ASTRA',laneNumber:null,laneLabel:null,hookPosition:null,classicDisplaySlot:classicDisplaySlot('ASTRA'),fallback:120}]);
const identities=Object.freeze([...LANES,...ADDITIONAL_CHIEFS]);
const HEADERS=Object.freeze({'Cache-Control':'no-store, private','Vary':'Authorization','X-Content-Type-Options':'nosniff'});
const iso=t=>((typeof t==='string'||t instanceof Date)&&Number.isFinite(Date.parse(t)))?new Date(t).toISOString():null;
const time=t=>t instanceof Date?t.getTime():t?Date.parse(t):NaN;
const validID=x=>typeof x==='string'&&/^[A-Za-z0-9_.:-]{1,120}$/.test(x);
const taskStates=new Set(['open','claimed','completed','reviewed','parked','blocked','dead_letter']);
const count=n=>Number.isSafeInteger(n)&&n>=0?n:null;
function project(snapshot,nowMs=Date.now(),threshold=(id, fallback)=>fallback) {
 const hb=new Map((snapshot.heartbeats||[]).map(r=>[r.agent,r]));
 const ctrl=new Map((snapshot.controls||[]).map(r=>[r.agent,r]));
 const tasks=(snapshot.tasks||[]).filter(r=>validID(r.task_id)&&taskStates.has(r.status));
 const allowed=new Set(identities.map(r=>r.agentId));
 const row=({agentId,laneNumber,laneLabel,hookPosition,classicDisplaySlot,fallback})=>{
  const h=hb.get(agentId),c=ctrl.get(agentId);
  const checked=iso(h?.last_persisted_at), age=checked&&time(checked)<=nowMs?Math.floor((nowMs-time(checked))/1000):null;
  const limit=threshold(agentId,fallback);
  const heartbeatState=age===null?'unknown':age<=limit?'fresh':'stale';
  const matches=(snapshot.claims||[]).filter(t=>t.status==='claimed'&&validID(t.task_id)&&t.claimed_by===agentId&&t.task_id===h?.last_task_id&&Number.isSafeInteger(t.claim_generation)&&t.claim_generation>0&&time(t.lease_expires_at)>nowMs&&Number.isFinite(time(t.claimed_at))&&time(t.claimed_at)<=time(checked));
  const claim=matches.length===1?matches[0]:null;
  const blocked=(snapshot.blockedAgents||[]).includes(agentId);
  // Deliberately separate transport heartbeat from work. Missing control record is unknown.
  const state=!c?'unknown':c.sleeping?'sleeping':c.paused?'paused':blocked?'blocked':heartbeatState==='fresh'&&claim?'working':heartbeatState==='fresh'?'checked_in':heartbeatState==='stale'?'stale':'unknown';
  return {agentId,laneNumber,laneLabel,hookPosition,classicDisplaySlot,lastHeartbeatAt:age===null?null:checked,heartbeatAgeSeconds:age,heartbeatState,state,
    taskId:state==='working'?claim.task_id:null,claimGeneration:state==='working'?claim.claim_generation:null,leaseExpiresAt:state==='working'?iso(claim.lease_expires_at):null,
    progressPct:null,progressUpdatedAt:null,usage:null};
 };
 const lanes=LANES.map(row), additionalChiefs=ADDITIONAL_CHIEFS.map(row);
 // Owner UI task list intentionally omits titles, notes, secret data, text payloads and noncanonical workers.
 const taskRows=tasks.filter(t=>allowed.has(t.assigned_to)||allowed.has(t.claimed_by)).slice(0,200).map(t=>({
   taskId:t.task_id,status:t.status,assignedTo:allowed.has(t.assigned_to)?t.assigned_to:null,
   claimedBy:allowed.has(t.claimed_by)?t.claimed_by:null,updatedAt:iso(t.updated_at)
 }));
 const counts=Object.fromEntries([...taskStates].map(k=>[k,count(snapshot.counts?.[k])]));
 return {ok:true,observedAt:new Date(nowMs).toISOString(),sourceVersion:snapshot.sourceVersion&&/^[0-9a-f]{40}$/.test(snapshot.sourceVersion)?snapshot.sourceVersion:null,lanes,additionalChiefs,taskRows,counts};
}
async function readOwnerDesk(req,{authorizeOwner,readSnapshot,threshold}){
 // The server supplies its existing owner gate; never accept worker or sync tokens here.
 const gate=authorizeOwner(req);
 if(gate!=='ok')return {status:gate==='unconfigured'?503:401,headers:HEADERS,body:{ok:false,error:gate==='unconfigured'?'unavailable':'unauthorized'}};
 if(req.method!=='GET')return {status:405,headers:HEADERS,body:{ok:false,error:'method not allowed'}};
 try{const snapshot=await readSnapshot();if(!snapshot||snapshot.connected!==true)throw Error('unavailable');
 const observedAt=time(snapshot.observedAt);if(!Number.isFinite(observedAt))throw Error('unavailable');
 return {status:200,headers:HEADERS,body:project(snapshot,observedAt,threshold)};
 }catch{return {status:503,headers:HEADERS,body:{ok:false,error:'unavailable'}};}
}
// Read a bounded, consistent database snapshot, independent of all mutation paths.
async function readSnapshot(pool,sourceVersion) {
 if(!pool||typeof pool.connect!=='function')return null;
 const c=await pool.connect();
 try{
  await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const ids=identities.map(row=>row.agentId);
  const {rows:[clock]}=await c.query('SELECT now() AS observed_at');
  const {rows:heartbeats}=await c.query('SELECT agent,last_persisted_at,last_task_id FROM hub_heartbeats WHERE agent = ANY($1::text[])',[ids]);
  const {rows:rawControls}=await c.query('SELECT role_key,mode FROM hub_role_controls WHERE role_key = ANY($1::text[])',[ids.map(id=>'agent_run:'+id)]);
  const byMode=new Map(rawControls.map(row=>[row.role_key,row.mode]));
  // Matches Hub's existing defaults for a successful control query.
  const controls=ids.filter(agent=>agent!=='ASTRA'||byMode.has('agent_run:ASTRA')).map(agent=>{const mode=byMode.get('agent_run:'+agent);return {agent,paused:mode==='paused'||mode==='sleeping',sleeping:mode==='sleeping'};});
  const {rows:claims}=await c.query(`SELECT t.task_id,t.status,t.claimed_by,t.claim_generation,t.claimed_at,t.lease_expires_at
    FROM hub_tasks t JOIN hub_heartbeats h ON h.agent=t.claimed_by AND h.last_task_id=t.task_id
    WHERE h.agent = ANY($1::text[]) AND t.status='claimed' AND t.claim_generation>0
      AND t.lease_expires_at>now() AND h.last_persisted_at>=t.claimed_at`,[ids]);
  const {rows:blocked}=await c.query(`SELECT a.agent FROM unnest($1::text[]) AS a(agent)
    WHERE EXISTS (SELECT 1 FROM hub_tasks t WHERE t.status='blocked' AND (t.assigned_to=a.agent OR t.claimed_by=a.agent))`,[ids]);
  const {rows:tasks}=await c.query(`SELECT task_id,status,assigned_to,claimed_by,updated_at FROM hub_tasks
    WHERE (assigned_to=ANY($1::text[]) OR claimed_by=ANY($1::text[])) AND status=ANY($2::text[])
    ORDER BY priority DESC,created_at,task_id LIMIT 200`,[ids,[...taskStates]]);
  const {rows:rawCounts}=await c.query('SELECT status,COUNT(*)::int AS n FROM hub_tasks GROUP BY status');
  const counts=Object.fromEntries([...taskStates].map(k=>[k,0]));
  for(const row of rawCounts)if(taskStates.has(row.status))counts[row.status]=count(row.n);
  await c.query('COMMIT');
  return {connected:true,observedAt:clock?.observed_at,sourceVersion,heartbeats,controls,claims,blockedAgents:blocked.map(r=>r.agent),tasks,counts};
 }catch(e){try{await c.query('ROLLBACK')}catch(_){}throw e}
 finally{c.release();}
}
module.exports={LANES,project,readOwnerDesk,readSnapshot};
