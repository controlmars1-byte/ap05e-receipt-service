'use strict';
const assert=require('node:assert/strict');
const {test}=require('node:test');
const {once}=require('node:events');
const {createHash}=require('node:crypto');
const {createExactDeskHandler}=require('./exact-desk-router.cjs');
const {server}=require('./server');
test('exact source is served at default address, without private data; existing dashboard preserved',async t=>{
 server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>{server.close();server.closeAllConnections();});
 const base='http://127.0.0.1:'+server.address().port;
 const response=await fetch(base+'/hub/dashboard');
 assert.equal(response.status,200);
 const html=await response.text();
 assert.match(html,/<title>Mars Control agent desk preview<\/title>/);
 assert.match(html,/All stations remain Unknown/);
 assert.match(html,/Records unknown/);
 assert.match(html,/href="\/hub\/dashboard\?view=classic">Existing controls/);
 assert.doesNotMatch(html,/<script\b|const REAL|fixture\(|fetch\(|WebSocket|Bearer\s+[A-Za-z0-9._-]+|Sample task|@gmail\.com/);
 assert.match(response.headers.get('content-security-policy'),/script-src 'none'/);
 assert.match(response.headers.get('content-security-policy'),/connect-src 'none'/);
 assert.equal(response.headers.get('cache-control'),'no-store');
 const img=await fetch(base+'/hub/approved-desk.png');
 assert.equal(img.status,200);assert.equal(img.headers.get('content-type'),'image/png');
 assert.equal(createHash('sha256').update(Buffer.from(await img.arrayBuffer())).digest('hex'),'1d3994bb6db676b954d104b52ec142b8317a35d912bf1d85d1a7498fb1112d69');
 for(const route of ['/hub/dashboard?view=classic','/hub/ui','/hub/overnight']){
   const r=await fetch(base+route);assert.equal(r.status,200);assert.match(await r.text(),/id="desk-owner"/);
 }
 const head=await fetch(base+'/hub/dashboard',{method:'HEAD'});assert.equal(head.status,200);assert.equal(await head.text(),'');
 assert.equal((await fetch(base+'/hub/dashboard',{method:'POST'})).status,401);
});
test('missing exact native bundle does not replace the existing route',()=>{
 const handler=createExactDeskHandler({directory:'/nonexistent-private-exact-desk'});
 const url=new URL('http://test/hub/dashboard');
 assert.equal(handler({method:'GET'},{},url.pathname,url),false);
});
