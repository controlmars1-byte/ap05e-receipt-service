#!/usr/bin/env node
'use strict';
// Normalizes chief-backlog/{grok,dot,astra}.json: clock-in / clock-out / archive / slot shift; Page 1 hard cap (ACTIVE_MAX 10 per board, oldest -> hidden
// archived_active, never deleted); Page 2 hard cap (COMPLETED_MAX 10 across all three boards, oldest permanently removed). Every cap eviction is recorded in
// chief-backlog/archive-manifest.json {updated_at,count,entries:[{task_id,board_name,archive_reason,timestamp}]}. Used by the GitHub Action and the box scripts.
const fs=require('fs');const path=require('path');
const clock=require('../boardClock');
const dir=path.join(__dirname,'..','chief-backlog');
// Per-board hidden archive folders (13 Dec 2026 7:35 PM): evicted tasks are saved as <task_id>.json in the board's own folder.
const FOLDER={dot:'dots',grok:'grok',astra:'chatgpt',claude:'claude'};
const BOX_ROOT=process.env.ARCHIVE_ROOT||'/workspace/archives';
const repoArch=f=>path.join(dir,'archives',f);
const boxArch=f=>path.join(BOX_ROOT,f);
const manifestBox=process.env.ARCHIVE_MANIFEST_PATH||'/workspace/notes/.archive-manifest.json';
const writable=d=>{try{fs.mkdirSync(d,{recursive:true});fs.accessSync(d,fs.constants.W_OK);return true;}catch{return false;}};
function mirror(){
  const out=[];
  // box copy of every repo archive file (+ manifest). No-op where /workspace is not writable (CI / Render).
  try{
    if(fs.existsSync(path.dirname(manifestBox))||process.env.ARCHIVE_MANIFEST_PATH){
      let m={updated_at:clock.aedt(),count:0,entries:[]};try{m=JSON.parse(fs.readFileSync(path.join(dir,'archive-manifest.json'),'utf8'));}catch{}
      fs.writeFileSync(manifestBox,JSON.stringify(m,null,2)+'\n',{mode:0o600});out.push('manifest mirrored -> '+manifestBox+' entries='+m.entries.length);
    }
  }catch(e){out.push('manifest mirror skipped: '+e.message);}
  for(const f of Object.values(FOLDER)){
    try{
      const src=repoArch(f);if(!fs.existsSync(src)||!writable(boxArch(f)))continue;
      let n=0;for(const name of fs.readdirSync(src)){if(!name.endsWith('.json'))continue;fs.copyFileSync(path.join(src,name),path.join(boxArch(f),name));n++;}
      out.push('archive folder '+boxArch(f)+'/ files='+n);
    }catch(e){out.push('archive mirror skipped ('+f+'): '+e.message);}
  }
  return out;
}
if(process.argv.includes('--sync-only')){console.log(mirror().join('\n'));process.exit(0);}
const orig={},norm={};const notes=[];const events=[];
const findTask=(doc,id)=>[].concat(doc.archived_active||[],doc.completed||[],doc.active||[],doc.backlog||[]).find(t=>t&&t.task_id===id);
for(const seat of clock.SEATS){
  orig[seat]=JSON.parse(fs.readFileSync(path.join(dir,seat+'.json'),'utf8'));
  const r=clock.normalizeDoc(orig[seat]);norm[seat]=r.doc;
  for(const id of r.pageOneArchived)events.push({task_id:id,seat,reason:'Page 1 cap',task:findTask(r.doc,id)});
  notes.push(seat+': archived='+r.archived.join(',')+' clocked_in='+r.clockedIn.join(',')+' auto_started='+(r.autoStarted||[]).join(',')+' page1_archived='+r.pageOneArchived.join(',')+' active='+r.doc.active.length);
}
const pr=clock.pruneCentral(norm);
for(const x of pr.removed)events.push({task_id:x.task_id,seat:x.seat,reason:'Page 2 cap',task:findTask(norm[x.seat],x.task_id)});
let changed=0;
for(const seat of clock.SEATS){
  const out=pr.docs[seat];
  if(JSON.stringify(out)!==JSON.stringify(orig[seat])){fs.writeFileSync(path.join(dir,seat+'.json'),JSON.stringify(out,null,2)+'\n');changed++;}
  notes.push(seat+': completed='+out.completed.length+' archived_active='+(out.archived_active||[]).length);
}
if(events.length){
  const mp=path.join(dir,'archive-manifest.json');
  let m={updated_at:null,count:0,entries:[]};try{m=JSON.parse(fs.readFileSync(mp,'utf8'));}catch{}
  const have=new Set((m.entries||[]).map(e=>e.board+'|'+e.task_id+'|'+e.archive_reason));
  const ts=clock.aedt();
  for(const e of events){
    const folder=FOLDER[e.seat];const k=folder+'|'+e.task_id+'|'+e.reason;if(have.has(k))continue;have.add(k);
    const file_path=boxArch(folder)+'/'+e.task_id+'.json';
    const entry={task_id:e.task_id,board:folder,board_name:clock.BOARD_NAMES[e.seat],folder_path:boxArch(folder)+'/',file_path,archive_reason:e.reason,timestamp:ts,timestamp_aedt:clock.label(Date.parse(ts))};
    m.entries.unshift(entry);
    // The evicted task JSON itself, saved in the board's own folder (repo copy always; box copy is added by mirror()).
    const body=Object.assign({},e.task||{task_id:e.task_id},{archived_from:entry.board_name,board:folder,archive_reason:e.reason,archived_at:ts,file_path,folder_path:entry.folder_path});
    try{fs.mkdirSync(repoArch(folder),{recursive:true});fs.writeFileSync(path.join(repoArch(folder),e.task_id+'.json'),JSON.stringify(body,null,2)+'\n');changed++;}catch(er){notes.push('archive file skipped '+e.task_id+': '+er.message);}
  }
  m.count=m.entries.length;m.updated_at=ts;
  fs.writeFileSync(mp,JSON.stringify(m,null,2)+'\n');changed++;
}
notes.push(...mirror());
console.log(notes.join('\n'));
console.log('events='+events.map(e=>FOLDER[e.seat]+':'+e.task_id+':'+e.reason).join(',')+' changed_files='+changed);
