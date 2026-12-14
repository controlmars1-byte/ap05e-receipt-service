'use strict';
// NPS-212 — worker lease calibration + crash-park schema.
//
// Lease timeout (HUB_LEASE_SECONDS, default 240, bounds 30..1800) is calibrated from real worker check-in gaps,
// not guessed. Observed 12-13 Dec 2026 from the box heartbeat loops (7 workers, 7,013 check-in gaps):
//   p50 20s | p95 100s | p99 146s | p99.9 ~240s | max continuous 372s | 2 restart gaps > 600s.
// Two loop cadences are in real use: 20s (Astra/Dot/Gemini loops) and 100s (HB_INTERVAL_MS default of the
// hb-loop runtime). The old 90s lease was SHORTER than the 100s cadence, so a healthy 100s worker could lose its slot.
// 240s = 2.4x the slow 100s cadence, > p99.9 of observed gaps (7 of 7,011 continuous gaps exceed it) and still frees a dead
// worker's slot within 4 minutes. See LEASE_CALIBRATION.md for the numbers and how to re-run the calibration.
function intEnv(name, def, min, max, env) {
  const raw = (env || process.env)[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) return def; // invalid -> safe default, never NaN into SQL
  return n;
}
const LEASE_DEFAULT_SECONDS = 240;
const SWEEP_DEFAULT_SECONDS = 15;
function leaseSeconds(env) { return intEnv('HUB_LEASE_SECONDS', LEASE_DEFAULT_SECONDS, 30, 1800, env); }
function sweepSeconds(env) { return intEnv('HUB_SWEEP_SECONDS', SWEEP_DEFAULT_SECONDS, 0, 3600, env); } // 0 = background sweeper off
function requireClaimGeneration(env) { return String((env || process.env).HUB_REQUIRE_CLAIM_GENERATION || '') === '1'; }

const NEW_EVENT_TYPES = ['TASK_PARKED', 'TASK_UNPARKED', 'TASK_RELEASED'];
const OLD_EVENT_TYPES = ['TASK_CREATED', 'TASK_CLAIMED', 'LEASE_RENEWED', 'LEASE_EXPIRED', 'TASK_FAILED', 'TASK_COMPLETED',
  'REVIEW_SIGNED_OFF', 'REVIEW_REJECTED', 'TASK_DEAD_LETTERED', 'TASK_REQUEUED', 'HEARTBEAT_BATCHED'];
// 'blocked' is already written by /hub/block-queue/push, so it stays in the widened status CHECK.
const TASK_STATUSES = ['open', 'claimed', 'completed', 'reviewed', 'dead_letter', 'blocked', 'parked'];

// Idempotent, additive. Caller holds the hub_v2_migrate advisory lock.
const quoted = def => Array.from(String(def).matchAll(/'([A-Za-z_]+)'/g), m => m[1]);
async function migrate(c) {
  await c.query(`ALTER TABLE hub_tasks
    ADD COLUMN IF NOT EXISTS claim_generation integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS lease_renewed_at timestamptz,
    ADD COLUMN IF NOT EXISTS parked_at timestamptz,
    ADD COLUMN IF NOT EXISTS parked_reason text,
    ADD COLUMN IF NOT EXISTS parked_worker text,
    ADD COLUMN IF NOT EXISTS parked_claim_generation integer,
    ADD COLUMN IF NOT EXISTS parked_claimed_at timestamptz,
    ADD COLUMN IF NOT EXISTS parked_last_renewed_at timestamptz,
    ADD COLUMN IF NOT EXISTS parked_runtime_seconds integer,
    ADD COLUMN IF NOT EXISTS parked_alert_status text,
    ADD COLUMN IF NOT EXISTS parked_alert_at timestamptz,
    ADD COLUMN IF NOT EXISTS unparked_by text,
    ADD COLUMN IF NOT EXISTS unparked_at timestamptz`);
  await c.query('CREATE TABLE IF NOT EXISTS hub_lease_samples (id bigserial PRIMARY KEY, ts timestamptz NOT NULL DEFAULT now(), worker text, gap_seconds integer NOT NULL CHECK (gap_seconds >= 0))');
  await c.query("CREATE INDEX IF NOT EXISTS hub_tasks_parked_idx ON hub_tasks (parked_at DESC) WHERE status = 'parked'");
  const { rows } = await c.query("SELECT conrelid::regclass::text AS tbl, conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE contype = 'c' AND conrelid IN ('hub_tasks'::regclass, 'hub_events'::regclass)");
  const stOld = rows.find(r => r.tbl === 'hub_tasks' && /dead_letter/.test(r.def) && !/parked/.test(r.def));
  if (stOld) {
    await c.query('ALTER TABLE hub_tasks DROP CONSTRAINT ' + stOld.conname);
    await c.query('ALTER TABLE hub_tasks ADD CONSTRAINT hub_tasks_status_check CHECK (status IN (' + Array.from(new Set(TASK_STATUSES.concat(quoted(stOld.def)))).map(s => "'" + s + "'").join(',') + '))');
  }
  const evOld = rows.find(r => r.tbl === 'hub_events' && /TASK_REQUEUED/.test(r.def) && !/TASK_PARKED/.test(r.def));
  if (evOld) {
    await c.query('ALTER TABLE hub_events DROP CONSTRAINT ' + evOld.conname);
    await c.query('ALTER TABLE hub_events ADD CONSTRAINT hub_events_type_check CHECK (type IN (' + Array.from(new Set(OLD_EVENT_TYPES.concat(NEW_EVENT_TYPES, quoted(evOld.def)))).map(s => "'" + s + "'").join(',') + '))');
  }
}

// ---- Adaptive lease (brief item 5) ----
// Starts at the calibrated default (or HUB_LEASE_SECONDS). Unless HUB_LEASE_SECONDS pins it (HUB_LEASE_ADAPTIVE=1 overrides the pin),
// it is re-derived from observed claim-bound renewal gaps: lease = p99(gap) x 1.6, rounded up to 10s, clamped to
// [HUB_LEASE_MIN_SECONDS (120), HUB_LEASE_MAX_SECONDS (600)]. Gaps above the ceiling (restarts, laptop sleeps) are discarded as outliers,
// and nothing changes until MIN_SAMPLES (100) clean gaps exist, so a few strays cannot skew it. Observed p99 146s -> 234s ~ default 240s.
const MIN_SAMPLES = 100, HEADROOM = 1.6;
function adaptiveEnabled(env) {
  const e = env || process.env;
  if (String(e.HUB_LEASE_ADAPTIVE || '') === '0') return false;
  if (String(e.HUB_LEASE_ADAPTIVE || '') === '1') return true;
  return !(e.HUB_LEASE_SECONDS !== undefined && String(e.HUB_LEASE_SECONDS).trim() !== ''); // an explicit lease value pins it
}
function bounds(env) { const lo = intEnv('HUB_LEASE_MIN_SECONDS', 120, 30, 1800, env), hi = intEnv('HUB_LEASE_MAX_SECONDS', 600, 30, 1800, env); return { lo: Math.min(lo, hi), hi: Math.max(lo, hi) }; }
function computeLease(gaps, env) {
  const base = leaseSeconds(env), { lo, hi } = bounds(env);
  const clean = gaps.filter(g => Number.isFinite(g) && g > 0 && g <= hi).sort((a, b) => a - b);
  if (!adaptiveEnabled(env)) return { seconds: base, source: 'pinned', samples: clean.length, p99: null, floor: lo, ceiling: hi };
  if (clean.length < MIN_SAMPLES) return { seconds: Math.min(hi, Math.max(lo, base)), source: 'default', samples: clean.length, p99: null, floor: lo, ceiling: hi };
  const p99 = clean[Math.min(clean.length - 1, Math.floor(0.99 * (clean.length - 1) + 0.5))];
  const target = Math.ceil((p99 * HEADROOM) / 10) * 10;
  return { seconds: Math.min(hi, Math.max(lo, target)), source: 'observed', samples: clean.length, p99, floor: lo, ceiling: hi };
}
let cur = null;
function current() { if (!cur) cur = Object.assign(computeLease([]), { at: null }); return cur; }
function effective() { return current().seconds; }
function recompute(gaps) { cur = Object.assign(computeLease(gaps), { at: new Date().toISOString() }); return cur; }
function _reset() { cur = null; }

// Alert payload for Tiffany (webhook event task.parked). Contains no secrets: only ids, titles, worker names, timings.
function parkedAlertPayload(t, laneLabel, leaseSecs) {
  const mins = Math.round((t.parked_runtime_seconds || 0) / 60);
  const sinceRenew = t.parked_last_renewed_at && t.parked_at ? Math.max(0, Math.round((new Date(t.parked_at) - new Date(t.parked_last_renewed_at)) / 1000)) : null;
  return {
    to: 'Tiffany', severity: 'critical', test: false,
    task_id: t.task_id, title: t.title, agent: t.parked_worker, worker: t.parked_worker, lane: laneLabel || null,
    claim_generation: t.parked_claim_generation, claimed_at: t.parked_claimed_at, last_renewed_at: t.parked_last_renewed_at,
    parked_at: t.parked_at, elapsed_runtime_seconds: t.parked_runtime_seconds, seconds_since_last_renewal: sinceRenew,
    lease_seconds: Number.isInteger(leaseSecs) ? leaseSecs : effective(), attempt_count: t.attempt_count, reason: t.parked_reason, // COB-GROK-313: the lease actually applied (agent-lane lease for lane workers)
    action: 'Parked, not retried. Release deliberately with POST /hub/unpark (MASTER_GROK or DOT_CHIEF) after checking the worker.',
    message: 'ALERT Tiffany: task ' + t.task_id + ' parked — ' + (t.parked_worker || 'worker') + ' stopped renewing its lease after ' + mins + ' min of work (' + t.parked_reason + '). Not retried; release it when ready.',
  };
}

module.exports = { current, effective, recompute, computeLease, adaptiveEnabled, _reset, MIN_SAMPLES, LEASE_DEFAULT_SECONDS, SWEEP_DEFAULT_SECONDS, leaseSeconds, sweepSeconds, requireClaimGeneration, intEnv, migrate, parkedAlertPayload, TASK_STATUSES };
