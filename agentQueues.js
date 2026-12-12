'use strict';
// Per-Agent Standing Task Queues (min 50 / max 100) with milestone-priority auto-refill.
// Isolated module: hub.js only mounts it. Tables auto-created with CREATE TABLE IF NOT EXISTS.
const hooks = require('./hooks');

const MIN_QUEUE = 50;
const MAX_QUEUE = 100;
const MILESTONES = Object.freeze({ 1: 'NBA Street', 2: 'LOL NBA card game', 3: 'Website', 4: 'Gambling website' });

// Canonical agent name + lane (Lane 8 is Claude, never "Dot 1").
const AGENTS = Object.freeze([
  { id: 'DOT_CHIEF', name: 'Astra', lane: 1, aliases: ['CHIEF_DOT', 'ASTRA', 'CHIEF_DOT_1'] },
  { id: 'DOT_TWO', name: 'Dot 2', lane: 2, aliases: ['DOT_2'] },
  { id: 'DOT_TWO_THREE', name: 'Dot 2.3', lane: 3, aliases: ['DOT_2_3'] },
  { id: 'DOT_THREE', name: 'Dot 3', lane: 4, aliases: ['DOT_3'] },
  { id: 'GEMINI', name: 'Gemini', lane: 5, aliases: [] },
  { id: 'MASTER_GROK', name: 'Master Bot', lane: 6, aliases: ['MASTER_BOT'] },
  { id: 'GROK_BUILD', name: 'Grok 4.7 Build', lane: 7, aliases: ['GROK_4_7_BUILD'] },
  { id: 'GROK_AGENT_3', name: 'Claude', lane: 8, aliases: ['CLAUDE', 'DOT_1', 'DOT1'] },
]);
const AGENT_IDS = AGENTS.map(a => a.id);
const labelOf = id => { const a = AGENTS.find(x => x.id === id); return a ? a.name + ' (lane ' + a.lane + ')' : String(id); };
function normAgent(x) {
  const s = String(x === undefined || x === null ? '' : x).trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const hit = AGENTS.find(a => a.id === s || a.aliases.includes(s));
  return hit ? hit.id : null;
}

// ---------------------------------------------------------------- task catalogue
// Per agent: hand-written open items from Tiffany's calls ([milestone, category, title]) + stream x action follow-ons.
const OPEN = {
  DOT_CHIEF: [
    [1, 'meshy', 'Refresh the Meshy task list and confirm G-CD-CK11-ID is Astra\'s active Lane 1 job'],
    [1, 'meshy', 'Check remaining Meshy credits before any 3D run and alert Tiffany without starting if it would exceed her threshold'],
    [1, 'characters', 'Design the Chef Curry head with the shared Court Kingz / LOL NBA Street character ID, face and colours'],
    [1, 'characters', 'Design the Alien 51 head with the shared character ID, face and colours'],
    [1, 'characters', 'Design The Reaper head with the shared character ID, face and colours'],
    [1, 'escalation', 'Escalate any Meshy export over 74 MB / 3M triangles to Grok 4.7 Build before spending further credits'],
    [1, 'lod', 'Coordinate Dot 2 and Dot 2.3 local LOD1 exports for the 8 runtime characters'],
    [1, 'characters', 'Publish the shared character ID table used by both Court Kingz and LOL NBA Street'],
    [3, 'meshy', 'Record the 3,880-credit Meshy balance and verify the 10,000 credits/month top-up claim'],
    [3, 'dashboard', 'Keep the Astra card green with a live 0-100% progress bar for G-CD-CK11-ID'],
  ],
  DOT_TWO: [
    [1, 'lod', 'Export local LOD1 for the first Court Kingz head-only character batch'],
    [1, 'decimation', 'Decimate The Reaper GLB to the Android triangle budget and report before/after counts'],
    [1, 'compression', 'Compress the Chef Curry GLB with Draco/meshopt and report the file-size drop'],
    [1, 'cache', 'Remove duplicate downloads from the Meshy cache at /workspace/meshy-cache'],
    [1, 'uv', 'Optimise the UV atlas and texture resolution for the Alien 51 head'],
    [1, 'reporting', 'Report LOD1 export status to Astra on every heartbeat'],
    [1, 'escalation', 'Verify no export exceeds 74 MB without a Grok 4.7 Build escalation'],
    [1, 'lod', 'Produce a LOD0 vs LOD1 visual diff sheet for all 8 runtime characters'],
    [2, 'compression', 'Export card-game-size portrait textures from the shared character heads'],
  ],
  DOT_TWO_THREE: [
    [1, 'kart', 'Verify LOD1 assets for the Court Kingz kart models against the triangle budget'],
    [1, 'arena', 'Verify LOD1 assets for the first Court Kingz arena against the triangle budget'],
    [1, 'collision', 'Prepare simplified collision meshes for the kart racer'],
    [1, 'rig', 'Check head-only model rig and pivot setup for all 8 runtime characters'],
    [1, 'lod', 'Keep local LOD1 exports moving in step with Dot 2 and report blockers to the Block Queue'],
    [1, 'budget', 'Publish a per-asset triangle-budget table for kart and arena assets'],
    [1, 'reporting', 'Report LOD1 verification status to Astra on every heartbeat'],
    [2, 'qa', 'Check Court Kingz asset naming matches the shared character ID table'],
    [3, 'qa', 'Log Dot 2.3 verification results on the Hub V2 Problems & Solutions table with the correct red/blue state'],
  ],
  DOT_THREE: [
    [1, 'nba-street', 'Review NBA Street visual assets for wall-run, flip and dunk readiness'],
    [1, 'animation', 'Prepare the animation rig checklist for bodies added to the shared heads'],
    [1, 'qa', 'Run asset QA on the NBA Street court and prop models'],
    [2, 'cards', 'Review LOL NBA card game art frames and character render consistency'],
    [2, 'cards', 'Prepare card-game 3D render turntables for each shared character'],
    [1, 'animation', 'Prepare dunk, flip and wall-run animation retarget notes'],
    [1, 'qa', 'Check shared character faces and colours match between both games'],
    [2, 'qa', 'Log asset QA failures to the Block Queue with a capability-matched owner'],
    [3, 'reporting', 'Report Dot 3 asset QA progress on the Hub V2 card progress bar'],
  ],
  GEMINI: [
    [3, 'tv-mode', 'Check Hub V2 TV Mode readability on the 85-inch 2026 Samsung TV'],
    [3, 'numbered-boxes', 'Brighten the numbered 1-20 boxes on the Master Chief panel and verify visibility on the TV'],
    [3, 'milestones', 'Review the Daily Milestone Strip values against Tiffany\'s exact spec'],
    [3, 'accessibility', 'Run a colour-contrast audit of the 4-colour card state machine (green/blue/red/grey)'],
    [3, 'website', 'Prepare the front-end skeleton for the public website milestone'],
    [4, 'gambling-site', 'Prepare the front-end skeleton for the gambling website milestone'],
    [3, 'dashboard', 'Verify the Queue Fill Push Feed strip is readable and unobtrusive on Page 1'],
    [1, 'nba-street', 'Review the NBA Street HUD and menu mock-ups for 85-inch TV legibility'],
    [3, 'dashboard', 'Confirm Hub V2 and the chatgpt.site mirror show an identical layout'],
  ],
  MASTER_GROK: [
    [3, 'chief-grok', 'Refine the Chief Grok tab (between Astra and Master Chief) as Tiffany directs'],
    [3, 'hooks', 'Monitor all push hooks and report any that return a non-200 status'],
    [3, 'drive-watcher', 'Operate the read-only hard drive metadata watcher and confirm its webhook still fires'],
    [3, 'milestones', 'Track the Milestone Spec Lock row in Problems & Solutions until Tiffany confirms the numbers'],
    [3, 'tv-mirror', 'Coordinate TV mirror sync so the chatgpt.site mirror matches Hub V2'],
    [3, 'owner-instructions', 'Audit OWNER_INSTRUCTIONS.md so every instruction from #1 onward is present and mirrored in chat'],
    [1, 'milestones', 'Keep the NBA Street milestone IN-PROGRESS until Tiffany marks it done'],
    [3, 'recommendations', 'Surface a recommendation with every new instruction from Tiffany per Owner Instructions #12 and #13'],
    [3, 'coverage', 'Cover Astra\'s Meshy credit checks and G-CD-CK11-ID monitoring while Astra is offline'],
  ],
  GROK_BUILD: [
    [3, 'icon-switch', 'Build the icon switch token box so the 1-8 icon switches carry a valid token'],
    [3, 'tv-mirror', 'Build the TV mirror hook so chatgpt.site updates the moment Hub V2 changes'],
    [3, 'hooks', 'Add sign-in, failed-deploy and token-expiry push hooks with the agent name and lane first'],
    [3, 'heartbeats', 'Finish the batched heartbeat UNNEST write and the POST /hub/heartbeats/batch endpoint'],
    [3, 'drive-watcher', 'Expose the hard drive watcher metadata webhook endpoint'],
    [3, 'postgres', 'Add indexes and a slow-query review for hub_events and hub_tasks'],
    [3, 'deploy', 'Automate Render deploys with a wait-for-live check and rollback alert'],
    [1, 'api', 'Add NBA Street session and score API endpoints behind worker tokens'],
    [3, 'tests', 'Extend test-hub.js to cover agent queue endpoints against a disposable Postgres'],
    [3, 'escalation', 'Make technical calls on Meshy exports over 74 MB / 3M triangles (decimate, LOD split or re-export)'],
  ],
  GROK_AGENT_3: [
    [3, 'pipeline', 'Land the fast dashboard build and deploy pipeline from claude/fast-deploy-pipeline onto main'],
    [3, 'modularization', 'Split dashboard.html inline scripts into self-contained blocks without changing the layout'],
    [3, 'preflight', 'Add a pre-flight verification script (node --check, tests, dashboard markers) before every push'],
    [3, 'regression', 'Add an automated regression check that the live layout, card colours and tabs are unchanged'],
    [3, 'bundle', 'Measure dashboard render time and trim polling and re-render work'],
    [1, 'nba-street', 'Set up the NBA Street web build and deploy pipeline'],
    [3, 'deploy', 'Report build-to-live deploy time before and after the pipeline change'],
    [3, 'hooks', 'Verify all 8 lanes push their current job to chat via the push hook system'],
    [3, 'dashboard', 'Keep the Claude card (slot 8) labelled Claude everywhere, never Dot 1'],
  ],
};
// stream = [milestone, category, subject]; title = action + ' ' + subject.
const STREAMS = {
  DOT_CHIEF: {
    actions: ['Draft and lock the spec for', 'Run a Meshy credit pre-check before work on', 'Review the exported GLB for', 'Verify parity across Court Kingz and LOL NBA Street for', 'Log a completion receipt on Hub V2 for'],
    subjects: [[1, 'characters', 'Chef Curry (shared ID)'], [1, 'characters', 'Alien 51 (shared ID)'], [1, 'characters', 'The Reaper (shared ID)'], [1, 'characters', 'runtime character 1 head'], [1, 'characters', 'runtime character 2 head'], [1, 'characters', 'runtime character 3 head'], [1, 'characters', 'runtime character 4 head'], [1, 'characters', 'runtime character 5 head'], [1, 'characters', 'runtime character 6 head'], [1, 'characters', 'runtime character 7 head'], [1, 'characters', 'runtime character 8 head'], [2, 'cards', 'the LOL NBA card-game character set'], [4, 'gambling-site', 'the gambling website mascot']],
  },
  DOT_TWO: {
    actions: ['Export local LOD1 for', 'Decimate to budget and record triangle counts for', 'Compress the GLB for', 'Optimise UVs and textures for', 'Clean the Meshy cache entries for'],
    subjects: [[1, 'lod', 'Chef Curry head'], [1, 'lod', 'Alien 51 head'], [1, 'lod', 'The Reaper head'], [1, 'lod', 'runtime character 1'], [1, 'lod', 'runtime character 2'], [1, 'lod', 'runtime character 3'], [1, 'lod', 'runtime character 4'], [1, 'lod', 'runtime character 5'], [1, 'lod', 'runtime character 6'], [1, 'lod', 'runtime character 7'], [1, 'lod', 'runtime character 8'], [2, 'cards', 'the card-game portrait batch'], [3, 'cache', 'the website preview models']],
  },
  DOT_TWO_THREE: {
    actions: ['Verify the LOD1 asset for', 'Check the triangle budget of', 'Prepare collision meshes for', 'Check rig and pivots for', 'Record pass/fail evidence on Hub V2 for'],
    subjects: [[1, 'kart', 'kart model 1'], [1, 'kart', 'kart model 2'], [1, 'kart', 'kart model 3'], [1, 'kart', 'kart model 4'], [1, 'arena', 'arena 1 track'], [1, 'arena', 'arena 1 props'], [1, 'arena', 'arena 2 track'], [1, 'arena', 'arena 2 props'], [1, 'rig', 'head-only character set A'], [1, 'rig', 'head-only character set B'], [1, 'kart', 'power-up pickup models'], [2, 'cards', 'card-game shared character heads'], [3, 'website', 'website hero 3D preview assets']],
  },
  DOT_THREE: {
    actions: ['Run asset QA on', 'Prepare animation notes for', 'Check face and colour parity for', 'Capture review screenshots of', 'File any defects on the Block Queue for'],
    subjects: [[1, 'nba-street', 'the NBA Street half-court'], [1, 'nba-street', 'the NBA Street full-court'], [1, 'nba-street', 'NBA Street hoop and backboard models'], [1, 'nba-street', 'NBA Street wall-run surfaces'], [1, 'animation', 'dunk animations'], [1, 'animation', 'flip animations'], [1, 'animation', 'wall-run animations'], [1, 'animation', 'celebration emotes'], [2, 'cards', 'LOL NBA common card art'], [2, 'cards', 'LOL NBA rare card art'], [2, 'cards', 'LOL NBA legendary card art'], [2, 'cards', 'LOL NBA card back and frame'], [3, 'website', 'website marketing renders']],
  },
  GEMINI: {
    actions: ['Run a UI/UX QA pass on', 'Check 85-inch TV legibility of', 'Audit accessibility and contrast of', 'Screenshot and compare before/after for', 'Write QA notes on Hub V2 for'],
    subjects: [[3, 'dashboard', 'Page 1 agent cards'], [3, 'dashboard', 'the Page 1 Queue Fill Push Feed strip'], [3, 'dashboard', 'Page 2 Subscriptions & Credits'], [3, 'dashboard', 'the Sleep Mode tab (lanes 1-8)'], [3, 'dashboard', 'the Problems & Solutions table'], [3, 'tv-mode', 'TV Mode'], [3, 'tv-mode', 'the Daily Milestone Strip'], [3, 'numbered-boxes', 'the Master Chief numbered boxes 1-20'], [3, 'dashboard', 'the Chief Grok tab'], [1, 'nba-street', 'the NBA Street in-game HUD'], [2, 'cards', 'the LOL NBA card game layout'], [3, 'website', 'the public website landing page'], [4, 'gambling-site', 'the gambling website odds and bet-slip layout']],
  },
  MASTER_GROK: {
    actions: ['Monitor and report on', 'Audit', 'Confirm with Tiffany before changing', 'Log the status of', 'Recommend one improvement for'],
    subjects: [[3, 'hooks', 'lane-job push hooks'], [3, 'hooks', 'sign-in event push hooks'], [3, 'hooks', 'failed-deploy push hooks'], [3, 'hooks', 'token-expiry push hooks'], [3, 'hooks', 'heartbeat push hooks'], [3, 'hooks', 'task-queue push hooks'], [3, 'drive-watcher', 'the hard drive metadata watcher'], [3, 'milestones', 'the Milestone Spec Lock'], [3, 'tv-mirror', 'the TV mirror sync'], [3, 'owner-instructions', 'OWNER_INSTRUCTIONS.md'], [1, 'milestones', 'the NBA Street milestone'], [2, 'milestones', 'the LOL NBA card game milestone'], [4, 'milestones', 'the Gambling website milestone']],
  },
  GROK_BUILD: {
    actions: ['Design and implement', 'Write API tests for', 'Review performance and reliability of', 'Add monitoring and alerting for', 'Document and hand over'],
    subjects: [[3, 'backend', 'the Hub V2 heartbeat batch endpoint'], [3, 'backend', 'the icon switch token box'], [3, 'backend', 'the TV mirror hook'], [3, 'postgres', 'the hub_events table schema and indexes'], [3, 'postgres', 'the hub_tasks claim query'], [3, 'deploy', 'the Render deploy automation'], [3, 'hooks', 'the sign-in event hook'], [3, 'hooks', 'the token expiry hook'], [3, 'reliability', 'webhook retry and dead-letter handling'], [3, 'reliability', 'graceful degradation when Postgres is unavailable'], [1, 'api', 'the NBA Street session API'], [2, 'api', 'the LOL NBA card inventory API'], [4, 'api', 'the gambling website odds ingestion API']],
  },
  GROK_AGENT_3: {
    actions: ['Build and test', 'Add a pre-flight verification check for', 'Measure and speed up', 'Add an automated regression test for', 'Document the workflow for'],
    subjects: [[3, 'pipeline', 'the dashboard build step'], [3, 'pipeline', 'the Render deploy trigger step'], [3, 'pipeline', 'the post-deploy smoke test'], [3, 'modularization', 'the dashboard script modules'], [3, 'preflight', 'the node --check and npm test gate'], [3, 'regression', 'the live layout and card colour guard'], [3, 'regression', 'the 4-colour card state machine'], [3, 'bundle', 'Page 1 render and polling cost'], [3, 'pipeline', 'the chatgpt.site mirror publish step'], [1, 'nba-street', 'the NBA Street web build'], [2, 'cards', 'the LOL NBA card game build'], [3, 'website', 'the public website build'], [4, 'gambling-site', 'the gambling website build']],
  },
};
// Shared reserve tasks any agent may take (preferred_agent NULL), tagged by milestone.
const SHARED_POOL = [
  [1, 'nba-street', 'Confirm the NBA Street milestone stays UNFINISHED until Tiffany explicitly marks it done'],
  [1, 'nba-street', 'List open NBA Street blockers and push each to the Block Queue'],
  [1, 'nba-street', 'Review NBA Street shared character IDs against the Court Kingz table'],
  [1, 'nba-street', 'Write a one-paragraph NBA Street progress note for Tiffany\'s daily digest'],
  [1, 'nba-street', 'Check NBA Street asset delivery against the triangle and file-size thresholds'],
  [1, 'nba-street', 'Verify NBA Street wall-run, flip and dunk requirements are covered by assigned tasks'],
  [2, 'cards', 'Review LOL NBA card game rarity tiers for consistency with shared character IDs'],
  [2, 'cards', 'List open LOL NBA card game blockers and push each to the Block Queue'],
  [2, 'cards', 'Write a one-paragraph LOL NBA card game progress note for the daily digest'],
  [2, 'cards', 'Confirm the LOL NBA card game milestone stays UNFINISHED until Tiffany marks it done'],
  [3, 'website', 'Confirm the Website milestone stays UNFINISHED until Tiffany marks it done'],
  [3, 'website', 'List open Website blockers and push each to the Block Queue'],
  [3, 'website', 'Write a one-paragraph Website progress note for the daily digest'],
  [4, 'gambling-site', 'Confirm the Gambling website milestone stays UNFINISHED until Tiffany marks it done'],
  [4, 'gambling-site', 'List open Gambling website blockers and push each to the Block Queue'],
  [4, 'gambling-site', 'Write a one-paragraph Gambling website progress note for the daily digest'],
];
const DOMAIN = { DOT_CHIEF: 'Meshy character pipeline', DOT_TWO: 'LOD1 export', DOT_TWO_THREE: 'Court Kingz LOD1 verification', DOT_THREE: 'NBA Street / card game asset QA', GEMINI: 'dashboard UI/UX QA', MASTER_GROK: 'push-hook and instruction audit', GROK_BUILD: 'Hub V2 backend', GROK_AGENT_3: 'dashboard build and deploy pipeline' };

// Deterministic catalogue: { seed: [50 ordered by milestone], reserve: [...] } per agent.
function catalogue(agent) {
  const open = (OPEN[agent] || []).map(([m, cat, t]) => ({ milestone_priority: m, category: cat, title: t }));
  const st = STREAMS[agent];
  const combos = [];
  for (const [m, cat, subj] of st.subjects) for (const act of st.actions) combos.push({ milestone_priority: m, category: cat, title: act + ' ' + subj });
  combos.sort((a, b) => a.milestone_priority - b.milestone_priority); // stable
  const reserve = [], seedCombos = [];
  combos.forEach((t, i) => (i % 3 === 2 ? reserve : seedCombos).push(t));
  const seedAll = open.concat(seedCombos).sort((a, b) => a.milestone_priority - b.milestone_priority);
  const seed = seedAll.slice(0, MIN_QUEUE), overflow = seedAll.slice(MIN_QUEUE);
  return { seed, reserve: reserve.concat(overflow) };
}
function poolRows() {
  const rows = [];
  for (const a of AGENT_IDS) for (const t of catalogue(a).reserve) rows.push(Object.assign({ preferred_agent: a }, t));
  for (const [m, cat, t] of SHARED_POOL) rows.push({ preferred_agent: null, milestone_priority: m, category: cat, title: t });
  return rows;
}

// ---------------------------------------------------------------- schema
async function migrate(db) {
  await db.query('CREATE TABLE IF NOT EXISTS hub_agent_queues (id SERIAL PRIMARY KEY, agent TEXT NOT NULL, task_number INT NOT NULL, title TEXT NOT NULL, category TEXT, status TEXT DEFAULT \'queued\', position INT NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW())');
  await db.query('CREATE TABLE IF NOT EXISTS hub_master_task_pool (id SERIAL PRIMARY KEY, title TEXT NOT NULL, category TEXT, preferred_agent TEXT, used BOOLEAN DEFAULT FALSE, created_at TIMESTAMPTZ DEFAULT NOW())');
  await db.query('CREATE TABLE IF NOT EXISTS hub_queue_pushes (id SERIAL PRIMARY KEY, agent TEXT NOT NULL, agent_label TEXT NOT NULL, event_type TEXT NOT NULL, queue_count INT NOT NULL, top_added JSONB NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW())');
  await db.query('ALTER TABLE hub_agent_queues ADD COLUMN IF NOT EXISTS milestone_priority INT NOT NULL DEFAULT 3');
  await db.query('ALTER TABLE hub_master_task_pool ADD COLUMN IF NOT EXISTS milestone_priority INT NOT NULL DEFAULT 3');
  await db.query('ALTER TABLE hub_queue_pushes ADD COLUMN IF NOT EXISTS headline TEXT');
  await db.query('ALTER TABLE hub_queue_pushes ADD COLUMN IF NOT EXISTS http_status INT');
  await db.query('CREATE UNIQUE INDEX IF NOT EXISTS hub_agent_queues_agent_num ON hub_agent_queues (agent, task_number)');
  await db.query('CREATE INDEX IF NOT EXISTS hub_agent_queues_agent_status ON hub_agent_queues (agent, status, position)');
  await db.query('CREATE INDEX IF NOT EXISTS hub_master_task_pool_fill ON hub_master_task_pool (used, milestone_priority, id)');
}

// ---------------------------------------------------------------- core
class QueueError extends Error { constructor(status, code, msg, extra) { super(msg); this.status = status; this.code = code; this.extra = extra; } }
async function tx(pool, fn) {
  const c = await pool.connect();
  try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
  catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
  finally { c.release(); }
}
const lock = (c, agent) => c.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['agent_queue:' + agent]);
const queuedCount = async (c, agent) => (await c.query("SELECT COUNT(*)::int n FROM hub_agent_queues WHERE agent=$1 AND status='queued'", [agent])).rows[0].n;
async function compact(c, agent) {
  await c.query(`UPDATE hub_agent_queues q SET position = r.rn, updated_at = NOW() FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY position, id) rn FROM hub_agent_queues WHERE agent=$1 AND status='queued') r
    WHERE q.id = r.id AND q.position <> r.rn`, [agent]);
}
async function nextNumber(c, agent) { return (await c.query('SELECT COALESCE(MAX(task_number),0)+1 n FROM hub_agent_queues WHERE agent=$1', [agent])).rows[0].n; }
async function insertTask(c, agent, t) {
  const num = await nextNumber(c, agent);
  const pos = (await c.query("SELECT COALESCE(MAX(position),0)+1 p FROM hub_agent_queues WHERE agent=$1 AND status='queued'", [agent])).rows[0].p;
  const r = await c.query('INSERT INTO hub_agent_queues (agent, task_number, title, category, position, milestone_priority) VALUES ($1,$2,$3,$4,$5,$6) RETURNING task_number, title, category, milestone_priority, position',
    [agent, num, t.title, t.category || null, pos, t.milestone_priority || 3]);
  return r.rows[0];
}
async function ensurePool(c) {
  const rows = poolRows();
  await c.query(`INSERT INTO hub_master_task_pool (title, category, preferred_agent, milestone_priority)
    SELECT t.title, t.category, t.preferred_agent, t.m FROM unnest($1::text[], $2::text[], $3::text[], $4::int[]) AS t(title, category, preferred_agent, m)
    WHERE NOT EXISTS (SELECT 1 FROM hub_master_task_pool p WHERE p.title = t.title AND p.preferred_agent IS NOT DISTINCT FROM t.preferred_agent)`,
    [rows.map(r => r.title), rows.map(r => r.category), rows.map(r => r.preferred_agent), rows.map(r => r.milestone_priority)]);
}
// Fill a lane up to min (never beyond MAX_QUEUE). Pool order: milestone ASC, matching agent first, id ASC; follow-ons generated if pool runs dry.
async function fillTo(c, agent, min) {
  const have = await queuedCount(c, agent);
  const need = Math.min(min, MAX_QUEUE) - have;
  if (need <= 0) return { added: [], count: have };
  if ((await c.query('SELECT COUNT(*)::int n FROM hub_master_task_pool')).rows[0].n === 0) await ensurePool(c);
  const pick = await c.query(`SELECT id, title, category, milestone_priority FROM hub_master_task_pool WHERE used = FALSE AND (preferred_agent = $1 OR preferred_agent IS NULL)
    ORDER BY milestone_priority ASC, CASE WHEN preferred_agent = $1 THEN 0 ELSE 1 END, id ASC LIMIT $2 FOR UPDATE SKIP LOCKED`, [agent, need]);
  const added = [];
  for (const p of pick.rows) {
    await c.query('UPDATE hub_master_task_pool SET used = TRUE WHERE id = $1', [p.id]);
    added.push(await insertTask(c, agent, p));
  }
  while (added.length < need) { // pool dry: generate fresh numbered follow-ons (NBA Street first)
    const n = await nextNumber(c, agent);
    added.push(await insertTask(c, agent, { milestone_priority: 1, category: 'follow-on', title: 'Follow-on #' + n + ': NBA Street readiness review for ' + DOMAIN[agent] }));
  }
  return { added, count: await queuedCount(c, agent) };
}
const topFive = added => added.slice(0, 5).map(t => ({ task_number: t.task_number, title: t.title, milestone_priority: t.milestone_priority, milestone: MILESTONES[t.milestone_priority] }));
function headlineFor(agent, eventType, count, added, extra) {
  const label = labelOf(agent);
  const tops = topFive(added).map(t => '#' + t.task_number + ' [M' + t.milestone_priority + '] ' + t.title).join('; ');
  const verb = { seed_fill: 'queue seeded to ' + count, refill: 'queue auto-refilled to ' + count, add: 'task added, queue now ' + count, complete: 'task completed, queue now ' + count, reorder: 'queue reordered, queue now ' + count }[eventType] || eventType;
  return label + ' — ' + verb + (added.length ? ' (+' + added.length + ' added; top ' + Math.min(5, added.length) + ': ' + tops + ')' : '') + (extra ? ' ' + extra : '');
}
async function recordPush(c, agent, eventType, count, added, headline) {
  const r = await c.query('INSERT INTO hub_queue_pushes (agent, agent_label, event_type, queue_count, top_added, headline) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, created_at', [agent, labelOf(agent), eventType, count, JSON.stringify(topFive(added)), headline]);
  return r.rows[0];
}
// Emit the signed chat webhook (agent name + lane lead every payload) and store the HTTP status on the push row.
async function emitPush(pool, pushRow, agent, eventType, count, added, headline, extra) {
  const refilled = added.length > 0 && (eventType === 'seed_fill' || eventType === 'refill' || (extra && extra.refilled));
  const evName = refilled ? 'agent_queue.refilled' : 'agent_queue.changed';
  const label = labelOf(agent);
  const lane = AGENTS.find(a => a.id === agent).lane;
  const data = Object.assign({ agent_label: label, headline, summary: headline, agent, lane, action: eventType, queue_count: count, min_queue: MIN_QUEUE, max_queue: MAX_QUEUE, top_added: topFive(added), push_id: pushRow.id }, extra || {});
  let res;
  try { res = await hooks.emitHubEvent(evName, data, { force: true }); } catch (e) { res = { ok: false, error: e.message }; }
  const http = res && res.http_status ? res.http_status : null;
  await pool.query('UPDATE hub_queue_pushes SET http_status = $2 WHERE id = $1', [pushRow.id, http]).catch(() => {});
  return { event: evName, http_status: http, ok: !!(res && res.ok), skipped: res && res.skipped, error: res && res.error };
}
// Wrap a mutation: lock lane, apply, compact, auto-refill if < MIN, record push, then emit.
async function mutate(pool, agent, eventType, apply) {
  const out = await tx(pool, async c => {
    await lock(c, agent);
    const info = (await apply(c)) || {};
    await compact(c, agent);
    let fill = { added: [], count: await queuedCount(c, agent) };
    if (fill.count < MIN_QUEUE) { fill = await fillTo(c, agent, MIN_QUEUE); await compact(c, agent); }
    const refilled = fill.added.length > 0;
    const added = refilled ? fill.added : (info.added || []);
    const type = refilled ? 'refill' : eventType;
    const headline = headlineFor(agent, type, fill.count, added, info.extraText);
    const push = await recordPush(c, agent, type, fill.count, added, headline);
    return { info, fill, added, refilled, type, headline, push };
  });
  const extra = Object.assign({ refilled: out.refilled, trigger: eventType }, out.info.payload || {});
  const hook = await emitPush(pool, out.push, agent, out.type, out.fill.count, out.added, out.headline, extra);
  return { ok: true, agent, agent_label: labelOf(agent), queue_count: out.fill.count, min: MIN_QUEUE, max: MAX_QUEUE, refilled: out.refilled, refill_added: topFive(out.fill.added), event_type: out.type, headline: out.headline, push_id: out.push.id, chat_push: hook, result: out.info.result || null };
}

async function seedAgent(pool, agent) {
  return tx(pool, async c => {
    await lock(c, agent);
    await ensurePool(c);
    const cat = catalogue(agent);
    const have = await queuedCount(c, agent);
    const added = [];
    if (have < MIN_QUEUE) {
      const existing = new Set((await c.query('SELECT title FROM hub_agent_queues WHERE agent=$1', [agent])).rows.map(r => r.title));
      for (const t of cat.seed) { if (have + added.length >= MIN_QUEUE) break; if (existing.has(t.title)) continue; added.push(await insertTask(c, agent, t)); }
      await compact(c, agent);
    }
    const fill = await fillTo(c, agent, MIN_QUEUE);
    const all = added.concat(fill.added);
    await compact(c, agent);
    const count = await queuedCount(c, agent);
    if (!all.length) return { agent, count, added: [], push: null, headline: null };
    const headline = headlineFor(agent, 'seed_fill', count, all);
    return { agent, count, added: all, push: await recordPush(c, agent, 'seed_fill', count, all, headline), headline };
  });
}
async function seedAll(pool) {
  const lanes = [];
  for (const a of AGENT_IDS) {
    const r = await seedAgent(pool, a);
    let chat = null;
    if (r.push) chat = await emitPush(pool, r.push, a, 'seed_fill', r.count, r.added, r.headline, { refilled: true, trigger: 'seed' });
    lanes.push({ agent: a, agent_label: labelOf(a), queue_count: r.count, seeded_now: r.added.length, already_seeded: !r.push, chat_push: chat, push_id: r.push ? r.push.id : null });
  }
  const summary = lanes.map(l => l.agent_label + ' ' + l.queue_count).join(' · ');
  const headline = 'All 8 lanes (' + labelOf('DOT_CHIEF') + ' … ' + labelOf('GROK_AGENT_3') + ') queues at ' + MIN_QUEUE + '+: ' + summary;
  const sum = await hooks.emitHubEvent('agent_queue.changed', { agent_label: 'All 8 lanes', headline, summary: headline, action: 'seed_summary', lanes: lanes.map(l => ({ agent: l.agent, agent_label: l.agent_label, queue_count: l.queue_count })), min_queue: MIN_QUEUE, max_queue: MAX_QUEUE }, { force: true }).catch(e => ({ ok: false, error: e.message }));
  const poolStat = await pool.query('SELECT COUNT(*)::int total, COUNT(*) FILTER (WHERE NOT used)::int unused FROM hub_master_task_pool');
  return { ok: true, min: MIN_QUEUE, max: MAX_QUEUE, lanes, all_at_least_min: lanes.every(l => l.queue_count >= MIN_QUEUE), master_pool: poolStat.rows[0], summary_chat_push: { ok: !!sum.ok, http_status: sum.http_status || null, skipped: sum.skipped } };
}

// ---------------------------------------------------------------- mutations
function needAgent(b, tokenAgent) {
  const a = normAgent(b.agent || tokenAgent);
  if (!a) throw new QueueError(400, 'VALIDATION', 'agent must be one of ' + AGENT_IDS.join(', '));
  return a;
}
async function addTasks(pool, agent, b) {
  const items = Array.isArray(b.tasks) ? b.tasks : [{ title: b.title, category: b.category, milestone_priority: b.milestone_priority }];
  const clean = items.map(i => ({ title: typeof i.title === 'string' ? i.title.trim().slice(0, 300) : '', category: typeof i.category === 'string' ? i.category.trim().slice(0, 60) : null, milestone_priority: [1, 2, 3, 4].includes(Number(i.milestone_priority)) ? Number(i.milestone_priority) : 3 })).filter(i => i.title);
  if (!clean.length) throw new QueueError(400, 'VALIDATION', 'title (or tasks[]) required');
  if (clean.length > MAX_QUEUE) throw new QueueError(400, 'VALIDATION', 'at most ' + MAX_QUEUE + ' tasks per request');
  return mutate(pool, agent, 'add', async c => {
    const have = await queuedCount(c, agent);
    const room = Math.max(0, MAX_QUEUE - have);
    if (room === 0) throw new QueueError(409, 'QUEUE_FULL', labelOf(agent) + ' queue is at the ' + MAX_QUEUE + '-task maximum', { queue_count: have, max: MAX_QUEUE });
    const accepted = clean.slice(0, room), rejected = clean.slice(room);
    const added = [];
    for (const t of accepted) added.push(await insertTask(c, agent, t));
    return { added, payload: { rejected_over_cap: rejected.length }, result: { accepted: added.length, rejected_over_cap: rejected.map(r => r.title) } };
  });
}
async function findQueued(c, agent, b) {
  const num = Number(b.task_number);
  if (!Number.isInteger(num)) throw new QueueError(400, 'VALIDATION', 'task_number required');
  const r = await c.query("SELECT id, task_number, title, category, milestone_priority, position FROM hub_agent_queues WHERE agent=$1 AND task_number=$2 AND status='queued' FOR UPDATE", [agent, num]);
  if (!r.rows[0]) throw new QueueError(404, 'NOT_FOUND', 'no queued task #' + num + ' for ' + labelOf(agent));
  return r.rows[0];
}
async function completeTask(pool, agent, b) {
  return mutate(pool, agent, 'complete', async c => {
    const t = await findQueued(c, agent, b);
    await c.query("UPDATE hub_agent_queues SET status='done', updated_at=NOW() WHERE id=$1", [t.id]);
    return { added: [], payload: { completed: { task_number: t.task_number, title: t.title, milestone_priority: t.milestone_priority } }, result: { completed: t }, extraText: '— completed #' + t.task_number + ' "' + t.title + '"' };
  });
}
async function reorderQueue(pool, agent, b) {
  return mutate(pool, agent, 'reorder', async c => {
    if (Array.isArray(b.order)) {
      const nums = b.order.map(Number);
      if (nums.some(n => !Number.isInteger(n)) || new Set(nums).size !== nums.length) throw new QueueError(400, 'VALIDATION', 'order must be unique task numbers');
      const rows = (await c.query("SELECT task_number FROM hub_agent_queues WHERE agent=$1 AND status='queued' AND task_number = ANY($2::int[]) FOR UPDATE", [agent, nums])).rows;
      if (rows.length !== nums.length) throw new QueueError(404, 'NOT_FOUND', 'order contains task numbers that are not queued');
      await c.query("UPDATE hub_agent_queues SET position = position + 100000 WHERE agent=$1 AND status='queued'", [agent]);
      await c.query("UPDATE hub_agent_queues q SET position = o.ord FROM unnest($2::int[]) WITH ORDINALITY AS o(num, ord) WHERE q.agent=$1 AND q.status='queued' AND q.task_number = o.num", [agent, nums]);
      return { added: [], payload: { order: nums.slice(0, 20) }, result: { moved: nums.length }, extraText: '— moved ' + nums.length + ' tasks to the front' };
    }
    if (!(parseInt(b.position, 10) >= 1)) throw new QueueError(400, 'VALIDATION', 'position (>=1) or order[] required');
    const t = await findQueued(c, agent, b);
    const total = await queuedCount(c, agent);
    const to = Math.min(parseInt(b.position, 10), total);
    await c.query("UPDATE hub_agent_queues SET position = position + 1 WHERE agent=$1 AND status='queued' AND position >= $2 AND id <> $3", [agent, to, t.id]);
    await c.query('UPDATE hub_agent_queues SET position = $2 WHERE id = $1', [t.id, to]);
    return { added: [], payload: { moved: { task_number: t.task_number, from: t.position, to } }, result: { moved: { task_number: t.task_number, from: t.position, to } }, extraText: '— #' + t.task_number + ' moved from ' + t.position + ' to ' + to };
  });
}

// ---------------------------------------------------------------- read model
async function overview(pool) {
  const [cnt, top, ms, pool_, pushes] = await Promise.all([
    pool.query("SELECT agent, COUNT(*)::int n FROM hub_agent_queues WHERE status='queued' GROUP BY agent"),
    pool.query(`SELECT agent, task_number, title, milestone_priority, position FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY agent ORDER BY position, id) rn FROM hub_agent_queues WHERE status='queued') x WHERE rn <= 5 ORDER BY agent, position`),
    pool.query("SELECT agent, milestone_priority m, COUNT(*)::int n FROM hub_agent_queues WHERE status='queued' GROUP BY agent, milestone_priority"),
    pool.query('SELECT COUNT(*)::int total, COUNT(*) FILTER (WHERE NOT used)::int unused FROM hub_master_task_pool'),
    pool.query('SELECT id, agent, agent_label, event_type, queue_count, top_added, headline, http_status, created_at FROM hub_queue_pushes ORDER BY id DESC LIMIT 10'),
  ]);
  const by = Object.fromEntries(cnt.rows.map(r => [r.agent, r.n]));
  const agents = AGENTS.map(a => ({
    agent: a.id, name: a.name, lane: a.lane, agent_label: labelOf(a.id), queue_count: by[a.id] || 0, min: MIN_QUEUE, max: MAX_QUEUE, ok: (by[a.id] || 0) >= MIN_QUEUE && (by[a.id] || 0) <= MAX_QUEUE,
    by_milestone: Object.fromEntries(ms.rows.filter(r => r.agent === a.id).map(r => [r.m, r.n])),
    top_tasks: top.rows.filter(r => r.agent === a.id).map(r => ({ task_number: r.task_number, title: r.title, milestone_priority: r.milestone_priority, position: r.position })),
  }));
  return { ok: true, min: MIN_QUEUE, max: MAX_QUEUE, milestones: MILESTONES, ts: new Date().toISOString(), all_at_least_min: agents.every(a => a.queue_count >= MIN_QUEUE), total_queued: agents.reduce((s, a) => s + a.queue_count, 0),
    agents, master_pool: pool_.rows[0],
    recent_pushes: pushes.rows.map(r => ({ id: r.id, agent: r.agent, agent_label: r.agent_label, event_type: r.event_type, queue_count: r.queue_count, top_added: r.top_added, headline: r.headline, http_status: r.http_status, created_at: new Date(r.created_at).toISOString() })) };
}

// POST dispatcher for hub.js: returns { status, body }.
async function handlePost(pool, p, tokenAgent, b) {
  try {
    if (p === '/hub/agent-queues/seed') return { status: 200, body: await seedAll(pool) };
    const agent = needAgent(b, tokenAgent);
    if (p === '/hub/agent-queues/add') return { status: 200, body: await addTasks(pool, agent, b) };
    if (p === '/hub/agent-queues/complete') return { status: 200, body: await completeTask(pool, agent, b) };
    if (p === '/hub/agent-queues/reorder') return { status: 200, body: await reorderQueue(pool, agent, b) };
    return { status: 404, body: { ok: false, error: 'not found' } };
  } catch (e) {
    if (e instanceof QueueError) return { status: e.status, body: Object.assign({ ok: false, code: e.code, error: e.message }, e.extra || {}) };
    throw e;
  }
}

module.exports = { MIN_QUEUE, MAX_QUEUE, MILESTONES, AGENTS, AGENT_IDS, labelOf, normAgent, catalogue, poolRows, migrate, overview, handlePost, seedAll, mutate, fillTo, QueueError };
