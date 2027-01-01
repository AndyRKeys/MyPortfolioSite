#!/usr/bin/env bash
# This file is sourced by deploy-lib.sh — do not execute directly.
# set -euo pipefail is inherited from the parent shell.

# _run_browser_test <npm-script> <log-prefix> [extra dc exec flags...]
# Runs: dc exec -T [extra flags] $BACKEND_SERVICE npm run <npm-script> -- $NGINX_URL
# Sets globals: BROWSER_TEST_RC=0|N, BROWSER_TEST_SLINE=<matched summary line>,
#   BROWSER_TEST_TIMED_OUT=1 if Playwright reported "Test timeout of Nms exceeded" (#672),
#   BROWSER_TEST_PW_SUMMARY=<Playwright's own end-of-run count lines, over every
#   spec file of the run, ANSI stripped; empty if it printed none> (#726),
#   BROWSER_TEST_NON_TIMEOUT_FAILURES=<failed Playwright tests whose error is not a timeout> (#726)
# Logs test output to LOG_FILE on failure. Returns BROWSER_TEST_RC.
_run_browser_test() {
  local npm_script="$1" log_prefix="$2"
  shift 2
  BROWSER_TEST_RC=0
  BROWSER_TEST_SLINE=""
  BROWSER_TEST_TIMED_OUT=0
  BROWSER_TEST_PW_SUMMARY=""
  BROWSER_TEST_NON_TIMEOUT_FAILURES=0
  local test_output plain
  if test_output=$(dc exec -T "$@" "$BACKEND_SERVICE" \
      npm run "$npm_script" -- "${NGINX_URL}" 2>&1); then
    BROWSER_TEST_RC=0
  else
    BROWSER_TEST_RC=$?
  fi
  BROWSER_TEST_SLINE=$(printf '%s\n' "$test_output" | grep -E "^\[${log_prefix}\]" | tail -1 || true)
  if printf '%s\n' "$test_output" | grep -qE 'Test timeout of [0-9]+ms exceeded'; then
    BROWSER_TEST_TIMED_OUT=1
  fi
  plain=$(printf '%s\n' "$test_output" | sed 's/\x1b\[[0-9;]*m//g')
  # "  3 failed", "  40 passed (1.2m)": one line per outcome, after the failure list
  BROWSER_TEST_PW_SUMMARY=$(printf '%s\n' "$plain" \
    | grep -E '^ +[0-9]+ (passed|failed|flaky|skipped|interrupted|did not run)( \(.*\))?$|^ +[0-9]+ errors? (was|were) not a part of any test' || true)
  # Each failure is listed as "  1) [chromium] › file:line:col › title" and its error
  # below it; count the ones whose error is not a timeout
  BROWSER_TEST_NON_TIMEOUT_FAILURES=$(printf '%s\n' "$plain" | awk '
    /^ +[0-9]+\) \[/ { if (open && !timeout) n++; open = 1; timeout = 0; next }
    /^ +[0-9]+ (passed|failed|flaky|skipped|interrupted|did not run)/ { if (open && !timeout) n++; open = 0; next }
    open && /Test timeout of [0-9]+ms exceeded/ { timeout = 1 }
    END { if (open && !timeout) n++; print n + 0 }')
  if [ "$BROWSER_TEST_RC" -ne 0 ]; then
    printf '%s\n' "$test_output" | tee -a "$LOG_FILE"
  fi
  return "$BROWSER_TEST_RC"
}

# _pw_count <outcome-regex> — that outcome's count in BROWSER_TEST_PW_SUMMARY, 0 if absent
_pw_count() {
  local n
  n=$(printf '%s\n' "$BROWSER_TEST_PW_SUMMARY" | grep -E "^ +[0-9]+ $1( |\$)" | tail -1 | grep -oE '[0-9]+' | head -1 || true)
  printf '%s' "${n:-0}"
}

# Run the backend Vitest suite inside the already-running container.
# Runs after health check so tests execute against the live deployed service.
# Non-zero exit triggers rollback — same path as a failed health check.
run_deploy_tests() {
  local service_name="$1"   # e.g. backend or backend-dev

  dsection "Phase 7: Backend tests — Vitest (unit + integration)"
  dinfo "Executing npm test inside $service_name container..."

  # Run with the default reporter (human-readable log) AND the json reporter
  # (authoritative counts written to a file inside the container). Scraping the
  # pretty "Tests N passed (N)" summary proved fragile across environments — the
  # json report is immune to ANSI/format drift. `if`-capture keeps set -e from
  # aborting before we record the exit code.
  local report_path='/tmp/vitest-deploy-report.json'
  local out rc total passed failed counts
  if out=$(dc exec -T "$service_name" \
            npm test -- --reporter=default --reporter=json \
            --outputFile.json="$report_path" 2>&1); then rc=0; else rc=$?; fi
  printf '%s\n' "$out" | _log_cmd

  # Read counts back from the json report in the same (persistent) container.
  # Falls back to "0 0 0" if the file is missing/unreadable so a parse failure
  # never aborts the deploy on its own.
  counts=$(dc exec -T "$service_name" node -e \
    'try{const r=require(process.argv[1]);process.stdout.write(`${r.numTotalTests||0} ${r.numPassedTests||0} ${r.numFailedTests||0}`)}catch(e){process.stdout.write("0 0 0")}' \
    "$report_path" 2>/dev/null || true)
  read -r total passed failed <<<"${counts:-0 0 0}" || true
  total=${total:-0}; passed=${passed:-0}; failed=${failed:-0}

  if [ "$rc" -eq 0 ]; then
    dstatus vitest suite=backend engine=vitest status=ok tests="$total" passed="$passed" failed="$failed"
    dok "Backend tests passed — ${passed}/${total} ✓"
  else
    dstatus vitest suite=backend engine=vitest status=failed tests="$total" passed="$passed" failed="$failed"
    dfail "Backend tests failed (${failed} failed of ${total}) — initiating rollback"
    _do_rollback "test suite failed post-deploy"
    ddie "Deploy failed: tests did not pass. See log at $LOG_FILE"
  fi
}

# run_post_deploy_tests <backend_service>
# The deploy's test phase: Vitest, the browser suites, then the curl CSP check
# (always). A suite left out by --skip-vitest / --skip-browser (#742) logs
# status=skipped, and one [deploy:tests] line sums them up (regression too) for
# the report, the push and Deploy history (deployLogParser.js reads it).
# Plain ifs: a false `[ … ] && x` would end the deploy under set -e.
run_post_deploy_tests() {
  local skipped name
  skipped=$(skipped_test_suites)
  if [ -n "$skipped" ]; then
    dstatus tests status=skipped suites="$skipped" reason=skip-flag
    dwarn "Tests skipped on request: ${skipped//,/, }. This deploy is not fully checked, and a later failed deploy will not roll back to it"
  fi

  if [ "${SKIP_VITEST:-0}" = "1" ]; then
    dstatus vitest suite=backend engine=vitest status=skipped reason=skip-flag
  elif [ "$RUN_VITEST" = "1" ]; then
    run_deploy_tests "$1"
  fi

  if [ "${SKIP_BROWSER:-0}" = "1" ]; then
    for name in error-logger error-logger-contracts public-pages csp-violations admin-e2e-csp admin-e2e; do
      dstatus "$name" suite=frontend status=skipped reason=skip-flag
    done
  else
    if [ "$RUN_ERROR_LOGGER" = "1" ]; then test_error_logger_all_pages; fi
    if [ "$RUN_ERROR_LOGGER" = "1" ]; then test_error_logger_contracts; fi
    if [ "$RUN_PUBLIC_PAGES" = "1" ]; then check_public_page_js; fi
    if [ "$RUN_ERROR_LOGGER" = "1" ]; then check_csp_violations; fi
    if [ "$RUN_ERROR_LOGGER" = "1" ]; then check_admin_e2e_csp; fi
    if [ "$RUN_ADMIN_E2E"    = "1" ]; then check_admin_e2e; fi
  fi

  check_trip_model_smoke "$1"
  test_csp_reporting
}

# _trip_smoke_budget_s: the seconds check_trip_model_smoke allows the whole
# exec (#776): (sum of the cases' calls) × the model timeout + 45 s × cases
# + 30 s (container start-up), at least 300. The cases' calls are their
# worst-case model calls (CASES in backend/scripts/tests/trip-model-smoke.js:
# flight 4, hotel 4, e-ticket-pdf 4, tour-pdf 7, guesthouse 4, 23 in all);
# the script allows each email calls × the timeout + 45 s (30 s slack and
# the 15 s PDF read, #760). With the 60 s default: 23 × 60 + 5 × 45 + 30 =
# 1635 s; the 300 s floor no longer binds (10 s gives 485). The model
# timeout is the argument when given (the timeout in force, from
# _trip_smoke_timeout_ms, #772), else TRIPS_OLLAMA_TIMEOUT_MS (exported from
# .env by load_env); 10000 to 600000, else 60000, the same rule as
# ollamaSettings in utils/tripMailExtract.js. Change the two counts with the cases.
_TRIP_SMOKE_CALLS=23
_TRIP_SMOKE_CASES=5
_trip_smoke_budget_s() {
  local ms="${1:-${TRIPS_OLLAMA_TIMEOUT_MS:-}}" s
  if ! [[ "$ms" =~ ^[0-9]+$ ]] || [ "${#ms}" -gt 7 ] || [ "$ms" -lt 10000 ] || [ "$ms" -gt 600000 ]; then ms=60000; fi
  s=$(( _TRIP_SMOKE_CALLS * (ms / 1000) + 45 * _TRIP_SMOKE_CASES + 30 ))
  [ "$s" -lt 300 ] && s=300
  printf '%s\n' "$s"
}

# _trip_smoke_timeout_ms <backend_service>: the model timeout in force (#772):
# the Settings page's saved one, else .env's, as the smoke script itself reads
# it (its --timeout-ms prints `timeout_ms=N settings=saved|env`). Prints
# "N settings" or nothing when the backend can't say (the caller then uses
# .env's TRIPS_OLLAMA_TIMEOUT_MS). At most 60 s. Always returns 0.
_trip_smoke_timeout_ms() {
  local out
  out=$(timeout 60 docker compose -f "$COMPOSE_FILE" exec -T "$1" node scripts/tests/trip-model-smoke.js --timeout-ms 2>/dev/null) || out=''
  printf '%s\n' "$out" | sed -n 's/^timeout_ms=\([0-9]\{1,7\}\) settings=\(saved\|env\)$/\1 \2/p' | tail -1
  return 0
}

# check_trip_model_smoke <backend_service>
# Dev only, warning only (#731): the local model reads five made-up booking
# emails (one with its flight only in a PDF, #760; a tour PDF and a
# guesthouse in prose, #776) through the real
# extractBookings (backend/scripts/tests/trip-model-smoke.js).
# Its lines go to the deploy log; one [deploy:trip-model-smoke] line goes to the
# report, and a miss or an unreachable Ollama adds a warning. Never rolls back,
# never fails the deploy. Left out with --skip-vitest. Always returns 0.
check_trip_model_smoke() {
  if [ "${DEPLOY_ENV:-}" != "dev" ]; then return 0; fi
  if [ "${SKIP_VITEST:-0}" = "1" ]; then
    dstatus trip-model-smoke engine=ollama status=skipped reason=skip-flag
    return 0
  fi
  dsection "Trips model smoke check — the local model reads five test emails (warning only)"

  local out rc sline passed total reason misses limit inforce
  # calls × the model timeout + 45 s an email inside the script; the sum of
  # all five plus 30 s here (at least 300 s) in case the exec itself hangs.
  # The timeout in force: the Settings page's if saved (#772), else .env's
  inforce=$(_trip_smoke_timeout_ms "$1")
  if [ -n "$inforce" ]; then
    dinfo "Trips model timeout in force: ${inforce% *} ms (settings=${inforce#* })"
  else
    dinfo "Trips model timeout: the backend did not say — using .env's TRIPS_OLLAMA_TIMEOUT_MS"
  fi
  limit=$(_trip_smoke_budget_s "${inforce% *}")
  if out=$(timeout "$limit" docker compose -f "$COMPOSE_FILE" exec -T "$1" node scripts/tests/trip-model-smoke.js 2>&1); then rc=0; else rc=$?; fi
  printf '%s\n' "$out" | _log_cmd
  sline=$(printf '%s\n' "$out" | grep -E '^\[trip-model-smoke\] status=' | tail -1 || true)
  passed=$(_kv_num "$sline" passed); total=$(_kv_num "$sline" total); reason=$(_kv_str "$sline" reason)
  # A timeout first; then anything that isn't the script's own answer (an exit
  # code it never uses, or no status line: it crashed or never started) is a crash
  local kind="$rc"
  if [ "$rc" -eq 124 ]; then kind='timeout'
  elif [ -z "$sline" ] || { [ "$rc" -ne 0 ] && [ "$rc" -ne 1 ] && [ "$rc" -ne 2 ]; }; then kind='crash'
  fi
  case "$kind" in
    0)
      dstatus trip-model-smoke engine=ollama status=ok passed="${passed:-0}" total="${total:-0}"
      dok "Trips model smoke check passed — ${passed:-0}/${total:-0} test emails read right ✓" ;;
    2)
      dstatus trip-model-smoke engine=ollama status=skipped reason="${reason:-unavailable}"
      dwarn "Trips model smoke check not run: Ollama ${reason:-unavailable} (see RUNBOOK §16). Emailed bookings become plain drafts until it is back" ;;
    timeout)
      dstatus trip-model-smoke engine=ollama status=warn passed="${passed:-0}" total="${total:-$_TRIP_SMOKE_CASES}" reason=timeout
      dwarn "Trips model smoke check timed out after ${limit} s. The deploy stands; see RUNBOOK §16" ;;
    crash)
      dstatus trip-model-smoke engine=ollama status=warn reason=crash exit="$rc"
      dwarn "Trips model smoke check crashed (exit $rc, no result; its output is in the deploy log). The deploy stands; see RUNBOOK §16" ;;
    *)
      # field names only: the script never prints a value
      misses=$(printf '%s\n' "$out" | sed -n 's/^\[trip-model-smoke\] \([a-z-]*\) miss .*missing=\([^ ]*\).*/\1:\2/p' | paste -sd ' ' -)
      dstatus trip-model-smoke engine=ollama status=warn passed="${passed:-0}" total="${total:-$_TRIP_SMOKE_CASES}"
      dwarn "Trips model smoke check: the local model misread a test email (${misses:-no field named}). The deploy stands; see RUNBOOK §16" ;;
  esac
  return 0
}

test_error_logger_all_pages() {
  dsection "Frontend tests — error-logger present on all pages (Playwright: Chromium + Firefox)"

  # NGINX_URL must be the docker-internal nginx address (e.g. https://nginx:3001)
  # so that Playwright, running inside the backend container, can reach nginx.
  local base_url="${NGINX_URL:-}"
  if [ -z "$base_url" ]; then
    dwarn "NGINX_URL not set — skipping error logger test"
    dstatus error-logger suite=frontend engine=playwright status=skipped reason=no-nginx-url
    return
  fi

  dinfo "Running comprehensive page coverage test (Playwright, Chromium + Firefox)..."
  dinfo "  Testing all pages for error-logger deployment"

  local passed failed total
  _run_browser_test "test:error-logger:all-pages" "error-logger-all-pages" || true
  passed=$(_kv_num "$BROWSER_TEST_SLINE" passed); failed=$(_kv_num "$BROWSER_TEST_SLINE" failed); total=$(_kv_num "$BROWSER_TEST_SLINE" total)
  if [ "$BROWSER_TEST_RC" -eq 0 ]; then
    dstatus error-logger suite=frontend engine=playwright status=ok tests="${total:-0}" passed="${passed:-0}" failed="${failed:-0}"
    dok "Frontend error-logger pages test passed — ${passed:-0}/${total:-0} ✓"
  else
    dstatus error-logger suite=frontend engine=playwright status=failed tests="${total:-0}" passed="${passed:-0}" failed="${failed:-0}"
    dwarn "Frontend error-logger pages test failed — output above"
  fi
}

# Verify the deployed error-logger.js behavioural contracts against the live
# site: resource-load capture (#332), no runtime-error duplication, extension
# errors filtered (#356), localStorage buffering + drain when the backend is
# unreachable (#334), and recursion safety under an error storm (#331).
# Playwright spec (tests/e2e/error-logger-contracts.spec.js, #535): it answers
# POST /api/debug/errors itself (page.route) to simulate the backend being
# up/down without actually taking it down. Browsers come from E2E_BROWSERS
# (default chromium, via run-e2e.js). Counts are per test, from the shared
# summary reporter's [error-logger-browser] line.
#
# Warn-only (matches test_error_logger_all_pages) — a frontend contract
# regression is surfaced loudly inline but does not roll back the deploy.
test_error_logger_contracts() {
  dsection "Frontend tests — error-logger behavioural contracts (Playwright)"

  local base_url="${NGINX_URL:-}"
  if [ -z "$base_url" ]; then
    dwarn "NGINX_URL not set — skipping error logger contract test"
    dstatus error-logger-contracts suite=frontend engine=playwright status=skipped reason=no-nginx-url
    return
  fi

  dinfo "Running contract test (capture, buffering, recursion safety)..."

  local passed failed skipped total browsers
  _run_browser_test "test:error-logger:browser" "error-logger-browser" || true
  passed=$(_kv_num "$BROWSER_TEST_SLINE" passed); failed=$(_kv_num "$BROWSER_TEST_SLINE" failed)
  skipped=$(_kv_num "$BROWSER_TEST_SLINE" skipped); total=$(_kv_num "$BROWSER_TEST_SLINE" tests)
  browsers=$(_kv_str "$BROWSER_TEST_SLINE" browsers)
  total=${total:-$(( ${passed:-0} + ${failed:-0} ))}
  local counts=("tests=$total" "passed=${passed:-0}" "failed=${failed:-0}" "skipped=${skipped:-0}")
  if [ -n "$browsers" ]; then counts+=("browsers=$browsers"); fi
  if [ "$BROWSER_TEST_RC" -eq 0 ]; then
    dstatus error-logger-contracts suite=frontend engine=playwright status=ok "${counts[@]}"
    dok "Frontend error-logger contracts passed — ${passed:-0}/${total} ✓"
  else
    dstatus error-logger-contracts suite=frontend engine=playwright status=failed "${counts[@]}"
    dwarn "Frontend error-logger contracts failed — output above"
  fi
}

# Load every public page in a real browser and fail if any unhandled JS
# exception fires (null dereferences, failed imports, etc.). Catches the class
# of errors invisible to curl-based smoke tests — first caught during #389
# (jQuery removal), where page JS errors weren't surfaced until a browser ran.
# Warn-only — surfaces loudly but does not roll back the deploy.
check_public_page_js() {
  dsection "Frontend tests — public pages JS runtime errors (#390) (Playwright: Chromium + Firefox)"

  local base_url="${NGINX_URL:-}"
  if [ -z "$base_url" ]; then
    dwarn "NGINX_URL not set — skipping public page JS runtime check"
    dstatus public-pages suite=frontend engine=playwright status=skipped reason=no-nginx-url
    return
  fi

  dinfo "Loading public pages in Playwright (Chromium + Firefox) to check for unhandled JS errors..."

  # tests/passed/failed/skipped are Playwright's own counts over every spec file
  # of the set (public-pages, christmas-theme, post-detail-pages, pwa), so a
  # failure in any of them shows as failed>0 (#726). pages/pages_failed are the
  # page checks from public-pages.spec.js's [public-pages] line.
  local passed failed skipped tests pages pages_failed
  _run_browser_test "test:public-pages" "public-pages" || true
  pages=$(_kv_num "$BROWSER_TEST_SLINE" total); pages_failed=$(_kv_num "$BROWSER_TEST_SLINE" failed)
  pages=${pages:-0}; pages_failed=${pages_failed:-0}
  passed=$(( $(_pw_count passed) + $(_pw_count flaky) ))
  failed=$(( $(_pw_count failed) + $(_pw_count interrupted) ))
  skipped=$(( $(_pw_count skipped) + $(_pw_count 'did not run') ))
  tests=$(( passed + failed + skipped ))
  # No Playwright summary at all (it crashed or never started): the counts are
  # unknown, and the line says so rather than claiming nothing failed
  local counts=("tests=$tests" "passed=$passed" "failed=$failed" "skipped=$skipped" "pages=$pages" "pages_failed=$pages_failed")
  if [ -z "$BROWSER_TEST_PW_SUMMARY" ]; then counts+=("reason=no-playwright-summary"); fi
  # An error outside any test (a hook, a worker crash) fails the run with no failed test
  local errors
  errors=$(_pw_count 'errors?') # "1 error was …", "2 errors were …"
  if [ "$errors" -gt 0 ]; then counts+=("errors=$errors"); fi

  if [ "$BROWSER_TEST_RC" -eq 0 ]; then
    dstatus public-pages suite=frontend engine=playwright status=ok "${counts[@]}"
    dok "Public pages set passed — ${passed}/${tests} tests (${skipped} skipped), ${pages} page checks ✓"
  elif [ "$BROWSER_TEST_TIMED_OUT" -eq 1 ] && [ "$pages_failed" -eq 0 ] && [ "$BROWSER_TEST_NON_TIMEOUT_FAILURES" -eq 0 ]; then
    # Every failure was a timeout and no page threw: not a JS error, so don't say it is (#672).
    # A page that threw, or any other failure, takes the failed branch below.
    dstatus public-pages suite=frontend engine=playwright status=timeout "${counts[@]}"
    dwarn "Public pages check timed out before every page was checked (no JS errors seen) — see 'Test timeout' in the output above"
  else
    dstatus public-pages suite=frontend engine=playwright status=failed "${counts[@]}"
    if [ "$pages_failed" -gt 0 ]; then
      dwarn "JS runtime errors detected on public pages — see output above"
    else
      dwarn "Public pages set failed — ${failed} test(s) failed, ${errors} error(s) outside tests, no page threw a JS error; see the Playwright failures above"
    fi
  fi
}

# Load every served page in a real browser and listen for securitypolicyviolation
# events. Filters known ISP-injected noise and flags any blocked resource that
# indicates a missing or stale CSP allowlist entry. Playwright spec
# (tests/e2e/csp-violations.spec.js, #535), one test per page, run inside the
# backend container using NGINX_URL (docker-internal address) so the browser
# can reach nginx directly. Browsers come from E2E_BROWSERS (default chromium,
# via run-e2e.js); pages= and violations= are summed over every browser that
# ran. navigation_errors= appears only when a page didn't load (a warning, as
# before).
# Warn-only — violations are surfaced loudly but do not roll back the deploy.
check_csp_violations() {
  dsection "Frontend scans — CSP violations across pages (#341) (Playwright)"

  local base_url="${NGINX_URL:-}"
  if [ -z "$base_url" ]; then
    dwarn "NGINX_URL not set — skipping CSP violation scan"
    dstatus csp-violations suite=frontend engine=playwright status=skipped reason=no-nginx-url
    return
  fi

  dinfo "Loading all pages in headless browser to detect CSP violations..."

  # Scan metric is pages/violations (a violation isn't a 1:1 test), so report
  # those native counts rather than forcing pass/fail semantics.
  local pages violations browsers nav_errors
  _run_browser_test "test:csp-violations" "csp-violations" || true
  pages=$(_kv_num "$BROWSER_TEST_SLINE" pages); violations=$(_kv_num "$BROWSER_TEST_SLINE" violations)
  browsers=$(_kv_str "$BROWSER_TEST_SLINE" browsers); nav_errors=$(_kv_num "$BROWSER_TEST_SLINE" navigation_errors)
  local counts=("pages=${pages:-0}" "violations=${violations:-0}")
  if [ -n "$browsers" ]; then counts+=("browsers=$browsers"); fi
  if [ -n "$nav_errors" ]; then counts+=("navigation_errors=$nav_errors"); fi
  if [ "$BROWSER_TEST_RC" -eq 0 ]; then
    dstatus csp-violations suite=frontend engine=playwright status=ok "${counts[@]}"
    dok "CSP scan passed — ${pages:-0} pages, no first-party violations ✓"
  else
    dstatus csp-violations suite=frontend engine=playwright status=failed "${counts[@]}"
    dwarn "CSP violations detected — update nginx-security-headers.conf and re-deploy"
  fi
}

# Drives the admin panel as an authenticated session and triggers the
# interactions that call outside origins (Nominatim forward/reverse geocoding,
# the trip map's tiles). Playwright spec (tests/e2e/admin-csp.spec.js, #535),
# one test per interaction; browsers come from E2E_BROWSERS (default chromium,
# via run-e2e.js) and interactions= and violations= are summed over every
# browser that ran. The spec mints an admin JWT from JWT_SECRET (a listed
# exception to #615's scoped test-runner token: the admin pages call
# admin-only routes) and puts it in localStorage.adminToken, so the admin
# pages are signed in without a passkey ceremony. It reads JWT_SECRET from the
# backend container's own environment, which `docker compose exec` passes on:
# never add `-e JWT_SECRET=…` (puts the secret in the host's process list) or
# a bare `-e JWT_SECRET` (replaces it with the caller's value, or "" if unset)
# (#681). No JWT_SECRET: the spec skips (status=ok interactions=0 skipped=N).
# Hard fail — any failed interaction or first-party violation rolls the deploy back.
check_admin_e2e_csp() {
  dsection "Frontend scans — authenticated admin E2E CSP (#342) (Playwright)"

  local base_url="${NGINX_URL:-}"
  if [ -z "$base_url" ]; then
    dwarn "NGINX_URL not set — skipping admin E2E CSP scan"
    dstatus admin-e2e-csp suite=frontend engine=playwright status=skipped reason=no-nginx-url
    return
  fi

  dinfo "Running authenticated admin interactions to detect CSP violations..."

  # Scan metric is interactions/violations — report those native counts.
  local interactions violations browsers skipped
  _run_browser_test "test:admin-e2e-csp" "admin-e2e-csp" || true
  interactions=$(_kv_num "$BROWSER_TEST_SLINE" interactions); violations=$(_kv_num "$BROWSER_TEST_SLINE" violations)
  browsers=$(_kv_str "$BROWSER_TEST_SLINE" browsers); skipped=$(_kv_num "$BROWSER_TEST_SLINE" skipped)
  local counts=("interactions=${interactions:-0}" "violations=${violations:-0}")
  if [ -n "$browsers" ]; then counts+=("browsers=$browsers"); fi
  if [ "${skipped:-0}" -gt 0 ]; then counts+=("skipped=$skipped"); fi
  if [ "$BROWSER_TEST_RC" -eq 0 ]; then
    dstatus admin-e2e-csp suite=frontend engine=playwright status=ok "${counts[@]}"
    dok "Admin E2E CSP scan passed — ${interactions:-0} interactions, no violations ✓"
  else
    dstatus admin-e2e-csp suite=frontend engine=playwright status=failed "${counts[@]}"
    _do_rollback "Admin E2E CSP scan failed (CSP violations or a failed interaction)"
    ddie "Deploy failed: admin E2E CSP scan failed — see the Playwright output above; for a violation, update nginx-security-headers.conf. See log at $LOG_FILE"
  fi
}

check_admin_e2e() {
  dsection "Frontend tests — admin E2E smoke + interactions (hard fail) (Puppeteer)"

  local base_url="${NGINX_URL:-}"
  if [ -z "$base_url" ]; then
    dwarn "NGINX_URL not set — skipping admin E2E tests"
    dstatus admin-e2e suite=frontend engine=puppeteer status=skipped reason=no-nginx-url
    return
  fi

  dinfo "Running admin E2E smoke and interaction tests..."

  local smoke interactions
  _run_browser_test "test:admin-e2e" "admin-e2e" || true
  smoke=$(_kv_str "$BROWSER_TEST_SLINE" smoke); interactions=$(_kv_str "$BROWSER_TEST_SLINE" interactions)
  if [ "$BROWSER_TEST_RC" -eq 0 ]; then
    dstatus admin-e2e suite=frontend engine=puppeteer status=ok smoke="${smoke:-?}" interactions="${interactions:-?}"
    dok "Admin E2E passed — smoke ${smoke:-?}, interactions ${interactions:-?} ✓"
  else
    dstatus admin-e2e suite=frontend engine=puppeteer status=failed smoke="${smoke:-?}" interactions="${interactions:-?}"
    _do_rollback "admin E2E tests failed — admin panel non-functional"
    ddie "Deploy failed: admin E2E tests did not pass. See log at $LOG_FILE"
  fi
}

test_csp_reporting() {
  dsection "Testing CSP violation reporting (curl)"

  # SITE_URL must be the external nginx URL (e.g. https://dev.andykeys.me:3001)
  # so curl reaches nginx and checks the real CSP headers.
  local test_url="${SITE_URL:-}"
  if [ -z "$test_url" ]; then
    dwarn "SITE_URL not set — skipping CSP test"
    dstatus csp engine=curl status=skipped reason=no-site-url
    return
  fi

  dinfo "CSP report-uri configured at /api/debug/csp-violations"
  dinfo "CSP violations will be logged when resources violate policy"

  # Check if CSP header includes report-uri
  local curl_opts=""
  if [ "$HEALTH_INSECURE" = "1" ]; then
    curl_opts="-sk"
  else
    curl_opts="-s"
  fi

  # The dev server can't reach its own public hostname (no hairpin NAT),
  # so without --resolve the curl times out silently and we wrongly report
  # CSP as missing. Force hostname → LAN_IP when LAN_IP is set (dev).
  local resolve_opt=""
  if [ -n "${LAN_IP:-}" ] && [ -n "${SITE_HOST:-}" ]; then
    resolve_opt="--resolve ${SITE_HOST}:${NGINX_PORT}:${LAN_IP}"
  fi

  local csp_header=$(curl $curl_opts $resolve_opt -I --max-time 5 "$test_url" 2>/dev/null | grep -i "content-security-policy" | head -1 || echo "")

  if [ -n "$csp_header" ]; then
    if echo "$csp_header" | grep -q "report-uri"; then
      dstatus csp engine=curl status=ok report-uri=present
      dok "CSP report-uri is configured ✓"
    else
      dstatus csp engine=curl status=warn report-uri=missing
      dwarn "CSP header present but report-uri not found"
      dinfo "  Full CSP header:"
      echo "$csp_header" | _log_cmd | sed 's/^/    /'
    fi
  else
    dstatus csp engine=curl status=warn header=missing
    dwarn "CSP header not found (not being sent by server)"
  fi
}

# Run the regression smoke suite against the live site.
# Reads globals: DEPLOY_ENV, SKIP_REGRESSION, REPO_DIR, COMPOSE_FILE,
#                BACKEND_SERVICE, LOG_FILE, SITE_HOST, NGINX_PORT, LAN_IP, DOMAIN.
# Sets REGRESSION_RC=0 on pass, 1 on failure. Triggers rollback on failure.
run_regression_tests() {
  REGRESSION_RC=0

  if [ "${SKIP_REGRESSION:-0}" = "1" ]; then
    dstatus regression engine=curl status=skipped reason=skip-flag
    dinfo "Regression smoke tests skipped (--skip-regression)"
    return 0
  fi

  dsection "Regression tests — HTTP smoke suite (live site) (curl)"

  # Capture so we can parse the [regression] summary and emit a normalised
  # suite=regression status line alongside the script's own output.
  local reg_out=""
  if [ "${DEPLOY_ENV:-}" = "dev" ]; then
    reg_out=$(bash "${REPO_DIR}/scripts/tests/test-regression.sh" \
      --base-url "https://${SITE_HOST}:${NGINX_PORT}" \
      --resolve "${SITE_HOST}:${NGINX_PORT}:${LAN_IP}" \
      --compose-file "$COMPOSE_FILE" \
      --service "$BACKEND_SERVICE" \
      --insecure \
      2>&1) || REGRESSION_RC=1
  elif [ -n "${DOMAIN:-}" ]; then
    reg_out=$(bash "${REPO_DIR}/scripts/tests/test-regression.sh" \
      --base-url "https://${DOMAIN}" \
      --resolve "${DOMAIN}:443:127.0.0.1" \
      --compose-file "$COMPOSE_FILE" \
      --service "$BACKEND_SERVICE" \
      2>&1) || REGRESSION_RC=1
  fi

  printf '%s\n' "$reg_out" | _log_cmd

  # Normalised summary line, consistent with the backend/frontend suites.
  local sline passed failed total
  sline=$(printf '%s\n' "$reg_out" | grep -E '^\[regression\]' | tail -1 || true)
  passed=$(_kv_num "$sline" passed); failed=$(_kv_num "$sline" failed); total=$(_kv_num "$sline" total)
  if [ "$REGRESSION_RC" -eq 0 ]; then
    dstatus regression suite=regression engine=curl status=ok tests="${total:-0}" passed="${passed:-0}" failed="${failed:-0}"
  else
    dstatus regression suite=regression engine=curl status=failed tests="${total:-0}" passed="${passed:-0}" failed="${failed:-0}"
  fi

  if [ "$REGRESSION_RC" -ne 0 ]; then
    _do_rollback "regression smoke tests failed"
  fi
}

# run_dev_seed
# Adds sample data on dev after a clean deploy (deploy.sh --seed). Skips if the
# deploy rolled back or regression failed. Never rolls back: a seeding failure
# leaves the deploy in place. Sets SEED_RC (0 when skipped). Always returns 0.
run_dev_seed() {
  SEED_RC=0
  if [ "${DEPLOY_ROLLED_BACK:-0}" = "1" ]; then
    dstatus seed status=skipped reason=rolled-back
    dwarn "Seeding skipped: the deploy rolled back"
    return 0
  fi
  if [ "${REGRESSION_RC:-0}" -ne 0 ]; then
    dstatus seed status=skipped reason=regression-failed
    dwarn "Seeding skipped: the regression tests failed"
    return 0
  fi
  dsection "Sample data"
  local out added skipped workspace problem
  out=$(cd "$REPO_DIR" && bash scripts/dev/seed-dev-data.sh 2>&1) || SEED_RC=$?
  printf '%s\n' "$out" >> "$LOG_FILE"
  added=$(printf '%s\n' "$out" | sed -n 's/^ *Seeded : \([0-9]*\).*/\1/p' | tail -1)
  skipped=$(printf '%s\n' "$out" | sed -n 's/^ *Skipped: \([0-9]*\).*/\1/p' | tail -1)
  workspace=$(printf '%s\n' "$out" | sed -n 's/^\[seed:workspace\] check=\([a-z]*\).*/\1/p' | tail -1)
  if [ "$SEED_RC" -eq 0 ]; then
    dstatus seed status=ok added="${added:-0}" skipped="${skipped:-0}" workspace="${workspace:-unknown}"
    dok "Sample data: ${added:-0} added, ${skipped:-0} already there"
    return 0
  fi
  dstatus seed status=failed exit="$SEED_RC" added="${added:-0}" workspace="${workspace:-unknown}"
  dwarn "Seeding failed (exit $SEED_RC). The deploy itself passed and stays. Problems:"
  printf '%s\n' "$out" | grep -E '\[FAIL\]|FAILED|ERROR|check=failed' | head -20 \
    | while IFS= read -r problem; do dwarn "  $problem"; done
  return 0
}
