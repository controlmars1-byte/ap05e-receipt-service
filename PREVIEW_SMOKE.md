# Hub V2 preview smoke gate

This change is CI/test code only. On an internal pull request to `main`, the check runs the proposed merge result with a read-only token. It doesn't deploy, use repository secrets, install packages, launch workers, or call live services.

Run locally: `CHROME_BIN=/path/to/google-chrome node scripts/test-preview-gate.js && node test-hooks.js`. For a fast headless-free check, use `node scripts/test-preview-gate.js --static-only`. The latter does not prove real browser rendering.

| Check | Evidence |
| --- | --- |
| Dashboard script integrity | Inline JS parses; a mutation that reproduces the escaped Chief script ending is rejected |
| Chief tab DOM | Real headless Chrome runs the dashboard with its CSP and a loopback-only fictional feed; Dot and Grok see different fixture rows |
| Webhook | Existing loopback test requires a successful 200 and exercises failure handling; no real hook or credentials are used |
| GLB size and triangles | Small synthetic fixture proves size and triangle-limit checks reject over-budget input; these numbers are **not** game budgets and actual assets are **not** scanned in this repository |

A failed check is visible on the pull request. Making it a formally required check needs a separate GitHub ruleset or branch protection change. Fork PRs are not covered by this preview workflow. A future asset check belongs in the game repository once its approved per-asset budgets are documented.
