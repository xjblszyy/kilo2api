#!/usr/bin/env bash
# Send one plain prompt straight to the Kilo runtime and print the session's events.
# Usage: scripts/probe-runtime.sh [model] [text] [seconds]
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; . ./.env; set +a

MODEL="${1:-gpt-6.1-terra}"
TEXT="${2:-Reply with exactly: OK}"
WAIT="${3:-20}"
BASE="http://127.0.0.1:4096"
AUTH="kilo:$KILO_SERVER_PASSWORD"
OUT="$(mktemp)"

curl -sN -u "$AUTH" "$BASE/event" >"$OUT" &
EVENTS=$!
trap 'kill $EVENTS 2>/dev/null; rm -f "$OUT"' EXIT
sleep 1

SID=$(curl -s -u "$AUTH" -H 'content-type: application/json' "$BASE/session" \
  -d '{"title":"probe","permission":[{"permission":"*","pattern":"*","action":"deny"}]}' |
  python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')
BODY=$(python3 -c 'import json,sys; print(json.dumps({"model":{"providerID":"openai","modelID":sys.argv[1]},"parts":[{"type":"text","text":sys.argv[2]}]}))' "$MODEL" "$TEXT")
curl -s -u "$AUTH" -H 'content-type: application/json' "$BASE/session/$SID/prompt_async" -d "$BODY"
sleep "$WAIT"
curl -s -u "$AUTH" -X POST "$BASE/session/$SID/abort" >/dev/null

python3 - "$OUT" "$SID" <<'PY'
import json, sys
skip = {"sync", "server.heartbeat", "session.updated", "session.created", "server.connected"}
for line in open(sys.argv[1]):
    if not line.startswith("data:"): continue
    e = json.loads(line[5:])
    if e.get("type") in skip or e.get("properties", {}).get("sessionID") not in (None, sys.argv[2]): continue
    print(e["type"], json.dumps(e.get("properties", {}), ensure_ascii=False)[:500])
PY
