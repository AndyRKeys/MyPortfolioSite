#!/usr/bin/env bash
# ai-lab-daemon.sh — host daemon behind the admin AI Lab page (#642).
# Runs as this (the host) user under the user unit claude-lab.service
# (installed by install-claude-session.sh). Two jobs:
#   every STATUS seconds: write $QUEUE_DIR/status.json (tmux session, windows,
#                         Remote Control, the 10 most recent conversations)
#   every POLL seconds:   take the oldest trigger $QUEUE_DIR/<epoch-ms>-<action>.json,
#                         delete it, validate it, run claude-session-launch.sh and
#                         write $QUEUE_DIR/results/<run_id>.json
#
# Trigger JSON: {"action":"wake"|"new"|"resume"|"close"|"kill","run_id":"…","requested_at":"…",
#                "env":"…","session_id":"…" (resume only), "window_id":"@<n>" (close only)}
#   wake    claude-session-launch.sh (starts the session if absent; never replaces one)
#   new     claude-session-launch.sh --new (a fresh conversation in the configured DIR, in its
#           own n-<MMDD-HHMMSS> window; the trigger carries no folder, prompt or command. The
#           launcher's own fixed startup prompts (#660) need nothing from here)
#   resume  claude-session-launch.sh --resume ID --dir FOLDER. ID must be in this
#           daemon's own fresh recent list, and FOLDER comes from that list: no prompt
#           text, folder or command is ever taken from a trigger. A conversation that
#           is already open (open:true) is refused. open means: an r-<id8> tmux window,
#           a process running --resume <id>, a live Claude process whose
#           ~/.claude/sessions/<pid>.json names the conversation (pid alive, same start time,
#           so a recycled pid doesn't count; covers sessions started in a plain terminal and
#           those the main window's Remote Control server starts). A recent transcript write
#           alone never counts: a conversation that just ended writes its transcript too.
#   close   claude-session-launch.sh --close-window @<n>. The id must be a window of the session
#           in this daemon's own live tmux list at the time it runs; the name is never used to
#           find it (two windows can share a name). Other windows keep running.
#   kill    claude-session-launch.sh --kill (stops the tmux session and every window in
#           it; already stopped is not an error). The daemon itself, under claude-lab.service,
#           is unaffected — only the session it controls stops. Nothing restarts the session:
#           Wake on the AI Lab page, or the next boot.
# Triggers older than TRIGGER_MAX_AGE seconds (from the file name's epoch-ms) are
# refused. Trigger values reach the launcher only as separate argv entries, after
# validation. Titles are written to status.json (admin page only) and never logged.
#
# Config/test seams: AI_LAB_QUEUE_DIR (~/ai-lab-queue), AI_LAB_POLL_SECONDS (2),
# AI_LAB_STATUS_SECONDS (15), AI_LAB_TRIGGER_MAX_AGE_SECONDS (600), AI_LAB_LAUNCHER
# (claude-session-launch.sh beside this script), AI_LAB_CLAUDE_PROJECTS
# (~/.claude/projects), AI_LAB_CLAUDE_SESSIONS (~/.claude/sessions; only <pid>.json is
# read, never the .key files beside them), CLAUDE_SESSION_CONFIG (the launcher's KEY=VALUE file: SESSION,
# MODE, DIR; read, never sourced), AI_LAB_DIRS (colon-separated folders whose
# conversations are listed; default: DIR plus ~/MyPortfolioSite if it exists).
# Sourcing the script defines the functions without starting the loop.
#
# Exit codes: 0 stopped, or another instance holds the lock · 2 jq/tmux/flock missing
#             3 queue dir missing or not writable
# Logs: "[ai-lab-daemon] ..." on stderr (journalctl -t claude-lab)
set -euo pipefail

QUEUE_DIR="${AI_LAB_QUEUE_DIR:-$HOME/ai-lab-queue}"
POLL_SECONDS="${AI_LAB_POLL_SECONDS:-2}"
STATUS_SECONDS="${AI_LAB_STATUS_SECONDS:-15}"
TRIGGER_MAX_AGE_SECONDS="${AI_LAB_TRIGGER_MAX_AGE_SECONDS:-600}"
DAEMON_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
LAUNCHER="${AI_LAB_LAUNCHER:-$DAEMON_DIR/claude-session-launch.sh}"
CLAUDE_PROJECTS="${AI_LAB_CLAUDE_PROJECTS:-$HOME/.claude/projects}"
CLAUDE_SESSIONS="${AI_LAB_CLAUDE_SESSIONS:-$HOME/.claude/sessions}"
CONFIG_FILE="${CLAUDE_SESSION_CONFIG:-$HOME/.config/claude-session/config}"
MAX_RECENT=10
RESULT_MAX_AGE_MINUTES=$((24 * 60))
INSTANCE=""

WINDOW_ID_RE='^@[0-9]{1,6}$'
SESSION_ID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
RUN_ID_RE='^[A-Za-z0-9-]{8,64}$'

log() { echo "[ai-lab-daemon] $*" >&2; }

# ── Settings
# Same file and keys as the launcher; read, never sourced
load_config() {
  SESSION=claude
  DIR="$HOME/MyPortfolioSite-dev"
  MODE=remote
  ALLOW_ENVS=prod
  local key value
  if [ -f "$CONFIG_FILE" ]; then
    while IFS='=' read -r key value || [ -n "$key" ]; do
      case "$key" in
        SESSION) SESSION="$value" ;;
        DIR) DIR="$value" ;;
        MODE) MODE="$value" ;;
        ALLOW_ENVS) ALLOW_ENVS="$value" ;;
      esac
    done < "$CONFIG_FILE"
  fi
  SESSION="${CLAUDE_SESSION_NAME:-$SESSION}"
  DIR="${CLAUDE_SESSION_DIR:-$DIR}"
  MODE="${CLAUDE_SESSION_MODE:-$MODE}"
  ALLOW_ENVS="${AI_LAB_ALLOW_ENVS:-$ALLOW_ENVS}"
}

# Is a trigger's env (the backend's DEPLOY_ENV) one this daemon obeys? Dev and prod share
# the queue folder, and dev runs unreviewed branches, so only prod is obeyed unless
# ALLOW_ENVS in the config lists more (comma-separated, e.g. prod,dev).
env_allowed() {
  [ -n "$1" ] && tr ',' '\n' <<<"$ALLOW_ENVS" | tr -d ' ' | grep -qxF -- "$1"
}
load_config

# Folders whose conversations are listed, one per line, de-duplicated
lab_dirs() {
  local d seen=":" list
  if [ -n "${AI_LAB_DIRS:-}" ]; then
    list="$AI_LAB_DIRS"
  else
    list="$DIR"
    [ -d "$HOME/MyPortfolioSite" ] && list="$list:$HOME/MyPortfolioSite"
  fi
  local IFS=':'
  for d in $list; do
    [ -n "$d" ] || continue
    case "$seen" in *":$d:"*) continue ;; esac
    seen="$seen$d:"
    printf '%s\n' "$d"
  done
}

# ── Conversations
# Claude Code keeps each folder's conversations in <projects>/<folder path with
# every character other than letters and digits replaced by '-'>/<uuid>.jsonl
project_dir_for() {
  printf '%s/%s\n' "$CLAUDE_PROJECTS" "$(printf '%s' "$1" | sed 's/[^A-Za-z0-9]/-/g')"
}

iso_from_epoch() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ; }

# Drop control characters; cut to $2 characters
clean_text() {
  # tr drops ASCII control bytes (multibyte bytes are >= 0x80, untouched); jq cuts by
  # code point, so a UTF-8 character is never split, whatever the locale
  printf '%s' "$1" | tr -d '[:cntrl:]' | jq -Rjs --argjson n "$2" '.[0:$n]'
}

# pid<TAB>session id of running Claude processes, one per line. Claude Code writes
# <sessions>/<pid>.json ({pid, sessionId, procStart, ...}) for each live interactive
# process. A file counts only if its pid is alive and, when procStart is given, the
# process started at that time (field 22 of /proc/<pid>/stat), so a stale file whose pid
# was reused never marks a conversation open. The .key files beside them hold a token
# and are never opened.
live_sessions() {
  local f base pid sid start actual
  for f in "$CLAUDE_SESSIONS"/*.json; do
    [ -f "$f" ] || continue
    base="$(basename "$f" .json)"
    [[ "$base" =~ ^[0-9]+$ ]] || continue
    IFS=$'\t' read -r pid sid start < <(jq -r '[(.pid|tostring), (.sessionId // ""), (.procStart // "" | tostring)] | @tsv' "$f" 2>/dev/null) || continue
    [ "$pid" = "$base" ] || continue
    [[ "$sid" =~ $SESSION_ID_RE ]] || continue
    [ -r "/proc/$pid/stat" ] || continue
    if [ -n "$start" ]; then
      actual="$(awk '{sub(/.*\) /, ""); print $20}' "/proc/$pid/stat" 2>/dev/null || true)"
      [ "$actual" = "$start" ] || continue
    fi
    printf '%s\t%s\n' "$pid" "$sid"
  done
}

# window id<TAB>session id for each window whose own shell started a live Claude (#723): new and
# resumed windows. The main window's conversations belong to its Remote Control process instead
window_sessions() {
  local pid sid ppid panes
  panes="$(tmux list-windows -t "=$SESSION" -F '#{window_id}'$'\t''#{pane_pid}' 2>/dev/null || true)"
  while IFS=$'\t' read -r pid sid; do
    [ -n "$pid" ] || continue
    ppid="$(awk '{sub(/.*\) /, ""); print $2}' "/proc/$pid/stat" 2>/dev/null || true)"
    [ -n "$ppid" ] || continue
    awk -F'\t' -v p="$ppid" -v s="$sid" '$2 == p { print $1 "\t" s; exit }' <<<"$panes"
  done < <(live_sessions)
}

# id<TAB>name per window of the session, nothing if it isn't running
window_rows() {
  tmux list-windows -t "=$SESSION" -F '#{window_id}'$'\t''#{window_name}' 2>/dev/null || true
}

open_window_names() {
  tmux list-windows -t "=$SESSION" -F '#{window_name}' 2>/dev/null || true
}

# The whole file is never parsed: files run to many MB. grep -F finds the lines, jq reads only those.
# In order (#722): the last /rename (or --name) name, Claude's own last title, the first typed prompt
conversation_title() {
  local title
  title="$(grep -F -e '"type":"custom-title"' -e '"type":"ai-title"' "$1" 2>/dev/null | jq -Rnr '
    reduce (inputs | fromjson? | objects) as $l ({};
      if $l.type == "custom-title" then .custom = $l.customTitle
      elif $l.type == "ai-title" then .ai = $l.aiTitle else . end)
    | [.custom, .ai | strings | select(length > 0)][0] // empty' 2>/dev/null || true)"
  [ -n "$title" ] || title="$(first_prompt "$1")"
  title="$(clean_text "$title" 120)"
  [ -n "$title" ] || title="(untitled)"
  printf '%s' "$title"
}

# The first prompt a person typed, on one line; nothing if there is none. Text starting with
# "<" is a slash command (so the #660 startup prompts too) or text Claude Code injected.
# jq stops at the first match, so the rest of a large file isn't read
first_prompt() {
  grep -F '"type":"user"' "$1" 2>/dev/null | jq -Rnr '
    first(inputs | fromjson? | objects
      | select(.type == "user" and (.isMeta or .isSidechain or .isCompactSummary | not))
      | select((.origin.kind? // "human") == "human")
      | .message.content? | if type == "array" then map(select(.type? == "text") | .text) | join(" ") else . end
      | strings | gsub("\\s+"; " ") | ltrimstr(" ")
      | select(length > 0 and (startswith("<") | not)) | .[0:200])' 2>/dev/null || true
}

conversation_branch() {
  local line branch
  line="$(tac "$1" 2>/dev/null | grep -m1 -F '"gitBranch"' || true)"
  branch=""
  [ -n "$line" ] && branch="$(printf '%s' "$line" | jq -r '.gitBranch // empty' 2>/dev/null || true)"
  clean_text "$branch" 200
}

# JSON array, newest first, at most MAX_RECENT, per the status.json shape
list_recent() {
  local folder pdir f base mtime windows id id8 open title branch
  local rows=()
  while IFS= read -r folder; do
    pdir="$(project_dir_for "$folder")"
    [ -d "$pdir" ] || continue
    while IFS=$'\t' read -r mtime f; do
      base="$(basename "$f" .jsonl)"
      [[ "$base" =~ $SESSION_ID_RE ]] || continue
      rows+=("$mtime"$'\t'"$folder"$'\t'"$f")
    done < <(find "$pdir" -maxdepth 1 -type f -name '*.jsonl' -printf '%T@\t%p\n' 2>/dev/null)
  done < <(lab_dirs)

  windows="$(open_window_names)"
  local live
  live="$(live_sessions | cut -f2)"
  local out="[]" n=0 entry
  if [ "${#rows[@]}" -gt 0 ]; then
    while IFS=$'\t' read -r mtime folder f; do
      [ "$n" -lt "$MAX_RECENT" ] || break
      id="$(basename "$f" .jsonl)"
      id8="${id:0:8}"
      open=false
      if grep -qxF "r-$id8" <<<"$windows"; then
        open=true
      elif pgrep -u "$(id -u)" -f -- "--resume $id" >/dev/null 2>&1; then
        open=true
      elif grep -qxF "$id" <<<"$live"; then
        open=true # a live Claude process names this conversation (any window, terminal or Remote Control)
      fi
      title="$(conversation_title "$f")"
      branch="$(conversation_branch "$f")"
      entry="$(jq -n --arg id "$id" --arg title "$title" --arg folder "$folder" \
        --arg branch "$branch" --arg updated "$(iso_from_epoch "${mtime%.*}")" --argjson open "$open" \
        '{id:$id, title:$title, folder:$folder, branch:$branch, updated_at:$updated, open:$open}')" || return 1
      out="$(jq -c --argjson e "$entry" '. + [$e]' <<<"$out")" || return 1
      n=$((n + 1))
    done < <(printf '%s\n' "${rows[@]}" | sort -t$'\t' -k1,1nr)
  fi
  printf '%s\n' "$out"
}

# ── Status
write_status() {
  local running=false windows_json="[]" window_list="[]" rc=false recent tmp
  if tmux has-session -t "=$SESSION" 2>/dev/null; then
    running=true
    windows_json="$(open_window_names | jq -R . | jq -s -c .)"
    window_list="$(window_rows | jq -R -c 'split("\t") | select(length == 2) | {id: .[0], name: .[1]}' \
      | jq -s -c --arg held "$(window_sessions)" '
        ($held | split("\n") | map(split("\t") | select(length == 2) | {(.[0]): .[1]}) | add // {}) as $sid
        | map(if $sid[.id] then . + {session_id: $sid[.id]} else . end)')"
  fi
  pgrep -u "$(id -u)" -f -- 'remote-control' >/dev/null 2>&1 && rc=true
  if ! recent="$(list_recent)"; then
    log "ERROR: write_status could not list conversations — status.json left as it was"
    return 1
  fi
  tmp="$QUEUE_DIR/status.json.tmp"
  jq -n --arg written "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg instance "$INSTANCE" \
    --arg mode "$MODE" --arg session "$SESSION" --argjson running "$running" --arg allow "$ALLOW_ENVS" \
    --argjson windows "$windows_json" --argjson window_list "$window_list" --argjson rc "$rc" --argjson recent "$recent" \
    '{version:1, written_at:$written, instance:$instance, mode:$mode,
      session:{name:$session, running:$running, windows:$windows, window_list:$window_list},
      remote_control:$rc, recent:$recent,
      allow_envs:($allow | split(",") | map(gsub(" "; "")) | map(select(length > 0)))}' > "$tmp" || {
    log "ERROR: write_status could not build status.json — left as it was"
    rm -f "$tmp"
    return 1
  }
  mv -f "$tmp" "$QUEUE_DIR/status.json" || { log "ERROR: write_status could not publish status.json"; rm -f "$tmp"; return 1; }
}

# ── Triggers
write_result() { # run_id action ok(true|false) message
  local tmp="$QUEUE_DIR/results/.$1.tmp"
  jq -n --arg run_id "$1" --arg action "$2" --argjson ok "$3" --arg message "$4" \
    --arg finished "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    '{run_id:$run_id, action:$action, ok:$ok, message:$message, finished_at:$finished}' > "$tmp" || {
    log "ERROR: could not build result run_id=$1 — no result file written"
    rm -f "$tmp"
    return 1
  }
  mv -f "$tmp" "$QUEUE_DIR/results/$1.json" || { log "ERROR: could not publish result run_id=$1"; rm -f "$tmp"; return 1; }
}

refuse() { # run_id action reason
  log "refused run_id=$1 action=${2:-?} outcome=refused reason=$3"
  write_result "$1" "${2:-unknown}" false "$3" || log "ERROR: run_id=$1 outcome=refused but no result could be written"
  write_status || log "WARN: write_status failed after refusal run_id=$1"
  return 0
}

process_trigger() {
  local file="$1" name ts action run_id session_id window_id trig_env now_ms age_ms
  local recent folder args out rc msg
  name="$(basename "$file")"
  action="$(jq -r '.action // empty' "$file" 2>/dev/null || true)"
  run_id="$(jq -r '.run_id // empty' "$file" 2>/dev/null || true)"
  session_id="$(jq -r '.session_id // empty' "$file" 2>/dev/null || true)"
  window_id="$(jq -r '.window_id // empty' "$file" 2>/dev/null || true)"
  trig_env="$(jq -r '.env // empty' "$file" 2>/dev/null || true)"

  if ! rm -f -- "$file" 2>/dev/null || [ -e "$file" ]; then
    log "ERROR: cannot delete trigger $name — not acting on it (check ownership of $QUEUE_DIR)"
    return 2
  fi

  if ! [[ "$run_id" =~ $RUN_ID_RE ]]; then
    log "refused trigger=$name outcome=refused reason=invalid run_id (no result written)"
    return 0
  fi
  case "$action" in
    wake|new|resume|close|kill) ;;
    *) refuse "$run_id" "" "unknown action"; return 0 ;;
  esac

  if ! env_allowed "$trig_env"; then
    refuse "$run_id" "$action" "requests from env=${trig_env:-none} are not allowed (ALLOW_ENVS=$ALLOW_ENVS)"; return 0
  fi

  ts="${name%%-*}"
  if ! [[ "$ts" =~ ^[0-9]{1,13}$ ]]; then
    refuse "$run_id" "$action" "trigger file name has no usable timestamp"; return 0
  fi
  now_ms="$(date +%s%3N)"
  age_ms=$((now_ms - 10#$ts))
  # up to 5 s of skew is tolerated: a strict "< 0" once refused a fresh trigger in 1 of ~10
  # test runs on the server (queued and read within milliseconds)
  if [ "$age_ms" -lt -5000 ]; then
    refuse "$run_id" "$action" "request is dated in the future — check the clock"; return 0
  fi
  if [ "$age_ms" -gt $((TRIGGER_MAX_AGE_SECONDS * 1000)) ]; then
    refuse "$run_id" "$action" "request is too old ($((age_ms / 1000))s) — nobody is waiting for it, ask again"; return 0
  fi

  args=()
  if [ "$action" = resume ]; then
    if ! [[ "$session_id" =~ $SESSION_ID_RE ]]; then
      refuse "$run_id" "$action" "invalid session id"; return 0
    fi
    if ! recent="$(list_recent)"; then
      log "ERROR: run_id=$run_id could not list conversations"
      refuse "$run_id" "$action" "could not list conversations"; return 0
    fi
    folder="$(jq -r --arg id "$session_id" '[.[] | select(.id == $id)][0].folder // empty' <<<"$recent")"
    if [ -z "$folder" ]; then
      refuse "$run_id" "$action" "session not in recent list"; return 0
    fi
    if [ "$(jq -r --arg id "$session_id" '[.[] | select(.id == $id)][0].open' <<<"$recent")" = true ]; then
      refuse "$run_id" "$action" "that conversation is already open"; return 0
    fi
    args=(--resume "$session_id" --dir "$folder")
  elif [ "$action" = new ]; then
    args=(--new)
  elif [ "$action" = close ]; then
    if ! [[ "$window_id" =~ $WINDOW_ID_RE ]]; then
      refuse "$run_id" "$action" "invalid window id"; return 0
    fi
    if ! cut -f1 <<<"$(window_rows)" | grep -qxF -- "$window_id"; then
      refuse "$run_id" "$action" "window not open in the session"; return 0
    fi
    args=(--close-window "$window_id")
  elif [ "$action" = kill ]; then
    args=(--kill)
  fi

  log "running run_id=$run_id action=$action"
  # Without INVOCATION_ID the launcher also sends its lines to journalctl -t claude-session: under
  # this unit its stderr comes back here, and only the last line would be logged (#728)
  if out="$(env -u INVOCATION_ID "$LAUNCHER" ${args[@]+"${args[@]}"} </dev/null 2>&1 9>&-)"; then rc=0; else rc=$?; fi
  msg="$(clean_text "$(printf '%s\n' "$out" | tail -1)" 300)"
  if [ "$rc" -eq 0 ]; then
    [ -n "$msg" ] || msg="done"
    log "finished run_id=$run_id action=$action outcome=ok message=$msg"
    write_result "$run_id" "$action" true "$msg" || log "ERROR: run_id=$run_id action=$action ran but its result could not be written"
  else
    [ -n "$msg" ] || msg="launcher failed"
    log "finished run_id=$run_id action=$action outcome=failed rc=$rc reason=$msg"
    write_result "$run_id" "$action" false "$msg (exit $rc)" || log "ERROR: run_id=$run_id action=$action failed and its result could not be written"
  fi
  write_status || log "WARN: write_status failed after run_id=$run_id"
  return 0
}

next_trigger() {
  local f
  for f in "$QUEUE_DIR"/[0-9]*.json; do
    [ -f "$f" ] && { printf '%s\n' "$f"; return 0; }
  done
  return 1
}

prune_results() {
  find "$QUEUE_DIR/results" -maxdepth 1 -type f -name '*.json' -mmin "+$RESULT_MAX_AGE_MINUTES" -delete 2>/dev/null || true
}

# ── Main
main() {
  local bin
  for bin in jq tmux flock; do
    if ! command -v "$bin" >/dev/null 2>&1; then
      log "FATAL: $bin not found in PATH=$PATH"
      exit 2
    fi
  done
  if [ ! -d "$QUEUE_DIR" ] || [ ! -w "$QUEUE_DIR" ]; then
    log "FATAL: $QUEUE_DIR is missing or not writable — run: sudo chown -R $USER:$USER ~/ai-lab-queue"
    exit 3
  fi
  exec 9>"$QUEUE_DIR/.daemon.lock"
  if ! flock -n 9; then
    log "another instance holds $QUEUE_DIR/.daemon.lock — exiting"
    exit 0
  fi
  mkdir -p "$QUEUE_DIR/results"
  INSTANCE="$(date -u +%Y%m%dT%H%M%SZ)-$(od -An -N2 -tx1 /dev/urandom | tr -d ' \n')"
  log "started pid=$$ instance=$INSTANCE queue=$QUEUE_DIR session=$SESSION mode=$MODE allow_envs=$ALLOW_ENVS"

  trap 'rm -f "$QUEUE_DIR/status.json" "$QUEUE_DIR/status.json.tmp"' EXIT
  trap 'log "stopping on SIGTERM"; exit 143' TERM
  trap 'log "stopping on SIGINT"; exit 130' INT

  local last_status=-1 now trigger sleeper
  while true; do
    now=$SECONDS
    if [ "$last_status" -lt 0 ] || [ $((now - last_status)) -ge "$STATUS_SECONDS" ]; then
      write_status || log "WARN: write_status failed"
      prune_results
      last_status=$now
    fi
    if trigger="$(next_trigger)"; then
      # rc 2 (trigger could not be deleted) falls through to the sleep: no hot loop
      process_trigger "$trigger" && continue
    fi
    sleep "$POLL_SECONDS" 9>&- &
    sleeper=$!
    wait "$sleeper" || true
  done
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
