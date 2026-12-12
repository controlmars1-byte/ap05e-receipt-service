# ap05e-receipt-service

Zero-dependency Node.js service for AP-05E (#236) worker-bound clock-in receipts. Runs on a Render **free** web service ($0).

Tokens are **never** in this repo. Set per-worker env vars in Render: `TOKEN_GROK_AGENT_3`, `TOKEN_DOT_CHIEF`, `TOKEN_DOT_TWO`, `TOKEN_DOT_THREE`, `TOKEN_GEMINI`, `TOKEN_ASTRA`, `TOKEN_GROK_BUILD`, `TOKEN_GROK_AGENT_6`, `TOKEN_MASTER_GROK` (>=16 chars each).

## GitHub Contents reader (sync off)

`githubReader.js` is loaded by `server.js`. It resolves `main` once with `GET /repos/controlmars1-byte/black-label-ai/commits/main` (read-only commits API, SHA only), then reads the three Chief files with that commit SHA as the Contents `ref`. The GitHub credential is only `process.env.BLACK_LABEL_AI_github_readonly_token` (exact casing). `GET /hub/github-reader/counts` requires `Authorization: Bearer` plus `CHIEF_TASK_OWNER_TOKEN` (32+ characters). That owner value is refused when it matches `BLACK_LABEL_AI_github_readonly_token`, any `CHIEF_TASK_SYNC_TOKEN_*` value, or any worker `TOKEN_*` value. The response is per-chief and total item counts, the pinned commit SHA, and `syncEnabled` from the live `CHIEF_TASK_FEED_ENABLED` setting (`true` only when that value is exactly `true`). The endpoint does not change the flag, does not return task text, and does not write. Keep the flag false. Tests: `CHIEF_TASK_FEED_ENABLED=false node test-github-reader.js`. A live fetch needs the Render-stored GitHub token and is not part of the mocked suite.

| Route | Auth | Purpose |
| --- | --- | --- |
| `GET /hub/github-reader/counts` | `CHIEF_TASK_OWNER_TOKEN` bearer | count-only GitHub pre-check (per-chief and total item counts, pinned commit SHA). No task text. Works while `CHIEF_TASK_FEED_ENABLED` is false. 401 signed out or wrong token; 503 owner credential missing |
| `GET /health` | none | `{ok, service, ts}` |
| `GET /status` | none, CORS | non-secret latest receipt per worker (no notes) |
| `GET /receipts?limit=N` | any valid worker token | recent verified receipts, newest first |
| `POST /receipt` | worker Bearer | `{worker, action: clock-on|heartbeat|clock-off, task, lane, run_id, attempt, note?, ts?, fast_path?}` |
| `POST /receipt/emergency` | worker Bearer | same, fast path; only `AP-05E*` tasks |

Rules: 401 missing/invalid token; 403 token does not belong to claimed `worker` (no impersonation, including by the master token); 409 duplicate, older attempt, heartbeat/clock-off without matching clock-on, action after clock-off, or `ts` more than 5 min off; 400 validation. Fast path skips nothing about authentication; it only marks emergency receipts.

## Limits (free plan)
Storage is in memory: receipts reset on restart/redeploy/15-min idle spin-down. Agent Desk should poll `/status` and persist anything it needs. Receipts here do not turn Agent Desk cards green until Desk is wired to read `/status`.

## Hub V2 (Postgres task hub)

`pg` is vendored in `node_modules/` because the Render service build command is `echo no-build`.
Set `DATABASE_URL` (Render internal URL or Neon URL) on the service; on start the service runs `sql/hub_v2_schema.sql` (idempotent).
Without `DATABASE_URL` the hub routes return 503 and `GET /hub/state` reports `db.connected=false`; receipts keep working.

| Route | Auth | Purpose |
| --- | --- | --- |
| `GET /hub/state` | none, CORS | db status, rules, agents (heartbeat green/amber/grey, claims), tasks, podiums |
| `GET /hub/podium?mode=tasks|blockers` | none, CORS | 1st/2nd/3rd |
| `GET /hub/dead-letter` | none, CORS | dead-lettered tasks (triage owner DOT_CHIEF) |
| `POST /hub/tasks` | MASTER_GROK / DOT_CHIEF | create `{task_id,title,task_family,kind:task|blocker,priority,difficulty 1-3,assigned_to}` |
| `POST /hub/claim` | worker | `{task_id?}` row-locked claim, 90s lease, cap 3, cooldown 10 min |
| `POST /hub/complete` | claimant | `{task_id,note?}` |
| `POST /hub/fail` | claimant | `{task_id,reason}`; 3rd failure dead-letters |
| `POST /hub/review` | any other worker | `{task_id,verdict:approve|reject}`; points + podium in same tx |
| `POST /hub/heartbeat` | worker | ping every ~30s; 1 persisted per 60s (200 persisted / 202 batched); renews own leases |
| `POST /hub/requeue` | DOT_CHIEF / MASTER_GROK | dead-letter -> open, assigned GROK_AGENT_3 (protected tasks keep owner) |

Tests: `npm test` (receipts) and `TEST_DATABASE_URL=postgres://... npm run test:hub` (disposable DB only).
Restart safety: for `RESUME_WINDOW_MS` (default 10 min) after start, an authenticated heartbeat for an unknown run re-attaches (`resumed:true`) instead of 409.

## Run/Pause controls, Overnight Mode, Resume All (Hub V2)

Controlled agents: DOT_CHIEF, DOT_TWO, DOT_THREE, GEMINI, MASTER_GROK (default: all active, overnight off).
State lives in the existing hub_role_controls table (rows 'agent_run:<AGENT>' and 'overnight_mode'), so it survives Render redeploys. No schema change.

- GET /hub/roles and GET /hub/state expose overnight_mode plus per-agent paused, run_state, status (active|paused|overdue|offline), color (green|grey|red), can_claim_tasks.
- All writes need the same server-side worker bearer token as every other Hub V2 POST (401 otherwise):
  POST /hub/roles/toggle {agent, paused?|run_state?}, /hub/roles/pause, /hub/roles/resume {agent}, /hub/roles/overnight {overnight_mode: bool}, /hub/roles/resume-all,
  or POST /hub/roles {action: pause|resume|toggle|overnight|resume_all, ...}. Legacy POST /hub/roles {role_key, holder} is unchanged (reserved keys rejected).
- Overnight Mode ON locks per-agent changes: they return 409 LOCKED until overnight is turned off or Resume All is called.
- Pausing never kills a process or stops heartbeats: a paused agent's POST /hub/claim returns 409 PAUSED (can_claim_tasks=false) and its card shows grey.
  Workers that claim tasks should check can_claim_tasks on its /hub/state agent entry (or just handle the 409 PAUSED).
- Dashboard: GET /hub/dashboard (also /hub/ui, /hub/overnight). Static page, no secrets; the operator pastes a token that stays in sessionStorage only.
