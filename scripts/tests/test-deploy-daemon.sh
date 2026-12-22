#!/usr/bin/env bash
# test-deploy-daemon.sh — deploy daemon branch deploys and .git ownership check
# (#627), run IDs and refusal banners for the dashboard stream (#632), the
# crash-safe flock lock (#631), and deploy options and the features file (#616).
#
# Sources the real deploy-daemon.sh (which defines its functions without
# starting the poll loop) against throwaway repos whose switch-branch.sh and
# deploy.sh are stubs that only record how they were called. Then runs the
# real switch-branch.sh against a throwaway git remote for the ownership check.
#
# Usage:  bash scripts/tests/test-deploy-daemon.sh
# Needs:  bash, git, jq, flock. No Docker, no network, no server — never touches
#         ~/deploy-queue, ~/logs or the real repos.

set -uo pipefail

DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../deploy" && pwd)"
WORK=$(mktemp -d)
BG_PIDS=()
cleanup() {
  local p
  for p in "${BG_PIDS[@]}"; do kill -9 "$p" 2>/dev/null; done
  chmod -R u+w "$WORK" 2>/dev/null
  rm -rf "$WORK"
}
trap cleanup EXIT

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
echo "\${DEPLOY_LOG_ROTATED:-unset}" > "$WORK/rotated-flag"
EOF
}
make_stub_repo "$WORK/dev"
make_stub_repo "$WORK/prod"
# Each repo starts on its env's deploy branch (no commits needed for symbolic-ref)
git -C "$WORK/dev"  symbolic-ref HEAD refs/heads/dev
git -C "$WORK/prod" symbolic-ref HEAD refs/heads/main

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

echo "── Deploy options (#616): fixed flags, re-checked here"

reset_case
run_trigger '{"env":"dev","branch":"dev","options":{"seed":true}}'
assert_eq "dev seed: deploy.sh gets --seed" "$(calls)" "switch dev $WORK/dev|deploy --env dev dev --seed"
assert_grep "  deploy log names the options and the flags passed" "\[deploy-daemon\] deploy env=dev branch=dev options=seed flags=--seed" "$DEV_LOG"
assert_grep "  journal names the flags" "triggering deploy env=dev branch=dev run=- flags=--seed" "$WORK/journal.log"

reset_case
run_trigger '{"env":"dev","branch":"feature/x","options":{"skip_regression":true,"dry_run":true,"seed":true}}'
assert_eq "dev, all three: fixed flags in a fixed order" "$(calls)" \
  "switch feature/x $WORK/dev|deploy --env dev feature/x --seed --dry-run --skip-regression"

reset_case
run_trigger '{"env":"dev","branch":"dev","options":{"dry_run":true}}'
assert_eq "dev dry run: --dry-run only" "$(calls)" "switch dev $WORK/dev|deploy --env dev dev --dry-run"

reset_case
run_trigger '{"env":"dev","branch":"dev","options":{"seed":false,"dry_run":false,"skip_regression":false}}'
assert_eq "all false: no flags" "$(calls)" "switch dev $WORK/dev|deploy --env dev dev"
assert_grep "  logged as options=none flags=none" "options=none flags=none" "$DEV_LOG"

reset_case
run_trigger '{"env":"dev","branch":"dev","options":null}'
assert_eq "options null: no flags" "$(calls)" "switch dev $WORK/dev|deploy --env dev dev"

reset_case
run_trigger '{"env":"dev","branch":"dev","options":{}}'
assert_eq "options {}: no flags" "$(calls)" "switch dev $WORK/dev|deploy --env dev dev"

reset_case
run_trigger '{"env":"prod","options":{"dry_run":true}}'
assert_eq "prod dry run: --dry-run" "$(calls)" "switch main $WORK/prod|deploy --env prod main --dry-run"

for opt in seed skip_regression; do
  reset_case
  run_trigger "{\"env\":\"prod\",\"options\":{\"$opt\":true}}"
  assert_eq "prod $opt: refused, nothing run (not even the switch)" "$(calls)" ""
  assert_grep "  prod $opt: reason in the deploy log" "refused deploy options env=prod branch=main reason=option $opt is for dev only — deploy NOT run" "$WORK/logs/prod-deploy.log"
  assert_grep "  prod $opt: FAILED banner ends the stream" "DEPLOY FAILED — prod —" "$WORK/logs/prod-deploy.log"
done

for bad in '{"seed":"true"}' '{"seed":1}' '{"seed":"--rollback abc"}' '{"dry_run":null}' '"--seed"' '["seed"]' 'true' \
           '{"quiet":true}' '{"rollback":true}' '{"seed; touch PWNED":true}' '{"$(touch PWNED)":true}'; do
  reset_case
  json=$(jq -cn --argjson o "${bad//PWNED/$WORK/pwned}" '{env:"dev",branch:"dev",options:$o}')
  run_trigger "$json"
  assert_eq "options $bad: refused, nothing run" "$(calls)" ""
  [ -e "$WORK/pwned" ] && fail "  $bad executed a command" || pass "  $bad did not execute anything"
  assert_grep "  $bad: refusal reason in the deploy log" "refused deploy options env=dev" "$DEV_LOG"
  assert_grep "  $bad: FAILED banner" "DEPLOY FAILED — dev —" "$DEV_LOG"
done

reset_case
run_trigger '{"env":"dev","rollback_sha":"abc1234","options":{"seed":true,"dry_run":true}}'
assert_eq "rollback with options: options ignored, plain rollback" "$(calls)" "deploy --env dev --rollback abc1234"
assert_grep "  says the options were ignored" "rollback env=dev ignores deploy options" "$DEV_LOG"

QUEUE_DIR_SAVED="$QUEUE_DIR"; QUEUE_DIR="$WORK/features"; mkdir -p "$QUEUE_DIR"
write_daemon_features > "$WORK/features.log" 2>&1
assert_grep "features file says deploy_options=1" "^deploy_options=1$" "$QUEUE_DIR/.daemon-features"
assert_grep "  journal says it was written" "features file written .*deploy_options=1" "$WORK/features.log"
assert_eq "  no temp file left" "$(ls -A "$QUEUE_DIR" | tr '\n' ' ')" ".daemon-features "
rm -f "$QUEUE_DIR/.daemon-features"; chmod a-w "$QUEUE_DIR"
if [ "$(id -u)" -ne 0 ]; then
  write_daemon_features > "$WORK/features.log" 2>&1; rc=$?
  assert_eq "  unwritable queue dir: no failure (daemon keeps running)" "$rc" "0"
  assert_grep "  and a WARN that options will be refused" "WARN: could not write .*refuse deploy options" "$WORK/features.log"
fi
chmod u+w "$QUEUE_DIR"; QUEUE_DIR="$QUEUE_DIR_SAVED"

echo "── Rollback: on the deploy branch, no switch; elsewhere, switch first (#629 review)"

reset_case
run_trigger '{"env":"dev","rollback_sha":"abc1234","branch":"feature/ignored"}'
assert_eq "repo on dev: rollback runs deploy.sh --rollback only, no switch" "$(calls)" \
  "deploy --env dev --rollback abc1234"
assert_grep "  log says no switch was needed" "rollback env=dev sha=abc1234 — repo already on dev, no switch" "$DEV_LOG"

reset_case
git -C "$WORK/dev" symbolic-ref HEAD refs/heads/feature/x
run_trigger '{"env":"dev","rollback_sha":"abc1234"}'
assert_eq "repo on a feature branch: switch to dev BEFORE the rollback" "$(calls)" \
  "switch dev $WORK/dev|deploy --env dev --rollback abc1234"
assert_grep "  log names the branch it was on" "repo is on feature/x, not dev; switching to dev first" "$DEV_LOG"
assert_grep "  switch-branch output goes to the deploy log" "stub branch='dev'" "$DEV_LOG"

reset_case
echo 4 > "$WORK/switch-rc"
run_trigger '{"env":"dev","rollback_sha":"abc1234"}'
assert_eq "switch to dev fails: rollback NOT run (feature branch never reset)" "$(calls)" "switch dev $WORK/dev"
assert_grep "  log says why, with exit code" "\[deploy-daemon\] switch failed branch=dev env=dev rc=4 — rollback NOT run" "$DEV_LOG"
assert_grep "  start banner for Deploy history" "║ +🚀 +Dev Deploy +— " "$DEV_LOG"
assert_grep "  DEPLOY FAILED banner ends the dashboard stream" "║ +❌ +DEPLOY FAILED +— +dev +— " "$DEV_LOG"

reset_case
git -C "$WORK/dev" update-ref -d HEAD 2>/dev/null; printf '%s\n' 0123456789abcdef0123456789abcdef01234567 > "$WORK/dev/.git/HEAD"
run_trigger '{"env":"dev","rollback_sha":"abc1234"}'
assert_eq "detached HEAD: switch to dev before the rollback" "$(calls)" \
  "switch dev $WORK/dev|deploy --env dev --rollback abc1234"
git -C "$WORK/dev" symbolic-ref HEAD refs/heads/dev

reset_case
run_trigger '{"env":"prod","rollback_sha":"abc1234"}'
assert_eq "prod on main: rollback without a switch" "$(calls)" "deploy --env prod --rollback abc1234"
reset_case
git -C "$WORK/prod" symbolic-ref HEAD refs/heads/dev
run_trigger '{"env":"prod","rollback_sha":"abc1234"}'
assert_eq "prod not on main: switch to main before the rollback" "$(calls)" \
  "switch main $WORK/prod|deploy --env prod --rollback abc1234"
git -C "$WORK/prod" symbolic-ref HEAD refs/heads/main

echo "── Log rotation happens once per run: the daemon's, not deploy.sh's (#629 review)"

reset_case; rm -f "$WORK/rotated-flag"
run_trigger '{"env":"dev","branch":"dev"}'
assert_eq "repo without rotate-log.sh: deploy.sh told to rotate itself" "$(cat "$WORK/rotated-flag")" "0"
reset_case; rm -f "$WORK/rotated-flag"
mkdir -p "$WORK/dev/scripts/ops"
cp "$DEPLOY_DIR/../ops/rotate-log.sh" "$WORK/dev/scripts/ops/rotate-log.sh"
run_trigger '{"env":"dev","branch":"dev"}'
assert_eq "daemon rotated: deploy.sh gets DEPLOY_LOG_ROTATED=1" "$(cat "$WORK/rotated-flag")" "1"
reset_case; rm -f "$WORK/rotated-flag"
run_trigger '{"env":"dev","rollback_sha":"abc1234"}'
assert_eq "  rollbacks too" "$(cat "$WORK/rotated-flag")" "1"
rm -rf "$WORK/dev/scripts/ops"

# The real deploy.sh: skips its rotation only when told. A stub docker that
# fails makes it stop at its first prerequisite check, right after rotating.
DH="$WORK/deploy-home"; mkdir -p "$DH/logs" "$WORK/nodocker"
printf '#!/bin/sh\nexit 1\n' > "$WORK/nodocker/docker"; chmod +x "$WORK/nodocker/docker"
run_real_deploy() {
  rm -f "$DH/logs/"*; printf 'old run line\n%.0s' {1..20} > "$DH/logs/dev-deploy.log"
  env HOME="$DH" PATH="$WORK/nodocker:$PATH" ROTATE_MAX_BYTES=10 "$@" \
    bash "$DEPLOY_DIR/deploy.sh" --env dev --quiet > "$WORK/real-deploy.out" 2>&1
}
run_real_deploy DEPLOY_LOG_ROTATED=1
[ ! -e "$DH/logs/dev-deploy.log.1" ] && pass "real deploy.sh with DEPLOY_LOG_ROTATED=1: log NOT rotated again" || fail "real deploy.sh rotated despite DEPLOY_LOG_ROTATED=1"
assert_grep "  says why in the log" "\[deploy:log-rotate\] step=[0-9]+ skip file=.* reason=rotated-by-daemon" "$DH/logs/dev-deploy.log"
run_real_deploy
[ -e "$DH/logs/dev-deploy.log.1" ] && pass "real deploy.sh run by hand (no flag): log rotated as before" || { fail "real deploy.sh by hand did not rotate"; tail -5 "$WORK/real-deploy.out"; }

echo "── Bad triggers"

reset_case
run_trigger '{"branch":"dev"}'
assert_eq "missing env: nothing run" "$(calls)" ""
reset_case
run_trigger '{"env":"staging"}'
assert_eq "unknown env: nothing run" "$(calls)" ""
[ -e "$WORK/logs/staging-deploy.log" ] && fail "  unknown env created a log file" || pass "  unknown env: no log file created from the env name"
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
git -C "$WORK/dev" symbolic-ref HEAD refs/heads/feature/x
run_trigger '{"env":"dev","rollback_sha":"abc1234"}'
assert_eq "foreign-owned .git: rollback NOT run either (nor its switch)" "$(calls)" ""
git -C "$WORK/dev" symbolic-ref HEAD refs/heads/dev
unset GIT_OWNERSHIP_EXPECT_UID

echo "── Run IDs: every request's output starts with its marker (#632)"

RUN_ID=11111111-2222-3333-4444-555555555555
# line_no <regex> <file> — first matching line number (0 if none)
line_no() { grep -nE -- "$1" "$2" | head -n1 | cut -d: -f1 | grep . || echo 0; }

reset_case
run_trigger "{\"env\":\"dev\",\"branch\":\"dev\",\"run_id\":\"$RUN_ID\"}"
assert_grep "deploy: run marker in the deploy log" "\[deploy-daemon\] run=$RUN_ID env=dev kind=deploy" "$DEV_LOG"
m=$(line_no "run=$RUN_ID" "$DEV_LOG"); s=$(line_no "switching env=dev" "$DEV_LOG")
[ "$m" -gt 0 ] && [ "$m" -lt "$s" ] && pass "  marker comes before the run's own output" || fail "  marker line $m not before switch line $s"

reset_case
run_trigger "{\"env\":\"dev\",\"rollback_sha\":\"abc1234\",\"run_id\":\"$RUN_ID\"}"
assert_grep "rollback: run marker in the deploy log" "\[deploy-daemon\] run=$RUN_ID env=dev kind=rollback" "$DEV_LOG"
assert_eq "  rollback still runs" "$(calls)" "deploy --env dev --rollback abc1234"

reset_case
run_trigger "{\"env\":\"dev\",\"branch\":\"a..b\",\"run_id\":\"$RUN_ID\"}"
m=$(line_no "run=$RUN_ID" "$DEV_LOG"); f=$(line_no "DEPLOY FAILED — dev —" "$DEV_LOG")
[ "$m" -gt 0 ] && [ "$m" -lt "$f" ] && pass "refusal: marker precedes the FAILED banner (stream ends on its own run)" || fail "refusal: marker line $m, FAILED line $f"
b=$(line_no "🚀 +Dev Deploy" "$DEV_LOG"); r=$(line_no "refused unsafe branch name" "$DEV_LOG")
[ "$b" -lt "$r" ] && [ "$r" -lt "$f" ] && pass "  reason sits between the start and FAILED banners (shows in Deploy history)" || fail "  start $b, reason $r, FAILED $f"

reset_case
run_trigger '{"env":"dev","branch":"dev","run_id":"$(touch PWNED)"}'
assert_grep "malformed run_id: ignored, logged as run=-" "\[deploy-daemon\] run=- env=dev" "$DEV_LOG"
assert_grep "  journal says it was ignored" "ignoring malformed run_id" "$WORK/journal.log"
assert_eq "  deploy still runs" "$(calls)" "switch dev $WORK/dev|deploy --env dev dev"

reset_case
run_trigger '{"env":"dev","branch":"dev"}'
assert_grep "trigger without run_id (older backend): marker run=-" "\[deploy-daemon\] run=- env=dev kind=deploy" "$DEV_LOG"

echo "── Trigger that can't be removed is reported to the dashboard (#632)"

if [ "$(id -u)" -eq 0 ]; then
  echo "  (skipped: running as root, a read-only queue dir doesn't stop root)"
else
  reset_case
  UNREMOVABLE_REPORTED=""
  f="$DEPLOY_DAEMON_QUEUE_DIR/0000-stuck.json"
  printf '{"env":"dev","branch":"dev","run_id":"%s"}' "$RUN_ID" > "$f"
  chmod a-w "$DEPLOY_DAEMON_QUEUE_DIR"
  process_request "$f" > "$WORK/journal.log" 2>&1; rc=$?
  assert_eq "unremovable trigger: returns 2 (daemon backs off)" "$rc" "2"
  assert_eq "  nothing run" "$(calls)" ""
  assert_grep "  journal names the chown fix" "cannot remove trigger .*sudo chown" "$WORK/journal.log"
  assert_grep "  deploy log: marker for this run" "\[deploy-daemon\] run=$RUN_ID env=dev kind=deploy" "$DEV_LOG"
  assert_grep "  deploy log: reason" "refused env=dev run=$RUN_ID reason=trigger-not-removable" "$DEV_LOG"
  assert_grep "  deploy log: FAILED banner ends the stream" "DEPLOY FAILED — dev —" "$DEV_LOG"
  process_request "$f" > "$WORK/journal.log" 2>&1
  assert_eq "  retry does not write a second FAILED run" "$(grep -c 'DEPLOY FAILED' "$DEV_LOG")" "1"
  chmod u+w "$DEPLOY_DAEMON_QUEUE_DIR"; rm -f "$f"
  DEPLOY_LOG=""
fi

echo "── Daemon lock: flock, released when the holder dies (#631)"

LOCK="$DEPLOY_DAEMON_LOCK_FILE"
# wait_for <regex> <file> [tenths] — poll until the file matches
wait_for() {
  local i
  for ((i = 0; i < ${3:-100}; i++)); do
    grep -qE -- "$1" "$2" 2>/dev/null && return 0
    sleep 0.1
  done
  return 1
}
start_daemon() {   # start_daemon <journal file> — sets DPID
  DEPLOY_DAEMON_POLL_SECONDS=0.2 bash "$DEPLOY_DIR/deploy-daemon.sh" > "$1" 2>&1 &
  DPID=$!; BG_PIDS+=("$DPID")
}
queue() { printf '%s' "$1" > "$DEPLOY_DAEMON_QUEUE_DIR/$(date +%s%N)-dev.json"; }

reset_case
rm -f "$LOCK" "$DEPLOY_DAEMON_QUEUE_DIR"/*.json
start_daemon "$WORK/d1.log"
wait_for "lock acquired" "$WORK/d1.log" && pass "daemon takes the lock at start" || fail "daemon never logged 'lock acquired'"
wait_for "features file written" "$WORK/d1.log" && pass "daemon writes the features file after taking the lock (#616)" || fail "daemon never wrote the features file"
assert_grep "  file is in the queue dir" "^deploy_options=1$" "$DEPLOY_DAEMON_QUEUE_DIR/.daemon-features"
kill -9 "$DPID"; wait "$DPID" 2>/dev/null
[ -e "$LOCK" ] && pass "  SIGKILL leaves the lock file behind (as a crash or power cut does)" || fail "  lock file missing after SIGKILL"

queue '{"env":"dev","branch":"dev","run_id":"22222222-aaaa"}'
start_daemon "$WORK/d2.log"
if wait_for "^deploy --env dev dev" "$CALLS" 100; then
  pass "stale lock left by a killed daemon does NOT block the next trigger"
else
  fail "stale lock blocked the next trigger"; sed 's/^/      | /' "$WORK/d2.log"
fi
assert_grep "  journal explains the takeover" "left by an earlier daemon that is no longer running" "$WORK/d2.log"
kill -9 "$DPID"; wait "$DPID" 2>/dev/null

reset_case
touch "$LOCK"     # the pre-#631 daemon's leftover touch file
queue '{"env":"dev","branch":"dev"}'
start_daemon "$WORK/d3.log"
wait_for "^deploy --env dev dev" "$CALLS" 100 && pass "old-style leftover lock file does not block either" || fail "old-style lock file blocked the trigger"
kill -9 "$DPID"; wait "$DPID" 2>/dev/null

reset_case
# A live holder (another daemon instance): flock held by a running process
( exec 9>> "$LOCK"; flock 9; printf '%s\n' "$BASHPID" > "$LOCK"; sleep 60 9>&- ) &
HOLDER=$!; BG_PIDS+=("$HOLDER")
sleep 0.3
queue '{"env":"dev","branch":"dev"}'
start_daemon "$WORK/d4.log"
wait_for "lock held by another live daemon" "$WORK/d4.log" 50 && pass "live lock: second daemon says it is waiting" || fail "live lock: no 'lock held' line"
sleep 1.5
assert_eq "  live lock: no trigger runs while it is held" "$(calls)" ""
left=$(ls "$DEPLOY_DAEMON_QUEUE_DIR"/*.json 2>/dev/null | wc -l | tr -d ' ')
assert_eq "  live lock: trigger left queued, not dropped" "$left" "1"
kill -9 "$HOLDER"; wait "$HOLDER" 2>/dev/null
wait_for "^deploy --env dev dev" "$CALLS" 100 && pass "  holder dies: waiting daemon takes over and runs the trigger" || fail "  waiting daemon never ran the trigger"
assert_grep "  journal says the lock was released" "lock released by the other daemon" "$WORK/d4.log"
kill -9 "$DPID"; wait "$DPID" 2>/dev/null

echo "── Which code the daemon runs (#629 review)"

DAEMON_DIR_SAVED="$DAEMON_DIR"
DAEMON_DIR="$WORK/no-install"; mkdir -p "$DAEMON_DIR"
report_daemon_code > "$WORK/code.log" 2>&1
assert_grep "no INSTALLED file: WARN that it runs from a checkout, with the fix" "WARN: running from .* not an installed copy.*install-deploy-daemon.sh" "$WORK/code.log"
printf 'branch=main\ncommit=0123456789abcdef0123\n' > "$DAEMON_DIR/INSTALLED"
report_daemon_code > "$WORK/code.log" 2>&1
assert_grep "installed copy: journal names branch and commit" "code: installed copy dir=.* branch=main commit=0123456789ab" "$WORK/code.log"
DAEMON_DIR="$DAEMON_DIR_SAVED"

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
