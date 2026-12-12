'use strict';
// Per-lane task filtering verification. Unit checks need no DB; the /hub/state contract needs a disposable
// Postgres in TEST_DATABASE_URL (never production).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tp = require('./taskParser');
const AGENTS = ['DOT_CHIEF', 'DOT_TWO', 'DOT_TWO_THREE', 'DOT_THREE', 'GEMINI', 'MASTER_GROK', 'GROK_BUILD', 'GROK_AGENT_3'];
let fails = 0, n = 0;
const t = async (name, fn) => { n++; try { await fn(); console.log('PASS', name); } catch (e) { fails++; console.log('FAIL', name, '\n   ', e.message); } };

(async () => {
  await t('canonical 8-lane map', () => {
    assert.deepStrictEqual(tp.LANES.map(l => [l.lane_id, l.agent, l.prefix]), [
      ['LANE-1', 'DOT_CHIEF', 'G-CD-'], ['LANE-2', 'DOT_TWO', 'G-D2-'], ['LANE-3', 'DOT_TWO_THREE', 'G-D23-'], ['LANE-4', 'DOT_THREE', 'G-D3-'],
      ['LANE-5', 'GEMINI', 'G-GM-'], ['LANE-6', 'MASTER_GROK', 'G-MG-'], ['LANE-7', 'GROK_BUILD', 'G-GB-'], ['LANE-8', 'GROK_AGENT_3', 'G-D1-']]);
  });
  await t('all 8 lanes parse via [LANE-N] tag', () => {
    const md = tp.LANES.map(l => '- [LANE-' + l.lane + '] job for ' + l.agent).join('\n');
    const r = tp.parseTasksByLane(md);
    for (const l of tp.LANES) { assert.strictEqual(r.byLane[l.agent].length, 1, l.agent); assert.strictEqual(r.byLane[l.agent][0].lane_agent, l.agent); assert.strictEqual(r.byLane[l.agent][0].lane_id, l.lane_id); }
    assert.strictEqual(r.untagged.length, 0);
  });
  await t('all 8 lanes parse via lane:N, lane_id:LANE-N and task-id prefix', () => {
    for (const l of tp.LANES) {
      for (const line of ['- lane:' + l.lane + ' x', '- lane_id:LANE-' + l.lane + ' x', '- ' + l.prefix + 'ABC-1 x', '| ' + l.prefix + 'ZED | something |']) {
        const r = tp.parseTasksByLane('| ID | Work |\n| --- | --- |\n' + line);
        assert.strictEqual(r.byLane[l.agent].length, 1, line);
        for (const o of tp.LANES) if (o.agent !== l.agent) assert.strictEqual(r.byLane[o.agent].length, 0, line + ' leaked to ' + o.agent);
      }
    }
  });
  await t('G-D2- never matches G-D23- (strict prefix isolation) and tag priority wins', () => {
    let r = tp.parseTasksByLane('- G-D23-AA one\n- G-D2-BB two');
    assert.strictEqual(r.byLane.DOT_TWO_THREE.length, 1); assert.strictEqual(r.byLane.DOT_TWO.length, 1);
    assert.strictEqual(r.byLane.DOT_TWO_THREE[0].task_id, 'G-D23-AA'); assert.strictEqual(r.byLane.DOT_TWO[0].task_id, 'G-D2-BB');
    r = tp.parseTasksByLane('- [LANE-6] G-CD-X1 explicit tag beats prefix');
    assert.strictEqual(r.byLane.MASTER_GROK.length, 1); assert.strictEqual(r.byLane.DOT_CHIEF.length, 0);
  });
  await t('untagged entries go to untagged only, never to a lane; headings/prose ignored; lane 9 is not a tag', () => {
    const r = tp.parseTasksByLane('# Tasks\nSome prose about [LANE-1]\n- plain untagged job\n- [LANE-9] bad lane\n| a | b |\n| - | - |\n| untagged row | x |');
    for (const a of AGENTS) assert.strictEqual(r.byLane[a].length, 0, a);
    assert.strictEqual(r.untagged.length, 3);
  });
  await t('resolveLaneTasks: tagged TASKS.md -> tasks_md, strict isolation across lanes', () => {
    const parsed = tp.parseTasksByLane('- [LANE-6] six\n- [LANE-1] one\n- untagged');
    const map = Object.fromEntries(AGENTS.map(a => [a, { pending_tasks: [{ task_id: 'PG-' + a, title: 'pg ' + a }] }]));
    const r = tp.resolveLaneTasks(map, { parsed });
    assert.strictEqual(r.source, 'tasks_md');
    assert.deepStrictEqual(r.lanes.MASTER_GROK.map(x => x.title), ['six']);
    assert.deepStrictEqual(r.lanes.DOT_CHIEF.map(x => x.title), ['one']);
    assert.strictEqual(r.lanes.GEMINI.length, 0);
    assert.strictEqual(r.untagged.length, 1);
    for (const a of AGENTS) for (const x of r.lanes[a]) assert.strictEqual(x.lane_agent, a);
  });
  await t('resolveLaneTasks: no TASKS.md (or no tagged entries) -> postgres_fallback strictly per agent', () => {
    const map = { MASTER_GROK: { pending_tasks: [{ task_id: 'A-1', title: 'a' }] }, DOT_CHIEF: { pending_tasks: [{ task_id: 'B-1', title: 'b' }, { task_id: 'B-2', title: 'b2' }] }, GEMINI: { pending_tasks: [] } };
    for (const parsed of [null, tp.parseTasksByLane('- nothing tagged here')]) {
      const r = tp.resolveLaneTasks(map, { parsed });
      assert.strictEqual(r.source, 'postgres_fallback');
      assert.deepStrictEqual(r.lanes.MASTER_GROK.map(x => x.task_id), ['A-1']);
      assert.deepStrictEqual(r.lanes.DOT_CHIEF.map(x => x.task_id), ['B-1', 'B-2']);
      assert.deepStrictEqual(r.lanes.GEMINI, []);
      assert.deepStrictEqual(Object.keys(r.lanes.MASTER_GROK[0]).sort(), ['lane_agent', 'lane_id', 'task_id', 'title']);
      assert.strictEqual(r.lanes.MASTER_GROK[0].lane_id, 'LANE-6'); assert.strictEqual(r.lanes.MASTER_GROK[0].lane_agent, 'MASTER_GROK');
    }
  });
  await t('loadTasksMd: honours TASKS_MD_PATH, missing file -> null', () => {
    const f = path.join(os.tmpdir(), 'lane-test-' + process.pid + '.md');
    process.env.TASKS_MD_PATH = path.join(os.tmpdir(), 'definitely-missing-' + process.pid + '.md');
    assert.strictEqual(tp.loadTasksMd(), null);
    fs.writeFileSync(f, '- [LANE-2] two\n'); process.env.TASKS_MD_PATH = f;
    assert.strictEqual(tp.loadTasksMd().byLane.DOT_TWO.length, 1);
    fs.unlinkSync(f); delete process.env.TASKS_MD_PATH;
  });

  const DB = process.env.TEST_DATABASE_URL;
  if (!DB) { console.error('TEST_DATABASE_URL required for the /hub/state contract test'); process.exit(2); }
  for (const w of ['MASTER_GROK', 'DOT_CHIEF']) process.env['TOKEN_' + w] = 'test-token-' + w + '-0123456789';
  const { Client } = require('pg'); const admin = new Client({ connectionString: DB }); await admin.connect();
  await admin.query('DROP TABLE IF EXISTS hub_events, hub_tasks, hub_leaderboard, hub_cooldowns, hub_heartbeats, hub_run_bots, hub_role_controls, hub_report_history, hub_clock_events CASCADE');
  const { server, hub } = require('./server');
  const st = await hub.init(DB); assert.ok(st.connected && st.migrated, JSON.stringify(st));
  await new Promise(r => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (m, p, w, body) => { const r = await fetch(base + p, { method: m, headers: Object.assign({ 'Content-Type': 'application/json' }, w ? { Authorization: 'Bearer test-token-' + w + '-0123456789' } : {}), body: body ? JSON.stringify(body) : undefined }); return [r.status, await r.json()]; };
  process.env.TASKS_MD_PATH = path.join(os.tmpdir(), 'lane-missing-' + process.pid + '.md');
  assert.strictEqual((await call('POST', '/hub/tasks', 'MASTER_GROK', { task_id: 'LF-1', title: 'lf one', assigned_to: 'MASTER_GROK' }))[0], 200);
  assert.strictEqual((await call('POST', '/hub/tasks', 'MASTER_GROK', { task_id: 'LF-2', title: 'lf two', assigned_to: 'DOT_CHIEF' }))[0], 200);
  const agentOf = (j, a) => j.hub.agents.find(x => x.agent === a);

  await t('/hub/state contract (no TASKS.md): lane_tasks + lane_tasks_source=postgres_fallback; pending_tasks and assigned_open preserved', async () => {
    const [c, j] = await call('GET', '/hub/state'); assert.strictEqual(c, 200);
    assert.strictEqual(j.hub.agents.length >= 8, true);
    for (const a of AGENTS) {
      const x = agentOf(j, a); assert.ok(x, a);
      assert.ok(Array.isArray(x.lane_tasks), a + ' lane_tasks'); assert.strictEqual(x.lane_tasks_source, 'postgres_fallback');
      assert.ok(Array.isArray(x.pending_tasks), a + ' pending_tasks'); assert.ok(Array.isArray(x.assigned_open), a + ' assigned_open');
      assert.deepStrictEqual(x.lane_tasks.map(q => q.task_id), x.pending_tasks.map(q => q.task_id));
      for (const q of x.lane_tasks) assert.strictEqual(q.lane_agent, a);
    }
    assert.deepStrictEqual(agentOf(j, 'MASTER_GROK').lane_tasks.map(q => q.task_id), ['LF-1']);
    assert.deepStrictEqual(agentOf(j, 'DOT_CHIEF').lane_tasks.map(q => q.task_id), ['LF-2']);
    assert.strictEqual(agentOf(j, 'GEMINI').lane_tasks.length, 0);
    assert.deepStrictEqual(j.hub.controls.agents.MASTER_GROK.lane_tasks.map(q => q.task_id), ['LF-1']);
  });
  await t('/hub/state contract (tagged TASKS.md): lane_tasks_source=tasks_md, strict per-lane, pending_tasks untouched', async () => {
    const f = path.join(os.tmpdir(), 'lane-tasks-' + process.pid + '.md');
    fs.writeFileSync(f, '- [LANE-6] md six\n- G-CD-ONE astra job\n- untagged job\n'); process.env.TASKS_MD_PATH = f;
    const [c, j] = await call('GET', '/hub/state'); assert.strictEqual(c, 200);
    const m = agentOf(j, 'MASTER_GROK'), d = agentOf(j, 'DOT_CHIEF');
    assert.strictEqual(m.lane_tasks_source, 'tasks_md'); assert.deepStrictEqual(m.lane_tasks.map(q => q.title), ['md six']);
    assert.deepStrictEqual(d.lane_tasks.map(q => q.task_id), ['G-CD-ONE']);
    assert.strictEqual(agentOf(j, 'GEMINI').lane_tasks.length, 0);
    assert.deepStrictEqual(m.pending_tasks.map(q => q.task_id), ['LF-1']); assert.deepStrictEqual(m.assigned_open, ['LF-1']);
    fs.unlinkSync(f);
  });
  server.close(); await hub.close(); await admin.end();
  console.log('\n' + (n - fails) + '/' + n + ' passed'); process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
