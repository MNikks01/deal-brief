#!/usr/bin/env bash
# Smoke test a deployed stack: health, readiness, and (with an API key) that the key works. With the address of the
# bundled stand-in for Google and HubSpot, also the main flow: connect both, get a brief for every open deal, take a new
# email and a call note into a brief, and mark a step done.
# Usage: scripts/smoke.sh <base-url> [api-key] [fake-sources-url]
set -euo pipefail
BASE="${1:?usage: smoke.sh <base-url> [api-key] [fake-sources-url]}"
KEY="${2:-}"
FAKE="${3:-}"
fail() { echo "SMOKE FAIL: $*" >&2; exit 1; }
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

[ "$(status "$BASE/healthz")" = 200 ] || fail "healthz"
[ "$(status "$BASE/readyz")" = 200 ] || fail "readyz"
[ "$(status "$BASE/v1/deals")" = 401 ] || fail "deals were served without a key"

if [ -n "$KEY" ]; then
  AUTH=(-H "authorization: Bearer $KEY" -H "content-type: application/json")
  send() { curl -sf -X "$1" "$BASE$2" "${AUTH[@]}" "${@:4}" -d "$3"; }
  get() { curl -sf "$BASE$1" "${AUTH[@]}"; }
  wait_for() { for _ in $(seq 1 60); do get "$1" | grep -Eq "$2" && return 0; sleep 1; done; fail "$3: $(get "$1" | head -c 2000)"; }
  get /v1/deals | grep -q '"total":' || fail "deal list"

  if [ -n "$FAKE" ]; then
    TAG="$RANDOM$RANDOM"
    send PUT /v1/connections/hubspot '{"token":"demo-hubspot-token"}' >/dev/null || fail "connect HubSpot"
    send PUT /v1/connections/gmail '{"refreshToken":"demo-maya-token"}' >/dev/null || fail "connect Gmail"
    [ "$(status -X PUT "$BASE/v1/connections/gmail" "${AUTH[@]}" -d '{"refreshToken":"not-a-real-token"}')" = 400 ] || fail "a bad credential was saved"
    wait_for /v1/deals '"total":5' "deals not synced"
    ID=$(get /v1/deals | grep -o '"id":[0-9]*,"name":"Harborline[^"]*"' | grep -o '[0-9]*' | head -1)
    [ -n "$ID" ] || fail "the Harborline deal is missing"
    wait_for "/v1/deals/$ID" 'security team needs the SOC 2' "past mail not read"
    get "/v1/deals/$ID" | grep -q payslip && fail "mail about no deal was stored"

    curl -sf -X POST "$FAKE/demo/mail" -H "content-type: application/json" \
      -d "{\"from\":\"Priya Rao <priya.rao@harborline.example>\",\"to\":\"maya@northpeak.example\",\"subject\":\"Smoke\",\"text\":\"Can you send the price for order $TAG?\"}" >/dev/null || fail "fake mail"
    wait_for "/v1/deals/$ID" "\"steps\":\[[^]]*price for order $TAG" "a new email did not reach the brief"

    NOTE="{\"title\":\"Smoke call\",\"body\":\"Next step: call the CFO about $TAG\"}"
    N1=$(send POST "/v1/deals/$ID/notes" "$NOTE" -H "idempotency-key: smoke-note-$TAG") || fail "add note"
    [ "$(send POST "/v1/deals/$ID/notes" "$NOTE" -H "idempotency-key: smoke-note-$TAG")" = "$N1" ] || fail "idempotent retry added a second note"
    wait_for "/v1/deals/$ID" "\"steps\":\[[^]]*call the CFO about $TAG" "a call note did not reach the brief"
    SOURCE="n$(echo "$N1" | grep -o '[0-9]*')"
    send PUT "/v1/deals/$ID/decisions" "{\"item\":\"step\",\"source\":\"$SOURCE\",\"quote\":\"Next step: call the CFO about $TAG\",\"done\":true}" || fail "mark done"
    get "/v1/deals/$ID" | grep -q "\"source\":\"$SOURCE\"[^}]*\"done\":true" || fail "the step is not marked done"
  fi
fi
echo "smoke ok: $BASE"
