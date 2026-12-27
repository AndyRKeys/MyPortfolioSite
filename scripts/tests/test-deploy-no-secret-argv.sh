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
# Three checks:
#   1. Static: no scripts/deploy/*.sh passes -e/--env NAME (with or without
#      =value) where NAME looks like a secret (SECRET|TOKEN|PASS|KEY).
#   2. Behaviour: the real check_admin_e2e_csp / check_admin_e2e run with a
#      stub `docker` that records its arguments; a sentinel JWT_SECRET must not
#      appear in them, and the tests must still run in the backend service.
#   3. Behaviour (#690): the real scripts/tests/test-regression.sh runs with
#      every command it starts logged; a sentinel SERVICE_KEY and test-runner
#      token must appear in no process's arguments, yet still reach curl
#      (through -H @file) on the same requests as before.
#   4. Behaviour (#549): the real send_deploy_report_push (deploy-lib-report.sh)
#      runs with a stub `docker`; sentinel VAPID_PRIVATE_KEY, JWT_SECRET and
#      DB_PASSWORD values must be in no docker argument, and the push must still
#      run in the backend service with the report on stdin.
#
# Usage:  bash scripts/tests/test-deploy-no-secret-argv.sh   (needs bash, grep, coreutils)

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

echo "── behaviour: the regression run keeps SERVICE_KEY and the test-runner token off every command line (#690)"
# The real test-regression.sh runs with a PATH that holds only wrappers: each
# logs its arguments, then runs the real command. `docker` and `curl` are
# stubs. A command the script runs that is not wrapped fails with "command not
# found", which is asserted below, so no process escapes the argument log.
SKEY_SENTINEL="sentinel-service-key-$$-do-not-leak-ABCDEF"
TOKEN_SENTINEL="eyJsentinel.test-runner-token-$$.do-not-leak"
WRAP="$WORK/bin"; ARGV_LOG="$WORK/argv.log"; CURL_REQ="$WORK/curl-requests.log"
mkdir -p "$WRAP"
REAL_BASH=$(command -v bash)
REAL_PATH="$PATH"
for cmd in grep tail cut tr head cat mktemp rm rmdir date seq dirname basename sed wc chmod mkdir stat tee sleep env ls touch id; do
  real=$(PATH=/usr/local/bin:/usr/bin:/bin command -v "$cmd" || true)
  [ -n "$real" ] || continue
  printf '#!%s\nprintf "%%s " %q "$@" >> "$ARGV_LOG"; printf "\\n" >> "$ARGV_LOG"\nexec %q "$@"\n' \
    "$REAL_BASH" "$cmd" "$real" > "$WRAP/$cmd"
  chmod +x "$WRAP/$cmd"
done
# The stubs log their own arguments, then use the real PATH for their helpers
# (stat, dirname), so those helpers don't land in the log.
{
  printf '#!%s\nPATH=%q\n' "$REAL_BASH" "$REAL_PATH"
  cat <<'STUB'
printf '%s ' docker "$@" >> "$ARGV_LOG"; printf '\n' >> "$ARGV_LOG"
case "$*" in
  *mint-test-token.js*)     printf 'enabled=%s\n%s\n' "$MINT_ENABLED" "$TOKEN_SENTINEL" ;;
  *"printenv SERVICE_KEY"*) printf '%s\n' "$SKEY_SENTINEL" ;;
  *" ps -q "*)              echo cid123 ;;
  inspect*)                 echo 172.20.0.1 ;;
esac
exit 0
STUB
} > "$WRAP/docker"
{
  printf '#!%s\nPATH=%q\n' "$REAL_BASH" "$REAL_PATH"
  cat <<'STUB'
printf '%s ' curl "$@" >> "$ARGV_LOG"; printf '\n' >> "$ARGV_LOG"
out=""; method=GET; url=""; prev=""; headers=()
for a in "$@"; do
  case "$prev" in
    -o) out="$a" ;;
    -X) method="$a" ;;
    -H) if [[ "$a" == @* ]]; then
          f="${a#@}"
          printf 'HFILE %s dir=%s file=%s\n' "$f" "$(stat -c %a "$(dirname "$f")")" "$(stat -c %a "$f")" >> "$CURL_REQ"
          while IFS= read -r line || [ -n "$line" ]; do headers+=("$line"); done < "$f"
        else
          headers+=("$a")
        fi ;;
  esac
  prev="$a"
  [[ "$a" == http* ]] && url="$a"
done
skey=no; auth=none
for h in "${headers[@]}"; do
  [ "$h" = "X-Service-Key: $SKEY_SENTINEL" ] && skey=yes
  [ "$h" = "Authorization: Bearer $TOKEN_SENTINEL" ] && auth=token
done
printf 'REQ %s %s skey=%s auth=%s\n' "$method" "${url#https://site.test}" "$skey" "$auth" >> "$CURL_REQ"
[ -n "$out" ] && : > "$out"
printf '000'
STUB
} > "$WRAP/curl"
chmod +x "$WRAP/docker" "$WRAP/curl"
export ARGV_LOG CURL_REQ SKEY_SENTINEL TOKEN_SENTINEL

run_regression() {
  : > "$ARGV_LOG"; : > "$CURL_REQ"
  OUT=$(cd "$WORK" && MINT_ENABLED="$1" PATH="$WRAP" "$REAL_BASH" "$ROOT/scripts/tests/test-regression.sh" \
    --base-url https://site.test --compose-file c.yml --service backend 2>&1)
}
header_files_cleaned() {
  local tag f dir file n=0
  while read -r tag f dir file; do
    [ "$tag" = HFILE ] || continue
    n=$((n + 1))
    [ "$dir $file" = "dir=700 file=600" ] || return 1
    [ -e "$f" ] && return 1        # file removed
    [ -e "${f%/*}" ] && return 1   # and its folder
  done < "$CURL_REQ"
  [ "$n" -gt 0 ]
}
leak_checks() {
  local label="$1"
  assert "$label: every command the script ran was wrapped (no \"command not found\")" \
    '[[ "$OUT" != *"command not found"* ]]'
  assert "$label: SERVICE_KEY is in no process's arguments" '! grep -qF "$SKEY_SENTINEL" "$ARGV_LOG"'
  assert "$label: the test-runner token is in no process's arguments" '! grep -qF "$TOKEN_SENTINEL" "$ARGV_LOG"'
  assert "$label: neither secret is printed" '[[ "$OUT" != *"$SKEY_SENTINEL"* ]] && [[ "$OUT" != *"$TOKEN_SENTINEL"* ]]'
  assert "$label: curl reads the secret headers from 0600 files in a 0700 folder, removed after the run" \
    'header_files_cleaned'
  assert "$label: the 4 rate-limit contact requests carry no service key; the 2 baseline ones do" \
    '[ "$(grep -c "^REQ POST /api/contact skey=no" "$CURL_REQ")" -eq 4 ] && [ "$(grep -c "^REQ POST /api/contact skey=yes" "$CURL_REQ")" -eq 2 ]'
}

run_regression true
leak_checks "dev (tokens on)"
assert "dev (tokens on): the 6 auth and scope checks send the minted token" \
  '[ "$(grep -c "^REQ .* auth=token$" "$CURL_REQ")" -eq 6 ]'
assert "dev (tokens on): test count with the #549 and #717 checks (52)" '[[ "$OUT" == *"[regression] status="*" total=52 "* ]]'

run_regression false
leak_checks "prod (tokens off)"
assert "prod (tokens off): the refusal check sends the minted token" \
  '[ "$(grep -c "^REQ POST /api/posts skey=no auth=token$" "$CURL_REQ")" -eq 1 ]'
assert "prod (tokens off): test count with the #549 and #717 checks (53)" '[[ "$OUT" == *"[regression] status="*" total=53 "* ]]'

echo "── behaviour: the deploy push keeps every secret off the command line (#549)"
PUSH_ARGS="$WORK/push-args"; PUSH_STDIN="$WORK/push-stdin"; : > "$PUSH_ARGS"
PUSH_OUT=$(env -i PATH="$PATH" HOME="$WORK" PUSH_ARGS="$PUSH_ARGS" PUSH_STDIN="$PUSH_STDIN" \
  VAPID_PRIVATE_KEY="sentinel-vapid-$$-do-not-leak" JWT_SECRET="sentinel-jwt-$$-do-not-leak" DB_PASSWORD="sentinel-db-$$-do-not-leak" \
  LOG_FILE="$WORK/push.log" COMPOSE_FILE=docker-compose.yml BACKEND_SERVICE=backend DEPLOY_ENV=dev BRANCH=dev REPO_DIR="$WORK" \
  bash -c '
    set -euo pipefail
    : > "$LOG_FILE"
    source "$1"
    docker() {
      printf "%s\n" "$*" >> "$PUSH_ARGS"
      case "$*" in
        *" ps -q "*) echo cid123 ;;
        *send-deploy-push.js*) cat > "$PUSH_STDIN"; echo "[deploy-report-push] status=sent reason=sent devices=1" ;;
      esac
    }
    timeout() { shift; "$@"; }
    send_deploy_report_push COMPLETE
    cat "$LOG_FILE"' _ "$ROOT/scripts/deploy/deploy-lib.sh" 2>&1)
assert "the push ran (status sent)" '[[ "$PUSH_OUT" == *"[deploy:report-push]"*"status=sent"* ]]'
assert "it ran node scripts/send-deploy-push.js in the backend service" \
  'grep -qE "exec -T backend node scripts/send-deploy-push.js$" "$PUSH_ARGS"'
assert "the report went in on stdin" 'grep -q "^DEPLOY-REPORT v1$" "$PUSH_STDIN"'
assert "no secret value in any docker argument" '! grep -qE "sentinel-(vapid|jwt|db)-" "$PUSH_ARGS"'
assert "no -e / --env at all on the push call" '! grep -E "send-deploy-push" "$PUSH_ARGS" | grep -qE -- "(^| )(-e|--env)( |=)"'

echo
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
