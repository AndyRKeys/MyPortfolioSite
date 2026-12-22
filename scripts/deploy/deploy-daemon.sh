#!/usr/bin/env bash
# deploy-daemon.sh — Host-level deploy daemon.
# Polls ~/deploy-queue/ for JSON trigger files written by the backend's
# POST /api/deploy and /api/deploy/rollback, and runs the deploy on the host
# as this (the host) user. Managed by systemd — never run directly.
#
# Trigger fields:
#   env           dev | prod (required)
#   branch        branch to deploy (#627). Default dev (dev) / main (prod).
#                 Prod always deploys main, whatever is sent.
#   rollback_sha  rollback request: deploy.sh --rollback <sha>, no branch switch.
#   run_id        (#632) written to the deploy log as "[deploy-daemon] run=<id>"
#                 before anything else of this run, so the admin console's
#                 stream follows only its own run, never an earlier one's banner.
#
# Every request that names a known env ends in the env's deploy log with a
# start banner and an end banner, even if it is refused before deploy.sh runs
# (trigger can't be removed, unsafe branch, failed switch, foreign-owned .git):
# that is what ends the dashboard's live stream and shows in its history.
#
# Lock (#631): the daemon holds an flock on LOCK_FILE for its whole life. The
# kernel drops it when the process dies, so a crash, OOM kill or power cut
# can't leave a stale lock. A second instance waits (and says so) instead of
# running triggers alongside the first.
#
# A deploy request runs, like dev-deploy.ps1 / prod-deploy.ps1:
#   switch-branch.sh <branch> <repo>   (fetch + checkout + hard reset to origin)
#   deploy.sh --env <env> <branch>     (only if the switch succeeded)
# Switch output and failures go to ~/logs/<env>-deploy.log, which the admin
# console streams, so the dashboard shows why a deploy stopped.
#
# This script is read once at start: after changing it, restart the service
# (sudo systemctl restart deploy-daemon).
#
# Test seams (scripts/tests/test-deploy-daemon.sh): DEPLOY_DAEMON_QUEUE_DIR,
# DEPLOY_DAEMON_REPO_DEV, DEPLOY_DAEMON_REPO_PROD, DEPLOY_DAEMON_LOG_DIR,
# DEPLOY_DAEMON_LOCK_FILE, DEPLOY_DAEMON_POLL_SECONDS. Sourcing the script
# defines the functions without starting the poll loop.
set -euo pipefail

QUEUE_DIR="${DEPLOY_DAEMON_QUEUE_DIR:-${HOME}/deploy-queue}"
REPO_DIR_DEV="${DEPLOY_DAEMON_REPO_DEV:-${HOME}/MyPortfolioSite-dev}"
REPO_DIR_PROD="${DEPLOY_DAEMON_REPO_PROD:-${HOME}/MyPortfolioSite}"
LOG_DIR="${DEPLOY_DAEMON_LOG_DIR:-${HOME}/logs}"
LOCK_FILE="${DEPLOY_DAEMON_LOCK_FILE:-${HOME}/.deploy-daemon.lock}"
POLL_SECONDS="${DEPLOY_DAEMON_POLL_SECONDS:-2}"

DAEMON_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=output-lib.sh
. "$DAEMON_DIR/output-lib.sh"
# Guarded: systemd starts this script from whatever the dev folder has checked
# out. If that is a branch from before #627, a hard failure here would stop the
# daemon from starting at all, and the dashboard could not deploy a fix.
if [ -f "$DAEMON_DIR/git-ownership-lib.sh" ]; then
  # shellcheck source=git-ownership-lib.sh
  . "$DAEMON_DIR/git-ownership-lib.sh"
else
  echo "[deploy-daemon] WARN: $DAEMON_DIR/git-ownership-lib.sh missing — .git ownership check skipped" >&2
  check_git_ownership() { return 0; }
fi

# ── Logging
# Every line goes to the journal (stdout). log_both also appends to the env's
# deploy log so the admin console's live output and history show it.
DEPLOY_LOG=""

log_both() {
  printf '%s\n' "$*"
  [ -n "$DEPLOY_LOG" ] && printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> "$DEPLOY_LOG"
  return 0
}

# A run that stops before deploy.sh starts still needs the banners the
# admin console looks for: the start banner opens a history entry, and the
# "DEPLOY FAILED" banner ends the live stream (deployQueue.js SENTINEL_RE,
# deployLogParser.js START_RE / END_RE). Text must match deploy.sh's exactly.
start_banner() {
  OUTPUT_LOG_FILE="$DEPLOY_LOG" _print_box "" "🚀 ${1^} Deploy — $(date '+%Y-%m-%d %H:%M:%S')" > /dev/null
}

failed_banner() {
  OUTPUT_LOG_FILE="$DEPLOY_LOG" _print_box "" "❌  DEPLOY FAILED — $1 — $(date '+%Y-%m-%d %H:%M:%S')" > /dev/null
}

# ── Branch safety
# The backend already checked the name against origin's branch list; check
# again here, because this is where it reaches a shell. Same rule as
# isSafeBranchName in backend/utils/repoGit.js.
is_safe_branch() {
  local b="$1"
  [ -n "$b" ] || return 1
  [ "${#b}" -le 200 ] || return 1
  [[ "$b" =~ ^[A-Za-z0-9._/-]+$ ]] || return 1
  [[ "$b" != *..* ]] || return 1
  [[ "$b" != -* ]] || return 1
  return 0
}

# ── Rotate the deploy log before this run writes its first line (#559),
# exactly as dev-deploy.ps1 does. Guarded: older checkouts lack rotate-log.sh.
rotate_deploy_log() {
  local repo="$1"
  if [ -f "$repo/scripts/ops/rotate-log.sh" ]; then
    bash "$repo/scripts/ops/rotate-log.sh" "$DEPLOY_LOG" >> "$DEPLOY_LOG" 2>&1 9>&- || true
  fi
}

# ── Run IDs (#632): same rule as RUN_ID_RE in backend/utils/deployQueue.js
is_safe_run_id() {
  [[ "$1" =~ ^[A-Za-z0-9-]{8,64}$ ]]
}

# ── Start this request's part of the deploy log: rotate first (a rotation
# after the marker would move it into .1, out of the stream's sight), then
# the run marker the admin console's stream waits for.
begin_run() {
  local repo="$1" env_val="$2" kind="$3" run_id="$4"
  mkdir -p "$LOG_DIR"
  DEPLOY_LOG="$LOG_DIR/${env_val}-deploy.log"
  rotate_deploy_log "$repo"
  log_both "[deploy-daemon] run=${run_id:--} env=$env_val kind=$kind"
}

# A request refused before deploy.sh: the banners the dashboard needs, with
# the reason between them so the Deploy history entry shows it too.
reject_run() {
  local env_val="$1"; shift
  start_banner "$env_val"
  log_both "$*"
  failed_banner "$env_val"
}

# Trigger path whose removal already failed and was reported: don't write the
# same FAILED run to the deploy log on every retry.
UNREMOVABLE_REPORTED=""

# ── One trigger file. Removes it, then runs the deploy it asks for.
# Returns 0 whatever the deploy's outcome (the daemon must stay alive), or 2
# if the trigger could not be removed (the caller backs off).
process_request() {
  local req="$1"
  local env_val sha branch run_id REPO_DIR="" kind=deploy

  env_val=$(jq -r '.env // empty' "$req" 2>/dev/null || true)
  sha=$(jq -r '.rollback_sha // empty' "$req" 2>/dev/null || true)
  branch=$(jq -r '.branch // empty' "$req" 2>/dev/null || true)
  run_id=$(jq -r '.run_id // empty' "$req" 2>/dev/null || true)
  [ -n "$sha" ] && kind=rollback

  if [ -n "$run_id" ] && ! is_safe_run_id "$run_id"; then
    echo "[deploy-daemon] ignoring malformed run_id=$(printf '%q' "$run_id") in $req"
    run_id=""
  fi

  case "$env_val" in
    dev)  REPO_DIR="$REPO_DIR_DEV" ;;
    prod) REPO_DIR="$REPO_DIR_PROD" ;;
  esac

  # Remove the trigger BEFORE deploying so a crash can't re-run the deploy.
  # If removal fails (permissions regressed), skip the deploy entirely —
  # running it would repeat forever on every poll. Fail loud, stay alive, and
  # tell the dashboard (#632) — once per trigger, not on every retry.
  if ! rm -f "$req" 2>/dev/null; then
    local fix="sudo chown $(id -un):$(id -gn) $QUEUE_DIR"
    echo "[deploy-daemon] ERROR: cannot remove trigger $req — check ownership of $QUEUE_DIR ($fix). Deploy NOT run." >&2
    if [ -n "$REPO_DIR" ] && [ "$UNREMOVABLE_REPORTED" != "$req" ]; then
      begin_run "$REPO_DIR" "$env_val" "$kind" "$run_id"
      reject_run "$env_val" "[deploy-daemon] refused env=$env_val run=${run_id:--} reason=trigger-not-removable — cannot remove $req; fix: $fix — $kind NOT run"
      UNREMOVABLE_REPORTED="$req"
    fi
    return 2
  fi

  # No env log to write to: the backend only ever queues its own env, so no
  # dashboard stream is waiting on one of these. Journal only.
  if [ -z "$env_val" ]; then
    echo "[deploy-daemon] invalid trigger — missing env field, skipping"
    return 0
  fi
  if [ -z "$REPO_DIR" ]; then
    echo "[deploy-daemon] unknown env $(printf '%q' "$env_val") — skipping"
    return 0
  fi

  begin_run "$REPO_DIR" "$env_val" "$kind" "$run_id"

  # ── Rollback: reset to the given commit, no branch switch (unchanged)
  if [ -n "$sha" ]; then
    if ! check_git_ownership "$REPO_DIR" 2>> "$DEPLOY_LOG"; then
      reject_run "$env_val" "[deploy-daemon] rollback refused env=$env_val sha=$sha — .git has files not owned by $(id -un); fix: sudo chown -R $(id -un):$(id -gn) $REPO_DIR/.git"
      return 0
    fi
    echo "[deploy-daemon] triggering rollback env=$env_val sha=$sha run=${run_id:--}"
    bash "$REPO_DIR/scripts/deploy/deploy.sh" --env "$env_val" --rollback "$sha" 9>&- || true
    return 0
  fi

  # ── Deploy: switch to the branch, then deploy it
  local default_branch=dev
  [ "$env_val" = "prod" ] && default_branch=main
  if [ -z "$branch" ]; then
    branch="$default_branch"   # trigger from before #627, or the webhook
  elif [ "$env_val" = "prod" ] && [ "$branch" != "main" ]; then
    echo "[deploy-daemon] prod ignores requested branch — deploying main"
    branch=main
  fi

  if ! is_safe_branch "$branch"; then
    # printf %q: never echo an unchecked name raw into the journal or log
    reject_run "$env_val" "[deploy-daemon] refused unsafe branch name env=$env_val branch=$(printf '%q' "$branch") — deploy NOT run"
    return 0
  fi

  if ! check_git_ownership "$REPO_DIR" 2>> "$DEPLOY_LOG"; then
    reject_run "$env_val" "[deploy-daemon] switch failed branch=$branch env=$env_val reason=git-ownership — fix: sudo chown -R $(id -un):$(id -gn) $REPO_DIR/.git"
    return 0
  fi

  log_both "[deploy-daemon] switching env=$env_val branch=$branch repo=$REPO_DIR"
  local rc=0
  bash "$REPO_DIR/scripts/deploy/switch-branch.sh" "$branch" "$REPO_DIR" >> "$DEPLOY_LOG" 2>&1 9>&- || rc=$?
  if [ "$rc" -ne 0 ]; then
    reject_run "$env_val" "[deploy-daemon] switch failed branch=$branch env=$env_val rc=$rc — deploy NOT run (see switch-branch output above)"
    return 0
  fi

  echo "[deploy-daemon] triggering deploy env=$env_val branch=$branch run=${run_id:--}"
  bash "$REPO_DIR/scripts/deploy/deploy.sh" --env "$env_val" "$branch" 9>&- || true
  return 0
}

# ── Daemon lock (#631)
# flock on a file descriptor held for the daemon's whole life. The kernel
# releases it when this process dies, however it dies, so nothing stale can
# survive a crash or power cut. The file itself is never deleted: unlinking it
# while another instance waits on the old inode would let a third instance
# lock a new file, and two daemons would run triggers at once.
acquire_daemon_lock() {
  if ! command -v flock > /dev/null 2>&1; then
    echo "[deploy-daemon] FATAL: flock not found (package util-linux) — refusing to run without a crash-safe lock" >&2
    return 1
  fi
  local existed=0
  [ -e "$LOCK_FILE" ] && existed=1
  # Append mode: opening must not truncate a file another instance holds
  # fd 9. Every child gets it closed (9>&-), so a background process started
  # by a deploy can never keep the lock alive after the daemon dies.
  if ! exec 9>> "$LOCK_FILE"; then
    echo "[deploy-daemon] FATAL: cannot open lock file $LOCK_FILE" >&2
    return 1
  fi
  if ! flock -n 9; then
    echo "[deploy-daemon] lock held by another live daemon (pid $(head -c 20 "$LOCK_FILE" 2>/dev/null | tr -cd '0-9' || true)) file=$LOCK_FILE — waiting for it to exit; this instance runs no triggers until then"
    flock 9
    echo "[deploy-daemon] lock released by the other daemon — continuing"
  elif [ "$existed" -eq 1 ]; then
    echo "[deploy-daemon] lock file $LOCK_FILE was left by an earlier daemon that is no longer running (crash, power cut or pre-#631 daemon) — taking it over"
  fi
  printf '%s\n' "$$" > "$LOCK_FILE"
  echo "[deploy-daemon] lock acquired file=$LOCK_FILE pid=$$ (flock — released by the kernel if this process dies)"
}

# ── Poll loop (only when executed, not when sourced by the tests)
main() {
  mkdir -p "$QUEUE_DIR"

  # The queue dir must be writable by this user: trigger files may be created by
  # other users (e.g. root inside the backend container via the bind mount), and
  # unlinking them requires write permission on the directory itself. A root-owned
  # queue dir caused a silent crash loop where no deploy ever ran (#487).
  if [ ! -w "$QUEUE_DIR" ]; then
    echo "[deploy-daemon] FATAL: queue dir $QUEUE_DIR is not writable by $(id -un) — fix with: sudo chown $(id -un):$(id -gn) $QUEUE_DIR" >&2
    exit 1
  fi

  echo "[deploy-daemon] started pid=$$ (branch deploys #627, flock + run IDs #631/#632)"

  acquire_daemon_lock || exit 1

  # Triggers run one at a time, oldest first (file names start with a
  # timestamp): a request queued while another deploy runs waits its turn,
  # and its dashboard stream follows its own run ID (#632).
  while true; do
    for req in "$QUEUE_DIR"/*.json; do
      [ -f "$req" ] || continue
      local rc=0
      process_request "$req" || rc=$?
      DEPLOY_LOG=""
      # Trigger couldn't be removed: back off rather than spin on it
      [ "$rc" -eq 2 ] && sleep 30 9>&-
      break
    done
    sleep "$POLL_SECONDS" 9>&-
  done
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
