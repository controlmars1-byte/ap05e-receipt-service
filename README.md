# ap05e-receipt-service

Zero-dependency Node.js service for AP-05E (#236) worker-bound clock-in receipts. Runs on a Render **free** web service ($0).

Tokens are **never** in this repo. Set per-worker env vars in Render: `TOKEN_GROK_AGENT_3`, `TOKEN_DOT_CHIEF`, `TOKEN_DOT_TWO`, `TOKEN_DOT_THREE`, `TOKEN_GEMINI`, `TOKEN_ASTRA`, `TOKEN_GROK_BUILD`, `TOKEN_GROK_AGENT_6`, `TOKEN_MASTER_GROK` (>=16 chars each).

| Route | Auth | Purpose |
| --- | --- | --- |
| `GET /health` | none | `{ok, service, ts}` |
| `GET /status` | none, CORS | non-secret latest receipt per worker (no notes) |
| `GET /receipts?limit=N` | any valid worker token | recent verified receipts, newest first |
| `POST /receipt` | worker Bearer | `{worker, action: clock-on|heartbeat|clock-off, task, lane, run_id, attempt, note?, ts?, fast_path?}` |
| `POST /receipt/emergency` | worker Bearer | same, fast path; only `AP-05E*` tasks |

Rules: 401 missing/invalid token; 403 token does not belong to claimed `worker` (no impersonation, including by the master token); 409 duplicate, older attempt, heartbeat/clock-off without matching clock-on, action after clock-off, or `ts` more than 5 min off; 400 validation. Fast path skips nothing about authentication; it only marks emergency receipts.

## Limits (free plan)
Storage is in memory: receipts reset on restart/redeploy/15-min idle spin-down. Agent Desk should poll `/status` and persist anything it needs. Receipts here do not turn Agent Desk cards green until Desk is wired to read `/status`.
