# Hub V2 release alert preview

This read-only preview classifies authenticated Render Deploy API snapshots. It does not send email, deliver bot messages, access production credentials, poll in the background, trigger deploys, or roll anything back.

- A completed **live** deploy creates an email draft (no recipient selected).
- An explicit Render **rollback** trigger plus a live status and finish time creates a terminal alert and an email draft. Repeated commits alone do not prove rollback.
- **build_failed**, **pre_deploy_failed**, and **update_failed** produce a terminal alert only. Pending, canceled, and deactivated deployments do not produce alerts.
- First import baselines existing deployments without notifying. State is scoped to one service and deduplicated by deployment ID and event kind. Downstream delivery must also deduplicate by eventId.
- Only fixed labels, Render deploy IDs, times, status, and commit SHAs enter the output. Commit messages and provider logs are not included. The tool cannot verify health or preview tests, and says so in every recap.

To preview, export only the JSON array from the authorized Render Deploy API/connector for the exact Hub V2 service. If the tool adds a pagination cursor footer, exclude it. Use a trusted private directory for the state file:

```sh
node --test scripts/test-release-alerts.cjs
node scripts/release-alerts.cjs SERVICE_ID PRIVATE_STATE_FILE --dry-run < deploys.json
```

Omit `--dry-run` to persist local private state and produce JSON on that terminal only. Run on the same service snapshot periodically through an approved read-only integration if later authorized, and include recent pages so deploy transitions aren't missed. A status that becomes live and deactivates between polls can be missed; this watcher requires an observed live status. A stale lock after interruption must be removed only after verifying no watcher is running. Do not use the watcher as a release gate, health probe, or rollback controller.

Before enabling delivery, separately verify the recipient, bot destination, and delivery connector using a test message explicitly authorized for that destination. Recorded status and a drafted email are not proof of delivery. Keep existing deploy approval, release gate, and rollback controls separate.
