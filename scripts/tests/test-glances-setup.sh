#!/usr/bin/env bash
# test-glances-setup.sh — setup-glances-monitoring.sh runs Glances API-only
# and fails loud when the service doesn't stay up (#668)
#
# Runs the real script with GLANCES_UNIT_PATH in a temp dir. glances,
# systemctl, journalctl and curl are stubs on PATH: nothing touches /etc or
# systemd, and nothing listens on a port.
#
# Usage:  bash scripts/tests/test-glances-setup.sh
# Needs:  bash, coreutils.

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$ROOT/scripts/ops/setup-glances-monitoring.sh"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
PASS=0; FAIL=0
pass() { PASS=$((PASS+1)); echo "  ✅ $1"; }
fail() { FAIL=$((FAIL+1)); echo "  ❌ $1"; }
assert() { if eval "$2"; then pass "$1"; else fail "$1  [$2]"; printf '%s\n' "$OUT" | tail -n 8 | sed 's/^/      | /'; fi; }

export CALLS="$WORK/calls" GLANCES_UNIT_PATH="$WORK/glances.service" GLANCES_CHECK_WAIT=0
mkdir -p "$WORK/bin"
printf '#!/usr/bin/env bash\nexit 0\n' > "$WORK/bin/glances"
# systemctl: is-active answers $ACTIVE (default active); everything else is recorded
cat > "$WORK/bin/systemctl" <<'EOF'
#!/usr/bin/env bash
echo "systemctl $*" >> "$CALLS"
if [ "$1" = is-active ]; then echo "${ACTIVE:-active}"; [ "${ACTIVE:-active}" = active ]; exit; fi
exit 0
EOF
printf '#!/usr/bin/env bash\necho "journalctl $*" >> "$CALLS"\necho "RuntimeError: Directory static/public does not exist"\n' > "$WORK/bin/journalctl"
# curl: prints $HTTP_CODE (default 200) for -w, records the URL
cat > "$WORK/bin/curl" <<'EOF'
#!/usr/bin/env bash
echo "curl $*" >> "$CALLS"
echo "${HTTP_CODE:-200}"
EOF
chmod +x "$WORK/bin/"*
export PATH="$WORK/bin:$PATH"

run() { : > "$CALLS"; OUT=$(bash "$SCRIPT" 2>&1); RC=$?; }

echo "── the unit"
run
assert "exits 0 when the service is up and the API answers" '[ "$RC" -eq 0 ]'
assert "ExecStart runs the API only: glances -w --disable-webui" 'grep -qx "ExecStart=$WORK/bin/glances -w --disable-webui" "$GLANCES_UNIT_PATH"'
assert "reloads, enables and restarts the service" 'grep -q "systemctl daemon-reload" "$CALLS" && grep -q "systemctl enable glances.service" "$CALLS" && grep -q "systemctl restart glances.service" "$CALLS"'
assert "checks the v4 API on localhost:61208" 'grep -q "http://localhost:61208/api/4/status" "$CALLS"'
assert "says the check passed" '[[ "$OUT" == *"[setup-glances-monitoring] check status=ok"* ]]'

echo "── fails loud"
ACTIVE=activating run
assert "service not active after restart: exit 1" '[ "$RC" -eq 1 ]'
assert "…names the state and shows the journal" '[[ "$OUT" == *"check status=failed reason=not-active state=activating"* ]] && [[ "$OUT" == *"static/public does not exist"* ]]'
HTTP_CODE=000 run
assert "API not answering: exit 1" '[ "$RC" -eq 1 ]'
assert "…names the HTTP code" '[[ "$OUT" == *"check status=failed reason=api http=000"* ]]'

echo "── needs glances"
OUT=$(env -i PATH="$WORK/nobin" HOME="$WORK" CALLS="$CALLS" GLANCES_UNIT_PATH="$GLANCES_UNIT_PATH" /bin/bash "$SCRIPT" 2>&1); RC=$?
assert "no glances binary: exit 1 with the install hint" '[ "$RC" -eq 1 ] && [[ "$OUT" == *"glances binary not found"* ]]'

echo
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
