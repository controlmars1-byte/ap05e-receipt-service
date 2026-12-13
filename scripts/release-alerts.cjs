'use strict';
// Read-only import of authenticated Render deploy snapshots; never calls Render or sends email.
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const FAILURE = new Set(['build_failed','pre_deploy_failed','update_failed']);
const ID = /^dep-[a-z0-9]{8,80}$/;
const SHA = /^[a-f0-9]{7,64}$/;
const SERVICE = /^srv-[a-z0-9]{8,80}$/;
const MAX_INPUT = 4 * 1024 * 1024;

function requireService(service) {
  if (typeof service !== 'string' || !SERVICE.test(service)) throw new Error('Expected the scoped Render service ID.');
  return service;
}
function parseState(state, service) {
  if (!state) return [];
  if (state.version !== 1 || state.service !== service || !Number.isFinite(state.baselineFinishedAt) || !Array.isArray(state.seen) ||
      state.seen.some(key => typeof key !== 'string' || !/^dep-[a-z0-9]{8,80}:(?:live|rollback|failure)$/.test(key)))
    throw new Error('State is invalid or belongs to another Render service.');
  return state.seen;
}
function normalize(raw) {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('Expected a nonempty Render deploy JSON array.');
  return raw.map(item => {
    const d = item?.deploy ?? item;
    if (typeof d?.id !== 'string' || !ID.test(d.id) || typeof d.status !== 'string')
      throw new Error('Snapshot contains an invalid deploy record.');
    const kind = FAILURE.has(d.status) ? 'failure' :
      d.status === 'live' ? (d.trigger === 'rollback' ? 'rollback' : 'live') : null;
    const timestamp = typeof d.finishedAt === 'string' ? Date.parse(d.finishedAt) : NaN;
    // A verified terminal state must come from Render and include its finish time.
    if (kind && !Number.isFinite(timestamp)) throw new Error('Terminal deploy has no valid finish time. Fetch a fresh status.');
    const commit = typeof d.commit?.id === 'string' && SHA.test(d.commit.id) ? d.commit.id : null;
    return {
      id: d.id, kind, status: d.status, commit, timestamp,
    };
  });
}
function classify(snapshot, previous, service) {
  requireService(service);
  const seen = new Set(parseState(previous,service));
  const terminal = normalize(snapshot).filter(d => d.kind)
    .sort((a,b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id));
  const baselineFinishedAt = previous?.baselineFinishedAt ?? Math.max(0,...terminal.map(d=>d.timestamp));
  const alerts = [];
  for (const d of terminal) {
    const dedupeKey = d.id + ':' + d.kind;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    if (!previous || d.timestamp <= baselineFinishedAt) continue; // Never notify on historical pages.
    const kind = d.kind;
    const label = kind === 'failure' ? 'Deployment failed' : kind === 'rollback' ? 'Rollback live' : 'Release live';
    const observed = new Date(d.timestamp).toISOString();
    const terminalText = [label, d.id, d.commit ? d.commit.slice(0,12) : null, d.status, observed].filter(Boolean).join(' | ');
    const emailDraft = kind === 'failure' ? null : {
      subject: 'Hub V2: ' + label,
      body: [
        'Render reports ' + (kind === 'rollback' ? 'the rollback is live.' : 'the deployment is live.'),
        'Deploy: ' + d.id,
        'Commit: ' + (d.commit ?? 'not included in the Render snapshot'),
        'Finished (UTC): ' + observed,
        'Preview tests and post-release health: not verified by this watcher.',
      ].join('\n'),
    };
    alerts.push({
      eventId: service + ':' + dedupeKey,
      kind, service, deployId: d.id, status: d.status, commit: d.commit, finishedAt: observed,
      terminal: kind === 'live' ? null : terminalText,
      emailDraft,
    });
  }
  return { state: {version:1, service, baselineFinishedAt, seen:[...seen]}, alerts };
}
function readState(statePath) {
  try {
    const info = fs.lstatSync(statePath);
    if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077))
      throw new Error('Use a regular private state file (mode 0600).');
    if (info.size > MAX_INPUT) throw new Error('State file too large.');
    return JSON.parse(fs.readFileSync(statePath,'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}
function writeState(statePath,state) {
  const temporary = statePath + '.' + randomUUID();
  try {
    fs.writeFileSync(temporary,JSON.stringify(state)+'\n',{mode:0o600,flag:'wx'});
    fs.renameSync(temporary,statePath);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}
async function readInput(){
  let n=0; const chunks=[];
  for await(const chunk of process.stdin){
    n+=chunk.length;
    if(n>MAX_INPUT) throw new Error('Render snapshot too large.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
async function cli([serviceArg,stateArg,mode,...rest]) {
  const service=requireService(serviceArg);
  if (!stateArg || ![undefined,'--dry-run'].includes(mode) || rest.length)
    throw new Error('Usage: node scripts/release-alerts.cjs SERVICE_ID STATE_FILE [--dry-run] < deploys.json');
  const snapshot=await readInput();
  const statePath=path.resolve(stateArg), lockPath=statePath+'.lock';
  let lock;
  try{
    if(mode!=='--dry-run') lock=fs.openSync(lockPath,'wx',0o600);
    const previous=readState(statePath);
    const result=classify(snapshot,previous,service);
    if(mode!=='--dry-run') writeState(statePath,result.state);
    process.stdout.write(JSON.stringify({
      baseline:!previous, dryRun:mode==='--dry-run',
      recipients:[], delivery:{email:'disabled',bot:'disabled'},
      alerts:result.alerts,
    })+'\n');
  }finally{
    if(lock!==undefined){fs.closeSync(lock);fs.unlinkSync(lockPath);}
  }
}
if(require.main===module) cli(process.argv.slice(2)).catch(()=>{
  // Do not echo malformed input, file paths, HTTP bodies or operator credentials.
  process.stderr.write('Release alert preview failed: check service, snapshot, private state permissions or state lock.\n');
  process.exitCode=1;
});
module.exports={classify};
