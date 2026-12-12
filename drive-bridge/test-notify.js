'use strict';
const assert=require('node:assert/strict');
const {notifyChiefSaved}=require('./notify-chief-saved');
const {readChiefTabs}=require('./Code.gs');
const docId='fictional';
const row=(chief,n)=>({id:'COS-'+n,ask:'Example '+n,status:'queued',revision:1,chief});
const tab=(title,...records)=>({title,documentTab:{body:{content:records.map(r=>({
  paragraph:{elements:[{textRun:{content:'CHIEF_TASK_'}},{textRun:{content:'V1 '+JSON.stringify(r)+'\n'}}]}
}))}}});
const seats=['astra','dot','grok'];
const saved=seats.map((s,i)=>row(s,i+101));
const archive=tab('Archive',row('astra',100));
const doc={documentId:docId,tabs:[archive,tab('Astra',saved[0]),tab('Dot',saved[1]),tab('Grok',saved[2])]};
assert.equal(readChiefTabs(doc,docId).rows.length,4);
assert.equal(readChiefTabs({...doc,tabs:[archive]},docId).rows.length,1);
assert.throws(()=>readChiefTabs(doc,'wrong'));
assert.throws(()=>readChiefTabs({...doc,tabs:doc.tabs.slice(0,3)},docId));
assert.throws(()=>readChiefTabs({...doc,tabs:[...doc.tabs,tab('Dot')]},docId));
assert.throws(()=>readChiefTabs({...doc,tabs:[tab('Archive',saved[0]),...doc.tabs.slice(1)]},docId));
assert.throws(()=>readChiefTabs({...doc,tabs:[archive,tab('Astra',row('dot',120)),...doc.tabs.slice(2)]},docId));
const history=tab('Archive');
history.documentTab.body.content.push({paragraph:{elements:[{textRun:{content:'COS-101 moved to Astra. See original history.'}}]}});
assert.equal(readChiefTabs({...doc,tabs:[history,...doc.tabs.slice(1)]},docId).rows.length,3);

// Use a simulated clock tick after a transient failure and verify deduplication.
const props={CHIEF_SOURCE_DOC_ID:docId,CHIEF_OWNER_ACCESS_VERIFIED:'true',CHIEF_BRIDGE_ENABLED:'true'};
for(const seat of seats)props['CHIEF_TASK_SYNC_TOKEN_'+seat.toUpperCase()]=seat.repeat(16);
let fail=true, accepted=0;
const scope={
  PropertiesService:{getScriptProperties:()=>({getProperty:k=>props[k],setProperty:(k,v)=>{props[k]=v;}})},
  ScriptApp:{getOAuthToken:()=>'fictional-docs'},
  LockService:{getScriptLock:()=>({tryLock:()=>true,releaseLock:()=>{}})},
  Utilities:{DigestAlgorithm:{},Charset:{},computeDigest:(_,s)=>require('node:crypto').createHash('sha256').update(s).digest()},
  UrlFetchApp:{fetch:(url,opts)=>{
    assert.equal(opts.followRedirects,false);
    if(url.startsWith('https://docs.googleapis.com/')){
      assert.equal(opts.headers.Authorization,'Bearer fictional-docs');
      return {getResponseCode:()=>200,getContentText:()=>JSON.stringify(doc)};
    }
    assert.ok(url.startsWith('https://ap05e-receipt-service.onrender.com/hub/chief-tasks/sync?chief='));
    if(fail)return {getResponseCode:()=>503};
    accepted++;
    return {getResponseCode:()=>200,getContentText:()=>JSON.stringify({ok:true,id:JSON.parse(opts.payload).id})};
  }}
};
const sync=new Function(...Object.keys(scope),require('node:fs').readFileSync(require.resolve('./Code.gs'),'utf8')+'\nreturn syncChiefRequests;')(...Object.values(scope));
assert.throws(sync,/retry/);
assert.equal(props.CHIEF_LAST_COMPLETE_HASH,undefined);
fail=false;
assert.equal(sync().submitted,4);
assert.equal(sync().unchanged,true);
assert.equal(accepted,4);
async function run(){
 const original=global.fetch, env=process.env;
 try {
  process.env={CHIEF_SOURCE_DOC_ID:docId,CHIEF_OWNER_ACCESS_VERIFIED:'true'};
  const read=async(url,opts)=>{
    assert.equal(url,'https://docs.googleapis.com/v1/documents/fictional?includeTabsContent=true');
    assert.equal(opts.redirect,'error');
    return {status:200,json:async()=>doc};
  };
  let sent=0;
  global.fetch=async()=>{throw Error('Unexpected call')};
  assert.deepEqual(await notifyChiefSaved(saved[0],read),{enabled:false});
  process.env.CHIEF_BRIDGE_ENABLED='true';
  for(const record of saved){
    const seat=record.chief;
    process.env.CHIEF_WRITER_SEAT=seat;
    process.env['CHIEF_TASK_SYNC_TOKEN_'+seat.toUpperCase()]=seat.repeat(16);
    global.fetch=async(url,req)=>{
      sent++;
      assert.equal(url,'https://ap05e-receipt-service.onrender.com/hub/chief-tasks/sync?chief='+seat);
      assert.equal(req.headers.Authorization,'Bearer '+seat.repeat(16));
      assert.equal(req.redirect,'error');
      assert.deepEqual(JSON.parse(req.body),{id:record.id,ask:record.ask,status:'queued',revision:1,drive_saved:true});
      return {status:200,json:async()=>({ok:true,id:record.id})};
    };
    await assert.rejects(notifyChiefSaved({...record,revision:2},read));
    await assert.rejects(notifyChiefSaved({...record,chief:'unknown'},read));
    await assert.rejects(notifyChiefSaved(record,async()=>({status:403})));
    if(seat==='astra')await assert.rejects(notifyChiefSaved(row(seat,100),read));
    assert.equal((await notifyChiefSaved(record,read)).ok,true);
  }
  assert.equal(sent,3);
  global.fetch=async()=>({status:503});
  await assert.rejects(notifyChiefSaved(saved[2],read),/pending retry/);
 } finally { global.fetch=original;process.env=env; }
 console.log('Fictional three-Chief writer checks passed');
}
module.exports=run();
