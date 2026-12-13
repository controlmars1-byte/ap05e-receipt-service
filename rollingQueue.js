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
const path=require('path');
const crypto=require('crypto');

const WINDOW=20;
const LANES=Object.freeze({dot:'DOT_CHIEF',astra:'ASTRA',grok:'MASTER_GROK'});
const LANE_NUMBERS=Object.freeze({dot:1,astra:1,grok:6});
const SEATS=Object.freeze(Object.keys(LANES));
const REPO='controlmars1-byte/ap05e-receipt-service';
const BRANCH='main';
const DIR='chief-backlog';
const OPEN=new Set(['open','claimed']);
const DONE=new Set(['completed','complete','done','reviewed','cancelled']);
// Statuses that mean "finished successfully": these entries are archived on Page 2 (completed.<seat>) instead of just disappearing.
const COMPLETED=new Set(['completed','complete','done']);
const COMPLETED_MAX=100;
const REFRESH_MS=5*60*1000;
const MIN_WEBHOOK_GAP_MS=3000;

function emptyOrder(){return {ids:[],done:new Set(),items:[],completedItems:[],listed:new Set(),exclusive:false,updatedMs:0};}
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
    if(!DONE.has(String(r.status||'').toLowerCase()))items.push({task_id:id,title:typeof r.title==='string'?r.title.trim().slice(0,2000):'',status:String(r.status||'open').toLowerCase(),clocked_in_at:typeof r.clocked_in_at==='string'?r.clocked_in_at:null});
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
  return {ids,done,items,completedItems,listed,exclusive:doc.exclusive===true,updatedMs:Number.isFinite(u)?u:0};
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

const state={orders:loadBundled(),rev:0,source:'bundled',commit:null,refreshedAt:0,lastWebhookAt:0,inflight:null};

// Pure: DB rows (already in Hub V2 priority order) + order file -> active window + backlog.
function compute(seat,rows,order,known,doneRows){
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
    const itemX=(it,extra)=>{const d=dbById.get(it.task_id);const claimed=(!!d&&d.status==='claimed')||it.status==='in_progress';const autoX=it.auto_claimed===true;const title=it.title||(d&&d.title)||it.task_id;return Object.assign({id:it.task_id,task_id:it.task_id,ask:title,title,status:claimed?'active':'queued',lane:laneX,lane_number:LANE_NUMBERS[seat],dashboard_push:true,completed:false},claimed?{in_progress:true,auto_claimed:autoX||undefined,clocked_in_at:it.clocked_in_at||(d&&d.claimed_at?clock.aedt(d.claimed_at):null)||stampFor(seat,'in:'+it.task_id)}:{},extra);};
    const anyActiveX=keep.some(it=>{const d=dbById.get(it.task_id);return (d&&d.status==='claimed')||it.status==='in_progress';});
    const activeX=keep.slice(0,WINDOW).map((it0,i)=>{const d=dbById.get(it0.task_id);const auto=!anyActiveX&&i===0;const it=auto?Object.assign({},it0,{status:'in_progress',auto_claimed:true}):it0;let ds=(d&&d.status==='claimed')||it.status==='in_progress'?'active':'queued';if(ds==='queued'&&!nextX){ds='next';nextX=true;}return itemX(it,{slot:i+1,display_status:ds});});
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
const CHIEF_LABELS=Object.freeze({dot:'Chief of Dots',grok:'Chief of Grok',astra:'Chief of ChatGPT'});
const COMPLETED_VISIBLE=10; // standing default: 10 completed tasks visible at a time (5 left / 5 right on Page 2)
const COMPLETED_PER_SIDE=5;
function routeCompleted(perSeat){
  const merged=[];
  for(const seat of SEATS)for(const e of ((perSeat&&perSeat[seat])||[]))merged.push(Object.assign({},e,{source_seat:seat,chief_label:CHIEF_LABELS[seat],routed_to:'dot'}));
  merged.sort((a,b)=>{const d=tsOf(b.completed_at)-tsOf(a.completed_at);return d!==0?d:(SEATS.indexOf(a.source_seat)-SEATS.indexOf(b.source_seat))||(a.position-b.position);});
  const dot=merged.slice(0,COMPLETED_MAX).map((e,i)=>Object.assign(e,{position:i+1,slot:i<COMPLETED_VISIBLE?i+1:null,visible:i<COMPLETED_VISIBLE}));
  return {dot,grok:[],astra:[],bySource:Object.fromEntries(SEATS.map(s=>[s,((perSeat&&perSeat[s])||[]).length])),total:merged.length};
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
  return n+'|'+m+'|'+state.rev;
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
  if(!SEATS.includes(seat))throw Error('bad seat');
  const r=ref&&/^[0-9a-f]{40}$/.test(ref)?ref:BRANCH;
  return 'https://raw.githubusercontent.com/'+REPO+'/'+r+'/'+DIR+'/'+seat+'.json';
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
function status(){return {source:state.source,commit:state.commit,rev:state.rev,order_counts:Object.fromEntries(SEATS.map(s=>[s,state.orders[s].ids.length]))};}
// Self-running background sync: re-reads the three board files from GitHub main on a timer (in addition to the push webhook), so clock-in/out edits land even if a webhook is missed.
let bgTimer=null;
function startBackgroundSync(ms){
  if(bgTimer)return bgTimer;
  const every=Math.max(30000,Number(ms)||60000);
  bgTimer=setInterval(()=>{if(!state.inflight){state.inflight=refresh().catch(()=>{}).finally(()=>{state.inflight=null;});}},every);
  if(bgTimer.unref)bgTimer.unref();
  return bgTimer;
}
function _setOrders(o){state.orders=o;state.rev++;}

module.exports={PRIMARY_DIRECTIVE:clock.PRIMARY_DIRECTIVE,startBackgroundSync,stampFor,WINDOW,COMPLETED,COMPLETED_VISIBLE,COMPLETED_PER_SIDE,CHIEF_LABELS,routeCompleted,completedFor,LANES,SEATS,parkedQueues,parseOrderFile,loadBundled,compute,rollingQueues,signature,combine,refresh,maybeBackgroundRefresh,verifySignature,handleWebhook,status,contentsUrl,rawUrl,_setOrders,_state:state};
