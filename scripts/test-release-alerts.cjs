'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {classify}=require('./release-alerts.cjs');
const SERVICE='srv-sandboxfixture';
const entry=(k,status,trigger='api')=>({
  id:'dep-fixture'+k,status,trigger,finishedAt:'2026-01-01T00:00:'+String(k).padStart(2,'0')+'Z',
  commit:{id:'abcde1234567890',message:'MUST_NOT_APPEAR'},
  logs:'MUST_NOT_APPEAR',token:'MUST_NOT_APPEAR'
});
const baseline=(...rows)=>classify(rows,null,SERVICE).state;
test('baselines existing live, rollback and failure without notifying',()=>{
  const a=classify([entry(1,'live'),entry(2,'live','rollback'),entry(3,'build_failed')],null,SERVICE);
  assert.deepEqual(a.alerts,[]);
  assert.equal(a.state.seen.length,3);
});
test('promotions emit draft and dedupe on repeated snapshots',()=>{
  const state=baseline(entry(1,'live'),entry(2,'build_in_progress'));
  const a=classify([entry(1,'deactivated'),entry(2,'live')],state,SERVICE);
  assert.deepEqual(a.alerts.map(x=>x.kind),['live']);
  assert.equal(a.alerts[0].terminal,null);
  assert.match(a.alerts[0].emailDraft.body,/not verified/);
  assert.doesNotMatch(JSON.stringify(a),/MUST_NOT_APPEAR/);
  assert.equal(classify([entry(2,'live')],a.state,SERVICE).alerts.length,0);
});
test('all documented failure types produce only terminal output in finish order',()=>{
  const state=baseline(entry(1,'live'));
  const a=classify([entry(4,'update_failed'),entry(3,'pre_deploy_failed'),entry(2,'build_failed')],state,SERVICE);
  assert.deepEqual(a.alerts.map(x=>x.status),['build_failed','pre_deploy_failed','update_failed']);
  for(const x of a.alerts){assert.match(x.terminal,/Deployment failed/);assert.equal(x.emailDraft,null);}
});
test('only explicit verified rollback is a rollback, not a repeat commit',()=>{
  const state=baseline(entry(1,'live'));
  const a=classify([entry(2,'update_in_progress','rollback'),entry(3,'live','api'),{deploy:entry(4,'live','rollback')}],state,SERVICE);
  assert.deepEqual(a.alerts.map(x=>x.kind),['live','rollback']);
  assert.match(a.alerts[1].terminal,/Rollback live/);
  assert.equal(classify([entry(4,'live','rollback')],a.state,SERVICE).alerts.length,0);
});
test('rejects invalid or unscoped inputs and never replays older pages',()=>{
  const state=baseline(entry(5,'live'));
  assert.deepEqual(classify([entry(1,'build_failed'),entry(3,'live','rollback'),entry(4,'canceled')],state,SERVICE).alerts,[]);
  assert.throws(()=>classify([{...entry(6,'live'),finishedAt:undefined}],state,SERVICE),/finish time/);
  assert.throws(()=>classify([entry(6,'live')],state,'srv-sandboxother'),/another Render service/);
  assert.throws(()=>classify([{...entry(6,'live'),id:'dep-fixture\nUNSAFE'}],state,SERVICE),/invalid deploy/);
});
