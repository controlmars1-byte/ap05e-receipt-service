# List of Instructions from Owner

Single source of truth for Tiffany Lam's direct instructions (Melbourne / AEDT). **No cap on entries:** every instruction from #1 onward is kept permanently (no rolling window, no entries ever dropped), with each new instruction appended at the bottom and mirrored to chat via GitHub push webhook `724025428` (`Owner Instructions GitHub Sync`).

1. Restore the clean Black Label Ai Agent Desk layout and remove the unauthorized Overnight Control Panel.
2. Fix Master Bot (Lane 6) responsiveness.
3. Fix the wrong Meshy task on Lane 1 (Astra).
4. Connect the 1–8 icon switches.
5. Fix the TV Mode and Daily Milestone Strip values to Tiffany's exact specifications (confirming numbers before writing).
6. Build and deploy the live push hook system for lane tasks, milestones, clock events, Problems & Solutions row changes, and task queues.
7. Build the Block Queue with capability-matched auto-routing to the smartest available agent.
8. Add the **Milestone Spec Lock** pending to-do row in Problems & Solutions, in `TASKS.md`, and as a visible pending panel on Page 2 (Subscriptions & Credits).
9. Restyle the **Master Chief** (Chief of Staff) tab to be big and green with a slightly bigger glowing icon, green current-activity highlight, and stronger client interactivity.
10. Add 20 small numbered boxes (1–20, 10 on each side) along the bottom of the Master Chief panel logging only Tiffany's direct asks to Chief of Staff, starting at entry #1.
11. Add the **Chief Grok** tab between **Astra** and **Master Chief** linked to Master Bot (Lane 6), and link Chief Dot / Astra Chief to Lane 1 Astra (`G-CD-CK11-ID`).
12. From now on, every time Tiffany asks for something, Master Bot must provide a recommendation alongside the action — suggest tweaks or improvements without changing the core concept unless Tiffany says otherwise.
13. Permanent default rule: Every time Tiffany asks Master Bot to do something, Master Bot must automatically surface a recommendation if there is a better, more sufficient, or more efficient way to do it — brought up proactively before or alongside executing, without changing the concept unless Tiffany approves. *(No cap on entries; all instructions kept permanently.)*
14. Connect accessible hard drives / storage mounts (read-only metadata monitoring: file name, path, timestamp — no file contents uploaded) to the push webhook system and fire a test notification to chat.
15. Connect all 8 agent lanes' heartbeats (received, overdue with duration, and clock on/off with lane name, green/gray/red status, and last heartbeat time) to the Hub V2 backend push hook without touching dashboard layout, and fire one test heartbeat per lane.
16. Route to Claude (Lane 8, renamed from Grok Agent 3) to verify and complete lane-job push hook wiring for all 8 lanes so every lane pushes its current job/task to chat via the existing push hook system (no layout or card color changes).
17. Order Claude (Lane 8, formerly Grok Agent 3) to start actively coding the Hub V2 dashboard to accelerate development and set up a faster push-and-deploy pipeline without changing the live layout or breaking Render.
18. Implement three new Hub V2 backend push hooks (no layout changes): (1) sign-in success/failure events (Hub V2 + chatgpt.site mirror), (2) failed/rolled-back Render deploys, and (3) worker Bearer token expiry warnings (<24h or expired), deploy to Render, and fire one test event each.
19. Build and deploy per-agent standing task queues for all 8 lanes (minimum 50 tasks per agent at all times, auto-refilling back to 50+ from a master pool when any agent drops below 50), with push hooks to chat and to Hub V2 Page 1 showing agent, new queue count, and top 5 tasks added (no other layout changes).
20. Cap each agent's personal task queue at 100 tasks maximum (50 minimum) and prioritize auto-refills by milestone order: (1) NBA Street, (2) LOL NBA card game, (3) Website, (4) Gambling website.
21. Investigate why Tiffany cannot see the 1–20 numbered boxes on the Master Chief tab on live Hub V2, fix any CSS/visibility/caching issue without changing any other element, and post a fresh screenshot.
22. Every push hook notification (lane-job, sign-in, failed deploy, token expiry, heartbeat, task queue, instruction list) must prominently start with the triggering agent name and lane (e.g., "Grok 4.7 Build (lane 7)", "Claude (lane 8)").
23. 5-minute Hub V2 sprint: (1) Reduce Master Chief numbered boxes from 1–20 to 1–10 only and fill #3–#10 with bright TV-readable contrast; (2) Move Connection API box from Page 1 to Page 2; (3) Replace its Page 1 spot with an Overall Progression Bar across all milestones and lanes; (4) Rename Lane 8 to Dot 1 (not Dot 2.3); (5) Verify the 1–10 task list live on Master Chief with screenshot proof; (6) Move Chief Grok tab to the first position in the tab bar; plus clear stale G-CD-CK11-ID display on Lane 1 Astra.
24. Follow these rules in every response: (1) No preamble, no throat-clearing, and no generic summary paragraphs at the end — start directly with the answer; (2) Be direct, concise, and concrete, avoiding corporate jargon, fluff, and filler phrases; (3) Never agree just to be polite — if a premise has a flaw, blind spot, or better alternative, point it out immediately; (4) If unsure about a fact, statistic, or assumption, state explicitly what is uncertain and what data would settle it; (5) When a request is ambiguous or missing key details, ask 2–3 brief clarifying questions before generating a full answer.
25. Before starting any long-running job, give a one-line status update stating what is being done and the expected output, so the owner can tell at a glance whether work is moving or stalled.
26. No deploy, panel change, layout edit, or agent wake may proceed unless the owner explicitly says the word 'ship' out loud in that conversation; anything short of that word is treated as not approved.
