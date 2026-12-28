const {route}=require('./lolnba-message-speed'); const assert=require('node:assert/strict');
(async()=>{
 let row={mode:'low',revision:0},writes=0;
 const call=async(method='GET',data=null,auth='ok',enabled=true)=>{
 let output;await route({req:{method},send:(_,status,body)=>{output={status,body}},authorizeOwner:()=>auth,enabled,getPool:()=>({query:async(sql,params)=>{if(params){if(params[1]!==row.revision)return {rows:[]};row={mode:params[0],revision:row.revision+1};writes++;}return {rows:[row]};}}),readJson:async()=>data});return output;};
 assert.equal((await call('GET',null,'ok',false)).status,404);
 assert.equal((await call('GET',null,'denied')).status,403);
 assert.equal((await call('POST')).status,405);
 assert.equal((await call()).body.mode,'low');
 assert.equal((await call('PUT',{mode:'unlimited',revision:0})).status,400);
 assert.equal((await call('PUT',{mode:'medium',revision:0})).body.policy.reportMinutes,60);
 assert.equal((await call('PUT',{mode:'high',revision:0})).status,409);
 assert.equal((await call('PUT',{mode:'high',revision:1})).body.policy.reportMinutes,30);
 assert.equal(writes,2);
})();