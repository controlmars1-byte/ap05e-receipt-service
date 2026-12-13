#!/usr/bin/env bash
set -euo pipefail
CHIEF_RAW="${1:?Usage: voice-to-chief-task.sh <grok|dot|astra|chatgpt> '<plain instruction text>' [status]}"
TASK_TEXT="${2:?Usage: voice-to-chief-task.sh <grok|dot|astra|chatgpt> '<plain instruction text>' [status]}"
STATUS="${3:-open}"

case "$CHIEF_RAW" in
  grok)    FILE="chief-backlog/grok.json";  PREFIX="COB-GROK";  LANE="MASTER_GROK"; QUEUE_KEY="grok" ;;
  dot)     FILE="chief-backlog/dot.json";   PREFIX="COB-DOT";   LANE="DOT_CHIEF";   QUEUE_KEY="dot" ;;
  astra|chatgpt) FILE="chief-backlog/astra.json"; PREFIX="COB-ASTRA"; LANE="ASTRA"; QUEUE_KEY="astra" ;;
  *) echo "Unknown chief: $CHIEF_RAW" >&2; exit 1 ;;
esac

REPO_DIR="/workspace/nps211-chief-grok-clean"
ISO_STAMP="$(TZ=Australia/Melbourne date '+%Y-%m-%d %H:%M AEDT')"

cd "$REPO_DIR"
git fetch origin main --quiet
git checkout -B chief-board-add origin/main --quiet

TASK_ID="$(CHIEF_KEY="$QUEUE_KEY" FILE="$FILE" PREFIX="$PREFIX" LANE="$LANE" ISO_STAMP="$ISO_STAMP" TASK_TEXT="$TASK_TEXT" STATUS="$STATUS" ASSIGNEE="${ASSIGNEE:-}" DELEGATED_BY="${DELEGATED_BY:-}" node -e '
const fs = require("fs");
const p = process.env.FILE;
const prefix = process.env.PREFIX;
const d = JSON.parse(fs.readFileSync(p, "utf8"));
const existing = (d.active || []).filter(t => t && t.title && !t.title.includes("undefined"));
const re = new RegExp("^" + prefix + "-(\\d+)$");
const nums = [...existing, ...(d.backlog || []), ...(d.completed || [])]
  .map(t => { const m = re.exec(t.task_id || ""); return m ? Number(m[1]) : 0; });
const nextNum = Math.max(0, ...nums) + 1;
const id = prefix + "-" + String(nextNum).padStart(2, "0");
const newTask = {
  slot: 1,
  task_id: id,
  title: process.env.TASK_TEXT.trim(),
  lane: process.env.LANE,
  status: process.env.STATUS,
  dashboard_push: true
};
if (process.env.ASSIGNEE) newTask.assignee = process.env.ASSIGNEE;
if (process.env.DELEGATED_BY) newTask.delegated_by = process.env.DELEGATED_BY;
// Owner Instruction #74: Chief of Dots appends to the next available slot; grok/astra keep newest-first (slot 1).
const ordered = process.env.CHIEF_KEY === "dot" ? [...existing, newTask] : [newTask, ...existing];
d.active = ordered.map((t, i) => ({ ...t, slot: i + 1 }));
d.updated = process.env.ISO_STAMP;
fs.writeFileSync(p, JSON.stringify(d, null, 2) + "\n");
console.log(id);
')"

node scripts/normalize-chief-boards.js | tail -3
git add chief-backlog
git -c user.name="Master Bot" -c user.email="n6s0fj1t@mail.grokbot.com" commit -m "Voice-to-task ($CHIEF_RAW): add $TASK_ID to board" --quiet
git push origin HEAD:main --quiet
sleep 3
curl -s -X POST https://ap05e-receipt-service.onrender.com/hub/chief-tasks/webhook \
  -H "Content-Type: application/json" -H "X-GitHub-Event: push" \
  -d '{"ref":"refs/heads/main","repository":{"full_name":"controlmars1-byte/ap05e-receipt-service"}}' >/dev/null || true
sleep 1
echo "CREATED=$TASK_ID"
curl -s https://ap05e-receipt-service.onrender.com/hub/chief-tasks | QUEUE_KEY="$QUEUE_KEY" node -e '
const s = JSON.parse(require("fs").readFileSync(0,"utf8"));
const g = s.queues?.[process.env.QUEUE_KEY] || [];
console.log("LIVE_COUNT=" + g.length);
console.log("SLOT_1=" + JSON.stringify(g[0]));
'
