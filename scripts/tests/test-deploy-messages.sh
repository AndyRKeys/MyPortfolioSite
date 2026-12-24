#!/usr/bin/env bash
# test-deploy-messages.sh — deploy steps must warn only when something is wrong (#610)
#
# Runs the real wait_for_health and apply_schema with real PostgreSQL. curl,
# `docker compose` and the logging helpers are stubs.
#
# Usage:  bash scripts/tests/test-deploy-messages.sh   (needs: see lib-postgres.sh)

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=scripts/tests/lib-postgres.sh
source "$ROOT/scripts/tests/lib-postgres.sh"

# ── Stubs
export SCHEMA="$ROOT/backend/db/schema.sql" LOG_FILE="$WORK/deploy.log" CURL_ARGS="$WORK/curl-args"
curl() { echo "$*" > "$CURL_ARGS"; }
# Real psql, with the container's environment options and schema path applied
dc() {
  shift 2                              # exec -T
  while [ "$1" = -e ]; do export "${2?}"; shift 2; done
  shift 2                              # postgres psql
  "$PG_BIN/psql" "${@//\/docker-entrypoint-initdb.d\/01-schema.sql/$SCHEMA}"
}
dinfo() { echo "INFO $*"; }; dok() { echo "OK $*"; }; dwarn() { echo "WARN $*"; }; dfail() { echo "FAIL $*"; }
dstatus() { echo "STATUS $*"; }; dsection() { :; }
export -f curl dc dinfo dok dwarn dfail dstatus dsection

# OUT is used in the strings passed to assert, which shellcheck can't see
# shellcheck disable=SC2034
run() { OUT=$(bash -c 'set -euo pipefail; source "$1"; shift; "$@"' _ "$ROOT/scripts/deploy/$1" "${@:2}" 2>&1); }

echo "── health check"
export HEALTH_URL=https://example.test/api/health
HEALTH_INSECURE=0 HEALTH_RESOLVE=example.test:443:127.0.0.1 run deploy-lib-health.sh wait_for_health backend
assert "prod: certificate is verified, and nothing claims otherwise" '[[ "$OUT" == *"OK Primary"* ]] && [[ "$OUT" != *"verification"* ]] && [[ "$(cat "$CURL_ARGS")" != *--insecure* ]]'
HEALTH_INSECURE=1 run deploy-lib-health.sh wait_for_health backend
assert "dev: says verification is off as information, not a warning" '[[ "$OUT" == *"INFO SSL verification disabled"* ]] && [[ "$OUT" != *WARN* ]] && [[ "$(cat "$CURL_ARGS")" == *--insecure* ]]'

echo "── applying the schema"
export DB_USER=postgres DB_NAME=portfolio_test
sql postgres "CREATE DATABASE portfolio_test"
run deploy-lib-docker.sh apply_schema
: > "$LOG_FILE"; run deploy-lib-docker.sh apply_schema
assert "second run succeeds without 'already exists' notices" '[[ "$OUT" == *"STATUS schema status=ok"*"OK Schema applied"* ]] && [[ "$OUT" != *WARN* ]] && ! grep -q NOTICE "$LOG_FILE"'
assert "the schema really was applied" '[ "$(sql portfolio_test "SELECT count(*) FROM posts")" = 0 ]'
SCHEMA="$WORK/bad.sql"; echo "DO \$\$ BEGIN RAISE WARNING 'careful'; END \$\$; SELECT nope; CREATE TABLE after_error (id int);" > "$SCHEMA"; : > "$LOG_FILE"
run deploy-lib-docker.sh apply_schema
assert "warnings and errors still reach the log" 'grep -q "WARNING:  careful" "$LOG_FILE" && grep -q "ERROR:  column \"nope\"" "$LOG_FILE"'
assert "a failed statement warns with the error, and never says applied" '[[ "$OUT" == *"STATUS schema status=warn"*"WARN "*"column \"nope\" does not exist"* ]] && [[ "$OUT" != *"OK Schema"* ]]'
assert "statements after the failed one still run" '[ "$(sql portfolio_test "SELECT count(*) FROM after_error")" = 0 ]'
DB_NAME=missing run deploy-lib-docker.sh apply_schema
assert "can't connect: warns with the reason" '[[ "$OUT" == *"WARN "*"database \"missing\" does not exist"* ]] && [[ "$OUT" != *"OK Schema"* ]]'

echo "── AI lab queue dir (#642)"
H=$(mktemp -d); mkdir -p "$H/pre"
HOME="$H" run deploy-lib-docker.sh ensure_ai_lab_queue_dir
assert "missing dir is created, owned by the user, no warning" '[ -d "$H/ai-lab-queue" ] && [[ "$OUT" == *"STATUS ai-lab-queue created dir=$H/ai-lab-queue"* ]] && [[ "$OUT" != *WARN* ]]'
HOME="$H" run deploy-lib-docker.sh ensure_ai_lab_queue_dir
assert "existing dir is reported as exists" '[[ "$OUT" == *"STATUS ai-lab-queue exists dir=$H/ai-lab-queue"* ]]'
rm -rf "$H"

echo
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
