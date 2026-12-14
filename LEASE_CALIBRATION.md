# Worker lease, crash-park and parked-task alert (NPS-212)

## Behaviour
| Step | What happens |
|---|---|
| Assignment | `POST /hub/claim` marks the slot occupied (`status='claimed'`), bumps `claim_generation`, and sets a lease (`lease_expires_at`). The response carries `claim_generation`. The slot stays held until the worker completes it or it is explicitly released (`POST /hub/release`). |
| Renewal | Worker beats `POST /hub/heartbeat {task_id, claim_generation}`. Only the current generation of a live claim renews; stale runs get `409 STALE_CLAIM`, a different agent `409 NOT_CLAIMANT`, a parked claim `409 PARKED`. Bound beats are never throttled by the 15 s window. Beats without a generation keep the legacy behaviour (renew all of the agent's live claims) unless `HUB_REQUIRE_CLAIM_GENERATION=1`. |
| Expiry | A background sweeper (`HUB_SWEEP_SECONDS`, default 15 s) plus every claim, `/hub/state`, complete, release and bound beat scan for expired leases (row-locked, `SKIP LOCKED`, race-free). |
| Crash-park | Expired lease -> task marked failed (`TASK_FAILED`, `LEASE_EXPIRED`) and moved to `status='parked'` with `parked_reason`, `parked_at`, `parked_worker`, `parked_claim_generation`, `parked_runtime_seconds`, `parked_last_renewed_at`. The worker slot is freed (`claimed_by` cleared). **No automatic retry**: parked tasks are never claimable. |
| Alert | One `task.parked` push-hook event per park (after COMMIT, fired only by the transaction that did the transition). Payload: `task_id`, `title`, `worker`, `elapsed_runtime_seconds`, `seconds_since_last_renewal`, `claim_generation`, `reason`, `to: Tiffany`, `severity: critical`. Delivery result is stored in `parked_alert_status`; durable record = `TASK_PARKED` row in `hub_events` and `GET /hub/parked`. |
| Manual review | `GET /hub/parked` (and `parked` in `/hub/state`; `tasks` array and dashboard layout unchanged). `POST /hub/unpark {task_id, note?, assign_to?}` (MASTER_GROK / DOT_CHIEF only) returns it to `open`. `POST /hub/release` (claimant or chief) frees a live claim without a failure. |

## Lease timeout: observed numbers
Source: the box heartbeat loops, 12-13 Dec 2026 (`/workspace/heartbeat-fix/runtime/logs`, 7 workers, 7,013 check-in gaps, 39 loop runs of p50 73 min / max 326 min):

| Statistic | Seconds |
|---|---|
| p50 | 20 |
| p95 | 100 |
| p99 | 146 |
| p99.9 (7 of 7,011 continuous gaps are above 240) | ~240 |
| max continuous gap | 372 |
| restart gaps > 600 s | 2 (discarded as outliers) |

Two real loop cadences exist: 20 s (Astra/Dot/Gemini loops) and **100 s** (`HB_INTERVAL_MS` default of `hb-loop.mjs`). The previous 90 s lease was shorter than the 100 s cadence, so a healthy worker on that loop could lose its slot between beats.

**Default `HUB_LEASE_SECONDS=240`** (valid 30-1800): 2.4x the slowest real cadence, above p99.9 of observed gaps, and a dead worker's slot is freed within 4 minutes (+ <=15 s sweep).

**Adjusts over time** (unless `HUB_LEASE_SECONDS` is set explicitly, which pins it; `HUB_LEASE_ADAPTIVE=1` re-enables, `=0` disables): every claim-bound renewal records its gap in `hub_lease_samples` (newest 5,000 kept). At most every 5 min the lease becomes `ceil(p99 x 1.6 / 10) x 10`, clamped to `[HUB_LEASE_MIN_SECONDS=120, HUB_LEASE_MAX_SECONDS=600]`, using only gaps <= the ceiling and only once >= 100 clean gaps exist, so restarts and sleeps cannot skew it. Applying the observed distribution gives ~240 s, matching the default.

Note: a lease is a *renewal* timeout, not a task-duration cap: a task may run for hours as long as the worker keeps renewing.

## Behaviour changes to be aware of
* Lease expiry used to requeue the task (dead-letter after 3 attempts). It now parks. Explicit `/hub/fail` and review rejection keep the old retry/dead-letter path.
* `hub_tasks` gains 13 additive columns, a `hub_lease_samples` table; the status CHECK is widened with `parked` (and `blocked`, which /hub/block-queue/push already writes); the `hub_events` type CHECK gains `TASK_PARKED`, `TASK_UNPARKED`, `TASK_RELEASED`. Migration is idempotent and runs on boot.
* Rollback: set `HUB_LEASE_SECONDS=90` to restore the old timeout; redeploy the previous commit (columns are additive and ignored by old code, but old code cannot write the new status values).

## Tests
`TEST_DATABASE_URL=postgres://.../<disposable_test_db> node test-worker-lease-park.js` (one scenario runs ~55 s in real time).


## Agent-lane lease and live-worker dispatch (COB-GROK-313, 14 Dec 2026)
* **Agent-lane lease is now 240 s** (HUB_AGENT_LANE_LEASE_SECONDS, default was 30). Chiefs keep the calibrated lease (HUB_LEASE_SECONDS, default 240). The alert reason text, lease_seconds in task.parked payloads, bound-heartbeat replies and /hub/lane-queues now all report the lease that was actually applied, so they agree.
* **Root cause of the 31-32 s parks (12:53-13:00 AEDT):** lane dispatch claimed tasks server-side for lane agents (DOT_TWO, DOT_TWO_THREE, DOT_THREE, GEMINI, GROK_BUILD, GROK_AGENT_3, GROK_AGENT_6) that had no running worker to renew them. Nothing called /hub/heartbeat, so each 30 s lease expired and the next sweep (claims, /hub/state, 15 s sweeper) parked it at ~31-32 s; the lane chief then auto-reassigned and re-dispatched it (claim -> park -> reassign churn; BLK-208 reached attempt 16). The 15 s heartbeat window was not involved. Each churned claim also reset the agent's progress to 0 % and wrote a heartbeat row, which made those agents look green and collapsed the Page 1 milestone bars.
* **Fix:** lane dispatch only auto-starts an agent that has itself POSTed /hub/heartbeat within HUB_AGENT_LANE_HEARTBEAT_SECONDS (60 s). Otherwise the task stays pending (open, assigned) and starts as soon as the worker checks in. HUB_LANE_REQUIRE_LIVE=0 restores the old behaviour.
* **Status colours (same change):** a claim no longer writes a heartbeat (it only records the active task id), so green means a real check-in within 120 s. 120-600 s since a real check-in = amber STALLED; longer, or never = red NO HEARTBEAT (previously red "overdue" / grey "offline").
* **Park reason text:** now reads "lease expired: no heartbeat or renewal from <worker> for Ns since its last renewal (lease 240s; heartbeat window 15s) - worker not running or not renewing".
