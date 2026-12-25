#!/usr/bin/env bash
# test-deploy-no-secret-argv.sh — no deploy script puts a secret's value on a command line (#681)
#
# A value passed as an argument (e.g. `docker compose exec -e JWT_SECRET=$JWT_SECRET`)
# is readable by any process on the host through `ps` or /proc/<pid>/cmdline
# for as long as the command runs. The backend container already holds its
# secrets, and an exec'd process inherits them, so no deploy step needs to pass
# one. `-e NAME` with no value is refused too: it copies the caller's value, or
# an empty string when the caller has none, over the container's own.
#
# Two checks:
#   1. Static: no scripts/deploy/*.sh passes -e/--env NAME (with or without
#      =value) where NAME looks like a secret (SECRET|TOKEN|PASS|KEY).
#   2. Behaviour: the real check_admin_e2e_csp / check_admin_e2e run with a
#      stub `docker` that records its arguments; a sentinel JWT_SECRET must not
#      appear in them, and the tests must still run in the backend service.
#
# Usage:  bash scripts/tests/test-deploy-no-secret-argv.sh   (needs bash, grep)

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
PASS=0; FAIL=0
pass() { PASS=$((PASS+1)); echo "  ✅ $1"; }
fail() { FAIL=$((FAIL+1)); echo "  ❌ $1"; }
assert() { if eval "$2"; then pass "$1"; else fail "$1  [$2]"; fi; }

SECRET_NAME='[A-Za-z0-9_]*(SECRET|TOKEN|PASS|KEY)[A-Za-z0-9_]*'

echo "── static: no secret passed with -e / --env in scripts/deploy/*.sh"
# Matches -e NAME, -e NAME=…, -e "NAME…", --env NAME, --env=NAME (quoted or not);
# comment lines are skipped.
HITS=$(grep -nHE -- "(^|[[:space:]])(-e|--env)([[:space:]]+|=)[\"']?${SECRET_NAME}([=\"'[:space:]]|$)" \
  "$ROOT"/scripts/deploy/*.sh | grep -vE '^[^:]+:[0-9]+:[[:space:]]*#' || true)
if [ -z "$HITS" ]; then
  pass "no deploy script passes a secret with -e/--env"
else
  fail "deploy scripts pass a secret with -e/--env:"
  printf '%s\n' "$HITS" | sed "s|^$ROOT/|      |"
fi

# The scan itself must catch the pattern this test exists for
SAMPLE="$WORK/sample.sh"
printf '%s\n' '  _run_browser_test "x" "x" -e "JWT_SECRET=${JWT_SECRET:-}" || true' > "$SAMPLE"
printf '%s\n' '  dc exec -T -e SERVICE_KEY backend true' >> "$SAMPLE"
printf '%s\n' '  dc exec -T --env=DB_PASSWORD=$DB_PASSWORD backend true' >> "$SAMPLE"
printf '%s\n' '  dc exec -T -e NODE_ENV=test backend true' >> "$SAMPLE"
N=$(grep -cE -- "(^|[[:space:]])(-e|--env)([[:space:]]+|=)[\"']?${SECRET_NAME}([=\"'[:space:]]|$)" "$SAMPLE")
assert "the scan catches -e \"NAME=…\", -e NAME and --env=NAME=… but not -e NODE_ENV=…" '[ "$N" -eq 3 ]'

echo "── behaviour: admin browser tests keep JWT_SECRET off the command line"
SENTINEL="sentinel-jwt-secret-$$-do-not-leak-0123456789"
DOCKER_ARGS="$WORK/docker-args"
: > "$DOCKER_ARGS"
run_check() {
  OUT=$(bash -c '
    set -euo pipefail
    dinfo() { :; }; dok() { :; }; dwarn() { :; }; dfail() { :; }; dsection() { :; }
    dstatus() { echo "STATUS $*"; }; ddie() { echo "DIE $*"; exit 1; }; _do_rollback() { echo "ROLLBACK $*"; }
    _kv_num() { echo 0; }; _kv_str() { echo "?"; }
    docker() { printf "%s\n" "$*" >> "$DOCKER_ARGS"; echo "[admin-e2e] smoke=1/1 interactions=1/1"; echo "[admin-e2e-csp] interactions=1 violations=0"; }
    dc() { docker compose -f "$COMPOSE_FILE" "$@"; }
    source "$1"; shift; "$@"' _ "$ROOT/scripts/deploy/deploy-lib-tests.sh" "$@" 2>&1)
}
export DOCKER_ARGS LOG_FILE="$WORK/deploy.log" COMPOSE_FILE=docker-compose.yml BACKEND_SERVICE=backend NGINX_URL=http://nginx
export JWT_SECRET="$SENTINEL"
run_check check_admin_e2e_csp
assert "check_admin_e2e_csp still runs (status ok)" '[[ "$OUT" == *"STATUS admin-e2e-csp"*"status=ok"* ]]'
run_check check_admin_e2e
assert "check_admin_e2e still runs (status ok)" '[[ "$OUT" == *"STATUS admin-e2e"*"status=ok"* ]]'
assert "both ran npm in the backend service" \
  '[ "$(grep -c "exec -T .*backend npm run test:admin-e2e" "$DOCKER_ARGS")" -eq 2 ]'
assert "the JWT_SECRET value is in no docker argument" '! grep -qF "$SENTINEL" "$DOCKER_ARGS"'
assert "no -e JWT_SECRET (a bare name overwrites the container value with the caller's)" \
  '! grep -qE -- "(-e|--env)[ =]JWT_SECRET" "$DOCKER_ARGS"'

echo
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
