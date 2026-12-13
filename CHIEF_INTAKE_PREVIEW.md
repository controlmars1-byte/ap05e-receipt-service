# Chief intake preview (NPS-209) — preview branch only, not merged, not deployed

Default OFF (`CHIEF_INTAKE_ENABLED` unset). Owner-only. Nothing here touches /hub/state, hub_events, webhooks or the public Chief feed.

## Env (all required to enable; two distinct >=32-char secrets, not reused from any worker/sync/other credential)
`CHIEF_INTAKE_ENABLED=true`, `CHIEF_INTAKE_WRITE_TOKEN` (confirmed-request adapter), `CHIEF_INTAKE_OWNER_TOKEN` (read, stream, readback, confirm).

## Canonical write — `POST /hub/chief-intake` (write token)
`{"confirmed":true,"chief":"dot","request_key":"voice:<stable-id>","title":"..."}`
One transaction under an advisory lock inserts with `ON CONFLICT (request_key) DO NOTHING`. The DB-allocated `seq` makes the newest confirmed request slot #1. 201 = new, 200 `duplicate:true` = replay (no second card), 409 = same key with different text/chief. Retry with the SAME request_key.

## Live push — `GET /hub/chief-intake/stream?chief=dot` (owner token)
SSE (`event: snapshot`) sent immediately and on every change; 15 s keepalive/recovery. The dashboard reads it with fetch (token in a header, never a URL). No polling and no refresh.

## Display rule (Tiffany, 13 Dec 2026 5:02 PM AEDT)
* Main board = the 20 NEWEST queued tasks: slots 1-10 left column, 11-20 right column.
* Older tasks are hidden from the board but never deleted (DB + `GET /hub/chief-intake/history?before=<seq>`).
* EXCEPT two tasks that are ALWAYS shown in the separate current-work section, however old: `current` (the one active task) and `next` (the single next task in queue = oldest queued, FIFO). `next.on_board`/`board_slot` say whether it is also among the 20.
* `POST /hub/chief-intake/status` (write token) moves a task queued/active/done/cancelled; one active per chief.

## Readback gate — Mars is pinged only after the card is really on screen
1. Adapter writes, gets 201/200.
2. Dashboard renders the card, checks its own DOM, then `POST /hub/chief-intake/readback?chief=..` (owner token). Server accepts only if the card is currently current, next, or in the 20 slots.
3. Adapter calls `POST /hub/chief-intake/confirm`: 409 `pinged:false` until readback exists; then `pinged:true` exactly once (replays return `already_pinged`). Only that response may be used to tell Mars "it is on the dashboard".

## Ordering fix for the public rolling queue (rollingQueue.js)
Tasks not in chief-backlog/<seat>.json that were created AFTER the file's `updated` time now sort ABOVE the ranked list, newest first (previously every unranked task sorted last, i.e. behind slot 20, so a newer Panel 3 request could never outrank the ranked Outlier request BL-20). Older unranked tasks keep their old position.

## Tests (disposable local Postgres only; refuses non-local/non-"test" databases)
`CHIEF_INTAKE_TEST_DATABASE_URL=postgres://u@127.0.0.1:PORT/xxx_test PLAYWRIGHT_PATH=<playwright> node test-chief-intake.js` (browser section optional), `node test-rolling-fresh-order.js`.

## Needs Tiffany's decision before any deploy
* Layout approval: adds the 2-line current/next section under the "Tasks" heading and switches the 20 boxes to column-first order (1-10 left, 11-20 right). The live board currently interleaves (1 left, 2 right, ...).
* Owner sign-in: the dashboard has no sign-in UI since Owner Instruction #56; this preview reads the owner token from browser localStorage key `chiefIntakeOwner`. A proper owner sign-in is still to be designed. Public /hub/chief-tasks stays public (OI #56) and must not carry private text.
* Wiring a real voice/chat adapter and the actual "ping Mars" sender to `confirm` (not built here).
