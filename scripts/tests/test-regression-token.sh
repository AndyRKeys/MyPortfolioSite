#!/usr/bin/env bash
# test-regression-token.sh — how test-regression.sh gets and uses its token (#615)
#
# Runs the real test-regression.sh with `docker` and `curl` stubbed: nothing
# is deployed and no server is contacted. The stub curl answers the auth
# checks the way the backend does (test-runner token: posts/travel allowed,
# everything else 403; off on prod) and 000 for everything else, so only the
# auth lines are asserted.
#
# Usage:  bash scripts/tests/test-regression-token.sh   (needs bash, grep, sed)

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
PASS=0; FAIL=0
pass() { PASS=$((PASS+1)); echo "  ✅ $1"; }
fail() { FAIL=$((FAIL+1)); echo "  ❌ $1"; }
assert() { if eval "$2"; then pass "$1"; else fail "$1  [$2]"; fi; }

export DOCKER_LOG="$WORK/docker.log" CURL_LOG="$WORK/curl.log"
FAKE_TOKEN="eyJfake.test-runner.token"
export FAKE_TOKEN

# MINT_MODE: enabled | disabled | fail
docker() {
  printf '%s\n' "$*" >> "$DOCKER_LOG"
  case "$*" in
    *mint-test-token.js*)
      case "$MINT_MODE" in
        enabled)  echo "[mint-test-token] minted scope=test-runner ttl=1800s enabled=true" >&2; printf 'enabled=true\n%s\n' "$FAKE_TOKEN" ;;
        disabled) echo "[mint-test-token] minted scope=test-runner ttl=1800s enabled=false" >&2; printf 'enabled=false\n%s\n' "$FAKE_TOKEN" ;;
        fail)     echo "[mint-test-token] FAILED — SERVICE_JWT_SECRET is missing: cannot mint a test-runner token" >&2; return 2 ;;
      esac ;;
    *"printenv SERVICE_KEY"*) echo "fake-service-key" ;;
    *) return 0 ;;
  esac
}

curl() {
  local out="" method="GET" url="" auth="" prev=""
  for a in "$@"; do
    case "$prev" in
      -o) out="$a" ;;
      -X) method="$a" ;;
      # Literal header, or -H @file as test-regression.sh sends secrets (#690)
      -H) local h="$a"
          [[ "$a" == @* ]] && h=$(< "${a#@}")
          [[ "$h" == Authorization:* ]] && auth="${h#Authorization: Bearer }" ;;
    esac
    prev="$a"
    [[ "$a" == http* ]] && url="$a"
  done
  local path="${url#https://site.test}"; path="${path%%\?*}"
  printf '%s %s auth=%s\n' "$method" "$path" "${auth:-none}" >> "$CURL_LOG"
  local status=000 body=""
  if [ "$auth" = "$FAKE_TOKEN" ]; then
    if [ "$MINT_MODE" = "disabled" ]; then
      status=403; body='{"error":"Service token not enabled in this environment"}'
    else
      case "$method $path" in
        "POST /api/posts"|"POST /api/travel") status=400; body='{"error":"Validation failed"}' ;;
        *) status=403; body='{"error":"Invalid service token scope"}' ;;
      esac
    fi
  elif [ -n "$auth" ]; then
    status=401
  fi
  [ -n "$out" ] && printf '%s' "$body" > "$out"
  printf '%s' "$status"
}
export -f docker curl

run() {
  : > "$DOCKER_LOG"; : > "$CURL_LOG"
  OUT=$(MINT_MODE="$1" bash "$ROOT/scripts/tests/test-regression.sh" \
    --base-url https://site.test --compose-file c.yml --service backend "${@:2}" 2>&1)
}

echo "── the token is minted in the backend container, never signed with JWT_SECRET"
assert "the script has no jwt.sign and no JWT_SECRET use" \
  '! grep -qE "jwt\.sign|process\.env\.JWT_SECRET|printenv JWT_SECRET" "$ROOT/scripts/tests/test-regression.sh"'

echo "── enabled (dev)"
MINT_MODE=enabled; export MINT_MODE
run enabled
assert "runs node scripts/mint-test-token.js in the backend service" \
  'grep -qx "compose -f c.yml exec -T backend node scripts/mint-test-token.js" "$DOCKER_LOG"'
assert "the auth checks send the minted token and pass" \
  '[[ "$OUT" == *"[PASS]"*"POST /api/posts missing title returns 400"* ]] && [[ "$OUT" == *"[PASS]"*"POST /api/travel missing title returns 400"* ]] && grep -q "POST /api/posts auth=$FAKE_TOKEN" "$CURL_LOG"'
assert "checks the token is refused (403) on stats, deploy and passkeys" \
  '[[ "$OUT" == *"[PASS]"*"GET /api/stats/visits with the test-runner token returns 403"* ]] && [[ "$OUT" == *"[PASS]"*"GET /api/deploy/status with the test-runner token returns 403"* ]] && [[ "$OUT" == *"[PASS]"*"GET /api/auth/passkeys with the test-runner token returns 403"* ]]'
assert "does not run the off-site refusal check" '[[ "$OUT" != *"refused where they are off"* ]]'
assert "never prints the token" '[[ "$OUT" != *"$FAKE_TOKEN"* ]]'

echo "── disabled (prod default)"
MINT_MODE=disabled; export MINT_MODE
run disabled
assert "says test-runner tokens are off, and skips the auth checks" \
  '[[ "$OUT" == *"test-runner tokens are off on this site"* ]] && [[ "$OUT" == *"[SKIP]"*"POST /api/posts missing title returns 400"*"test-runner tokens off on this site"* ]]'
assert "checks the backend refuses the token (403, not enabled)" \
  '[[ "$OUT" == *"[PASS]"*"POST /api/posts with a test-runner token is refused where they are off (403)"* ]]'
assert "the scope checks are skipped, not failed" \
  '[[ "$OUT" == *"[SKIP]"*"GET /api/stats/visits with the test-runner token returns 403"* ]] && ! printf "%s\n" "$OUT" | grep -q "FAIL.*test-runner token"'

echo "── mint fails (no SERVICE_JWT_SECRET, or an older image)"
MINT_MODE=fail; export MINT_MODE
run fail
assert "warns with the mint script's reason and skips the auth checks" \
  '[[ "$OUT" == *"Could not mint a test-runner token"*"SERVICE_JWT_SECRET is missing"* ]] && [[ "$OUT" == *"[SKIP]"*"POST /api/posts missing title returns 400"*"no token"* ]]'
assert "sends no Authorization header at all" '! grep -q "auth=eyJ" "$CURL_LOG"'

echo "── --token given"
MINT_MODE=enabled; export MINT_MODE
run enabled --token "$FAKE_TOKEN"
assert "does not mint, runs the auth checks with the given token, skips the scope checks" \
  '! grep -q mint-test-token "$DOCKER_LOG" && [[ "$OUT" == *"[PASS]"*"POST /api/posts missing title returns 400"* ]] && [[ "$OUT" == *"[SKIP]"*"GET /api/deploy/status with the test-runner token returns 403"* ]]'

echo
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
