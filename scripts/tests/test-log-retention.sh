#!/usr/bin/env bash
# test-log-retention.sh — the age limit on the portfolio containers' Docker logs (#717)
#
#   - check: read-only, exit 1 only when a container is over LOG_MAX_DAYS
#   - enforce: recreates a project with a container from RECREATE_AFTER_DAYS,
#     from its own compose file and folder, keeping nginx's DEPLOY_VERSION
#   - only portfolio_prod / portfolio_dev containers are ever looked at
#   - fail-loud: compose failing, Docker unreachable, a container still old
#   - rotate-ops-logs.sh runs it nightly and fails its status file with it
#   - /privacy/ states the same limit as the script's default
#
# docker is a stub with a fake container list; HOME is a temp folder. Never
# touches real containers.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

# shellcheck source=scripts/tests/lib-common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib-common.sh"
check() { if eval "$2"; then pass "$1"; else fail "$1  [$2]"; fi; }

export HOME="$WORK/home"; mkdir -p "$HOME/logs"
STATE="$WORK/state"; mkdir -p "$STATE" "$WORK/bin"
export STATE

# ── Stub: containers in $STATE/containers as
#    name|project|created ISO|working_dir|config_files|service|DEPLOY_VERSION|oneoff
#    Each service's config hash is "hash-<service>" unless $STATE/hash.<service>
#    says otherwise (what compose would compute now). State is running, backend
#    healthy, unless $STATE/state.<name> says otherwise.
cat > "$WORK/bin/docker" <<'STUB'
#!/usr/bin/env bash
db="$STATE/containers"; touch "$db"
echo "docker $*" >> "$STATE/calls"
case "$1" in
  ps)
    [ -n "${FAKE_PS_FAIL:-}" ] && { echo "Cannot connect to the Docker daemon" >&2; exit 1; }
    proj=""; svc=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --filter) shift; case "$1" in
          label=com.docker.compose.project=*) proj="${1#label=com.docker.compose.project=}" ;;
          label=com.docker.compose.service=*) svc="${1#label=com.docker.compose.service=}" ;;
        esac ;;
      esac; shift
    done
    while IFS='|' read -r n p c w f s v o; do
      [ -z "$n" ] && continue
      [ -n "$proj" ] && [ "$p" != "$proj" ] && continue
      [ -n "$svc" ] && [ "$s" != "$svc" ] && continue
      echo "$n"
    done < "$db" ;;
  inspect)
    fmt=""; id=""
    while [ $# -gt 1 ]; do shift; case "$1" in --format) shift; fmt="$1" ;; *) id="$1" ;; esac; done
    r=$(grep "^$id|" "$db") || { echo "Error: No such container: $id" >&2; exit 1; }
    IFS='|' read -r n p c w f s v o <<< "$r"
    case "$fmt" in
      *Created*) echo "/$n|$c|$w|$f|${o:-False}|$s|hash-$s" ;;
      *State.Status*)
        if [ -f "$STATE/state.$n" ]; then cat "$STATE/state.$n"
        elif [ "$s" = backend ]; then echo "running|healthy"; else echo "running|"; fi ;;
      *Config.Env*) printf 'DOMAIN=example.test\nDEPLOY_VERSION=%s\nNGINX_VERSION=1\n' "$v" ;;
    esac ;;
  compose)
    shift; proj=""
    args=("$@")
    while [ $# -gt 0 ]; do case "$1" in -p) shift; proj="$1" ;; esac; shift; done
    if [[ " ${args[*]} " == *" config --hash "* ]]; then
      echo "config pwd=$PWD DB_PASSWORD=${DB_PASSWORD:-unset} DEPLOY_VERSION=${DEPLOY_VERSION:-}" >> "$STATE/compose-config"
      echo "level=warning msg=\"The \\\"cd\\\" variable is not set.\"" >&2
      for svc in postgres backend nginx; do
        if [ -f "$STATE/hash.$svc" ]; then echo "$svc $(cat "$STATE/hash.$svc")"; else echo "$svc hash-$svc"; fi
      done
      exit 0
    fi
    echo "compose pwd=$PWD DEPLOY_VERSION=${DEPLOY_VERSION:-} DB_PASSWORD=${DB_PASSWORD:-unset} ${args[*]}" >> "$STATE/compose"
    [ -n "${FAKE_COMPOSE_FAIL:-}" ] && { echo "Error response from daemon: boom"; exit 1; }
    now=$(date -u +%Y-%m-%dT%H:%M:%S.000000000Z)
    # Recreate the project's service containers (one-off ones stay)
    awk -F'|' -v OFS='|' -v p="$proj" -v now="$now" '$2==p && $8!="True" {$3=now} {print}' "$db" > "$db.new" && mv "$db.new" "$db"
    [ -n "${FAKE_UNHEALTHY:-}" ] && echo "running|unhealthy" > "$STATE/state.$proj-backend-1"
    [ -n "${FAKE_NGINX_EXITED:-}" ] && echo "exited|" > "$STATE/state.$proj-nginx-1"
    echo "Container $proj-nginx-1 Started" ;;
esac
exit 0
STUB
chmod +x "$WORK/bin/docker"
export PATH="$WORK/bin:$PATH"

LR="$ROOT/scripts/ops/log-retention.sh"
ago() { date -u -d "@$(( $(date +%s) - $1 * 86400 - 3600 ))" +%Y-%m-%dT%H:%M:%S.123456789Z; }

PROD="$WORK/prod"; DEV="$WORK/dev"; mkdir -p "$PROD" "$DEV"
touch "$PROD/docker-compose.yml" "$DEV/docker-compose.yml"
# Fake .env values with a $ and a " #", which compose's own parser would cut short
printf 'COMPOSE_PROJECT_NAME=portfolio_prod\nDB_PASSWORD=ab$cd #x\n' > "$PROD/.env"
printf 'COMPOSE_PROJECT_NAME=portfolio_dev\nDB_PASSWORD=dev$pw\n' > "$DEV/.env"
export LOG_RETENTION_WAIT=0
stack() { # stack <project> <dir> <age_days> <deploy_version>
  for s in postgres backend nginx; do
    echo "$1-$s-1|$1|$(ago "$3")|$2|$2/docker-compose.yml|$s|$4|False"
  done
}
reset() { : > "$STATE/calls"; : > "$STATE/compose"; : > "$STATE/compose-config"; rm -f "$STATE"/hash.* "$STATE"/state.*; }

echo "── check (read-only)"
{ stack portfolio_prod "$PROD" 3 abc1234; stack portfolio_dev "$DEV" 1 def5678
  echo "ollama|ollama|$(ago 400)|/opt/ollama|/opt/ollama/compose.yml|ollama|"
  echo "homeassistant||$(ago 400)|||homeassistant|"; } > "$STATE/containers"
reset; out=$(bash "$LR" check 2>&1); rc=$?
check "all young → exit 0, one ok line with the count" '[ "$rc" -eq 0 ] && [[ "$out" == *"[log-retention] ok mode=check containers=6 recreated=0 limit_days=30 recreate_after_days=28"* ]]'
check "other containers (Ollama, Home Assistant) are never inspected" '! grep -q "inspect.*\(ollama\|homeassistant\)" "$STATE/calls"'
check "only the two portfolio projects are listed" \
  '[ "$(grep -c "^docker ps" "$STATE/calls")" -eq 2 ] && grep -q "project=portfolio_prod" "$STATE/calls" && grep -q "project=portfolio_dev" "$STATE/calls"'
check "no log content is read (never docker logs)" '! grep -q "^docker logs" "$STATE/calls" && ! grep -qE "docker +logs" "$LR"'

{ stack portfolio_prod "$PROD" 29 abc1234; stack portfolio_dev "$DEV" 1 def5678; } > "$STATE/containers"
reset; out=$(bash "$LR" check 2>&1); rc=$?
check "29 days: check warns but changes nothing, exit 0" '[ "$rc" -eq 0 ] && [[ "$out" == *"WARN name=portfolio_prod-nginx-1 age_days=29"* ]] && [ ! -s "$STATE/compose" ]'

{ stack portfolio_prod "$PROD" 31 abc1234; stack portfolio_dev "$DEV" 1 def5678; } > "$STATE/containers"
reset; out=$(bash "$LR" check 2>&1); rc=$?
check "31 days: check fails loudly (FAIL line, exit 1), still read-only" \
  '[ "$rc" -eq 1 ] && [[ "$out" == *"FAIL name=portfolio_prod-backend-1 age_days=31 limit_days=30"* ]] && [[ "$out" == *"RUNBOOK"* ]] && [ ! -s "$STATE/compose" ]'

echo "── enforce"
{ stack portfolio_prod "$PROD" 28 abc1234; stack portfolio_dev "$DEV" 2 def5678
  echo "ollama|ollama|$(ago 400)|/opt/ollama|/opt/ollama/compose.yml|ollama|"; } > "$STATE/containers"
reset; out=$(bash "$LR" enforce 2>&1); rc=$?
check "28 days: prod recreated once, exit 0" '[ "$rc" -eq 0 ] && [ "$(wc -l < "$STATE/compose")" -eq 1 ] && [[ "$out" == *"recreated project=portfolio_prod"* ]]'
check "recreate uses the project, its own folder and compose file, no build" \
  'grep -q "pwd=$PROD " "$STATE/compose" && grep -q -- "-p portfolio_prod --project-directory $PROD -f $PROD/docker-compose.yml up -d --force-recreate --no-build" "$STATE/compose"'
check "nginx keeps the deploy's DEPLOY_VERSION" 'grep -q "DEPLOY_VERSION=abc1234 " "$STATE/compose"'
check "dev (2 days) and Ollama (400 days) are left alone" '! grep -q "portfolio_dev\|ollama" "$STATE/compose"'
check "after the recreate every prod container is young" '[ "$(bash "$LR" check >/dev/null 2>&1; echo $?)" -eq 0 ]'
check "ok line counts the recreate" '[[ "$out" == *"ok mode=enforce containers=6 recreated=1"* ]]'

{ stack portfolio_prod "$PROD" 40 abc1234; stack portfolio_dev "$DEV" 35 def5678; } > "$STATE/containers"
reset; out=$(bash "$LR" enforce 2>&1); rc=$?
check "both over the limit: both recreated, the breach is logged, then fixed (exit 0)" \
  '[ "$rc" -eq 0 ] && [ "$(wc -l < "$STATE/compose")" -eq 2 ] && [[ "$out" == *"FAIL name=portfolio_dev-postgres-1 age_days=35"* ]] && grep -q "DEPLOY_VERSION=def5678 " "$STATE/compose"'

{ stack portfolio_prod "$PROD" 0 abc1234; stack portfolio_dev "$DEV" 0 def5678; } > "$STATE/containers"
reset; out=$(LOG_RETENTION_PROJECTS=portfolio_dev RECREATE_AFTER_DAYS=0 bash "$LR" enforce 2>&1); rc=$?
check "RECREATE_AFTER_DAYS=0 on one project (the PR's manual test): recreates just that one, exit 0" \
  '[ "$rc" -eq 0 ] && [ "$(wc -l < "$STATE/compose")" -eq 1 ] && grep -q -- "-p portfolio_dev " "$STATE/compose" && [[ "$out" == *"recreated project=portfolio_dev"* ]]'

{ stack portfolio_prod "$PROD" 28 abc1234; } > "$STATE/containers"
reset; out=$(bash "$LR" enforce --dry-run 2>&1); rc=$?
check "--dry-run: says what it would do, recreates nothing" '[ "$rc" -eq 0 ] && [[ "$out" == *"dry run — would recreate project=portfolio_prod"* ]] && [ ! -s "$STATE/compose" ]'

reset; out=$(FAKE_COMPOSE_FAIL=1 bash "$LR" enforce 2>&1); rc=$?
check "compose up fails → FAIL reason=compose-up-failed, exit 1" '[ "$rc" -eq 1 ] && [[ "$out" == *"FAIL project=portfolio_prod reason=compose-up-failed"* ]] && [[ "$out" == *"[log-retention] FAIL mode=enforce"* ]]'
check "compose output is passed through, prefixed" '[[ "$out" == *"[log-retention]   Error response from daemon: boom"* ]]'

{ stack portfolio_prod "$PROD" 3 abc1234; echo "portfolio_prod-backend-run-1a2b|portfolio_prod|$(ago 29)|$PROD|$PROD/docker-compose.yml|backend||True"; } > "$STATE/containers"
reset; out=$(bash "$LR" enforce 2>&1); rc=$?
check "a leftover one-off container (29 days) never triggers a recreate, exit 0" \
  '[ "$rc" -eq 0 ] && [ ! -s "$STATE/compose" ] && [[ "$out" == *"ok mode=enforce containers=3 recreated=0"* ]]'

{ stack portfolio_prod "$PROD" 3 abc1234; echo "portfolio_prod-backend-run-1a2b|portfolio_prod|$(ago 50)|$PROD|$PROD/docker-compose.yml|backend||True"; } > "$STATE/containers"
reset; out=$(bash "$LR" enforce 2>&1); rc=$?
check "a one-off over the limit: FAIL with the docker rm fix, exit 1, still no recreate" \
  '[ "$rc" -eq 1 ] && [ ! -s "$STATE/compose" ] && [[ "$out" == *"FAIL name=portfolio_prod-backend-run-1a2b reason=old-one-off age_days=50"*"docker rm portfolio_prod-backend-run-1a2b"* ]]'

{ stack portfolio_prod "$PROD" 28 abc1234; echo "portfolio_prod-backend-run-1a2b|portfolio_prod|$(ago 5)|$PROD|$PROD/docker-compose.yml|backend||True"; } > "$STATE/containers"
reset; out=$(bash "$LR" enforce 2>&1); rc=$?
check "a young one-off left by a recreate is not called still-old" '[ "$rc" -eq 0 ] && [[ "$out" == *"recreated project=portfolio_prod"* ]]'

echo "── .env loaded the deploy's way, config unchanged since the deploy (review I1)"
{ stack portfolio_prod "$PROD" 28 abc1234; } > "$STATE/containers"
reset; out=$(bash "$LR" enforce 2>&1); rc=$?
check "compose sees .env values verbatim (\$ and \" #\" kept), as deploy.sh's load_env exports them" \
  '[ "$rc" -eq 0 ] && grep -qF "DB_PASSWORD=ab\$cd #x " "$STATE/compose-config" && grep -qF "DB_PASSWORD=ab\$cd #x " "$STATE/compose"'
check "load_env is reused from deploy-lib-env.sh, not copied" \
  'grep -q "deploy-lib-env.sh" "$LR" && ! grep -q "BASH_REMATCH" "$LR"'
check "the config hash is checked before the recreate, with the same DEPLOY_VERSION" \
  'grep -q "DEPLOY_VERSION=abc1234" "$STATE/compose-config" && [ "$(grep -n "config --hash" "$STATE/calls" | head -1 | cut -d: -f1)" -lt "$(grep -n " up -d" "$STATE/calls" | head -1 | cut -d: -f1)" ]'
check "no secret on a command line (values only in the environment)" '! grep -q "ab\$cd" "$STATE/calls"'

reset; { stack portfolio_prod "$PROD" 28 abc1234; } > "$STATE/containers"; echo "new-hash" > "$STATE/hash.backend"
out=$(bash "$LR" enforce 2>&1); rc=$?
check ".env or compose changed since the deploy (hash differs): FAIL config changed since last deploy, exit 1, nothing recreated" \
  '[ "$rc" -eq 1 ] && [[ "$out" == *"FAIL project=portfolio_prod reason=config-changed-since-deploy service=backend"*"config changed since last deploy"* ]] && [ ! -s "$STATE/compose" ]'
{ stack portfolio_prod "$PROD" 28 abc1234; } > "$STATE/containers"; reset; echo "new-hash" > "$STATE/hash.nginx"; out=$(bash "$LR" enforce --dry-run 2>&1); rc=$?
check "the dry run reports a changed config too" '[ "$rc" -eq 1 ] && [[ "$out" == *"config-changed-since-deploy service=nginx"* ]]'

{ stack portfolio_prod "$PROD" 28 abc1234; } > "$STATE/containers"; reset; mv "$PROD/.env" "$PROD/.env.away"; out=$(bash "$LR" enforce 2>&1); rc=$?; mv "$PROD/.env.away" "$PROD/.env"
check "no .env in the compose folder: FAIL reason=env-missing, nothing recreated" '[ "$rc" -eq 1 ] && [[ "$out" == *"reason=env-missing"* ]] && [ ! -s "$STATE/compose" ]'

echo "── the stack is healthy after a recreate (review M2)"
{ stack portfolio_prod "$PROD" 28 abc1234; } > "$STATE/containers"; reset; out=$(FAKE_UNHEALTHY=1 bash "$LR" enforce 2>&1); rc=$?
check "backend unhealthy after the recreate: FAIL reason=unhealthy-after-recreate, exit 1" \
  '[ "$rc" -eq 1 ] && [[ "$out" == *"FAIL project=portfolio_prod reason=unhealthy-after-recreate"*"portfolio_prod-backend-1:running/unhealthy"* ]] && [[ "$out" != *"recreated project=portfolio_prod — its logs"* ]]'
{ stack portfolio_prod "$PROD" 28 abc1234; } > "$STATE/containers"; reset; out=$(FAKE_NGINX_EXITED=1 bash "$LR" enforce 2>&1); rc=$?
check "nginx exited after the recreate: FAIL, exit 1" \
  '[ "$rc" -eq 1 ] && [[ "$out" == *"unhealthy-after-recreate"*"portfolio_prod-nginx-1:exited"* ]]'
{ stack portfolio_prod "$PROD" 28 abc1234; } > "$STATE/containers"; reset; echo "running|starting" > "$STATE/state.portfolio_prod-backend-1"
out=$(bash -c 'sleep 1; echo "running|healthy" > "$STATE/state.portfolio_prod-backend-1"' & LOG_RETENTION_WAIT=10 LOG_RETENTION_POLL=1 bash "$LR" enforce 2>&1); rc=$?
check "a backend still starting is waited for (bounded), then ok" '[ "$rc" -eq 0 ] && [[ "$out" == *"healthy project=portfolio_prod"* ]]' 

{ stack portfolio_prod "$PROD" 28 abc1234; } > "$STATE/containers"
rm "$PROD/docker-compose.yml"
reset; out=$(bash "$LR" enforce 2>&1); rc=$?
touch "$PROD/docker-compose.yml"
check "compose file gone → FAIL reason=compose-file-missing, nothing run" '[ "$rc" -eq 1 ] && [[ "$out" == *"reason=compose-file-missing"* ]] && [ ! -s "$STATE/compose" ]'

echo "ollama|portfolio_prod|$(ago 90)|/opt/ollama|/opt/ollama/compose.yml|ollama|" > "$STATE/containers"
reset; out=$(bash "$LR" enforce 2>&1); rc=$?
check "a container labelled portfolio_prod but not named like it is skipped, never recreated" \
  '[ "$rc" -eq 0 ] && [[ "$out" == *"WARN skipped name=ollama"* ]] && [ ! -s "$STATE/compose" ]'

reset; out=$(FAKE_PS_FAIL=1 bash "$LR" enforce 2>&1); rc=$?
check "Docker unreachable → FAIL reason=docker-unreachable, exit 1" '[ "$rc" -eq 1 ] && [[ "$out" == *"reason=docker-unreachable"* ]]'

out=$(RECREATE_AFTER_DAYS=30 bash "$LR" check 2>&1); rc=$?
check "RECREATE_AFTER_DAYS not below LOG_MAX_DAYS → refused (exit 2)" '[ "$rc" -eq 2 ] && [[ "$out" == *"reason=bad-setting"* ]]'
out=$(LOG_MAX_DAYS=x bash "$LR" check 2>&1); rc=$?
check "a non-number setting → refused (exit 2)" '[ "$rc" -eq 2 ]'
bash "$LR" >/dev/null 2>&1; rc=$?
check "no mode → usage, exit 64" '[ "$rc" -eq 64 ]'

echo "── rotate-ops-logs.sh runs it nightly"
RO="$ROOT/scripts/ops/rotate-ops-logs.sh"
RSF="$HOME/logs/log-rotate-status.json"
json() { python3 -c "import json,sys; d=json.load(open('$1')); print(eval(sys.argv[1]))" "$2"; }
{ stack portfolio_prod "$PROD" 3 abc1234; } > "$STATE/containers"
out=$(bash "$RO" 2>&1); rc=$?
check "young containers: rotate run ok, with the [log-retention] ok line" \
  '[ "$rc" -eq 0 ] && [ "$(json "$RSF" "d[\"result\"]")" = ok ] && [[ "$out" == *"[log-retention] ok mode=enforce"* ]]'
out=$(FAKE_PS_FAIL=1 bash "$RO" 2>&1); rc=$?
check "a retention failure fails the rotate run and its status file (Stats page row)" \
  '[ "$rc" -eq 1 ] && [ "$(json "$RSF" "d[\"result\"], d[\"exit_code\"]")" = "('"'"'failed'"'"', 1)" ]'

echo "── deploy-failure log captures carry no IP address (review M9)"
# Source the real deploy library quietly, as the other deploy tests do
mask_out=$( (export LOG_FILE="$WORK/deploy.log"; . "$ROOT/scripts/deploy/deploy-lib.sh" >/dev/null 2>&1
  printf '%s\n' 'nginx-1  | 203.0.113.7 - - [26/Dec/2026:19:56:24 +0000] "GET /search/?q=x HTTP/1.1" 200 512 "https://ref.example/" "Mozilla"' \
                'backend-1  | {"remoteAddress":"::ffff:198.51.100.23","msg":"request completed"}' \
                'backend-1  | {"remoteAddress":"2001:db8:85a3:0:0:8a2e:370:7334"}' \
                'backend-1  | {"remoteAddress":"2001:db8::1"} at 03:17:00 v1.2.3' | mask_ips) 2>&1)
check "mask_ips removes IPv4, IPv4-mapped and IPv6 addresses" \
  '! grep -qE "203\.0\.113\.7|198\.51\.100\.23|2001:db8" <<< "$mask_out" && [ "$(grep -o "\[ip\]" <<< "$mask_out" | wc -l)" -eq 4 ]'
check "mask_ips keeps times, versions and the rest of the line" \
  'grep -q "19:56:24" <<< "$mask_out" && grep -q "03:17:00 v1.2.3" <<< "$mask_out" && grep -q "GET /search/?q=x" <<< "$mask_out"'
check "every container log capture in the deploy scripts goes through mask_ips" \
  '[ "$(grep -hE "dc logs --tail" "$ROOT"/scripts/deploy/deploy-lib-*.sh | grep -v dfail | grep -c .)" -gt 0 ] && ! grep -hE "dc logs --tail" "$ROOT"/scripts/deploy/deploy-lib-*.sh | grep -v dfail | grep -v "| mask_ips |" | grep -q .'

echo "── keeping /privacy/ true"
check "/privacy/ states the same server log limit as LOG_MAX_DAYS's default (30 days)" \
  'grep -q "LOG_MAX_DAYS:-30" "$LR" && awk "/id=\"privacy-server-logs\"/,/<\/li>/" "$ROOT/privacy/index.html" | grep -q "Kept for up to 30 days"'
check "every service in docker-compose.yml keeps the shared size cap (logging: *logging)" \
  '[ "$(grep -c "^    logging: \*logging" "$ROOT/docker-compose.yml")" -eq 3 ] && grep -q "max-size: \"20m\"" "$ROOT/docker-compose.yml"'

echo
test_summary
