#!/usr/bin/env bash
# require-voice-to-board-gate.sh <grok|dot|astra|chatgpt> <TASK_ID|NEW> [--voice-instruction "<plain text>"]
# ZERO-EXCEPTION VOICE-TO-BOARD GATE (Tiffany, 13 Dec 2026). Runs BEFORE any chief claim / start / clock-in / in_progress.
#  - VOICE_INSTRUCTION env var (or --voice-instruction) given and the task is not already logged:
#      runs /workspace/bin/voice-to-chief-task.sh grok "<instruction>" FIRST (creates the plain-English timestamped task on the
#      Chief of Grok board AND appends it to /workspace/notes/voice-instruction-log.md). Failure, or a missing log entry => BLOCK.
#  - No instruction: TASK_ID must already have a logged entry in the log, otherwise BLOCK.
# Never used for complete / clock-out / reopen (the caller only invokes it for claim-type actions).
# Prints "VOICE_GATE_TASK_ID=<id>" as its LAST stdout line: the task id the claim must proceed with.
# Exit codes: 0 pass, 43 blocked.
set -uo pipefail
SEAT="${1:?Usage: require-voice-to-board-gate.sh <grok|dot|astra|chatgpt> <TASK_ID|NEW> [--voice-instruction text]}"
TASK_ID="${2:?Usage: require-voice-to-board-gate.sh <grok|dot|astra|chatgpt> <TASK_ID|NEW> [--voice-instruction text]}"
shift 2
INSTR="${VOICE_INSTRUCTION:-}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --voice-instruction) INSTR="${2:-}"; shift 2 || shift ;;
    --voice-instruction=*) INSTR="${1#*=}"; shift ;;
    *) shift ;;
  esac
done
VOICE_LOG="/workspace/notes/voice-instruction-log.md"
block() { echo "BLOCKED [voice-to-board-gate]: $*" >&2; exit 43; }
is_logged() { [[ -f "$VOICE_LOG" ]] && grep -qF -- "**$1**" "$VOICE_LOG"; }

if [[ -n "${INSTR// /}" ]]; then
  if [[ "$TASK_ID" != "NEW" && "$TASK_ID" != "AUTO" ]] && is_logged "$TASK_ID"; then
    echo "VOICE_GATE_PASSED: $TASK_ID already logged in $VOICE_LOG (instruction not re-logged)" >&2
    echo "VOICE_GATE_TASK_ID=$TASK_ID"; exit 0
  fi
  [[ -x /workspace/bin/voice-to-chief-task.sh ]] || block "/workspace/bin/voice-to-chief-task.sh is missing or not executable; claim refused."
  OUT="$(/workspace/bin/voice-to-chief-task.sh grok "$INSTR" 2>&1)"; RC=$?
  if [[ $RC -ne 0 ]]; then
    echo "$OUT" | tail -5 >&2
    block "Logging the verbal instruction failed (voice-to-chief-task.sh exit $RC). Claim refused for $TASK_ID."
  fi
  NEW_ID="$(echo "$OUT" | sed -n 's/^CREATED=//p' | tail -1)"
  [[ -n "$NEW_ID" ]] || block "voice-to-chief-task.sh did not report a created task id. Claim refused."
  is_logged "$NEW_ID" || block "Task $NEW_ID was created but is missing from $VOICE_LOG. Claim refused."
  echo "VOICE_GATE_PASSED: verbal instruction logged as $NEW_ID on the Chief of Grok board and in $VOICE_LOG" >&2
  if [[ "$TASK_ID" != "NEW" && "$TASK_ID" != "AUTO" && "$TASK_ID" != "$NEW_ID" ]]; then
    echo "VOICE_GATE_NOTE: requested task $TASK_ID was not logged; the claim proceeds on the newly logged task $NEW_ID" >&2
  fi
  echo "VOICE_GATE_TASK_ID=$NEW_ID"; exit 0
fi

if [[ "$TASK_ID" == "NEW" || "$TASK_ID" == "AUTO" ]]; then
  block "TASK_ID '$TASK_ID' needs a VOICE_INSTRUCTION (or --voice-instruction) to create and log the task before claiming."
fi
is_logged "$TASK_ID" || block "Task $TASK_ID is not logged in $VOICE_LOG. Run /workspace/bin/voice-to-chief-task.sh or pass VOICE_INSTRUCTION before claiming."
echo "VOICE_GATE_PASSED: $TASK_ID is logged in $VOICE_LOG" >&2
echo "VOICE_GATE_TASK_ID=$TASK_ID"
