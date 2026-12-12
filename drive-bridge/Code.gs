// Google Apps Script: runs under the private document owner's account.
// Script Properties must be configured privately. Never put credentials in code.
// Read Google Docs and send records only to the canonical Hub. Do not log owner text or tokens.
const HUB = 'https://ap05e-receipt-service.onrender.com';
const SEATS = ['astra', 'dot', 'grok'];
const AGENTS=['DOT_CHIEF','DOT_TWO','DOT_TWO_THREE','DOT_THREE','GEMINI','MASTER_GROK','GROK_BUILD','GROK_AGENT_3'];
const RESET_ID = 20;
const PREFIX = 'CHIEF_TASK_V1 ';
function parseChiefRecords(text) {
  const records = new Map();
  const statuses = ['queued','active','blocked','done','cancelled'];
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.startsWith(PREFIX)) continue;
    let x;
    try { x = JSON.parse(line.slice(PREFIX.length)); } catch (_) { throw Error('Malformed Chief task record'); }
    if (!x || typeof x.id !== 'string' || !/^COS-[0-9]{3,12}$/.test(x.id) ||
        x.id !== 'COS-'+String(Number(x.id.slice(4))).padStart(3,'0') ||
        Number(x.id.slice(4)) <= RESET_ID || !SEATS.includes(x.chief) ||
        (x.assignee!=null&&!AGENTS.includes(x.assignee)) || !statuses.includes(x.status) || !Number.isSafeInteger(x.revision) || x.revision < 1 ||
        typeof x.ask !== 'string' || !x.ask.trim() || x.ask.length > 2000) throw Error('Invalid Chief task record');
    if (records.has(x.id)) throw Error('Duplicate Chief request ID; update existing record instead');
    records.set(x.id,{id:x.id,chief:x.chief,...(x.assignee?{assignee:x.assignee}:{}),ask:x.ask.trim(),status:x.status,revision:x.revision,drive_saved:true});
  }
  for (const seat of SEATS) {
    if ([...records.values()].filter(x=>x.chief===seat&&x.status==='active').length>1) throw Error('Multiple active requests for one Chief');
  }
  // Resolve a completed/blocked current task before starting the next one.
  return [...records.values()].sort((a,b)=>(a.status==='active')-(b.status==='active')||Number(a.id.slice(4))-Number(b.id.slice(4)));
}
function digest(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,s,Utilities.Charset.UTF_8).map(b=>(b&255).toString(16).padStart(2,'0')).join('');
}
function sourceUrl(id) {
  if(!id || !/^[A-Za-z0-9_-]+$/.test(id))throw Error('Private source document not configured');
  return 'https://docs.googleapis.com/v1/documents/'+id+'?includeTabsContent=true';
}
function readChiefTabs(doc,id) {
  if(!doc || doc.documentId!==id || !Array.isArray(doc.tabs) || !doc.tabs.length)throw Error('Unexpected source');
  const titles = {Astra:'astra',Dot:'dot',Grok:'grok'};
  const found=new Set(), lines=[], dedicated=new Set();
  function visit(tab,archive) {
    const seat=Object.prototype.hasOwnProperty.call(titles,tab.title)?titles[tab.title]:null;
    if(seat){
      if(found.has(seat))throw Error('Duplicate Chief tab');
      found.add(seat);
    }
    const content=tab.documentTab?.body?.content;
    if(!Array.isArray(content))throw Error('Unreadable Chief document tab');
    for(const item of content){
      if(!item.paragraph)continue;
      const line=item.paragraph.elements.map(e=>e.textRun?.content||'').join('').replace(/\n$/,'');
      if(!line.startsWith(PREFIX))continue;
      if(!seat&&!archive)throw Error('Unrecognized Chief record location');
      const rows=parseChiefRecords(line);
      if(rows.length!==1 || (seat&&rows[0].chief!==seat))throw Error('Wrong Chief tab');
      if(seat)dedicated.add(rows[0].id);
      lines.push(line);
    }
    for(const child of tab.childTabs||[])visit(child,false);
  }
  doc.tabs.forEach((tab,i)=>visit(tab,i===0));
  if(found.size!==0 && found.size!==SEATS.length)throw Error('Missing Chief tab');
  return {rows:parseChiefRecords(lines.join('\n')),dedicated};
}
function sourceRecords(props) {
  const id=props.getProperty('CHIEF_SOURCE_DOC_ID');
  const response=UrlFetchApp.fetch(sourceUrl(id),{
    headers:{Authorization:'Bearer '+ScriptApp.getOAuthToken()},
    followRedirects:false,muteHttpExceptions:true,validateHttpsCertificates:true
  });
  if(response.getResponseCode()!==200)throw Error('Private source read failed');
  return readChiefTabs(JSON.parse(response.getContentText()),id).rows;
}
// Reuse exactly the same parser in trusted Node writer runtimes.
if(typeof module!=='undefined')module.exports={HUB,SEATS,sourceUrl,readChiefTabs};
function auditChiefBridge() {
  const p=PropertiesService.getScriptProperties(), records=sourceRecords(p);
  return {sourceReadable:true,recordCount:records.length,enabled:p.getProperty('CHIEF_BRIDGE_ENABLED')==='true',counts:Object.fromEntries(SEATS.map(s=>[s,records.filter(r=>r.chief===s).length]))};
}
function syncChiefRequests() {
  const p=PropertiesService.getScriptProperties();
  if(p.getProperty('CHIEF_BRIDGE_ENABLED')!=='true'||p.getProperty('CHIEF_OWNER_ACCESS_VERIFIED')!=='true')return {enabled:false};
  const lock=LockService.getScriptLock();
  if(!lock.tryLock(1000))return {busy:true};
  try {
    const keys=Object.fromEntries(SEATS.map(s=>[s,p.getProperty('CHIEF_TASK_SYNC_TOKEN_'+s.toUpperCase())]));
    if(Object.values(keys).some(k=>!k||k.length<32)||new Set(Object.values(keys)).size!==3)throw Error('Distinct sync credentials required');
    const rows=sourceRecords(p);
    const hashes=rows.map(x=>digest(JSON.stringify(x)));
    const full=digest(JSON.stringify(hashes));
    if(p.getProperty('CHIEF_LAST_COMPLETE_HASH')===full)return {enabled:true,unchanged:true};
    let submitted=0;
    // Bounded local cache; server remains authoritative for dedupe and history.
    const old=JSON.parse(p.getProperty('CHIEF_RECENT_ACKS')||'{}');
    const ack={};
    for(let i=0;i<rows.length;i++){
      const r=rows[i],h=hashes[i];ack[r.id]=h;
      if(old[r.id]===h)continue;
      const response=UrlFetchApp.fetch(HUB+'/hub/chief-tasks/sync?chief='+encodeURIComponent(r.chief),{
        method:'post',contentType:'application/json',headers:{Authorization:'Bearer '+keys[r.chief]},
        payload:JSON.stringify({id:r.id,assignee:r.assignee,ask:r.ask,status:r.status,revision:r.revision,drive_saved:true}),
        followRedirects:false, muteHttpExceptions:true,validateHttpsCertificates:true
      });
      const code=response.getResponseCode();
      if(code!==200)throw Error('Private sync failed (HTTP '+code+'); saved requests will retry');
      let body;
      try{body=JSON.parse(response.getContentText());}catch(_){throw Error('Invalid sync acknowledgement');}
      if(!body.ok||body.id!==r.id)throw Error('Unverified sync acknowledgement');
      submitted++;
    }
    // Only mark the full document checkpoint once every save has been acknowledged.
    p.setProperty('CHIEF_RECENT_ACKS',JSON.stringify(Object.fromEntries(Object.entries(ack).slice(-75))));
    p.setProperty('CHIEF_LAST_COMPLETE_HASH',full);
    return {enabled:true,submitted,recordCount:rows.length};
  }finally{lock.releaseLock();}
}
function installChiefBridge() {
  const p=PropertiesService.getScriptProperties();
  if(p.getProperty('CHIEF_BRIDGE_ENABLED')!=='true'||p.getProperty('CHIEF_OWNER_ACCESS_VERIFIED')!=='true')throw Error('Verify private owner access and enable bridge first');
  auditChiefBridge();
  if(!ScriptApp.getProjectTriggers().some(t=>t.getHandlerFunction()==='syncChiefRequests'))
    ScriptApp.newTrigger('syncChiefRequests').timeBased().everyMinutes(1).create();
}
function stopChiefBridge() {
  PropertiesService.getScriptProperties().setProperty('CHIEF_BRIDGE_ENABLED','false');
  for(const t of ScriptApp.getProjectTriggers())if(t.getHandlerFunction()==='syncChiefRequests')ScriptApp.deleteTrigger(t);
}
