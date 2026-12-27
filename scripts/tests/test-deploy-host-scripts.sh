#!/usr/bin/env bash
# test-deploy-host-scripts.sh — deploy.sh --install-host-scripts (#652)
#
# Runs the real deploy.sh argument checks, and the real install_host_scripts /
# describe_host_scripts_install from deploy-lib-checks.sh against a throwaway
# repo whose installer is a stub that only records how it was called. Then
# runs every installer on the allowlist (HOST_SCRIPT_INSTALLERS) for real, in
# a temp HOME, with a sudo stub that fails and records: none may call sudo.
# The dry run itself is in test-deploy-dry-run.sh.
#
# Usage:  bash scripts/tests/test-deploy-host-scripts.sh
# Needs:  bash, git, coreutils. No Docker, no network, no server — never
#         touches ~/.local/lib, ~/deploy-queue or systemd.

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CHECKS="$ROOT/scripts/deploy/deploy-lib-checks.sh"
WORK=$(mktemp -d)
trap 'chmod -R u+w "$WORK" 2>/dev/null; rm -rf "$WORK"' EXIT
# shellcheck source=scripts/tests/lib-common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib-common.sh"
assert() { if eval "$2"; then pass "$1"; else fail "$1  [$2]"; printf '%s\n' "$OUT" | tail -n 12 | sed 's/^/      | /'; fi; }

echo "── deploy.sh --install-host-scripts: refused where it doesn't belong"
# HOME is empty, so if a refusal were missing the deploy would find no repo and stop anyway
OUT=$(HOME="$WORK" bash "$ROOT/scripts/deploy/deploy.sh" --env prod --install-host-scripts 2>&1); RC=$?
assert "prod refuses it before doing anything" '[ "$RC" -eq 1 ] && [[ "$OUT" == *"--install-host-scripts is for dev only"* ]] && [[ "$OUT" != *"[deploy:"* ]]'
OUT=$(HOME="$WORK" bash "$ROOT/scripts/deploy/deploy.sh" --env dev --rollback abc1234 --install-host-scripts 2>&1); RC=$?
assert "dev refuses it with --rollback" '[ "$RC" -eq 1 ] && [[ "$OUT" == *"--install-host-scripts and --rollback cannot be used together"* ]] && [[ "$OUT" != *"[deploy:"* ]]'
OUT=$(HOME="$WORK" bash "$ROOT/scripts/deploy/deploy.sh" --env dev --install-host-script 2>&1); RC=$?
assert "a misspelt flag is refused, not ignored" '[ "$RC" -eq 1 ] && [[ "$OUT" == *"Unknown option: --install-host-script"* ]]'

echo "── the allowlist"
# shellcheck source=/dev/null
. "$CHECKS"
assert "contains install-claude-session.sh --refresh" \
  'printf "%s\n" "${HOST_SCRIPT_INSTALLERS[@]}" | grep -qxF "claude-session|scripts/setup/install-claude-session.sh|--refresh"'
assert "never the deploy daemon installer (dev/main only, needs sudo to restart)" \
  '! printf "%s\n" "${HOST_SCRIPT_INSTALLERS[@]}" | grep -q "install-deploy-daemon"'
missing=""
for entry in "${HOST_SCRIPT_INSTALLERS[@]}"; do
  IFS='|' read -r name path flag <<<"$entry"
  [ -f "$ROOT/$path" ] || missing="$missing $path"
  [[ "$flag" == --refresh ]] || missing="$missing $name:flag=$flag"
done
OUT="$missing"
assert "every entry's installer is in the repo and runs in refresh mode" '[ -z "$missing" ]'

echo "── every install-*.sh is allowlisted or excluded (#665)"
# The rule: an installer that can refresh its copies without sudo belongs on
# HOST_SCRIPT_INSTALLERS; any other goes on HOST_SCRIPT_EXCLUDED with a reason.
# Prints each path in the given list that is on neither list.
unlisted_installers() { # file with one repo path per line
  local p listed entry
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    listed=0
    for entry in "${HOST_SCRIPT_INSTALLERS[@]}"; do [ "$(cut -d'|' -f2 <<<"$entry")" = "$p" ] && listed=1; done
    for entry in "${HOST_SCRIPT_EXCLUDED[@]}"; do [ "${entry%%|*}" = "$p" ] && listed=1; done
    [ "$listed" = 1 ] || echo "$p"
  done < "$1"
}
bad=""
for entry in "${HOST_SCRIPT_EXCLUDED[@]}"; do
  case "${entry#*|}" in needs-root|dev-or-main-only) ;; *) bad="$bad $entry" ;; esac
done
OUT="unknown reasons:$bad"
assert "every exclusion has a known reason (needs-root | dev-or-main-only)" '[ "${#HOST_SCRIPT_EXCLUDED[@]}" -gt 0 ] && [ -z "$bad" ]'
missing=""
for entry in "${HOST_SCRIPT_EXCLUDED[@]}"; do [ -f "$ROOT/${entry%%|*}" ] || missing="$missing ${entry%%|*}"; done
OUT="listed but not in the repo:$missing"
assert "every excluded installer is in the repo" '[ -z "$missing" ]'
both=""
for entry in "${HOST_SCRIPT_EXCLUDED[@]}"; do
  printf "%s\n" "${HOST_SCRIPT_INSTALLERS[@]}" | cut -d'|' -f2 | grep -qxF "${entry%%|*}" && both="$both ${entry%%|*}"
done
OUT="on both lists:$both"
assert "no installer is both allowlisted and excluded" '[ -z "$both" ]'
INSTALLERS="$WORK/installers"
if git -C "$ROOT" ls-files ':(glob)scripts/**/install-*.sh' > "$INSTALLERS" 2>/dev/null && [ -s "$INSTALLERS" ]; then
  unlisted=$(unlisted_installers "$INSTALLERS")
  OUT=$(while IFS= read -r p; do [ -n "$p" ] && echo "$p is on neither list: add a --refresh mode that needs no sudo and an entry in HOST_SCRIPT_INSTALLERS, or add \"$p|needs-root\" (or dev-or-main-only) to HOST_SCRIPT_EXCLUDED in scripts/deploy/deploy-lib-checks.sh"; done <<<"$unlisted")
  assert "every install-*.sh is allowlisted or excluded" '[ -z "$unlisted" ]'
else
  OUT="git ls-files found no installers under $ROOT/scripts (not a git checkout?)"
  assert "could not list installers" 'false'
fi
printf '%s\n' scripts/setup/install-claude-session.sh scripts/x/install-new.sh > "$WORK/fake-installers"
OUT=$(unlisted_installers "$WORK/fake-installers")
assert "self-check: an unlisted installer is caught, a listed one is not" '[ "$OUT" = "scripts/x/install-new.sh" ]'

echo "── each allowlisted installer, for real: no sudo, refresh only"
STUBS="$WORK/stubs"; mkdir -p "$STUBS"; CALLS="$WORK/calls"
cat > "$STUBS/sudo" <<EOF
#!/usr/bin/env bash
echo "sudo \$*" >> "$CALLS"
exit 1
EOF
cat > "$STUBS/systemctl" <<EOF
#!/usr/bin/env bash
echo "systemctl \$*" >> "$CALLS"
exit 0
EOF
cat > "$STUBS/loginctl" <<EOF
#!/usr/bin/env bash
echo "loginctl \$*" >> "$CALLS"
exit 1
EOF
chmod +x "$STUBS"/*
for entry in "${HOST_SCRIPT_INSTALLERS[@]}"; do
  IFS='|' read -r name path flag <<<"$entry"
  H="$WORK/home-$name"; rm -rf "$H"; mkdir -p "$H"; : > "$CALLS"
  # An older install for the refresh to replace
  case "$name" in
    claude-session)
      mkdir -p "$H/.local/lib/claude-session" "$H/.config/claude-session" "$H/deploy-queue"
      echo "# old" > "$H/.local/lib/claude-session/claude-session-launch.sh"
      echo "# old" > "$H/.local/lib/claude-session/ai-lab-daemon.sh"
      echo "MODE=remote" > "$H/.config/claude-session/config" ;;
  esac
  OUT=$(HOME="$H" USER=tester PATH="$STUBS:$PATH" bash "$ROOT/$path" "$flag" 2>&1); RC=$?
  assert "$name: $path $flag exits 0" '[ "$RC" -eq 0 ]'
  OUT=$(cat "$CALLS")
  assert "$name: never calls sudo or loginctl" '! grep -qE "^(sudo|loginctl) " "$CALLS"'
  assert "$name: only ever restarts claude-lab, never claude-session" '! grep -qE "systemctl --user (start|stop|restart|enable|disable) claude-session" "$CALLS" && ! grep -qE "systemctl --user (enable|disable|stop)" "$CALLS"'
  case "$name" in
    claude-session)
      assert "$name: config left as it was, copies replaced" '[ "$(cat "$H/.config/claude-session/config")" = "MODE=remote" ] && cmp -s "$ROOT/scripts/setup/ai-lab-daemon.sh" "$H/.local/lib/claude-session/ai-lab-daemon.sh"' ;;
  esac
done

echo "── install_host_scripts: after a clean dev deploy only, from the deployed commit"
REPO="$WORK/repo"; LOG_FILE="$WORK/deploy.log"
mkdir -p "$REPO/scripts/setup"
git -C "$REPO" init -q -b feature/x
fake_installer() { # body of the stub installer
  printf '#!/usr/bin/env bash\necho "installer $* cwd=$(pwd)" >> "%s"\n%s\n' "$WORK/installer-calls" "$1" > "$REPO/scripts/setup/install-claude-session.sh"
  git -C "$REPO" add -A && git -C "$REPO" -c user.email=t@t -c user.name=t commit -qm "installer" --allow-empty
}
fake_installer 'echo "[claude-session-install] refresh launcher=same daemon=updated restart=done branch=feature/x sha=abc1234"'
run() { # run <function> — env from the caller; prints the d* lines and HOST_SCRIPTS_RC
  : > "$WORK/installer-calls"; : > "$LOG_FILE"
  OUT=$(env REPO_DIR="$REPO" LOG_FILE="$LOG_FILE" bash -c '
    set -euo pipefail
    dinfo() { echo "INFO $*"; }; dok() { echo "OK $*"; }; dwarn() { echo "WARN $*"; }
    dstatus() { echo "STATUS $*"; }; dsection() { :; }; _log_cmd() { cat >> "$LOG_FILE"; }
    . "$1"; shift; "$@"; echo "HOST_SCRIPTS_RC=${HOST_SCRIPTS_RC:-unset}"' _ "$CHECKS" "$@" 2>&1)
}
HEAD_SHA=$(git -C "$REPO" rev-parse HEAD)
export DEPLOY_ENV=dev NEW_SHA="$HEAD_SHA" REGRESSION_RC=0 DEPLOY_ROLLED_BACK=0 BRANCH=feature/x

run install_host_scripts
assert "clean deploy: runs the installer with --refresh, from the repo" '[ "$(cat "$WORK/installer-calls")" = "installer --refresh cwd=$REPO" ]'
assert "  status line: installer, branch, sha, status=installed and the installer summary" '[[ "$OUT" == *"STATUS host-scripts installer=claude-session branch=feature/x sha=${HEAD_SHA:0:7} status=installed launcher=same daemon=updated restart=done"* ]]'
assert "  not main: WARN that it keeps running until main is reinstalled" '[[ "$OUT" == *"WARN Host scripts: claude-session now runs feature/x @ ${HEAD_SHA:0:7}, and keeps running after a reboot until main is reinstalled"* ]]'
assert "  installer output goes to the deploy log" 'grep -q "\[claude-session-install\] refresh launcher=" "$LOG_FILE"'
assert "  HOST_SCRIPTS_RC=0" '[[ "$OUT" == *"HOST_SCRIPTS_RC=0"* ]]'

SKIP_BROWSER=1 run install_host_scripts
assert "tests skipped (#742): still installs, with a WARN naming what was skipped" '[ -s "$WORK/installer-calls" ] && [[ "$OUT" == *"WARN Host scripts: installing from a commit whose tests were skipped (browser)"* ]]'

DEPLOY_ROLLED_BACK=1 run install_host_scripts
assert "after a rollback: skipped, says why, installer not run" '[[ "$OUT" == *"status=skipped reason=rolled-back"* ]] && [[ "$OUT" == *"WARN Host scripts not installed: rolled-back"* ]] && [ ! -s "$WORK/installer-calls" ]'
REGRESSION_RC=1 run install_host_scripts
assert "after failed regression tests: skipped, installer not run" '[[ "$OUT" == *"status=skipped reason=regression-failed"* ]] && [ ! -s "$WORK/installer-calls" ]'
NEW_SHA=0000000000000000000000000000000000000000 run install_host_scripts
assert "checkout not at the deployed commit: skipped, installer not run" '[[ "$OUT" == *"status=skipped reason=not-deployed-commit"* ]] && [ ! -s "$WORK/installer-calls" ]'
NEW_SHA="" run install_host_scripts
assert "no deployed commit recorded: skipped" '[[ "$OUT" == *"status=skipped reason=not-deployed-commit"* ]] && [ ! -s "$WORK/installer-calls" ]'
DEPLOY_ENV=prod run install_host_scripts
assert "prod (backstop for deploy.sh's refusal): refused, installer not run" '[[ "$OUT" == *"STATUS host-scripts status=refused reason=not-dev env=prod"* ]] && [ ! -s "$WORK/installer-calls" ]'

fake_installer 'echo "[claude-session-install] ERROR: could not replace x" >&2; exit 6'
NEW_SHA=$(git -C "$REPO" rev-parse HEAD); HEAD_SHA="$NEW_SHA"
run install_host_scripts
assert "installer fails: status=failed rc=6, WARN, still returns success" '[[ "$OUT" == *"status=failed rc=6"* ]] && [[ "$OUT" == *"WARN Host scripts: claude-session not installed (exit 6). The deploy itself passed and stays"* ]] && [[ "$OUT" == *"HOST_SCRIPTS_RC=1"* ]]'

fake_installer 'echo "[claude-session-install] refresh skipped: not installed (x missing)"'
NEW_SHA=$(git -C "$REPO" rev-parse HEAD)
run install_host_scripts
assert "not installed on this host: skipped, not a failure" '[[ "$OUT" == *"status=skipped reason=not-installed"* ]] && [[ "$OUT" == *"HOST_SCRIPTS_RC=0"* ]]'

git -C "$REPO" checkout -q -b feature/updated-things
fake_installer 'echo "[claude-session-install] refresh launcher=same daemon=same restart=not-needed branch=feature/updated-things sha=abc1234"'
NEW_SHA=$(git -C "$REPO" rev-parse HEAD)
run install_host_scripts
assert "a branch named 'updated' is not read as a changed copy: up-to-date" '[[ "$OUT" == *"status=up-to-date"* ]] && [[ "$OUT" != *"status=installed"* ]]'

git -C "$REPO" checkout -q -b main
NEW_SHA=$(git -C "$REPO" rev-parse HEAD)
run install_host_scripts
assert "from main: OK line, no WARN" '[[ "$OUT" == *"OK Host scripts: claude-session installed from main"* ]] && [[ "$OUT" != *"WARN"* ]]'

git -C "$REPO" rm -q scripts/setup/install-claude-session.sh && git -C "$REPO" -c user.email=t@t -c user.name=t commit -qm "no installer"
NEW_SHA=$(git -C "$REPO" rev-parse HEAD)
run install_host_scripts
assert "installer not in this branch: skipped, says so" '[[ "$OUT" == *"status=skipped reason=no-installer"* ]] && [[ "$OUT" == *"is not in this branch"* ]]'

echo "── describe_host_scripts_install (dry run): reports, runs nothing"
git -C "$REPO" checkout -q feature/x
NEW_SHA=$(git -C "$REPO" rev-parse feature/x); BRANCH=feature/x
run describe_host_scripts_install
assert "installer in the target commit: status=dry-run, says what it would run" '[[ "$OUT" == *"STATUS host-scripts installer=claude-session branch=feature/x sha=${NEW_SHA:0:7} status=dry-run"* ]] && [[ "$OUT" == *"would run scripts/setup/install-claude-session.sh --refresh from feature/x"* ]] && [ ! -s "$WORK/installer-calls" ]'
NEW_SHA=$(git -C "$REPO" rev-parse main); BRANCH=main
run describe_host_scripts_install
assert "installer not in the target commit: says a real deploy would skip it" '[[ "$OUT" == *"status=dry-run reason=no-installer"* ]] && [ ! -s "$WORK/installer-calls" ]'

echo
test_summary
