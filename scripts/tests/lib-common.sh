#!/usr/bin/env bash
# lib-common.sh — pass/fail counters and the summary line for script tests (#648)
#
# Source it near the top of a test, don't run it:
#   # shellcheck source=scripts/tests/lib-common.sh
#   source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib-common.sh"
# then call pass/fail for each check and end the script with test_summary,
# whose exit status (0 only when nothing failed) becomes the script's.
#
# t_pass/t_fail are the same counters, for tests that source a script with
# its own fail() (dev-cert.sh has one), which would replace this fail().

PASS=0; FAIL=0
t_pass() { PASS=$((PASS+1)); echo "  ✅ $1"; }
t_fail() { FAIL=$((FAIL+1)); echo "  ❌ $1"; }
pass() { t_pass "$1"; }
fail() { t_fail "$1"; }

# "Passed: N  Failed: N" is what CI logs and the deploy pipeline read; keep it exact
test_summary() {
  echo "Passed: $PASS  Failed: $FAIL"
  [ "$FAIL" -eq 0 ]
}
