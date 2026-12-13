'use strict';

const { createHash, randomUUID, timingSafeEqual } = require('node:crypto');

const PATH = '/hub/voice/tasks';
const SEATS = new Set(['dot', 'astra', 'grok']);
const NO_STORE = { 'Cache-Control': 'private, no-store', Vary: 'Authorization' };
const MAX_CURSOR = 9223372036854775807n;
const digest = s => createHash('sha256').update(s).digest();
const equal = (a, b) => timingSafeEqual(digest(a), digest(b));

function scopedToken(env) {
  const token = env.HUB_VOICE_OWNER_TOKEN;
  if (typeof token !== 'string' || !/^[A-Za-z0-9_~+./=-]{32,256}$/.test(token)) return null;
  // A dedicated owner token must not work anywhere under a different name or role.
  for (const [key, value] of Object.entries(env)) {
    if (key !== 'HUB_VOICE_OWNER_TOKEN' && typeof value === 'string' && equal(token, value.trim())) return null;
  }
  return token;
}

function confirmation(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) ||
      Object.keys(obj).sort().join(',') !== 'action_index,chief,confirmed,source_request_id,title' ||
      obj.confirmed !== true || !SEATS.has(obj.chief) ||
      typeof obj.source_request_id !== 'string' || !/^[A-Za-z0-9:_-]{8,120}$/.test(obj.source_request_id) ||
      !Number.isInteger(obj.action_index) || obj.action_index < 0 || obj.action_index > 63 ||
      typeof obj.title !== 'string' || /[\x00-\x1f\x7f]/.test(obj.title)) return null;
  const title = obj.title.trim();
  if (!title || title.length > 300) return null;
  return { request: obj.source_request_id, action: obj.action_index, chief: obj.chief, title };
}

function cursorOf(s) {
  return typeof s === 'string' && /^(0|[1-9]\d{0,18})$/.test(s) && BigInt(s) <= MAX_CURSOR ? s : null;
}

async function persist(pool, input) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    // Hold through COMMIT so a later writer cannot publish a higher cursor
    // before an earlier one. This lock is scoped to voice intake, not Hub claims.
    await c.query("SELECT pg_advisory_xact_lock(17580, 39)");
    const key = [input.request, input.action];
    const { rows: [prior] } = await c.query(
      'SELECT task_id, chief, title, change_id::text AS cursor FROM hub_voice_inbox WHERE source_request_id=$1 AND action_index=$2', key);
    let response;
    if (prior) {
      response = prior.chief === input.chief && prior.title === input.title
        ? { code: 200, body: { ok: true, task_id: prior.task_id, chief: prior.chief, cursor: prior.cursor, duplicate: true } }
        : { code: 409, body: { ok: false, error: 'confirmation differs from the task already saved for this request and action' } };
    } else {
      const { rows: [row] } = await c.query(
        'INSERT INTO hub_voice_inbox(source_request_id,action_index,task_id,chief,title) VALUES($1,$2,$3,$4,$5) RETURNING task_id, chief, change_id::text AS cursor',
        [...key, 'VOICE-' + randomUUID(), input.chief, input.title]);
      response = { code: 201, body: { ok: true, ...row, duplicate: false } };
    }
    await c.query('COMMIT');
    return response;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
}

function create({ getPool, isConnected, env = process.env }) {
  return async function route({ req, res, path, url, send, readJson }) {
    if (path !== PATH && !path.startsWith(PATH + '/')) return false;
    const reply = (code, body) => { send(res, code, body, NO_STORE); return true; };
    if (env.HUB_VOICE_INTAKE_ENABLED !== 'true') return reply(404, { ok: false, error: 'not found' });
    const token = scopedToken(env);
    const match = /^Bearer ([^\s]{1,256})$/i.exec(req.headers.authorization || '');
    if (!token || !match || !equal(match[1], token))
      return reply(401, { ok: false, error: 'voice intake owner authorization required' });
    if (!isConnected()) return reply(503, { ok: false, error: 'voice inbox unavailable' });
    const pool = getPool();
    try {
      if (req.method === 'POST' && path === PATH) {
        const input = confirmation(await readJson(req, 4096));
        if (!input) return reply(400, { ok: false, error: 'invalid voice task confirmation' });
        const { code, body } = await persist(pool, input);
        return reply(code, body);
      }
      if (req.method === 'GET' && path === PATH) {
        const seat = url.searchParams.get('chief');
        const after = cursorOf(url.searchParams.get('after') ?? '0');
        const limitText = url.searchParams.get('limit') ?? '25';
        const limit = /^\d{1,2}$/.test(limitText) ? Number(limitText) : 0;
        if (!SEATS.has(seat) || after === null || limit < 1 || limit > 50)
          return reply(400, { ok: false, error: 'invalid chief, cursor, or limit' });
        const { rows } = await pool.query(
          'SELECT change_id::text AS cursor, task_id, chief FROM hub_voice_inbox WHERE chief=$1 AND change_id>$2::bigint ORDER BY change_id LIMIT $3',
          [seat, after, limit + 1]);
        const changes = rows.slice(0, limit);
        return reply(200, { ok: true, changes, next_cursor: changes.at(-1)?.cursor ?? after, more: rows.length > limit });
      }
      const item = /^VOICE-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
      const id = path.slice(PATH.length + 1);
      if (req.method === 'GET' && item.test(id)) {
        const { rows: [row] } = await pool.query(
          'SELECT task_id, chief, title, created_at FROM hub_voice_inbox WHERE task_id=$1', [id]);
        return row ? reply(200, { ok: true, task: { ...row, status: 'inbox' } })
          : reply(404, { ok: false, error: 'not found' });
      }
      return reply(404, { ok: false, error: 'not found' });
    } catch (e) {
      if (e.code === 400 || e.code === 413) return reply(e.code, { ok: false, error: 'invalid JSON or body too large' });
      return reply(503, { ok: false, error: 'voice inbox unavailable' });
    }
  };
}

module.exports = { create, persist, confirmation };
