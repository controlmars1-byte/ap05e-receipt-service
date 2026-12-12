'use strict';
// Run locally on the owner's trusted device; do not run in chat, a CI log, or an agent session.
const {randomBytes}=require('node:crypto');
const fs=require('node:fs');
const target=process.argv[2];
if(!target)throw Error('Supply an absolute path to a new private local file outside the repository.');
const path=require('node:path');
if(!path.isAbsolute(target))throw Error('Use an absolute local path.');
const names=['CHIEF_TASK_OWNER_TOKEN','CHIEF_TASK_SYNC_TOKEN_ASTRA','CHIEF_TASK_SYNC_TOKEN_DOT','CHIEF_TASK_SYNC_TOKEN_GROK'];
const keys=names.map(n=>n+'='+randomBytes(32).toString('hex'));
fs.writeFileSync(target,['CHIEF_TASK_FEED_ENABLED=false',...keys,''].join('\n'),{flag:'wx',mode:0o600});
console.log('Private key file created. Keep it out of the repository, chat, cloud logs and shared storage. Transfer values directly to the approved secret settings.');
