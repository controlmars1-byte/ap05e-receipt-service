'use strict';
const { randomUUID } = require('node:crypto');

// Optional preview producer. Call from a worker only after an actual step or metered receipt.
function createPreviewTelemetry({ origin, workerToken, fetch: send = globalThis.fetch, timeoutMs = 5000 }) {
  const url = new URL(origin);
  const local = ['127.0.0.1','localhost','[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.pathname !== '/' || url.search || url.hash || url.username || url.password ||
      typeof workerToken !== 'string' || !workerToken || !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30000)
    throw new Error('Invalid preview telemetry configuration');
  const endpoint = new URL('/hub/observability/events', url.origin);
  const submit = body => {
    // Snapshot the payload so a retry reuses the same ID and exact fields.
    const payload = JSON.stringify(body);
    return Object.freeze({ id:body.id, send:async () => {
      const r=await send(endpoint,{ method:'POST', redirect:'error', signal:AbortSignal.timeout(timeoutMs),
        headers:{ 'Content-Type':'application/json', Authorization:'Bearer '+workerToken }, body:payload });
      if (!r.ok) throw new Error('Preview telemetry rejected: HTTP '+r.status);
      return r.json();
    }});
  };
  return Object.freeze({
    step: ({ id=randomUUID(), task_id, step, status, reason }) => submit({ id, task_id, kind:'step', step, status, reason }),
    usage: ({ id=randomUUID(), task_id, metric, amount, receipt_id }) => submit({ id, task_id, kind:'usage', metric, amount, receipt_id }),
  });
}
module.exports = { createPreviewTelemetry };
