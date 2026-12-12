# Hub V2 observability (preview only)

No layout changes, paid services, production release, or native worker rollout are part of this branch. It reuses the Hub connection; telemetry remains off by default. To try it, launch a **private preview with a disposable Postgres database**, set `HUB_OBSERVABILITY_ENABLED=true` at startup, and configure a fresh random `HUB_OBSERVABILITY_OWNER_TOKEN` (use at least 32 random bytes encoded in base64url). Do not reuse any existing owner, worker, webhook, or GitHub credential. The startup migration creates only its own table and indexes, and authorizes readers independently of the dashboard and writers independently of the owner.

The legacy `/hub/traces` routes on main lack reader authorization and task ownership validation. This preview retires those HTTP routes; it does not delete, migrate, read, or expose any historical `agent_traces` records. Existing legacy producers would require explicit migration to the new structured helper before a live switch.

| Preview endpoint | Permission & behavior |
| --- | --- |
| `POST /hub/observability/events` | Existing worker Bearer token; task must be claimed by that exact worker with an unexpired lease. UUID idempotency; exact retry returns the saved sequence. |
| `GET /hub/observability/events?agent=DOT_TWO&after=0&limit=50` | Separate preview owner Bearer token. Poll using returned `next_after`; keep polling without delay while `more` is true, then every 5–10 seconds. Keep a cursor per agent/task filter. `task_id` is optional. |
| `GET /hub/observability/stalls?agent=DOT_TWO&seconds=180` | Owner only. Current claims only. `no_trace` means uninstrumented or nothing received, not a stall. `suspected_stall` uses step age, not heartbeat age. Terminal failure or block gets its own diagnostic. |
| `GET /hub/observability/usage?agent=DOT_TWO&task_id=FIXTURE-001` | Owner only. Totals by worker, optionally by task, for the last seven days. A null means no report; a reported zero includes its nonzero observation count. |

Events have a closed set of step/status/reason codes; no arbitrary text, stdout, run transcripts, input/output, URLs, or provider account data are collected. Task identifiers are exact preexisting IDs, not titles. Cursors and aggregate amounts are returned as decimal strings so clients avoid integer precision loss. Reads are limited to seven days; writes opportunistically expire older rows. If you pause polling longer than retention, intervening events may no longer be available. Backends should not use the tail to change agent execution state.

A worker's numeric observation must link to its own recent accepted `/receipt` clock-on or heartbeat for the same task and claim attempt; this must be a **fresh receipt for a measured delta**, not a repeat of a cumulative counter. A particular receipt and unit cannot be counted twice. Observation units are `input_tokens`, `output_tokens`, `meshy_millicredits`, and `usd_micros`. Use integer minor units, never estimates, normalize cost currency upstream before emitting, and leave unreported totals unknown. A linked receipt verifies attribution, **not provider billing accuracy**. Receipts are ephemeral; send before five minutes or before a service restart clears the receipt from memory. No historical billing data is inferred or backfilled.

Optional producer usage after a real task step:
```js
const {createPreviewTelemetry} = require('./previewTelemetryClient');
const telemetry = createPreviewTelemetry({
  origin: process.env.PREVIEW_HUB_ORIGIN,
  workerToken: process.env.PREVIEW_HUB_WORKER_TOKEN,
});
const step = telemetry.step({task_id: work.task_id, step: 'verify', status: 'ok'});
await step.send(); // retry step.send() with the same event ID after a transient unknown outcome
// receipt and measured are actual runtime observations; omit this call if no measurement exists.
const usage = telemetry.usage({task_id: work.task_id, metric: 'output_tokens',
  amount: measured.outputTokens, receipt_id: receipt.receipt_id});
await usage.send();
```

The helper refuses redirects and does not start workers, measure spend itself, or send raw logs. A producer that marks the end of a run emits step `run` with status `ok` or `failed`; run counts are distinct per worker/task/claim attempt. A native worker must be explicitly wired to this optional helper in a later, authorized rollout. A new dashboard panel is out of scope.

Tests: run `node --test test-observability.js`. For the HTTP/Postgres round trip, run `TEST_DATABASE_URL=postgresql://127.0.0.1:5432/obs_preview_test node --test test-observability.js` using a fresh local database and with `DATABASE_URL` unset. The test creates fixture claims directly and does not call any live service.
