#!/usr/bin/env bash
# test-deploy-skip-tests.sh — deploy.sh --skip-vitest / --skip-browser (#742)
#
# Runs the real run_post_deploy_tests with each suite replaced by a recorder.
#
# Usage:  bash scripts/tests/test-deploy-skip-tests.sh
# Needs:  bash. No Docker, no network, no server.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
# shellcheck source=scripts/tests/lib-common.sh
source "$ROOT/scripts/tests/lib-common.sh"
assert() { if eval "$2"; then pass "$1"; else fail "$1  [$2]"; printf '%s\n' "$OUT" | tail -n 12 | sed 's/^/      | /'; fi; }

echo "── prod refuses both flags before doing anything"
for f in --skip-vitest --skip-browser; do
  OUT=$(HOME="$WORK" bash "$ROOT/scripts/deploy/deploy.sh" --env prod "$f" 2>&1); RC=$?
  assert "prod $f" '[ "$RC" -eq 1 ] && [[ "$OUT" == *"$f is for dev only"* ]] && [[ "$OUT" != *"[deploy:"* ]]'
done

# run VAR=1… — a deploy's test phase under the same shell options
run() {
  OUT=$(env "$@" LOG_FILE="$WORK/log" bash -c '
    . "$1/scripts/deploy/deploy-lib.sh"
    set -euo pipefail
    RUN_VITEST=1 RUN_ERROR_LOGGER=1 RUN_PUBLIC_PAGES=1 RUN_ADMIN_E2E=1
    dwarn() { echo "WARN $*"; }
    run_deploy_tests() { echo "RAN vitest $1"; }
    for f in test_error_logger_all_pages test_error_logger_contracts check_public_page_js check_csp_violations check_admin_e2e_csp check_admin_e2e test_csp_reporting; do
      eval "$f() { echo RAN $f; }"
    done
    run_post_deploy_tests backend
    echo CONTINUED' _ "$ROOT" 2>&1)
}
ran() { grep -c "^RAN" <<<"$OUT"; }

echo "── which suites run"
run X=1
assert "no flags: all eight run, nothing says skipped" '[ "$(ran)" = 8 ] && [[ "$OUT" == *"RAN vitest backend"*CONTINUED* ]] && [[ "$OUT" != *skipped* ]]'
run SKIP_VITEST=1
assert "--skip-vitest: only Vitest is left out" '[ "$(ran)" = 7 ] && [[ "$OUT" != *"RAN vitest"* ]] && [[ "$OUT" == *"[deploy:vitest]"*"status=skipped reason=skip-flag"* ]]'
run SKIP_BROWSER=1
assert "--skip-browser: Vitest and the curl CSP check still run" '[ "$(ran)" = 2 ] && [[ "$OUT" == *"RAN vitest"*"RAN test_csp_reporting"*CONTINUED* ]]'
assert "  each of the six suites logs status=skipped" '[ "$(grep -cE "^\[deploy:(error-logger|error-logger-contracts|public-pages|csp-violations|admin-e2e-csp|admin-e2e)\].*status=skipped reason=skip-flag" <<<"$OUT")" = 6 ]'
run SKIP_VITEST=1 SKIP_BROWSER=1 SKIP_REGRESSION=1
assert "all three: one summary line for the report, history and push" '[ "$(ran)" = 1 ] && grep -qE "^\[deploy:tests\] step=[0-9]+ status=skipped suites=backend,browser,regression reason=skip-flag$" <<<"$OUT"'
assert "  and a warning, which the report email lists" '[[ "$OUT" == *"WARN Tests skipped on request: backend, browser, regression"* ]]'

echo ""
test_summary
