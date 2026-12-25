#!/usr/bin/env bash
# test-deploy-seed.sh — seeding dev from the deploy (--seed), and seeding without duplicates;
# also the public pages check's status line (#672), the other deploy-lib-tests.sh step that needs only bash
#
# Runs the real deploy.sh argument checks, run_dev_seed, seed-dev-data.sh and
# check_public_page_js. `docker compose` is a stub: nothing is deployed and no
# server is contacted.
#
# Usage:  bash scripts/tests/test-deploy-seed.sh   (needs bash, sed, grep)

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
PASS=0; FAIL=0
pass() { PASS=$((PASS+1)); echo "  ✅ $1"; }
fail() { FAIL=$((FAIL+1)); echo "  ❌ $1"; }
assert() { if eval "$2"; then pass "$1"; else fail "$1  [$2]"; fi; }

echo "── deploy.sh --seed"
# HOME is empty, so if the refusal were missing the deploy would find no repo and stop anyway
OUT=$(HOME="$WORK" bash "$ROOT/scripts/deploy/deploy.sh" --env prod --seed 2>&1); RC=$?
assert "prod refuses --seed before doing anything" '[ "$RC" -eq 1 ] && [[ "$OUT" == *"--seed is for dev only"* ]] && [[ "$OUT" != *"[deploy:"* ]]'
OUT=$(HOME="$WORK" bash "$ROOT/scripts/deploy/deploy.sh" --env dev --sede 2>&1); RC=$?
assert "an unknown option is refused, not ignored" '[ "$RC" -eq 1 ] && [[ "$OUT" == *"Unknown option: --sede"* ]]'

echo "── run_dev_seed"
export LOG_FILE="$WORK/deploy.log" REPO_DIR="$WORK/repo"
mkdir -p "$REPO_DIR/scripts/dev"
dinfo() { echo "INFO $*"; }; dok() { echo "OK $*"; }; dwarn() { echo "WARN $*"; }; dfail() { echo "FAIL $*"; }
dstatus() { echo "STATUS $*"; }; dsection() { :; }
export -f dinfo dok dwarn dfail dstatus dsection
fake_seed() { printf '%s\n' "$1" > "$REPO_DIR/scripts/dev/seed-dev-data.sh"; }
run() { OUT=$(bash -c 'set -euo pipefail; source "$1"; shift; "$@"; echo "SEED_RC=$SEED_RC"' _ "$ROOT/scripts/deploy/deploy-lib-tests.sh" "$@" 2>&1); }

fake_seed 'echo "  Seeded : 3 items"; echo "  Skipped: 23 items"; echo "[seed:workspace] added=0 skipped=14 failed=0"; echo "[seed:workspace] check=ok wrong=0 due_now=6"; pwd > "$LOG_FILE.cwd"'
: > "$LOG_FILE"; run run_dev_seed
assert "a good run reports ok with its counts" '[[ "$OUT" == *"STATUS seed status=ok added=3 skipped=23 workspace=ok"* ]] && [[ "$OUT" == *"SEED_RC=0"* ]]'
assert "it runs from the repo, and its output goes to the deploy log" '[ "$(cat "$LOG_FILE.cwd")" = "$REPO_DIR" ] && grep -q "check=ok" "$LOG_FILE"'

fake_seed 'echo "  [FAIL] Blog: x (HTTP 500)"; echo "[seed:workspace] check=failed wrong=2 due_now=4"; exit 1'
: > "$LOG_FILE"; run run_dev_seed
assert "a failed run reports failed, shows why, and sets SEED_RC" '[[ "$OUT" == *"STATUS seed status=failed"* ]] && [[ "$OUT" == *"[FAIL] Blog: x (HTTP 500)"* ]] && [[ "$OUT" == *"SEED_RC=1"* ]]'

DEPLOY_ROLLED_BACK=1 run run_dev_seed
assert "after a rollback it doesn't seed, and says why" '[[ "$OUT" == *"STATUS seed status=skipped reason=rolled-back"* ]] && [[ "$OUT" == *"SEED_RC=0"* ]]'
REGRESSION_RC=1 run run_dev_seed
assert "after failed regression tests it doesn't seed" '[[ "$OUT" == *"STATUS seed status=skipped reason=regression-failed"* ]]'

echo "── seed-dev-data.sh runs the shared seeder in the backend container (#616)"
# What adding does (skip what's there, read back, is_sample) is tested on real
# PostgreSQL in backend/tests/db/devSeed.db.test.js. Here: the wrapper calls
# seed-dev.js in the right container, passes its lines through for
# run_dev_seed, and fails when it fails.
DOCKER_ARGS="$WORK/docker-args"
docker() {
  printf '%s\n' "$*" > "$DOCKER_ARGS"
  echo "  [OK]   Blog: x"; echo "  Seeded : 1 items"; echo "  Skipped: 45 items (already there)"
  echo "[seed:workspace] check=ok wrong=0 due_now=6"
  return "${DOCKER_RC:-0}"
}
export -f docker; export DOCKER_ARGS
seed() { OUT=$(cd "$WORK" && bash "$ROOT/scripts/dev/seed-dev-data.sh" 2>&1); RC=$?; }
rm -f "$WORK/.env"; seed
assert "runs node scripts/seed-dev.js in the backend service of docker-compose.yml" '[ "$(cat "$DOCKER_ARGS")" = "compose -f docker-compose.yml exec -T backend node scripts/seed-dev.js" ]'
assert "passes the seeder's lines through, exit 0" '[ "$RC" -eq 0 ] && [[ "$OUT" == *"Seeded : 1 items"* ]] && [[ "$OUT" == *"[seed:workspace] check=ok"* ]]'
printf 'COMPOSE_FILE=docker-compose.dev.yml\nBACKEND_SERVICE=api\n' > "$WORK/.env"; seed
assert "takes the compose file and service from .env" '[ "$(cat "$DOCKER_ARGS")" = "compose -f docker-compose.dev.yml exec -T api node scripts/seed-dev.js" ]'
COMPOSE_FILE=x.yml BACKEND_SVC=y seed
assert "explicit COMPOSE_FILE / BACKEND_SVC win over .env" '[ "$(cat "$DOCKER_ARGS")" = "compose -f x.yml exec -T y node scripts/seed-dev.js" ]'
rm -f "$WORK/.env"
DOCKER_RC=1 seed
assert "a failed seeder fails the script, and says so" '[ "$RC" -eq 1 ] && [[ "$OUT" == *"Seeding FAILED (exit 1)"* ]]'
cp "$ROOT/scripts/dev/seed-dev-data.sh" "$REPO_DIR/scripts/dev/seed-dev-data.sh"
DOCKER_RC=0; export DOCKER_RC
: > "$LOG_FILE"; run run_dev_seed
assert "run_dev_seed reads the real script's counts" '[[ "$OUT" == *"STATUS seed status=ok added=1 skipped=45 workspace=ok"* ]]'
unset DOCKER_RC

echo "── check_public_page_js: a timeout is not a JS error (#672)"
# dc is a stub that prints what Playwright would print and exits with PW_RC
eval "$(grep -E '^_kv_num\(\)' "$ROOT/scripts/deploy/deploy-lib.sh")"
dc() { printf '%b\n' "$PW_OUT"; return "${PW_RC:-0}"; }
export -f dc _kv_num
export NGINX_URL=http://nginx BACKEND_SERVICE=backend
pages() { OUT=$(bash -c 'set -euo pipefail; source "$1"; check_public_page_js' _ "$ROOT/scripts/deploy/deploy-lib-tests.sh" 2>&1); }

PW_OUT='  [public-pages] PASS /\n[public-pages] status=OK passed=18 failed=0 total=18' PW_RC=0 pages
assert "a clean run reports ok" '[[ "$OUT" == *"STATUS public-pages suite=frontend engine=playwright status=ok tests=18 passed=18 failed=0"* ]] && [[ "$OUT" != *WARN* ]]'

PW_OUT='  [public-pages] PASS /\n  1) [firefox] › public-pages.spec.js:80:1 › all public pages load\n    Test timeout of 30000ms exceeded.\n[public-pages] status=OK passed=18 failed=0 total=18' PW_RC=1 pages
assert "a timeout with no failed page reports status=timeout, not failed" '[[ "$OUT" == *"STATUS public-pages suite=frontend engine=playwright status=timeout tests=18 passed=18 failed=0"* ]]'
assert "a timeout warns that it timed out, not that pages threw" '[[ "$OUT" == *"WARN Public pages check timed out"* ]] && [[ "$OUT" != *"JS runtime errors detected"* ]]'

PW_OUT='  [public-pages] FAIL /blog/ — 1 unhandled JS error(s):\n     • x is null\n[public-pages] status=FAIL passed=17 failed=1 total=18' PW_RC=1 pages
assert "a page that throws still reports failed with the JS error warning" '[[ "$OUT" == *"status=failed tests=18 passed=17 failed=1"* ]] && [[ "$OUT" == *"WARN JS runtime errors detected on public pages"* ]]'

PW_OUT='  [public-pages] FAIL /blog/ — 1 unhandled JS error(s):\n    Test timeout of 30000ms exceeded.\n[public-pages] status=FAIL passed=16 failed=1 total=17' PW_RC=1 pages
assert "a timeout after a page threw still reports failed (real errors win)" '[[ "$OUT" == *"status=failed tests=17 passed=16 failed=1"* ]] && [[ "$OUT" == *"JS runtime errors detected"* ]]'

echo
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
