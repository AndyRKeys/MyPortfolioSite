#!/usr/bin/env bash
# test-deploy-daemon.sh — deploy daemon branch deploys and .git ownership check (#627)
#
# Sources the real deploy-daemon.sh (which defines its functions without
# starting the poll loop) against throwaway repos whose switch-branch.sh and
# deploy.sh are stubs that only record how they were called. Then runs the
# real switch-branch.sh against a throwaway git remote for the ownership check.
#
# Usage:  bash scripts/tests/test-deploy-daemon.sh
# Needs:  bash, git, jq. No Docker, no network, no server — never touches
#         ~/deploy-queue, ~/logs or the real repos.

set -uo pipefail

DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../deploy" && pwd)"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

PASS=0; FAIL=0
pass() { PASS=$((PASS+1)); echo "  ✅ $1"; }
fail() { FAIL=$((FAIL+1)); echo "  ❌ $1"; }
assert_eq() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1 (expected '$3', got '$2')"; fi; }
assert_grep() { if grep -qE -- "$2" "$3"; then pass "$1"; else fail "$1 (no /$2/ in $3)"; sed 's/^/      | /' "$3" | tail -n 15; fi; }
assert_no_grep() { if grep -qE -- "$2" "$3"; then fail "$1 (unexpected /$2/ in $3)"; else pass "$1"; fi; }

# ── Fixture repos with stubbed switch-branch.sh / deploy.sh
CALLS="$WORK/calls.log"
make_stub_repo() {
  local repo="$1"
  mkdir -p "$repo/scripts/deploy"
  git init -q "$repo"
  cat > "$repo/scripts/deploy/switch-branch.sh" <<EOF
#!/usr/bin/env bash
echo "switch \$*" >> "$CALLS"
echo "[INFO][switch-branch] stub branch='\$1'"
exit \$(cat "$WORK/switch-rc" 2>/dev/null || echo 0)
EOF
  cat > "$repo/scripts/deploy/deploy.sh" <<EOF
#!/usr/bin/env bash
echo "deploy \$*" >> "$CALLS"
EOF
}
make_stub_repo "$WORK/dev"
make_stub_repo "$WORK/prod"

export DEPLOY_DAEMON_QUEUE_DIR="$WORK/queue"
export DEPLOY_DAEMON_REPO_DEV="$WORK/dev"
export DEPLOY_DAEMON_REPO_PROD="$WORK/prod"
export DEPLOY_DAEMON_LOG_DIR="$WORK/logs"
export DEPLOY_DAEMON_LOCK_FILE="$WORK/lock"
mkdir -p "$DEPLOY_DAEMON_QUEUE_DIR"

# shellcheck source=/dev/null
. "$DEPLOY_DIR/deploy-daemon.sh"
set +e   # the daemon sets -e; tests inspect results themselves

DEV_LOG="$WORK/logs/dev-deploy.log"

reset_case() {
  : > "$CALLS"; rm -rf "$WORK/logs" "$WORK/pwned"; echo 0 > "$WORK/switch-rc"
  unset GIT_OWNERSHIP_EXPECT_UID
}

# run_trigger <json> — write a trigger file and process it, as the poll loop does
run_trigger() {
  local f="$DEPLOY_DAEMON_QUEUE_DIR/$(date +%s%N)-test.json"
  printf '%s' "$1" > "$f"
  process_request "$f" > "$WORK/journal.log" 2>&1
  LAST_RC=$?
  [ -e "$f" ] && TRIGGER_LEFT=1 || TRIGGER_LEFT=0
  DEPLOY_LOG=""
}

calls() { tr '\n' '|' < "$CALLS" | sed 's/|$//'; }

echo "── Branch deploys"

reset_case
run_trigger '{"env":"dev","branch":"feature/issue-627-x","requested_at":"t"}'
assert_eq "dev + branch: switch runs BEFORE deploy, both with the branch" "$(calls)" \
  "switch feature/issue-627-x $WORK/dev|deploy --env dev feature/issue-627-x"
assert_eq "  trigger file removed" "$TRIGGER_LEFT" "0"
assert_eq "  returns 0" "$LAST_RC" "0"
assert_grep "  deploy log names the branch being switched to" "\[deploy-daemon\] switching env=dev branch=feature/issue-627-x" "$DEV_LOG"
assert_grep "  switch-branch output goes to the deploy log (dashboard shows it)" "stub branch='feature/issue-627-x'" "$DEV_LOG"

reset_case
echo 4 > "$WORK/switch-rc"
run_trigger '{"env":"dev","branch":"feature/issue-627-x"}'
assert_eq "failed switch: deploy.sh is NOT run" "$(calls)" "switch feature/issue-627-x $WORK/dev"
assert_grep "  log says switch failed with branch and exit code" "\[deploy-daemon\] switch failed branch=feature/issue-627-x env=dev rc=4" "$DEV_LOG"
assert_grep "  journal says so too" "switch failed branch=feature/issue-627-x" "$WORK/journal.log"
# These banners are what the admin console matches: START_RE opens a history
# entry (deployLogParser.js), SENTINEL_RE ends the live stream (deployQueue.js)
assert_grep "  start banner the dashboard history expects" "║ +🚀 +Dev Deploy +— +[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9:]{8}" "$DEV_LOG"
assert_grep "  DEPLOY FAILED banner ends the dashboard stream" "║ +❌ +DEPLOY FAILED +— +dev +— +[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9:]{8}" "$DEV_LOG"

echo "── Unsafe branch names are refused before any script runs"
for bad in 'dev;touch PWNED' '$(touch PWNED)' '`touch PWNED`' '../etc' 'a..b' '--rollback' 'dev main' "dev
main"; do
  reset_case
  bad_json=$(jq -cn --arg b "${bad//PWNED/$WORK/pwned}" '{env:"dev",branch:$b}')
  run_trigger "$bad_json"
  label=$(printf '%q' "$bad")
  assert_eq "refused $label: nothing called" "$(calls)" ""
  [ -e "$WORK/pwned" ] && fail "  $label executed a command" || pass "  $label did not execute anything"
  assert_grep "  $label: refusal logged for the dashboard" "refused unsafe branch name env=dev" "$DEV_LOG"
  assert_grep "  $label: stream-ending FAILED banner written" "DEPLOY FAILED — dev —" "$DEV_LOG"
done

echo "── Old triggers and prod"

reset_case
run_trigger '{"env":"dev","requested_at":"2026-07-01T00:00:00Z"}'
assert_eq "old dev trigger without branch: switches to and deploys dev" "$(calls)" \
  "switch dev $WORK/dev|deploy --env dev dev"

reset_case
run_trigger '{"env":"prod"}'
assert_eq "old prod trigger without branch: switches to and deploys main" "$(calls)" \
  "switch main $WORK/prod|deploy --env prod main"

reset_case
run_trigger '{"env":"prod","branch":"dev"}'
assert_eq "prod ignores a requested branch and deploys main" "$(calls)" \
  "switch main $WORK/prod|deploy --env prod main"
assert_grep "  says so in the journal" "prod ignores requested branch" "$WORK/journal.log"

echo "── Rollback (unchanged: no branch switch)"

reset_case
run_trigger '{"env":"dev","rollback_sha":"abc1234","branch":"feature/ignored"}'
assert_eq "rollback runs deploy.sh --rollback only, never switch-branch" "$(calls)" \
  "deploy --env dev --rollback abc1234"

echo "── Bad triggers"

reset_case
run_trigger '{"branch":"dev"}'
assert_eq "missing env: nothing run" "$(calls)" ""
reset_case
run_trigger '{"env":"staging"}'
assert_eq "unknown env: nothing run" "$(calls)" ""
reset_case
run_trigger 'not json'
assert_eq "unparseable trigger: nothing run, daemon survives" "$(calls)|rc=$LAST_RC" "|rc=0"

echo "── .git ownership in the daemon"

reset_case
export GIT_OWNERSHIP_EXPECT_UID=99999   # every file looks foreign
run_trigger '{"env":"dev","branch":"dev"}'
assert_eq "foreign-owned .git: switch and deploy NOT run" "$(calls)" ""
assert_grep "  deploy log names the chown fix" "sudo chown -R $(id -un):$(id -gn) $WORK/dev/.git" "$DEV_LOG"
assert_grep "  deploy log says why" "reason=git-ownership" "$DEV_LOG"
assert_grep "  FAILED banner written" "DEPLOY FAILED — dev —" "$DEV_LOG"
reset_case
export GIT_OWNERSHIP_EXPECT_UID=99999
run_trigger '{"env":"dev","rollback_sha":"abc1234"}'
assert_eq "foreign-owned .git: rollback NOT run either" "$(calls)" ""
unset GIT_OWNERSHIP_EXPECT_UID

echo "── switch-branch.sh (real script, throwaway remote)"

git init -q --bare -b dev "$WORK/origin.git"
git clone -q "$WORK/origin.git" "$WORK/seed" 2>/dev/null
git -C "$WORK/seed" -c user.email=t@example.invalid -c user.name=t commit -q --allow-empty -m c1
git -C "$WORK/seed" push -q origin HEAD:dev HEAD:refs/heads/feature/x 2>/dev/null
git clone -q -b dev "$WORK/origin.git" "$WORK/target" 2>/dev/null

GIT_OWNERSHIP_EXPECT_UID=99999 bash "$DEPLOY_DIR/switch-branch.sh" feature/x "$WORK/target" > "$WORK/sb.out" 2>&1
assert_eq "foreign-owned .git: switch-branch.sh exits 5" "$?" "5"
assert_grep "  prints the exact chown fix" "Fix: sudo chown -R $(id -un):$(id -gn) $WORK/target/.git" "$WORK/sb.out"
assert_no_grep "  stops before trying git fetch" "Fetching origin" "$WORK/sb.out"

bash "$DEPLOY_DIR/switch-branch.sh" feature/x "$WORK/target" > "$WORK/sb.out" 2>&1
assert_eq "clean .git: switch-branch.sh switches (exit 0)" "$?" "0"
assert_eq "  now on feature/x" "$(git -C "$WORK/target" symbolic-ref --short HEAD)" "feature/x"
foreign=$(find "$WORK/target/.git" ! -uid "$(id -u)" | wc -l | tr -d ' ')
assert_eq "  fetch left no files owned by anyone else" "$foreign" "0"

echo ""
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
