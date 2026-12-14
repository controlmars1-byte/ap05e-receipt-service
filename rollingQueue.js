'use strict';
// Rolling Chief of Staff 1-20 queue (Owner Instruction #57, 13 Dec 2026).
// Each Chief seat shows its own lane's open Hub V2 tasks (Owner Instruction #30):
// the first 20 in queue order fill slots 1-20, the rest are the ordered backlog.
// Promotion is automatic: when a slot task is completed (Hub V2 DB) or marked
// completed in its GitHub backlog file, it leaves the open set and backlog #1
// moves into the 20-list on the very next read.
// Queue order comes from chief-backlog/<seat>.json in this repo (bundled copy at
// boot, refreshed from GitHub main on the push webhook and at most every 5 min).
const fs=require('fs');
const clock=require('./boardClock');
const autopilot=require('./autopilot');
const path=require('path');
const crypto=require('crypto');

const WINDOW=Number(process.env.CHIEF_PAGE1_MAX)||20; // Page 1 hard cap: 10 visible active tasks per Chief board; the oldest beyond that is hidden in the retrievable archive (never deleted)
const LANES=Object.freeze({dot:'DOT_CHIEF',astra:'ASTRA',grok:'MASTER_GROK',claude:'CLAUDE_CHIEF'});
const LANE_NUMBERS=Object.freeze({dot:1,astra:1,grok:6,claude:8});
const SEATS=Object.freeze(Object.keys(LANES));
const REPO='controlmars1-byte/ap05e-receipt-service';
const BRANCH='main';
const DIR='chief-backlog';
const OPEN=new Set(['open','claimed']);
const DONE=new Set(['completed','complete','done','reviewed','cancelled']);
// Statuses that mean "finished successfully": these entries are archived on Page 2 (completed.<seat>) instead of just disappearing.
const COMPLETED=new Set(['completed','complete','done']);
const COMPLETED_MAX=10; // HARD CAP (13 Dec 2026 7:28 PM): central Page 2 Completed Request holds at most 10; the oldest is permanently dropped, never archived/paginated.
const REFRESH_MS=5*60*1000;
const MIN_WEBHOOK_GAP_MS=3000;

function emptyOrder(){return {archivedActive:[],ids:[],done:new Set(),items:[],completedItems:[],listed:new Set(),exclusive:false,updatedMs:0};}
// Parses a chief-backlog/<seat>.json document into an ordered id list.
function parseOrderFile(text,seat){
  let doc;try{doc=JSON.parse(text);}catch{return null;}
  if(!doc||typeof doc!=='object'||(doc.chief&&doc.chief!==seat))return null;
  const rows=[...(Array.isArray(doc.active)?doc.active:[]),...(Array.isArray(doc.backlog)?doc.backlog:[]),...(Array.isArray(doc.completed)?doc.completed:[]).map(c=>Object.assign({},c,{status:'completed'}))];
  const ids=[];const done=new Set();const seen=new Set();
  for(const r of rows){
    const id=r&&typeof r.task_id==='string'?r.task_id.trim():'';
    if(!id||id.length>120||seen.has(id))continue;
    seen.add(id);
    if(DONE.has(String(r.status||'').toLowerCase()))done.add(id);else ids.push(id);
  }
  let u=Date.parse(doc.updated);
  if(!Number.isFinite(u)){const m=/^(\d{4}-\d{2}-\d{2})/.exec(String(doc.updated||''));u=m?Date.parse(m[1]+'T23:59:59+11:00'):0;} // date-only: treat as END of that Melbourne day so no existing task is mistaken for a fresh request
  const items=[];const seen2=new Set();
  for(const r of rows){
    const id=r&&typeof r.task_id==='string'?r.task_id.trim():'';
    if(!id||id.length>120||seen2.has(id))continue;
    seen2.add(id);
    if(!DONE.has(String(r.status||'').toLowerCase()))items.push({task_id:id,title:typeof r.title==='string'?r.title.trim().slice(0,2000):'',status:String(r.status||'open').toLowerCase(),clocked_in_at:typeof r.clocked_in_at==='string'?r.clocked_in_at:null,assignee:typeof r.assignee==='string'?r.assignee.trim().slice(0,80):'',delegated_by:typeof r.delegated_by==='string'?r.delegated_by.trim().slice(0,80):'',failures:Number.isFinite(Number(r.failures))?Number(r.failures):0,circuit_broken:r.circuit_broken===true});
  }
  // Completed archive source (Owner Instruction #76): file entries whose status is completed/complete/done.
  const completedItems=[];const listed=new Set();const seen3=new Set();
  for(const r of rows){
    const id=r&&typeof r.task_id==='string'?r.task_id.trim():'';
    if(!id||id.length>120)continue;
    listed.add(id);
    if(seen3.has(id)||!COMPLETED.has(String(r.status||'').toLowerCase()))continue;
    seen3.add(id);
    const ca=r.completed_at||r.clocked_out_at||r.completedAt||r.ts||null;
    completedItems.push({task_id:id,title:typeof r.title==='string'?r.title.trim().slice(0,2000):'',completed_at:typeof ca==='string'||typeof ca==='number'?ca:null});
  }
  const archivedActive=(Array.isArray(doc.archived_active)?doc.archived_active:[]).filter(r=>r&&typeof r.task_id==='string').map(r=>({task_id:r.task_id,title:typeof r.title==='string'?r.title.slice(0,2000):'',status:r.status||'open',archive_reason:r.archive_reason||'Page 1 cap',archived_at:r.archived_at||null}));
  return {archivedActive,ids,done,items,completedItems,listed,exclusive:doc.exclusive===true,updatedMs:Number.isFinite(u)?u:0};
}
// Clock-out stamp: a completed entry that has no completed_at yet is stamped (AEDT) the first time the service sees it, then kept stable.
const stamped=new Map();
function stampFor(seat,id){const k=seat+':'+id;if(!stamped.has(k))stamped.set(k,clock.aedt());return stamped.get(k);}
function tsOf(v){if(v==null)return 0;const t=v instanceof Date?v.getTime():Date.parse(String(v));return Number.isFinite(t)?t:0;}
// Pure: completed archive for one seat = completed file entries + completed hub_tasks rows (rows are already lane-filtered).
// Exclusive seats only archive ids their file lists; other seats also archive their lane's recent completed hub rows.
function completedFor(seat,order,doneRows){
  const o=order||emptyOrder();
  const lane=LANES[seat];
  const byId=new Map();
  const add=(id,title,at,source)=>{
    const prev=byId.get(id);
    const iso=at==null?null:(at instanceof Date?at.toISOString():(typeof at==='number'?new Date(at).toISOString():String(at)));
    if(prev){if(!prev.title&&title)prev.title=title;if(!prev.completed_at&&iso)prev.completed_at=iso;if(source==='hub_tasks')prev.source='hub_tasks';return;}
    byId.set(id,{task_id:id,title:title||'',completed_at:iso,source});
  };
  for(const it of (o.completedItems||[]))add(it.task_id,it.title,it.completed_at,'backlog_file');
  for(const r of (doneRows||[])){
    if(!r||!r.task_id||!COMPLETED.has(String(r.status||'').toLowerCase()))continue;
    if(o.exclusive===true&&!(o.listed&&o.listed.has(r.task_id)))continue;
    add(r.task_id,typeof r.title==='string'?r.title.trim():'',r.completed_at,'hub_tasks');
  }
  return [...byId.values()].map((e,i)=>({e,i})).sort((a,b)=>{const d=tsOf(b.e.completed_at)-tsOf(a.e.completed_at);return d!==0?d:a.i-b.i;}).slice(0,COMPLETED_MAX).map(({e},i)=>({id:e.task_id,task_id:e.task_id,ask:e.title||e.task_id,title:e.title||'',seat,lane,lane_number:LANE_NUMBERS[seat],status:'completed',display_status:'completed',completed:true,completed_at:e.completed_at,clocked_out_at:e.completed_at,ts:e.completed_at,source:e.source,position:i+1}));
}
function loadBundled(dir){
  const out={};
  for(const seat of SEATS){
    try{out[seat]=parseOrderFile(fs.readFileSync(path.join(dir||path.join(__dirname,DIR),seat+'.json'),'utf8'),seat)||emptyOrder();}
    catch{out[seat]=emptyOrder();}
  }
  return out;
}

// Archive manifest (chief-backlog/archive-manifest.json): every Page 1 cap / Page 2 cap eviction. Optionally mirrored to ARCHIVE_MANIFEST_PATH (box); never fatal on Render.
function loadManifest(dir){try{return JSON.parse(fs.readFileSync(path.join(dir||path.join(__dirname,DIR),'archive-manifest.json'),'utf8'));}catch{return {updated_at:null,count:0,entries:[]};}}
function mirrorManifest(m){const p=process.env.ARCHIVE_MANIFEST_PATH||'/workspace/notes/.archive-manifest.json';try{fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,JSON.stringify(m,null,2)+'\n',{mode:0o600});return p;}catch{return null;}}
const state={manifest:loadManifest(),orders:loadBundled(),rev:0,source:'bundled',commit:null,refreshedAt:0,lastWebhookAt:0,inflight:null};

// Pure: DB rows (already in Hub V2 priority order) + order file -> active window + backlog.
function compute(seat,rows,order,known,doneRows){
  const out=compute0(seat,rows,order,known,doneRows);
  return layoutTop(seat,applyHold(out,Date.now()));
}
// COB-GROK-77 (Tiffany, 13 Dec 2026): Page 1 position 0 is the UNNUMBERED top working position. It holds the 5-second completed_hold while that
// countdown runs (highest priority), otherwise the most recently claimed active (in-progress) task. Claiming any task snaps it to position 0 and
// the previous top cascades down to queue number 1, old 1 -> 2, and so on. Everything below the top is newest-first; numbering below an occupied
// top is 1,2,3,4 on Page 1 and keeps counting on Pages 2-4 (queue_number). 'slot' stays the raw 1-based row position used for paging.
function layoutTop(seat,out){
  const act=Array.isArray(out.active)?out.active:[];
  if(!act.length)return Object.assign(out,{top_occupied:false});
  const isHold=x=>x.display_status==='completed_hold';
  const isWork=x=>x.display_status==='active'&&x.in_progress;
  const holds=act.map((x,i)=>({x,i})).filter(o=>isHold(o.x)).sort((a,b)=>((b.x.eject_at_ms||0)-(a.x.eject_at_ms||0))||a.i-b.i).map(o=>o.x);
  const works=act.map((x,i)=>({x,i})).filter(o=>isWork(o.x)).sort((a,b)=>(tsOf(b.x.clocked_in_at)-tsOf(a.x.clocked_in_at))||a.i-b.i).map(o=>o.x);
  let rest=act.filter(x=>!isHold(x)&&!isWork(x));
  // Order below the top is the board's own order: Chief of Grok / ChatGPT files are newest-first; Chief of Dots keeps its Owner Instruction #74 append order.
  let marked=false;
  rest=rest.map(x=>{if(x.display_status==='next'||x.display_status==='queued'){const ds=!marked?'next':'queued';if(ds==='next')marked=true;return x.display_status===ds?x:Object.assign({},x,{display_status:ds});}return x;});
  const ordered=[...holds,...works,...rest];
  const topOcc=isHold(ordered[0])||isWork(ordered[0]);
  const placed=ordered.map((x,i)=>{
    const o=Object.assign({},x,{slot:i+1});
    delete o.top_working;delete o.unnumbered;delete o.queue_number;
    if(i===0&&topOcc){o.top_working=true;o.unnumbered=true;}else o.queue_number=topOcc?i:i+1;
    return o;
  });
  return Object.assign(out,{active:placed,top_occupied:topOcc});
}
// Completed hold: entries completed < COMPLETED_HOLD_MS ago stay on Page 1 (green, live countdown) and only then eject to Page 2.
// Hold clock = the later of the file's completed_at and the moment THIS server first observed the completion (webhook / 60s sync can land after the push), so the 5s green hold is always visible.
const observed={};
function effT(e){return Math.max(tsOf(e.completed_at),observed[e.task_id]||0);}
function holdMsNow(){return clock.holdMs();}
function applyHold(out,now){
  const hold=holdMsNow();
  if(!hold||!out.completed||!out.completed.length)return Object.assign(out,{held:[],hold_ms:hold});
  const held=[],rest=[];
  for(const e of out.completed){const t=effT(e);if(t&&now-t<hold&&now-t>=-5000)held.push(e);else rest.push(e);}
  if(!held.length)return Object.assign(out,{held:[],hold_ms:hold});
  const heldItems=held.map(e=>{const t=effT(e);return {id:e.task_id,task_id:e.task_id,ask:e.ask,title:e.title,status:'completed',display_status:'completed_hold',completed:true,completed_at:e.completed_at,clocked_out_at:e.clocked_out_at||e.completed_at,lane:out.lane,lane_number:LANE_NUMBERS[out.seat],dashboard_push:true,hold_ms:hold,eject_at:new Date(t+hold).toISOString(),eject_at_ms:t+hold,hold_remaining_ms:Math.max(0,t+hold-now),held_on_page1:true,source:e.source};});
  const pin1=out.active.length&&out.active[0].display_status==='active'&&out.active[0].in_progress?[out.active[0]]:[];const merged=[...heldItems,...pin1,...(pin1.length?out.active.slice(1):out.active)].map((x,i)=>Object.assign({},x,{slot:i+1}));
  const active=merged.slice(0,WINDOW);const overflow=merged.slice(WINDOW).map((x,i)=>Object.assign({},x,{slot:undefined,position:(out.backlog?out.backlog.length:0)+i+1,display_status:'backlog'}));
  return Object.assign(out,{active,activeCount:active.length,backlog:[...overflow.filter(x=>x.display_status==='backlog'&&!x.held_on_page1),...(out.backlog||[])],backlogCount:(out.backlogCount||0)+overflow.length,completed:rest,completedCount:rest.length,held:heldItems,hold_ms:hold});
}
function compute0(seat,rows,order,known,doneRows){
  const o=order||emptyOrder();
  const completed=completedFor(seat,o,doneRows);
  const doneIds=new Set((doneRows||[]).filter(r=>r&&r.task_id&&DONE.has(String(r.status||'').toLowerCase())).map(r=>r.task_id));
  // Exclusive list (Chief of Grok clean-up, preview): the file is the whole list.
  // Only entries in the file are shown, in file order, with the file's titles.
  // Other open lane rows in hub_tasks are neither shown nor changed.
  if(o.exclusive===true){
    const dbById=new Map((rows||[]).filter(r=>r&&r.task_id).map(r=>[r.task_id,r]));
    const keep=(o.items||[]).filter(it=>{const d=dbById.get(it.task_id);return !doneIds.has(it.task_id)&&(!d||OPEN.has(d.status));});
    const laneX=LANES[seat];
    let nextX=false;
    const itemX=(it,extra0)=>{const extra=Object.assign({},ownerFields(seat,it),extra0);const d=dbById.get(it.task_id);const claimed=(!!d&&d.status==='claimed')||it.status==='in_progress';const autoX=it.auto_claimed===true;const title=it.title||(d&&d.title)||it.task_id;return Object.assign({id:it.task_id,task_id:it.task_id,ask:title,title,status:claimed?'active':'queued',lane:laneX,lane_number:LANE_NUMBERS[seat],dashboard_push:true,completed:false},claimed?{in_progress:true,auto_claimed:autoX||undefined,clocked_in_at:it.clocked_in_at||(d&&d.claimed_at?clock.aedt(d.claimed_at):null)||stampFor(seat,'in:'+it.task_id)}:{},extra);};
    const brokenX=it=>isBroken(seat,it);const firstOkX=keep.findIndex(it=>!brokenX(it));
    const anyActiveX=keep.some(it=>{if(brokenX(it))return false;const d=dbById.get(it.task_id);return (d&&d.status==='claimed')||it.status==='in_progress';});
    const activeX=keep.slice(0,WINDOW).map((it0,i)=>{const d=dbById.get(it0.task_id);const auto=!anyActiveX&&i===firstOkX&&firstOkX>=0;const it=auto?Object.assign({},it0,{status:'in_progress',auto_claimed:true}):it0;let ds=(d&&d.status==='claimed')||it.status==='in_progress'?'active':'queued';if(ds==='queued'&&!nextX){ds='next';nextX=true;}return itemX(it,Object.assign({slot:i+1,display_status:brokenX(it)?'flagged':ds},idleFields(seat,it)));});
    /* Slot 1 pin: the single active in-progress task always sits in slot 1; everything else shifts down in order. */
    {const ai=activeX.findIndex(x=>x.display_status==='active'&&x.in_progress);if(ai>0){const [pin]=activeX.splice(ai,1);activeX.unshift(pin);activeX.forEach((x,i)=>{x.slot=i+1;});}
     const seen1=false;void seen1;}
    const backlogX=keep.slice(WINDOW).map((it,i)=>itemX(it,{position:i+1,display_status:'backlog'}));
    return {seat,lane:laneX,window:WINDOW,activeCount:activeX.length,backlogCount:backlogX.length,active:activeX,backlog:backlogX,completed,completedCount:completed.length,exclusive:true};
  }
  const rank=new Map(o.ids.map((id,i)=>[id,i]));
  // NPS-212 (3-chief parity): voice-to-task writes a new entry straight into chief-backlog/<seat>.json. For Chief of Dots / Chief of
  // ChatGPT (non-exclusive seats) that entry has no hub_tasks row yet, so it used to be invisible. File entries that are still open and
  // have NO hub_tasks row at all (any status, any lane, so finished/other-lane tasks are never resurrected) now show on the board.
  const virt=known instanceof Set?(o.items||[]).filter(it=>!known.has(it.task_id)&&!o.done.has(it.task_id)).map(it=>({task_id:it.task_id,title:it.title,status:it.status==='in_progress'?'claimed':'open',clocked_in_at:it.clocked_in_at,assigned_to:LANES[seat],created_at:null,file_only:true})):[];
  const open=[...(rows||[]).filter(r=>r&&OPEN.has(r.status)&&!o.done.has(r.task_id)&&!doneIds.has(r.task_id)),...virt.filter(v=>!doneIds.has(v.task_id))];
  // A task NOT in the ranked order file that was created AFTER the file was last authored is a fresh request:
  // it goes above the ranked list, newest first (so the newest request is #1). Before, every unranked task sorted
  // last (Infinity), behind all ranked tasks and normally past slot 20, so a newer request could never become #1.
  // Unranked tasks older than the file (or with no created_at) keep the legacy position after the ranked ones.
  const ts=r=>{const t=r&&r.created_at?new Date(r.created_at).getTime():0;return Number.isFinite(t)?t:0;};
  const fresh=r=>!rank.has(r.task_id)&&ts(r)>(o.updatedMs||0);
  const sorted=open.map((r,i)=>({r,i})).sort((a,b)=>{
    const fa=fresh(a.r),fb=fresh(b.r);
    if(fa||fb){if(fa!==fb)return fa?-1:1;const d=ts(b.r)-ts(a.r);return d!==0?d:a.i-b.i;}
    const ra=rank.has(a.r.task_id)?rank.get(a.r.task_id):Infinity, rb=rank.has(b.r.task_id)?rank.get(b.r.task_id):Infinity;
    return ra!==rb?(ra<rb?-1:1):a.i-b.i;
  }).map(x=>x.r);
  const lane=LANES[seat];
  let nextMarked=false;
  const item=(r,extra)=>Object.assign({id:r.task_id,task_id:r.task_id,ask:r.title||r.task_id,title:r.title||'',status:r.status==='claimed'?'active':'queued',lane,lane_number:LANE_NUMBERS[seat],dashboard_push:true,completed:false},r.status==='claimed'?{in_progress:true,auto_claimed:r.auto_claimed||undefined,clocked_in_at:r.clocked_in_at||(r.claimed_at?clock.aedt(r.claimed_at):null)||stampFor(seat,'in:'+r.task_id)}:{},r.file_only?{source:'backlog_file'}:{},extra);
  const anyClaimed=sorted.some(r=>r.status==='claimed');
  const active=sorted.slice(0,WINDOW).map((r0,i)=>{
    const r=(!anyClaimed&&i===0)?Object.assign({},r0,{status:'claimed',auto_claimed:true}):r0;
    let ds=r.status==='claimed'?'active':'queued';
    if(ds==='queued'&&!nextMarked){ds='next';nextMarked=true;}
    return item(r,{slot:i+1,display_status:ds});
  });
  const backlog=sorted.slice(WINDOW).map((r,i)=>item(r,{position:i+1,display_status:'backlog'}));
  return {seat,lane,window:WINDOW,activeCount:active.length,backlogCount:backlog.length,active,backlog,completed,completedCount:completed.length};
}

async function readLaneRows(c){
  const lanes=SEATS.map(s=>LANES[s]);
  const q=await c.query("SELECT task_id,title,status,assigned_to,created_at FROM hub_tasks WHERE assigned_to = ANY($1) AND status IN ('open','claimed','parked') ORDER BY priority DESC, created_at, task_id",[lanes]); // 'parked' rows are carried so an exclusive list can drop a parked entry (compute() only shows open/claimed)
  return (q&&Array.isArray(q.rows)?q.rows:[]);
}
// Owner Instruction #77: every completed request from all three chief boards is routed into Chief Dot's completed section (completed.dot),
// tagged with the chief board it came from. completed.grok / completed.astra stay as empty arrays so existing consumers keep working.
const CHIEF_LABELS=Object.freeze({dot:'Chief of Dots',grok:'Chief of Grok',astra:'Chief of ChatGPT',claude:'Chief of Claude'});
const COMPLETED_VISIBLE=10; // standing default: 10 completed tasks visible at a time (5 left / 5 right on Page 2)
const COMPLETED_PER_SIDE=5;
function routeCompleted(perSeat){
  const merged=[];
  for(const seat of SEATS)for(const e of ((perSeat&&perSeat[seat])||[]))merged.push(Object.assign({},e,{source_seat:seat,chief_label:CHIEF_LABELS[seat],routed_to:'dot'}));
  merged.sort((a,b)=>{const d=tsOf(b.completed_at)-tsOf(a.completed_at);return d!==0?d:(SEATS.indexOf(a.source_seat)-SEATS.indexOf(b.source_seat))||(a.position-b.position);});
  const dot=merged.slice(0,COMPLETED_MAX).map((e,i)=>Object.assign(e,{position:i+1,slot:i<COMPLETED_VISIBLE?i+1:null,visible:i<COMPLETED_VISIBLE}));
  return {dot,grok:[],astra:[],claude:[],bySource:Object.fromEntries(SEATS.map(s=>[s,dot.filter(x=>x.source_seat===s).length])),total:dot.length,dropped:merged.length-dot.length};
}
// Completed hub_tasks rows per lane (read-only SELECT; newest first, capped). Failure -> no DB-sourced archive, never an error.
async function readDoneRows(c){
  try{
    const q=await c.query("SELECT task_id,title,status,assigned_to,completed_at FROM hub_tasks WHERE assigned_to = ANY($1) AND status IN ('completed','complete','done') ORDER BY completed_at DESC NULLS LAST, task_id LIMIT 500",[SEATS.map(s=>LANES[s])]);
    return (q&&Array.isArray(q.rows)?q.rows:[]);
  }catch{return [];}
}
// NPS-212: tasks parked by an expired worker lease, per Chief seat (same lane mapping for all three seats). Parked tasks are not open,
// so they leave the 1-20 slots (backlog #1 promotes) and wait here for a manual unpark; they are never retried automatically.
async function parkedQueues(c){
  const out={};for(const seat of SEATS)out[seat]={lane:LANES[seat],count:0,items:[]};
  try{
    const q=await c.query("SELECT task_id,title,status,assigned_to,parked_at,parked_reason,parked_worker,parked_runtime_seconds,parked_alert_status FROM hub_tasks WHERE assigned_to = ANY($1) AND status = 'parked' ORDER BY parked_at DESC",[SEATS.map(s=>LANES[s])]);
    for(const r of (q&&Array.isArray(q.rows)?q.rows:[])){
      if(!r||r.status!=='parked')continue;
      const seat=SEATS.find(s=>LANES[s]===r.assigned_to);if(!seat)continue;
      out[seat].items.push({task_id:r.task_id,title:r.title||'',parked_at:r.parked_at,reason:r.parked_reason,worker:r.parked_worker,elapsed_runtime_seconds:r.parked_runtime_seconds,alert_status:r.parked_alert_status,release:'POST /hub/unpark'});
      out[seat].count++;
    }
  }catch{}
  return out;
}
// Every task id that has ever had a hub_tasks row (any status/lane) among the ids the order files list.
async function readKnownIds(c){
  try{
    const ids=[...new Set(SEATS.flatMap(s=>(state.orders[s]&&state.orders[s].items||[]).map(i=>i.task_id)))];
    if(!ids.length)return new Set();
    const q=await c.query("SELECT task_id FROM hub_tasks WHERE task_id = ANY($1)",[ids]);
    return new Set((q&&Array.isArray(q.rows)?q.rows:[]).map(r=>r.task_id));
  }catch{return undefined;}
}
async function rollingQueues(c){
  const rows=await readLaneRows(c);
  const known=await readKnownIds(c);
  const doneRows=await readDoneRows(c);
  const out={};
  for(const seat of SEATS)out[seat]=compute(seat,rows.filter(r=>r.assigned_to===LANES[seat]),state.orders[seat],known,doneRows.filter(r=>r.assigned_to===LANES[seat]));
  return out;
}
// Numeric (<=20 digits) signature so the dashboard long-poll wakes on any lane task change or order refresh.
async function signature(q){
  let n='0',m='0';
  try{const r=await q("SELECT count(*)::text AS n, coalesce(floor(extract(epoch from max(updated_at))*1000),0)::bigint::text AS m, coalesce(string_agg(task_id||':'||status, ',' ORDER BY task_id),'') AS s FROM hub_tasks WHERE assigned_to = ANY($1)",[SEATS.map(s=>LANES[s])]);const row=r&&r.rows&&r.rows[0];if(row){n=String(row.n??'0');m=String(row.m??'0')+'|'+String(row.s??'');}}catch{}
  let holdKey='';
  try{const hold=holdMsNow(),now=Date.now();if(hold)holdKey=SEATS.flatMap(s=>((state.orders[s]&&state.orders[s].completedItems)||[]).filter(e=>{const t=tsOf(e.completed_at);return t&&now-t<hold&&now-t>=-5000;}).map(e=>s+':'+e.task_id)).join(',');}catch{}
  return n+'|'+m+'|'+state.rev+(holdKey?'|h:'+holdKey:'');
}
function combine(cursor,sig){
  const h=crypto.createHash('sha256').update(String(cursor)+'#'+sig).digest('hex').slice(0,13);
  return String(BigInt('0x'+h));
}

function contentsUrl(seat,ref){
  if(!SEATS.includes(seat))throw Error('bad seat');
  const r=ref&&/^[0-9a-f]{40}$/.test(ref)?ref:BRANCH;
  return 'https://api.github.com/repos/'+REPO+'/contents/'+DIR+'/'+seat+'.json?ref='+r;
}
function rawUrl(seat,ref){
  if(!SEATS.includes(seat)&&seat!=='archive-manifest')throw Error('bad seat');
  const r=ref&&/^[0-9a-f]{40}$/.test(ref)?ref:BRANCH;
  // A branch ref is CDN-cached by raw.githubusercontent.com for ~5 min, so a boot/60s refresh could re-read a stale board; a unique query string bypasses that cache (commit-sha refs are immutable).
  const bust=r===BRANCH?'?cb='+Date.now():'';
  return 'https://raw.githubusercontent.com/'+REPO+'/'+r+'/'+DIR+'/'+seat+'.json'+bust;
}
// Reads the three order files from GitHub (public repo, no credential). Keeps the old order on any failure.
async function refresh(opts){
  const o=opts||{};
  const f=o.fetch||globalThis.fetch;
  if(typeof f!=='function')return {ok:false,error:'no fetch'};
  const next={};
  for(const seat of SEATS){
    try{
      // raw.githubusercontent.com first (not subject to the shared-IP REST API rate limit that 403s on Render), REST API as fallback.
      let res=await f(rawUrl(seat,o.ref),{headers:{'User-Agent':'ap05e-receipt-service'},redirect:'manual'}).catch(()=>null);
      if(!res||(!res.ok&&res.status!==404))res=await f(contentsUrl(seat,o.ref),{headers:{Accept:'application/vnd.github.raw+json','User-Agent':'ap05e-receipt-service','X-GitHub-Api-Version':'2022-11-28'},redirect:'manual'});
      if(res&&res.status===404){next[seat]=emptyOrder();continue;}
      if(!res||!res.ok)return {ok:false,error:'github read failed ('+(res&&res.status)+')'};
      const parsed=parseOrderFile(await res.text(),seat);
      if(!parsed)return {ok:false,error:'invalid '+seat+' order file'};
      next[seat]=parsed;
    }catch{return {ok:false,error:'github read failed'};}
  }
  // A seat pinned to an exclusive bundled list is not replaced by a non-exclusive
  // copy read from GitHub main (main keeps the previous list until the owner approves).
  for(const seat of SEATS){const cur=state.orders[seat];if(cur&&cur.exclusive===true&&!(next[seat]&&next[seat].exclusive===true))next[seat]=cur;}
  try{
    let mr=await f(rawUrl('archive-manifest',o.ref).replace('/archive-manifest.json','/archive-manifest.json'),{headers:{'User-Agent':'ap05e-receipt-service'},redirect:'manual'}).catch(()=>null);
    if(mr&&mr.ok){const mj=JSON.parse(await mr.text());if(mj&&Array.isArray(mj.entries)){state.manifest=mj;mirrorManifest(mj);}}
  }catch{}
  if(state.refreshedAt>0&&state.source==='github'){for(const sd of SEATS){const prev=new Set(((state.orders[sd]&&state.orders[sd].completedItems)||[]).map(x=>x.task_id));for(const c of ((next[sd]&&next[sd].completedItems)||[]))if(!prev.has(c.task_id)&&!observed[c.task_id])observed[c.task_id]=Date.now();}}
  state.orders=next;state.rev++;state.source='github';state.commit=o.ref&&/^[0-9a-f]{40}$/.test(o.ref)?o.ref:null;state.refreshedAt=Date.now();
  return {ok:true,rev:state.rev};
}
function maybeBackgroundRefresh(now){
  const t=now||Date.now();
  if(state.inflight||t-state.refreshedAt<REFRESH_MS)return;
  state.refreshedAt=t; // throttle even on failure
  state.inflight=refresh().catch(()=>{}).finally(()=>{state.inflight=null;});
}

// GitHub push webhook. The payload is only a trigger: queue order is re-read from GitHub itself.
// If CHIEF_BACKLOG_WEBHOOK_SECRET is set, X-Hub-Signature-256 must match.
function verifySignature(raw,header,secret){
  if(!secret)return true;
  const m=/^sha256=([0-9a-f]{64})$/.exec(String(header||''));
  if(!m)return false;
  const want=crypto.createHmac('sha256',secret).update(raw).digest();
  const got=Buffer.from(m[1],'hex');
  return got.length===want.length&&crypto.timingSafeEqual(got,want);
}
function readRaw(req,max){
  return new Promise((resolve,reject)=>{let n=0;const parts=[];
    req.on('data',d=>{n+=d.length;if(n>max){reject(Object.assign(Error('too large'),{code:413}));req.destroy();}else parts.push(d);});
    req.on('end',()=>resolve(Buffer.concat(parts)));req.on('error',reject);});
}
async function handleWebhook({req,env,fetch,now}){
  if(req.method!=='POST')return {status:405,body:{ok:false,error:'method not allowed'}};
  const raw=await readRaw(req,1024*1024);
  if(!verifySignature(raw,req.headers['x-hub-signature-256'],env.CHIEF_BACKLOG_WEBHOOK_SECRET))return {status:401,body:{ok:false,error:'bad signature'}};
  const event=String(req.headers['x-github-event']||'');
  if(event==='ping')return {status:200,body:{ok:true,pong:true}};
  if(event!=='push')return {status:202,body:{ok:true,ignored:event||'unknown'}};
  let p;try{p=JSON.parse(raw.toString('utf8'));}catch{return {status:400,body:{ok:false,error:'invalid json'}};}
  if(!p||!p.repository||p.repository.full_name!==REPO||p.ref!=='refs/heads/'+BRANCH)return {status:202,body:{ok:true,ignored:'not '+REPO+'@'+BRANCH}};
  const t=now||Date.now();
  if(t-state.lastWebhookAt<MIN_WEBHOOK_GAP_MS)return {status:202,body:{ok:true,ignored:'throttled'}};
  state.lastWebhookAt=t;
  const ref=typeof p.after==='string'&&/^[0-9a-f]{40}$/.test(p.after)?p.after:undefined;
  const r=await refresh({ref,fetch});
  if(!r.ok)return {status:502,body:{ok:false,error:r.error}};
  return {status:200,body:{ok:true,refreshed:true,rev:r.rev}};
}
// Owner / delegation tag shown on every Page 1 card: 'From: <delegator> -> To: <assignee>' when delegated, otherwise 'Self'.
const SEAT_BY_NAME={dot:'dot',dots:'dot','chief of dots':'dot',grok:'grok','chief of grok':'grok',astra:'astra',chatgpt:'astra','chief of chatgpt':'astra',claude:'claude','chief of claude':'claude'};
function personName(v,seat){const k=String(v||'').trim();if(!k)return CHIEF_LABELS[seat];const sd=SEAT_BY_NAME[k.toLowerCase()];return sd?CHIEF_LABELS[sd]:k;}
function ownerFields(seat,it){const asg=personName(it.assignee,seat);const del=String(it.delegated_by||'').trim()?personName(it.delegated_by,seat):'';const delegated=!!del&&del!==asg;
  return {assignee:asg,delegated_by:delegated?del:null,delegated,owner_tag:delegated?'From: '+del+' \u2192 To: '+asg:'Self'+(String(it.assignee||'').trim()&&asg!==CHIEF_LABELS[seat]?' ('+asg+')':'')};}
// ---- Universal idle loop + circuit breaker (13 Dec 2026) ----
const idle={doneSeen:{},seats:{},alerts:[],alerted:new Set(),failures:{},probe:null,timer:null,startedAt:null,startedAedt:null};
function setLaneProbe(fn){idle.probe=typeof fn==='function'?fn:null;}
function failCount(seat,it){const m=(idle.failures[seat]||{})[it.task_id];return Math.max(Number(it.failures)||0,m?m.count:0);}
function isBroken(seat,it){return !!it&&(it.circuit_broken===true||failCount(seat,it)>=2);}
function idleFields(seat,it){const st=idle.seats[seat];const out={};
  if(isBroken(seat,it)){out.circuit_broken=true;out.flagged_for_owner=true;out.failures=failCount(seat,it);}
  if(st&&st.claim&&st.claim.task_id===it.task_id){out.idle_claimed=true;out.claimed_by=st.claim.claimed_by;out.idle_claimed_at=st.claim.claimed_at_aedt;}
  return out;}
function idleSeat(seat){return idle.seats[seat]||(idle.seats[seat]={polls:0,claims_total:0,claim:null,last_poll_at:null,last_poll_aedt:null,last_decision:null,skipped_circuit_broken:[]});}
function alert(type,seat,task_id,extra){const key=type+'|'+seat+'|'+task_id;if(idle.alerted.has(key))return null;idle.alerted.add(key);
  const a=Object.assign({type,seat,board_name:CHIEF_LABELS[seat],task_id,at:new Date().toISOString(),at_aedt:clock.aedt(),flagged_for_owner:true},extra||{});idle.alerts.unshift(a);if(idle.alerts.length>50)idle.alerts.length=50;return a;}
// Circuit breaker: record a task failure; at 2 failures the task is circuit-broken, skipped by the idle loop and flagged for Tiffany.
function recordFailure(seat,task_id,reason){
  if(!SEATS.includes(seat)||typeof task_id!=='string'||!task_id)return {ok:false,error:'bad seat/task'};
  const m=(idle.failures[seat]=idle.failures[seat]||{});const e=m[task_id]||(m[task_id]={count:0,last_at:null,reason:null});
  e.count++;e.last_at=clock.aedt();e.reason=typeof reason==='string'?reason.slice(0,300):null;
  let flagged=null;if(e.count>=2)flagged=alert('task.circuit_broken',seat,task_id,{failures:e.count,reason:e.reason,message:'Task failed twice and was skipped by the idle loop - flagged to Tiffany'});
  const st=idleSeat(seat);if(st.claim&&st.claim.task_id===task_id&&e.count>=2)st.claim=null;
  return {ok:true,seat,task_id,failures:e.count,circuit_broken:e.count>=2,flagged_for_owner:e.count>=2,alert:flagged};
}
// One tick of the idle loop for all three Chief boards. Never starts a task while one is active / in flight in the lane.
async function idleTick(now){
  const out={};
  for(const seat of SEATS){
    const st=idleSeat(seat);const o=state.orders[seat]||emptyOrder();
    st.polls++;st.last_poll_at=new Date(now||Date.now()).toISOString();st.last_poll_aedt=clock.aedt(now||Date.now());
    const items=(o.items||[]);
    const broken=items.filter(it=>isBroken(seat,it));
    st.skipped_circuit_broken=broken.map(it=>it.task_id);
    for(const it of broken)alert('task.circuit_broken',seat,it.task_id,{failures:failCount(seat,it),message:'Task failed twice and was skipped by the idle loop - flagged to Tiffany'});
    if(st.claim&&!items.some(it=>it.task_id===st.claim.task_id&&!isBroken(seat,it)))st.claim=null; // completed / removed / circuit-broken
    // Autopilot progress tracking: a newly completed task resets the watchdog.
    {const doneNow=new Set((o.completedItems||[]).map(x=>x.task_id));const prevDone=idle.doneSeen[seat];if(prevDone){for(const id of doneNow)if(!prevDone.has(id)){autopilot.noteProgress(seat,now||Date.now());break;}}idle.doneSeen[seat]=doneNow;}
    autopilot.reconcile(seat,now||Date.now());
    let busy=false;try{busy=idle.probe?!!(await idle.probe(seat)):false;}catch{busy=false;}
    const d=autopilot.canClaim(seat)?clock.idleDecision({seat,items:items.filter(it=>!isBroken(seat,it)),laneBusy:busy,existingClaim:st.claim}):{action:'none',reason:'watchdog_off_chief_parked'};
    st.last_decision=d.reason;
    if(d.action==='claim'){st.claim={task_id:d.task_id,claimed_by:d.claimed_by,claimed_at:new Date(now||Date.now()).toISOString(),claimed_at_aedt:clock.aedt(now||Date.now()),rule:'chief-only exclusive claim'};st.claims_total++;state.rev++;}
    out[seat]={decision:d.reason,task_id:d.task_id||null};
  }
  return out;
}
// Watchdog hooks: how many open (not finished, not circuit-broken) tasks a board has, and a forced restart that claims the next pending task.
autopilot.configure({
  // Tasks the board currently shows as in progress (undefined until the board has been read at least once from GitHub).
  inProgressTask:(seat)=>{const o=state.orders[seat];if(!o||(state.source==='bundled'&&!state.commit&&!o.items.length))return undefined;return (o.items||[]).filter(it=>clock.IN_PROGRESS.has(String(it.status||'').toLowerCase())).map(it=>it.task_id);},
  pendingCount:(seat)=>((state.orders[seat]||emptyOrder()).items||[]).filter(it=>!isBroken(seat,it)).length,
  forceClaim:(seat)=>{if(!autopilot.canClaim(seat))return null;const st=idleSeat(seat);const items=((state.orders[seat]||emptyOrder()).items||[]).filter(it=>!isBroken(seat,it));if(!items.length)return null;
    const next=items.find(it=>!clock.IN_PROGRESS.has(String(it.status||'').toLowerCase())&&!(st.claim&&st.claim.task_id===it.task_id))||items[0];
    const nowMs=Date.now();st.claim={task_id:next.task_id,claimed_by:clock.CHIEF_OWNER[seat],claimed_at:new Date(nowMs).toISOString(),claimed_at_aedt:clock.aedt(nowMs),rule:'watchdog restart'};st.claims_total++;st.last_decision='watchdog_restart_claim';state.rev++;return next.task_id;}
});
function startIdleLoop(ms){
  if(idle.timer)return idle.timer;
  const every=Number(ms)>=50?Number(ms):clock.idlePollMs();
  idle.startedAt=new Date().toISOString();idle.startedAedt=clock.aedt();
  idle.timer=setInterval(()=>{idleTick(Date.now()).catch(()=>{});},every);if(idle.timer.unref)idle.timer.unref();
  const t0=setTimeout(()=>{idleTick(Date.now()).catch(()=>{});},500);if(t0.unref)t0.unref(); // first poll shortly after boot
  return idle.timer;
}
function stopIdleLoop(){if(idle.timer){clearInterval(idle.timer);idle.timer=null;}}
function idleStatus(){
  return {ok:true,idle_poll_ms:clock.idlePollMs(),running:!!idle.timer,started_at:idle.startedAt,started_at_aedt:idle.startedAedt,lease_seconds:require('./laneRules').AGENT_LANE_LEASE_SECONDS,rules:['chief-only exclusive claim','240s worker lease','intra-lane help (same lane only)','1 active + 1 pending per agent, 3 agents per lane','circuit breaker: skip after 2 failures'],
    seats:Object.fromEntries(SEATS.map(s=>[s,Object.assign({board_name:CHIEF_LABELS[s]},idleSeat(s))])),
    circuit_broken:SEATS.flatMap(s=>(state.orders[s].items||[]).filter(it=>isBroken(s,it)).map(it=>({seat:s,board_name:CHIEF_LABELS[s],task_id:it.task_id,failures:failCount(s,it),flagged_for_owner:true}))),
    alerts:idle.alerts};
}
function status(){return {idle_loop:{poll_ms:clock.idlePollMs(),running:!!idle.timer},completed_hold_ms:clock.holdMs(),completed_max:COMPLETED_MAX,source:state.source,commit:state.commit,rev:state.rev,order_counts:Object.fromEntries(SEATS.map(s=>[s,state.orders[s].ids.length]))};}
// Self-running background sync: re-reads the three board files from GitHub main on a timer (in addition to the push webhook), so clock-in/out edits land even if a webhook is missed.
let bgTimer=null;
function startBackgroundSync(ms){
  if(bgTimer)return bgTimer;
  const every=Math.max(30000,Number(ms)||60000);
  bgTimer=setInterval(()=>{if(!state.inflight){state.inflight=refresh().catch(()=>{}).finally(()=>{state.inflight=null;});}},every);
  if(bgTimer.unref)bgTimer.unref();
  return bgTimer;
}
// Hidden archive view (GET /hub/chief-tasks/archive): archived active tasks per board + the manifest. Not shown on Page 1.
function archiveView(){
  const boards={};
  for(const s of SEATS){const o=state.orders[s]||emptyOrder();boards[s]={board_name:CHIEF_LABELS[s],page1_cap:WINDOW,archived_active:(o.archivedActive||[]).map(x=>Object.assign({board_name:CHIEF_LABELS[s]},x))};}
  const m=state.manifest||{entries:[]};
  return {ok:true,hidden:true,page1_cap:WINDOW,page2_cap:COMPLETED_MAX,boards,manifest:{updated_at:m.updated_at||null,count:(m.entries||[]).length,entries:m.entries||[]}};
}
function _setOrders(o){state.orders=Object.assign(Object.fromEntries(SEATS.map(s=>[s,emptyOrder()])),o);state.rev++;}

module.exports={layoutTop,idleTick,startIdleLoop,stopIdleLoop,idleStatus,recordFailure,setLaneProbe,isBroken,_idle:idle,archiveView,mirrorManifest,loadManifest,COMPLETED_MAX,applyHold,startBackgroundSync,stampFor,WINDOW,COMPLETED,COMPLETED_VISIBLE,COMPLETED_PER_SIDE,CHIEF_LABELS,routeCompleted,completedFor,LANES,SEATS,parkedQueues,parseOrderFile,loadBundled,compute,rollingQueues,signature,combine,refresh,maybeBackgroundRefresh,verifySignature,handleWebhook,status,contentsUrl,rawUrl,_setOrders,_state:state};
