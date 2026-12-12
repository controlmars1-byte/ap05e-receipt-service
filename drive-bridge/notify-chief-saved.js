'use strict';
const {HUB, SEATS, sourceUrl, readChiefTabs}=require('./Code.gs');

// Call in the trusted writer after its Drive write has succeeded.
// authorizedDocsFetch uses the writer's existing Google identity, never a Hub key.
async function notifyChiefSaved(record, authorizedDocsFetch) {
  const env=process.env;
  if(env.CHIEF_BRIDGE_ENABLED!=='true'||env.CHIEF_OWNER_ACCESS_VERIFIED!=='true')return {enabled:false};
  const seat=env.CHIEF_WRITER_SEAT, id=env.CHIEF_SOURCE_DOC_ID;
  if(!SEATS.includes(seat)||record?.chief!==seat)throw Error('Unexpected writer seat');
  const key=env['CHIEF_TASK_SYNC_TOKEN_'+seat.toUpperCase()];
  if(!key||key.length<32)throw Error('Writer sync credential unavailable');
  const source=await authorizedDocsFetch(sourceUrl(id),{redirect:'error',cache:'no-store'});
  if(source.status!==200)throw Error('Private source unavailable');
  const {rows,dedicated}=readChiefTabs(await source.json(),id);
  const saved=rows.find(r=>r.id===record.id);
  if(!saved || !dedicated.has(saved.id) || saved.chief!==seat || saved.revision!==record.revision ||
      (saved.assignee??null)!==(record.assignee??null) || saved.status!==record.status || saved.ask!==record.ask?.trim())throw Error('Saved request not verified');
  const response=await fetch(HUB+'/hub/chief-tasks/sync?chief='+seat,{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
    headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
    body:JSON.stringify({id:saved.id,assignee:saved.assignee,ask:saved.ask,status:saved.status,revision:saved.revision,drive_saved:true})
  });
  if(response.status!==200)throw Error('Private sync pending retry');
  const ack=await response.json();
  if(ack?.ok!==true||ack.id!==saved.id)throw Error('Unverified acknowledgement');
  return {ok:true,id:saved.id};
}
module.exports={notifyChiefSaved};
