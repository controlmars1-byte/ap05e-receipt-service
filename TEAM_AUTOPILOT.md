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

Rules: every task has a stable ID, workspace, owner, status, plan and evidence folder. Per agent: 1 active, at most 2 pending. Claims are exclusive (file lock + run ID). A running lane heartbeats every 10 s; a run silent for 60 s (or whose process died) loses its claim and the task goes back to pending with the same ID. Handoff attaches the result and moves the same task ID to the next owner. Two failed runs block the task and escalate Chief Dot -> Astra. A rate limit backs off only that lane (15, 30, 60, 120 min).

Emergency hold: `node scripts/team-autopilot.js hold on "why"` (off: `hold off`), or Pause the lane's identity on the Agent Desk (QUINN holds Local Qwen). If the desk cannot be read, desk-linked lanes stay held.

```
node scripts/team-autopilot.js status [--agent LOCAL_QWEN]
node scripts/team-autopilot.js add --id CK-... --title "..." --workspace "NBA Props Research" --plan LOCAL_QWEN:format,CLOUD_REVIEW:review --input path
node scripts/team-autopilot.js tick --trigger manual
```
