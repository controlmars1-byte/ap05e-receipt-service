'use strict';
// Codex CLI 0.177.3 `exec --json` events, from the installed binary's ThreadEvent enum
// (codex-rs/exec/src/exec_events.rs at rust-v0.177.3). A task has started only when
// thread.started names the run and a later turn.started says that run accepted the prompt.
const TYPES = new Set(['thread.started', 'turn.started', 'turn.completed', 'turn.failed', 'item.started', 'item.updated', 'item.completed', 'error']);
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseCodexLine(line) {
  const text = String(line || '').trim();
  if (!text.startsWith('{') || !text.endsWith('}')) return null;
  let value;
  try { value = JSON.parse(text); } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value) || !TYPES.has(value.type)) return null;
  if (value.type === 'thread.started') {
    if (typeof value.thread_id !== 'string' || !THREAD_ID.test(value.thread_id)) return null;
    return { type: 'thread.started', thread_id: value.thread_id };
  }
  if (value.type === 'turn.started') return { type: 'turn.started' };
  return { type: value.type };
}

function noteCodexEvent(state, event) {
  const next = { threadId: state && state.threadId || null, ready: false };
  if (!event) return next;
  if (event.type === 'thread.started') next.threadId = event.thread_id;
  else if (event.type === 'turn.started' && next.threadId) next.ready = true;
  return next;
}

module.exports = { parseCodexLine, noteCodexEvent, THREAD_ID };
