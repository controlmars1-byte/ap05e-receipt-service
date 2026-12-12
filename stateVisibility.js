'use strict';
const HEADERS = {'Cache-Control':'no-store, private','Vary':'Authorization','X-Content-Type-Options':'nosniff'};
const STATUSES = ['open','claimed','completed','blocked','dead_letter','failed','cancelled'];
function summary(health, rows) {
  const counts = Object.fromEntries(STATUSES.map(key => [key,0]));
  for (const row of rows) {
    if (STATUSES.includes(row.status) && Number.isSafeInteger(row.n) && row.n >= 0) counts[row.status] = row.n;
  }
  return {ok:true, visibility:'summary', db:{configured:!!health.configured, connected:!!health.connected, migrated:!!health.migrated}, counts, hub:null};
}
async function read(req, url, {authorizeOwner, health, readCounts, readDetails}) {
  const details = url.searchParams.get('view') === 'owner';
  if (details) {
    if (authorizeOwner(req) !== 'ok') return {code:401, body:{ok:false,error:'unauthorized'}};
    if (!health.connected) return {code:503,body:{ok:false,error:'hub unavailable'}};
    return {code:200,body:{ok:true,visibility:'owner',hub:await readDetails()}};
  }
  return {code:200,body:summary(health,health.connected ? await readCounts() : [])};
}
module.exports = {HEADERS, read};
