'use strict';
// Chief board clock-in / clock-out (Owner Instruction: automatic clock cycle, 13 Dec 2026).
// Pure helpers shared by the server (in-memory stamping), scripts/normalize-chief-boards.js (GitHub Action) and the CLI.
//   open / queued            -> completed:false, stays in active slots 1-20
//   in_progress / claimed    -> clocked in (clocked_in_at), completed:false, stays in active slots, board lights green
//   completed / complete / done -> clocked out (completed_at + clocked_out_at, AEDT), removed from active, appended to doc.completed
// Remaining active entries are renumbered slot 1..N. Idempotent: a normalized document is returned unchanged.
const TZ='Australia/Melbourne';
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
  // Auto-start / auto-advance (standing rule): when no task is in_progress, the first queued task (queue order = slot 1, newest-first for grok/astra) is claimed and clocked in.
  const autoStarted=[];
  if(keep.length&&!keep.some(t=>t.status==='in_progress')){const first=keep[0];first.status='in_progress';first.completed=false;first.clocked_in_at=first.clocked_in_at||stamp;first.auto_claimed=true;autoStarted.push(first.task_id);}
  doc.primary_directive=PRIMARY_DIRECTIVE;
  doc.active=keep.map((t,i)=>{const o=Object.assign({},t);o.slot=i+1;return o;});
  doc.completed=completed;
  let changed=JSON.stringify(doc)!==before;
  if(changed&&(archived.length||clockedIn.length||autoStarted.length))doc.updated=label(now==null?Date.now():now);
  changed=JSON.stringify(doc)!==before;
  return {doc,changed,clockedIn,archived,autoStarted};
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
module.exports={PRIMARY_DIRECTIVE,TZ,SEATS,DONE,IN_PROGRESS,aedt,label,normalizeDoc,setTaskStatus};
