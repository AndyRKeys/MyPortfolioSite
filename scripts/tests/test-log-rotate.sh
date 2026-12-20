#!/usr/bin/env bash
# test-log-rotate.sh — unit tests for scripts/ops/rotate-log.sh (#559)
#
# Usage:  bash scripts/tests/test-log-rotate.sh
# Needs:  bash, gzip, coreutils. No server, no Docker.

set -uo pipefail

OPS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../ops" && pwd)"
# shellcheck source=/dev/null
. "$OPS_DIR/rotate-log.sh"

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
PASS=0; FAIL=0
pass() { PASS=$((PASS+1)); echo "  ✅ $1"; }
fail() { FAIL=$((FAIL+1)); echo "  ❌ $1"; }
assert() { if eval "$2"; then pass "$1"; else fail "$1  [$2]"; fi; }

L="$WORK/test.log"
fill() { head -c "$2" /dev/zero | tr '\0' "$3" > "$1"; echo >> "$1"; }

echo "── rotate_log"

out=$(rotate_log "$WORK/missing.log" 100 3)
assert "missing file is skipped, says so" '[[ "$out" == *"reason=missing"* ]] && [ ! -e "$WORK/missing.log" ]'

fill "$L" 50 a
out=$(rotate_log "$L" 100 3)
assert "under threshold: untouched, says so" '[[ "$out" == *"reason=under-threshold"* ]] && [ ! -e "$L.1" ] && [ "$(wc -c < "$L")" -eq 51 ]'

fill "$L" 200 b
out=$(rotate_log "$L" 100 3)
assert "over threshold: live → .1, new empty file" '[[ "$out" == *"rotated"* ]] && [ -s "$L.1" ] && [ -f "$L" ] && [ ! -s "$L" ]'
assert ".1 is plain text (readable by deploy history)" 'grep -q bbbb "$L.1"'

fill "$L" 200 c; rotate_log "$L" 100 3 >/dev/null
assert "second rotation: .1 → .2.gz, newest in .1" 'grep -q cccc "$L.1" && [ "$(gzip -dc "$L.2.gz" | head -c 4)" = "bbbb" ]'

fill "$L" 200 d; rotate_log "$L" 100 3 >/dev/null
fill "$L" 200 e; rotate_log "$L" 100 3 >/dev/null
assert "keeps exactly KEEP=3 old copies (.1, .2.gz, .3.gz)" '[ -f "$L.1" ] && [ -f "$L.2.gz" ] && [ -f "$L.3.gz" ] && [ ! -e "$L.4.gz" ]'
assert "oldest dropped, order newest→oldest is e,d,c" 'grep -q eeee "$L.1" && [ "$(gzip -dc "$L.2.gz" | head -c 4)" = "dddd" ] && [ "$(gzip -dc "$L.3.gz" | head -c 4)" = "cccc" ]'

out=$(rotate_log "$L" 100 3)
assert "idempotent: rotating again right away is a no-op" '[[ "$out" == *"under-threshold"* ]] && grep -q eeee "$L.1"'

fill "$L" 200 f
exec 7>>"$L"                         # a writer holding the file open
rotate_log "$L" 100 3 >/dev/null
echo "late line" >&7; exec 7>&-
assert "open writer finishes into .1, nothing lost" 'grep -q "late line" "$L.1" && ! grep -q "late line" "$L"'

echo "── command-line use"
fill "$WORK/a.log" 200 g; fill "$WORK/b.log" 10 h
out=$(ROTATE_MAX_BYTES=100 ROTATE_KEEP=2 bash "$OPS_DIR/rotate-log.sh" "$WORK/a.log" "$WORK/b.log")
assert "one [log-rotate] line per file" '[ "$(grep -c "^\[log-rotate\]" <<<"$out")" -eq 2 ]'
assert "env thresholds honoured" '[ -f "$WORK/a.log.1" ] && [ ! -e "$WORK/b.log.1" ]'
bash "$OPS_DIR/rotate-log.sh" >/dev/null 2>&1; rc=$?
assert "no arguments → usage, exit 2" '[ "$rc" -eq 2 ]'

echo
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
