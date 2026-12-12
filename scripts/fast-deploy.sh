#!/usr/bin/env bash
# Claude (Lane 8) - Hub V2 fast pre-flight + push-and-deploy pipeline.
# Zero dependencies beyond git, node, npm and curl.
#
#   npm run verify:dashboard          # pre-flight only (<1s)
#   npm run deploy:fast               # pre-flight + tests; pushes ONLY if on main with --push-main
#   bash scripts/fast-deploy.sh --push-main            # verify -> test -> push main (fast-forward only) -> poll live
#   bash scripts/fast-deploy.sh --verify-live          # no push: check live /hub/dashboard matches local dashboard.html
#
# Safety: never force-pushes, never pushes from a non-main branch, refuses a dirty tree,
# refuses if origin/main moved ahead (asks for rebase instead). Live check compares the
# SHA-256 of the served /hub/dashboard HTML with the committed dashboard.html, because the
# service exposes no commit or ETag header today.
set -euo pipefail
cd "$(dirname "$0")/.."
START=$(date +%s.%N)
BASE="${HUB_BASE_URL:-https://ap05e-receipt-service.onrender.com}"
PUSH_MAIN=0; VERIFY_LIVE=0; TIMEOUT="${DEPLOY_TIMEOUT:-600}"
for a in "$@"; do case "$a" in
  --push-main) PUSH_MAIN=1 ;;
  --verify-live) VERIFY_LIVE=1 ;;
  *) echo "unknown arg: $a" >&2; exit 2 ;;
esac; done

elapsed() { awk -v s="$START" -v e="$(date +%s.%N)" 'BEGIN{printf "%.1f", e-s}'; }
step() { printf '\n== %s  [+%ss]\n' "$1" "$(elapsed)"; }

BRANCH=$(git rev-parse --abbrev-ref HEAD)
HEAD_SHA=$(git rev-parse HEAD)
echo "fast-deploy: branch=$BRANCH head=$(git rev-parse --short HEAD) base=$BASE"

step "1/4 pre-flight: verify-dashboard"
node scripts/verify-dashboard.mjs

step "2/4 npm test"
npm test --silent

if [ "$VERIFY_LIVE" = 0 ] && [ "$PUSH_MAIN" = 0 ]; then
  step "done (pre-flight only; pass --push-main to push main, --verify-live to check live)"
  echo "fast-deploy: OK in $(elapsed)s"; exit 0
fi

if [ "$PUSH_MAIN" = 1 ]; then
  step "3/4 push main"
  [ "$BRANCH" = "main" ] || { echo "REFUSED: --push-main only runs on main (currently on $BRANCH). Merge the branch first." >&2; exit 3; }
  [ -z "$(git status --porcelain)" ] || { echo "REFUSED: working tree has uncommitted changes." >&2; exit 3; }
  git fetch origin main
  if ! git merge-base --is-ancestor origin/main HEAD; then
    echo "REFUSED: origin/main has commits not in HEAD. Rebase/merge first (no force-push)." >&2; exit 3
  fi
  git push origin HEAD:main
  HEAD_SHA=$(git rev-parse HEAD)
else
  step "3/4 push skipped (--verify-live)"
fi

step "4/4 poll live /hub/dashboard + /hub/state"
LOCAL_HASH=$(git show "$HEAD_SHA:dashboard.html" | sha256sum | cut -d' ' -f1)
echo "expected dashboard.html sha256 (commit $(git rev-parse --short "$HEAD_SHA")): $LOCAL_HASH"
DEADLINE=$(( $(date +%s) + TIMEOUT ))
LIVE_HASH=""; STATE_OK=0
while :; do
  LIVE_HASH=$(curl -fsS --max-time 20 "$BASE/hub/dashboard" | sha256sum | cut -d' ' -f1 || true)
  if curl -fsS --max-time 20 "$BASE/hub/state" | grep -q '"ok":true'; then STATE_OK=1; else STATE_OK=0; fi
  if [ "$LIVE_HASH" = "$LOCAL_HASH" ] && [ "$STATE_OK" = 1 ]; then
    echo "LIVE MATCH: /hub/dashboard sha256 == committed dashboard.html; /hub/state ok"
    echo "fast-deploy: SUCCESS in $(elapsed)s"; exit 0
  fi
  if [ "$VERIFY_LIVE" = 1 ] || [ "$(date +%s)" -ge "$DEADLINE" ]; then break; fi
  echo "waiting for deploy... live=${LIVE_HASH:0:12} state_ok=$STATE_OK"
  sleep 10
done
echo "LIVE MISMATCH: live=${LIVE_HASH:-none} expected=$LOCAL_HASH state_ok=$STATE_OK (after $(elapsed)s)" >&2
exit 4
