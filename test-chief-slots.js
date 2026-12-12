'use strict';
// Run with Node 22.13+ using a fictional, in-memory fixture only.
const assert = require('node:assert/strict');
const {DatabaseSync} = require('node:sqlite');
const {snapshot} = require('./chiefTasks');

async function run() {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE chief_private_tasks(id TEXT PRIMARY KEY, seat TEXT, ask TEXT, status TEXT, created_at INTEGER, assignee TEXT)');
    const insert = db.prepare('INSERT INTO chief_private_tasks VALUES(?,?,?,?,?,?)');
    let order = 0;
    const add = (id, status, seat='astra',agent=null) => insert.run(id, seat, 'Example '+id, status, ++order,agent);
    const read = () => snapshot(fn => fn({query(sql, args=[]) {
      if (sql.startsWith('SELECT version')) return {rows:[{version:1}]};
      return {rows:db.prepare(sql.replace(/\$\d+/g, '?')).all(...args)};
    }}));
    add('COS-021', 'active');
    add('COS-023', 'queued');
    add('COS-022', 'queued');
    add('COS-024', 'queued', 'dot');
    for (let i=100; i<125; i++) add('COS-'+i, 'done');
    const {astra, dot, grok} = (await read()).queues;
    assert.equal(astra.length, 20);
    assert.deepEqual(astra.slice(0,3).map(r=>[r.slot,r.id,r.display_status]),
      [[1,'COS-021','active'],[2,'COS-022','next'],[3,'COS-124','done']]);
    assert.equal(dot[0].display_status, 'next');
    assert.deepEqual(grok, []);
    db.exec("UPDATE chief_private_tasks SET status='done' WHERE id='COS-021'");
    add('COS-125', 'active');
    const updated = (await read()).queues.astra;
    assert.equal(updated[0].id,'COS-125');
    assert.equal(updated[1].id,'COS-022');
    const AGENTS=['DOT_CHIEF','DOT_TWO','DOT_TWO_THREE','DOT_THREE','GEMINI','MASTER_GROK','GROK_BUILD','GROK_AGENT_3'];
    for(let n=1010;n>920;n--){
      add('COS-'+n,'queued',n%10<8?'astra':n%10===8?'dot':'grok',AGENTS[n%8]);
    }
    const {queues,requests}=await read();
    assert.equal(queues.astra.length,20);
    assert.equal(requests.length,60);
    assert.deepEqual(requests.map(r=>r.id),Array.from({length:60},(_,i)=>'COS-'+(1010-i)));
    assert.equal(new Set(requests.map(r=>r.assignee)).size,8);
    assert.equal(new Set(requests.map(r=>r.seat)).size,3);
    assert.ok(requests.filter(r=>r.seat==='astra').length>20);
    db.exec("UPDATE chief_private_tasks SET ask='Edited' WHERE id='COS-999'");
    const refreshed=(await read()).requests;
    assert.equal(refreshed[11].ask,'Edited');
    assert.equal(refreshed.filter(r=>r.id==='COS-999').length,1);
    console.log('Chief slot order checks passed');
  } finally { db.close(); }
}
module.exports = run();
