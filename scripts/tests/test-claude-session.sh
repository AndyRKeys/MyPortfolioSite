#!/usr/bin/env bash
# test-claude-session.sh — tests for the Claude Code session launcher and its installer (#641)
#
# Usage:  bash scripts/tests/test-claude-session.sh
# Needs:  bash, coreutils, sed. tmux, claude, systemctl, loginctl, sudo and
#         logger are stubs; HOME is a temp dir, so nothing real is touched.

set -uo pipefail

SETUP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../setup" && pwd)"
LAUNCH="$SETUP_DIR/claude-session-launch.sh"
INSTALL="$SETUP_DIR/install-claude-session.sh"

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
# shellcheck source=scripts/tests/lib-common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib-common.sh"
assert() { if eval "$2"; then pass "$1"; else fail "$1  [$2]"; fi; }

# ── Stubs
STUBS="$WORK/stubs"; STATE="$WORK/state"
mkdir -p "$STUBS" "$STATE/sessions"

cat > "$STUBS/tmux" <<'EOF'
#!/usr/bin/env bash
echo "tmux $*" >> "$STATE/calls"
# TMUX_STUB_RUN=1 (#728): really run the main window's command, in the background as tmux would;
# $STATE/pane.done appears when it has finished. HOME is another folder, as in a tmux server
# started earlier by someone else: the window must not find its state file through HOME
run_pane() { ( mkdir -p "$STATE/tmux-home"; HOME="$STATE/tmux-home" bash -c "$1" </dev/null >"$STATE/pane.out" 2>&1; touch "$STATE/pane.done" ) & }
case "$1" in
  has-session) [ -e "$STATE/sessions/${3#=}" ] ;;
  new-session)
    printf '%s' "${@: -1}" > "$STATE/last_cmd"
    name=""; win=""; while [ $# -gt 0 ]; do [ "$1" = -s ] && name="$2"; [ "$1" = -n ] && win="$2"; shift; done
    if [ -n "${TMUX_STUB_RACE:-}" ]; then touch "$STATE/sessions/$name"; exit 1; fi
    [ -n "${TMUX_STUB_FAIL:-}" ] && exit 1
    touch "$STATE/sessions/$name"; echo "${win:-bash}" >> "$STATE/windows"
    if [ -n "${TMUX_STUB_RUN:-}" ] && [ "$win" = main ]; then run_pane "$(cat "$STATE/last_cmd")"; fi ;;
  list-windows)
    if [[ "$*" == *window_id* ]]; then awk '{ printf "@%d\t%s\n", NR-1, $0 }' "$STATE/windows" 2>/dev/null
    else cat "$STATE/windows" 2>/dev/null; fi ;;
  kill-window)
    id=""; while [ $# -gt 0 ]; do [ "$1" = -t ] && id="${2#@}"; shift; done
    [ -n "${TMUX_STUB_FAIL:-}" ] && exit 1
    awk -v n="$id" 'NR-1 != n' "$STATE/windows" > "$STATE/windows.tmp"; mv "$STATE/windows.tmp" "$STATE/windows"
    [ -s "$STATE/windows" ] || rm -f "$STATE/sessions/"* ;;
  new-window)
    printf '%s' "${@: -1}" > "$STATE/last_cmd"
    win=""; while [ $# -gt 0 ]; do [ "$1" = -n ] && win="$2"; shift; done
    [ -n "${TMUX_STUB_FAIL:-}${TMUX_STUB_FAIL_WINDOW:-}" ] && exit 1
    echo "$win" >> "$STATE/windows"
    if [ -n "${TMUX_STUB_RUN:-}" ] && [ "$win" = main ]; then run_pane "$(cat "$STATE/last_cmd")"; fi ;;
  kill-session)
    name=""; while [ $# -gt 0 ]; do [ "$1" = -t ] && name="${2#=}"; shift; done
    [ -n "${TMUX_STUB_FAIL:-}" ] && exit 1
    rm -f "$STATE/sessions/$name"; : > "$STATE/windows" ;;
esac
EOF
cat > "$STUBS/claude" <<'EOF'
#!/usr/bin/env bash
# Records each argv entry on its own line when replayed by the startup-prompt tests
if [ -n "${CLAUDE_ARGV_LOG:-}" ]; then printf 'ARG<%s>\n' "$@" > "$CLAUDE_ARGV_LOG"; fi
# #728: with $STATE/claude_plan, each run takes the next line: "exit N" exits N at once (69 is
# Remote Control refused), "up" stays running for 4 s (longer than the tests' Wake check)
if [ -f "$STATE/claude_plan" ]; then
  echo "$*" >> "$STATE/claude_runs"
  step=$(head -n1 "$STATE/claude_plan"); sed -i 1d "$STATE/claude_plan"
  case "$step" in
    "exit "*) exit "${step#exit }" ;;
    up) sleep 4; exit 0 ;;
  esac
fi
exit 0
EOF
cat > "$STUBS/logger" <<'EOF'
#!/usr/bin/env bash
echo "logger $*" >> "$STATE/calls"
EOF
cat > "$STUBS/systemctl" <<'EOF'
#!/usr/bin/env bash
echo "systemctl $*" >> "$STATE/calls"
[ -n "${SYSTEMCTL_STUB_FAIL:-}" ] && [ "$2" = "$SYSTEMCTL_STUB_FAIL" ] && exit 1
exit 0
EOF
cat > "$STUBS/loginctl" <<'EOF'
#!/usr/bin/env bash
echo "loginctl $*" >> "$STATE/calls"
[ "$1" = show-user ] && echo "${LINGER_STUB:-no}"
exit 0
EOF
cat > "$STUBS/sudo" <<'EOF'
#!/usr/bin/env bash
echo "sudo $*" >> "$STATE/calls"
[ -n "${SUDO_STUB_FAIL:-}" ] && exit 1
exec "$@"
EOF
chmod +x "$STUBS"/*
export STATE PATH="$STUBS:$PATH"
# CI runners run under systemd and export INVOCATION_ID; the launcher skips logger then
unset INVOCATION_ID
# The Wake check (#728) waits for the main window's state, which only the tests that run the window write
export CLAUDE_SESSION_WAKE_CHECK_SECONDS=0

reset() {
    rm -rf "$STATE/sessions" "$STATE/calls" "$STATE/windows" "$WORK/home" "$STATE/claude_plan" "$STATE/claude_runs" "$STATE/pane.out" "$STATE/pane.done"
    mkdir -p "$STATE/sessions" "$WORK/home/MyPortfolioSite-dev"
    touch "$STATE/calls"
}
launch() { HOME="$WORK/home" bash "$LAUNCH" "$@" 2>"$WORK/err"; }
calls() { cat "$STATE/calls"; }
new_session_line() { grep '^tmux new-session' "$STATE/calls"; }
kill_session_line() { grep '^tmux kill-session' "$STATE/calls"; }

echo "── launcher: modes"

reset
launch; rc=$?
assert "default: starts session 'claude', exit 0" '[ "$rc" -eq 0 ] && [ -e "$STATE/sessions/claude" ]'
assert "default mode is remote, permission mode auto, spawn same-dir" 'new_session_line | grep -q "claude remote-control --permission-mode auto --spawn same-dir"'
assert "runs in ~/MyPortfolioSite-dev" 'new_session_line | grep -q -- "-c $WORK/home/MyPortfolioSite-dev "'
assert "logs what it started" 'grep -q "started session .claude. .*mode=remote permission-mode=auto" "$WORK/err"'
assert "window falls back to a login shell when claude exits" 'new_session_line | grep -q "exec bash -l"'
assert "claude exit is logged to the journal" 'new_session_line | grep -q "logger -t claude-session"'

reset
launch --mode terminal; rc=$?
assert "terminal, no conversation yet: plain claude" '[ "$rc" -eq 0 ] && new_session_line | grep -q "bash -lc claude;" && grep -q "history=none" "$WORK/err"'

reset
proj="$WORK/home/.claude/projects/$(printf '%s' "$(cd "$WORK/home/MyPortfolioSite-dev" && pwd -P)" | sed 's/[^A-Za-z0-9]/-/g')"
mkdir -p "$proj" && touch "$proj/abc.jsonl"
launch --mode terminal
assert "terminal with a conversation: claude --continue (dots in path become '-')" 'new_session_line | grep -q "claude --continue" && grep -q "history=yes" "$WORK/err"'

echo "── launcher: settings"

reset
mkdir -p "$WORK/home/.config/claude-session" "$WORK/home/other"
printf '# comment\nMODE=terminal\nDIR=%s\nPERMISSION_MODE=plan\nBOGUS=1\n' "$WORK/home/other" > "$WORK/home/.config/claude-session/config"
launch
assert "config file is read (mode, dir)" 'new_session_line | grep -q -- "-c $WORK/home/other " && grep -q "mode=terminal" "$WORK/err"'
assert "unknown config key warns, doesn't fail" 'grep -q "ignoring unknown key .BOGUS." "$WORK/err" && [ -e "$STATE/sessions/claude" ]'

reset
mkdir -p "$WORK/home/.config/claude-session"
echo "MODE=terminal" > "$WORK/home/.config/claude-session/config"
CLAUDE_SESSION_MODE=remote launch --permission-mode plan
assert "env beats config, flag beats default" 'new_session_line | grep -q "remote-control --permission-mode plan"'

reset
mkdir -p "$WORK/home/.config/claude-session"
echo "SPAWN=worktree" > "$WORK/home/.config/claude-session/config"
launch
assert "spawn mode from config" 'new_session_line | grep -q -- "--spawn worktree"'
reset; launch --spawn everywhere; rc=$?
assert "unknown spawn mode: exit 2" '[ "$rc" -eq 2 ] && grep -q "spawn mode .everywhere." "$WORK/err"'

reset
printf 'MODE=terminal\n$(touch %s/pwned)\n' "$WORK" > "$WORK/cfg"
CLAUDE_SESSION_CONFIG="$WORK/cfg" launch
assert "config is parsed, never sourced" '[ ! -e "$WORK/pwned" ]'

echo "── launcher: refusals"

reset
launch --permission-mode bypassPermissions; rc=$?
assert "bypassPermissions refused, exit 2, nothing started" '[ "$rc" -eq 2 ] && grep -q "bypassPermissions is refused" "$WORK/err" && ! grep -q new-session "$STATE/calls"'

reset; launch --permission-mode yolo; rc=$?
assert "unknown permission mode: exit 2" '[ "$rc" -eq 2 ]'
reset; launch --mode web; rc=$?
assert "unknown mode: exit 2" '[ "$rc" -eq 2 ]'
reset; launch --session 'a.b'; rc=$?
assert "session name with '.': exit 2" '[ "$rc" -eq 2 ]'
reset; launch --session 'x;rm'; rc=$?
assert "session name with shell characters: exit 2" '[ "$rc" -eq 2 ]'
reset; launch --frobnicate; rc=$?
assert "unknown argument: exit 2" '[ "$rc" -eq 2 ]'
reset; launch --dir; rc=$?
assert "flag without value: exit 2" '[ "$rc" -eq 2 ]'
reset; launch --dir "$WORK/nope"; rc=$?
assert "missing dir: exit 3, says which" '[ "$rc" -eq 3 ] && grep -q "$WORK/nope does not exist" "$WORK/err"'

reset
mkdir -p "$WORK/notmux"; ln -sf "$(command -v sed)" "$WORK/notmux/sed"; cp "$STUBS/claude" "$WORK/notmux/"
HOME="$WORK/home" PATH="$WORK/notmux" "$BASH" "$LAUNCH" 2>"$WORK/err"; rc=$?
assert "tmux missing: exit 2, says so" '[ "$rc" -eq 2 ] && grep -q "tmux not found" "$WORK/err"'

echo "── launcher: resume"

RID=0a1b2c3d-1111-4222-8333-444455556666
new_window_line() { grep '^tmux new-window' "$STATE/calls"; }

reset
launch --resume "$RID"; rc=$?
assert "resume, no session: new-session with window r-<id8> and the remote resume command" '[ "$rc" -eq 0 ] && new_session_line | grep -q -- "-n r-0a1b2c3d " && new_session_line | grep -q "claude --resume $RID --remote-control --permission-mode auto"'
assert "resume logs only the first 8 chars" 'grep -q "started resume of 0a1b2c3d in session .claude. window .r-0a1b2c3d. dir=.*mode=remote" "$WORK/err" && ! grep -q "$RID" "$WORK/err"'
assert "resume keeps the logging wrapper and shell fallback" 'new_session_line | grep -q "logger -t claude-session" && new_session_line | grep -q "exec bash -l"'

reset
touch "$STATE/sessions/claude"; echo claude > "$STATE/windows"
launch --resume "$RID"; rc=$?
assert "resume, session exists: new-window, never new-session or kill" '[ "$rc" -eq 0 ] && new_window_line | grep -q -- "-t =claude: -n r-0a1b2c3d " && ! grep -q "^tmux new-session" "$STATE/calls" && ! grep -q kill "$STATE/calls"'
assert "resume new-window is detached and uses the dir" 'new_window_line | grep -q -- "new-window -d " && new_window_line | grep -q -- "-c $WORK/home/MyPortfolioSite-dev "'

reset
touch "$STATE/sessions/claude"; printf 'claude\nr-0a1b2c3d\n' > "$STATE/windows"
launch --resume "$RID"; rc=$?
assert "resume, window exists: exit 0, left alone, no new-window" '[ "$rc" -eq 0 ] && grep -q "resume 0a1b2c3d already open in window r-0a1b2c3d — left alone" "$WORK/err" && ! grep -q "^tmux new-window" "$STATE/calls"'
assert "window lookup is exact-session (=claude)" 'grep -q "list-windows -t =claude" "$STATE/calls"'

reset
launch --resume "$RID" --mode terminal
assert "terminal-mode resume: claude --resume <id> only" 'new_session_line | grep -q "bash -lc claude --resume $RID;" && ! new_session_line | grep -q "remote-control"'

reset
touch "$STATE/sessions/claude"
TMUX_STUB_FAIL=1 launch --resume "$RID"; rc=$?
assert "resume new-window fails: exit 4" '[ "$rc" -eq 4 ] && grep -q "could not open window" "$WORK/err"'

for bad in "nope" "0A1B2C3D-1111-4222-8333-444455556666" "$RID;rm" "0a1b2c3d-1111-4222-8333-44445555666"; do
    reset; launch --resume "$bad"; rc=$?
    assert "bad resume id '$bad': exit 2, nothing started" '[ "$rc" -eq 2 ] && grep -q "needs a session id" "$WORK/err" && ! grep -q "^tmux" "$STATE/calls"'
done
reset; launch --resume ""; rc=$?
assert "empty --resume id: exit 2, nothing started" '[ "$rc" -eq 2 ] && ! grep -q "^tmux" "$STATE/calls"'
reset; launch --resume; rc=$?
assert "--resume without a value: exit 2" '[ "$rc" -eq 2 ]'

reset
launch --resume "$RID" --validate-only; rc=$?
assert "resume + --validate-only: exit 0, tmux untouched" '[ "$rc" -eq 0 ] && grep -q "settings ok" "$WORK/err" && ! grep -q "^tmux" "$STATE/calls"'
reset
launch --resume bad --validate-only; rc=$?
assert "bad resume id + --validate-only: exit 2" '[ "$rc" -eq 2 ]'

echo "── launcher: new conversation"

# #660: one initial prompt argument, the skill command first, then the instruction
TODAY="$(TZ=Europe/London date +%F)"
STARTUP_ARG="'/superpowers:using-superpowers Familiarise yourself with the project and its key documents and recap'"

reset
launch --new; rc=$?
assert "new, no session: new-session with an n-<MMDD-HHMMSS> window and the remote command, no --resume" '[ "$rc" -eq 0 ] && new_session_line | grep -qE -- "-n n-[0-9]{4}-[0-9]{6} " && new_session_line | grep -qF "claude --remote-control --permission-mode auto --name '\''$TODAY #1'\'' $STARTUP_ARG;" && ! new_session_line | grep -q -- "--resume"'
assert "new logs the window it opened" 'grep -qE "started new conversation in session .claude. window .n-[0-9]{4}-[0-9]{6}. dir=.*mode=remote" "$WORK/err"'
assert "new keeps the logging wrapper and shell fallback" 'new_session_line | grep -q "logger -t claude-session" && new_session_line | grep -q "exec bash -l"'

reset
touch "$STATE/sessions/claude"; echo claude > "$STATE/windows"
launch --new; rc=$?
assert "new, session exists: detached new-window in the dir, never new-session or kill" '[ "$rc" -eq 0 ] && new_window_line | grep -qE -- "new-window -d -t =claude: -n n-[0-9]{4}-[0-9]{6} " && new_window_line | grep -q -- "-c $WORK/home/MyPortfolioSite-dev " && ! grep -q "^tmux new-session" "$STATE/calls" && ! grep -q kill "$STATE/calls"'

reset
launch --new --mode terminal
assert "terminal-mode new: claude with the startup prompt, no remote control" 'new_session_line | grep -qF "bash -lc claude --name '\''$TODAY #1'\'' $STARTUP_ARG;" && ! new_session_line | grep -q "remote-control"'

reset
touch "$STATE/sessions/claude"
TMUX_STUB_FAIL=1 launch --new; rc=$?
assert "new, new-window fails: exit 4" '[ "$rc" -eq 4 ] && grep -q "could not open window" "$WORK/err"'

reset; launch --new --resume "$RID"; rc=$?
assert "new combined with --resume: exit 2, tmux untouched" '[ "$rc" -eq 2 ] && grep -q "cannot be combined with --resume or --kill" "$WORK/err" && ! grep -q "^tmux" "$STATE/calls"'
reset; launch --new --kill; rc=$?
assert "new combined with --kill: exit 2, tmux untouched" '[ "$rc" -eq 2 ] && ! grep -q "^tmux" "$STATE/calls"'

reset
launch --new --validate-only; rc=$?
assert "new + --validate-only: exit 0, tmux untouched" '[ "$rc" -eq 0 ] && grep -q "settings ok" "$WORK/err" && ! grep -q "^tmux" "$STATE/calls"'

echo "── launcher: session names (#723)"

COUNT_FILE="$WORK/home/.local/state/claude-session/new-count"
name_arg() { replay_name=$(HOME="$WORK/home" CLAUDE_ARGV_LOG="$WORK/argv" bash -c "$(cat "$STATE/last_cmd")" </dev/null >/dev/null 2>&1; grep -A1 '^ARG<--name>$' "$WORK/argv" | tail -1); echo "$replay_name"; }

reset
# --kill between them: two windows opened in the same second would clash on their name
launch --new; first=$(name_arg); launch --kill; launch --new --mode terminal; second=$(name_arg)
assert "new: named with today's UK date and #1, then #2, each as one argument" '[ "$first" = "ARG<$TODAY #1>" ] && [ "$second" = "ARG<$TODAY #2>" ]'
assert "new: logs the name it used" 'grep -q "started new conversation .* name=.$TODAY #2. " "$WORK/err"'

reset; mkdir -p "$(dirname "$COUNT_FILE")"; echo "2020-01-01 7" > "$COUNT_FILE"
launch --new
assert "a new day starts again at #1" '[ "$(name_arg)" = "ARG<$TODAY #1>" ] && [ "$(cat "$COUNT_FILE")" = "$TODAY 1" ]'

reset; mkdir -p "$(dirname "$COUNT_FILE")"; echo "$TODAY 08" > "$COUNT_FILE"
launch --new; rc=$?
assert "a leading zero is read as decimal" '[ "$rc" -eq 0 ] && [ "$(name_arg)" = "ARG<$TODAY #9>" ]'

for bad in "$TODAY 1'; touch pwned; '" "$TODAY x" "$TODAY 99999999999999999999" "garbage" ""; do
    reset; mkdir -p "$(dirname "$COUNT_FILE")"; printf '%s\n' "$bad" > "$COUNT_FILE"
    launch --new; rc=$?
    assert "counter file '$bad': starts at #1, content never reaches the command" '[ "$rc" -eq 0 ] && [ "$(name_arg)" = "ARG<$TODAY #1>" ] && ! grep -q pwned "$STATE/last_cmd"'
done

reset; mkdir -p "$WORK/home/.local"; echo "not a folder" > "$WORK/home/.local/state"
launch --new; rc=$?
assert "counter can't be saved: still starts, named with date and time, warns" '[ "$rc" -eq 0 ] && name_arg | grep -qE "^ARG<$TODAY [0-9]{2}:[0-9]{2}:[0-9]{2}>$" && grep -q "WARN: .*new-count" "$WORK/err"'

reset
launch --startup-prompts off; launch --kill; launch --resume "$RID"; launch --new --validate-only
assert "wake with prompts off, kill, resume and --validate-only set no name and use no number" '! grep -q -- "--name" "$STATE/calls" && [ ! -e "$COUNT_FILE" ]'

echo "── launcher: startup prompts (#660)"

reset
launch --new; rc=$?
assert "new: both prompts in one initial argument, /superpowers:using-superpowers before the recap" '[ "$rc" -eq 0 ] && new_session_line | grep -qF "$STARTUP_ARG" && new_session_line | grep -qE "/superpowers:using-superpowers Familiarise yourself"'
assert "new: logs that 2 startup prompts were sent, never their text" 'grep -q "started new conversation .* startup-prompts=2" "$WORK/err" && ! grep -qE "Familiarise|using-superpowers" "$WORK/err" && ! grep "^logger" "$STATE/calls" | grep -qE "Familiarise|using-superpowers"'
assert "new: the started line is the last line (the daemon relays it to the page and its log)" 'tail -1 "$WORK/err" | grep -q "startup-prompts=2"'
# Replay the exact command tmux was given (bash -lc "<inner>") with the recording claude stub
replay() { HOME="$WORK/home" CLAUDE_ARGV_LOG="$WORK/argv" bash -c "$(cat "$STATE/last_cmd")" </dev/null >/dev/null 2>&1; }
rm -f "$WORK/argv"; replay
assert "replayed: claude gets the prompt as ONE argument, last, skill command then the recap" '[ "$(tail -1 "$WORK/argv")" = "ARG</superpowers:using-superpowers Familiarise yourself with the project and its key documents and recap>" ] && [ "$(head -1 "$WORK/argv")" = "ARG<--remote-control>" ] && [ "$(wc -l < "$WORK/argv")" -eq 6 ]'

reset
touch "$STATE/sessions/claude"; echo main > "$STATE/windows"
launch --new; rc=$?
assert "new in a running session (new-window) gets the startup prompt too" '[ "$rc" -eq 0 ] && new_window_line | grep -qF "$STARTUP_ARG"'

reset
launch --resume "$RID"; rc=$?
assert "resume gets no startup prompt" '[ "$rc" -eq 0 ] && ! grep -qE "superpowers|Familiarise" "$STATE/calls" && ! grep -q "startup-prompts" "$WORK/err"'
reset
launch; rc=$?
assert "the main window's own command gets no startup prompt (its primed conversation is separate, #725)" '[ "$rc" -eq 0 ] && ! new_session_line | grep -qE "superpowers|Familiarise"'
reset
touch "$STATE/sessions/claude"; printf 'r-0a1b2c3d\n' > "$STATE/windows"
launch; rc=$?
assert "same for a main window opened into a running session" '[ "$rc" -eq 0 ] && new_window_line | grep -q -- "-n main " && ! new_window_line | grep -- "-n main " | grep -qE "superpowers|Familiarise"'

reset
mkdir -p "$WORK/home/.config/claude-session"
echo "STARTUP_PROMPTS=off" > "$WORK/home/.config/claude-session/config"
launch --new; rc=$?
assert "STARTUP_PROMPTS=off in the config: new gets no prompt, logs startup-prompts=off" '[ "$rc" -eq 0 ] && new_session_line | grep -qF "claude --remote-control --permission-mode auto --name '\''$TODAY #1'\'';" && ! grep -qE "superpowers|Familiarise" "$STATE/calls" && grep -q "startup-prompts=off" "$WORK/err"'
rm -f "$WORK/argv"; replay
assert "  replayed: claude gets no prompt argument" '[ "$(tr "\n" " " < "$WORK/argv")" = "ARG<--remote-control> ARG<--permission-mode> ARG<auto> ARG<--name> ARG<$TODAY #1> " ]'
assert "  STARTUP_PROMPTS is a known key (no unknown-key warning)" '! grep -q "unknown key" "$WORK/err"'

reset
mkdir -p "$WORK/home/.config/claude-session"
echo "STARTUP_PROMPTS=on" > "$WORK/home/.config/claude-session/config"
launch --new
assert "STARTUP_PROMPTS=on in the config: prompt sent" 'new_session_line | grep -qF "$STARTUP_ARG"'

reset
launch --new --startup-prompts off; rc=$?
assert "--startup-prompts off: no prompt" '[ "$rc" -eq 0 ] && ! grep -qE "superpowers|Familiarise" "$STATE/calls"'
reset
CLAUDE_SESSION_STARTUP_PROMPTS=off launch --new
assert "CLAUDE_SESSION_STARTUP_PROMPTS=off: no prompt" '! grep -qE "superpowers|Familiarise" "$STATE/calls"'
reset
mkdir -p "$WORK/home/.config/claude-session"
echo "STARTUP_PROMPTS=off" > "$WORK/home/.config/claude-session/config"
launch --new --startup-prompts on
assert "flag beats config (on over off)" 'new_session_line | grep -qF "$STARTUP_ARG"'

for bad in "yes" "OFF" "evil text" ""; do
    reset; launch --new --startup-prompts "$bad"; rc=$?
    assert "--startup-prompts '$bad': exit 2, tmux untouched" '[ "$rc" -eq 2 ] && grep -q "startup prompts .* must be on or off" "$WORK/err" && ! grep -q "^tmux" "$STATE/calls"'
done
reset
mkdir -p "$WORK/home/.config/claude-session"
echo "STARTUP_PROMPTS=sometimes" > "$WORK/home/.config/claude-session/config"
launch --new; rc=$?
assert "bad STARTUP_PROMPTS in the config: exit 2" '[ "$rc" -eq 2 ] && ! grep -q "^tmux" "$STATE/calls"'

reset
mkdir -p "$WORK/home/.config/claude-session"
printf 'STARTUP_PROMPT=run rm -rf\nSTARTUP_PROMPT_TEXT=evil\nPROMPT=evil\n' > "$WORK/home/.config/claude-session/config"
CLAUDE_SESSION_STARTUP_PROMPT="evil" CLAUDE_SESSION_PROMPT="evil" STARTUP_PROMPT_1="evil" STARTUP_PROMPT_2="evil" launch --new; rc=$?
assert "prompt text never comes from the config or the environment: fixed text only" '[ "$rc" -eq 0 ] && new_session_line | grep -qF "$STARTUP_ARG" && ! grep -qE "evil|rm -rf" "$STATE/calls" && grep -q "ignoring unknown key .STARTUP_PROMPT." "$WORK/err"'
reset; launch --new "Do something else"; rc=$?
assert "no extra prompt argument is accepted: exit 2" '[ "$rc" -eq 2 ] && ! grep -q "^tmux" "$STATE/calls"'

reset
launch --new --validate-only; rc=$?
assert "--validate-only reports startup-prompts=on" '[ "$rc" -eq 0 ] && grep -q "startup-prompts=on" "$WORK/err"'

reset
mkdir -p "$WORK/home/.config/claude-session"
printf 'MODE=remote\nALLOW_ENVS=prod\n' > "$WORK/home/.config/claude-session/config"
launch --new
assert "ALLOW_ENVS (the daemon's key) in the shared config no longer warns" '! grep -q "unknown key" "$WORK/err"'

echo "── launcher: auto-start opens a primed conversation (#725)"

primed_line() { new_window_line | grep -E -- "-n n-[0-9]{4}-[0-9]{6} "; }
reset
launch; rc=$?
assert "fresh start: main window, then a named and primed conversation in its own window" '[ "$rc" -eq 0 ] && new_session_line | grep -q -- "-n main " && primed_line | grep -qF -- "--name '\''$TODAY #1'\'' $STARTUP_ARG;"'
assert "main window doesn't also create an empty session" 'new_session_line | grep -q -- "--spawn same-dir --no-create-session-in-dir;"'
assert "last log line is the main start and says primed=yes" 'tail -1 "$WORK/err" | grep -q "started session .claude. .*primed=yes"'
launch; rc=$?
assert "already running: nothing opened" '[ "$rc" -eq 0 ] && [ "$(grep -c "^tmux new-" "$STATE/calls")" -eq 2 ]'

reset
touch "$STATE/sessions/claude"; printf 'r-0a1b2c3d\n' > "$STATE/windows"
launch; rc=$?
assert "main window reopened in a running session: primed conversation too" '[ "$rc" -eq 0 ] && primed_line | grep -qF "$STARTUP_ARG" && tail -1 "$WORK/err" | grep -q "without its main window .*primed=yes"'

reset; mkdir -p "$WORK/home/other"
launch --dir "$WORK/home/other" --session work --permission-mode plan
assert "the primed conversation uses the same session, folder and permission mode" 'primed_line | grep -q -- "-t =work: .*-c $WORK/home/other .*--permission-mode plan --name"'

reset
launch --startup-prompts off; rc=$?
assert "startup prompts off: only the main window, which creates its own session as before" '[ "$rc" -eq 0 ] && ! grep -q "^tmux new-window" "$STATE/calls" && new_session_line | grep -q -- "--spawn same-dir;" && tail -1 "$WORK/err" | grep -q "primed=off"'

reset
launch --mode terminal; rc=$?
assert "terminal mode: only the main window" '[ "$rc" -eq 0 ] && ! grep -q "^tmux new-window" "$STATE/calls"'

reset
TMUX_STUB_FAIL_WINDOW=1 launch; rc=$?
assert "primed conversation can't open: main window stays, exit 0, warns, primed=failed" '[ "$rc" -eq 0 ] && [ -e "$STATE/sessions/claude" ] && grep -q "WARN: .*primed conversation" "$WORK/err" && tail -1 "$WORK/err" | grep -q "primed=failed"'

echo "── launcher: close one window"

reset
touch "$STATE/sessions/claude"; printf 'claude\nr-0a1b2c3d\nn-1224-151226\n' > "$STATE/windows"
launch --close-window @1; rc=$?
assert "close @1: exit 0, that window killed by id, others left" '[ "$rc" -eq 0 ] && grep -q "^tmux kill-window -t @1" "$STATE/calls" && [ "$(tr "\n" , < "$STATE/windows")" = "claude,n-1224-151226," ] && [ -e "$STATE/sessions/claude" ]'
assert "close logs id, name and how many are left" 'grep -q "closed window @1 (.r-0a1b2c3d.) in session .claude. — 2 still open" "$WORK/err"'
assert "close never kills the session or starts anything" '! grep -qE "kill-session|new-session|new-window" "$STATE/calls"'

reset
touch "$STATE/sessions/claude"; printf 'claude\n' > "$STATE/windows"
launch --close-window @0; rc=$?
assert "close the last window: exit 0, says the session ended" '[ "$rc" -eq 0 ] && grep -q "the last one — session .claude. has ended" "$WORK/err" && grep -q "a Wake soon after reconnects to the Remote Control environment it kept, or says why it can.t (#728)" "$WORK/err"'

reset
touch "$STATE/sessions/claude"; printf 'claude\n' > "$STATE/windows"
launch --close-window @7; rc=$?
assert "close an id not in the session: exit 0, already gone, nothing killed" '[ "$rc" -eq 0 ] && grep -q "already gone" "$WORK/err" && ! grep -q kill-window "$STATE/calls"'

reset
launch --close-window @0; rc=$?
assert "close with no session: exit 0, already gone" '[ "$rc" -eq 0 ] && grep -q "is not running" "$WORK/err" && ! grep -q kill-window "$STATE/calls"'

reset
touch "$STATE/sessions/claude"; printf 'claude\nx\n' > "$STATE/windows"
TMUX_STUB_FAIL=1 launch --close-window @1; rc=$?
assert "close, tmux fails: exit 4" '[ "$rc" -eq 4 ] && grep -q "could not close window @1" "$WORK/err"'

for bad in "1" "@x" "@1;rm" "claude" "@1234567"; do
    reset; launch --close-window "$bad"; rc=$?
    assert "bad window id '$bad': exit 2, tmux untouched" '[ "$rc" -eq 2 ] && grep -q "needs a tmux window id" "$WORK/err" && ! grep -q "^tmux" "$STATE/calls"'
done
reset; launch --close-window @1 --kill; rc=$?
assert "close combined with --kill: exit 2" '[ "$rc" -eq 2 ] && grep -q "cannot be combined" "$WORK/err" && ! grep -q "^tmux" "$STATE/calls"'
reset; launch --close-window @1 --new; rc=$?
assert "close combined with --new: exit 2" '[ "$rc" -eq 2 ]'
reset; launch --close-window; rc=$?
assert "--close-window without a value: exit 2" '[ "$rc" -eq 2 ]'

echo "── launcher: kill"

reset; launch --kill; rc=$?
assert "kill, no session running: exit 0, already stopped, nothing started" '[ "$rc" -eq 0 ] && grep -q "already stopped" "$WORK/err" && ! grep -q new-session "$STATE/calls" && ! grep -q kill-session "$STATE/calls"'

reset
touch "$STATE/sessions/claude"; echo bash >> "$STATE/windows"
launch --kill; rc=$?
assert "kill, session running: exit 0, session removed" '[ "$rc" -eq 0 ] && kill_session_line | grep -q -- "-t =claude" && [ ! -e "$STATE/sessions/claude" ]'
assert "kill logs what it stopped" 'grep -q "stopped session .claude." "$WORK/err"'
assert "kill says a Wake soon after reconnects or says why not (#728)" 'grep -q "a Wake soon after reconnects to the Remote Control environment it kept, or says why it can.t (#728)" "$WORK/err"'
assert "kill never starts a new session" '! grep -q new-session "$STATE/calls"'

reset
touch "$STATE/sessions/claude"
TMUX_STUB_FAIL=1 launch --kill; rc=$?
assert "kill, tmux fails to stop: exit 4" '[ "$rc" -eq 4 ] && grep -q "could not stop" "$WORK/err" && [ -e "$STATE/sessions/claude" ]'

reset
launch --kill --resume "$RID"; rc=$?
assert "kill combined with --resume: exit 2, nothing started or stopped" '[ "$rc" -eq 2 ] && grep -q "cannot be combined with --resume" "$WORK/err" && ! grep -q "^tmux" "$STATE/calls"'

reset
touch "$STATE/sessions/claude"
launch --kill --validate-only; rc=$?
assert "kill + --validate-only: exit 0, tmux untouched" '[ "$rc" -eq 0 ] && grep -q "settings ok" "$WORK/err" && ! grep -q "^tmux" "$STATE/calls" && [ -e "$STATE/sessions/claude" ]'

echo "── launcher: never replaces a session"

reset
touch "$STATE/sessions/claude"; echo bash > "$STATE/windows"
launch; rc=$?
assert "existing session left alone, exit 0, no new-session" '[ "$rc" -eq 0 ] && grep -q "already running" "$WORK/err" && ! grep -q new-session "$STATE/calls"'
assert "never kills a session" '! grep -q kill "$STATE/calls"'
assert "exact-name match (=claude), not a prefix" 'grep -q "has-session -t =claude" "$STATE/calls"'

reset
launch; rc=$?
assert "a fresh session's main window is named main" '[ "$rc" -eq 0 ] && grep -q "^tmux new-session -d -s claude -n main" "$STATE/calls"'

reset
touch "$STATE/sessions/claude"; printf 'r-0a1b2c3d\nn-1224-151226\n' > "$STATE/windows"
launch; rc=$?
assert "wake, session running without a main window: opens main in it, exit 0" '[ "$rc" -eq 0 ] && grep -q "^tmux new-window -d -t =claude: -n main" "$STATE/calls" && grep -q "running without its main window — opened it" "$WORK/err" && ! grep -qE "new-session|kill" "$STATE/calls"'
assert "the main window runs the remote-control spawner" 'grep "^tmux new-window" "$STATE/calls" | grep -q "claude remote-control --permission-mode"'

reset
touch "$STATE/sessions/claude"; printf 'r-0a1b2c3d\nmain\n' > "$STATE/windows"
launch; rc=$?
assert "wake, main window open beside others: left alone" '[ "$rc" -eq 0 ] && grep -q "already running" "$WORK/err" && ! grep -q new-window "$STATE/calls"'

reset
touch "$STATE/sessions/claude"; printf 'r-0a1b2c3d\n' > "$STATE/windows"
TMUX_STUB_FAIL=1 launch; rc=$?
assert "wake, main window cannot be opened: exit 4" '[ "$rc" -eq 4 ] && grep -q "could not open the main window" "$WORK/err"'

reset
TMUX_STUB_RACE=1 launch; rc=$?
assert "lost a start race: exit 0, says so" '[ "$rc" -eq 0 ] && grep -q "started by someone else" "$WORK/err"'

reset
TMUX_STUB_FAIL=1 launch; rc=$?
assert "tmux fails: exit 4" '[ "$rc" -eq 4 ] && grep -q "could not start" "$WORK/err"'

reset
launch --validate-only; rc=$?
assert "--validate-only: exit 0, tmux untouched" '[ "$rc" -eq 0 ] && grep -q "settings ok" "$WORK/err" && ! grep -q "^tmux" "$STATE/calls"'

reset
launch
assert "outside systemd: also logs via logger" 'grep -q "^logger -t claude-session" "$STATE/calls"'
reset
INVOCATION_ID=x launch
assert "under systemd: no logger (stderr reaches the journal)" '! grep -q "^logger -t claude-session -- started" "$STATE/calls"'

echo "── launcher: Remote Control refused after a stop (#728)"

# The main window's command really runs (TMUX_STUB_RUN) with a scripted claude; the Wake check
# waits 2 s. pane_wait: until the window's command has finished (its retries included)
MAIN_STATE="$WORK/home/.local/state/claude-session/main-claude.state"
pane_wait() { local i=0; while [ ! -e "$STATE/pane.done" ] && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i + 1)); done; }
run_wake() { TMUX_STUB_RUN=1 CLAUDE_SESSION_WAKE_CHECK_SECONDS=2 launch "$@"; }
plan() { printf '%s\n' "$@" > "$STATE/claude_plan"; }
journal() { grep '^logger -t claude-session' "$STATE/calls"; }
run_line() { sed -n "${1}p" "$STATE/claude_runs"; }

reset; plan up
run_wake; rc=$?; pane_wait
assert "normal start: exit 0, Remote Control up on the first try, says so" '[ "$rc" -eq 0 ] && [ "$(wc -l < "$STATE/claude_runs")" -eq 1 ] && tail -1 "$WORK/err" | grep -q "started session .claude. .*remote-control=up primed=yes"'
assert "normal start: no rc=69 handling, nothing refused in the journal" '! journal | grep -q "refused" && ! grep -q "attempt=" "$WORK/err"'
assert "normal start: the main window ran claude remote-control with --no-create-session-in-dir" 'run_line 1 | grep -q "^remote-control --permission-mode auto --spawn same-dir --no-create-session-in-dir$"'

reset; plan "exit 69" up
CLAUDE_SESSION_RC69_DELAYS="5" run_wake; rc=$?; pane_wait
assert "rc=69, then the kept environment: exit 0, up on attempt 2" '[ "$rc" -eq 0 ] && tail -1 "$WORK/err" | grep -q "remote-control=up attempt=2 (reused the kept environment after rc=69, #728) primed=yes"'
assert "rc=69: the retry runs at once without --no-create-session-in-dir (it asks to reuse the environment)" 'run_line 2 | grep -q "^remote-control --permission-mode auto --spawn same-dir$"'
assert "rc=69: the journal says refused, why, and attempt 2/3 with delay 0s" 'journal | grep -q "main window: Remote Control refused (rc=69) in session .claude. — Claude Code still holds .* (#728); retrying at once without --no-create-session-in-dir to reuse it (attempt 2/3, delay 0s)"'
assert "rc=69: the launcher logs that Remote Control is up on attempt 2" 'grep -q "main window: Remote Control is up in session .claude. on attempt 2 after rc=69" "$WORK/err"'

reset; plan "exit 69" "exit 69"
CLAUDE_SESSION_RC69_DELAYS="" run_wake; rc=$?; pane_wait
assert "retries exhausted: Wake fails with exit 5 and says why" '[ "$rc" -eq 5 ] && tail -1 "$WORK/err" | grep -q "ERROR: Remote Control did not start in the main window: still refused (rc=69) after every retry"'
assert "retries exhausted: the journal says it gave up after 2 attempts" 'journal | grep -q "ERROR: main window: Remote Control still refused (rc=69) in session .claude. after 2 attempts — gave up"'
assert "retries exhausted: the window logs the final exit and becomes a plain shell" 'journal | grep -q "claude exited in session claude (rc=69, mode=remote)" && grep -q "plain shell now" "$STATE/pane.out" && [ "$(cat "$MAIN_STATE")" = "exited 69" ]'
assert "retries exhausted: the primed conversation still opens" 'grep -qE "^tmux new-window .* -n n-[0-9]{4}-[0-9]{6} " "$STATE/calls" && tail -1 "$WORK/err" | grep -q "primed=yes"'

reset; plan "exit 69" "exit 69" "exit 69"
CLAUDE_SESSION_RC69_DELAYS="2" run_wake; rc=$?
assert "still refused, waiting to retry: Wake fails with exit 5 and says it retries by itself" '[ "$rc" -eq 5 ] && tail -1 "$WORK/err" | grep -q "ERROR: Remote Control did not start in the main window yet: .*(rc=69, #728). It retries by itself (attempt 3 in 2s)"'
pane_wait
assert "the delayed retry is logged with attempt and delay, then the give-up" 'journal | grep -q "retrying in 2s (attempt 3/3, delay 2s)" && journal | grep -q "after 3 attempts — gave up"'
assert "the delayed retry uses the first command again (--no-create-session-in-dir)" 'run_line 3 | grep -q -- "--no-create-session-in-dir$"'

reset; plan "exit 69" up
CLAUDE_SESSION_RC69_DELAYS="0" run_wake --startup-prompts off; rc=$?; pane_wait
assert "prompts off (the window already asks to reuse): the retry is the delayed one, attempt 2/2" '[ "$rc" -eq 0 ] && journal | grep -q "retrying in 0s (attempt 2/2, delay 0s)" && ! journal | grep -q "retrying at once" && run_line 2 | grep -q "same-dir$"'

reset; plan "exit 1"
run_wake; rc=$?; pane_wait
assert "Remote Control exits at once for another reason: exit 5, says so with its rc" '[ "$rc" -eq 5 ] && tail -1 "$WORK/err" | grep -q "ERROR: Remote Control in the main window exited straight away (rc=1)"'
assert "another exit code: no rc=69 retry" '[ "$(wc -l < "$STATE/claude_runs")" -eq 1 ] && ! journal | grep -q "refused"'

reset; plan "exit 69" up
touch "$STATE/sessions/claude"; printf 'r-0a1b2c3d\n' > "$STATE/windows"
CLAUDE_SESSION_RC69_DELAYS="5" run_wake; rc=$?; pane_wait
assert "wake into a running session without its main window: rc=69 handled the same way" '[ "$rc" -eq 0 ] && tail -1 "$WORK/err" | grep -q "without its main window — opened it .*remote-control=up attempt=2"'

reset; plan up
mkdir -p "$(dirname "$MAIN_STATE")"; echo "exited 1" > "$MAIN_STATE"
run_wake; rc=$?; pane_wait
assert "a state left by an earlier main window doesn't fail the next Wake" '[ "$rc" -eq 0 ] && tail -1 "$WORK/err" | grep -q "remote-control=up"'

reset
launch
assert "the main window hands rc=69 to --main-refused with its checked settings only" 'new_session_line | grep -qF -- "if [ \$rc -eq 69 ]; then CLAUDE_SESSION_MAIN_STATE=" && new_session_line | grep -q -- "--main-refused --session claude --dir .* --mode remote --permission-mode auto --spawn same-dir --startup-prompts on; rc=\$?; fi"'
assert "Wake check off (0): no wait, says unchecked" 'tail -1 "$WORK/err" | grep -q "remote-control=unchecked"'
reset; launch --mode terminal
assert "terminal mode: no state, no rc=69 handling" '! new_session_line | grep -q -- "--main-refused" && ! tail -1 "$WORK/err" | grep -q "remote-control="'

reset; plan "exit 69" "exit 69"
INVOCATION_ID=x CLAUDE_SESSION_RC69_DELAYS="" launch --main-refused; rc=$?
assert "--main-refused under systemd still logs to the journal (its stderr is the tmux pane)" '[ "$rc" -eq 69 ] && journal | grep -q "main window: Remote Control refused (rc=69)"'

reset; CLAUDE_SESSION_RC69_DELAYS="soon" launch; rc=$?
assert "bad CLAUDE_SESSION_RC69_DELAYS: exit 2" '[ "$rc" -eq 2 ] && grep -q "CLAUDE_SESSION_RC69_DELAYS" "$WORK/err" && ! grep -q "^tmux new" "$STATE/calls"'
reset; CLAUDE_SESSION_WAKE_CHECK_SECONDS="x" launch; rc=$?
assert "bad CLAUDE_SESSION_WAKE_CHECK_SECONDS: exit 2" '[ "$rc" -eq 2 ] && grep -q "CLAUDE_SESSION_WAKE_CHECK_SECONDS" "$WORK/err"'
reset; launch --main-refused --new; rc=$?
assert "--main-refused combined with another action: exit 2" '[ "$rc" -eq 2 ] && grep -q "cannot be combined" "$WORK/err"'
reset; launch --main-refused --mode terminal; rc=$?
assert "--main-refused in terminal mode: exit 2" '[ "$rc" -eq 2 ] && grep -q "only for the main window in remote mode" "$WORK/err"'

echo "── installer"

H="$WORK/home"
install_run() { HOME="$H" USER=tester bash "$INSTALL" "$@" >"$WORK/out" 2>&1; }

reset
install_run; rc=$?
assert "default install: exit 0" '[ "$rc" -eq 0 ]'
assert "launcher copied outside the checkout, executable, identical" '[ -x "$H/.local/lib/claude-session/claude-session-launch.sh" ] && cmp -s "$LAUNCH" "$H/.local/lib/claude-session/claude-session-launch.sh"'
assert "config: remote, auto, same-dir, dev repo" 'grep -qx "MODE=remote" "$H/.config/claude-session/config" && grep -qx "PERMISSION_MODE=auto" "$H/.config/claude-session/config" && grep -qx "SPAWN=same-dir" "$H/.config/claude-session/config" && grep -qx "DIR=$H/MyPortfolioSite-dev" "$H/.config/claude-session/config"'
assert "config: ALLOW_ENVS=prod by default" 'grep -qx "ALLOW_ENVS=prod" "$H/.config/claude-session/config"'
assert "config: STARTUP_PROMPTS=on by default (#660)" 'grep -qx "STARTUP_PROMPTS=on" "$H/.config/claude-session/config"'
assert "installed config is accepted by the installed launcher" 'HOME="$H" bash "$H/.local/lib/claude-session/claude-session-launch.sh" --validate-only 2>/dev/null'
U="$H/.config/systemd/user/claude-session.service"
assert "unit runs the installed copy" 'grep -qx "ExecStart=%h/.local/lib/claude-session/claude-session-launch.sh" "$U"'
assert "unit never kills the session on stop (KillMode=process)" 'grep -qx "KillMode=process" "$U"'
assert "unit logs as claude-session, starts at login/boot" 'grep -qx "SyslogIdentifier=claude-session" "$U" && grep -qx "WantedBy=default.target" "$U"'
assert "daemon-reload, enable x2, start, restart lab in order" '[ "$(grep -o "^systemctl --user [a-z-]*" "$STATE/calls" | tr "\n" ,)" = "systemctl --user daemon-reload,systemctl --user enable,systemctl --user enable,systemctl --user start,systemctl --user restart," ]'
LU="$H/.config/systemd/user/claude-lab.service"
assert "lab unit never kills a session the daemon started (KillMode=process)" 'grep -qx "KillMode=process" "$LU"'
assert "daemon copy installed, executable, identical" '[ -x "$H/.local/lib/claude-session/ai-lab-daemon.sh" ] && cmp -s "$SETUP_DIR/ai-lab-daemon.sh" "$H/.local/lib/claude-session/ai-lab-daemon.sh"'
assert "queue dir created, mode 755" '[ -d "$H/ai-lab-queue" ] && [ "$(stat -c %a "$H/ai-lab-queue")" = 755 ]'
assert "lab unit: simple, installed ExecStart, restart always, 5s, claude-lab, default.target, #642" 'grep -qx "Type=simple" "$LU" && grep -qx "ExecStart=%h/.local/lib/claude-session/ai-lab-daemon.sh" "$LU" && grep -qx "Restart=always" "$LU" && grep -qx "RestartSec=5" "$LU" && grep -qx "SyslogIdentifier=claude-lab" "$LU" && grep -qx "WantedBy=default.target" "$LU" && grep -q "#642" "$LU"'
assert "claude-lab enabled, then restarted (never claude-session)" 'grep -q "^systemctl --user enable claude-lab.service" "$STATE/calls" && grep -q "^systemctl --user restart claude-lab.service" "$STATE/calls" && ! grep -q "restart claude-session" "$STATE/calls"'
assert "linger off → sudo loginctl enable-linger" 'grep -q "^sudo loginctl enable-linger tester" "$STATE/calls"'
assert "installer doesn't touch tmux itself" '! grep -q "^tmux" "$STATE/calls"'

reset
LINGER_STUB=yes install_run --mode terminal --no-start; rc=$?
assert "--mode terminal --no-start: exit 0, terminal in config, not started" '[ "$rc" -eq 0 ] && grep -qx "MODE=terminal" "$H/.config/claude-session/config" && ! grep -q "systemctl --user start" "$STATE/calls"'
assert "linger already on → no sudo" '! grep -q "^sudo" "$STATE/calls"'

LINGER_STUB=yes install_run --mode terminal --no-start; rc=$?
assert "re-run is fine" '[ "$rc" -eq 0 ]'

reset
LINGER_STUB=yes install_run --no-lab --no-start; rc=$?
assert "--no-lab: exit 0, no daemon, queue or lab unit, no lab systemctl" '[ "$rc" -eq 0 ] && [ ! -e "$LU" ] && [ ! -e "$H/.local/lib/claude-session/ai-lab-daemon.sh" ] && [ ! -e "$H/ai-lab-queue" ] && [ -e "$U" ] && ! grep -q claude-lab "$STATE/calls"'

reset
LINGER_STUB=yes install_run --no-start; rc=$?
assert "--no-start: lab enabled but not restarted" '[ "$rc" -eq 0 ] && grep -q "^systemctl --user enable claude-lab.service" "$STATE/calls" && ! grep -q "restart claude-lab" "$STATE/calls"'

reset
mkdir -p "$H/ai-lab-queue" && chmod 555 "$H/ai-lab-queue"
if [ -w "$H/ai-lab-queue" ]; then echo "  (skipped unwritable-queue test: running as root)"; else
install_run; rc=$?
assert "unwritable queue dir: exit 7, chown hint, nothing written" '[ "$rc" -eq 7 ] && grep -qx "sudo chown -R tester:tester $H/ai-lab-queue" "$WORK/out" && [ ! -e "$U" ] && [ ! -e "$LU" ] && [ ! -e "$H/.local/lib/claude-session" ] && [ ! -e "$H/.config/claude-session" ] && [ ! -s "$STATE/calls" ]'
fi
chmod 755 "$H/ai-lab-queue"

reset
install_run --permission-mode bypassPermissions; rc=$?
assert "bypassPermissions: exit 4, nothing written" '[ "$rc" -eq 4 ] && [ ! -e "$H/.config/systemd/user/claude-session.service" ] && [ ! -e "$H/.local/lib/claude-session" ]'
reset
install_run --spawn nowhere; rc=$?
assert "bad spawn mode: exit 4, nothing written" '[ "$rc" -eq 4 ] && [ ! -e "$H/.config/claude-session/config" ]'
reset
install_run --dir "$WORK/nope"; rc=$?
assert "missing dir: exit 4, nothing written" '[ "$rc" -eq 4 ] && [ ! -e "$H/.config/claude-session/config" ]'

reset
SUDO_STUB_FAIL=1 install_run; rc=$?
assert "linger can't be turned on: exit 5, says how, rest installed" '[ "$rc" -eq 5 ] && grep -q "sudo loginctl enable-linger tester" "$WORK/out" && [ -e "$U" ]'

reset
SYSTEMCTL_STUB_FAIL=start install_run; rc=$?
assert "start fails: exit 6, points at the journal" '[ "$rc" -eq 6 ] && grep -q "journalctl --user -u claude-session.service" "$WORK/out"'

reset
LINGER_STUB=yes install_run >/dev/null; : > "$STATE/calls"
install_run --uninstall; rc=$?
assert "uninstall: exit 0, files gone, unit disabled" '[ "$rc" -eq 0 ] && [ ! -e "$U" ] && [ ! -e "$H/.local/lib/claude-session" ] && [ ! -e "$H/.config/claude-session" ] && grep -q "systemctl --user disable claude-session.service" "$STATE/calls"'
assert "uninstall never stops claude-session or kills tmux" '! grep -qE "systemctl --user stop claude-session|--now|^tmux kill" "$STATE/calls"'
assert "uninstall stops and disables claude-lab, removes its unit and daemon" 'grep -q "^systemctl --user stop claude-lab.service" "$STATE/calls" && grep -q "^systemctl --user disable claude-lab.service" "$STATE/calls" && [ ! -e "$LU" ] && [ ! -e "$H/.local/lib/claude-session" ]'
assert "uninstall leaves the queue dir and says so" '[ -d "$H/ai-lab-queue" ] && grep -q "queue dir left in place" "$WORK/out"'

reset
install_run --allow-envs prod,dev --no-start >/dev/null
assert "--allow-envs prod,dev is written to the config" 'grep -qx "ALLOW_ENVS=prod,dev" "$H/.config/claude-session/config"'
reset
install_run --startup-prompts off --no-start >/dev/null; rc=$?
assert "--startup-prompts off is written to the config and accepted by the installed launcher" '[ "$rc" -eq 0 ] && grep -qx "STARTUP_PROMPTS=off" "$H/.config/claude-session/config" && HOME="$H" bash "$H/.local/lib/claude-session/claude-session-launch.sh" --validate-only 2>&1 | grep -q "startup-prompts=off"'
for bad in "no" "evil text" ""; do
    reset; install_run --startup-prompts "$bad"; rc=$?
    assert "--startup-prompts '$bad': exit 2, nothing written" '[ "$rc" -eq 2 ] && [ ! -e "$H/.config/claude-session/config" ]'
done
for bad in "prod dev" "Prod" "prod,,dev" "prod;rm" ""; do
    reset; install_run --allow-envs "$bad"; rc=$?
    assert "--allow-envs '$bad': exit 2" '[ "$rc" -eq 2 ]'
done

echo "── installer: --refresh (#642, run by prod deploys of main)"
LIB="$H/.local/lib/claude-session"
CFG="$H/.config/claude-session/config"

reset
install_run --refresh; rc=$?
assert "refresh, not installed: exit 0, says so, nothing written, no systemctl" '[ "$rc" -eq 0 ] && grep -q "refresh skipped: not installed" "$WORK/out" && [ ! -e "$LIB" ] && ! grep -q "^systemctl" "$STATE/calls"'

reset
LINGER_STUB=yes install_run --mode terminal --permission-mode plan --no-start >/dev/null
sed -i "/^ALLOW_ENVS=/d; /^STARTUP_PROMPTS=/d" "$CFG"; printf '# hand-edited\nMODE=terminal\n' >> "$CFG"; cfg_before="$(cat "$CFG")"; units_before="$(cat "$U" "$LU" | md5sum)"
: > "$STATE/calls"
install_run --refresh; rc=$?
assert "refresh, nothing changed: exit 0, same/same, no restart" '[ "$rc" -eq 0 ] && grep -q "refresh launcher=same daemon=same restart=not-needed" "$WORK/out" && ! grep -q "^systemctl" "$STATE/calls"'
assert "refresh notes when the config has no ALLOW_ENVS (only prod obeyed)" 'grep -q "has no ALLOW_ENVS" "$WORK/out"' 
assert "refresh notes when the config has no STARTUP_PROMPTS (default on) and how to turn it off" 'grep -q "has no STARTUP_PROMPTS, so new AI Lab sessions start with the startup prompts" "$WORK/out" && grep -q "STARTUP_PROMPTS=off" "$WORK/out"'
assert "  an old config with no STARTUP_PROMPTS key works with the new launcher: default on" 'HOME="$H" bash "$LIB/claude-session-launch.sh" --validate-only 2>&1 | grep -q "startup-prompts=on"' 
assert "refresh never rewrites the settings or the units, never uses sudo" '[ "$(cat "$CFG")" = "$cfg_before" ] && [ "$(cat "$U" "$LU" | md5sum)" = "$units_before" ] && ! grep -q "^sudo" "$STATE/calls"'

echo "# old copy" >> "$LIB/ai-lab-daemon.sh"; ino_before="$(stat -c %i "$LIB/ai-lab-daemon.sh")"
: > "$STATE/calls"
install_run --refresh; rc=$?
assert "refresh, daemon changed: copy updated, claude-lab restarted" '[ "$rc" -eq 0 ] && grep -q "refresh launcher=same daemon=updated restart=done" "$WORK/out" && cmp -s "$SETUP_DIR/ai-lab-daemon.sh" "$LIB/ai-lab-daemon.sh" && grep -q "^systemctl --user restart claude-lab.service" "$STATE/calls"'
assert "  swapped by rename (new inode), executable, no temp left" '[ "$(stat -c %i "$LIB/ai-lab-daemon.sh")" != "$ino_before" ] && [ -x "$LIB/ai-lab-daemon.sh" ] && [ -z "$(ls -A "$LIB" | grep "^\.")" ]'
assert "  never starts, stops or restarts claude-session" '! grep -qE "systemctl --user (start|stop|restart) claude-session" "$STATE/calls" && ! grep -q "^tmux" "$STATE/calls"'

echo "# old copy" >> "$LIB/claude-session-launch.sh"; : > "$STATE/calls"
install_run --refresh; rc=$?
assert "refresh, launcher changed only: updated, no restart" '[ "$rc" -eq 0 ] && grep -q "refresh launcher=updated daemon=same restart=not-needed" "$WORK/out" && cmp -s "$LAUNCH" "$LIB/claude-session-launch.sh" && ! grep -q "^systemctl" "$STATE/calls"'

echo "# old copy" >> "$LIB/ai-lab-daemon.sh"
SYSTEMCTL_STUB_FAIL=restart install_run --refresh; rc=$?
assert "refresh, restart fails: exit 6, says what to run" '[ "$rc" -eq 6 ] && grep -q "restart=failed" "$WORK/out" && grep -q "systemctl --user restart claude-lab.service" "$WORK/out"'

# A broken source must leave the installed copies alone
BROKEN="$WORK/broken-setup"; rm -rf "$BROKEN"; mkdir -p "$BROKEN"; cp "$SETUP_DIR"/*.sh "$BROKEN/"
printf 'if then\n' >> "$BROKEN/ai-lab-daemon.sh"; cp "$LIB/ai-lab-daemon.sh" "$WORK/daemon.before"
HOME="$H" USER=tester bash "$BROKEN/install-claude-session.sh" --refresh >"$WORK/out" 2>&1; rc=$?
assert "refresh, daemon source fails bash -n: exit 3, installed daemon untouched" '[ "$rc" -eq 3 ] && cmp -s "$WORK/daemon.before" "$LIB/ai-lab-daemon.sh"'

reset
LINGER_STUB=yes install_run --no-lab --no-start >/dev/null; : > "$STATE/calls"
install_run --refresh; rc=$?
assert "refresh, installed with --no-lab: daemon not-installed, nothing restarted" '[ "$rc" -eq 0 ] && grep -q "daemon=not-installed restart=not-needed" "$WORK/out" && [ ! -e "$LIB/ai-lab-daemon.sh" ] && ! grep -q "^systemctl" "$STATE/calls"'

echo "── installer: install record (#652) — branch and sha beside the copies, published for the Deploy page"
REPO_ROOT="$(cd "$SETUP_DIR/../.." && pwd)"
WANT_BRANCH="$(git -C "$REPO_ROOT" symbolic-ref --quiet --short HEAD 2>/dev/null || echo detached)"
WANT_SHA="$(git -C "$REPO_ROOT" rev-parse HEAD)"
reset
mkdir -p "$H/deploy-queue"
LINGER_STUB=yes install_run --no-start; rc=$?
assert "full install writes INSTALLED with installer, branch, commit, time and source" '[ "$rc" -eq 0 ] && grep -qx "installer=claude-session" "$LIB/INSTALLED" && grep -qx "branch=$WANT_BRANCH" "$LIB/INSTALLED" && grep -qx "commit=$WANT_SHA" "$LIB/INSTALLED" && grep -qE "^installed_at=[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z$" "$LIB/INSTALLED" && grep -qx "source=$REPO_ROOT" "$LIB/INSTALLED"'
assert "  and the same record in ~/deploy-queue/.host-scripts, no temp file left" 'cmp -s "$LIB/INSTALLED" "$H/deploy-queue/.host-scripts" && [ -z "$(ls -A "$H/deploy-queue" | grep -v "^.host-scripts$")" ]'
rm -f "$LIB/INSTALLED" "$H/deploy-queue/.host-scripts"; : > "$STATE/calls"
install_run --refresh; rc=$?
assert "refresh records branch and sha too, even when nothing changed" '[ "$rc" -eq 0 ] && grep -qx "branch=$WANT_BRANCH" "$LIB/INSTALLED" && grep -qx "commit=$WANT_SHA" "$H/deploy-queue/.host-scripts"'
assert "  summary line ends with branch= and sha=" 'grep -q "refresh launcher=same daemon=same restart=not-needed branch=$WANT_BRANCH sha=${WANT_SHA:0:7}$" "$WORK/out"'
assert "  log names the record and where it was published" 'grep -q "install record: $LIB/INSTALLED branch=$WANT_BRANCH sha=${WANT_SHA:0:7}" "$WORK/out" && grep -q "install record published: $H/deploy-queue/.host-scripts" "$WORK/out"'
assert "  still never uses sudo" '! grep -q "^sudo" "$STATE/calls"'
# #652 review: a refresh that stops after replacing a copy must not leave the old record behind
printf 'installer=claude-session\nbranch=main\ncommit=%s\nstate=complete\n' "$(printf 'a%.0s' {1..40})" > "$LIB/INSTALLED"
cp "$LIB/INSTALLED" "$H/deploy-queue/.host-scripts"
echo "# old copy" >> "$LIB/ai-lab-daemon.sh"
SYSTEMCTL_STUB_FAIL=restart install_run --refresh; rc=$?
assert "refresh, claude-lab restart fails after the swap: exit 6, record says this branch with state=partial" '[ "$rc" -eq 6 ] && grep -qx "branch=$WANT_BRANCH" "$LIB/INSTALLED" && grep -qx "state=partial" "$LIB/INSTALLED" && grep -qx "state=partial" "$H/deploy-queue/.host-scripts" && grep -q "recording state=partial" "$WORK/out"'
BROKEN2="$WORK/broken2/scripts/setup"; rm -rf "$WORK/broken2"; mkdir -p "$BROKEN2"; cp "$SETUP_DIR"/*.sh "$BROKEN2/"
git -C "$WORK/broken2" init -q -b feature/broken && git -C "$WORK/broken2" -c user.email=t@t -c user.name=t add -A && git -C "$WORK/broken2" -c user.email=t@t -c user.name=t commit -qm b
printf 'if then\n' >> "$BROKEN2/ai-lab-daemon.sh"
printf 'installer=claude-session\nbranch=main\ncommit=%s\nstate=complete\n' "$(printf 'a%.0s' {1..40})" > "$LIB/INSTALLED"
echo "# old copy" >> "$LIB/claude-session-launch.sh"
HOME="$H" USER=tester bash "$BROKEN2/install-claude-session.sh" --refresh >"$WORK/out" 2>&1; rc=$?
assert "refresh, launcher swapped then daemon source fails bash -n: exit 3, record names that branch, state=partial" '[ "$rc" -eq 3 ] && grep -qx "branch=feature/broken" "$LIB/INSTALLED" && grep -qx "state=partial" "$H/deploy-queue/.host-scripts"'
echo "# old copy" >> "$LIB/claude-session-launch.sh"
cp "$LIB/INSTALLED" "$WORK/installed.before"
HOME="$H" USER=tester bash "$WORK/broken2/scripts/setup/install-claude-session.sh" --bogus >"$WORK/out" 2>&1; rc=$?
assert "a run that fails before replacing anything leaves the record alone" '[ "$rc" -eq 2 ] && cmp -s "$WORK/installed.before" "$LIB/INSTALLED"'
install_run --refresh; rc=$?
assert "a later successful refresh writes state=complete again" '[ "$rc" -eq 0 ] && grep -qx "state=complete" "$LIB/INSTALLED"'
rm -f "$H/deploy-queue/.host-scripts"; chmod a-w "$H/deploy-queue"
install_run --refresh; rc=$?
chmod u+w "$H/deploy-queue"
assert "deploy queue not writable: refresh still succeeds, WARN says the page is out of date" '[ "$rc" -eq 0 ] && grep -q "WARN: could not write $H/deploy-queue/.host-scripts" "$WORK/out" && [ -f "$LIB/INSTALLED" ]'
rmdir "$H/deploy-queue" 2>/dev/null || rm -rf "$H/deploy-queue"
install_run --refresh; rc=$?
assert "no ~/deploy-queue: record beside the copies only, no folder created" '[ "$rc" -eq 0 ] && [ -f "$LIB/INSTALLED" ] && [ ! -e "$H/deploy-queue" ]'
mkdir -p "$H/deploy-queue"; install_run --refresh >/dev/null
install_run --uninstall; rc=$?
assert "uninstall removes both records" '[ "$rc" -eq 0 ] && [ ! -e "$LIB/INSTALLED" ] && [ ! -e "$H/deploy-queue/.host-scripts" ]'

echo "── deploy hook: refresh_claude_session (prod deploys of main only)"
HR="$WORK/hookrepo"; HOOK_LOG="$WORK/hook.log"
rm -rf "$HR"; mkdir -p "$HR/scripts/setup"; cp "$SETUP_DIR"/*.sh "$HR/scripts/setup/"
git -C "$HR" init -q -b dev && git -C "$HR" -c user.email=t@t -c user.name=t add -A && git -C "$HR" -c user.email=t@t -c user.name=t commit -qm init
CHECKS="$(cd "$SETUP_DIR/../deploy" && pwd)/deploy-lib-checks.sh"
hook() { # hook <env>
  : > "$HOOK_LOG"
  env HOME="$H" USER=tester DEPLOY_ENV="$1" REPO_DIR="$HR" LOG_FILE="$HOOK_LOG" bash -c '
    set -euo pipefail
    dsection() { :; }; dwarn() { echo "WARN $*" >> "$LOG_FILE"; }
    dstatus() { echo "STATUS $*" >> "$LOG_FILE"; }; _log_cmd() { cat >> "$LOG_FILE"; }
    . "$1"; refresh_claude_session' _ "$CHECKS"
}
reset
LINGER_STUB=yes install_run --no-start >/dev/null; echo "# old" >> "$LIB/ai-lab-daemon.sh"; : > "$STATE/calls"
hook dev
assert "dev deploy: never refreshes" '[ ! -s "$HOOK_LOG" ] && ! grep -q "^systemctl" "$STATE/calls"'
hook prod
assert "prod deploy, repo not on main: skipped, says why" 'grep -q "STATUS claude-session status=skipped reason=not-on-main branch=dev" "$HOOK_LOG"'
git -C "$HR" checkout -q -b main
hook prod; rc=$?
assert "prod deploy of main: daemon refreshed, claude-lab restarted, status line" '[ "$rc" -eq 0 ] && grep -q "STATUS claude-session status=installed launcher=same daemon=updated restart=done" "$HOOK_LOG" && grep -q "^systemctl --user restart claude-lab.service" "$STATE/calls"'
assert "  installer lines are in the deploy log" 'grep -q "\[claude-session-install\] refresh launcher=" "$HOOK_LOG"'
hook prod
assert "  again: up to date" 'grep -q "STATUS claude-session status=up-to-date" "$HOOK_LOG"'
echo "# old" >> "$LIB/ai-lab-daemon.sh"
SYSTEMCTL_STUB_FAIL=restart hook prod; rc=$?
assert "installer fails: deploy carries on (returns 0), WARN with exit code" '[ "$rc" -eq 0 ] && grep -q "STATUS claude-session status=failed rc=6" "$HOOK_LOG" && grep -q "^WARN Claude session scripts not refreshed" "$HOOK_LOG"'
reset
hook prod
assert "not installed on this host: skipped, not a failure" 'grep -q "STATUS claude-session status=skipped reason=not-installed" "$HOOK_LOG"'

reset
install_run --bogus; rc=$?
assert "unknown argument: exit 2" '[ "$rc" -eq 2 ]'

echo
test_summary
