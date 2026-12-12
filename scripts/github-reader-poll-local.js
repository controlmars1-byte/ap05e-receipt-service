#!/usr/bin/env node
'use strict';
// Local preview harness for the githubReader.js 60-second ETag poller.
// Serves the same read-only GET /hub/github-reader/poll as server.js, but
// authenticates through the already signed-in gh CLI instead of the Render
// env token, so no token is read, set or printed here. GET requests only.
//   node scripts/github-reader-poll-local.js [port]   (default 8787, binds 127.0.0.1)
const http = require('node:http');
const { execFile } = require('node:child_process');
const reader = require('../githubReader');

function ghFetch(url, init) {
  const u = new URL(url);
  if (u.origin !== 'https://api.github.com' || (init && init.method && init.method !== 'GET')) {
    return Promise.reject(new Error('read-only GitHub GET only'));
  }
  const args = ['api', '-i', '-H', 'Accept: application/vnd.github+json'];
  const inm = init && init.headers && init.headers['If-None-Match'];
  if (inm) args.push('-H', 'If-None-Match: ' + inm);
  args.push(u.pathname.slice(1) + u.search);
  return new Promise((resolve) => {
    execFile('gh', args, { maxBuffer: 8 * 1024 * 1024 }, (_err, stdout) => {
      const text = String(stdout || '').replace(/\r\n/g, '\n');
      const cut = text.indexOf('\n\n');
      const head = (cut === -1 ? text : text.slice(0, cut)).split('\n');
      const body = cut === -1 ? '' : text.slice(cut + 2);
      const status = Number((/^HTTP\/\S+ (\d{3})/.exec(head[0] || '') || [])[1] || 0);
      const headers = {};
      for (const line of head.slice(1)) { const i = line.indexOf(':'); if (i > 0) headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim(); }
      resolve({ status, ok: status >= 200 && status < 300, headers: { get: (n) => headers[n.toLowerCase()] || null }, text: async () => body });
    });
  });
}

const pollers = new Map();
const env = { BLACK_LABEL_AI_github_readonly_token: 'gh-cli-session' }; // placeholder: auth is gh's, never sent
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (req.method !== 'GET' || url.pathname !== '/hub/github-reader/poll') return send(404, { ok: false });
  const ref = url.searchParams.get('ref') || reader.PREVIEW_BRANCH;
  if (!reader.POLL_REFS.includes(ref)) return send(400, { ok: false, error: 'ref not allowed' });
  if (!pollers.has(ref)) pollers.set(ref, reader.createEtagPoller({ ref, env, fetch: ghFetch }));
  try { return send(200, await pollers.get(ref).poll()); }
  catch (err) { return send(502, { ok: false, ref, error: err && err.name === 'ChiefSyncError' ? 'chief notes failed validation' : 'github contents read failed' }); }
});
server.listen(Number(process.argv[2]) || 8787, '127.0.0.1', () => console.log('github-reader poll harness on 127.0.0.1:' + server.address().port));
