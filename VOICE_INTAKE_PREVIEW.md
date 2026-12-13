# Preview: private Chief voice-task intake

This is a backend test seam, **off by default**. It neither listens to the voice platform nor starts workers. It does not update the public Chief panels, write GitHub task notes, send a webhook or store raw transcripts. No existing Hub task, claim, worker or authorization route changes behavior.

## Confirmation and initial receipt

Enable only in an isolated preview with `HUB_VOICE_INTAKE_ENABLED=true` and a fresh, dedicated `HUB_VOICE_OWNER_TOKEN` of at least 32 characters. Do not reuse a worker, GitHub, or general owner credential. Keep the credential server-side and never send it in a webhook or store it in frontend code. Apply the repository's normal Hub database schema.

An authorized owner-side adapter, after a confirmed request (not partial speech), POSTs to `/hub/voice/tasks` with these exact JSON fields:

```json
{"confirmed":true,"source_request_id":"preview:confirmed-event-001","action_index":0,"chief":"dot","title":"Fictional owner-confirmed task"}
```

Use the same opaque source request ID and stable action index on every retry; never include speech, name, or contact data in that ID. On lost network response, retry the identical action. A new intentional action must get its own stable key. A new row returns **201** and its task ID only after the transaction commits. An exact retry returns **200** with the original task ID; changed title or Chief with the same key returns **409** and does not overwrite the first confirmation. The adapter should say “saved to the Chief inbox” only after a successful receipt; “assigned” or “working” is not yet true.

## Readback and delivery boundary

An authenticated adapter polls `GET /hub/voice/tasks?chief=dot&after=0&limit=25`. Each change contains only its cursor, task ID and Chief. Advance to the last received cursor after consuming the page, and continue while `more` is true. Use `GET /hub/voice/tasks/<task_id>` with the same authorization to read the task. This is the same Postgres row that acknowledged the confirmation. No debounce window can merge distinct requests. Unauthenticated requests receive no task details or change hints.

The existing public dashboard feeds are not an approved path for voice instructions. To leave preview, build and verify a trusted voice adapter plus an authenticated Chief display or explicit promotion workflow. The optional signed refresh notification can be layered after this without putting titles in notifications; the cursor remains the catch-up path if any notification fails.

## Checks

`node --test test-voice-inbox.js` runs a loopback HTTP fixture. For the real database case, provide `VOICE_INTAKE_TEST_DATABASE_URL` for a fresh disposable `voice_intake_test` Postgres database at `127.0.0.1` with `DATABASE_URL` unset. The suite verifies signed-out and worker rejection, default-off, duplicate and distinct actions in a concurrent burst, mismatch, rollback on failed commit, ordered text-free hints and no worker or public queue rows.

Rollback by leaving the preview flag off or dropping just this preview branch; do not delete a live database table or confirmed tasks.
