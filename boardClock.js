'use strict';
// Chief board clock-in / clock-out (Owner Instruction: automatic clock cycle, 13 Dec 2026).
// Pure helpers shared by the server (in-memory stamping), scripts/normalize-chief-boards.js (GitHub Action) and the CLI.
//   open / queued            -> completed:false, stays in active slots 1-20
//   in_progress / claimed    -> clocked in (clocked_in_at), completed:false, stays in active slots, board lights green
//   completed / complete / done -> clocked out (completed_at + clocked_out_at, AEDT), removed from active, appended to doc.completed
// Remaining active entries are renumbered slot 1..N. Idempotent: a normalized document is returned unchanged.
const TZ='Australia/Melbourne';
// Completed-task hold (13 Dec 2026): a task that just flipped to completed stays visible (green, with a live countdown) on Page 1 for this long
// before it ejects into the central Page 2 Completed Request. Env COMPLETED_HOLD_MS overrides (0 disables the hold).
function holdMs(env){const raw=(env||process.env).COMPLETED_HOLD_MS;if(raw===undefined||String(raw).trim()==='')return 5000;const n=Number(raw);return Number.isInteger(n)&&n>=0&&n<=600000?n:5000;}
const COMPLETED_HOLD_MS=holdMs();
const BOARD_MAX=100; // hard maximum tasks per Chief board: Slots 1-10 visible on Page 1 + up to 90 in the per-board hidden archive
const ACTIVE_MAX=20; // Page 1 hard cap per Chief board; the oldest active task beyond it moves to the hidden, retrievable archived_active list (never deleted)
const BOARD_NAMES={dot:'Chief of Dots',grok:'Chief of Grok',astra:'Chief of ChatGPT'};
const COMPLETED_MAX=10; // hard cap on the central completed list (all three boards together); oldest permanently removed
const PRIMARY_DIRECTIVE="PRIMARY DIRECTIVE: Your sole job is to complete the tasks set out in your panel. On completion, immediately grab and complete the next queued task in order until every task in the panel is done.";
const SEATS=['grok','dot','astra'];
const DONE=new Set(['completed','complete','done']);
const IN_PROGRESS=new Set(['in_progress','claimed','active']);
function aedt(input){
  const ms=input==null?Date.now():(input instanceof Date?input.getTime():(typeof input==='number'?input:Date.parse(String(input))));
  if(!Number.isFinite(ms))return null;
  const f=new Intl.DateTimeFormat('en-CA',{timeZone:TZ,hourCycle:'h23',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'});
  const p={};for(const x of f.formatToParts(new Date(ms)))p[x.type]=x.value;
  const asUtc=Date.UTC(+p.year,+p.month-1,+p.day,+p.hour,+p.minute,+p.second);
  const off=Math.round((asUtc-Math.floor(ms/1000)*1000)/60000);
  const sign=off>=0?'+':'-';const a=Math.abs(off);
  return p.year+'-'+p.month+'-'+p.day+'T'+p.hour+':'+p.minute+':'+p.second+sign+String(Math.floor(a/60)).padStart(2,'0')+':'+String(a%60).padStart(2,'0');
}
function label(ms){const s=aedt(ms);return s.slice(0,10)+' '+s.slice(11,16)+(s.endsWith('+11:00')?' AEDT':' AEST');}
const norm=s=>String(s||'open').toLowerCase();
// normalizeDoc(doc, now) -> {doc, changed, clockedIn:[ids], archived:[ids]}
function normalizeDoc(input,now){
  const doc=JSON.parse(JSON.stringify(input||{}));
  const before=JSON.stringify(doc);
  const stamp=aedt(now);
  const active=Array.isArray(doc.active)?doc.active:[];
  const completed=Array.isArray(doc.completed)?doc.completed:[];
  const have=new Map(completed.filter(c=>c&&c.task_id).map(c=>[c.task_id,c]));
  const keep=[];const clockedIn=[];const archived=[];
  for(const row of active){
    if(!row||typeof row!=='object'){continue;}
    const st=norm(row.status);
    if(DONE.has(st)){
      const prior=have.get(row.task_id);
      const at=aedt(row.completed_at||row.clocked_out_at||(prior&&prior.completed_at))||stamp;
      const out=Object.assign({},row,{status:'completed',completed:true,completed_at:at,clocked_out_at:at});
      delete out.slot;
      if(prior){Object.assign(prior,out);}else{completed.unshift(out);have.set(row.task_id,out);archived.push(row.task_id);}
      continue;
    }
    const out=Object.assign({},row);
    if(IN_PROGRESS.has(st)){out.status='in_progress';if(!out.clocked_in_at){out.clocked_in_at=stamp;clockedIn.push(row.task_id);}out.completed=false;}
    else{out.completed=false;}
    keep.push(out);
  }
  // Existing archive entries: normalise fields, newest first.
  for(const c of completed){
    if(!c)continue;
    const at=aedt(c.completed_at||c.clocked_out_at)||stamp;
    c.status='completed';c.completed=true;c.completed_at=at;c.clocked_out_at=at;delete c.slot;
  }
  completed.sort((a,b)=>Date.parse(b.completed_at)-Date.parse(a.completed_at));
  if(completed.length>COMPLETED_MAX)completed.length=COMPLETED_MAX;
  // Auto-start / auto-advance (standing rule): when no task is in_progress, the first queued task (queue order = slot 1, newest-first for grok/astra) is claimed and clocked in.
  const autoStarted=[];
  if(keep.length&&!keep.some(t=>t.status==='in_progress')){const first=keep[0];first.status='in_progress';first.completed=false;first.clocked_in_at=first.clocked_in_at||stamp;first.auto_claimed=true;autoStarted.push(first.task_id);}
  doc.primary_directive=PRIMARY_DIRECTIVE;
  // Page 1 hard cap: when more than ACTIVE_MAX active tasks exist, the OLDEST goes to the hidden archive. Chief of Dots appends (oldest = first slot);
  // Chief of Grok / ChatGPT are newest-first (oldest = last slot).
  const pageOneArchived=[];
  if(keep.length>ACTIVE_MAX){
    const n=keep.length-ACTIVE_MAX;
    const seat=doc.chief==='dot'?'dot':(doc.chief||'grok');
    const moved=seat==='dot'?keep.splice(0,n):keep.splice(keep.length-n,n);
    const archived=Array.isArray(doc.archived_active)?doc.archived_active:[];
    for(const t of moved){const o=Object.assign({},t,{archive_reason:'Page 1 cap',archived_at:stamp});delete o.slot;archived.unshift(o);pageOneArchived.push(t.task_id);}
    if(archived.length>BOARD_MAX-ACTIVE_MAX)archived.length=BOARD_MAX-ACTIVE_MAX; // hard maximum of 100 tasks per board (10 visible + 90 hidden archive); the oldest hidden entry beyond that drops off
    doc.archived_active=archived;
  }
  doc.active=keep.map((t,i)=>{const o=Object.assign({},t);o.slot=i+1;return o;});
  doc.completed=completed;
  let changed=JSON.stringify(doc)!==before;
  if(changed&&(archived.length||clockedIn.length||autoStarted.length||pageOneArchived.length))doc.updated=label(now==null?Date.now():now);
  changed=JSON.stringify(doc)!==before;
  return {doc,changed,clockedIn,archived,autoStarted,pageOneArchived};
}
// pruneCentral({grok:doc,dot:doc,astra:doc}) -> {docs, removed:[{seat,task_id}]}: keeps only the newest COMPLETED_MAX completed entries across all
// three boards together; older ones are permanently removed from their board files (no archive, no overflow).
function pruneCentral(input){
  const docs=JSON.parse(JSON.stringify(input));const all=[];
  for(const seat of Object.keys(docs))for(const c of (docs[seat].completed||[]))all.push({seat,c});
  all.sort((a,b)=>Date.parse(b.c.completed_at)-Date.parse(a.c.completed_at));
  const drop=new Set(all.slice(COMPLETED_MAX).map(x=>x.seat+':'+x.c.task_id));
  const removed=[];
  for(const seat of Object.keys(docs)){docs[seat].completed=(docs[seat].completed||[]).filter(c=>{const k=seat+':'+c.task_id;if(drop.has(k)){removed.push({seat,task_id:c.task_id});return false;}return true;});}
  return {docs,removed};
}
// setTaskStatus(doc, taskId, 'clock-in'|'complete'|'reopen', now) -> {doc, found}
function setTaskStatus(input,taskId,action,now){
  const doc=JSON.parse(JSON.stringify(input));
  const list=[...(doc.active||[]),...(doc.backlog||[])];
  const t=list.find(r=>r&&r.task_id===taskId);
  if(!t)return {doc,found:false};
  const stamp=aedt(now);
  if(action==='clock-in'){t.status='in_progress';t.clocked_in_at=t.clocked_in_at||stamp;t.completed=false;}
  else if(action==='complete'){if(!t.clocked_in_at)t.clocked_in_at=stamp;t.status='completed';t.completed=true;t.completed_at=stamp;t.clocked_out_at=stamp;}
  else if(action==='reopen'){t.status='open';t.completed=false;delete t.completed_at;delete t.clocked_out_at;}
  else throw new Error('bad action '+action);
  return {doc,found:true};
}
// ---- Universal idle loop (13 Dec 2026 7:36 PM): every CHIEF_IDLE_POLL_MS (default 30000) each chief board with no active task polls for the newest pending task and
// auto-claims it as that board's chief (Chief-Only Exclusive Claim). Never starts a task while one is active/in flight in the lane.
const CHIEF_IDLE_POLL_MS=30000;
const idlePollMs=()=>{const n=Number(process.env.CHIEF_IDLE_POLL_MS);return Number.isFinite(n)&&n>=50?Math.floor(n):CHIEF_IDLE_POLL_MS;};
const CHIEF_OWNER={dot:'DOT_CHIEF',grok:'MASTER_GROK',astra:'ASTRA'};
// items: open board entries in display order (file order; grok/astra newest-first, dot oldest-first), each {task_id,status}.
// -> {action:'claim'|'none', reason, task_id?, claimed_by?}. Pure.
function idleDecision({seat,items,laneBusy,existingClaim}){
  const open=(items||[]).filter(t=>t&&t.task_id&&!DONE.has(String(t.status||'open').toLowerCase()));
  if(!open.length)return {action:'none',reason:'no_pending_task'};
  if(open.some(t=>IN_PROGRESS.has(String(t.status||'').toLowerCase())))return {action:'none',reason:'active_task_running'};
  if(existingClaim&&open.some(t=>t.task_id===existingClaim.task_id))return {action:'none',reason:'already_claimed_by_chief'};
  if(laneBusy)return {action:'none',reason:'lane_busy_active_or_pending_in_flight'};
  const t=open[0];
  return {action:'claim',reason:'idle_board_auto_claim',task_id:t.task_id,claimed_by:CHIEF_OWNER[seat]};
}
module.exports={BOARD_MAX,CHIEF_IDLE_POLL_MS,idlePollMs,CHIEF_OWNER,idleDecision,ACTIVE_MAX,BOARD_NAMES,COMPLETED_MAX,pruneCentral,holdMs,COMPLETED_HOLD_MS,PRIMARY_DIRECTIVE,TZ,SEATS,DONE,IN_PROGRESS,aedt,label,normalizeDoc,setTaskStatus};
