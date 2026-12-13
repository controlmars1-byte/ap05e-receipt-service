#!/usr/bin/env node
'use strict';
// Normalizes chief-backlog/{grok,dot,astra}.json (clock-in / clock-out / archive / slot shift). Used by .github/workflows/chief-board-clock.yml.
const fs=require('fs');const path=require('path');
const clock=require('../boardClock');
const dir=path.join(__dirname,'..','chief-backlog');
let changed=0;
for(const seat of clock.SEATS){
  const p=path.join(dir,seat+'.json');
  const doc=JSON.parse(fs.readFileSync(p,'utf8'));
  const r=clock.normalizeDoc(doc);
  if(r.changed){fs.writeFileSync(p,JSON.stringify(r.doc,null,2)+'\n');changed++;}
  console.log(seat+': '+(r.changed?'normalized':'clean')+' archived='+r.archived.join(',')+' clocked_in='+r.clockedIn.join(',')+' active='+r.doc.active.length+' completed='+r.doc.completed.length);
}
console.log('changed_files='+changed);
