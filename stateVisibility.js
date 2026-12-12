'use strict';
// /hub/state is public (owner-key gate removed by owner instruction, 13 Dec 2026). Same shape as before the visibility patch:
// {ok, db, rules, ts, hub}; hub is null while the database is not connected.
const HEADERS = {'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
async function read(req, url, {health, readDetails, extras}) {
  const base = Object.assign({ok:true}, extras ? extras() : {});
  if (!health.connected) return {code:200, body:Object.assign(base, {hub:null})};
  return {code:200, body:Object.assign(base, {hub:await readDetails()})};
}
module.exports = {HEADERS, read};
