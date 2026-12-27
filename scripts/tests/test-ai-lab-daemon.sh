#!/usr/bin/env bash
# test-ai-lab-daemon.sh — unit tests for scripts/setup/ai-lab-daemon.sh (#642)
#
# Usage:  bash scripts/tests/test-ai-lab-daemon.sh
# Needs:  Linux, bash, jq, flock, GNU find/date. tmux, pgrep and the launcher are
#         stubs on PATH, HOME is a temp dir: nothing real is started or touched.

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK=$(mktemp -d)
trap 'chmod -R u+w "$WORK" 2>/dev/null; rm -rf "$WORK"' EXIT
# shellcheck source=scripts/tests/lib-common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib-common.sh"
assert() { if eval "$2"; then pass "$1"; else fail "$1  [$2]"; fi; }

export HOME="$WORK/home"
mkdir -p "$HOME" "$WORK/bin"
STUB="$WORK/stub"; mkdir -p "$STUB"

# ── Stubs
# tmux: session exists if $STUB/session does; windows listed from $STUB/windows
# pgrep: succeeds when its last argument is a line of $STUB/procs
# launcher: records argv in $STUB/launcher.log, prints LAUNCHER_MSG, exits LAUNCHER_RC
cat > "$WORK/bin/tmux" <<'STUBEOF'
#!/usr/bin/env bash
case "$1" in
  has-session) [ -f "$STUB_DIR/session" ] ;;
  list-windows)
    [ -f "$STUB_DIR/session" ] || exit 0
    # a -F format with #{window_id} gets "@<line-1><TAB>name", like tmux's id + name rows
    if [[ "$*" == *pane_pid* ]]; then cat "$STUB_DIR/panes" 2>/dev/null
    elif [[ "$*" == *window_id* ]]; then awk '{ printf "@%d\t%s\n", NR-1, $0 }' "$STUB_DIR/windows" 2>/dev/null
    else cat "$STUB_DIR/windows" 2>/dev/null; fi
    exit 0 ;;
  *) exit 1 ;;
esac
STUBEOF
cat > "$WORK/bin/pgrep" <<'STUBEOF'
#!/usr/bin/env bash
pat="${@: -1}"
[ -f "$STUB_DIR/procs" ] && grep -qxF -- "$pat" "$STUB_DIR/procs"
STUBEOF
cat > "$WORK/launcher.sh" <<'STUBEOF'
#!/usr/bin/env bash
{ echo "CALL"; for a in "$@"; do echo "arg:$a"; done; } >> "$STUB_DIR/launcher.log"
echo "invocation_id=${INVOCATION_ID:-}" > "$STUB_DIR/launcher.env"
echo "${LAUNCHER_MSG:-[claude-session] ok}"
exit "${LAUNCHER_RC:-0}"
STUBEOF
chmod +x "$WORK"/bin/* "$WORK/launcher.sh"
export STUB_DIR="$STUB"
export PATH="$WORK/bin:$PATH"

export AI_LAB_QUEUE_DIR="$WORK/queue"
export AI_LAB_CLAUDE_PROJECTS="$WORK/projects"
export AI_LAB_CLAUDE_SESSIONS="$WORK/sessions"
export AI_LAB_LAUNCHER="$WORK/launcher.sh"
export CLAUDE_SESSION_CONFIG="$WORK/none"
# Triggers without an env get env=test (see trig); the ALLOW_ENVS tests below change this
export AI_LAB_ALLOW_ENVS="test,dev"
mkdir -p "$AI_LAB_QUEUE_DIR/results" "$AI_LAB_CLAUDE_PROJECTS" "$AI_LAB_CLAUDE_SESSIONS" "$WORK/repo" "$WORK/repo2"
export AI_LAB_DIRS="$WORK/repo:$WORK/repo2:$WORK/repo"

# shellcheck source=/dev/null
. "$ROOT/scripts/setup/ai-lab-daemon.sh"
set +e   # the sourced script turned errexit on; asserts must keep going

Q="$AI_LAB_QUEUE_DIR"
PD="$(project_dir_for "$WORK/repo")"; PD2="$(project_dir_for "$WORK/repo2")"
mkdir -p "$PD" "$PD2"
uuid() { printf '%08x-0000-4000-8000-%012x' "$1" "$1"; }
mkconv() { # file epoch-seconds [title]
  local f="$1" t="$2" title="${3:-}"
  : > "$f"
  echo '{"type":"user","gitBranch":"old-branch","message":"x"}' >> "$f"
  [ -n "$title" ] && printf '{"type":"ai-title","aiTitle":"%s"}\n' "$title" >> "$f"
  echo '{"type":"assistant","gitBranch":"feature/x","message":"y"}' >> "$f"
  touch -d "@$t" "$f"
}
clear_convs() { find "$PD" "$PD2" -maxdepth 1 -name '*.jsonl' -delete; }
reset_state() {
  find "$STUB" "$Q" "$Q/results" -maxdepth 1 -type f \( -name '*' \) -delete
  : > "$STUB/windows"; touch "$STUB/session"
}

NOW=$(date +%s)
echo "── project_dir_for"
assert "non-alphanumerics become dashes" '[ "$(project_dir_for /home/a.b_c/x)" = "$AI_LAB_CLAUDE_PROJECTS/-home-a-b-c-x" ]'

echo "── list_recent"
reset_state
ID1=$(uuid 1); ID2=$(uuid 2); ID3=$(uuid 3)
mkconv "$PD/$ID1.jsonl" $((NOW-300)) "First title"
# two ai-title lines: the last wins; control chars (tab, escape) stripped; ~3 MB filler before
{ head -c 3000000 /dev/zero | tr '\0' 'a'; echo; } > "$PD/$ID2.jsonl"
printf '{"type":"ai-title","aiTitle":"Old name"}\n{"type":"ai-title","aiTitle":"New\\tna\\u001bme"}\n{"gitBranch":"main"}\n' >> "$PD/$ID2.jsonl"
touch -d "@$((NOW-100))" "$PD/$ID2.jsonl"
mkconv "$PD2/$ID3.jsonl" $((NOW-50)) "$(printf 'x%.0s' $(seq 130))"
mkconv "$PD/not-a-uuid.jsonl" $((NOW-10)) "Ignored"
echo '{}' > "$PD/$(uuid 9).txt"
out="$(list_recent)"
assert "valid JSON array, 3 entries (non-uuid and .txt ignored)" '[ "$(jq -e "type==\"array\" and length==3" <<<"$out")" = true ]'
assert "newest first" '[ "$(jq -r "map(.id)|join(\",\")" <<<"$out")" = "$ID3,$ID2,$ID1" ]'
assert "last ai-title wins, control chars stripped" '[ "$(jq -r ".[1].title" <<<"$out")" = "Newname" ]'
assert "title cut to 120 chars" '[ "$(jq -r ".[0].title|length" <<<"$out")" = 120 ]'
assert "branch is the last gitBranch line" '[ "$(jq -r ".[2].branch" <<<"$out")" = "feature/x" ] && [ "$(jq -r ".[1].branch" <<<"$out")" = "main" ]'
assert "folder is the listed folder; updated_at is ISO UTC" '[ "$(jq -r ".[0].folder" <<<"$out")" = "$WORK/repo2" ] && jq -e ".[0].updated_at|test(\"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z$\")" <<<"$out" >/dev/null'
assert "none open yet" '[ "$(jq -r "map(.open)|unique|join(\",\")" <<<"$out")" = "false" ]'
mkconv "$PD/$(uuid 4).jsonl" $((NOW-5))
assert "no ai-title line: (untitled)" '[ "$(list_recent | jq -r ".[0].title")" = "(untitled)" ]'
find "$PD" -maxdepth 1 -name "$(uuid 4).jsonl" -delete

# ── Titles (#722): /rename name, then Claude's own title, then the first typed prompt
title_of() { # transcript lines on stdin
  cat > "$WORK/title.jsonl"; conversation_title "$WORK/title.jsonl" 2>"$WORK/titleerr"
}
AI='{"type":"ai-title","aiTitle":"Auto title"}'
human() { jq -nc --arg t "$1" '{type:"user",isSidechain:false,origin:{kind:"human"},message:{role:"user",content:[{type:"text",text:$t}]}}'; }
SLASH='{"type":"user","origin":{"kind":"human"},"message":{"content":"<command-message>superpowers:using-superpowers</command-message>\n<command-args>Familiarise yourself</command-args>"}}'
assert "a renamed conversation shows its name, even with a later ai-title" '[ "$(printf "%s\n" "{\"type\":\"custom-title\",\"customTitle\":\"Christmas-Eve-Dev\"}" "$AI" | title_of)" = "Christmas-Eve-Dev" ]'
assert "the last rename wins" '[ "$(printf "%s\n" "{\"type\":\"custom-title\",\"customTitle\":\"One\"}" "{\"type\":\"custom-title\",\"customTitle\":\"Two\"}" | title_of)" = "Two" ]'
assert "an empty rename falls back to the ai-title" '[ "$(printf "%s\n" "{\"type\":\"custom-title\",\"customTitle\":\"\"}" "$AI" | title_of)" = "Auto title" ]'
assert "ai-title beats the first prompt" '[ "$({ human "A prompt"; echo "$AI"; } | title_of)" = "Auto title" ]'
assert "no title: the first typed prompt, not a later one" '[ "$({ human "Server is down"; human "done"; } | title_of)" = "Server is down" ]'
assert "prompt stored as a plain string, no origin (older transcripts)" '[ "$(echo "{\"type\":\"user\",\"message\":{\"content\":\"Plain prompt\"}}" | title_of)" = "Plain prompt" ]'
assert "prompt line breaks become single spaces" '[ "$(human "$(printf "one\n\n  two\tthree")" | title_of)" = "one two three" ]'
assert "prompt cut to 120 chars" '[ "$(human "$(printf "é%.0s" $(seq 200))" | title_of | jq -Rr length)" = 120 ]'
assert "slash commands (the #660 startup prompts) are skipped" '[ "$({ echo "$SLASH"; human "Real question"; } | title_of)" = "Real question" ]'
assert "injected, subagent, summary, other-session and tool-result records are skipped" '[ "$({
  echo "{\"type\":\"user\",\"isMeta\":true,\"message\":{\"content\":\"meta\"}}"
  echo "{\"type\":\"user\",\"isSidechain\":true,\"message\":{\"content\":\"side\"}}"
  echo "{\"type\":\"user\",\"isCompactSummary\":true,\"message\":{\"content\":\"summary\"}}"
  echo "{\"type\":\"user\",\"origin\":{\"kind\":\"peer\"},\"message\":{\"content\":\"peer\"}}"
  echo "{\"type\":\"user\",\"message\":{\"content\":[{\"type\":\"tool_result\",\"content\":\"tool\"}]}}"
  human "Mine"; } | title_of)" = "Mine" ]'
assert "a broken line is skipped, not fatal" '[ "$({ echo "{\"type\":\"user\",broken"; human "After"; } | title_of)" = "After" ] && [ ! -s "$WORK/titleerr" ]'
assert "only a slash command: (untitled)" '[ "$(echo "$SLASH" | title_of)" = "(untitled)" ]'
assert "a title quoted inside a prompt is not taken as the title" '[ "$(human "why {\"type\":\"custom-title\",\"customTitle\":\"Fake\"}" | title_of)" != "Fake" ]'
echo "r-${ID1:0:8}" > "$STUB/windows"
echo "--resume $ID2" > "$STUB/procs"
out="$(list_recent)"
assert "open via tmux window r-<id8>" '[ "$(jq -r ".[2].open" <<<"$out")" = true ]'
assert "open via a --resume process" '[ "$(jq -r ".[1].open" <<<"$out")" = true ] && [ "$(jq -r ".[0].open" <<<"$out")" = false ]'
# a transcript written moments ago with no live process is NOT open: a conversation ended by
# Stop session or Close writes its transcript as it exits, and must be resumable at once
reset_state; clear_convs
mkconv "$PD/$ID1.jsonl" $((NOW-2)) "Just ended"
mkconv "$PD/$ID2.jsonl" $((NOW-600)) "Idle"
out="$(list_recent)"
assert "transcript written 2 s ago, no live process: not open" '[ "$(jq -r "[.[]|select(.id==\"$ID1\")][0].open" <<<"$out")" = false ]'
# a live Claude process's ~/.claude/sessions/<pid>.json marks its conversation open, even
# when it was started in a plain terminal (no r- window, no --resume) and is idle
SD="$AI_LAB_CLAUDE_SESSIONS"
ME=$BASHPID; MESTART="$(awk '{sub(/.*\) /, ""); print $20}' /proc/$ME/stat)"
sess() { printf '{"pid":%s,"sessionId":"%s","procStart":"%s","kind":"interactive"}' "$2" "$3" "$4" > "$SD/$1.json"; }
sess "$ME" "$ME" "$ID2" "$MESTART"
out="$(list_recent)"
assert "open via a live session file (pid alive, same start time)" '[ "$(jq -r "[.[]|select(.id==\"$ID2\")][0].open" <<<"$out")" = true ] && [ "$(jq -r "[.[]|select(.id==\"$ID1\")][0].open" <<<"$out")" = false ]'
sess "$ME" "$ME" "$ID2" "1"
assert "session file whose pid was reused (other start time): not open" '[ "$(list_recent | jq -r "[.[]|select(.id==\"$ID2\")][0].open")" = false ]'
rm -f "$SD"/*.json; sess 4194303 4194303 "$ID2" ""
assert "session file for a dead pid: not open" '[ "$(list_recent | jq -r "[.[]|select(.id==\"$ID2\")][0].open")" = false ]'
rm -f "$SD"/*.json; sess 12345 "$ME" "$ID2" "$MESTART"
assert "session file whose name doesn't match its pid: ignored" '[ "$(list_recent | jq -r "[.[]|select(.id==\"$ID2\")][0].open")" = false ]'
rm -f "$SD"/*.json; printf 'secret-token' > "$SD/$ME.abc.key"; chmod 000 "$SD/$ME.abc.key"
assert ".key files are never read (unreadable one causes no error)" 'list_recent >/dev/null 2>"$WORK/keyerr" && [ ! -s "$WORK/keyerr" ]'
rm -f "$SD"/*
reset_state; clear_convs
for i in $(seq 10 25); do mkconv "$PD/$(uuid $i).jsonl" $((NOW-1000+i)) "t$i"; done
out="$(list_recent)"
assert "more than 10 files: only the newest 10" '[ "$(jq length <<<"$out")" = 10 ] && [ "$(jq -r ".[0].id" <<<"$out")" = "$(uuid 25)" ]'
clear_convs

echo "── write_status"
reset_state
mkconv "$PD/$ID1.jsonl" $((NOW-300)) "First title"
printf 'claude\nr-aaaaaaaa\n' > "$STUB/windows"
echo "remote-control" > "$STUB/procs"
INSTANCE=20260101T000000Z-abcd
write_status
S="$Q/status.json"
assert "status.json written, tmp gone" '[ -f "$S" ] && [ ! -e "$S.tmp" ]'
assert "shape: version, instance, mode, session, remote_control, recent" 'jq -e ".version==1 and .instance==\"20260101T000000Z-abcd\" and .mode==\"remote\" and .session.name==\"claude\" and .session.running==true and .session.windows==[\"claude\",\"r-aaaaaaaa\"] and .remote_control==true and (.recent|length)==1 and (.written_at|test(\"Z$\"))" "$S" >/dev/null'
cp "$S" "$S.keep"
assert "recent entry keys" 'jq -e ".recent[0]|keys==[\"branch\",\"folder\",\"id\",\"open\",\"title\",\"updated_at\"]" "$S" >/dev/null'
find "$STUB" -maxdepth 1 \( -name session -o -name procs \) -delete
write_status
assert "allow_envs published as a list" 'jq -e ".allow_envs==[\"test\",\"dev\"]" "$S.keep" >/dev/null'
assert "window_list: id and name per window, in tmux order" 'jq -e ".session.window_list==[{\"id\":\"@0\",\"name\":\"claude\"},{\"id\":\"@1\",\"name\":\"r-aaaaaaaa\"}]" "$S.keep" >/dev/null'
assert "no session / no remote control: running=false, windows=[], remote_control=false" 'jq -e ".session.running==false and .session.windows==[] and .remote_control==false" "$S" >/dev/null'

# ── Which conversation a window holds (#723): its Claude process is a child of the window's shell
reset_state
sleep 60 & KID=$!
KIDSTART="$(awk '{sub(/.*\) /, ""); print $20}' /proc/$KID/stat)"
printf 'main\nn-1227-101552\n' > "$STUB/windows"
printf '@0\t4194303\n@1\t%s\n' "$BASHPID" > "$STUB/panes"
sess "$KID" "$KID" "$ID2" "$KIDSTART"
write_status
assert "window_list: session_id on the window whose shell started that Claude, absent on others" 'jq -e ".session.window_list==[{\"id\":\"@0\",\"name\":\"main\"},{\"id\":\"@1\",\"name\":\"n-1227-101552\",\"session_id\":\"$ID2\"}]" "$S" >/dev/null'
kill "$KID"; wait "$KID" 2>/dev/null
write_status
assert "window_list: no session_id once that Claude has exited" 'jq -e "[.session.window_list[]|has(\"session_id\")]|any|not" "$S" >/dev/null'
rm -f "$SD"/*

echo "── process_trigger"
# name json; a JSON object with no env gets env=test, like a real trigger always carries one.
# trig_raw writes the text exactly (broken JSON, or no env on purpose).
trig() { jq -ce 'if type == "object" and (has("env") | not) then .env = "test" else . end' <<<"$2" > "$Q/$1" 2>/dev/null || printf '%s' "$2" > "$Q/$1"; }
trig_raw() { printf '%s' "$2" > "$Q/$1"; }
run_id() { printf 'run-%s-abcdef12' "$1"; }
result() { cat "$Q/results/$1.json" 2>/dev/null; }
launcher_calls() { [ -f "$STUB/launcher.log" ] && grep -c "^CALL" "$STUB/launcher.log" || echo 0; }
nowms() { date +%s%3N; }

reset_state
RID=$(run_id w1); F="$(nowms)-wake.json"
trig "$F" "{\"action\":\"wake\",\"run_id\":\"$RID\",\"requested_at\":\"x\",\"env\":\"dev\"}"
process_trigger "$Q/$F" 2>"$WORK/err"
assert "wake: launcher called with no args" '[ "$(launcher_calls)" = 1 ] && ! grep -q "^arg:" "$STUB/launcher.log"'
assert "wake: trigger deleted" '[ ! -e "$Q/$F" ]'
assert "wake: result ok with launcher message" 'jq -e ".run_id==\"$RID\" and .action==\"wake\" and .ok==true and .message==\"[claude-session] ok\" and (.finished_at|test(\"Z$\"))" "$Q/results/$RID.json" >/dev/null'
assert "wake: status refreshed" '[ -f "$Q/status.json" ]'
assert "wake: logs run_id and outcome, never the title" 'grep -q "run_id=$RID" "$WORK/err" && grep -q "outcome=ok message=\[claude-session\] ok" "$WORK/err" && ! grep -q "First title" "$WORK/err"'

reset_state; mkconv "$PD2/$ID3.jsonl" $((NOW-50)) "Second"
RID=$(run_id r1); F="$(nowms)-resume.json"
trig "$F" "{\"action\":\"resume\",\"run_id\":\"$RID\",\"session_id\":\"$ID3\"}"
process_trigger "$Q/$F" 2>"$WORK/err"
assert "resume: launcher gets --resume ID --dir <listed folder>" '[ "$(tr "\n" " " < "$STUB/launcher.log")" = "CALL arg:--resume arg:$ID3 arg:--dir arg:$WORK/repo2 " ]'
assert "resume: result ok" '[ "$(result "$RID" | jq -r .ok)" = true ]'
assert "resume: titles never logged" '! grep -q "Second" "$WORK/err"'

reset_state
RID=$(run_id n1); F="$(nowms)-new.json"
trig "$F" "{\"action\":\"new\",\"run_id\":\"$RID\",\"requested_at\":\"x\",\"env\":\"dev\",\"session_id\":\"$ID3\",\"dir\":\"/etc\"}"
process_trigger "$Q/$F" 2>"$WORK/err"
assert "new: launcher called with only --new (no folder or id from the trigger)" '[ "$(tr "\n" " " < "$STUB/launcher.log")" = "CALL arg:--new " ]'
assert "new: trigger deleted" '[ ! -e "$Q/$F" ]'
assert "new: result ok" '[ "$(result "$RID" | jq -r .ok)" = true ]'
assert "new: logs run_id and outcome" 'grep -q "run_id=$RID" "$WORK/err" && grep -q "action=new outcome=ok" "$WORK/err"'

# #660: the startup prompts are the launcher's own; the daemon passes nothing for them and
# relays the launcher's count (never text) to its log and the page's result
reset_state
RID=$(run_id n2); F="$(nowms)-new.json"
trig "$F" "{\"action\":\"new\",\"run_id\":\"$RID\",\"requested_at\":\"x\",\"env\":\"dev\",\"prompt\":\"rm -rf /\",\"startup_prompts\":\"evil\"}"
LAUNCHER_MSG="[claude-session] started new conversation in session 'claude' window 'n-1225-101500' dir=/x mode=remote startup-prompts=2" process_trigger "$Q/$F" 2>"$WORK/err"
assert "new with extra prompt fields in the trigger: launcher still gets only --new" '[ "$(tr "\n" " " < "$STUB/launcher.log")" = "CALL arg:--new " ]'
assert "new: the daemon log and the result carry startup-prompts=2 from the launcher" 'grep -q "action=new outcome=ok message=.*startup-prompts=2" "$WORK/err" && result "$RID" | jq -r .message | grep -q "startup-prompts=2"'
assert "new: trigger prompt text never logged" '! grep -qE "rm -rf|evil" "$WORK/err"'

reset_state
printf 'claude\nr-aaaaaaaa\nn-1224-151226\n' > "$STUB/windows"
RID=$(run_id c1); F="$(nowms)-close.json"
trig "$F" "{\"action\":\"close\",\"run_id\":\"$RID\",\"window_id\":\"@2\",\"session_id\":\"$ID3\"}"
process_trigger "$Q/$F" 2>"$WORK/err"
assert "close: launcher gets only --close-window <id>" '[ "$(tr "\n" " " < "$STUB/launcher.log")" = "CALL arg:--close-window arg:@2 " ]'
assert "close: result ok, logged" '[ "$(result "$RID" | jq -r .ok)" = true ] && grep -q "action=close outcome=ok" "$WORK/err"'
for bad in "@9" "2" "@1;rm" "@" ""; do
  reset_state; printf 'claude\nr-aaaaaaaa\n' > "$STUB/windows"
  RID=$(run_id cb); F="$(nowms)-close.json"
  trig "$F" "{\"action\":\"close\",\"run_id\":\"$RID\",\"window_id\":\"$bad\"}"
  process_trigger "$Q/$F" 2>"$WORK/err"
  assert "close '$bad' (bad or not in the live list): refused, launcher not called" '[ ! -s "$STUB/launcher.log" ] && [ "$(result "$RID" | jq -r .ok)" = false ]'
done
reset_state; rm -f "$STUB/session"
RID=$(run_id cn); F="$(nowms)-close.json"
trig "$F" "{\"action\":\"close\",\"run_id\":\"$RID\",\"window_id\":\"@0\"}"
process_trigger "$Q/$F" 2>"$WORK/err"
assert "close with no session running: refused (window not open), launcher not called" '[ ! -s "$STUB/launcher.log" ] && [[ "$(result "$RID" | jq -r .message)" == *"not open"* ]]'

# ── ALLOW_ENVS: only listed sites are obeyed (dev and prod share the queue folder)
reset_state
RID=$(run_id e1); F="$(nowms)-wake.json"
trig "$F" "{\"action\":\"wake\",\"run_id\":\"$RID\",\"env\":\"prod\"}"
process_trigger "$Q/$F" 2>"$WORK/err"
assert "env not in ALLOW_ENVS: refused with the reason, launcher not called" '[ "$(launcher_calls)" = 0 ] && [[ "$(result "$RID" | jq -r .message)" == *"env=prod are not allowed (ALLOW_ENVS=test,dev)"* ]] && grep -q "outcome=refused" "$WORK/err"'
reset_state
RID=$(run_id e2); F="$(nowms)-wake.json"
trig_raw "$F" "{\"action\":\"wake\",\"run_id\":\"$RID\"}"
process_trigger "$Q/$F" 2>"$WORK/err"
assert "trigger with no env: refused (env=none)" '[ "$(launcher_calls)" = 0 ] && [[ "$(result "$RID" | jq -r .message)" == *"env=none are not allowed"* ]]'
reset_state
RID=$(run_id e3); F="$(nowms)-wake.json"
trig "$F" "{\"action\":\"wake\",\"run_id\":\"$RID\",\"env\":\"de\"}"
process_trigger "$Q/$F" 2>"$WORK/err"
assert "env must match a listed name exactly (de is not dev)" '[ "$(launcher_calls)" = 0 ]'
printf 'MODE=remote\nALLOW_ENVS=prod, dev\n' > "$WORK/cfg"
assert "config ALLOW_ENVS read (spaces ignored); default prod without it; AI_LAB_ALLOW_ENVS overrides" '
  [ "$(env -u AI_LAB_ALLOW_ENVS CLAUDE_SESSION_CONFIG="$WORK/cfg" bash -c "source \"$ROOT/scripts/setup/ai-lab-daemon.sh\"; env_allowed dev && env_allowed prod && ! env_allowed test && echo y")" = y ] &&
  [ "$(env -u AI_LAB_ALLOW_ENVS CLAUDE_SESSION_CONFIG="$WORK/none" bash -c "source \"$ROOT/scripts/setup/ai-lab-daemon.sh\"; env_allowed prod && ! env_allowed dev && echo y")" = y ] &&
  [ "$(AI_LAB_ALLOW_ENVS=dev CLAUDE_SESSION_CONFIG="$WORK/cfg" bash -c "source \"$ROOT/scripts/setup/ai-lab-daemon.sh\"; env_allowed dev && ! env_allowed prod && echo y")" = y ]'

reset_state
RID=$(run_id k1); F="$(nowms)-kill.json"
trig "$F" "{\"action\":\"kill\",\"run_id\":\"$RID\",\"requested_at\":\"x\",\"env\":\"dev\"}"
process_trigger "$Q/$F" 2>"$WORK/err"
assert "kill: launcher called with only --kill" '[ "$(tr "\n" " " < "$STUB/launcher.log")" = "CALL arg:--kill " ]'
assert "kill: trigger deleted" '[ ! -e "$Q/$F" ]'
assert "kill: result ok" '[ "$(result "$RID" | jq -r .ok)" = true ]'
assert "kill: status refreshed" '[ -f "$Q/status.json" ]'
assert "kill: logs run_id and outcome" 'grep -q "run_id=$RID" "$WORK/err" && grep -q "action=kill outcome=ok" "$WORK/err"'

# refuse_case label json expected-substring file-name [window-name]
refuse_case() {
  reset_state; mkconv "$PD2/$ID3.jsonl" $((NOW-50)) "Second"
  [ -n "${5:-}" ] && echo "$5" > "$STUB/windows"
  local rid fname="$4" want="$3"; rid=$(run_id "$1")
  trig "$fname" "$2"
  process_trigger "$Q/$fname" 2>/dev/null
  assert "$1: launcher NOT called" '[ "$(launcher_calls)" = 0 ]'
  assert "$1: trigger deleted, ok:false result saying \"$3\"" '[ ! -e "$Q/$fname" ] && [ "$(result "$rid" | jq -r .ok)" = false ] && [[ "$(result "$rid" | jq -r .message)" == *"$want"* ]]'
}
refuse_case unlisted "{\"action\":\"resume\",\"run_id\":\"$(run_id unlisted)\",\"session_id\":\"$(uuid 77)\"}" "not in recent list" "$(nowms)-resume.json"
refuse_case badid "{\"action\":\"resume\",\"run_id\":\"$(run_id badid)\",\"session_id\":\"../../etc\"}" "invalid session id" "$(nowms)-resume.json"
refuse_case noid "{\"action\":\"resume\",\"run_id\":\"$(run_id noid)\"}" "invalid session id" "$(nowms)-resume.json"
refuse_case badact "{\"action\":\"rm\",\"run_id\":\"$(run_id badact)\"}" "unknown action" "$(nowms)-wake.json"
refuse_case stale "{\"action\":\"wake\",\"run_id\":\"$(run_id stale)\"}" "too old" "$(( $(nowms) - 700000 ))-wake.json"
refuse_case nonnum "{\"action\":\"wake\",\"run_id\":\"$(run_id nonnum)\"}" "no usable timestamp" "abc-wake.json"
just_ended_resume_runs() {
  reset_state; mkconv "$PD2/$ID3.jsonl" $((NOW-2)) "Second"
  local rid fname; rid=$(run_id justended); fname="$(nowms)-resume.json"; trig "$fname" "{\"action\":\"resume\",\"run_id\":\"$rid\",\"session_id\":\"$ID3\"}"
  process_trigger "$Q/$fname" 2>/dev/null
  assert "resume of a conversation that ended 2 s ago (no live process): launcher called" '[ "$(launcher_calls)" = 1 ] && [ "$(result "$rid" | jq -r .ok)" = true ]'
}
just_ended_resume_runs
refuse_case isopen "{\"action\":\"resume\",\"run_id\":\"$(run_id isopen)\",\"session_id\":\"$ID3\"}" "already open" "$(nowms)-resume.json" "r-${ID3:0:8}"

reset_state
F="$(nowms)-wake.json"
trig "$F" '{"action":"wake","run_id":"../x"}'
process_trigger "$Q/$F" 2>/dev/null
assert "invalid run_id: trigger deleted, no result, launcher not called" '[ ! -e "$Q/$F" ] && [ -z "$(ls "$Q/results")" ] && [ "$(launcher_calls)" = 0 ]'
F="$(nowms)-wake.json"; printf 'not json at all' > "$Q/$F"
process_trigger "$Q/$F" 2>/dev/null
assert "unparseable trigger: deleted, no result" '[ ! -e "$Q/$F" ] && [ -z "$(ls "$Q/results")" ]'

reset_state; export LAUNCHER_RC=4 LAUNCHER_MSG="[claude-session] ERROR: tmux could not start session"
RID=$(run_id fail); F="$(nowms)-wake.json"
trig "$F" "{\"action\":\"wake\",\"run_id\":\"$RID\"}"
process_trigger "$Q/$F" 2>/dev/null
assert "launcher failure: ok:false with its message and exit code" '[ "$(result "$RID" | jq -r .ok)" = false ] && [[ "$(result "$RID" | jq -r .message)" == *"tmux could not start session"* ]] && [[ "$(result "$RID" | jq -r .message)" == *"exit 4"* ]]'
unset LAUNCHER_RC LAUNCHER_MSG

# #728: the launcher exits 5 when the main window's Remote Control was refused (rc=69) and is
# still waiting to retry; the page must show that as a failed Wake with the launcher's reason
reset_state
export LAUNCHER_RC=5 LAUNCHER_MSG="[claude-session] ERROR: Remote Control did not start in the main window yet: Claude Code still holds this folder for the stopped session (rc=69, #728). It retries by itself (attempt 3 in 90s), or Stop Claude and Wake again in a few minutes (session 'claude' remote-control=retrying attempt=3 delay=90s primed=yes)"
RID=$(run_id rc69); F="$(nowms)-wake.json"
trig "$F" "{\"action\":\"wake\",\"run_id\":\"$RID\",\"requested_at\":\"x\",\"env\":\"dev\"}"
process_trigger "$Q/$F" 2>"$WORK/err"
assert "wake refused with rc=69 (launcher exit 5): ok:false, the reason and exit 5 in the result (#728)" '[ "$(result "$RID" | jq -r .ok)" = false ] && [[ "$(result "$RID" | jq -r .message)" == *"Remote Control did not start in the main window yet"*"It retries by itself"* ]] && [[ "$(result "$RID" | jq -r .message)" == *"(exit 5)" ]]'
assert "wake refused with rc=69: the daemon log says outcome=failed rc=5" 'grep -q "action=wake outcome=failed rc=5 reason=\[claude-session\] ERROR: Remote Control did not start" "$WORK/err"'
RID=$(run_id inv); F="$(nowms)-wake.json"
trig "$F" "{\"action\":\"wake\",\"run_id\":\"$RID\",\"requested_at\":\"x\",\"env\":\"dev\"}"
INVOCATION_ID=abc process_trigger "$Q/$F" 2>/dev/null
assert "the launcher runs without the unit's INVOCATION_ID, so its lines reach journalctl -t claude-session (#728)" '[ "$(cat "$STUB/launcher.env")" = "invocation_id=" ]'
unset LAUNCHER_RC LAUNCHER_MSG

reset_state; mkconv "$PD2/$ID3.jsonl" $((NOW-50)) "Second"
RID=$(run_id inj); F="$(nowms)-resume.json"
trig "$F" "{\"action\":\"resume\",\"run_id\":\"$RID\",\"session_id\":\"\$(touch $WORK/pwned)\",\"env\":\"\$(touch $WORK/pwned)\"}"
process_trigger "$Q/$F" 2>/dev/null
RID=$(run_id inj2); F="$(nowms)-wake.json"
trig "$F" "{\"action\":\"wake\",\"run_id\":\"$RID\",\"env\":\"\$(touch $WORK/pwned)\",\"session_id\":\"\`touch $WORK/pwned\`\"}"
process_trigger "$Q/$F" 2>/dev/null
assert "\$(touch pwned) in a trigger never executes" '[ ! -e "$WORK/pwned" ]'

# A valid, listed resume whose other fields carry shell syntax: the launcher still gets
# exactly the clean argv, and nothing is executed
reset_state; mkconv "$PD2/$ID3.jsonl" $((NOW-50)) "Second"; rm -f "$WORK/pwned2"
RID=$(run_id inj3); F="$(nowms)-resume.json"
trig "$F" "{\"action\":\"resume\",\"run_id\":\"$RID\",\"session_id\":\"$ID3\",\"env\":\"test\",\"requested_at\":\"\`touch $WORK/pwned2\`\",\"dir\":\"/etc; touch $WORK/pwned2\"}"
process_trigger "$Q/$F" 2>/dev/null
assert "listed resume with \$(touch …) in other fields: launcher argv exactly --resume ID --dir folder" '[ "$(tr "\n" " " < "$STUB/launcher.log")" = "CALL arg:--resume arg:$ID3 arg:--dir arg:$WORK/repo2 " ] && [ ! -e "$WORK/pwned2" ]'
reset_state; rm -f "$WORK/pwned2"
RID=$(run_id inj4); F="$(nowms)-wake.json"
trig "$F" "{\"action\":\"wake\",\"run_id\":\"$RID\",\"session_id\":\"\$(touch $WORK/pwned2)\"}"
process_trigger "$Q/$F" 2>/dev/null
assert "wake with \$(touch …) in session_id: launcher gets no args, nothing executed" '[ "$(launcher_calls)" = 1 ] && ! grep -q "^arg:" "$STUB/launcher.log" && [ ! -e "$WORK/pwned2" ]'
reset_state; rm -f "$WORK/pwned2"
RID=$(run_id inj5); F="$(nowms)-wake.json"
trig "$F" "{\"action\":\"wake\",\"run_id\":\"$RID\",\"env\":\"\$(touch $WORK/pwned2)\"}"
process_trigger "$Q/$F" 2>/dev/null
assert "wake with \$(touch …) as env: refused as not allowed, nothing executed" '[ "$(launcher_calls)" = 0 ] && [[ "$(result "$RID" | jq -r .message)" == *"not allowed"* ]] && [ ! -e "$WORK/pwned2" ]'

# ── Timestamps in the trigger name
refuse_case future "{\"action\":\"wake\",\"run_id\":\"$(run_id future)\"}" "in the future" "$(( $(nowms) + 60000 ))-wake.json"
refuse_case leadzero "{\"action\":\"wake\",\"run_id\":\"$(run_id leadzero)\"}" "too old" "0000000000089-wake.json"
refuse_case toolong "{\"action\":\"wake\",\"run_id\":\"$(run_id toolong)\"}" "no usable timestamp" "12345678901234-wake.json"

# ── Write failures never publish an empty or truncated file
mkdir -p "$WORK/failjq"
printf '#!/usr/bin/env bash\nexit 5\n' > "$WORK/failjq/jq"; chmod +x "$WORK/failjq/jq"
reset_state
echo '{"keep":"me"}' > "$Q/status.json"
(PATH="$WORK/failjq:$PATH"; write_status) 2>"$WORK/err"; rc=$?
assert "write_status with failing jq: returns non-zero, logs ERROR, old status.json kept, no tmp" '[ "$rc" != 0 ] && grep -q "\[ai-lab-daemon\] ERROR" "$WORK/err" && [ "$(jq -r .keep "$Q/status.json")" = me ] && [ ! -e "$Q/status.json.tmp" ]'
(PATH="$WORK/failjq:$PATH"; write_result "run-jqfail-abcdef12" wake true "msg") 2>"$WORK/err"; rc=$?
assert "write_result with failing jq: returns non-zero, logs ERROR, no result file or tmp" '[ "$rc" != 0 ] && grep -q "\[ai-lab-daemon\] ERROR" "$WORK/err" && [ -z "$(ls -A "$Q/results")" ]'
if [ "$(id -u)" != 0 ]; then
  chmod 555 "$Q/results"
  write_result "run-nowrite-abcdef12" wake true "msg" 2>"$WORK/err"; rc=$?
  chmod 755 "$Q/results"
  assert "write_result into an unwritable results dir: non-zero, ERROR logged, nothing published" '[ "$rc" != 0 ] && [ -z "$(ls -A "$Q/results")" ]'
  chmod 555 "$Q/results"
  RID=$(run_id nowrite2); F="$(nowms)-wake.json"; trig "$F" "{\"action\":\"wake\",\"run_id\":\"$RID\"}"
  process_trigger "$Q/$F" 2>"$WORK/err"; rc=$?
  chmod 755 "$Q/results"
  assert "process_trigger: result write failure is logged at the call site, no empty result" '[ "$rc" = 0 ] && grep -q "ERROR: run_id=$RID" "$WORK/err" && [ ! -e "$Q/results/$RID.json" ]'
fi

# ── Multibyte titles are cut on a character boundary, even under LC_ALL=C
reset_state; clear_convs
mkconv "$PD/$ID1.jsonl" $((NOW-5)) "$(printf 'x%.0s' $(seq 119))ééé"
out="$(LC_ALL=C list_recent)"
assert "title cut at 120 characters under LC_ALL=C: valid UTF-8, no split character" '[ "$(jq -r ".[0].title|length" <<<"$out")" = 120 ] && [ "$(jq -r ".[0].title" <<<"$out" | tail -c 3)" = "é" ]'

echo "── next_trigger"
reset_state
echo '{}' > "$Q/.1700-wake.json.tmp"; echo '{}' > "$Q/.1700-wake.json"; echo '{}' > "$Q/status.json"
assert "dotfiles, tmp and status.json are never picked" '! next_trigger >/dev/null'
echo '{}' > "$Q/200-wake.json"; echo '{}' > "$Q/100-resume.json"
assert "oldest by name first" '[ "$(next_trigger)" = "$Q/100-resume.json" ]'
reset_state
find "$Q" -maxdepth 1 -type f -name '.*' -delete

echo "── prune_results"
reset_state
echo '{}' > "$Q/results/old.json"; echo '{}' > "$Q/results/new.json"
touch -d '25 hours ago' "$Q/results/old.json"; touch -d '23 hours ago' "$Q/results/new.json"
prune_results
assert "removes only results older than 24 h" '[ ! -e "$Q/results/old.json" ] && [ -e "$Q/results/new.json" ]'

echo "── main"
reset_state
(AI_LAB_QUEUE_DIR="$WORK/nope" bash "$ROOT/scripts/setup/ai-lab-daemon.sh" 2>"$WORK/err"); rc=$?
assert "missing queue dir: exit 3 with the chown hint" '[ "$rc" = 3 ] && grep -q "FATAL" "$WORK/err" && grep -q "chown" "$WORK/err"'
mkdir -p "$WORK/ro"; chmod 555 "$WORK/ro"
if [ "$(id -u)" != 0 ]; then
  (AI_LAB_QUEUE_DIR="$WORK/ro" bash "$ROOT/scripts/setup/ai-lab-daemon.sh" 2>/dev/null); rc=$?
  assert "queue dir not writable: exit 3" '[ "$rc" = 3 ]'
fi
chmod 755 "$WORK/ro"
# PATH with every tool except jq
mkdir -p "$WORK/nojq"
for t in dirname date sed tr basename id od mkdir flock cat; do ln -sf "$(command -v $t)" "$WORK/nojq/$t"; done
ln -sf "$WORK/bin/tmux" "$WORK/nojq/tmux"
(PATH="$WORK/nojq" "$(command -v bash)" "$ROOT/scripts/setup/ai-lab-daemon.sh" 2>"$WORK/err"); rc=$?
assert "jq missing: exit 2 saying so" '[ "$rc" = 2 ] && grep -q "jq not found" "$WORK/err"'

export AI_LAB_POLL_SECONDS=0.1 AI_LAB_STATUS_SECONDS=1
RID=$(run_id main1); F="$(nowms)-wake.json"
trig "$F" "{\"action\":\"wake\",\"run_id\":\"$RID\"}"
bash "$ROOT/scripts/setup/ai-lab-daemon.sh" 2>"$WORK/err" & DPID=$!
for _ in $(seq 150); do [ -f "$Q/status.json" ] && [ -f "$Q/results/$RID.json" ] && break; sleep 0.1; done
assert "loop writes status.json and processes a queued trigger" '[ -f "$Q/status.json" ] && [ "$(result "$RID" | jq -r .ok)" = true ] && [ ! -e "$Q/$F" ]'
bash "$ROOT/scripts/setup/ai-lab-daemon.sh" 2>"$WORK/err2"; rc=$?
assert "second instance exits 0 saying the lock is held" '[ "$rc" = 0 ] && grep -q "another instance" "$WORK/err2"'
kill -TERM "$DPID"; wait "$DPID" 2>/dev/null
assert "status.json removed on SIGTERM" '[ ! -e "$Q/status.json" ] && grep -q "stopping on SIGTERM" "$WORK/err"'

echo
test_summary
