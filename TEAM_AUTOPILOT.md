# COURT KINGZ team autopilot (local shared queue)

One local queue for the team, kept on this PC (`~/.local/state/court-kingz-autopilot/queue.json`), so NBA research never leaves it.
Code: `teamQueue.js` (rules), `scripts/team-autopilot.js` (CLI), tests `node test-team-queue.js`.

| Agent | Role | Reached via |
| --- | --- | --- |
| Master Grok | sole dispatcher | Mira automation `court-kingz-autopilot` (agent grok, every 10 min, one reused session) runs `tick` |
| Local Qwen | lane | quinn-ollama `127.0.0.1:11435`, model `qwen-props-8k` (desk identity QUINN) |
| Cloud Review | lane | `claude -p` (Sonnet), Read tool only |
| Chief Dot | support | receives escalations, decisions go to Astra |
| Astra | decisions | escalation record in the queue |

Workspaces: Website & Game (`game-bot-race`, must be on `feat/lolnba-local-bot-race`), Agent Desk Hub v2 Test (`hub-v2-desk-test`, `test/desk-one-task`), NBA Props Research (`nba-prop-research`, local only; evidence in `autopilot-evidence/<TASK-ID>/`). A lane refuses to run on the wrong branch.

Rules: every task has a stable ID, workspace, owner, status, plan and evidence folder. One active worker in the whole queue, including review. Per agent: at most 1 active and 2 pending. The worker on duty keeps the next task it can do while its balance lasts. Claims are exclusive (file lock + run ID). A running lane heartbeats every 10 s. A missed heartbeat is recorded and does not release the claim. Another worker takes the task only after the previous writer has stopped or can no longer write. Credit loss writes a checkpoint (task ID, completed work, evidence, next action) before that handoff, and skips every route on the same exhausted balance. If no route is eligible, the tick waits for a verified reset, or backs off when the reset time is unknown. Routine A/B/C decisions try Gemini, then Astra, then Grok, and only a reachable authorised route. Research stays specialist and sequential: Local Qwen formats a sourced note, then a separate reviewer checks it. Handoff attaches the result and moves the same task ID. Two failed runs block the task and escalate Chief Dot -> Astra. A rate limit backs off only that lane (15, 30, 60, 120 min).

Reporting (Shift Desk): queue events go to an outbox in `queue.json` and are sent as one message into the Mira session named in `~/.local/state/court-kingz-autopilot/report.json` (the "↪ Shift Desk" session) with `mirasim ui-cli send`, then read back from that session's history before they count as delivered. Reported: starts, credit handoffs (checkpoint and resume), completed tasks, A/B/C decisions (card ID, card revision, letter, option text, reviewer, reason; a decision without all six is refused), blockers (rate limits, blocked tasks, missed heartbeats, hold on/off), and verified reset times. All times are in Sydney time. Empty-queue wake-ups produce no event and send nothing. A failed send keeps the events undelivered and retries on the next event. `node scripts/team-autopilot.js report` sends pending events now.

Emergency hold: `node scripts/team-autopilot.js hold on "why"` (off: `hold off`), or Pause the lane's identity on the Agent Desk (QUINN holds Local Qwen). If the desk cannot be read, desk-linked lanes stay held.

```
node scripts/team-autopilot.js status [--agent LOCAL_QWEN]
node scripts/team-autopilot.js add --id CK-... --title "..." --workspace "NBA Props Research" --plan LOCAL_QWEN:format,CLOUD_REVIEW:review --input path
node scripts/team-autopilot.js tick --trigger manual
```
