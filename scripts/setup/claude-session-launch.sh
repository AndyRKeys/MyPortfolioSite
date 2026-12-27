#!/usr/bin/env bash
# claude-session-launch.sh — start Claude Code in a detached tmux session (#641)
#
# Run at boot by the claude-session user service, and by
# scripts/ops/claude-session.ps1 before it attaches. Safe to run any number of
# times: starting or resuming leaves an existing session alone, never killing or
# replacing it. --kill stops it instead, on request only (#642).
#
# Usage: claude-session-launch.sh [--session NAME] [--dir DIR] [--mode remote|terminal]
#                                 [--permission-mode MODE] [--spawn MODE] [--resume ID] [--new] [--kill] [--close-window ID]
#                                 [--startup-prompts on|off] [--validate-only]
#   (--main-refused is internal: only the main window's own command runs it, #728, below)
#   --validate-only  check the settings and exit; starts nothing (used by the installer)
#   --resume ID      open conversation ID (a session UUID) in its own tmux window 'r-<first 8
#                    chars of ID>' of the session, creating the session if it is not running.
#                    Remote mode: claude --resume ID --remote-control --permission-mode MODE;
#                    terminal mode: claude --resume ID. A window with that name that already
#                    exists is left alone. Used by the AI Lab daemon (#642).
#   --new            open a fresh conversation in DIR in its own tmux window 'n-<MMDD-HHMMSS>'
#                    of the session, creating the session if it is not running. Remote mode:
#                    claude --remote-control --permission-mode MODE; terminal mode: claude.
#                    Named '<UK date> #<n>' (#723, below). Takes no other input. Refused
#                    together with --resume or --kill. Used by the AI Lab page's New session
#                    button (#642). Starts with the startup prompts unless they are off
#                    (#660, below).
#   --startup-prompts on|off  whether a --new conversation starts with the startup prompts
#                    (default on; config key STARTUP_PROMPTS, env CLAUDE_SESSION_STARTUP_PROMPTS).
#                    Only on or off: the prompt text is fixed in this script, below.
#   --close-window ID  close one window of the session by its tmux window id (@<n>), ending
#                    the Claude process in it; the other windows keep running. The id must
#                    belong to this session. Closing the last window ends the session (tmux),
#                    which is then the same as --kill. Already gone is not an error. Refused
#                    together with any other action. Used by the AI Lab page's per-window
#                    Close button (#642).
#   --kill           stop the tmux session (and every window in it, ending any running Claude
#                    process). Already stopped is not an error. Refused together with --resume.
#                    Nothing restarts it: the next boot, or Wake on the AI Lab page. Used by the
#                    AI Lab page's kill switch (#642).
#
# Modes:
#   remote    claude remote-control --permission-mode MODE --spawn MODE: use the
#             session from claude.ai/code or the Claude app, no SSH needed (default).
#             --spawn is always passed: without it Remote Control asks for a spawn
#             mode on first use in a folder, and at boot nobody is there to answer.
#   terminal  claude --continue (or plain claude if DIR has no conversation yet),
#             for use over SSH: tmux attach -t NAME
# When Claude exits, the window drops to a login shell instead of closing.
#
# Startup prompts (#660): a --new conversation starts with two fixed prompts, in this order:
#   1. /superpowers:using-superpowers
#   2. Familiarise yourself with the project and its key documents and recap
# sent together as claude's one initial prompt argument ("/superpowers:using-superpowers
# Familiarise ..."), so the skill loads first and the recap request follows in the same
# turn, with no timing or typing into tmux. Resume and the main window never get them.
# Auto-start (#725): when a run opens the main window in remote mode (boot, or Wake), it also
# runs --new, so one primed and named conversation is ready; the main window then doesn't
# create its own empty one. Logged as primed=yes, off or failed (main window kept).
# The text lives only here: the config, environment, flags and the AI Lab daemon can turn
# it on or off, never change it. Logs say startup-prompts=2 (or off), never the text.
#
# Remote Control refused after a stop (#728): a Remote Control server that hosted a
# conversation doesn't deregister when it stops (SIGHUP from tmux, or SIGINT alike): Claude Code
# keeps its environment so the conversation can be resumed, and for about 3 minutes (150-180 s measured)
# Anthropic's side refuses any new server in the folder that doesn't ask to reuse it: "This
# folder is already served by a terminal `claude remote-control` on this device. Stop it
# first.", exit 69. `--no-create-session-in-dir` never asks to reuse it; without that flag the
# server reads ~/.claude/projects/<folder>/bridge-pointer.json and does. So when the main
# window's server exits with 69, the window runs this script with --main-refused, which:
#   1. at once runs the server again without --no-create-session-in-dir (it reuses the kept
#      environment and picks up the conversation it held), if the first run had that flag;
#   2. then, while it still gets 69, retries the first command after each delay in
#      CLAUDE_SESSION_RC69_DELAYS (seconds, default "90 120": past the ~3 minutes), then gives up.
# Each step is logged ("main window: Remote Control refused (rc=69) ... attempt N/M").
# After opening the main window, the launcher waits CLAUDE_SESSION_WAKE_CHECK_SECONDS (default
# 8; 0 skips it) and reads ~/.local/state/claude-session/main-<session>.state, which the window
# writes: if Remote Control exited, or is waiting to retry, it says so and exits 5, so Wake
# reports the truth instead of success.
#
# Names (#723): a --new conversation is named with today's UK date and a number that starts
# at 1 each day, e.g. "2026-12-27 #1" (claude --name; /rename still replaces it). The last
# number used is kept in ~/.local/state/claude-session/new-count. If that can't be saved, the
# name is the date and time instead and the conversation still starts.
#
# Settings, later ones win: built-in defaults, the config file written by
# install-claude-session.sh (~/.config/claude-session/config), CLAUDE_SESSION_*
# environment variables, then the flags above.
#   Defaults: session claude · dir ~/MyPortfolioSite-dev · mode remote
#             permission-mode auto · spawn same-dir (same-dir, worktree or session)
#             startup-prompts on (on or off)
#
# Exit codes: 0 started/already running/open, or stopped/already stopped · 2 bad usage or
#             setting (including a bad --resume id, or --kill/--new combined with another
#             action), or tmux/claude
#             missing · 3 DIR missing · 4 tmux could not start or stop the session/window
#             5 the main window opened but its Remote Control exited at once, or is waiting
#               to retry after rc=69 (#728)
#             --main-refused exits with the last claude exit code
#
# Logs: "[claude-session] ..." on stderr and in the journal (journalctl -t claude-session)

set -euo pipefail

CONFIG_FILE="${CLAUDE_SESSION_CONFIG:-$HOME/.config/claude-session/config}"

log() {
    echo "[claude-session] $*" >&2
    # Under systemd stderr already reaches the journal (SyslogIdentifier=claude-session)
    if { [ -z "${INVOCATION_ID:-}" ] || [ "${FORCE_JOURNAL:-0}" -eq 1 ]; } && command -v logger >/dev/null 2>&1; then
        logger -t claude-session -- "$*" 2>/dev/null || true
    fi
}

# ── Settings
SESSION=claude
DIR="$HOME/MyPortfolioSite-dev"
MODE=remote
PERMISSION_MODE=auto
SPAWN=same-dir
VALIDATE_ONLY=0
RESUME=
RESUME_SET=0
KILL=0
NEW=0
CLOSE_WINDOW=
CLOSE_SET=0
STARTUP_PROMPTS=on
MAIN_REFUSED=0
RC69_DELAYS="${CLAUDE_SESSION_RC69_DELAYS-90 120}"
WAKE_CHECK_SECONDS="${CLAUDE_SESSION_WAKE_CHECK_SECONDS:-8}"
# Inside the main window (--main-refused) stderr is the tmux pane, so log to the journal too
FORCE_JOURNAL=0

# ── Startup prompts (#660): fixed text, in order. Never read from anywhere else, and no
# single quotes: the joined text is single-quoted into the tmux command line below.
STARTUP_PROMPT_LIST=(
    '/superpowers:using-superpowers'
    'Familiarise yourself with the project and its key documents and recap'
)

# KEY=VALUE lines for known keys only; the file is read, never sourced
if [ -f "$CONFIG_FILE" ]; then
    while IFS='=' read -r key value; do
        case "$key" in
            SESSION) SESSION="$value" ;;
            DIR) DIR="$value" ;;
            MODE) MODE="$value" ;;
            PERMISSION_MODE) PERMISSION_MODE="$value" ;;
            SPAWN) SPAWN="$value" ;;
            STARTUP_PROMPTS) STARTUP_PROMPTS="$value" ;;
            # The AI Lab daemon's key, in the same file; nothing for the launcher to do
            ALLOW_ENVS) ;;
            ''|'#'*) ;;
            *) log "WARN: ignoring unknown key '$key' in $CONFIG_FILE" ;;
        esac
    done < "$CONFIG_FILE"
fi

SESSION="${CLAUDE_SESSION_NAME:-$SESSION}"
DIR="${CLAUDE_SESSION_DIR:-$DIR}"
MODE="${CLAUDE_SESSION_MODE:-$MODE}"
PERMISSION_MODE="${CLAUDE_SESSION_PERMISSION_MODE:-$PERMISSION_MODE}"
SPAWN="${CLAUDE_SESSION_SPAWN:-$SPAWN}"
STARTUP_PROMPTS="${CLAUDE_SESSION_STARTUP_PROMPTS:-$STARTUP_PROMPTS}"

while [ $# -gt 0 ]; do
    case "$1" in
        --session|--dir|--mode|--permission-mode|--spawn|--resume|--close-window|--startup-prompts)
            if [ $# -lt 2 ]; then log "ERROR: $1 needs a value"; exit 2; fi
            case "$1" in
                --session) SESSION="$2" ;;
                --dir) DIR="$2" ;;
                --mode) MODE="$2" ;;
                --permission-mode) PERMISSION_MODE="$2" ;;
                --spawn) SPAWN="$2" ;;
                --resume) RESUME="$2"; RESUME_SET=1 ;;
                --close-window) CLOSE_WINDOW="$2"; CLOSE_SET=1 ;;
                --startup-prompts) STARTUP_PROMPTS="$2" ;;
            esac
            shift 2 ;;
        --validate-only) VALIDATE_ONLY=1; shift ;;
        --kill) KILL=1; shift ;;
        --new) NEW=1; shift ;;
        --main-refused) MAIN_REFUSED=1; FORCE_JOURNAL=1; shift ;;
        -h|--help) sed -n '2,/^$/{s/^# \{0,1\}//;p}' "$0"; exit 0 ;;
        *) log "ERROR: unknown argument '$1' (see --help)"; exit 2 ;;
    esac
done

# ── Validate
# tmux treats '.' and ':' in a target as window/pane separators
if ! [[ "$SESSION" =~ ^[A-Za-z0-9_-]+$ ]]; then
    log "ERROR: session name '$SESSION' may only use letters, digits, '_' and '-'"
    exit 2
fi

case "$MODE" in
    remote|terminal) ;;
    *) log "ERROR: mode '$MODE' must be remote or terminal"; exit 2 ;;
esac

# bypassPermissions is refused: a remote session must never skip every check
case "$PERMISSION_MODE" in
    default|auto|acceptEdits|plan|dontAsk) ;;
    bypassPermissions)
        log "ERROR: permission mode bypassPermissions is refused — anyone signed in to the Claude account could run anything on this server"
        exit 2 ;;
    *) log "ERROR: permission mode '$PERMISSION_MODE' must be one of default, auto, acceptEdits, plan, dontAsk"; exit 2 ;;
esac

case "$SPAWN" in
    same-dir|worktree|session) ;;
    *) log "ERROR: spawn mode '$SPAWN' must be same-dir, worktree or session"; exit 2 ;;
esac

case "$STARTUP_PROMPTS" in
    on|off) ;;
    *) log "ERROR: startup prompts '$STARTUP_PROMPTS' must be on or off (STARTUP_PROMPTS, CLAUDE_SESSION_STARTUP_PROMPTS or --startup-prompts)"; exit 2 ;;
esac

# Never logged in full; only the first 8 characters appear in logs and the window name
RESUME_RE='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
if [ "$RESUME_SET" -eq 1 ] && ! [[ "$RESUME" =~ $RESUME_RE ]]; then
    log "ERROR: --resume needs a session id (lowercase UUID)"
    exit 2
fi

if [ "$KILL" -eq 1 ] && [ "$RESUME_SET" -eq 1 ]; then
    log "ERROR: --kill cannot be combined with --resume"
    exit 2
fi

if [ "$NEW" -eq 1 ] && { [ "$RESUME_SET" -eq 1 ] || [ "$KILL" -eq 1 ]; }; then
    log "ERROR: --new cannot be combined with --resume or --kill"
    exit 2
fi

if [ "$MAIN_REFUSED" -eq 1 ]; then
    if [ "$NEW" -eq 1 ] || [ "$RESUME_SET" -eq 1 ] || [ "$KILL" -eq 1 ] || [ "$CLOSE_SET" -eq 1 ]; then
        log "ERROR: --main-refused cannot be combined with --new, --resume, --kill or --close-window"
        exit 2
    fi
    if [ "$MODE" != remote ]; then
        log "ERROR: --main-refused is only for the main window in remote mode"
        exit 2
    fi
fi

if ! [[ "$RC69_DELAYS" =~ ^[[:space:]]*([0-9]{1,4}[[:space:]]*){0,6}$ ]]; then
    log "ERROR: CLAUDE_SESSION_RC69_DELAYS '$RC69_DELAYS' must be up to 6 whole numbers of seconds, e.g. \"90 120\""
    exit 2
fi
if ! [[ "$WAKE_CHECK_SECONDS" =~ ^[0-9]{1,3}$ ]]; then
    log "ERROR: CLAUDE_SESSION_WAKE_CHECK_SECONDS '$WAKE_CHECK_SECONDS' must be a whole number of seconds (0 skips the check)"
    exit 2
fi

if [ "$CLOSE_SET" -eq 1 ]; then
    if [ "$NEW" -eq 1 ] || [ "$RESUME_SET" -eq 1 ] || [ "$KILL" -eq 1 ]; then
        log "ERROR: --close-window cannot be combined with --new, --resume or --kill"
        exit 2
    fi
    if ! [[ "$CLOSE_WINDOW" =~ ^@[0-9]{1,6}$ ]]; then
        log "ERROR: --close-window needs a tmux window id like @3"
        exit 2
    fi
fi

for bin in tmux claude; do
    if ! command -v "$bin" >/dev/null 2>&1; then
        log "ERROR: $bin not found in PATH=$PATH"
        exit 2
    fi
done

# ── Kill: stop the session. No DIR, claude command or history lookup needed.
if [ "$KILL" -eq 1 ]; then
    if [ "$VALIDATE_ONLY" -eq 1 ]; then
        echo "[claude-session] settings ok: session=$SESSION kill=1" >&2
        exit 0
    fi
    if ! tmux has-session -t "=$SESSION" 2>/dev/null; then
        log "session '$SESSION' already stopped"
        exit 0
    fi
    if tmux kill-session -t "=$SESSION" 2>/dev/null; then
        log "stopped session '$SESSION' — nothing restarts it; a Wake soon after reconnects to the Remote Control environment it kept, or says why it can't (#728)"
        exit 0
    fi
    log "ERROR: tmux could not stop session '$SESSION'"
    exit 4
fi

# ── Close one window: by id, only if it belongs to this session
if [ "$CLOSE_SET" -eq 1 ]; then
    if [ "$VALIDATE_ONLY" -eq 1 ]; then
        echo "[claude-session] settings ok: session=$SESSION close-window=$CLOSE_WINDOW" >&2
        exit 0
    fi
    if ! tmux has-session -t "=$SESSION" 2>/dev/null; then
        log "window $CLOSE_WINDOW already gone: session '$SESSION' is not running"
        exit 0
    fi
    win_list=$(tmux list-windows -t "=$SESSION" -F '#{window_id}'$'\t''#{window_name}' 2>/dev/null || true)
    win_found=$(awk -F'\t' -v id="$CLOSE_WINDOW" '$1 == id { print "yes"; exit }' <<<"$win_list")
    win_name=$(awk -F'\t' -v id="$CLOSE_WINDOW" '$1 == id { print $2; exit }' <<<"$win_list")
    if [ "$win_found" != yes ]; then
        log "window $CLOSE_WINDOW already gone from session '$SESSION'"
        exit 0
    fi
    win_count=$(grep -c . <<<"$win_list" || true)
    if tmux kill-window -t "$CLOSE_WINDOW" 2>/dev/null; then
        if [ "$win_count" -le 1 ]; then
            log "closed window $CLOSE_WINDOW ('$win_name'), the last one — session '$SESSION' has ended; a Wake soon after reconnects to the Remote Control environment it kept, or says why it can't (#728)"
        else
            log "closed window $CLOSE_WINDOW ('$win_name') in session '$SESSION' — $((win_count - 1)) still open"
        fi
        exit 0
    fi
    log "ERROR: tmux could not close window $CLOSE_WINDOW in session '$SESSION'"
    exit 4
fi

if [ ! -d "$DIR" ]; then
    log "ERROR: working directory $DIR does not exist — set DIR in $CONFIG_FILE, CLAUDE_SESSION_DIR or --dir"
    exit 3
fi
DIR="$(cd "$DIR" && pwd -P)"

if [ "$VALIDATE_ONLY" -eq 1 ]; then
    echo "[claude-session] settings ok: session=$SESSION dir=$DIR mode=$MODE permission-mode=$PERMISSION_MODE spawn=$SPAWN startup-prompts=$STARTUP_PROMPTS" >&2
    exit 0
fi

# ── Main window state (#728): one line the main window writes and the launcher reads
#   started <attempt>          a claude remote-control is starting or running
#   retrying <attempt> <delay> refused with rc=69; the next attempt starts after <delay> s
#   exited <rc>                claude has exited for good; the window is a plain shell
# The window passes its path on: inside tmux, HOME is whatever the tmux server started with
MAIN_STATE_FILE="${CLAUDE_SESSION_MAIN_STATE:-$HOME/.local/state/claude-session/main-$SESSION.state}"
SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/$(basename "${BASH_SOURCE[0]}")"
RC_BASE_CMD=(claude remote-control --permission-mode "$PERMISSION_MODE" --spawn "$SPAWN")
RC_MAIN_CMD=("${RC_BASE_CMD[@]}")
if [ "$STARTUP_PROMPTS" = on ]; then RC_MAIN_CMD+=(--no-create-session-in-dir); fi
# Delays as a list; the first retry has none when it can reuse the kept environment
read -r -a RC69_DELAY_LIST <<<"$RC69_DELAYS"

write_main_state() { echo "$*" > "$MAIN_STATE_FILE" 2>/dev/null || true; }

# ── Main window refused (#728): run inside the main window after its claude exited with 69
if [ "$MAIN_REFUSED" -eq 1 ]; then
    plan_delays=() plan_reuse=()
    if [ "$STARTUP_PROMPTS" = on ]; then plan_delays+=(0); plan_reuse+=(1); fi
    for d in ${RC69_DELAY_LIST[@]+"${RC69_DELAY_LIST[@]}"}; do plan_delays+=("$((10#$d))"); plan_reuse+=(0); done
    total=$(( ${#plan_delays[@]} + 1 ))
    rc=69
    for i in "${!plan_delays[@]}"; do
        attempt=$((i + 2)); delay="${plan_delays[$i]}"
        if [ "${plan_reuse[$i]}" -eq 1 ]; then
            cmd=("${RC_BASE_CMD[@]}")
            log "main window: Remote Control refused (rc=69) in session '$SESSION' — Claude Code still holds $DIR for the stopped server's kept environment (#728); retrying at once without --no-create-session-in-dir to reuse it (attempt $attempt/$total, delay 0s)"
        else
            cmd=("${RC_MAIN_CMD[@]}")
            write_main_state "retrying $attempt $delay"
            log "main window: Remote Control refused (rc=69) in session '$SESSION' — retrying in ${delay}s (attempt $attempt/$total, delay ${delay}s)"
            sleep "$delay"
        fi
        write_main_state "started $attempt"
        if "${cmd[@]}"; then rc=0; else rc=$?; fi
        if [ "$rc" -ne 69 ]; then
            log "main window: Remote Control attempt $attempt/$total in session '$SESSION' ended (rc=$rc)"
            exit "$rc"
        fi
    done
    log "ERROR: main window: Remote Control still refused (rc=69) in session '$SESSION' after $total attempts — gave up; the window is a plain shell. Press Stop Claude, then Wake a few minutes later, or rerun: ${RC_MAIN_CMD[*]} (#728)"
    exit 69
fi

# The main window is any window that is not a resumed (r-<id8>) or new (n-<MMDD-HHMMSS>)
# conversation: it is named "main" now, and sessions started before that have a tmux-chosen
# name. The AI Lab page uses the same rule. Close or Resume can leave a session without
# one, so Wake checks for the window itself, not just the session.
main_window_open() {
    local out
    out=$(tmux list-windows -t "=$SESSION" -F '#{window_name}' 2>/dev/null || true)
    grep -qvE '^(r-[0-9a-f]{8}|n-[0-9]{4}-[0-9]{6})$' <<<"$out"
}

WAKE_INTO_SESSION=0
if [ -z "$RESUME" ] && [ "$NEW" -eq 0 ] && tmux has-session -t "=$SESSION" 2>/dev/null; then
    if main_window_open; then
        log "session '$SESSION' already running — left alone"
        exit 0
    fi
    WAKE_INTO_SESSION=1
fi

# ── Name for a new conversation (#723)
# Sets NEW_NAME. Only the clock and a checked number go in: it is single-quoted into the
# tmux command line below, and anything else in the counter file is ignored.
COUNT_FILE="$HOME/.local/state/claude-session/new-count"
next_new_name() {
    local today last="" n=1
    today="$(TZ=Europe/London date +%F)"
    if [ -r "$COUNT_FILE" ]; then read -r last < "$COUNT_FILE" || true; fi
    # 10#: a leading zero would otherwise mean octal
    if [[ "$last" =~ ^$today\ ([0-9]{1,6})$ ]]; then n=$((10#${BASH_REMATCH[1]} + 1)); fi
    if mkdir -p "$(dirname "$COUNT_FILE")" 2>/dev/null && { echo "$today $n" > "$COUNT_FILE"; } 2>/dev/null; then
        NEW_NAME="$today #$n"
    else
        NEW_NAME="$(TZ=Europe/London date '+%F %T')"
        log "WARN: could not save the session number in $COUNT_FILE — using the time in the name instead"
    fi
}

# ── Pick the command
if [ "$NEW" -eq 1 ]; then
    # A timestamp, not a run id: no trigger value reaches tmux or the command line.
    # Seconds are enough: the page allows one action at a time and the write limit
    # caps requests; a clash is reported, never handled by replacing a window.
    window="n-$(date +%m%d-%H%M%S)"
    if [ "$MODE" = remote ]; then
        claude_cmd="claude --remote-control --permission-mode $PERMISSION_MODE"
    else
        claude_cmd="claude"
    fi
    next_new_name
    claude_cmd="$claude_cmd --name '$NEW_NAME'"
    # One initial prompt argument: the skill command first, then the instruction (#660)
    if [ "$STARTUP_PROMPTS" = on ]; then
        claude_cmd="$claude_cmd '${STARTUP_PROMPT_LIST[*]}'"
        startup_detail="startup-prompts=${#STARTUP_PROMPT_LIST[@]}"
    else
        startup_detail="startup-prompts=off"
    fi
    detail="new=$window"
elif [ -n "$RESUME" ]; then
    id8="${RESUME:0:8}"
    window="r-$id8"
    if [ "$MODE" = remote ]; then
        claude_cmd="claude --resume $RESUME --remote-control --permission-mode $PERMISSION_MODE"
    else
        claude_cmd="claude --resume $RESUME"
    fi
    detail="resume=$id8"
elif [ "$MODE" = remote ]; then
    claude_cmd="${RC_MAIN_CMD[*]}"
    detail="permission-mode=$PERMISSION_MODE spawn=$SPAWN"
else
    # Claude Code keeps each folder's conversations in ~/.claude/projects/<folder
    # path with every character other than letters and digits replaced by '-'>/*.jsonl
    project_dir="$HOME/.claude/projects/$(printf '%s' "$DIR" | sed 's/[^A-Za-z0-9]/-/g')"
    if compgen -G "$project_dir/*.jsonl" >/dev/null; then
        claude_cmd='claude --continue'; detail='history=yes'
    else
        claude_cmd='claude'; detail='history=none'
    fi
fi

# The exit is logged to the journal too, so a Remote Control that dies (signed
# out, network) shows up in journalctl -t claude-session, not only in tmux
# The main window in remote mode records its state, and hands an rc=69 to --main-refused (#728).
# Only checked values reach this line: settings are validated above, paths are %q-quoted.
main_inner_hook=""
main_state_init=""
if [ "$MODE" = remote ] && [ "$NEW" -eq 0 ] && [ -z "$RESUME" ]; then
    printf -v q_state '%q' "$MAIN_STATE_FILE"
    printf -v q_self '%q' "$SELF"
    printf -v q_dir '%q' "$DIR"
    main_state_init="echo 'started 1' > $q_state 2>/dev/null; "
    main_inner_hook="if [ \$rc -eq 69 ]; then CLAUDE_SESSION_MAIN_STATE=$q_state bash $q_self --main-refused --session $SESSION --dir $q_dir --mode remote --permission-mode $PERMISSION_MODE --spawn $SPAWN --startup-prompts $STARTUP_PROMPTS; rc=\$?; fi; echo \"exited \$rc\" > $q_state 2>/dev/null; "
fi
inner="$main_state_init$claude_cmd; rc=\$?; $main_inner_hook""msg=\"claude exited in session $SESSION (rc=\$rc, mode=$MODE)\"; logger -t claude-session -- \"\$msg\" 2>/dev/null; echo; echo \"[claude-session] \$msg. This window is a plain shell now; rerun: $claude_cmd\"; exec bash -l"

# Output captured first: grep -q exiting early could SIGPIPE tmux and fail the pipeline under pipefail
window_open() {
    local out
    out=$(tmux list-windows -t "=$SESSION" -F '#{window_name}' 2>/dev/null || true)
    grep -qxF "$window" <<<"$out"
}

if [ "$NEW" -eq 1 ]; then
    if tmux has-session -t "=$SESSION" 2>/dev/null; then
        if window_open; then
            log "ERROR: window '$window' already exists in session '$SESSION' — try again in a second"
            exit 4
        fi
        if ! tmux new-window -d -t "=$SESSION:" -n "$window" -c "$DIR" bash -lc "$inner"; then
            log "ERROR: tmux could not open window '$window' in session '$SESSION' (dir=$DIR)"
            exit 4
        fi
    elif ! tmux new-session -d -s "$SESSION" -n "$window" -c "$DIR" bash -lc "$inner"; then
        log "ERROR: tmux could not start session '$SESSION' for a new conversation in $DIR"
        exit 4
    fi
    log "started new conversation in session '$SESSION' window '$window' dir=$DIR mode=$MODE name='$NEW_NAME' $startup_detail"
    exit 0
fi

if [ -n "$RESUME" ]; then
    if tmux has-session -t "=$SESSION" 2>/dev/null; then
        if window_open; then
            log "resume $id8 already open in window $window — left alone"
            exit 0
        fi
        if ! tmux new-window -d -t "=$SESSION:" -n "$window" -c "$DIR" bash -lc "$inner"; then
            if window_open; then
                log "resume $id8 was opened by someone else meanwhile — left alone"
                exit 0
            fi
            log "ERROR: tmux could not open window '$window' in session '$SESSION' (dir=$DIR)"
            exit 4
        fi
    elif ! tmux new-session -d -s "$SESSION" -n "$window" -c "$DIR" bash -lc "$inner"; then
        if tmux has-session -t "=$SESSION" 2>/dev/null && window_open; then
            log "resume $id8 was opened by someone else meanwhile — left alone"
            exit 0
        fi
        log "ERROR: tmux could not start session '$SESSION' for resume $id8 in $DIR"
        exit 4
    fi
    log "started resume of $id8 in session '$SESSION' window '$window' dir=$DIR mode=$MODE"
    exit 0
fi

# After the main window opens: one primed conversation beside it (#725). Sets primed_detail.
# A failure is only a warning, because the main window is up and usable.
open_primed_conversation() {
    primed_detail="primed=off"
    if [ "$MODE" != remote ] || [ "$STARTUP_PROMPTS" != on ]; then return 0; fi
    if bash "${BASH_SOURCE[0]}" --new --session "$SESSION" --dir "$DIR" --mode "$MODE" \
        --permission-mode "$PERMISSION_MODE" --startup-prompts on; then
        primed_detail="primed=yes"
    else
        primed_detail="primed=failed"
        log "WARN: the primed conversation did not open in session '$SESSION' — the main window is running; use New session"
    fi
}

# A fresh state for the main window about to open: none left from an earlier one (#728)
prepare_main_state() {
    if [ -z "$main_state_init" ]; then return 0; fi
    mkdir -p "$(dirname "$MAIN_STATE_FILE")" 2>/dev/null || true
    rm -f "$MAIN_STATE_FILE" 2>/dev/null || true
}

# After the main window opens in remote mode: did its Remote Control stay up (#728)? Waits up to
# WAKE_CHECK_SECONDS for the window's state. Sets main_detail; on failure sets main_error and
# returns 1. rc=69 shows up within about a second, and the retry with the kept environment
# about a second after that.
check_main_window() {
    main_detail="" main_error=""
    if [ -z "$main_state_init" ]; then return 0; fi
    if [ "$WAKE_CHECK_SECONDS" -eq 0 ]; then main_detail="remote-control=unchecked"; return 0; fi
    local state="" n=0 polls=$((WAKE_CHECK_SECONDS * 2)) attempt delay code
    while [ "$n" -lt "$polls" ]; do
        sleep 0.5
        n=$((n + 1))
        state="$(head -n1 "$MAIN_STATE_FILE" 2>/dev/null || true)"
        case "$state" in
            exited\ *|retrying\ *) break ;;
        esac
    done
    case "$state" in
        "started 1")
            main_detail="remote-control=up" ;;
        started\ [0-9]*)
            attempt="${state#started }"
            main_detail="remote-control=up attempt=$attempt (reused the kept environment after rc=69, #728)"
            log "main window: Remote Control is up in session '$SESSION' on attempt $attempt after rc=69 (#728)" ;;
        retrying\ [0-9]*\ [0-9]*)
            read -r _ attempt delay <<<"$state"
            main_detail="remote-control=retrying attempt=$attempt delay=${delay}s"
            main_error="Remote Control did not start in the main window yet: Claude Code still holds this folder for the stopped session (rc=69, #728). It retries by itself (attempt $attempt in ${delay}s), or Stop Claude and Wake again in a few minutes"
            return 1 ;;
        exited\ 69)
            main_detail="remote-control=refused"
            main_error="Remote Control did not start in the main window: still refused (rc=69) after every retry, as Claude Code holds this folder for the stopped session (#728). Stop Claude, then Wake again in a few minutes"
            return 1 ;;
        exited\ [0-9]*)
            code="${state#exited }"
            main_detail="remote-control=exited rc=$code"
            main_error="Remote Control in the main window exited straight away (rc=$code) — tmux attach -t $SESSION shows why (signed out? network?)"
            return 1 ;;
        *)
            main_detail="remote-control=unconfirmed"
            log "WARN: main window in session '$SESSION' wrote no state to $MAIN_STATE_FILE within ${WAKE_CHECK_SECONDS}s — can't confirm Remote Control is up" ;;
    esac
    return 0
}

# Ends the run after the main window opened: the primed conversation opens either way, since it
# doesn't need the main window; the last line is the outcome the AI Lab page shows
finish_main_window() { # success message
    local main_ok=0
    check_main_window || main_ok=1
    open_primed_conversation
    if [ "$main_ok" -ne 0 ]; then
        log "ERROR: $main_error (session '$SESSION' $main_detail $primed_detail)"
        exit 5
    fi
    log "$1 ${main_detail:+$main_detail }$primed_detail ($claude_cmd)${2:-}"
    exit 0
}

if [ "$WAKE_INTO_SESSION" -eq 1 ]; then
    prepare_main_state
    if ! tmux new-window -d -t "=$SESSION:" -n main -c "$DIR" bash -lc "$inner"; then
        log "ERROR: tmux could not open the main window in session '$SESSION' (dir=$DIR)"
        exit 4
    fi
    finish_main_window "session '$SESSION' was running without its main window — opened it in $DIR mode=$MODE $detail"
fi

prepare_main_state
if ! tmux new-session -d -s "$SESSION" -n main -c "$DIR" bash -lc "$inner"; then
    # Lost a race with another start (boot service vs claude-session.ps1)?
    if tmux has-session -t "=$SESSION" 2>/dev/null; then
        log "session '$SESSION' was started by someone else meanwhile — left alone"
        exit 0
    fi
    log "ERROR: tmux could not start session '$SESSION' in $DIR"
    exit 4
fi

finish_main_window "started session '$SESSION' in $DIR mode=$MODE $detail" " — attach with: tmux attach -t $SESSION"
