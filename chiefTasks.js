'use strict';
// Separate private task mirror. Never add its contents to hub/state, hub_events,
// generic webhooks, receipt logs, agent queues, or public endpoints.
const crypto=require('crypto');
const SEATS=Object.freeze(['astra','dot','grok']);
const AGENTS=['DOT_CHIEF','DOT_TWO','DOT_TWO_THREE','DOT_THREE','GEMINI','MASTER_GROK','GROK_BUILD','GROK_AGENT_3'];
const STATUS=new Set(['queued','active','blocked','done','cancelled']);
const RESET_ID=20;
function eq(a,b){return crypto.timingSafeEqual(crypto.createHash('sha256').update(a).digest(),crypto.createHash('sha256').update(b).digest());}
function validKey(k){return typeof k==='string'&&k.length>=32;}
function configured(env){const keys=[env.CHIEF_TASK_OWNER_TOKEN,...SEATS.map(s=>env['CHIEF_TASK_SYNC_TOKEN_'+s.toUpperCase()])];const workerKeys=Object.entries(env).filter(([k,v])=>k.startsWith('TOKEN_')&&typeof v==='string').map(([,v])=>v);return env.CHIEF_TASK_FEED_ENABLED==='true'&&keys.every(validKey)&&new Set(keys).size===keys.length&&keys.every(k=>!workerKeys.includes(k));}
function authorize(headers,env,seat){const m=/^Bearer ([^\s]+)$/i.exec(headers.authorization||'');if(!configured(env)||!m)return false;const k=seat===null?env.CHIEF_TASK_OWNER_TOKEN:SEATS.includes(seat)?env['CHIEF_TASK_SYNC_TOKEN_'+seat.toUpperCase()]:null;return !!k&&eq(m[1],k);}
function validate(body){
  const b=body||{};
  if(typeof b.id!=='string'||!/^COS-[0-9]{3,12}$/.test(b.id)||Number(b.id.slice(4))<=RESET_ID||'COS-'+String(Number(b.id.slice(4))).padStart(3,'0')!==b.id) return null;
  if(typeof b.ask!=='string'||!b.ask.trim()||b.ask.length>2000||!STATUS.has(b.status)||!Number.isSafeInteger(b.revision)||b.revision<1||b.drive_saved!==true)return null;
  if(b.assignee!=null&&!AGENTS.includes(b.assignee))return null;
  return {id:b.id,assignee:b.assignee??null,ask:b.ask.trim(),status:b.status,revision:b.revision};
}
async function migrate(c){
 await c.query("CREATE TABLE IF NOT EXISTS chief_private_tasks (id TEXT PRIMARY KEY, seat TEXT NOT NULL CHECK (seat IN ('astra','dot','grok')), ask TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('queued','active','blocked','done','cancelled')), revision BIGINT NOT NULL CHECK(revision>0), created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now())");
 await c.query("ALTER TABLE chief_private_tasks ADD COLUMN IF NOT EXISTS assignee TEXT");
 await c.query("CREATE UNIQUE INDEX IF NOT EXISTS chief_private_one_active ON chief_private_tasks(seat) WHERE status='active'");
 await c.query("CREATE INDEX IF NOT EXISTS chief_private_recent ON chief_private_tasks(seat,created_at DESC,id DESC)");
 await c.query("CREATE TABLE IF NOT EXISTS chief_private_cursor (singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK(singleton), version BIGINT NOT NULL DEFAULT 0)");
 await c.query("INSERT INTO chief_private_cursor(singleton,version) VALUES(true,0) ON CONFLICT DO NOTHING");
}
async function save(tx,seat,b){
  return tx(async c=>{
    // Serialize all imports, including conflicting ownership of an ID.
    await c.query("SELECT version FROM chief_private_cursor WHERE singleton FOR UPDATE");
    const prior=(await c.query("SELECT seat,ask,status,revision,assignee FROM chief_private_tasks WHERE id=$1",[b.id])).rows[0];
    if(prior&&prior.seat!==seat)return {status:409,body:{ok:false,error:'request ID belongs to another Chief'}};
    if(prior&&BigInt(prior.revision)>=BigInt(b.revision)){
      const same=BigInt(prior.revision)===BigInt(b.revision)&&prior.ask===b.ask&&prior.status===b.status&&(prior.assignee??null)===(b.assignee??null);
      return same?{status:200,body:{ok:true,id:b.id,duplicate:true}}:{status:409,body:{ok:false,error:'stale or conflicting revision'}};
    }
    if(b.status==='active'){
      const other=(await c.query("SELECT id FROM chief_private_tasks WHERE seat=$1 AND status='active' AND id<>$2",[seat,b.id])).rows[0];
      if(other)return {status:409,body:{ok:false,error:'finish or block current task before starting another'}};
    }
    await c.query("INSERT INTO chief_private_tasks(id,seat,ask,status,revision,assignee) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO UPDATE SET ask=EXCLUDED.ask,status=EXCLUDED.status,revision=EXCLUDED.revision,assignee=EXCLUDED.assignee,updated_at=now()",[b.id,seat,b.ask,b.status,b.revision,b.assignee??null]);
    const v=(await c.query("UPDATE chief_private_cursor SET version=version+1 WHERE singleton RETURNING version")).rows[0].version;
    return {status:200,body:{ok:true,id:b.id,version:String(v)}};
  });
}
function view(rows,nextId){return rows.map((r,i)=>({slot:i+1,id:r.id,ask:r.ask,status:r.status,display_status:r.status==='active'?'active':r.id===nextId?'next':r.status}));}
async function snapshot(tx){
 return tx(async c=>{
   // Same lock as the writer yields a consistent cursor and data snapshot.
   const version=String((await c.query("SELECT version FROM chief_private_cursor WHERE singleton FOR SHARE")).rows[0].version);
   const queues={};
   for(const seat of SEATS){
     // Sync retries and active-last bridge delivery can change insertion order.
     const next=(await c.query("SELECT id FROM chief_private_tasks WHERE seat=$1 AND status='queued' ORDER BY CAST(substr(id,5) AS BIGINT) LIMIT 1",[seat])).rows[0];
     // Pin active and next before applying the 20-slot limit, then show recent history.
     const recent=(await c.query(`SELECT id,ask,status FROM chief_private_tasks WHERE seat=$1
       ORDER BY CASE WHEN status='active' THEN 0 WHEN id=$2 THEN 1 ELSE 2 END,
                created_at DESC,id DESC LIMIT 20`,[seat,next?.id ?? null])).rows;
     queues[seat]=view(recent,next?.id);
   }
   // One row per global primary key. COS sequence survives out-of-order imports
   // and retries. Never derive the combined list from the capped seat views.
   const requests=(await c.query(`SELECT id,seat,assignee,ask,status FROM chief_private_tasks
     ORDER BY CAST(substr(id,5) AS BIGINT) DESC,id DESC LIMIT 60`)).rows;
   return {ok:true,version,queues,requests};
 });
}
const listeners=new Set();
function notify(){for(const fn of [...listeners])fn();}
async function waitForChange(pool,after,req,res){
 const getVersion=async()=>String((await pool.query("SELECT version FROM chief_private_cursor WHERE singleton")).rows[0].version);
 let value=await getVersion();
 if(value!==after)return value;
 // Long-poll push: no task text. Timeout permits recovery from process restarts.
 await new Promise(resolve=>{
   let timer,interval,done=false;
   const finish=()=>{if(done)return;done=true;clearTimeout(timer);clearInterval(interval);listeners.delete(finish);res.removeListener('close',finish);resolve();};
   listeners.add(finish);res.once('close',finish);
   timer=setTimeout(finish,15000);
   interval=setInterval(async()=>{try{if(await getVersion()!==after)finish();}catch{finish();}},3000);
   if(res.destroyed)finish();
 });
 return getVersion();
}
async function route({req,res,p,url,pool,tx,send,readJson,ready,env=process.env}){
 const prefix='/hub/chief-tasks';
 if(p!==prefix&&p!==prefix+'/changes'&&p!==prefix+'/sync')return false;
 const headers={'Cache-Control':'no-store, private','Vary':'Authorization','X-Content-Type-Options':'nosniff'};
 const reply=(status,body)=>{if(!res.destroyed)send(res,status,body,headers);return true;};
 if(!configured(env))return reply(503,{ok:false,error:'private feed disabled'});
 if(!ready)return reply(503,{ok:false,error:'private feed unavailable'});
 try{
   if(p===prefix+'/sync'&&req.method==='POST'){
     const seat=url.searchParams.get('chief');
     if(!authorize(req.headers,env,seat||''))return reply(401,{ok:false,error:'unauthorized'});
     const b=validate(await readJson(req));
     if(!b)return reply(400,{ok:false,error:'invalid saved request'});
     const result=await save(tx,seat,b);
     if(result.body.version)notify();
     return reply(result.status,result.body);
   }
   if(!authorize(req.headers,env,null))return reply(401,{ok:false,error:'unauthorized'});
   if(p===prefix&&req.method==='GET')return reply(200,await snapshot(tx));
   if(p===prefix+'/changes'&&req.method==='GET'){
     const after=url.searchParams.get('after')||'';
     if(!/^[0-9]{1,20}$/.test(after))return reply(400,{ok:false,error:'invalid cursor'});
     return reply(200,{ok:true,version:await waitForChange(pool,after,req,res)});
   }
   return reply(405,{ok:false,error:'method not allowed'});
 }catch(e){return reply(e.code===400||e.code===413?e.code:500,{ok:false,error:'private task operation failed'});}
}
module.exports={SEATS,configured,authorize,validate,migrate,save,snapshot,view,route};
