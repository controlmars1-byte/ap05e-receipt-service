'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),crypto=require('node:crypto');
const html=fs.readFileSync(require.resolve('./dashboard.html'),'utf8');
const {dashboardPolicy}=require('./dashboardSecurity');
const p=dashboardPolicy(html),script=p.split(';').find(x=>x.startsWith(' script-src '));
assert.ok(script);
assert.ok(!script.includes("'unsafe-inline'"));
assert.ok(p.includes("frame-ancestors 'none'"));
assert.ok(p.includes("connect-src 'self'"));
const hash=s=>"'sha256-"+crypto.createHash('sha256').update(s.replace(/\r\n?/g,'\n')).digest('base64')+"'";
for(const m of html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)){assert.ok(script.includes(hash(m[1])));new Function(m[1]);}
assert.ok(!script.includes(hash('alert(document.cookie)')));
const start=html.indexOf('function escapeHubText('),end=html.indexOf('\nwindow.readHubState',start);
const escape=new Function(html.slice(start,end)+'\nreturn escapeHubText;')();
assert.equal(escape('<img src=x onerror="test()"> & \''),'&lt;img src=x onerror=&quot;test()&quot;&gt; &amp; &#39;');
// Owner-key gate fully removed from the dashboard.
for(const gone of ['id="chief"','chief-enter-block','chief-private','__ownerStartKey','owner-key-state','showLockedState','locked-lane','dwh-alert'])assert.ok(!html.includes(gone),'removed: '+gone);
assert.doesNotMatch(html,/Bearer '\+key|owner key|owner task key/i);
// COB-GROK-79: Start Agents and heart buttons removed; automatic fixed-timer heartbeat replaces them.
assert.ok(!html.includes('owner-start-agents')&&!html.includes('grok-heart-check'),'start/heart buttons removed');
assert.match(html,/<script id="hub-auto-heartbeat">/);
assert.match(html,/id="watchdog-toggle"/);assert.match(html,/id="hub-color-legend"/);
assert.match(html,/id="chief-task-feed"/);
assert.doesNotMatch(html,/window\.prompt\('Enter your separate owner-only/);
console.log('Dashboard security static checks passed');
