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
  assert.equal(src.includes('CHIEF_TASK_FEED_ENABLED'), false);
  for (const name of Object.keys(OTHER_KEYS)) assert.equal(src.includes(name), false, name);
  assert.equal(serverSrc.includes('githubReader'), false);
  assert.equal(serverSrc.includes('BLACK_LABEL_AI_github_readonly_token'), false);
  assert.equal(hubSrc.includes('githubReader'), false);
  assert.equal(hubSrc.includes('BLACK_LABEL_AI_github_readonly_token'), false);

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

  calls = [];
  const read = await reader.readChiefFiles({
    env: envWithToken(),
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      const path = reader.CHIEFS.map((chief) => reader.CHIEF_FILES[chief]).find((file) => String(url).includes(file));
      const chief = reader.CHIEFS.find((name) => reader.CHIEF_FILES[name] === path);
      return { ok: true, status: 200, text: async () => fileBody(path, fixture(labels[chief])) };
    },
  });
  assert.equal(calls.length, 3);
  assert.equal(process.env.CHIEF_TASK_FEED_ENABLED, 'false');
  assert.equal(read.readOnly, true);
  assert.equal(read.repo, 'controlmars1-byte/black-label-ai');
  assert.equal(JSON.stringify(read).includes(FIXTURE), false);
  for (const call of calls) {
    assert.equal(call.init.method, 'GET');
    assert.equal(call.init.redirect, 'manual');
    assert.equal(call.init.headers.Authorization, 'Bearer ' + FIXTURE);
    assert.equal(call.init.headers.Accept, 'application/vnd.github+json');
    assert.equal(call.init.headers['User-Agent'], 'ap05e-receipt-service');
    assert.equal(call.init.headers['X-GitHub-Api-Version'], '2022-11-28');
    assert.equal(call.url.startsWith('https://api.github.com/repos/controlmars1-byte/black-label-ai/contents/'), true);
    assert.equal(call.url.includes(FIXTURE), false);
    for (const value of Object.values(OTHER_KEYS)) assert.equal(call.init.headers.Authorization.includes(value), false);
  }
  assert.deepEqual(calls.map((call) => new URL(call.url).pathname), reader.CHIEFS.map((chief) => '/repos/controlmars1-byte/black-label-ai/contents/' + reader.CHIEF_FILES[chief]));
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
  const dup = fixture(labels.grok, { 1: { id: 'COS-001', title: 'A', status: 'Queued' }, 2: { id: 'COS-001', title: 'B', status: 'Queued' } });
  assert.throws(() => reader.buildSnapshot(Object.assign({}, populated, { grok: dup })), (err) => err instanceof reader.ChiefSyncError && /duplicate Task ID 'COS-001'/.test(err.message));
  assert.throws(() => reader.buildSnapshot(Object.assign({}, populated, { grok: populated.grok.replace(/## 7\. [^\n]*\n/, '') })), (err) => err instanceof reader.ChiefSyncError && /missing slot 7/.test(err.message));
  assert.equal(process.env.CHIEF_TASK_FEED_ENABLED, 'false');
  console.log('GitHub reader tests passed');
}

main().catch((err) => { console.error(err); process.exit(1); });
