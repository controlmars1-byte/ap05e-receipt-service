# Chief of Staff rolling 1-20 queue - backlog

Owner Instruction #57 (13 Dec 2026, Melbourne/AEDT). One file per Chief seat, each lane individually (Owner Instruction #30):

| Seat | Lane | File | Slots 1-20 | Backlog |
| --- | --- | --- | --- | --- |
| Chief Dot | DOT_CHIEF (Lane 1) | [dot.json](dot.json) (exclusive, Owner Instruction #74) | 1 | 0 |
| Chief of Grok (Master Bot) | MASTER_GROK (Lane 6) | [grok.json](grok.json) | 6 | 0 |
| Astra | ASTRA (Lane 1) | [astra.json](astra.json) | 0 | 0 |
| Claude | CLAUDE_CHIEF (Lane 8) | [claude.json](claude.json) | 0 | 0 |

## Automatic promotion rule

- Slots 1-20 = the first 20 open tasks for that lane, in the file order (active, then backlog).
- When a slot task is completed in Hub V2 (task complete route / DB), or its status in the file is set to `completed` and pushed to `main`, it drops out and **backlog #1 is promoted into the 1-20 list automatically** on the next read. The dashboard long-poll wakes on the change, so it is visible immediately.
- Pushes to `main` fire the GitHub webhook to `https://ap05e-receipt-service.onrender.com/hub/chief-tasks/webhook`, which re-reads these files from GitHub (no redeploy needed). The service also re-reads them at most every 5 minutes as a fallback.
- Live view: `GET /hub/chief-tasks` -> `queues.<seat>` (slots) and `backlog.<seat>` (count + ordered items).

## Chief Dot (DOT_CHIEF, Lane 1) backlog - promotion order

1. `G-D23-CK10-LOD1` - [LOL NBA] Export local head-only LOD1 GLB (<150 KB, <2K tris, 0 extra Meshy credits) for Alien 51
2. `G-D23-CK11-LOD1` - [LOL NBA] Export local head-only LOD1 GLB (<150 KB, <2K tris, 0 extra Meshy credits) for The Reaper
3. `BL-28` - [bla-members-bundle] Build Kelly Criterion Stake Calculator (Half Kelly default, 10% cap, prop-card Size Bet auto-fill) on preview branch
4. `BL-29` - [APPROVED-TO-BUILD / AUTOMATIC SHIP - Tiffany 9:16-9:17 AM AEDT 13 Dec] Ship minimal: GPT-6.3 Astra builds LangGraph orchestration (built-in memory, existing GitHub MCP + Render 60s ETag hook, zero new paid accounts) on preview branch feature/chief-slot-orchestration - no merge, deploy, or layout ch
5. `G-CD-CK01-RIG` - [NBA Street] Define dual-game body rig, wall-run & dunk anchor metadata for Runtime Slot 1 (Point Guard) (same head ID as LOL NBA)
6. `G-CD-CK02-RIG` - [NBA Street] Define dual-game body rig, wall-run & dunk anchor metadata for Runtime Slot 2 (Shooting Guard) (same head ID as LOL NBA)
7. `G-CD-CK03-RIG` - [NBA Street] Define dual-game body rig, wall-run & dunk anchor metadata for Runtime Slot 3 (Small Forward) (same head ID as LOL NBA)
8. `G-CD-CK04-RIG` - [NBA Street] Define dual-game body rig, wall-run & dunk anchor metadata for Runtime Slot 4 (Power Forward) (same head ID as LOL NBA)
9. `G-CD-CK09-RIG` - [NBA Street] Define dual-game body rig, wall-run & dunk anchor metadata for Chef Curry (same head ID as LOL NBA)
10. `G-CD-CK05-RIG` - [NBA Street] Define dual-game body rig, wall-run & dunk anchor metadata for Runtime Slot 5 (Center) (same head ID as LOL NBA)
11. `G-CD-CK06-RIG` - [NBA Street] Define dual-game body rig, wall-run & dunk anchor metadata for Runtime Slot 6 (Sixth Man) (same head ID as LOL NBA)
12. `G-CD-CK07-RIG` - [NBA Street] Define dual-game body rig, wall-run & dunk anchor metadata for Runtime Slot 7 (Lockdown Wing) (same head ID as LOL NBA)
13. `G-CD-CK08-RIG` - [NBA Street] Define dual-game body rig, wall-run & dunk anchor metadata for Runtime Slot 8 (Stretch Big) (same head ID as LOL NBA)
14. `G-CD-CK10-RIG` - [NBA Street] Define dual-game body rig, wall-run & dunk anchor metadata for Alien 51 (same head ID as LOL NBA)
15. `G-CD-CK11-RIG` - [NBA Street] Define dual-game body rig, wall-run & dunk anchor metadata for The Reaper (same head ID as LOL NBA)
16. `G-MG-02` - [LOL NBA + NBA Street] Verify zero extra Meshy credit spend across all 11 character LOD1 exports
17. `TEST-FICTIONAL-E2E-20261213-0922` - [TEST / FICTIONAL - NOT A REAL INSTRUCTION] End-to-end visibility & claim receipt test

Chief of Grok (MASTER_GROK, Lane 6) and Astra (ASTRA, Lane 1) backlogs are empty (0 overflow).
