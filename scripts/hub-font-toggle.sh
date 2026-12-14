#!/usr/bin/env bash
# Set HUB_FONT_STEPS on the Hub V2 Render service and trigger a deploy.
# Usage: scripts/hub-font-toggle.sh <0|2|3|4>
#   0 = exact current sizes
#   2 = +4px, 3 = +6px, 4 = +8px  (one step is +2px)
# Requires RENDER_API_KEY in the environment. This script never embeds a key.
# It updates only HUB_FONT_STEPS (PUT one key) and does not replace other variables.
set -euo pipefail

STEPS="${1:-}"
case "$STEPS" in
  0|2|3|4) ;;
  *)
    echo "usage: scripts/hub-font-toggle.sh <0|2|3|4>" >&2
    exit 2
    ;;
esac

if [[ -z "${RENDER_API_KEY:-}" ]]; then
  echo "RENDER_API_KEY is not set. Export it and run this again." >&2
  exit 2
fi

SERVICE_ID="srv-dce6nbq9lscs73enrd40"
API="https://api.render.com/v1"
AUTH=( -H "Authorization: Bearer ${RENDER_API_KEY}" -H "Accept: application/json" )

# Add or update this one key. Render's single-key PUT does not replace the other variables.
curl --silent --show-error --fail-with-body \
  -X PUT "${API}/services/${SERVICE_ID}/env-vars/HUB_FONT_STEPS" \
  "${AUTH[@]}" \
  -H "Content-Type: application/json" \
  -d "{\"value\":\"${STEPS}\"}" \
  >/dev/null

# A saved variable is not live until the next deploy. Deploy the existing build.
curl --silent --show-error --fail-with-body \
  -X POST "${API}/services/${SERVICE_ID}/deploys" \
  "${AUTH[@]}" \
  -H "Content-Type: application/json" \
  -d '{"clearCache":"do_not_clear"}' \
  >/dev/null

echo "HUB_FONT_STEPS=${STEPS} saved on ${SERVICE_ID} and a deploy was triggered."
