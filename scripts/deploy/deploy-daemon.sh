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
# DEPLOY_DAEMON_LOCK_FILE. Sourcing the script defines the functions without
# starting the poll loop.
set -euo pipefail

QUEUE_DIR="${DEPLOY_DAEMON_QUEUE_DIR:-${HOME}/deploy-queue}"
REPO_DIR_DEV="${DEPLOY_DAEMON_REPO_DEV:-${HOME}/MyPortfolioSite-dev}"
REPO_DIR_PROD="${DEPLOY_DAEMON_REPO_PROD:-${HOME}/MyPortfolioSite}"
LOG_DIR="${DEPLOY_DAEMON_LOG_DIR:-${HOME}/logs}"
LOCK_FILE="${DEPLOY_DAEMON_LOCK_FILE:-${HOME}/.deploy-daemon.lock}"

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
    bash "$repo/scripts/ops/rotate-log.sh" "$DEPLOY_LOG" >> "$DEPLOY_LOG" 2>&1 || true
  fi
}

# ── One trigger file. Removes it, then runs the deploy it asks for.
# Returns 0 whatever the deploy's outcome (the daemon must stay alive).
process_request() {
  local req="$1"
  local env_val sha branch REPO_DIR

  env_val=$(jq -r '.env // empty' "$req" 2>/dev/null || true)
  sha=$(jq -r '.rollback_sha // empty' "$req" 2>/dev/null || true)
  branch=$(jq -r '.branch // empty' "$req" 2>/dev/null || true)

  # Remove the trigger BEFORE deploying so a crash can't re-run the deploy.
  # If removal fails (permissions regressed), skip the deploy entirely —
  # running it would repeat forever on every poll. Fail loud, stay alive.
  if ! rm -f "$req"; then
    echo "[deploy-daemon] ERROR: cannot remove trigger $req — check ownership of $QUEUE_DIR (sudo chown $(id -un):$(id -gn) $QUEUE_DIR). Deploy NOT run." >&2
    return 2
  fi

  if [ -z "$env_val" ]; then
    echo "[deploy-daemon] invalid trigger — missing env field, skipping"
    return 0
  fi

  case "$env_val" in
    dev)  REPO_DIR="$REPO_DIR_DEV" ;;
    prod) REPO_DIR="$REPO_DIR_PROD" ;;
    *)
      echo "[deploy-daemon] unknown env '$env_val' — skipping"
      return 0
      ;;
  esac

  mkdir -p "$LOG_DIR"
  DEPLOY_LOG="$LOG_DIR/${env_val}-deploy.log"

  # ── Rollback: reset to the given commit, no branch switch (unchanged)
  if [ -n "$sha" ]; then
    if ! check_git_ownership "$REPO_DIR" 2>> "$DEPLOY_LOG"; then
      log_both "[deploy-daemon] rollback refused env=$env_val sha=$sha — .git has files not owned by $(id -un); fix: sudo chown -R $(id -un):$(id -gn) $REPO_DIR/.git"
      start_banner "$env_val"
      failed_banner "$env_val"
      return 0
    fi
    echo "[deploy-daemon] triggering rollback env=$env_val sha=$sha"
    bash "$REPO_DIR/scripts/deploy/deploy.sh" --env "$env_val" --rollback "$sha" || true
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

  rotate_deploy_log "$REPO_DIR"

  if ! is_safe_branch "$branch"; then
    # printf %q: never echo an unchecked name raw into the journal or log
    log_both "[deploy-daemon] refused unsafe branch name env=$env_val branch=$(printf '%q' "$branch") — deploy NOT run"
    start_banner "$env_val"
    failed_banner "$env_val"
    return 0
  fi

  if ! check_git_ownership "$REPO_DIR" 2>> "$DEPLOY_LOG"; then
    log_both "[deploy-daemon] switch failed branch=$branch env=$env_val reason=git-ownership — fix: sudo chown -R $(id -un):$(id -gn) $REPO_DIR/.git"
    start_banner "$env_val"
    failed_banner "$env_val"
    return 0
  fi

  log_both "[deploy-daemon] switching env=$env_val branch=$branch repo=$REPO_DIR"
  local rc=0
  bash "$REPO_DIR/scripts/deploy/switch-branch.sh" "$branch" "$REPO_DIR" >> "$DEPLOY_LOG" 2>&1 || rc=$?
  if [ "$rc" -ne 0 ]; then
    log_both "[deploy-daemon] switch failed branch=$branch env=$env_val rc=$rc — deploy NOT run (see switch-branch output above)"
    start_banner "$env_val"
    failed_banner "$env_val"
    return 0
  fi

  echo "[deploy-daemon] triggering deploy env=$env_val branch=$branch"
  bash "$REPO_DIR/scripts/deploy/deploy.sh" --env "$env_val" "$branch" || true
  return 0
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

  echo "[deploy-daemon] started pid=$$ (branch deploys #627)"

  trap 'rm -f "$LOCK_FILE"' EXIT

  while true; do
    for req in "$QUEUE_DIR"/*.json; do
      [ -f "$req" ] || continue

      if [ -f "$LOCK_FILE" ]; then
        echo "[deploy-daemon] lock held — another deploy in progress, skipping $req"
        break
      fi
      touch "$LOCK_FILE"

      local rc=0
      process_request "$req" || rc=$?
      DEPLOY_LOG=""
      rm -f "$LOCK_FILE"
      # Trigger couldn't be removed: back off rather than spin on it
      [ "$rc" -eq 2 ] && sleep 30
      break
    done
    sleep 2
  done
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
