'use strict';process.env.CHIEF_PAGE1_MAX='20';
process.env.AUTOPILOT_REPO_FILE='/tmp/nps-test-autopilot-'+process.pid+'.json';process.env.AUTOPILOT_PATH='/tmp/nps-test-autopilot-box-'+process.pid+'.json';process.env.AUTOPILOT_NO_GITHUB='1'; // tests never touch the real watchdog file
// Rolling Chief 1-20 queue (Owner Instruction #57). Fictional fixtures only.
const assert=require('node:assert/strict');
const crypto=require('crypto');
const {EventEmitter}=require('events');
const r=require('./rollingQueue');
const ct=require('./chiefTasks');
const mk=(lane,n,prefix)=>Array.from({length:n},(_,i)=>({task_id:prefix+String(i+1).padStart(2,'0'),title:'Task '+(i+1),status:'open',assigned_to:lane}));

// (a) 37 open Dot tasks -> 20 slots numbered 1-20 + 17 backlog.
let dot=mk('DOT_CHIEF',37,'D-');
let q=r.compute('dot',dot,null);
assert.equal(q.active.length,20);assert.equal(q.backlogCount,17);
assert.deepEqual(q.active.map(x=>x.slot),Array.from({length:20},(_,i)=>i+1));
assert.equal(q.active[0].display_status,'active');assert.equal(q.active[0].lane,'DOT_CHIEF');assert.equal(q.active[0].dashboard_push,true);
assert.equal(q.backlog[0].task_id,'D-21');assert.equal(q.backlog[0].position,1);

// (b) 6 open Grok tasks -> 6 slots numbered 1-6 + 0 backlog.
q=r.compute('grok',mk('MASTER_GROK',6,'G-'),null);
assert.equal(q.active.length,6);assert.equal(q.backlogCount,0);
assert.deepEqual(q.active.map(x=>x.slot),[1,2,3,4,5,6]);assert.equal(q.lane,'MASTER_GROK');

// (c) Completing a slot task promotes backlog #1 automatically (active stays 20, backlog 17 -> 16).
const before=r.compute('dot',dot,null);
const promoted=before.backlog[0].task_id;
dot=dot.map(t=>t.task_id==='D-05'?{...t,status:'completed'}:t);
const after=r.compute('dot',dot,null);
assert.equal(after.active.length,20);assert.equal(after.backlogCount,16);
assert.ok(!after.active.some(x=>x.task_id==='D-05'));
assert.equal(after.active[19].task_id,promoted);assert.equal(after.active[19].slot,20);
assert.equal(after.backlog[0].task_id,'D-22');

// GitHub order file: explicit order wins; status "completed" in the file also promotes backlog #1.
const doc={chief:'dot',active:[{task_id:'D-03'},{task_id:'D-01'}],backlog:[{task_id:'D-02',status:'completed'}]};
const order=r.parseOrderFile(JSON.stringify(doc),'dot');
assert.deepEqual(order.ids,['D-03','D-01']);assert.ok(order.done.has('D-02'));
q=r.compute('dot',mk('DOT_CHIEF',37,'D-'),order);
assert.equal(q.active[0].task_id,'D-03');assert.equal(q.active[1].task_id,'D-01');
assert.ok(!q.active.some(x=>x.task_id==='D-02'));assert.equal(q.active.length,20);assert.equal(q.backlogCount,16);
assert.equal(r.parseOrderFile('{bad','dot'),null);assert.equal(r.parseOrderFile(JSON.stringify({chief:'grok'}),'dot'),null);
// Claimed tasks show as active and are never "next".
q=r.compute('grok',[{task_id:'G-1',title:'a',status:'claimed',assigned_to:'MASTER_GROK'},{task_id:'G-2',title:'b',status:'open',assigned_to:'MASTER_GROK'}],null);
assert.equal(q.active[0].display_status,'active');assert.equal(q.active[1].display_status,'next');

// Bundled files in chief-backlog/ parse: Dot 20 + 17, Grok 6, Astra 0.
const bundled=r.loadBundled();
assert.equal(bundled.dot.ids.length,1);assert.equal(bundled.dot.exclusive,true); // Chief of Dots is an exclusive one-entry list (Owner Instruction #74); the legacy 20+17 list is kept as a fixture
const legacyDot=require('./test-fixtures/dot-legacy-non-exclusive.json');assert.equal(r.parseOrderFile(JSON.stringify(legacyDot),'dot').ids.length,37);assert.ok(bundled.grok.ids.length>=5,'grok.json grows as voice-to-task entries are appended (COB-GROK-06+)');assert.equal(bundled.grok.exclusive,true);assert.equal(bundled.astra.ids.length,0);
const dj=legacyDot;assert.equal(dj.active.length,20);assert.equal(dj.backlog.length,17);assert.equal(dj.backlog[0].position,1);

// Version signature changes when a lane task completes.
assert.notEqual(r.combine('7','37|1|0'),r.combine('7','37|2|0'));
assert.match(r.combine('7','x'),/^[0-9]{1,20}$/);

async function run(){
 // Snapshot integration through chiefTasks: queues.<seat> carries the rolling slots; backlog.<seat> the overflow.
 r._setOrders({dot:{ids:[],done:new Set()},grok:{ids:[],done:new Set()},astra:{ids:[],done:new Set()}});
 r._state.refreshedAt=Date.now(); // no background GitHub read in tests
 let rows=[...mk('DOT_CHIEF',37,'D-'),...mk('MASTER_GROK',6,'G-')];
 const tx=fn=>fn({query:async(sql,p)=>{
   if(sql.startsWith('SELECT version'))return {rows:[{version:'3'}]};
   if(sql.startsWith('SELECT task_id,title,status,assigned_to,created_at FROM hub_tasks'))return {rows:rows.filter(x=>p[0].includes(x.assigned_to)&&['open','claimed'].includes(x.status))};
   if(sql.startsWith('SELECT count(*)'))return {rows:[{n:String(rows.length),m:'0',s:rows.map(x=>x.task_id+':'+x.status).join(',')}]};
   return {rows:[]};
 }});
 let s=await ct.snapshot(tx);
 assert.equal(s.queues.dot.length,20);assert.equal(s.backlog.dot.backlogCount,17);
 assert.equal(s.queues.grok.length,6);assert.equal(s.backlog.grok.backlogCount,0);
 assert.equal(s.queues.astra.length,0);assert.equal(s.rolling.auto_promotion,true);
 const v1=s.version;
 rows=rows.map(x=>x.task_id==='D-01'?{...x,status:'completed'}:x);
 s=await ct.snapshot(tx);
 assert.equal(s.queues.dot.length,20);assert.equal(s.backlog.dot.backlogCount,16);
 assert.equal(s.queues.dot[19].task_id,'D-21');assert.notEqual(s.version,v1);

 // GitHub webhook: ping, wrong repo ignored, push re-reads order files from GitHub, HMAC enforced when a secret is set.
 const req=(headers,body)=>{const e=new EventEmitter();e.method='POST';e.headers=headers;setImmediate(()=>{e.emit('data',Buffer.from(body));e.emit('end');});return e;};
 const files={dot:JSON.stringify({chief:'dot',active:[{task_id:'D-30'}],backlog:[]}),grok:JSON.stringify({chief:'grok',active:[],backlog:[]}),astra:null};
 const urls=[];
 const fetch=async u=>{urls.push(String(u));const seat=/chief-backlog\/(\w+)\.json/.exec(String(u))[1];return files[seat]==null?{status:404,ok:false,text:async()=>''}:{status:200,ok:true,text:async()=>files[seat]};};
 let w=await r.handleWebhook({req:req({'x-github-event':'ping'},'{}'),env:{},fetch,now:1});
 assert.equal(w.status,200);
 w=await r.handleWebhook({req:req({'x-github-event':'push'},JSON.stringify({ref:'refs/heads/main',repository:{full_name:'someone/else'}})),env:{},fetch,now:10000});
 assert.equal(w.status,202);
 const sha='a'.repeat(40);
 const push=JSON.stringify({ref:'refs/heads/main',after:sha,repository:{full_name:'controlmars1-byte/ap05e-receipt-service'}});
 w=await r.handleWebhook({req:req({'x-github-event':'push'},push),env:{},fetch,now:20000});
 assert.equal(w.status,200);assert.equal(w.body.refreshed,true);
 assert.ok(urls.every(u=>u.startsWith('https://raw.githubusercontent.com/controlmars1-byte/ap05e-receipt-service/'+sha+'/chief-backlog/')));
 assert.deepEqual(r._state.orders.dot.ids,['D-30']);
 s=await ct.snapshot(tx);assert.equal(s.queues.dot[0].task_id,'D-30');
 const secret='fictional-test-secret';
 w=await r.handleWebhook({req:req({'x-github-event':'push','x-hub-signature-256':'sha256='+'0'.repeat(64)},push),env:{CHIEF_BACKLOG_WEBHOOK_SECRET:secret},fetch,now:40000});
 assert.equal(w.status,401);
 const sig='sha256='+crypto.createHmac('sha256',secret).update(push).digest('hex');
 w=await r.handleWebhook({req:req({'x-github-event':'push','x-hub-signature-256':sig},push),env:{CHIEF_BACKLOG_WEBHOOK_SECRET:secret},fetch,now:60000});
 assert.equal(w.status,200);
 // GitHub failure keeps the previous order.
 w=await r.handleWebhook({req:req({'x-github-event':'push'},push),env:{},fetch:async()=>({status:500,ok:false,text:async()=>''}),now:90000});
 assert.equal(w.status,502);assert.deepEqual(r._state.orders.dot.ids,['D-30']);
 console.log('Rolling Chief queue tests passed');
}
run().catch(e=>{console.error(e);process.exit(1);});
