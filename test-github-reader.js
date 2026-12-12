'use strict';
// Mocked Contents API checks. Sync stays off. No live token is required or printed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const reader = require('./githubReader');

process.env.CHIEF_TASK_FEED_ENABLED = 'false';
const FIXTURE = 'fixture-readonly-not-secret';
const OTHER_KEYS = {
  GITHUB_TOKEN: 'other-github-token',
  GH_TOKEN: 'other-gh-token',
  GH_PAT: 'other-gh-pat',
  BLACK_LABEL_AI_GITHUB_READONLY_TOKEN: 'wrong-case-not-used',
};

function envWithToken() {
  return Object.assign({ CHIEF_TASK_FEED_ENABLED: 'false', BLACK_LABEL_AI_github_readonly_token: FIXTURE }, OTHER_KEYS);
}

function fileBody(path, text) {
  return JSON.stringify({
    type: 'file',
    encoding: 'base64',
    content: Buffer.from(text, 'utf8').toString('base64'),
    sha: 'abc123',
    path,
  });
}

function fixture(label, tasks) {
  const assigned = tasks || {};
  let text = '# Chief of Staff Task List — ' + label + '\n\n';
  for (let n = 1; n <= reader.SLOT_COUNT; n++) {
    const task = assigned[n];
    text += '## ' + n + '. ' + (task ? task.title : '(empty — ready for assignment)') + '\n\n';
    text += '- **Title:** ' + (task ? task.title : '') + '\n';
    text += '- **Task ID:** ' + (task ? task.id : '') + '\n';
    text += '- **Owner/Lane:** ' + label + '\n';
    text += '- **Status:** ' + (task ? task.status : 'Empty') + '\n';
    text += '- **Priority:** ' + (task ? (task.priority || 'Normal') : '') + '\n';
    text += '- **Notes:** ' + (task ? (task.notes || '') : '') + '\n\n';
    text += 'dashboard-push: true\n\n';
  }
  return text;
}

const labels = { grok: 'Chief of Grok', chatgpt: 'Chief of ChatGPT', dot: 'Chief of Dot' };

async function main() {
  const src = fs.readFileSync(require.resolve('./githubReader.js'), 'utf8');
  const serverSrc = fs.readFileSync(require.resolve('./server.js'), 'utf8');
  const hubSrc = fs.readFileSync(require.resolve('./hub.js'), 'utf8');
  assert.match(src, /process\.env\.BLACK_LABEL_AI_github_readonly_token/);
  assert.match(src, /process\.env\.CHIEF_TASK_FEED_ENABLED/);
  assert.doesNotMatch(src, /CHIEF_TASK_FEED_ENABLED\s*=/);
  assert.doesNotMatch(src, /syncEnabled:\s*false/);
  for (const name of Object.keys(OTHER_KEYS)) assert.equal(src.includes(name), false, name);
  assert.match(serverSrc, /require\('\.\/githubReader'\)/);
  assert.match(serverSrc, /githubReader\.readChiefCounts\(\{ env: process\.env/);
  assert.match(serverSrc, /process\.env\.CHIEF_TASK_OWNER_TOKEN/);
  assert.match(serverSrc, /process\.env\.BLACK_LABEL_AI_github_readonly_token/);
  assert.match(serverSrc, /CHIEF_TASK_SYNC_TOKEN_/);
  assert.match(serverSrc, /feedSyncEnabled\(process\.env\)/);
  assert.doesNotMatch(serverSrc, /syncEnabled:\s*false/);
  assert.doesNotMatch(serverSrc, /CHIEF_TASK_FEED_ENABLED\s*=/);
  assert.equal(hubSrc.includes('githubReader'), false);
  assert.equal(hubSrc.includes('BLACK_LABEL_AI_github_readonly_token'), false);
  assert.equal(fs.readFileSync(require.resolve('./dashboard.html'), 'utf8').includes('/hub/github-reader/counts'), false);

  const saved = process.env.BLACK_LABEL_AI_github_readonly_token;
  const savedWrong = process.env.BLACK_LABEL_AI_GITHUB_READONLY_TOKEN;
  try {
    delete process.env.BLACK_LABEL_AI_github_readonly_token;
    process.env.BLACK_LABEL_AI_GITHUB_READONLY_TOKEN = OTHER_KEYS.BLACK_LABEL_AI_GITHUB_READONLY_TOKEN;
    assert.equal(reader.githubReadonlyToken(), '');
    process.env.BLACK_LABEL_AI_github_readonly_token = '  ' + FIXTURE + '\n';
    assert.equal(reader.githubReadonlyToken(), FIXTURE);
  } finally {
    if (saved === undefined) delete process.env.BLACK_LABEL_AI_github_readonly_token;
    else process.env.BLACK_LABEL_AI_github_readonly_token = saved;
    if (savedWrong === undefined) delete process.env.BLACK_LABEL_AI_GITHUB_READONLY_TOKEN;
    else process.env.BLACK_LABEL_AI_GITHUB_READONLY_TOKEN = savedWrong;
  }
  assert.equal(reader.githubReadonlyToken(envWithToken()), FIXTURE);
  assert.equal(reader.githubReadonlyToken(OTHER_KEYS), '');

  let calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('live fetch must not run'); };
  try {
    await assert.rejects(
      () => reader.fetchContents(reader.CHIEF_FILES.grok, { env: OTHER_KEYS }),
      (err) => err.code === 'missing_token' && !err.message.includes(OTHER_KEYS.GITHUB_TOKEN)
    );
    assert.equal(calls.length, 0);
    await assert.rejects(
      () => reader.fetchContents('../secrets', { env: envWithToken(), fetch: async () => { calls.push('no'); } }),
      (err) => err.code === 'invalid_path'
    );
    assert.equal(calls.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }

  const grokUrl = reader.contentsUrl(reader.CHIEF_FILES.grok);
  assert.equal(grokUrl.origin, 'https://api.github.com');
  assert.equal(grokUrl.pathname, '/repos/controlmars1-byte/black-label-ai/contents/team-notes/chief-of-staff-grok.md');
  assert.equal(grokUrl.searchParams.get('ref'), 'main');
  assert.equal(grokUrl.href.includes(FIXTURE), false);

  const PIN = '0123456789abcdef0123456789abcdef01234567';
  const MARKER = 'COUNT-ONLY-MARKER-TITLE';
  function chiefMarkdown(chief) {
    const tasks = chief === 'grok' ? { 1: { id: 'FICT-GROK-001', title: MARKER, status: 'Queued', notes: 'private note ' + MARKER } } : {};
    return fixture(labels[chief], tasks);
  }
  function mockGithub(bucket) {
    let commitReads = 0;
    return async (url, init) => {
      bucket.push({ url: String(url), init });
      const parsed = new URL(url);
      if (parsed.pathname === '/repos/controlmars1-byte/black-label-ai/commits/main') {
        commitReads += 1;
        const sha = commitReads === 1 ? PIN : 'ffffffffffffffffffffffffffffffffffffffff';
        return { ok: true, status: 200, text: async () => JSON.stringify({ sha, commit: { message: MARKER }, files: [{ patch: MARKER }] }) };
      }
      const file = reader.CHIEFS.map((name) => reader.CHIEF_FILES[name]).find((item) => parsed.pathname.endsWith(item));
      const chief = reader.CHIEFS.find((name) => reader.CHIEF_FILES[name] === file);
      return { ok: true, status: 200, text: async () => fileBody(file, chiefMarkdown(chief)) };
    };
  }
  calls = [];
  const read = await reader.readChiefFiles({ env: envWithToken(), fetch: mockGithub(calls) });
  assert.equal(calls.length, 4);
  assert.equal(process.env.CHIEF_TASK_FEED_ENABLED, 'false');
  assert.equal(read.readOnly, true);
  assert.equal(read.commit, PIN);
  assert.equal(read.repo, 'controlmars1-byte/black-label-ai');
  assert.equal(JSON.stringify(read).includes(FIXTURE), false);
  assert.equal(calls.filter((call) => new URL(call.url).pathname.endsWith('/commits/main')).length, 1);
  assert.equal(calls[0].init.headers.Accept, 'application/vnd.github.sha');
  const contentCalls = calls.slice(1);
  assert.deepEqual(contentCalls.map((call) => new URL(call.url).searchParams.get('ref')), [PIN, PIN, PIN]);
  assert.equal(contentCalls.some((call) => new URL(call.url).searchParams.get('ref') === 'main'), false);
  for (const call of calls) {
    assert.equal(call.init.method, 'GET');
    assert.equal(call.init.redirect, 'manual');
    assert.equal(call.init.headers.Authorization, 'Bearer ' + FIXTURE);
    assert.equal(call.init.headers['User-Agent'], 'ap05e-receipt-service');
    assert.equal(call.init.headers['X-GitHub-Api-Version'], '2022-11-28');
    assert.equal(call.url.includes(FIXTURE), false);
    for (const value of Object.values(OTHER_KEYS)) assert.equal(call.init.headers.Authorization.includes(value), false);
  }
  for (const call of contentCalls) assert.equal(call.init.headers.Accept, 'application/vnd.github+json');
  assert.deepEqual(contentCalls.map((call) => new URL(call.url).pathname), reader.CHIEFS.map((chief) => '/repos/controlmars1-byte/black-label-ai/contents/' + reader.CHIEF_FILES[chief]));
  const counted = await reader.readChiefCounts({ env: envWithToken(), fetch: mockGithub([]) });
  assert.equal(counted.commit, PIN);
  assert.equal(counted.syncEnabled, false);
  assert.equal(counted.counts.grok.items, 20);
  assert.equal(counted.counts.grok.populated, 1);
  assert.equal(counted.counts.total.items, 60);
  assert.equal(counted.counts.total.populated, 1);
  assert.equal(counted.files, undefined);
  assert.equal(JSON.stringify(counted).includes(MARKER), false);
  assert.equal(counted.syncEnabled, false);
  const enabledEnv = Object.assign({}, envWithToken(), { CHIEF_TASK_FEED_ENABLED: 'true' });
  const enabledCounts = await reader.readChiefCounts({ env: enabledEnv, fetch: mockGithub([]) });
  assert.equal(enabledCounts.syncEnabled, true);
  assert.equal(reader.feedSyncEnabled(enabledEnv), true);
  assert.equal(JSON.stringify(enabledCounts).includes(MARKER), false);
  const disabledEnv = Object.assign({}, envWithToken(), { CHIEF_TASK_FEED_ENABLED: 'false' });
  assert.equal((await reader.readChiefCounts({ env: disabledEnv, fetch: mockGithub([]) })).syncEnabled, false);
  const unsetEnv = Object.assign({}, envWithToken());
  delete unsetEnv.CHIEF_TASK_FEED_ENABLED;
  assert.equal(reader.feedSyncEnabled(unsetEnv), false);
  assert.equal(process.env.CHIEF_TASK_FEED_ENABLED, 'false');
  let pinnedRedirects = 0;
  await assert.rejects(
    () => reader.readChiefFiles({
      env: envWithToken(),
      fetch: async () => { pinnedRedirects += 1; return { ok: false, status: 302, text: async () => 'redirect body' }; },
    }),
    (err) => err.code === 'redirect' && !String(err.message).includes(FIXTURE)
  );
  assert.equal(pinnedRedirects, 1);
  const texts = {};
  for (const chief of reader.CHIEFS) {
    assert.equal(read.files[chief].text.includes('dashboard-push: true'), true);
    texts[chief] = read.files[chief].text;
  }
  const snap = reader.buildSnapshot(texts, { mode: 'contents-api' });
  assert.equal(snap.readOnly, true);
  assert.equal(snap.syncEnabled, false);
  assert.equal(snap.totals.slots, 60);
  assert.equal(snap.totals.allDashboardPush, true);
  assert.equal(snap.source.repo, 'controlmars1-byte/black-label-ai');
  assert.equal(process.env.CHIEF_TASK_FEED_ENABLED, 'false');

  await assert.rejects(
    () => reader.fetchContents(reader.CHIEF_FILES.dot, {
      env: envWithToken(),
      fetch: async () => ({ ok: false, status: 401, text: async () => { throw new Error('error body must not be read'); } }),
    }),
    (err) => err.code === 'github' && err.status === 401 && err.message === 'GitHub contents read failed (401)' && !err.message.includes(FIXTURE)
  );
  let redirectCalls = 0;
  await assert.rejects(
    () => reader.fetchContents(reader.CHIEF_FILES.dot, {
      env: envWithToken(),
      fetch: async () => { redirectCalls += 1; return { ok: false, status: 302, headers: { get: () => 'https://example.invalid/token-sink' }, text: async () => 'redirect body' }; },
    }),
    (err) => err.code === 'redirect' && err.status === 302 && !err.message.includes(FIXTURE)
  );
  assert.equal(redirectCalls, 1);
  await assert.rejects(
    () => reader.fetchContents(reader.CHIEF_FILES.dot, {
      env: envWithToken(),
      fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify([{ type: 'dir', name: 'team-notes' }]) }),
    }),
    (err) => err.code === 'not_file'
  );

  const populated = {
    grok: fixture(labels.grok, { 1: { id: 'FICT-GROK-001', title: 'Fictional Grok task', status: 'In Progress', priority: 'High', notes: 'Depends on FICT-DOT-002.' } }),
    chatgpt: fixture(labels.chatgpt, { 1: { id: 'FICT-CHAT-001', title: 'Fictional ChatGPT task', status: 'Blocked' } }),
    dot: fixture(labels.dot, { 1: { id: 'FICT-DOT-001', title: 'Fictional Dot template', status: 'Template' }, 2: { id: 'FICT-DOT-002', title: 'Fictional Dot done', status: 'Done' } }),
  };
  const parsed = reader.buildSnapshot(populated, { mode: 'local' });
  assert.equal(parsed.totals.populated, 3);
  assert.equal(parsed.chiefs.grok.slots[0].taskId, 'FICT-GROK-001');
  assert.deepEqual(parsed.chiefs.grok.slots[0].mentionedIds, ['FICT-DOT-002']);
  assert.equal(parsed.chiefs.dot.slots[0].kind, 'template');
  assert.equal(parsed.syncEnabled, false);
  assert.equal(reader.buildSnapshot(populated, { env: { CHIEF_TASK_FEED_ENABLED: 'true' } }).syncEnabled, true);
  assert.equal(reader.buildSnapshot(populated, { env: { CHIEF_TASK_FEED_ENABLED: 'false' } }).syncEnabled, false);
  assert.equal(reader.buildSnapshot(populated, { env: {} }).syncEnabled, false);
  assert.equal(process.env.CHIEF_TASK_FEED_ENABLED, 'false');
  const dup = fixture(labels.grok, { 1: { id: 'COS-001', title: 'A', status: 'Queued' }, 2: { id: 'COS-001', title: 'B', status: 'Queued' } });
  assert.throws(() => reader.buildSnapshot(Object.assign({}, populated, { grok: dup })), (err) => err instanceof reader.ChiefSyncError && /duplicate Task ID 'COS-001'/.test(err.message));
  assert.throws(() => reader.buildSnapshot(Object.assign({}, populated, { grok: populated.grok.replace(/## 7\. [^\n]*\n/, '') })), (err) => err instanceof reader.ChiefSyncError && /missing slot 7/.test(err.message));
  assert.equal(process.env.CHIEF_TASK_FEED_ENABLED, 'false');

  const { server, githubReaderRuntime, GITHUB_COUNTS_PATH, ownerToken } = require('./server');
  const SHARED = 's'.repeat(40);
  const distinctOwner = 'o'.repeat(40);
  for (const key of ['BLACK_LABEL_AI_github_readonly_token', 'CHIEF_TASK_SYNC_TOKEN_ASTRA', 'CHIEF_TASK_SYNC_TOKEN_DOT', 'CHIEF_TASK_SYNC_TOKEN_GROK', 'CHIEF_TASK_SYNC_TOKEN_CUSTOM', 'TOKEN_ASTRA', 'TOKEN_DOT_CHIEF']) {
    const env = { CHIEF_TASK_OWNER_TOKEN: SHARED, BLACK_LABEL_AI_github_readonly_token: 'g'.repeat(40) };
    env[key] = SHARED;
    assert.equal(ownerToken(env), '', key);
  }
  assert.equal(ownerToken({ CHIEF_TASK_OWNER_TOKEN: 'ab1C' }), 'ab1C');
  assert.equal(ownerToken({ CHIEF_TASK_OWNER_TOKEN: 'ab1' }), '');
  assert.equal(ownerToken({ CHIEF_TASK_OWNER_TOKEN: 'ab1C', TOKEN_ASTRA: 'ab1C' }), '');
  assert.equal(ownerToken({
    CHIEF_TASK_OWNER_TOKEN: distinctOwner,
    BLACK_LABEL_AI_github_readonly_token: 'g'.repeat(40),
    CHIEF_TASK_SYNC_TOKEN_ASTRA: 'a'.repeat(40),
    CHIEF_TASK_SYNC_TOKEN_DOT: 'd'.repeat(40),
    CHIEF_TASK_SYNC_TOKEN_GROK: 'k'.repeat(40),
    TOKEN_GROK_BUILD: 'w'.repeat(40),
  }), distinctOwner);
  const OWNER_TOKEN = 'o'.repeat(40);
  const WORKER_TOKEN = 'w'.repeat(40);
  const savedOwner = process.env.CHIEF_TASK_OWNER_TOKEN;
  const savedGithub = process.env.BLACK_LABEL_AI_github_readonly_token;
  const savedWorker = process.env.TOKEN_ASTRA;
  process.env.CHIEF_TASK_FEED_ENABLED = 'false';
  process.env.CHIEF_TASK_OWNER_TOKEN = OWNER_TOKEN;
  process.env.BLACK_LABEL_AI_github_readonly_token = FIXTURE;
  process.env.TOKEN_ASTRA = WORKER_TOKEN;
  const githubCalls = [];
  githubReaderRuntime.fetch = mockGithub(githubCalls);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = 'http://127.0.0.1:' + server.address().port + GITHUB_COUNTS_PATH;
    const call = async (headers, method) => {
      const res = await fetch(base, { method: method || 'GET', headers });
      return { status: res.status, body: await res.json() };
    };
    githubCalls.length = 0;
    const signedOut = await call();
    assert.equal(signedOut.status, 401);
    assert.equal(signedOut.body.error, 'unauthorized');
    assert.equal('counts' in signedOut.body, false);
    assert.equal(githubCalls.length, 0);
    const wrong = await call({ Authorization: 'Bearer ' + 'x'.repeat(40) });
    assert.equal(wrong.status, 401);
    assert.equal(githubCalls.length, 0);
    const worker = await call({ Authorization: 'Bearer ' + WORKER_TOKEN });
    assert.equal(worker.status, 401);
    assert.equal(githubCalls.length, 0);
    const posted = await call({ Authorization: 'Bearer ' + OWNER_TOKEN }, 'POST');
    assert.equal(posted.status, 405);
    assert.equal(githubCalls.length, 0);
    const ok = await call({ Authorization: 'Bearer ' + OWNER_TOKEN });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.commit, PIN);
    assert.equal(ok.body.readOnly, true);
    assert.equal(ok.body.syncEnabled, false);
    assert.equal(githubCalls.filter((item) => new URL(item.url).pathname.endsWith('/commits/main')).length, 1);
    assert.deepEqual(githubCalls.filter((item) => new URL(item.url).pathname.includes('/contents/')).map((item) => new URL(item.url).searchParams.get('ref')), [PIN, PIN, PIN]);
    for (const item of githubCalls) {
      assert.equal(item.init.headers.Authorization, 'Bearer ' + FIXTURE);
      assert.equal(item.init.headers.Authorization.includes(OWNER_TOKEN), false);
    }
    process.env.CHIEF_TASK_FEED_ENABLED = 'true';
    const enabled = await call({ Authorization: 'Bearer ' + OWNER_TOKEN });
    assert.equal(enabled.status, 200);
    assert.equal(enabled.body.syncEnabled, true);
    assert.equal(enabled.body.counts.total.items, 60);
    assert.equal(JSON.stringify(enabled.body).includes(MARKER), false);
    process.env.CHIEF_TASK_FEED_ENABLED = 'false';
    const disabledAgain = await call({ Authorization: 'Bearer ' + OWNER_TOKEN });
    assert.equal(disabledAgain.status, 200);
    assert.equal(disabledAgain.body.syncEnabled, false);
    assert.equal(process.env.CHIEF_TASK_FEED_ENABLED, 'false');
    for (const key of ['BLACK_LABEL_AI_github_readonly_token', 'CHIEF_TASK_SYNC_TOKEN_ASTRA', 'CHIEF_TASK_SYNC_TOKEN_DOT', 'CHIEF_TASK_SYNC_TOKEN_GROK', 'CHIEF_TASK_SYNC_TOKEN_CUSTOM', 'TOKEN_DOT_CHIEF']) {
      const saved = process.env[key];
      process.env.CHIEF_TASK_OWNER_TOKEN = SHARED;
      process.env[key] = SHARED;
      if (key !== 'BLACK_LABEL_AI_github_readonly_token') process.env.BLACK_LABEL_AI_github_readonly_token = FIXTURE;
      githubCalls.length = 0;
      const collidedKey = await call({ Authorization: 'Bearer ' + SHARED });
      assert.equal(collidedKey.status, 503, key);
      assert.equal(collidedKey.body.error, 'owner credential not configured', key);
      assert.equal(githubCalls.length, 0, key);
      assert.equal(JSON.stringify(collidedKey.body).includes(SHARED), false);
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    }
    process.env.CHIEF_TASK_OWNER_TOKEN = OWNER_TOKEN;
    process.env.BLACK_LABEL_AI_github_readonly_token = FIXTURE;
    process.env.CHIEF_TASK_FEED_ENABLED = 'false';
    assert.equal(ok.body.branch, 'main');
    assert.equal(ok.body.counts.grok.items, 20);
    assert.equal(ok.body.counts.grok.populated, 1);
    assert.equal(ok.body.counts.chatgpt.items, 20);
    assert.equal(ok.body.counts.dot.empty, 20);
    assert.equal(ok.body.counts.total.items, 60);
    assert.equal(ok.body.counts.total.populated, 1);
    const raw = JSON.stringify(ok.body);
    assert.equal(raw.includes(MARKER), false);
    assert.equal(raw.includes('dashboard-push'), false);
    assert.equal(raw.includes(FIXTURE), false);
    assert.equal(raw.includes(OWNER_TOKEN), false);
    assert.equal(ok.body.files, undefined);
    assert.equal(ok.body.counts.grok.slots, undefined);
    assert.equal(process.env.CHIEF_TASK_FEED_ENABLED, 'false');
    delete process.env.CHIEF_TASK_OWNER_TOKEN;
    githubCalls.length = 0;
    const unconfigured = await call();
    assert.equal(unconfigured.status, 503);
    assert.equal(unconfigured.body.error, 'owner credential not configured');
    assert.equal(githubCalls.length, 0);
    process.env.CHIEF_TASK_OWNER_TOKEN = WORKER_TOKEN;
    const collided = await call({ Authorization: 'Bearer ' + WORKER_TOKEN });
    assert.equal(collided.status, 503);
    assert.equal(githubCalls.length, 0);
    process.env.CHIEF_TASK_OWNER_TOKEN = OWNER_TOKEN;
    delete process.env.BLACK_LABEL_AI_github_readonly_token;
    const noGithub = await call({ Authorization: 'Bearer ' + OWNER_TOKEN });
    assert.equal(noGithub.status, 503);
    assert.equal(noGithub.body.error, 'github reader credential missing');
    assert.equal(JSON.stringify(noGithub.body).includes(OWNER_TOKEN), false);
    assert.equal(githubCalls.length, 0);
    assert.equal(process.env.CHIEF_TASK_FEED_ENABLED, 'false');
  } finally {
    githubReaderRuntime.fetch = null;
    await new Promise((resolve) => server.close(resolve));
    if (savedOwner === undefined) delete process.env.CHIEF_TASK_OWNER_TOKEN;
    else process.env.CHIEF_TASK_OWNER_TOKEN = savedOwner;
    if (savedGithub === undefined) delete process.env.BLACK_LABEL_AI_github_readonly_token;
    else process.env.BLACK_LABEL_AI_github_readonly_token = savedGithub;
    if (savedWorker === undefined) delete process.env.TOKEN_ASTRA;
    else process.env.TOKEN_ASTRA = savedWorker;
    process.env.CHIEF_TASK_FEED_ENABLED = 'false';
  }
  console.log('GitHub reader tests passed');
}

main().catch((err) => { console.error(err); process.exit(1); });
