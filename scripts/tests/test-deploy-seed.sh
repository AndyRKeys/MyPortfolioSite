#!/usr/bin/env bash
# test-deploy-seed.sh — seeding dev from the deploy (--seed), and seeding without duplicates;
# also the status lines of the deploy-lib-tests.sh steps that need only bash: public pages
# (#672, #726), error-logger contracts and the CSP scans (#535), the Trips model smoke check (#731)
#
# Runs the real deploy.sh argument checks, run_dev_seed, seed-dev-data.sh,
# check_public_page_js, test_error_logger_contracts and check_csp_violations.
# `docker compose` is a stub: nothing is deployed and no server is contacted.
#
# Usage:  bash scripts/tests/test-deploy-seed.sh   (needs bash, sed, grep)

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
# shellcheck source=scripts/tests/lib-common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib-common.sh"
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

echo "── check_public_page_js: a timeout is not a JS error (#672); counts cover every spec file (#726)"
# dc is a stub that prints what Playwright would print and exits with PW_RC.
# The [public-pages] line counts page checks (pages=, pages_failed=); tests,
# passed, failed and skipped come from Playwright's own end-of-run summary.
eval "$(grep -E '^_kv_num\(\)' "$ROOT/scripts/deploy/deploy-lib.sh")"
dc() { printf '%b\n' "$PW_OUT"; return "${PW_RC:-0}"; }
export -f dc _kv_num
export NGINX_URL=http://nginx BACKEND_SERVICE=backend
pages() { OUT=$(bash -c 'set -euo pipefail; source "$1"; check_public_page_js' _ "$ROOT/scripts/deploy/deploy-lib-tests.sh" 2>&1); }

PW_OUT='  [public-pages] PASS /\n[public-pages] status=OK passed=18 failed=0 total=18\n\n  4 skipped\n  60 passed (1.5m)' PW_RC=0 pages
assert "a clean run reports ok with Playwright's counts and the page checks" '[[ "$OUT" == *"STATUS public-pages suite=frontend engine=playwright status=ok tests=64 passed=60 failed=0 skipped=4 pages=18 pages_failed=0"* ]] && [[ "$OUT" != *WARN* ]]'

PW_OUT='\e[32m  [public-pages] PASS /\e[39m\n[public-pages] status=OK passed=18 failed=0 total=18\n\n\e[33m  4 skipped\e[39m\n\e[32m  60 passed\e[39m\e[2m (1.5m)\e[22m' PW_RC=0 pages
assert "colour codes around the summary don't change the counts" '[[ "$OUT" == *"status=ok tests=64 passed=60 failed=0 skipped=4 pages=18 pages_failed=0"* ]]'

PW_OUT='  [public-pages] PASS /\n  1) [firefox] › public-pages.spec.js:80:1 › all public pages load\n    Test timeout of 30000ms exceeded.\n[public-pages] status=OK passed=18 failed=0 total=18\n\n  1 failed\n    [firefox] › public-pages.spec.js:80:1 › all public pages load\n  4 skipped\n  59 passed (2.1m)' PW_RC=1 pages
assert "a timeout with no failed page reports status=timeout, and counts the timed-out test" '[[ "$OUT" == *"STATUS public-pages suite=frontend engine=playwright status=timeout tests=64 passed=59 failed=1 skipped=4 pages=18 pages_failed=0"* ]]'
assert "a timeout warns that it timed out, not that pages threw" '[[ "$OUT" == *"WARN Public pages check timed out"* ]] && [[ "$OUT" != *"JS runtime errors detected"* ]]'

PW_OUT='  [public-pages] FAIL /blog/ — 1 unhandled JS error(s):\n     • x is null\n[public-pages] status=FAIL passed=17 failed=1 total=18\n  1) [chromium] › public-pages.spec.js:80:1 › all public pages load\n    Error: 1 page(s) threw\n\n  1 failed\n    [chromium] › public-pages.spec.js:80:1 › all public pages load\n  63 passed (1.5m)' PW_RC=1 pages
assert "a page that throws still reports failed with the JS error warning" '[[ "$OUT" == *"status=failed tests=64 passed=63 failed=1 skipped=0 pages=18 pages_failed=1"* ]] && [[ "$OUT" == *"WARN JS runtime errors detected on public pages"* ]]'

PW_OUT='  [public-pages] FAIL /blog/ — 1 unhandled JS error(s):\n    Test timeout of 30000ms exceeded.\n[public-pages] status=FAIL passed=16 failed=1 total=17\n\n  1 failed\n    [chromium] › public-pages.spec.js:80:1 › all public pages load\n  63 passed (1.5m)' PW_RC=1 pages
assert "a timeout after a page threw still reports failed (real errors win)" '[[ "$OUT" == *"status=failed tests=64 passed=63 failed=1 skipped=0 pages=17 pages_failed=1"* ]] && [[ "$OUT" == *"JS runtime errors detected"* ]]'

# The #726 case: every page passed, but a test in another spec file of the set failed
PW_OUT='  [public-pages] PASS /\n[public-pages] status=OK passed=34 failed=0 total=34\n  1) [chromium] › tests/e2e/pwa.spec.js:166:1 › a cached upload image still loads offline; Range requests are not cached\n\n    Error: page.evaluate: TypeError: Failed to fetch\n\n  1 failed\n    [chromium] › tests/e2e/pwa.spec.js:166:1 › a cached upload image still loads offline; Range requests are not cached\n  9 skipped\n  70 passed (2.4m)' PW_RC=1 pages
assert "a failure in another spec file reports failed=1 with the run's totals (#726)" '[[ "$OUT" == *"STATUS public-pages suite=frontend engine=playwright status=failed tests=80 passed=70 failed=1 skipped=9 pages=34 pages_failed=0"* ]]'
assert "it says a test failed, not that pages threw JS errors" '[[ "$OUT" == *"WARN Public pages set failed — 1 test(s) failed, 0 error(s) outside tests, no page threw a JS error"* ]] && [[ "$OUT" != *"JS runtime errors detected"* ]]'

# A timeout elsewhere doesn't hide a real failure: one timed out, one failed outright
PW_OUT='[public-pages] status=OK passed=34 failed=0 total=34\n  1) [chromium] › tests/e2e/pwa.spec.js:166:1 › a cached upload image\n    Error: page.evaluate: TypeError: Failed to fetch\n  2) [firefox] › tests/e2e/christmas-theme.spec.js:20:1 › snow\n    Test timeout of 30000ms exceeded.\n\n  2 failed\n    [chromium] › tests/e2e/pwa.spec.js:166:1 › a cached upload image\n    [firefox] › tests/e2e/christmas-theme.spec.js:20:1 › snow\n  78 passed (2.4m)' PW_RC=1 pages
assert "a timeout plus a real failure reports failed, not timeout" '[[ "$OUT" == *"status=failed tests=80 passed=78 failed=2 skipped=0 pages=34 pages_failed=0"* ]]'

PW_OUT='[public-pages] status=OK passed=34 failed=0 total=34\n\n  1 error was not a part of any test, see above for details\n  80 passed (2.4m)' PW_RC=1 pages
assert "an error outside any test is counted, so a failed step never shows only zeros" '[[ "$OUT" == *"status=failed tests=80 passed=80 failed=0 skipped=0 pages=34 pages_failed=0 errors=1"* ]] && [[ "$OUT" == *"1 error(s) outside tests"* ]]'

PW_OUT='Error: Cannot find module @playwright/test' PW_RC=1 pages
assert "no Playwright summary: failed, with the counts marked unknown" '[[ "$OUT" == *"status=failed tests=0 passed=0 failed=0 skipped=0 pages=0 pages_failed=0 reason=no-playwright-summary"* ]]'

echo "── test_error_logger_contracts: counts from the summary reporter's line (#535)"
eval "$(grep -E '^_kv_str\(\)' "$ROOT/scripts/deploy/deploy-lib.sh")"
export -f _kv_str
contracts() { OUT=$(bash -c 'set -euo pipefail; source "$1"; test_error_logger_contracts' _ "$ROOT/scripts/deploy/deploy-lib-tests.sh" 2>&1); }

PW_OUT='[run-e2e] browsers=chromium args=2\n\n  6 passed (10.6s)\n[error-logger-browser] status=OK tests=6 passed=6 failed=0 skipped=0 browsers=chromium' PW_RC=0 contracts
assert "a clean contracts run reports ok, Playwright engine, its counts and browsers" '[[ "$OUT" == *"STATUS error-logger-contracts suite=frontend engine=playwright status=ok tests=6 passed=6 failed=0 skipped=0 browsers=chromium"* ]] && [[ "$OUT" != *WARN* ]]'

PW_OUT='  1 failed\n  5 passed (26.4s)\n[error-logger-browser] status=FAIL tests=6 passed=5 failed=1 skipped=0 browsers=chromium' PW_RC=1 contracts
assert "a failed contract is status=failed with failed=1 and only warns" '[[ "$OUT" == *"status=failed tests=6 passed=5 failed=1 skipped=0 browsers=chromium"* ]] && [[ "$OUT" == *"WARN Frontend error-logger contracts failed"* ]]'

PW_OUT='Error: Cannot find module @playwright/test' PW_RC=1 contracts
assert "no summary line: failed with zero counts" '[[ "$OUT" == *"STATUS error-logger-contracts suite=frontend engine=playwright status=failed tests=0 passed=0 failed=0 skipped=0"* ]]'

echo "── check_csp_violations: pages and violations from the summary reporter's line (#535)"
csp() { OUT=$(bash -c 'set -euo pipefail; source "$1"; check_csp_violations' _ "$ROOT/scripts/deploy/deploy-lib-tests.sh" 2>&1); }

PW_OUT='  10 passed (18.0s)\n[csp-violations] status=OK tests=10 passed=10 failed=0 skipped=0 browsers=chromium pages=9 violations=0' PW_RC=0 csp
assert "a clean scan reports ok, Playwright engine, pages, violations and browsers" '[[ "$OUT" == *"STATUS csp-violations suite=frontend engine=playwright status=ok pages=9 violations=0 browsers=chromium"* ]] && [[ "$OUT" != *WARN* ]]'

PW_OUT='  1 failed\n  9 passed (14.3s)\n[csp-violations] status=FAIL tests=10 passed=9 failed=1 skipped=0 browsers=chromium,firefox pages=18 violations=1' PW_RC=1 csp
assert "a violation is status=failed with its count and only warns" '[[ "$OUT" == *"status=failed pages=18 violations=1 browsers=chromium,firefox"* ]] && [[ "$OUT" == *"WARN CSP violations detected"* ]]'

PW_OUT='  10 passed (39s)\n[csp-violations] status=OK tests=10 passed=10 failed=0 skipped=0 browsers=firefox pages=9 violations=0 navigation_errors=1' PW_RC=0 csp
assert "a page that never went idle is still ok, and its navigation error is on the line" '[[ "$OUT" == *"status=ok pages=9 violations=0 browsers=firefox navigation_errors=1"* ]]'

echo "── check_admin_e2e_csp: interactions and violations from the summary reporter's line; a failure rolls back (#535)"
# _do_rollback and ddie are stubs: they record that the deploy would roll back
admin_csp() { OUT=$(bash -c 'set -euo pipefail; source "$1"; _do_rollback() { echo "ROLLBACK $*"; }; ddie() { echo "DIE $*"; return 1; }; check_admin_e2e_csp; echo "RC=$?"' _ "$ROOT/scripts/deploy/deploy-lib-tests.sh" 2>&1 || true); }

PW_OUT='  4 passed (21.0s)\n[admin-e2e-csp] status=OK tests=4 passed=4 failed=0 skipped=0 browsers=chromium interactions=4 violations=0' PW_RC=0 admin_csp
assert "a clean scan reports ok, Playwright engine, interactions, violations and browsers, no rollback" '[[ "$OUT" == *"STATUS admin-e2e-csp suite=frontend engine=playwright status=ok interactions=4 violations=0 browsers=chromium"* ]] && [[ "$OUT" != *ROLLBACK* ]] && [[ "$OUT" == *"RC=0"* ]]'

PW_OUT='  1 failed\n  3 passed (19.2s)\n[admin-e2e-csp] status=FAIL tests=4 passed=3 failed=1 skipped=0 browsers=chromium interactions=4 violations=1' PW_RC=1 admin_csp
assert "a violation is status=failed with its count and rolls the deploy back" '[[ "$OUT" == *"status=failed interactions=4 violations=1 browsers=chromium"* ]] && [[ "$OUT" == *ROLLBACK* ]] && [[ "$OUT" == *"DIE Deploy failed: admin E2E CSP scan failed"* ]]'

PW_OUT='  1 failed\n  3 passed (19.2s)\n[admin-e2e-csp] status=FAIL tests=4 passed=3 failed=1 skipped=0 browsers=chromium interactions=3 violations=0' PW_RC=1 admin_csp
assert "a failed interaction with no violation still rolls back" '[[ "$OUT" == *"status=failed interactions=3 violations=0"* ]] && [[ "$OUT" == *ROLLBACK* ]]'

PW_OUT='  4 skipped\n[admin-e2e-csp] status=OK tests=4 passed=0 failed=0 skipped=4 browsers=chromium' PW_RC=0 admin_csp
assert "no JWT_SECRET (every test skipped): ok with interactions=0 and skipped=4, no rollback" '[[ "$OUT" == *"status=ok interactions=0 violations=0 browsers=chromium skipped=4"* ]] && [[ "$OUT" != *ROLLBACK* ]]'

PW_OUT='Error: Cannot find module @playwright/test' PW_RC=1 admin_csp
assert "no summary line: failed with zero counts, and rolls back" '[[ "$OUT" == *"STATUS admin-e2e-csp suite=frontend engine=playwright status=failed interactions=0 violations=0"* ]] && [[ "$OUT" == *ROLLBACK* ]]'

echo "── check_trip_model_smoke: dev only, warning only (#731)"
# docker is a fake on PATH (the step runs it under timeout, so a function won't
# do): it records its arguments and prints SMOKE_OUT, exiting SMOKE_RC.
mkdir -p "$WORK/bin"
# The --timeout-ms call (the model timeout in force, #772) is answered from
# SMOKE_TIMEOUT_OUT / SMOKE_TIMEOUT_RC and recorded apart, in SMOKE_TIMEOUT_ARGS.
cat > "$WORK/bin/docker" <<'FAKE'
#!/usr/bin/env bash
if [[ "$*" == *--timeout-ms ]]; then
  printf '%s\n' "$*" > "$SMOKE_TIMEOUT_ARGS"
  printf '%b\n' "${SMOKE_TIMEOUT_OUT:-}"
  exit "${SMOKE_TIMEOUT_RC:-0}"
fi
printf '%s\n' "$*" > "$SMOKE_ARGS"
printf '%b\n' "$SMOKE_OUT"
exit "${SMOKE_RC:-0}"
FAKE
chmod +x "$WORK/bin/docker"
eval "$(grep -E '^_kv_str\(\)' "$ROOT/scripts/deploy/deploy-lib.sh")"
_log_cmd() { cat >> "$LOG_FILE"; }
export -f _kv_str _log_cmd
export SMOKE_ARGS="$WORK/smoke-args" SMOKE_TIMEOUT_ARGS="$WORK/smoke-timeout-args" COMPOSE_FILE=docker-compose.yml
smoke() { : > "$LOG_FILE"; rm -f "$SMOKE_ARGS" "$SMOKE_TIMEOUT_ARGS"; OUT=$(PATH="$WORK/bin:$PATH" bash -c 'set -euo pipefail; source "$1"; check_trip_model_smoke backend; echo "RC=$?"' _ "$ROOT/scripts/deploy/deploy-lib-tests.sh" 2>&1); }

SMOKE_OUT='[trip-model-smoke] model=m\n[trip-model-smoke] flight ok ms=9\n[trip-model-smoke] hotel ok ms=7\n[trip-model-smoke] status=ok passed=2 total=2' SMOKE_RC=0 DEPLOY_ENV=prod smoke
assert "prod: not run, no line" '[ ! -e "$SMOKE_ARGS" ] && [ ! -e "$SMOKE_TIMEOUT_ARGS" ] && [[ "$OUT" != *trip-model-smoke* ]] && [[ "$OUT" == *"RC=0"* ]]'

SMOKE_OUT='[trip-model-smoke] model=m\n[trip-model-smoke] flight ok ms=9\n[trip-model-smoke] hotel ok ms=7\n[trip-model-smoke] status=ok passed=2 total=2' SMOKE_RC=0 DEPLOY_ENV=dev smoke
assert "dev: runs the script in the backend container" '[ "$(cat "$SMOKE_ARGS")" = "compose -f docker-compose.yml exec -T backend node scripts/tests/trip-model-smoke.js" ]'
assert "a pass reports ok with its counts, no warning, and its lines go to the deploy log" '[[ "$OUT" == *"STATUS trip-model-smoke engine=ollama status=ok passed=2 total=2"* ]] && [[ "$OUT" != *WARN* ]] && grep -q "hotel ok" "$LOG_FILE"'

SMOKE_OUT='[trip-model-smoke] model=m\n[trip-model-smoke] flight ok ms=9\n[trip-model-smoke] hotel miss ms=7 missing=end_local,flags\n[trip-model-smoke] status=miss passed=1 total=2' SMOKE_RC=1 DEPLOY_ENV=dev smoke
assert "a miss warns with the field names, and the step still returns 0" '[[ "$OUT" == *"STATUS trip-model-smoke engine=ollama status=warn passed=1 total=2"* ]] && [[ "$OUT" == *"WARN Trips model smoke check: the local model misread a test email (hotel:end_local,flags)"* ]] && [[ "$OUT" == *"RC=0"* ]]'

SMOKE_OUT='[trip-model-smoke] model=m\n[trip-model-smoke] status=unavailable reason=unreachable' SMOKE_RC=2 DEPLOY_ENV=dev smoke
assert "Ollama unreachable: skipped with the reason, a warning, still 0" '[[ "$OUT" == *"STATUS trip-model-smoke engine=ollama status=skipped reason=unreachable"* ]] && [[ "$OUT" == *"WARN Trips model smoke check not run: Ollama unreachable"* ]] && [[ "$OUT" == *"RC=0"* ]]'

SMOKE_OUT='[trip-model-smoke] model=m\n[trip-model-smoke] flight ok ms=9\n[trip-model-smoke] hotel ok ms=7\n[trip-model-smoke] e-ticket-pdf miss ms=8 missing=pdf\n[trip-model-smoke] status=miss passed=2 total=3' SMOKE_RC=1 DEPLOY_ENV=dev smoke
assert "a miss on the e-ticket case (a hyphenated name) is named in the warning" '[[ "$OUT" == *"status=warn passed=2 total=3"* ]] && [[ "$OUT" == *"misread a test email (e-ticket-pdf:pdf)"* ]] && [[ "$OUT" == *"RC=0"* ]]'

SMOKE_OUT='' SMOKE_RC=124 DEPLOY_ENV=dev smoke
assert "a hung exec (timeout) warns as a timeout" '[[ "$OUT" == *"status=warn passed=0 total=5 reason=timeout"* ]] && [[ "$OUT" == *"RC=0"* ]]'

SMOKE_OUT='node:internal/modules/esm/resolve:1\nError [ERR_MODULE_NOT_FOUND]: Cannot find module' SMOKE_RC=1 DEPLOY_ENV=dev smoke
assert "a crash (exit 1 but no status line) warns reason=crash with the exit code, still 0" '[[ "$OUT" == *"STATUS trip-model-smoke engine=ollama status=warn reason=crash exit=1"* ]] && [[ "$OUT" == *"WARN Trips model smoke check crashed (exit 1"* ]] && [[ "$OUT" == *"RC=0"* ]]'

SMOKE_OUT='[trip-model-smoke] model=m\n[trip-model-smoke] status=ok passed=2 total=2' SMOKE_RC=137 DEPLOY_ENV=dev smoke
assert "an unexpected exit code (137) is a crash even with a status line" '[[ "$OUT" == *"status=warn reason=crash exit=137"* ]] && [[ "$OUT" != *"status=ok"* ]] && [[ "$OUT" == *"RC=0"* ]]'

SMOKE_OUT='' SMOKE_RC=0 DEPLOY_ENV=dev smoke
assert "exit 0 with no status line is a crash, not a pass" '[[ "$OUT" == *"status=warn reason=crash exit=0"* ]] && [[ "$OUT" != *"status=ok"* ]]'

# The wrapper's limit follows the model timeout (#776): the cases' worst-case model calls
# (flight 4, hotel 4, e-ticket-pdf 4, tour-pdf 7, guesthouse 4: 23) × TRIPS_OLLAMA_TIMEOUT_MS,
# + 45 s for each of the 5 emails (30 s slack, 15 s PDF read, #760) + 30 s, at least 300 s
# (never reached now: 10 s, the least timeout, gives 485)
budget() { OUT=$(bash -c 'source "$1"; _trip_smoke_budget_s' _ "$ROOT/scripts/deploy/deploy-lib-tests.sh" 2>&1); }
TRIPS_OLLAMA_TIMEOUT_MS= budget;       assert "budget: unset → the 60 s default, 1635 s" '[ "$OUT" = 1635 ]'
TRIPS_OLLAMA_TIMEOUT_MS=10000 budget;  assert "budget: 10 s (the least) → 485 s, above the 300 floor" '[ "$OUT" = 485 ]'
TRIPS_OLLAMA_TIMEOUT_MS=60000 budget;  assert "budget: 60 s → 23 × 60 + 5 × 45 + 30 = 1635 s" '[ "$OUT" = 1635 ]'
TRIPS_OLLAMA_TIMEOUT_MS=90000 budget;  assert "budget: 90 s → 2325 s" '[ "$OUT" = 2325 ]'
TRIPS_OLLAMA_TIMEOUT_MS=300000 budget; assert "budget: 300 s → 7155 s" '[ "$OUT" = 7155 ]'
TRIPS_OLLAMA_TIMEOUT_MS=600000 budget; assert "budget: 600 s (the most) → 14055 s" '[ "$OUT" = 14055 ]'
TRIPS_OLLAMA_TIMEOUT_MS=5 budget;      assert "budget: out of range → the default, 1635 s" '[ "$OUT" = 1635 ]'
TRIPS_OLLAMA_TIMEOUT_MS=soon budget;   assert "budget: not a number → 1635 s" '[ "$OUT" = 1635 ]'

# timeout is faked too (recording its limit) so the limit the step passes is seen
cat > "$WORK/bin/timeout" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "$1" > "$SMOKE_LIMIT"
shift
exec "$@"
FAKE
chmod +x "$WORK/bin/timeout"
export SMOKE_LIMIT="$WORK/smoke-limit"
SMOKE_OUT='[trip-model-smoke] model=m think=on timeout_ms=300000\n[trip-model-smoke] status=ok passed=5 total=5' SMOKE_RC=0 DEPLOY_ENV=dev TRIPS_OLLAMA_TIMEOUT_MS=300000 smoke
assert "a 300 s model timeout runs the step under timeout 7155" '[ "$(cat "$SMOKE_LIMIT")" = 7155 ] && [[ "$OUT" == *"status=ok passed=5 total=5"* ]]'
SMOKE_OUT='' SMOKE_RC=124 DEPLOY_ENV=dev TRIPS_OLLAMA_TIMEOUT_MS=300000 smoke
assert "its timeout warning names the scaled limit, still warning only" '[[ "$OUT" == *"timed out after 7155 s"* ]] && [[ "$OUT" == *"RC=0"* ]]'
SMOKE_OUT='' SMOKE_RC=124 DEPLOY_ENV=dev smoke
assert "by default the limit is 1635 s" '[ "$(cat "$SMOKE_LIMIT")" = 1635 ] && [[ "$OUT" == *"timed out after 1635 s"* ]]'

# The limit follows the model timeout in force (#772): the Settings page's saved
# one when there is one, asked of the backend first (the script's --timeout-ms);
# .env's TRIPS_OLLAMA_TIMEOUT_MS when the backend can't say
SMOKE_TIMEOUT_OUT='timeout_ms=300000 settings=saved' SMOKE_OUT='' SMOKE_RC=124 DEPLOY_ENV=dev smoke
assert "it asks the backend for the timeout in force" '[ "$(cat "$SMOKE_TIMEOUT_ARGS")" = "compose -f docker-compose.yml exec -T backend node scripts/tests/trip-model-smoke.js --timeout-ms" ]'
assert "a saved 300 s timeout (nothing in .env) gives the 7155 s limit, said in the log" '[ "$(cat "$SMOKE_LIMIT")" = 7155 ] && [[ "$OUT" == *"timed out after 7155 s"* ]] && [[ "$OUT" == *"INFO Trips model timeout in force: 300000 ms (settings=saved)"* ]]'
SMOKE_TIMEOUT_OUT='timeout_ms=600000 settings=saved' SMOKE_OUT='' SMOKE_RC=124 DEPLOY_ENV=dev TRIPS_OLLAMA_TIMEOUT_MS=60000 smoke
assert "the saved timeout wins over .env (600 s → 14055 s)" '[ "$(cat "$SMOKE_LIMIT")" = 14055 ]'
SMOKE_TIMEOUT_OUT='timeout_ms=60000 settings=env' SMOKE_OUT='' SMOKE_RC=124 DEPLOY_ENV=dev TRIPS_OLLAMA_TIMEOUT_MS=300000 smoke
assert "the backend's answer wins even when it is the .env value it read itself (60 s → 1635 s)" '[ "$(cat "$SMOKE_LIMIT")" = 1635 ] && [[ "$OUT" == *"(settings=env)"* ]]'
SMOKE_TIMEOUT_OUT='{"level":40,"msg":"x"}\ntimeout_ms=soon' SMOKE_OUT='' SMOKE_RC=124 DEPLOY_ENV=dev TRIPS_OLLAMA_TIMEOUT_MS=300000 smoke
assert "no usable answer: .env's timeout (300 s → 7155 s), said so" '[ "$(cat "$SMOKE_LIMIT")" = 7155 ] && [[ "$OUT" == *"INFO Trips model timeout: the backend did not say"* ]] && [[ "$OUT" == *"RC=0"* ]]'
SMOKE_TIMEOUT_OUT='timeout_ms=300000 settings=saved' SMOKE_TIMEOUT_RC=1 SMOKE_OUT='' SMOKE_RC=124 DEPLOY_ENV=dev smoke
assert "the ask failing (exit 1): .env's timeout (unset → 1635 s), still warning only" '[ "$(cat "$SMOKE_LIMIT")" = 1635 ] && [[ "$OUT" == *"RC=0"* ]]'

SMOKE_OUT='x' SMOKE_RC=0 DEPLOY_ENV=dev SKIP_VITEST=1 smoke
assert "--skip-vitest leaves it out, said so" '[ ! -e "$SMOKE_ARGS" ] && [ ! -e "$SMOKE_TIMEOUT_ARGS" ] && [[ "$OUT" == *"STATUS trip-model-smoke engine=ollama status=skipped reason=skip-flag"* ]]'

echo
test_summary
