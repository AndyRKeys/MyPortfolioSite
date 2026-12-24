#!/usr/bin/env bash
# test-install-deploy-daemon.sh — install-deploy-daemon.sh (#629 review).
#
# The deploy daemon runs from an installed copy outside any repo checkout.
# Checks a fresh install, an idempotent re-install, refusals (feature branch,
# detached HEAD, uncommitted or broken daemon files, a target inside a checkout,
# a 'current' that isn't a symlink), the atomic symlink swap, pruning, that a
# failed install leaves the old one running, that the installed daemon starts
# from its install dir, and the deploy.sh hook that refreshes it after a prod
# deploy of main.
#
# Usage:  bash scripts/tests/test-install-deploy-daemon.sh
# Needs:  bash, git. Everything lives in a temp dir with its own HOME — never
#         touches ~/.local/lib/deploy-daemon, systemd or the real repos.

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
INSTALLER="$ROOT/scripts/deploy/install-deploy-daemon.sh"
WORK=$(mktemp -d)
cleanup() { chmod -R u+w "$WORK" 2>/dev/null; rm -rf "$WORK"; }
trap cleanup EXIT

PASS=0; FAIL=0
pass() { PASS=$((PASS+1)); echo "  ✅ $1"; }
fail() { FAIL=$((FAIL+1)); echo "  ❌ $1"; }
assert_eq() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1 (expected '$3', got '$2')"; fi; }
assert_grep() { if grep -qE -- "$2" "$3"; then pass "$1"; else fail "$1 (no /$2/ in $3)"; sed 's/^/      | /' "$3" | tail -n 10; fi; }

export HOME="$WORK/home"; mkdir -p "$HOME"
export DEPLOY_DAEMON_UNIT_FILE="$WORK/no-unit"     # never read the real unit
TARGET="$HOME/.local/lib/deploy-daemon"
FILES=(deploy-daemon.sh output-lib.sh git-ownership-lib.sh)

# A throwaway repo with the real daemon files, committed on dev
SRC="$WORK/src"
git init -q -b dev "$SRC"
mkdir -p "$SRC/scripts/deploy" "$SRC/scripts/config"
for f in "${FILES[@]}"; do cp "$ROOT/scripts/deploy/$f" "$SRC/scripts/deploy/$f"; done
cp "$ROOT/scripts/config/deploy-daemon.service" "$SRC/scripts/config/"
gitc() { git -C "$SRC" -c user.email=t@example.invalid -c user.name=t "$@"; }
gitc add -A && gitc commit -q -m c1

install() { bash "$INSTALLER" --source "$SRC" "$@" > "$WORK/out" 2>&1; RC=$?; }

echo "── Every file the daemon sources is installed"
sourced=$(grep -oE '^\s*\. "\$DAEMON_DIR/[^"]+"' "$ROOT/scripts/deploy/deploy-daemon.sh" | sed -E 's/.*\$DAEMON_DIR\/([^"]+)"/\1/' | sort -u)
listed=$(grep -E '^DAEMON_FILES=' "$INSTALLER" | sed -E 's/.*\((.*)\).*/\1/' | tr ' ' '\n' | grep -v '^deploy-daemon.sh$' | sort -u)
assert_eq "DAEMON_FILES = deploy-daemon.sh + what it sources from \$DAEMON_DIR" "$listed" "$sourced"

echo "── Fresh install"
install
assert_eq "exit 0" "$RC" "0"
[ -L "$TARGET/current" ] && pass "  current is a symlink" || fail "  current is not a symlink"
for f in "${FILES[@]}"; do
  cmp -s "$SRC/scripts/deploy/$f" "$TARGET/current/$f" && pass "  $f installed, same bytes" || fail "  $f missing or different"
done
assert_grep "  INSTALLED records branch" "^branch=dev$" "$TARGET/current/INSTALLED"
assert_grep "  INSTALLED records the commit" "^commit=$(git -C "$SRC" rev-parse HEAD)$" "$TARGET/current/INSTALLED"
assert_grep "  log line: release, source, branch, commit" "^\[deploy-daemon-install\] installed release=[0-9TZ]+-[0-9a-f]{7} from $SRC branch=dev commit=[0-9a-f]{40} → $TARGET/current \(previous: none\)" "$WORK/out"
assert_grep "  says a restart is needed" "restart needed to load it: sudo systemctl restart deploy-daemon" "$WORK/out"
FIRST=$(readlink "$TARGET/current")

echo "── Re-install is idempotent"
install
assert_eq "exit 0" "$RC" "0"
assert_grep "  says up to date, nothing changed" "up to date — .* nothing changed" "$WORK/out"
assert_eq "  current unchanged" "$(readlink "$TARGET/current")" "$FIRST"
assert_eq "  no second release" "$(ls "$TARGET/releases" | wc -l | tr -d ' ')" "1"
gitc commit -q --allow-empty -m "unrelated commit"
install
assert_eq "  a new commit that doesn't change the daemon: still nothing to do" "$(readlink "$TARGET/current")|$RC" "$FIRST|0"

echo "── Refusals (nothing installed, old install untouched)"
gitc checkout -q -b feature/x
echo "# change" >> "$SRC/scripts/deploy/deploy-daemon.sh"; gitc commit -qam "feature change"
install
assert_eq "feature branch source: exit 3" "$RC" "3"
assert_grep "  says why" "on 'feature/x' — the daemon is installed only from dev or main, never a feature branch" "$WORK/out"
assert_eq "  current unchanged" "$(readlink "$TARGET/current")" "$FIRST"
gitc checkout -q --detach
install
assert_eq "detached HEAD: exit 3" "$RC" "3"
gitc checkout -q dev

echo "# uncommitted" >> "$SRC/scripts/deploy/output-lib.sh"
install
assert_eq "uncommitted change in a daemon file: exit 4" "$RC" "4"
assert_grep "  names the file" "scripts/deploy/output-lib.sh has uncommitted changes" "$WORK/out"
gitc checkout -q -- scripts/deploy/output-lib.sh

printf 'if then\n' >> "$SRC/scripts/deploy/git-ownership-lib.sh"; gitc commit -qam "broken"
install
assert_eq "daemon file fails bash -n: exit 5" "$RC" "5"
assert_eq "  current unchanged" "$(readlink "$TARGET/current")" "$FIRST"
gitc revert --no-edit HEAD > /dev/null

bash "$INSTALLER" --source "$WORK/nowhere" > "$WORK/out" 2>&1; RC=$?
assert_eq "source not a git checkout: exit 2" "$RC" "2"

bash "$INSTALLER" --source "$SRC" --target "$SRC/scripts/installed" > "$WORK/out" 2>&1; RC=$?
assert_eq "target inside a git checkout: exit 6" "$RC" "6"
[ -e "$SRC/scripts/installed/current" ] && fail "  installed into the checkout anyway" || pass "  nothing installed into the checkout"

mkdir -p "$WORK/t2/current"
bash "$INSTALLER" --source "$SRC" --target "$WORK/t2" > "$WORK/out" 2>&1; RC=$?
assert_eq "'current' is a real directory, not a symlink: exit 6" "$RC" "6"

bash "$INSTALLER" --source "$SRC" --bogus > "$WORK/out" 2>&1; RC=$?
assert_eq "unknown argument: exit 1" "$RC" "1"

echo "── Update: atomic swap, old release kept until pruned"
echo "# v2" >> "$SRC/scripts/deploy/deploy-daemon.sh"; gitc commit -qam v2
install
assert_eq "changed daemon file: exit 0" "$RC" "0"
SECOND=$(readlink "$TARGET/current")
[ "$SECOND" != "$FIRST" ] && pass "  current points at a new release" || fail "  current did not change"
assert_grep "  log names the previous release" "\(previous: $FIRST\)" "$WORK/out"
[ -f "$TARGET/$FIRST/deploy-daemon.sh" ] && pass "  previous release still on disk (a running daemon's files stay put)" || fail "  previous release removed"
leftovers=$(find "$TARGET" -name '.staging.*' -o -name '.current.tmp.*' | wc -l | tr -d ' ')
assert_eq "  no staging dirs or temp symlinks left behind" "$leftovers" "0"
grep -q '# v2' "$TARGET/current/deploy-daemon.sh" && pass "  new code installed" || fail "  new code not installed"

for i in 3 4 5; do
  sleep 1   # release names carry the time to the second
  echo "# v$i" >> "$SRC/scripts/deploy/deploy-daemon.sh"; gitc commit -qam "v$i"; install
done
assert_eq "keeps the newest 3 releases" "$(ls "$TARGET/releases" | wc -l | tr -d ' ')" "3"
[ -d "$TARGET/$(readlink "$TARGET/current")" ] && pass "  current's release kept" || fail "  current's release pruned"

echo "── Failed copy leaves the old install in place"
BEFORE=$(readlink "$TARGET/current")
echo "# v6" >> "$SRC/scripts/deploy/deploy-daemon.sh"; gitc commit -qam v6
chmod a-w "$TARGET/releases"
install
chmod u+w "$TARGET/releases"
if [ "$(id -u)" -eq 0 ]; then
  echo "  (skipped: root ignores the read-only dir)"
else
  assert_eq "read-only releases dir: exit 7" "$RC" "7"
  assert_eq "  current unchanged" "$(readlink "$TARGET/current")" "$BEFORE"
fi

echo "── The installed daemon runs from its install dir"
install
out=$(DEPLOY_DAEMON_QUEUE_DIR="$WORK/q" DEPLOY_DAEMON_LOCK_FILE="$WORK/lock" \
  bash -c '. "$1/current/deploy-daemon.sh"; echo "DIR=$DAEMON_DIR"; report_daemon_code' _ "$TARGET" 2>&1)
case "$out" in
  *"DIR=$TARGET/releases/"*) pass "sourced through current/: DAEMON_DIR is the release's real path" ;;
  *) fail "DAEMON_DIR not the release dir: $out" ;;
esac
case "$out" in
  *"code: installed copy dir=$TARGET/releases/"*"branch=dev commit="*) pass "  start-up line names the installed branch and commit" ;;
  *) fail "  no installed-copy line: $out" ;;
esac

echo "── Unit file check"
printf 'ExecStart=/bin/bash /home/x/MyPortfolioSite-dev/scripts/deploy/deploy-daemon.sh\n' > "$WORK/old-unit"
echo "# v7" >> "$SRC/scripts/deploy/deploy-daemon.sh"; gitc commit -qam v7
DEPLOY_DAEMON_UNIT_FILE="$WORK/old-unit" bash "$INSTALLER" --source "$SRC" > "$WORK/out" 2>&1
assert_grep "old unit: WARN with the exact migration commands" "WARN: .*old-unit does not start $TARGET/current/deploy-daemon.sh — install the new unit: sudo cp .*daemon-reload" "$WORK/out"
grep -q "/home/modnar3/.local/lib/deploy-daemon/current/deploy-daemon.sh" "$ROOT/scripts/config/deploy-daemon.service" \
  && pass "repo's deploy-daemon.service starts the installed copy" || fail "deploy-daemon.service ExecStart is not the installed copy"

echo "── deploy.sh hook: refresh after a prod deploy, from main only"
LIB_OUT="$WORK/hook.log"
hook() {  # hook <env> — run refresh_deploy_daemon with the deploy helpers stubbed
  env DEPLOY_ENV="$1" REPO_DIR="$SRC" LOG_FILE="$LIB_OUT" bash -c '
    set -euo pipefail
    dsection() { :; }; dwarn() { echo "WARN $*" >> "$LOG_FILE"; }
    dstatus() { echo "STATUS $*" >> "$LOG_FILE"; }; _log_cmd() { cat >> "$LOG_FILE"; }
    . "$1"; refresh_deploy_daemon' _ "$ROOT/scripts/deploy/deploy-lib-checks.sh"
}
cp "$INSTALLER" "$SRC/scripts/deploy/"; gitc add -A; gitc commit -qm "add installer"
: > "$LIB_OUT"; hook dev
assert_eq "dev deploy: never refreshes" "$(cat "$LIB_OUT")" ""
: > "$LIB_OUT"; hook prod
assert_grep "prod deploy, repo on dev: skipped, says why" "STATUS daemon-install status=skipped reason=not-on-main branch=dev" "$LIB_OUT"
gitc checkout -q -b main
echo "# v8" >> "$SRC/scripts/deploy/deploy-daemon.sh"; gitc commit -qam v8
: > "$LIB_OUT"; hook prod
assert_grep "prod deploy of main: installed, restart flagged" "STATUS daemon-install status=installed restart=needed" "$LIB_OUT"
assert_grep "  installer's lines are in the deploy log" "\[deploy-daemon-install\] installed release=.* branch=main" "$LIB_OUT"
assert_grep "  installed copy records main" "^branch=main$" "$TARGET/current/INSTALLED"
: > "$LIB_OUT"; hook prod
assert_grep "  again: up to date" "STATUS daemon-install status=up-to-date" "$LIB_OUT"
printf 'if then\n' >> "$SRC/scripts/deploy/output-lib.sh"; gitc commit -qam broken
: > "$LIB_OUT"; hook prod; RC=$?
assert_eq "installer fails: deploy carries on (returns 0)" "$RC" "0"
assert_grep "  WARN with the installer's exit code" "STATUS daemon-install status=failed rc=5" "$LIB_OUT"

echo ""
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
