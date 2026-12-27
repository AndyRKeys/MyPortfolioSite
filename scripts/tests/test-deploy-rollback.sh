#!/usr/bin/env bash
# test-deploy-rollback.sh — unit tests for deploy rollback target selection (#579)
#
# Sources the real deploy-lib.sh in a throwaway git repo with Docker/health
# calls stubbed out, then asserts which commit _do_rollback goes back to and
# that it never "rolls back" to the commit that just failed.
#
# Usage:  bash scripts/tests/test-deploy-rollback.sh
# Needs:  bash, git. No Docker, no network, no server.

set -uo pipefail

LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../deploy" && pwd)"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

# shellcheck source=scripts/tests/lib-common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib-common.sh"
assert_eq() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1 (expected '$3', got '$2')"; fi; }

# ── Fixture repo: c1 (old good) → c2 (previously deployed) → c3 (new, failing)
REPO_DIR="$WORK/repo"
git init -q -b main "$REPO_DIR"
git -C "$REPO_DIR" config user.email t@example.invalid
git -C "$REPO_DIR" config user.name test
for n in 1 2 3; do
  echo "$n" > "$REPO_DIR/f"; git -C "$REPO_DIR" add f; git -C "$REPO_DIR" commit -qm "c$n"
done
C1=$(git -C "$REPO_DIR" rev-parse HEAD~2)
C2=$(git -C "$REPO_DIR" rev-parse HEAD~1)
C3=$(git -C "$REPO_DIR" rev-parse HEAD)

# ── Load the real libraries, then stub everything that touches Docker/HTTP
export LOG_FILE="$WORK/deploy.log"; : > "$LOG_FILE"
# shellcheck source=/dev/null
. "$LIB_DIR/deploy-lib.sh"
set +e   # the library sets -e; tests inspect return codes themselves

STATUS_LOG="$WORK/status.log"
dstatus() { echo "$*" >> "$STATUS_LOG"; }
dinfo() { :; }; dok() { :; }; dwarn() { :; }; dfail() { echo "FAIL: $*" >> "$STATUS_LOG"; }
dc() { :; }
_perform_rollback_containers() { DEPLOY_ROLLED_BACK=1; }

# reset_case <head-sha> — fresh state for each scenario
reset_case() {
  git -C "$REPO_DIR" checkout -q -B main "$1"
  : > "$STATUS_LOG"
  DEPLOY_ROLLED_BACK=0; ROLLBACK_FROM_SHA=""; ROLLBACK_TO_SHA=""
  LAST_GOOD_STATE_FILE="$WORK/last-good"; rm -f "$LAST_GOOD_STATE_FILE"
  BRANCH=main; ROLLBACK_BRANCH=main; PRE_SHA=none; REGRESSION_RC=0
  SKIP_REGRESSION=0; SKIP_VITEST=0; SKIP_BROWSER=0
  rm -f "$REPO_DIR/.git/pre-deploy-sha"
}
head_sha() { git -C "$REPO_DIR" rev-parse HEAD; }

echo "── Rollback target selection"

# 1. The #579 bug: last-good was saved as the failing commit itself.
#    Must skip it and fall through to the pre-deploy commit.
reset_case "$C3"
_save_last_good_state main "$C3"
PRE_SHA="$C2"
_do_rollback "vitest failed" >/dev/null 2>&1
assert_eq "last-good == failing commit is skipped; rolls back to pre-deploy commit" "$(head_sha)" "$C2"
assert_eq "  ROLLBACK_TO_SHA reports the real target" "$ROLLBACK_TO_SHA" "$C2"
assert_eq "  ROLLBACK_FROM_SHA reports the failing commit" "$ROLLBACK_FROM_SHA" "$C3"
assert_eq "  marked as rolled back" "$DEPLOY_ROLLED_BACK" "1"

# 2. A genuine earlier last-good wins over the pre-deploy commit.
reset_case "$C3"
_save_last_good_state main "$C1"
PRE_SHA="$C2"
_do_rollback "regression failed" >/dev/null 2>&1
assert_eq "different last-good commit is used first" "$(head_sha)" "$C1"
grep -q "method=last-good-state" "$STATUS_LOG" && pass "  status line says method=last-good-state" || fail "  status line missing method=last-good-state"

# 3. Nothing different to go back to: no rollback, loud failure, not marked rolled back.
reset_case "$C3"
_save_last_good_state main "$C3"
PRE_SHA="$C3"
_do_rollback "vitest failed" >/dev/null 2>&1
assert_eq "no earlier commit → HEAD unchanged" "$(head_sha)" "$C3"
assert_eq "  DEPLOY_ROLLED_BACK stays 0 (report must say FAILED, not ROLLED BACK)" "$DEPLOY_ROLLED_BACK" "0"
grep -q "status=no-rollback-available" "$STATUS_LOG" && pass "  emits status=no-rollback-available" || fail "  no-rollback-available status missing"
grep -q "NO ROLLBACK PERFORMED" "$STATUS_LOG" && pass "  fails loudly" || fail "  loud failure message missing"

# 4. Restoring last-good state must not clobber the caller's BRANCH.
reset_case "$C3"
_save_last_good_state some-other-branch "$C1"
BRANCH=main
_restore_last_good_state >/dev/null
assert_eq "_restore_last_good_state leaves global BRANCH alone" "$BRANCH" "main"

echo "── Pre-deploy commit recording"

# 5. record_deploy_sha picks up the commit recorded by switch-branch.sh.
reset_case "$C3"
echo "$C2 main" > "$REPO_DIR/.git/pre-deploy-sha"
( cd "$REPO_DIR" && record_deploy_sha >/dev/null 2>&1; echo "$PRE_SHA $NEW_SHA" ) > "$WORK/out"
read -r got_pre got_new < "$WORK/out"
assert_eq "PRE_SHA comes from .git/pre-deploy-sha" "$got_pre" "$C2"
assert_eq "NEW_SHA is the deployed HEAD" "$got_new" "$C3"

# 6. Missing record → PRE_SHA falls back to HEAD (previous-commit method disabled).
reset_case "$C3"
( cd "$REPO_DIR" && record_deploy_sha >/dev/null 2>&1; echo "$PRE_SHA" ) > "$WORK/out"
assert_eq "no record → PRE_SHA = HEAD" "$(cat "$WORK/out")" "$C3"

echo "── Last-good is saved only after a fully passing deploy"

# 7. mark_deploy_good saves on success…
reset_case "$C3"
mark_deploy_good >/dev/null 2>&1
assert_eq "successful deploy saves HEAD as last-good" "$(_restore_last_good_state | awk '{print $2}')" "$C3"

# 8. …but not after a regression failure or a rollback.
reset_case "$C3"; _save_last_good_state main "$C1"; REGRESSION_RC=1
mark_deploy_good >/dev/null 2>&1
assert_eq "regression failure leaves last-good untouched" "$(_restore_last_good_state | awk '{print $2}')" "$C1"
reset_case "$C3"; _save_last_good_state main "$C1"; DEPLOY_ROLLED_BACK=1
mark_deploy_good >/dev/null 2>&1
assert_eq "rolled-back deploy leaves last-good untouched" "$(_restore_last_good_state | awk '{print $2}')" "$C1"

# …nor when tests were skipped (#742): nothing says that commit is safe to go back to.
for v in SKIP_REGRESSION SKIP_VITEST SKIP_BROWSER; do
  reset_case "$C3"; _save_last_good_state main "$C1"; printf -v "$v" 1
  mark_deploy_good >/dev/null 2>&1
  assert_eq "$v leaves last-good untouched" "$(_restore_last_good_state | awk '{print $2}')" "$C1"
done
assert_eq "  and says why" "$(grep -c "last-good status=unchanged reason=tests-skipped" "$STATUS_LOG")" 1

# 9. wait_for_health must no longer save last-good (static check — it needs HTTP).
if declare -f wait_for_health | grep -q "_save_last_good_state"; then
  fail "wait_for_health still saves last-good state"
else
  pass "wait_for_health does not save last-good state"
fi

echo "── Final verdict after a rollback (#584)"

# The real print_deploy_status renders the banner the history parser reads.
DEPLOY_SH="$LIB_DIR/deploy.sh"
print_deploy_report() { echo "REPORT: $*"; }
eval "$(sed -n '/^_deploy_exit_handler() {/,/^}/p' "$DEPLOY_SH")"

# 10. Check failed → rollback succeeded → ddie: EXIT trap must say ROLLED BACK
DEPLOY_ENV=dev; _DEPLOY_REPORT_PRINTED=0
DEPLOY_ROLLED_BACK=1; ROLLBACK_FROM_SHA="$C3"; ROLLBACK_TO_SHA="$C2"
out=$(_deploy_exit_handler 2>&1)
grep -q "DEPLOY ROLLED BACK — dev" <<<"$out" && pass "exit trap after a rollback prints DEPLOY ROLLED BACK" || fail "exit trap after a rollback did not print ROLLED BACK: $out"
grep -q "REPORT: dev — ROLLED BACK ${C3:0:7} → ${C2:0:7}" <<<"$out" && pass "  report title shows from → to" || fail "  report title missing from → to"
! grep -q "DEPLOY FAILED" <<<"$out" && pass "  and not DEPLOY FAILED" || fail "  still prints DEPLOY FAILED"

# 11. Failure with no rollback still reports FAILED
_DEPLOY_REPORT_PRINTED=0; DEPLOY_ROLLED_BACK=0
out=$(_deploy_exit_handler 2>&1)
grep -q "DEPLOY FAILED — dev" <<<"$out" && pass "exit trap without a rollback still prints DEPLOY FAILED" || fail "exit trap without rollback: $out"

# 12. Manual --rollback path reports through the shared verdict, never the trap
sed -n '/^if \[ -n "\$ROLLBACK_SHA" \]; then/,/^fi/p' "$DEPLOY_SH" | grep -q "print_rolled_back_verdict" \
  && pass "manual --rollback path prints the rolled-back verdict" || fail "manual --rollback path does not use print_rolled_back_verdict"

echo
test_summary
