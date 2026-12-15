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

## Agent run tracing (detail layer beside heartbeats)

Heartbeats say a lane is alive; traces say WHAT each chief (dot, astra, grok, claude) read, wrote, or stalled on, tied to task_id + lane, with UTC timestamps. Module: agentTraces.js; tests: test-agent-traces.js (npm run test:traces). Heartbeat routes/tables are untouched.

| Route | Auth | Purpose |
| --- | --- | --- |
| POST /hub/traces | worker Bearer (same TOKEN_* check as /receipt) | log one step: chief, lane (1-99 or key e.g. MASTER_GROK), task_id, step_type read/write/stall/step/error, summary (<=500), optional run_id, target, agent, status, duration_ms, metadata (<=2KB, secrets scrubbed). 401 / 400 / 201 |
| GET /hub/traces | none (read-only, like /status) | newest-first; filters chief, lane, task_id, run_id, step_type, status, limit (default 50, max 200); returns summary {total, stalls, by_chief} |
| GET /hub/traces/stalls | none (read-only) | recent stall/error steps plus per_task roll-up per chief/task |

Storage choice ($0, no new paid accounts, no LangSmith): the existing Hub V2 Postgres table agent_traces (created idempotently inside hub.migrate; indexes on (task_id, created_at DESC), (chief, created_at DESC), (lane, created_at DESC)) so traces survive Render restarts and sit beside hub_tasks/hub_heartbeats. Without DATABASE_URL (local/offline/dev, or hub DB not connected) it falls back to local SQLite via node:sqlite (in-memory, or the file in TRACES_SQLITE_PATH), and to a plain in-memory store on Node < 22. LangSmith would add a paid SaaS account and ship task data off-box for what is a single-owner step log; a table beside the existing state is $0 and joinable by task_id. The tracing table failing to migrate never blocks the hub (fallback store is used).

## Mira workforce feed (preview branch)

Shows the owner's Mira assistants (agent, model, funding source, current task, project, start time, blocker, completed work), usage windows with reset countdowns, Mira credits, automations and a change log on the Agent Desk. Module: `miraFeed.js`; bridge: `scripts/mira-bridge.js`; tests: `npm run test:mira-feed`.

- **Source.** The bridge runs on the owner's PC and reads Mira's documented, scriptable CLI (`mirasim ui-cli usage | sessions | relay | schedule | workspaces`) plus the space's own task records (`~/.mirasim/chat/assistants.json`, `assistants/dispatched.json`). It never starts, stops or changes Mira work, and it sends no prompts, message text, session keys or file contents: only an allowlisted summary, which the hub re-validates field by field.
- **Identity.** It pushes with its own token, `TOKEN_MIRA_BRIDGE` (32+ characters, refused if it equals any other credential). That token cannot post receipts, claims or controls, and worker tokens cannot push the feed.
- **Duplicates.** `seq` must increase; a repeated or older snapshot gets a 409, and a snapshot more than 5 minutes off server time is refused. An unchanged workforce records no new events.
- **Never invented.** Each state comes from a recorded fact: running session → working; delivered final result or wrapped task → done; report waiting on the owner → waiting for approval; session stopped without a report → blocked; own-account allowance at its limit → waiting for reset. If no snapshot arrives within `MIRA_FEED_STALE_MS` (default 3 min), every indicator shows **unknown** until one does. Purple (independent review) is not reported by Mira today, so it never shows.
- **Viewing.** `GET /hub/mira-feed` (public, read-only, CORS) and `GET /hub/mira-feed/stream` (Server-Sent Events, browser auto-reconnect; the page also polls every 30-60 s as a backup). `/hub/dashboard` fills the Claude, ChatGPT and Grok rows of Subscriptions and Credits, and adds a Mira credits row, only when live readings exist; otherwise the table is unchanged. `?mira=1` adds the Mira Workforce panel on Page 2 (preview, pending layout approval). `?tv=1` is a read-only TV view that holds no token and hides the token fields (the server already refuses writes without one).

| Route | Auth | Purpose |
| --- | --- | --- |
| `POST /hub/mira-feed` | `TOKEN_MIRA_BRIDGE` bearer | one snapshot (64 KB max). 401 wrong token, 503 not configured, 409 duplicate/older/skewed, 400 invalid |
| `GET /hub/mira-feed` | none, CORS | sanitized snapshot plus `stale`, last 50 events |
| `GET /hub/mira-feed/stream` | none | live snapshots (SSE), 50 viewers max |

Run the bridge: `HUB_URL=https://<hub> MIRA_BRIDGE_TOKEN_FILE=~/.config/court-kingz/mira-bridge.token node scripts/mira-bridge.js` (`--dry-run` prints the snapshot and sends nothing). To keep it running, the owner adds one Mira **Command** automation (no agent, no credits; Mira lets only a human create these) every minute that runs the command above.
