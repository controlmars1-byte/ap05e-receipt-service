'use strict';
// Standing lane rules (Tiffany, 13 Dec 2026 7:05-7:07 PM AEDT).
//  1. Chief-only exclusive claim: tasks on a Chief board (assigned_to DOT_CHIEF / MASTER_GROK / ASTRA) may be claimed, started,
//     completed or failed ONLY by that chief. Anyone else -> 403 CHIEF_ONLY_FORBIDDEN + chief.claim_rejected alert for Tiffany.
//  2. Agent lanes (non-chief workers) use their own worker lease (AGENT_LANE_LEASE_SECONDS, 240 s since 14 Dec 2026 1:05 PM AEDT, was 30 s; separate from the chiefs'
//     calibrated lease) and a 60-second heartbeat check (AGENT_LANE_HEARTBEAT_CHECK_SECONDS).
//  3. When an agent-lane lease expires the task is parked (alert, no blind retry) and that lane's chief automatically reassigns it
//     to the next available agent in the SAME lane (audit event TASK_UNPARKED auto:true, new claim generation on pickup).
//  4. Strict lane isolation: an agent outside the task's lane (and not that lane's chief) is rejected 403 CROSS_LANE_FORBIDDEN +
//     lane.cross_lane_rejected alert. Agents never enter Chief boards or another lane.
function intEnv(name,def,min,max,env){const raw=(env||process.env)[name];if(raw===undefined||raw===null||String(raw).trim()==='')return def;const n=Number(raw);return Number.isInteger(n)&&n>=min&&n<=max?n:def;}
const AGENT_LANE_LEASE_SECONDS=intEnv('HUB_AGENT_LANE_LEASE_SECONDS',240,5,1800);
const AGENT_LANE_HEARTBEAT_CHECK_SECONDS=intEnv('HUB_AGENT_LANE_HEARTBEAT_SECONDS',60,5,3600);
// Chief board owner == assigned_to value of that board's tasks.
const CHIEF_BOARD_OWNERS=Object.freeze(['DOT_CHIEF','MASTER_GROK','ASTRA']);
// Agent lanes: members (workers, listed in hand-over order) and the chief who coordinates intra-lane help.
// Lane efficiency setup (7:08 PM AEDT): at most 3 agents per lane, each with 1 active + 1 pending task.
// queueOwner is the pseudo-assignee of the lane's shared queue (assigned_to = <LANE>_LANE, status open); the lane chief dispatches from it.
const MAX_AGENTS_PER_LANE=3,MAX_ACTIVE=1,MAX_PENDING=1;
const LANES=Object.freeze({
  dot:{name:'Dot lane',chief:'DOT_CHIEF',queueOwner:'DOT_LANE',members:Object.freeze(['DOT_TWO','DOT_TWO_THREE','DOT_THREE'])},
  grok:{name:'Grok lane',chief:'MASTER_GROK',queueOwner:'GROK_LANE',members:Object.freeze(['GROK_BUILD','GROK_AGENT_3','GROK_AGENT_6'])},
  gemini:{name:'Gemini lane',chief:null,queueOwner:'GEMINI_LANE',members:Object.freeze(['GEMINI'])},
  qn:{name:'Quinn lane',chief:null,queueOwner:'QN_LANE',members:Object.freeze(['QUINN'])}, // COB-GROK-326: Quinn (QN), laptop worker
});
for(const l of Object.values(LANES))if(l.members.length>MAX_AGENTS_PER_LANE)throw new Error('lane exceeds max_agents');
function laneOf(agent){for(const [k,l] of Object.entries(LANES))if(l.members.includes(agent))return k;return null;}
function laneOfOwner(owner){return laneOf(owner)||(Object.entries(LANES).find(([,l])=>l.queueOwner===owner)||[null])[0];}
function isChiefBoardOwner(agent){return CHIEF_BOARD_OWNERS.includes(agent);}
function isLaneWorker(agent){return laneOf(agent)!==null;}
// Lease seconds for a claimant: agent-lane workers get the dedicated agent-lane lease (240s), everyone else (chiefs) the calibrated chief lease.
// HUB_LANE_RULES=0 switches every lane rule off (legacy hub behaviour) — only the pre-existing NPS-212/Hub V2 test suites set it.
function enabled(){return process.env.HUB_LANE_RULES!=='0';}
function leaseFor(agent,chiefLease){return enabled()&&isLaneWorker(agent)?AGENT_LANE_LEASE_SECONDS:chiefLease;}
function heartbeatThreshold(agent,defaultSeconds){return enabled()&&isLaneWorker(agent)?AGENT_LANE_HEARTBEAT_CHECK_SECONDS:defaultSeconds;}
// Access decision for 'agent' touching a task row. null = allowed by the lane rules; otherwise the rejection.
function checkAccess(agent,row,action){
  if(!enabled())return null;
  const owner=row&&row.assigned_to;
  if(!owner)return null;
  if(isChiefBoardOwner(owner)){
    if(agent===owner)return null;
    return {status:403,code:'CHIEF_ONLY_FORBIDDEN',event:'chief.claim_rejected',chief:owner,message:'only the chief of this board ('+owner+') may '+(action||'claim')+' its tasks'};
  }
  const lane=laneOfOwner(owner);
  if(!lane)return null;
  const L=LANES[lane];
  if(agent===owner||L.members.includes(agent)||agent===L.chief)return null;
  return {status:403,code:'CROSS_LANE_FORBIDDEN',event:'lane.cross_lane_rejected',lane,chief:L.chief,message:'task belongs to the '+L.name+'; agents may never cross into another lane or a Chief board'};
}
// Next available same-lane agent after the stalled worker. candidates: [{agent, claims, paused}] (caller supplies live state).
function pickPeer(stalled,candidates){
  const lane=laneOf(stalled);if(!lane)return null;
  const order=LANES[lane].members;const start=order.indexOf(stalled);
  const rot=[...order.slice(start+1),...order.slice(0,start)];
  const by=new Map((candidates||[]).map(c=>[c.agent,c]));
  const ok=rot.filter(a=>a!==stalled&&by.has(a)&&!by.get(a).paused);
  if(!ok.length)return null;
  const min=Math.min(...ok.map(a=>by.get(a).claims));
  return ok.find(a=>by.get(a).claims===min)||null;
}
function rejectionPayload(rej,agent,taskId,action,row){
  return {to:'Tiffany',severity:'critical',test:false,event:rej.event,code:rej.code,task_id:taskId,agent,attempted_by:agent,attempted_action:action,
    board_owner:row&&row.assigned_to||null,lane:rej.lane||null,chief:rej.chief||null,
    message:'ALERT Tiffany: '+agent+' tried to '+action+' task '+taskId+' owned by '+(row&&row.assigned_to)+' — rejected ('+rej.code+'). '+rej.message+'.'};
}
module.exports={enabled,MAX_AGENTS_PER_LANE,MAX_ACTIVE,MAX_PENDING,laneOfOwner,AGENT_LANE_LEASE_SECONDS,AGENT_LANE_HEARTBEAT_CHECK_SECONDS,CHIEF_BOARD_OWNERS,LANES,laneOf,isChiefBoardOwner,isLaneWorker,leaseFor,heartbeatThreshold,checkAccess,pickPeer,rejectionPayload};
