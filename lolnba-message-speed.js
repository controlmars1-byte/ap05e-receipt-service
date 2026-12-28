'use strict';
// A single database row is authoritative. This module cannot launch work or change approvals.
const PATH = '/hub/lolnba/message-speed';
const VALUES = Object.freeze(['low','medium','high']);
const plan = mode => ({ low:{maxParallel:1,reportMinutes:null},medium:{maxParallel:2,reportMinutes:60},high:{maxParallel:null,reportMinutes:30} })[mode];
async function route({req,send,res,authorizeOwner,getPool,readJson,enabled}) {
 const reply=(status,body)=>send(res,status,body,{'Cache-Control':'private, no-store'});
 if (!enabled) return reply(404,{error:'Not enabled'});
 if (authorizeOwner(req)!=='ok') return reply(403,{error:'Owner required'});
 if (!['GET','PUT'].includes(req.method)) return reply(405,{error:'GET or PUT required'});
 const db=getPool(); if(!db) return reply(503,{error:'Storage unavailable'});
 try {
  let rows;
  if(req.method==='GET') ({rows}=await db.query('SELECT mode,revision FROM lolnba_message_speed WHERE singleton=true'));
  else {
   const v=await readJson(req);
   if(!v || !VALUES.includes(v.mode) || !Number.isSafeInteger(v.revision) || v.revision<0) return reply(400,{error:'Invalid mode or revision'});
   ({rows}=await db.query('UPDATE lolnba_message_speed SET mode=$1,revision=revision+1 WHERE singleton=true AND revision=$2 RETURNING mode,revision',[v.mode,v.revision]));
   if(!rows.length) return reply(409,{error:'Reload before saving'});
  }
  if(rows.length!==1 || !VALUES.includes(rows[0].mode)) return reply(503,{error:'Settings unavailable'});
  const {mode,revision}=rows[0];return reply(200,{mode,revision,policy:plan(mode)});
 }catch{return reply(503,{error:'Setting unavailable; nothing dispatched'});}
}
module.exports={PATH,VALUES,plan,route};
