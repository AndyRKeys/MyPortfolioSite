#!/usr/bin/env bash
# test-ops-status.sh — status files and cron lines for the admin Stats page (#606)
#
#   - container-check.sh status-file: writes ~/logs/containers-status.json for
#     every always/unless-stopped container (running and healthy), atomically
#   - container-check.sh --install-cron: one idempotent 5-minute cron line
#   - rotate-ops-logs.sh: writes ~/logs/log-rotate-status.json; rotates the
#     container-check log too
#   - install_ops_crons (deploy-lib-checks.sh): prod deploys of main only
#
# docker and crontab are stubs; HOME is a temp folder. Never touches real
# containers or the real crontab.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

# shellcheck source=scripts/tests/lib-common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib-common.sh"
check() { if eval "$2"; then pass "$1"; else fail "$1  [$2]"; fi; }

export HOME="$WORK/home"; mkdir -p "$HOME"
STATE="$WORK/state"; mkdir -p "$STATE" "$WORK/bin"
export STATE

# ── Stubs: containers in $STATE/containers as name|policy|state|error|health
cat > "$WORK/bin/docker" <<'STUB'
#!/usr/bin/env bash
db="$STATE/containers"; touch "$db"
case "$1" in
  ps)
    [ -n "${FAKE_PS_FAIL:-}" ] && { echo "Cannot connect to the Docker daemon" >&2; exit 1; }
    # log-retention.sh (#717, run by rotate-ops-logs.sh) lists by compose project:
    # none of these containers have one (test-log-retention.sh covers that path)
    case " $* " in *" --filter "*) exit 0 ;; esac
    cut -d'|' -f1 "$db" ;;
  inspect)
    fmt=""; names=()
    while [ $# -gt 1 ]; do shift; case "$1" in --type) shift ;; --format) shift; fmt="$1" ;; *) names+=("$1") ;; esac; done
    for n in "${names[@]}"; do
      r=$(grep "^$n|" "$db") || { echo "Error: No such container: $n" >&2; exit 1; }
      IFS='|' read -r name pol st err health <<< "$r"
      case "$fmt" in
        *Health*)        echo "$health" ;;
        *RestartPolicy*) echo "/$name|$pol|$st|$err" ;;
      esac
    done ;;
esac
exit 0
STUB
cat > "$WORK/bin/crontab" <<'STUB'
#!/usr/bin/env bash
f="$STATE/crontab"
if [ "${1:-}" = "-l" ]; then [ -f "$f" ] && cat "$f"; exit 0; fi
# Like the real crontab: read all of stdin first, then install (no race with -l)
[ "${1:-}" = "-" ] && { t=$(cat); printf '%s\n' "$t" > "$f"; exit 0; }
exit 1
STUB
chmod +x "$WORK/bin/docker" "$WORK/bin/crontab"
export PATH="$WORK/bin:$PATH"

CC="$ROOT/scripts/ops/container-check.sh"
SF="$HOME/logs/containers-status.json"
json() { python3 -c "import json,sys; d=json.load(open('$1')); print(eval(sys.argv[1]))" "$2"; }

echo "── container-check.sh status-file"

printf '%s\n' "portfolio_prod-backend-1|unless-stopped|running||healthy" \
              "portfolio_prod-nginx-1|unless-stopped|running||" \
              "ollama|always|running||" \
              "scratch|no|exited||" > "$STATE/containers"
out=$(bash "$CC" status-file 2>&1); rc=$?
check "all running and healthy → exit 0" '[ "$rc" -eq 0 ]'
check "status file is valid JSON, version 1, job containers, result ok" \
  '[ "$(json "$SF" "d[\"version\"], d[\"job\"], d[\"result\"]")" = "(1, '"'"'containers'"'"', '"'"'ok'"'"')" ]'
check "counts only always/unless-stopped containers: total 3, running 3, no problems" \
  '[ "$(json "$SF" "d[\"total\"], d[\"running\"], d[\"problems\"]")" = "(3, 3, '"''"')" ]'
check "finished_at is an ISO UTC time" '[[ "$(json "$SF" "d[\"finished_at\"]")" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]]'
check "one greppable log line" '[[ "$out" == *"[container-check] status result=ok total=3 running=3"* ]]'
check "no temp file left behind" '[ -z "$(ls -A "$HOME/logs" | grep -v containers-status.json)" ]'

printf '%s\n' "portfolio_prod-backend-1|unless-stopped|running||unhealthy" \
              "portfolio_prod-nginx-1|unless-stopped|running||" \
              "ollama|always|exited|nvidia socket missing|" > "$STATE/containers"
out=$(bash "$CC" status-file 2>&1); rc=$?
check "an exited and an unhealthy container → exit 1, result failed" '[ "$rc" -eq 1 ] && [ "$(json "$SF" "d[\"result\"]")" = failed ]'
check "problems name each one with what is wrong; running counts only healthy running ones" \
  '[ "$(json "$SF" "d[\"problems\"], d[\"running\"], d[\"total\"]")" = "('"'"'portfolio_prod-backend-1:unhealthy ollama:exited'"'"', 1, 3)" ]'
check "the log line lists the problems (the error text stays out of the status file)" \
  '[[ "$out" == *"result=failed"*"ollama:exited"* ]] && ! grep -q "nvidia" "$SF"'

printf '%s\n' "portfolio_prod-backend-1|unless-stopped|running||starting" > "$STATE/containers"
bash "$CC" status-file >/dev/null 2>&1; rc=$?
check "a container still starting its health check is not a problem" '[ "$rc" -eq 0 ] && [ "$(json "$SF" "d[\"result\"]")" = ok ]'

printf '%s\n' "x\$(touch $WORK/pwned)|always|exited||" > "$STATE/containers"
bash "$CC" status-file >/dev/null 2>&1
check "an odd container name can't break the JSON or run anything" \
  '[ ! -e "$WORK/pwned" ] && python3 -c "import json; json.load(open(\"$SF\"))"'

out=$(FAKE_PS_FAIL=1 bash "$CC" status-file 2>&1); rc=$?
check "docker unreachable → exit 1, result failed, problems docker-unreachable" \
  '[ "$rc" -eq 1 ] && [ "$(json "$SF" "d[\"result\"], d[\"problems\"]")" = "('"'"'failed'"'"', '"'"'docker-unreachable'"'"')" ]'

chmod 500 "$HOME/logs"
out=$(printf '%s\n' "ollama|always|running||" > "$STATE/containers"; bash "$CC" status-file 2>&1); rc=$?
chmod 700 "$HOME/logs"
check "status file can't be written → WARN line, exit 1" '[ "$rc" -eq 1 ] && [[ "$out" == *"WARN status file not written"* ]]'

echo "── container-check.sh --install-cron"
: > "$STATE/crontab"; echo "0 2 * * * /keep/me.sh" > "$STATE/crontab"
bash "$CC" --install-cron >/dev/null 2>&1; bash "$CC" --install-cron >/dev/null 2>&1
check "one 5-minute line, installed twice → still one, other lines kept" \
  '[ "$(grep -c "container-check.sh status-file" "$STATE/crontab")" -eq 1 ] && grep -q "^\*/5 \* \* \* \* " "$STATE/crontab" && grep -q "/keep/me.sh" "$STATE/crontab"'
check "the cron line logs to ~/logs/container-check.log" 'grep -q ">> $HOME/logs/container-check.log 2>&1" "$STATE/crontab"'

echo "── rotate-ops-logs.sh"
RO="$ROOT/scripts/ops/rotate-ops-logs.sh"
RSF="$HOME/logs/log-rotate-status.json"
bash "$RO" >/dev/null 2>&1; rc=$?
check "a run writes log-rotate-status.json: version 1, job log-rotate, result ok, exit_code 0" \
  '[ "$rc" -eq 0 ] && [ "$(json "$RSF" "d[\"version\"], d[\"job\"], d[\"result\"], d[\"exit_code\"]")" = "(1, '"'"'log-rotate'"'"', '"'"'ok'"'"', 0)" ]'
check "the container-check log is rotated too" 'grep -q "logs/container-check.log" "$RO"'
head -c 6000000 /dev/zero > "$HOME/logs/container-check.log"
bash "$RO" >/dev/null 2>&1
check "a container-check log over 5 MB is rotated" '[ -f "$HOME/logs/container-check.log.1" ]'

echo "── install_ops_crons (deploy)"
# Load the real library with quiet output helpers, as the other deploy tests do
export LOG_FILE="$WORK/deploy.log"; : > "$LOG_FILE"
# shellcheck source=/dev/null
. "$ROOT/scripts/deploy/deploy-lib.sh"
STATUS_LINES="$WORK/status"; : > "$STATUS_LINES"
dsection() { :; }; dinfo() { :; }; dwarn() { echo "WARN $*" >> "$STATUS_LINES"; }; dok() { :; }
dstatus() { echo "$*" >> "$STATUS_LINES"; }
_log_cmd() { cat >/dev/null; }

REPO="$WORK/repo"; mkdir -p "$REPO/scripts/ops"
cp "$ROOT/scripts/ops/container-check.sh" "$ROOT/scripts/ops/rotate-ops-logs.sh" "$ROOT/scripts/ops/rotate-log.sh" "$REPO/scripts/ops/"
git -C "$REPO" init -q -b main && git -C "$REPO" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
: > "$STATE/crontab"

DEPLOY_ENV=dev REPO_DIR="$REPO" install_ops_crons
check "dev deploy: nothing installed, nothing logged" '[ ! -s "$STATE/crontab" ] && ! grep -q ops-crons "$STATUS_LINES"'

git -C "$REPO" checkout -q -b feature/x
DEPLOY_ENV=prod REPO_DIR="$REPO" install_ops_crons
check "prod not on main: skipped, nothing installed" '[ ! -s "$STATE/crontab" ] && grep -q "ops-crons status=skipped reason=not-on-main branch=feature/x" "$STATUS_LINES"'

git -C "$REPO" checkout -q main
DEPLOY_ENV=prod REPO_DIR="$REPO" install_ops_crons
check "prod on main: both lines installed from the prod repo" \
  'grep -q "$REPO/scripts/ops/container-check.sh status-file" "$STATE/crontab" && grep -q "$REPO/scripts/ops/rotate-ops-logs.sh" "$STATE/crontab"'
check "status line ops-crons status=ok" 'grep -q "ops-crons status=ok" "$STATUS_LINES"'
DEPLOY_ENV=prod REPO_DIR="$REPO" install_ops_crons
check "running it again keeps one of each" \
  '[ "$(grep -c container-check.sh "$STATE/crontab")" -eq 1 ] && [ "$(grep -c rotate-ops-logs.sh "$STATE/crontab")" -eq 1 ]'

rm "$REPO/scripts/ops/container-check.sh"
: > "$STATUS_LINES"
DEPLOY_ENV=prod REPO_DIR="$REPO" install_ops_crons; rc=$?
check "a missing script: WARN and status=failed, never fatal (returns 0)" \
  '[ "$rc" -eq 0 ] && grep -q "ops-crons status=failed" "$STATUS_LINES" && grep -q "^WARN" "$STATUS_LINES"'

echo
test_summary
