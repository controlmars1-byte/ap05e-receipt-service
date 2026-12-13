#!/usr/bin/env bash
# complete-chief-task.sh <grok|dot|astra|chatgpt> <TASK_ID> [clock-in|complete|reopen]   (default: complete)
# Clocks a verified task in / out on a chief board in chief-backlog/<seat>.json, pushes to main, and fires the
# /hub/chief-tasks/webhook so Hub V2 re-reads it immediately. Completed tasks leave active slots 1-10 and land in the
# Page 2 green Completed Request archive; remaining slots shift forward (server-side + chief-board-clock GitHub Action).
set -euo pipefail
CHIEF_RAW="${1:?Usage: complete-chief-task.sh <grok|dot|astra|chatgpt> <TASK_ID> [clock-in|complete|reopen]}"
TASK_ID="${2:?Usage: complete-chief-task.sh <grok|dot|astra|chatgpt> <TASK_ID> [clock-in|complete|reopen]}"
ACTION="${3:-complete}"
case "$CHIEF_RAW" in grok) SEAT=grok;; dot) SEAT=dot;; astra|chatgpt) SEAT=astra;; *) echo "Unknown chief: $CHIEF_RAW" >&2; exit 1;; esac
case "$ACTION" in clock-in|complete|reopen) ;; *) echo "Unknown action: $ACTION" >&2; exit 1;; esac
# HARD SHIFT-START RULES GATE
if [[ "$ACTION" == "clock-in" ]]; then
  /workspace/bin/require-chief-rules-review.sh "$SEAT" check
fi
REPO_DIR="/workspace/nps211-chief-grok-clean"
cd "$REPO_DIR"
git fetch origin main --quiet
git checkout -B chief-board-clock origin/main --quiet
SEAT="$SEAT" TASK_ID="$TASK_ID" ACTION="$ACTION" node -e '
const fs=require("fs");const clock=require("./boardClock");
const p="chief-backlog/"+process.env.SEAT+".json";
const doc=JSON.parse(fs.readFileSync(p,"utf8"));
const r=clock.setTaskStatus(doc,process.env.TASK_ID,process.env.ACTION);
if(!r.found){console.error("Task not found in active/backlog of "+p);process.exit(2);}
fs.writeFileSync(p,JSON.stringify(r.doc,null,2)+"\n");
console.log("ACTION="+process.env.ACTION);
'
# Normalize ALL THREE boards: clock-out/archive, Page 1 cap 10 (hidden archive), Page 2 cap 10, archive manifest (+ /workspace/notes/.archive-manifest.json)
node scripts/normalize-chief-boards.js | tail -4
git add chief-backlog
git -c user.name="Master Bot" -c user.email="n6s0fj1t@mail.grokbot.com" commit -m "Chief board clock ($SEAT): $ACTION $TASK_ID" --quiet
git pull --rebase origin main --quiet || true
git push origin HEAD:main --quiet
sleep 3
curl -s -o /dev/null -w "WEBHOOK_HTTP=%{http_code}\n" -X POST https://ap05e-receipt-service.onrender.com/hub/chief-tasks/webhook \
  -H "Content-Type: application/json" -H "X-GitHub-Event: push" \
  -d '{"ref":"refs/heads/main","repository":{"full_name":"controlmars1-byte/ap05e-receipt-service"}}' || true
sleep 1
curl -s https://ap05e-receipt-service.onrender.com/hub/chief-tasks | SEAT="$SEAT" TASK_ID="$TASK_ID" node -e '
const s=JSON.parse(require("fs").readFileSync(0,"utf8"));const q=s.queues[process.env.SEAT]||[];
const a=q.find(x=>x.task_id===process.env.TASK_ID);const c=(s.completed.dot||[]).find(x=>x.task_id===process.env.TASK_ID);
console.log("LIVE_ACTIVE_SLOTS="+q.length+" TASK_IN_ACTIVE="+(a?a.display_status:"no")+" TASK_IN_ARCHIVE="+(c?c.completed_at:"no"));
'
