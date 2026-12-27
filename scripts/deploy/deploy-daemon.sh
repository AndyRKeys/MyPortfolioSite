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
#   rollback_sha  rollback request: deploy.sh --rollback <sha>. If the repo is
#                 not on the env's deploy branch (dev / main) — e.g. a feature
#                 branch was deployed from the dashboard — it is switched there
#                 first, so the reset can't move a feature branch onto a dev
#                 commit (#629 review). Already on it: no switch, no fetch.
#   run_id        (#632) written to the deploy log as "[deploy-daemon] run=<id>"
#                 before anything else of this run, so the admin console's
#                 stream follows only its own run, never an earlier one's banner.
#   options       (#616, deploys only) {"seed":true,"dry_run":true,
#                 "skip_regression":true,"skip_vitest":true,
#                 "skip_browser":true,"install_host_scripts":true}. Checked
#                 again here (the backend already did): only these names, only
#                 true/false, all but dry_run dev only. Each maps to a FIXED
#                 flag string (--seed, --dry-run, --skip-regression,
#                 --skip-vitest, --skip-browser, #742;
#                 --install-host-scripts, #652); nothing from the trigger is
#                 ever put on the deploy.sh command line. Anything else refuses
#                 the whole run. No field: no flags, as before.
#                 Ignored (and logged) on a rollback.
#                 --install-host-scripts and the #742 flags (#652 review): before the switch, the
#                 deploy.sh that will run (origin/<branch>'s, or the checkout's
#                 for a dry run) must handle the flag, or the run is refused
#                 and the checkout is not switched (FLAGS_NEEDING_SUPPORT).
#
# deploy.sh exiting non-zero without an end banner (e.g. refusing an unknown
# flag before it logs anything) gets a "deploy.sh exited rc=N without an end
# banner" line and a DEPLOY FAILED banner from the daemon, so the dashboard
# stream ends instead of timing out (run_deploy_sh_closed, #652 review).
#
# Trigger files: <ts>-<env>.json (plain deploys and rollbacks, as every daemon
# has read) and <ts>-<env>.opts (#616 review: deploys WITH options). A daemon
# from before #616 globs only *.json, so it can never run an options trigger
# as a plain deploy (a ticked Dry run deploying for real). This daemon reads
# both, oldest first by name. An .opts trigger whose requested_at is more than
# OPTIONS_TRIGGER_MAX_AGE old is refused, not run: no dashboard is waiting for
# it any more (the stream gives up after 30 minutes).
#
# Dry run (#616 review): a dry run never runs switch-branch.sh, so the live
# checkout's HEAD and working tree are not touched (nginx serves admin/ and
# resources/ straight from it). The daemon only fetches origin/<branch> as
# this user, logs current → target, and runs deploy.sh --dry-run, which is
# read-only apart from the deploy log and one throwaway `nginx -t` container.
#
# Features file (#616): after taking the lock the daemon deletes any
# $QUEUE_DIR/.daemon-features left by an earlier daemon, writes its own
# (deploy_options=1, options_queue=opts, options=<the names it applies> (#652),
# a per-start instance id, pid, start time, installed commit), and a heartbeat process refreshes its mtime every
# HEARTBEAT_SECONDS for as long as the daemon lives. On exit the file is
# removed. The backend queues options only while the file names the option
# queue and is under a minute old, so an older daemon installed later (e.g.
# by a prod deploy of an older main, #629) or a SIGKILLed one is never sent
# options. A dotfile: never run as a trigger.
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
# A dry run instead runs `git fetch` of the one branch, then
#   deploy.sh --env <env> <branch> --dry-run   (no switch — see "Dry run" above)
# Switch output and failures go to ~/logs/<env>-deploy.log, which the admin
# console streams, so the dashboard shows why a deploy stopped.
#
# Where it runs from (#629 review): systemd starts an INSTALLED copy in
# ~/.local/lib/deploy-daemon/current/ (install-deploy-daemon.sh), never this
# file in the dev checkout — the daemon itself switches that checkout to
# arbitrary branches, and must not end up running a feature branch's code.
# The scripts it CALLS (switch-branch.sh, deploy.sh, rotate-log.sh) still come
# from the repo being deployed.
#
# This script is read once at start: after installing a new copy, restart the
# service (sudo systemctl restart deploy-daemon).
#
# Test seams (scripts/tests/test-deploy-daemon.sh): DEPLOY_DAEMON_QUEUE_DIR,
# DEPLOY_DAEMON_REPO_DEV, DEPLOY_DAEMON_REPO_PROD, DEPLOY_DAEMON_LOG_DIR,
# DEPLOY_DAEMON_LOCK_FILE, DEPLOY_DAEMON_POLL_SECONDS,
# DEPLOY_DAEMON_HEARTBEAT_SECONDS, DEPLOY_DAEMON_OPTS_MAX_AGE. Sourcing the script
# defines the functions without starting the poll loop.
set -euo pipefail

QUEUE_DIR="${DEPLOY_DAEMON_QUEUE_DIR:-${HOME}/deploy-queue}"
REPO_DIR_DEV="${DEPLOY_DAEMON_REPO_DEV:-${HOME}/MyPortfolioSite-dev}"
REPO_DIR_PROD="${DEPLOY_DAEMON_REPO_PROD:-${HOME}/MyPortfolioSite}"
LOG_DIR="${DEPLOY_DAEMON_LOG_DIR:-${HOME}/logs}"
LOCK_FILE="${DEPLOY_DAEMON_LOCK_FILE:-${HOME}/.deploy-daemon.lock}"
POLL_SECONDS="${DEPLOY_DAEMON_POLL_SECONDS:-2}"
# Features-file heartbeat; the backend's limit is 60s (deployQueue.js
# DAEMON_FEATURES_MAX_AGE_MS), so a few missed beats are tolerated
HEARTBEAT_SECONDS="${DEPLOY_DAEMON_HEARTBEAT_SECONDS:-10}"
# Seconds after which an .opts trigger is refused instead of run
OPTIONS_TRIGGER_MAX_AGE="${DEPLOY_DAEMON_OPTS_MAX_AGE:-1800}"
FEATURES_FILE="$QUEUE_DIR/.daemon-features"
DAEMON_INSTANCE=""
HEARTBEAT_PID=""

# Physical path: when run through ~/.local/lib/deploy-daemon/current (a
# symlink the installer swaps), source the libraries from the same release
# as this script even if a new one is installed while it starts.
DAEMON_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=output-lib.sh
. "$DAEMON_DIR/output-lib.sh"
# Guarded: a daemon started from an old checkout or install may lack it, and a
# hard failure here would stop the daemon from starting at all, so the
# dashboard could not deploy a fix.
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
# Sets LOG_ROTATED=1 when the rotation step ran, so deploy.sh is told not to
# rotate again (DEPLOY_LOG_ROTATED=1): a second rotation after the run marker
# would move the marker into <log>.1 (#629 review).
LOG_ROTATED=0
rotate_deploy_log() {
  local repo="$1"
  LOG_ROTATED=0
  if [ -f "$repo/scripts/ops/rotate-log.sh" ]; then
    if bash "$repo/scripts/ops/rotate-log.sh" "$DEPLOY_LOG" >> "$DEPLOY_LOG" 2>&1 9>&-; then
      LOG_ROTATED=1
    else
      echo "[deploy-daemon] WARN: rotating $DEPLOY_LOG failed — deploy.sh will try its own rotation" >&2
    fi
  fi
}

# deploy.sh, with DEPLOY_LOG_ROTATED=1 when this daemon already rotated the
# log for this run. fd 9 (the daemon lock) closed for the child.
run_deploy_sh() {
  local repo="$1"; shift
  DEPLOY_LOG_ROTATED="$LOG_ROTATED" bash "$repo/scripts/deploy/deploy.sh" "$@" 9>&-
}

# deploy.sh that exits non-zero without an end banner (e.g. an older
# branch's deploy.sh refusing an unknown flag before it logs anything) would
# leave the dashboard stream waiting until it times out (#652 review). Runs
# deploy.sh, then writes the missing banners. log_from: the deploy log's size
# before deploy.sh started (if deploy.sh rotated it, the whole file is read).
run_deploy_sh_closed() {
  local env_val="$1"; shift
  local repo="$1" rc=0 before now from tail_text
  before=$(stat -c %s "$DEPLOY_LOG" 2>/dev/null || echo 0)
  run_deploy_sh "$@" || rc=$?
  [ "$rc" -eq 0 ] && return 0
  now=$(stat -c %s "$DEPLOY_LOG" 2>/dev/null || echo 0)
  from=$((before + 1)); [ "$now" -lt "$before" ] && from=1
  tail_text=$(tail -c +"$from" "$DEPLOY_LOG" 2>/dev/null || true)
  if grep -qE 'DEPLOY (COMPLETE|FAILED|ROLLED BACK|DRY RUN) —' <<<"$tail_text"; then
    return 0
  fi
  grep -q '🚀' <<<"$tail_text" || start_banner "$env_val"
  log_both "[deploy-daemon] deploy.sh exited rc=$rc without an end banner env=$env_val repo=$repo — writing DEPLOY FAILED so the dashboard stream ends; its error is in: journalctl -u deploy-daemon -n 30"
  failed_banner "$env_val"
  return 0
}

# ── Flags an older deploy.sh may not know (#652 review). Before a deploy
# with one of these, the daemon reads the deploy.sh that will actually run
# (origin/<branch>'s for a real deploy, the current checkout's for a dry run)
# and refuses the run — before any switch — if it doesn't handle the flag.
# The #616 flags are older than every branch still deployed, so not listed.
FLAGS_NEEDING_SUPPORT=(--install-host-scripts --skip-vitest --skip-browser)

# Prints the first flag in OPTION_FLAGS that needs support and is missing
# from the deploy.sh text in $1 (a "  --flag)" case line); nothing if all are there.
missing_deploy_flag() {
  local f
  for f in ${OPTION_FLAGS[@]+"${OPTION_FLAGS[@]}"}; do
    [[ " ${FLAGS_NEEDING_SUPPORT[*]} " == *" $f "* ]] || continue
    grep -qE -- "^[[:space:]]*${f}\)" <<<"$1" || { printf '%s' "$f"; return 0; }
  done
  return 0
}

# True if any OPTION_FLAGS entry needs the check above
options_need_deploy_check() {
  local f
  for f in ${OPTION_FLAGS[@]+"${OPTION_FLAGS[@]}"}; do
    [[ " ${FLAGS_NEEDING_SUPPORT[*]} " == *" $f "* ]] && return 0
  done
  return 1
}

# ── Switch the repo to a branch; on failure write the refusal the dashboard
# needs and return non-zero. what = deploy | rollback (for the message).
switch_or_reject() {
  local env_val="$1" branch="$2" what="$3"
  local rc=0
  bash "$REPO_DIR/scripts/deploy/switch-branch.sh" "$branch" "$REPO_DIR" >> "$DEPLOY_LOG" 2>&1 9>&- || rc=$?
  if [ "$rc" -ne 0 ]; then
    reject_run "$env_val" "[deploy-daemon] switch failed branch=$branch env=$env_val rc=$rc — $what NOT run (see switch-branch output above)"
    return 1
  fi
  return 0
}

# ── Run IDs (#632): same rule as RUN_ID_RE in backend/utils/deployQueue.js
is_safe_run_id() {
  [[ "$1" =~ ^[A-Za-z0-9-]{8,64}$ ]]
}

# ── Deploy options (#616): same table as DEPLOY_OPTIONS in
# backend/utils/deployQueue.js. deploy_option_flags <env> <options-json>
# fills OPTION_FLAGS with fixed strings and OPTION_NAMES with the names, or
# returns 1 with OPTION_ERROR set. The JSON is only ever read by jq; no value
# from it reaches the command line or is echoed unquoted.
# The names this daemon applies, in flag order; written to the features file
# as options=… so the backend offers only these (#652: a #616 daemon writes no
# options= line and knows only the first three).
DAEMON_OPTIONS=(seed dry_run skip_regression skip_vitest skip_browser install_host_scripts)
OPTION_FLAGS=()
OPTION_NAMES=""
OPTION_ERROR=""
deploy_option_flags() {
  local env_val="$1" json="$2" type bad name
  OPTION_FLAGS=(); OPTION_NAMES=""; OPTION_ERROR=""
  [ -z "$json" ] || [ "$json" = "null" ] && return 0
  if ! type=$(jq -r 'type' <<< "$json" 2>/dev/null) || [ "$type" != "object" ]; then
    OPTION_ERROR="options is not an object"
    return 1
  fi
  bad=$(jq -r --arg known "${DAEMON_OPTIONS[*]}" 'keys[] | select(. as $k | ($known | split(" ") | index($k)) == null)' <<< "$json" | head -n1)
  if [ -n "$bad" ]; then
    OPTION_ERROR="unknown option $(printf '%q' "${bad:0:40}")"
    return 1
  fi
  bad=$(jq -r 'to_entries[] | select((.value | type) != "boolean") | .key' <<< "$json" | head -n1)
  if [ -n "$bad" ]; then
    OPTION_ERROR="option $bad is not true/false"
    return 1
  fi
  for name in "${DAEMON_OPTIONS[@]}"; do
    [ "$(jq -r --arg n "$name" '.[$n] == true' <<< "$json")" = "true" ] || continue
    if [ "$env_val" != "dev" ] && [ "$name" != "dry_run" ]; then
      OPTION_ERROR="option $name is for dev only"
      return 1
    fi
    case "$name" in
      seed)            OPTION_FLAGS+=(--seed) ;;
      dry_run)         OPTION_FLAGS+=(--dry-run) ;;
      skip_regression) OPTION_FLAGS+=(--skip-regression) ;;
      skip_vitest)     OPTION_FLAGS+=(--skip-vitest) ;;
      skip_browser)    OPTION_FLAGS+=(--skip-browser) ;;
      install_host_scripts) OPTION_FLAGS+=(--install-host-scripts) ;;
      *) OPTION_ERROR="option $name has no flag"; return 1 ;;
    esac
    OPTION_NAMES="${OPTION_NAMES:+$OPTION_NAMES,}$name"
  done
  return 0
}

# ── Features file (see the header). The commit this daemon was installed
# from, or "checkout" when it runs from a repo.
daemon_commit() {
  local c=""
  [ -f "$DAEMON_DIR/INSTALLED" ] && c=$(sed -n 's/^commit=//p' "$DAEMON_DIR/INSTALLED" | head -n1)
  printf '%s' "${c:-checkout}" | tr -cd 'A-Za-z0-9' | head -c 40
}

new_instance_id() {
  local id
  id=$(od -An -N8 -tx1 /dev/urandom 2>/dev/null | tr -cd '0-9a-f')
  [ -n "$id" ] || id="${RANDOM}${RANDOM}${RANDOM}"
  printf '%s-%s' "$(date +%s)" "$id"
}

# Deletes a features file left by an earlier daemon (stopped, crashed or
# killed), then writes this one's, atomically. A failure only means the
# dashboard won't offer options.
write_daemon_features() {
  local f="$FEATURES_FILE" old stopped="${FEATURES_FILE%/*}/.daemon-stopped"
  # Running again: drop the clean-stop marker first, so even if the features
  # file can't be written below, the backend lets plain deploys through (#606)
  if [ -e "$stopped" ]; then
    rm -f "$stopped" 2>/dev/null \
      && echo "[deploy-daemon] stopped marker removed at start file=$stopped" \
      || echo "[deploy-daemon] WARN: could not remove $stopped — the backend will refuse deploys as if this daemon were stopped" >&2
  fi
  if [ -e "$f" ]; then
    old=$(grep -E '^(instance|pid|started)=' "$f" 2>/dev/null | tr '\n' ' ' || true)
    if rm -f "$f" 2>/dev/null; then
      echo "[deploy-daemon] features file removed at start — left by an earlier daemon (${old}file=$f)"
    else
      echo "[deploy-daemon] WARN: could not remove the old features file $f — the backend may trust it until its heartbeat age passes 60s" >&2
    fi
  fi
  DAEMON_INSTANCE=$(new_instance_id)
  local names; names=$(IFS=,; echo "${DAEMON_OPTIONS[*]}")
  if printf 'deploy_options=1\noptions_queue=opts\noptions=%s\ninstance=%s\npid=%s\nstarted=%s\ncommit=%s\nheartbeat_seconds=%s\n' \
       "$names" "$DAEMON_INSTANCE" "$$" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$(daemon_commit)" "$HEARTBEAT_SECONDS" > "$f.tmp" 2>/dev/null \
     && mv -f "$f.tmp" "$f" 2>/dev/null; then
    echo "[deploy-daemon] features file written file=$f deploy_options=1 options_queue=opts options=$names instance=$DAEMON_INSTANCE heartbeat=${HEARTBEAT_SECONDS}s"
  else
    rm -f "$f.tmp" 2>/dev/null
    DAEMON_INSTANCE=""
    echo "[deploy-daemon] WARN: could not write $f — the dashboard will refuse deploy options and show no heartbeat until it exists (plain deploys and rollback still queue)" >&2
  fi
}

# Background heartbeat: touches the features file every HEARTBEAT_SECONDS
# while this daemon (pid $1) is alive and the file is still this instance's.
# Runs during long deploys too. Stops by itself if the daemon dies, even by
# SIGKILL, so the file then goes stale and the backend refuses options.
start_heartbeat() {
  [ -n "$DAEMON_INSTANCE" ] || return 0
  local parent=$$ f="$FEATURES_FILE" id="$DAEMON_INSTANCE" every="$HEARTBEAT_SECONDS"
  (
    trap - EXIT TERM INT
    while kill -0 "$parent" 2>/dev/null; do
      if ! grep -qx "instance=$id" "$f" 2>/dev/null; then
        echo "[deploy-daemon] heartbeat stopped — features file gone or replaced instance=$id"
        exit 0
      fi
      touch -c "$f" 2>/dev/null || true
      sleep "$every"
    done
  ) 9>&- &
  HEARTBEAT_PID=$!
  echo "[deploy-daemon] heartbeat started pid=$HEARTBEAT_PID every=${every}s instance=$id"
}

# On exit (systemctl stop/restart, crash under set -e): stop the heartbeat and
# delete the features file if it is still this instance's, so a daemon
# installed next — possibly an older one — inherits nothing. Then leave a
# .daemon-stopped marker: with no features file, it tells the backend this
# daemon stopped (refuse deploys) rather than can't write its file (#606).
# A fresh features file from another daemon always wins over the marker.
remove_daemon_features() {
  if [ -n "$HEARTBEAT_PID" ]; then
    kill "$HEARTBEAT_PID" 2>/dev/null || true
    HEARTBEAT_PID=""
  fi
  local stopped="${FEATURES_FILE%/*}/.daemon-stopped"
  printf 'stopped=%s\npid=%s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$$" > "$stopped" 2>/dev/null \
    && echo "[deploy-daemon] stopped marker written file=$stopped" \
    || echo "[deploy-daemon] WARN: could not write $stopped — the backend may let deploys queue to this stopped daemon" >&2
  [ -n "$DAEMON_INSTANCE" ] || return 0
  if grep -qx "instance=$DAEMON_INSTANCE" "$FEATURES_FILE" 2>/dev/null; then
    rm -f "$FEATURES_FILE" 2>/dev/null \
      && echo "[deploy-daemon] features file removed on exit instance=$DAEMON_INSTANCE" \
      || echo "[deploy-daemon] WARN: could not remove $FEATURES_FILE on exit — it goes stale for the backend within 60s" >&2
  fi
  DAEMON_INSTANCE=""
}

# ── Dry run (#616 review): never switch the live checkout. Fetch the target
# as this user (refs only — no checkout, no reset), then log what a real
# deploy would change. Returns 1 (after the refusal banners) if the fetch fails.
dry_run_prepare() {
  local env_val="$1" branch="$2"
  local current cur_sha target behind="?" files="?"
  current=$(git -C "$REPO_DIR" symbolic-ref --quiet --short HEAD 2>/dev/null || echo "detached")
  cur_sha=$(git -C "$REPO_DIR" rev-parse --short HEAD 2>/dev/null || echo "none")
  log_both "[deploy-daemon] dry run — no switch; fetching origin/$branch only, HEAD and working tree are left alone (repo on $current@$cur_sha)"
  if ! git -C "$REPO_DIR" fetch --quiet origin "+refs/heads/$branch:refs/remotes/origin/$branch" >> "$DEPLOY_LOG" 2>&1 9>&-; then
    reject_run "$env_val" "[deploy-daemon] dry run fetch failed env=$env_val branch=$branch — dry run NOT run, nothing was changed"
    return 1
  fi
  target=$(git -C "$REPO_DIR" rev-parse --short "refs/remotes/origin/$branch" 2>/dev/null || echo "none")
  behind=$(git -C "$REPO_DIR" rev-list --count "HEAD..refs/remotes/origin/$branch" 2>/dev/null || echo "?")
  files=$(git -C "$REPO_DIR" diff --name-only HEAD "refs/remotes/origin/$branch" 2>/dev/null | wc -l | tr -d ' ')
  log_both "[deploy-daemon] dry run — no switch; would deploy env=$env_val branch=$branch from=$current@$cur_sha to=origin/$branch@$target commits_behind=$behind files_changed=$files"
  return 0
}

# True if an .opts trigger's requested_at is older than OPTIONS_TRIGGER_MAX_AGE.
# An unreadable or missing time counts as not expired (the backend always sets it).
options_trigger_expired() {
  local requested="$1" req_epoch now
  [ -n "$requested" ] || return 1
  req_epoch=$(date -d "$requested" +%s 2>/dev/null) || return 1
  now=$(date +%s)
  [ $((now - req_epoch)) -gt "$OPTIONS_TRIGGER_MAX_AGE" ]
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
  local env_val sha branch run_id options_json requested REPO_DIR="" kind=deploy

  env_val=$(jq -r '.env // empty' "$req" 2>/dev/null || true)
  sha=$(jq -r '.rollback_sha // empty' "$req" 2>/dev/null || true)
  branch=$(jq -r '.branch // empty' "$req" 2>/dev/null || true)
  run_id=$(jq -r '.run_id // empty' "$req" 2>/dev/null || true)
  requested=$(jq -r '.requested_at // empty' "$req" 2>/dev/null || true)
  # Compact JSON, or "null" when absent; checked by deploy_option_flags below
  options_json=$(jq -c '.options // null' "$req" 2>/dev/null || echo '"unreadable"')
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

  local default_branch=dev
  [ "$env_val" = "prod" ] && default_branch=main

  # ── Rollback: reset the deploy branch to the given commit. The backend only
  # accepts commits on the deploy branch, but the dev repo may be on any
  # branch the dashboard deployed; deploy.sh --rollback is a hard reset of
  # whatever is checked out, so get onto the deploy branch first.
  if [ -n "$sha" ]; then
    if [ "$options_json" != "null" ]; then
      log_both "[deploy-daemon] rollback env=$env_val ignores deploy options — rollbacks take none"
    fi
    if ! check_git_ownership "$REPO_DIR" 2>> "$DEPLOY_LOG"; then
      reject_run "$env_val" "[deploy-daemon] rollback refused env=$env_val sha=$sha — .git has files not owned by $(id -un); fix: sudo chown -R $(id -un):$(id -gn) $REPO_DIR/.git"
      return 0
    fi
    local current
    current=$(git -C "$REPO_DIR" symbolic-ref --quiet --short HEAD 2>/dev/null || true)
    if [ "$current" = "$default_branch" ]; then
      log_both "[deploy-daemon] rollback env=$env_val sha=$sha — repo already on $default_branch, no switch"
    else
      log_both "[deploy-daemon] rollback env=$env_val sha=$sha — repo is on ${current:-a detached HEAD}, not $default_branch; switching to $default_branch first"
      switch_or_reject "$env_val" "$default_branch" rollback || return 0
    fi
    echo "[deploy-daemon] triggering rollback env=$env_val sha=$sha run=${run_id:--}"
    run_deploy_sh_closed "$env_val" "$REPO_DIR" --env "$env_val" --rollback "$sha"
    return 0
  fi

  # ── Deploy: switch to the branch, then deploy it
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

  if [[ "$req" == *.opts ]] && options_trigger_expired "$requested"; then
    reject_run "$env_val" "[deploy-daemon] refused expired options trigger env=$env_val branch=$branch requested_at=$(printf '%q' "${requested:0:40}") max_age=${OPTIONS_TRIGGER_MAX_AGE}s — deploy NOT run (queued while no daemon read options; deploy again from the dashboard)"
    return 0
  fi

  if ! deploy_option_flags "$env_val" "$options_json"; then
    reject_run "$env_val" "[deploy-daemon] refused deploy options env=$env_val branch=$branch reason=$OPTION_ERROR — deploy NOT run"
    return 0
  fi
  local flags_text="${OPTION_FLAGS[*]:-none}" dry_run=0 f
  for f in ${OPTION_FLAGS[@]+"${OPTION_FLAGS[@]}"}; do [ "$f" = "--dry-run" ] && dry_run=1; done

  if ! check_git_ownership "$REPO_DIR" 2>> "$DEPLOY_LOG"; then
    reject_run "$env_val" "[deploy-daemon] switch failed branch=$branch env=$env_val reason=git-ownership — fix: sudo chown -R $(id -un):$(id -gn) $REPO_DIR/.git"
    return 0
  fi

  local missing="" deploy_text
  if [ "$dry_run" -eq 1 ]; then
    dry_run_prepare "$env_val" "$branch" || return 0
    # A dry run runs the current checkout's deploy.sh
    if options_need_deploy_check; then
      deploy_text=$(cat "$REPO_DIR/scripts/deploy/deploy.sh" 2>/dev/null || true)
      missing=$(missing_deploy_flag "$deploy_text")
      if [ -n "$missing" ]; then
        reject_run "$env_val" "[deploy-daemon] refused deploy options env=$env_val branch=$branch reason=the checkout's deploy.sh does not support $missing (it predates the option; deploy a branch that has it first) — dry run NOT run, nothing was changed"
        return 0
      fi
    fi
  else
    # A real deploy runs origin/<branch>'s deploy.sh after the switch: check it
    # BEFORE switching, so an older branch never leaves dev half-switched
    if options_need_deploy_check; then
      if ! git -C "$REPO_DIR" fetch --quiet origin "+refs/heads/$branch:refs/remotes/origin/$branch" >> "$DEPLOY_LOG" 2>&1 9>&-; then
        reject_run "$env_val" "[deploy-daemon] refused deploy options env=$env_val branch=$branch reason=could not fetch origin/$branch to check its deploy.sh — deploy NOT run, checkout not switched"
        return 0
      fi
      deploy_text=$(git -C "$REPO_DIR" show "refs/remotes/origin/$branch:scripts/deploy/deploy.sh" 2>/dev/null || true)
      missing=$(missing_deploy_flag "$deploy_text")
      if [ -n "$missing" ]; then
        reject_run "$env_val" "[deploy-daemon] refused deploy options env=$env_val branch=$branch reason=deploy.sh on origin/$branch does not support $missing (the branch predates the option; merge dev into it, or untick the option) — deploy NOT run, checkout not switched"
        return 0
      fi
      log_both "[deploy-daemon] options check env=$env_val branch=$branch — deploy.sh on origin/$branch supports ${OPTION_FLAGS[*]}"
    fi
    log_both "[deploy-daemon] switching env=$env_val branch=$branch repo=$REPO_DIR"
    switch_or_reject "$env_val" "$branch" deploy || return 0
  fi

  log_both "[deploy-daemon] deploy env=$env_val branch=$branch options=${OPTION_NAMES:-none} flags=$flags_text"
  echo "[deploy-daemon] triggering deploy env=$env_val branch=$branch run=${run_id:--} flags=$flags_text"
  run_deploy_sh_closed "$env_val" "$REPO_DIR" --env "$env_val" "$branch" ${OPTION_FLAGS[@]+"${OPTION_FLAGS[@]}"}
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

# ── Which code this daemon is (#629 review): the installer writes INSTALLED
# next to the scripts. Without it, the daemon is running from a checkout.
report_daemon_code() {
  if [ -f "$DAEMON_DIR/INSTALLED" ]; then
    local branch commit
    branch=$(sed -n 's/^branch=//p' "$DAEMON_DIR/INSTALLED" | head -n1)
    commit=$(sed -n 's/^commit=//p' "$DAEMON_DIR/INSTALLED" | head -n1)
    echo "[deploy-daemon] code: installed copy dir=$DAEMON_DIR branch=${branch:-?} commit=${commit:0:12}"
  else
    echo "[deploy-daemon] WARN: running from $DAEMON_DIR, not an installed copy — a branch switch of that checkout changes this daemon's code at the next restart. Fix: bash <repo>/scripts/deploy/install-deploy-daemon.sh, then install the new unit (docs/RUNBOOK.md §0)" >&2
  fi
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

  echo "[deploy-daemon] started pid=$$ (branch deploys #627, flock + run IDs #631/#632, deploy options #616)"
  report_daemon_code

  acquire_daemon_lock || exit 1
  # From here on, leave no features file behind however the daemon stops
  trap remove_daemon_features EXIT
  trap 'echo "[deploy-daemon] stopping on SIGTERM pid=$$"; exit 143' TERM
  trap 'echo "[deploy-daemon] stopping on SIGINT pid=$$"; exit 130' INT
  write_daemon_features
  start_heartbeat

  # Triggers run one at a time, oldest first (file names start with a
  # timestamp; one glob, so .json and .opts are in one sorted list): a
  # request queued while another deploy runs waits its turn, and its
  # dashboard stream follows its own run ID (#632). Dotfiles (the features
  # file, temp files) never match *.
  while true; do
    for req in "$QUEUE_DIR"/*; do
      case "$req" in *.json|*.opts) ;; *) continue ;; esac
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
