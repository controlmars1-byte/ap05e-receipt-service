'use strict';
// Read-only GitHub client for controlmars1-byte/black-label-ai.
// The only credential is process.env.BLACK_LABEL_AI_github_readonly_token
// (exact casing, the Render environment key). Resolves main to one commit SHA,
// then reads the three Chief files at that SHA. Does not write and does not
// enable chief-task sync.

const OWNER = 'controlmars1-byte';
const REPO_NAME = 'black-label-ai';
const REPO = OWNER + '/' + REPO_NAME;
const BRANCH = 'main';
const API_ROOT = 'https://api.github.com';
const CHIEFS = Object.freeze(['grok', 'chatgpt', 'dot']);
const SLOT_COUNT = 20;
const STATUSES = Object.freeze(['Template', 'Empty', 'Queued', 'In Progress', 'Blocked', 'Done']);
const CHIEF_FILES = Object.freeze({
  grok: 'team-notes/chief-of-staff-grok.md',
  chatgpt: 'team-notes/chief-of-staff-chatgpt.md',
  dot: 'team-notes/chief-of-staff-dot.md',
});
const FIELDS = [
  ['Title', 'title'],
  ['Task ID', 'taskId'],
  ['Owner/Lane', 'ownerLane'],
  ['Status', 'status'],
  ['Priority', 'priority'],
  ['Notes', 'notes'],
];
const ID_RE = /\b[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d+\b/g;

class ChiefSyncError extends Error {
  constructor(errors) {
    super(errors.length + ' validation error(s):\n - ' + errors.join('\n - '));
    this.name = 'ChiefSyncError';
    this.errors = errors;
  }
}

// Exact Render key. No other environment variable is consulted.
function githubReadonlyToken(env) {
  const source = env || process.env;
  const value = source === process.env
    ? process.env.BLACK_LABEL_AI_github_readonly_token
    : source.BLACK_LABEL_AI_github_readonly_token;
  if (typeof value !== 'string') return '';
  return value.trim();
}

// Live feed switch. True only when CHIEF_TASK_FEED_ENABLED is exactly "true".
function feedSyncEnabled(env) {
  const source = env || process.env;
  const value = source === process.env
    ? process.env.CHIEF_TASK_FEED_ENABLED
    : source.CHIEF_TASK_FEED_ENABLED;
  return value === 'true';
}

function contentsUrl(filePath, ref) {
  const clean = String(filePath == null ? '' : filePath).replace(/^\/+/, '');
  if (!clean || clean.length > 512 || /\\|\0|\?|#/.test(clean)) {
    throw Object.assign(new Error('invalid contents path'), { code: 'invalid_path' });
  }
  const parts = clean.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw Object.assign(new Error('invalid contents path'), { code: 'invalid_path' });
  }
  const refName = ref || BRANCH;
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(refName)) {
    throw Object.assign(new Error('invalid contents ref'), { code: 'invalid_ref' });
  }
  const url = new URL(API_ROOT + '/repos/' + OWNER + '/' + REPO_NAME + '/contents/' + parts.map(encodeURIComponent).join('/'));
  url.searchParams.set('ref', refName);
  if (url.origin !== API_ROOT || !url.pathname.startsWith('/repos/' + OWNER + '/' + REPO_NAME + '/contents/')) {
    throw Object.assign(new Error('contents URL escaped the repository'), { code: 'invalid_path' });
  }
  return url;
}

function authHeaders(token, accept) {
  return {
    Authorization: 'Bearer ' + token,
    Accept: accept,
    'User-Agent': 'ap05e-receipt-service',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

function commitUrl() {
  const url = new URL(API_ROOT + '/repos/' + OWNER + '/' + REPO_NAME + '/commits/' + BRANCH);
  if (url.origin !== API_ROOT || url.pathname !== '/repos/' + OWNER + '/' + REPO_NAME + '/commits/' + BRANCH) {
    throw Object.assign(new Error('commit URL escaped the repository'), { code: 'invalid_path' });
  }
  return url;
}

function parseCommitSha(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (/^[0-9a-f]{40}$/.test(text)) return text;
  try {
    const body = JSON.parse(text);
    if (body && typeof body.sha === 'string' && /^[0-9a-f]{40}$/.test(body.sha)) return body.sha;
  } catch (_) { /* plain text was not a sha */ }
  throw Object.assign(new Error('GitHub commit ref was not a sha'), { code: 'bad_sha' });
}

// One read of GET /repos/{owner}/{repo}/commits/main. Discards everything except the SHA.
async function resolveCommitSha(options) {
  const opts = options || {};
  const token = githubReadonlyToken(opts.env);
  if (!token) throw Object.assign(new Error('missing BLACK_LABEL_AI_github_readonly_token'), { code: 'missing_token' });
  const fetchImpl = opts.fetch || globalThis.fetch;
  const res = await fetchImpl(commitUrl(), {
    method: 'GET',
    redirect: 'manual',
    headers: authHeaders(token, 'application/vnd.github.sha'),
  });
  const status = res && res.status;
  if (status >= 300 && status < 400) throw Object.assign(new Error('GitHub commit redirect refused'), { code: 'redirect', status });
  if (!res || !res.ok) throw Object.assign(new Error('GitHub commit read failed (' + status + ')'), { code: 'github', status });
  const raw = typeof res.text === 'function' ? await res.text() : '';
  return parseCommitSha(raw);
}

function decodeFile(body) {
  if (!body || Array.isArray(body) || body.type !== 'file' || body.encoding !== 'base64' || typeof body.content !== 'string') {
    throw Object.assign(new Error('GitHub contents response was not a file'), { code: 'not_file' });
  }
  return {
    text: Buffer.from(body.content.replace(/\n/g, ''), 'base64').toString('utf8'),
    sha: typeof body.sha === 'string' ? body.sha : null,
    path: typeof body.path === 'string' ? body.path : null,
  };
}

async function fetchContents(filePath, options) {
  const opts = options || {};
  const token = githubReadonlyToken(opts.env);
  if (!token) {
    throw Object.assign(new Error('missing BLACK_LABEL_AI_github_readonly_token'), { code: 'missing_token' });
  }
  const ref = opts.ref || BRANCH;
  const url = contentsUrl(filePath, ref);
  const fetchImpl = opts.fetch || globalThis.fetch;
  const res = await fetchImpl(url, { method: 'GET', redirect: 'manual', headers: authHeaders(token, 'application/vnd.github+json') });
  const status = res && res.status;
  if (status >= 300 && status < 400) {
    throw Object.assign(new Error('GitHub contents redirect refused'), { code: 'redirect', status });
  }
  if (!res || !res.ok) {
    throw Object.assign(new Error('GitHub contents read failed (' + status + ')'), { code: 'github', status });
  }
  const raw = typeof res.text === 'function' ? await res.text() : '';
  let body;
  try { body = JSON.parse(raw || 'null'); }
  catch { throw Object.assign(new Error('GitHub contents response was not JSON'), { code: 'not_json', status }); }
  const file = decodeFile(body);
  return { repo: REPO, ref, path: filePath, status, text: file.text, sha: file.sha };
}

async function readChiefFiles(options) {
  const opts = options || {};
  const commit = await resolveCommitSha(opts);
  const pinned = Object.assign({}, opts, { ref: commit });
  const files = {};
  for (const chief of CHIEFS) files[chief] = await fetchContents(CHIEF_FILES[chief], pinned);
  return { repo: REPO, branch: BRANCH, ref: commit, commit, readOnly: true, files };
}

function countRow(row) {
  return { items: row.slotCount, populated: row.populated, template: row.template, empty: row.empty };
}

// Numbers and the pinned SHA only. Slot text stays in the caller that parses it and is not returned.
async function readChiefCounts(options) {
  const read = await readChiefFiles(options);
  const texts = {};
  for (const chief of CHIEFS) texts[chief] = read.files[chief].text;
  const opts = options || {};
  const snap = buildSnapshot(texts, { commit: read.commit, mode: 'contents-api', env: opts.env });
  const counts = {};
  for (const chief of CHIEFS) counts[chief] = countRow(snap.chiefs[chief]);
  counts.total = {
    items: snap.totals.slots,
    populated: snap.totals.populated,
    template: snap.totals.template,
    empty: snap.totals.empty,
  };
  return { ok: true, repo: REPO, branch: BRANCH, commit: read.commit, readOnly: true, syncEnabled: feedSyncEnabled(opts.env), counts };
}

function parseChiefFile(chief, text) {
  const errors = [];
  const lines = String(text == null ? '' : text).replace(/\r\n/g, '\n').split('\n');
  const headings = [];
  lines.forEach((line, i) => {
    const m = /^## (\d+)\.\s*(.*)$/.exec(line);
    if (m) headings.push({ idx: i, num: Number(m[1]), heading: m[2].trim() });
  });
  const nums = headings.map((h) => h.num);
  for (let n = 1; n <= SLOT_COUNT; n++) {
    const count = nums.filter((x) => x === n).length;
    if (count === 0) errors.push(chief + ': missing slot ' + n);
    if (count > 1) errors.push(chief + ': slot ' + n + ' appears ' + count + ' times');
  }
  for (const n of nums) if (n < 1 || n > SLOT_COUNT) errors.push(chief + ': unexpected slot number ' + n);
  if (nums.length === SLOT_COUNT && nums.every((n, i) => n === i + 1) === false) {
    errors.push(chief + ': slots are not in order 1..' + SLOT_COUNT);
  }
  const slots = [];
  headings.forEach((h, k) => {
    const end = k + 1 < headings.length ? headings[k + 1].idx : lines.length;
    const body = lines.slice(h.idx + 1, end);
    const slot = { slot: h.num, heading: h.heading };
    for (const [label, key] of FIELDS) {
      const re = new RegExp('^- \\*\\*' + label.replace('/', '\\/') + ':\\*\\*[ \\t]*(.*)$');
      const found = body.map((line) => re.exec(line)).filter(Boolean);
      if (found.length === 0) errors.push(chief + ' slot ' + h.num + ": missing field '" + label + "'");
      else if (found.length > 1) errors.push(chief + ' slot ' + h.num + ": duplicate field '" + label + "'");
      slot[key] = found.length ? found[0][1].trim() : '';
    }
    const pushLines = body.filter((line) => /^dashboard-push:/.test(line));
    if (pushLines.length !== 1) errors.push(chief + ' slot ' + h.num + ': expected exactly one dashboard-push line, found ' + pushLines.length);
    slot.dashboardPush = pushLines.length === 1 && pushLines[0].trim() === 'dashboard-push: true';
    if (pushLines.length === 1 && !slot.dashboardPush) errors.push(chief + ' slot ' + h.num + ": dashboard-push must be exactly 'dashboard-push: true'");
    if (slot.status && !STATUSES.includes(slot.status)) errors.push(chief + ' slot ' + h.num + ": invalid Status '" + slot.status + "'");
    slot.kind = slot.status === 'Template' ? 'template' : slot.status === 'Empty' ? 'empty' : 'populated';
    if (slot.kind === 'populated' && !slot.title) errors.push(chief + ' slot ' + h.num + ': populated slot has no Title');
    if (slot.kind === 'populated' && !slot.taskId) errors.push(chief + ' slot ' + h.num + ': populated slot has no Task ID');
    slot.mentionedIds = [...new Set((slot.notes + ' ' + slot.title).match(ID_RE) || [])];
    slots.push(slot);
  });
  return { chief, slots, errors };
}

function buildSnapshot(texts, meta) {
  const info = meta || {};
  const parsed = CHIEFS.map((chief) => {
    if (!texts || typeof texts[chief] !== 'string') return { chief, slots: [], errors: [chief + ': file content missing'] };
    return parseChiefFile(chief, texts[chief]);
  });
  const errors = parsed.flatMap((p) => p.errors);
  const seen = new Map();
  for (const p of parsed) {
    for (const slot of p.slots) {
      if (!slot.taskId) continue;
      const key = slot.taskId.toUpperCase();
      const where = p.chief + ' slot ' + slot.slot;
      if (seen.has(key)) errors.push("duplicate Task ID '" + slot.taskId + "' at " + where + ' and ' + seen.get(key));
      else seen.set(key, where);
    }
  }
  if (errors.length) throw new ChiefSyncError(errors);
  const chiefs = {};
  for (const p of parsed) {
    chiefs[p.chief] = {
      file: CHIEF_FILES[p.chief],
      slotCount: p.slots.length,
      populated: p.slots.filter((s) => s.kind === 'populated').length,
      template: p.slots.filter((s) => s.kind === 'template').length,
      empty: p.slots.filter((s) => s.kind === 'empty').length,
      slots: p.slots,
    };
  }
  const values = Object.values(chiefs);
  return {
    source: { repo: REPO, branch: BRANCH, commit: info.commit ?? null, mode: info.mode || 'contents-api' },
    readOnly: true,
    syncEnabled: feedSyncEnabled(info.env),
    totals: {
      slots: values.reduce((sum, chief) => sum + chief.slotCount, 0),
      populated: values.reduce((sum, chief) => sum + chief.populated, 0),
      template: values.reduce((sum, chief) => sum + chief.template, 0),
      empty: values.reduce((sum, chief) => sum + chief.empty, 0),
      allDashboardPush: values.every((chief) => chief.slots.every((slot) => slot.dashboardPush)),
    },
    chiefs,
  };
}

module.exports = {
  OWNER, REPO, BRANCH, CHIEFS, SLOT_COUNT, STATUSES, CHIEF_FILES,
  ChiefSyncError, githubReadonlyToken, feedSyncEnabled, contentsUrl, commitUrl, resolveCommitSha, fetchContents, readChiefFiles, readChiefCounts,
  parseChiefFile, buildSnapshot,
};
