#!/usr/bin/env bash
# test-ollama-container-safety.sh — containers outside the site survive
# rollbacks, and Ollama is kept running (#650, #651).
#
# Sources the real deploy-lib.sh with `docker` and `curl` replaced by stubs
# that keep a fake container list in a temp folder, then checks:
#   - rollback level 3 removes only the dev Compose project's containers and
#     images; a stopped container outside the project (ollama) survives (#650)
#   - ensure_ollama: missing → recreated with the exact flags, never pulled;
#     stopped → started; running → ok; LAN binding → WARN; GPU error →
#     failed reason=gpu; OLLAMA_ENSURE=0 → skipped; every path returns 0 (#651)
#   - scripts/ops/container-check.sh (server-update.ps1's post-update check)
#   - the shared Ollama settings match the docs and migration-restore.sh
#
# Usage:  bash scripts/tests/test-ollama-container-safety.sh
# Needs:  bash. No Docker, no network, no server.

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
LIB_DIR="$ROOT/scripts/deploy"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

PASS=0; FAIL=0
pass() { PASS=$((PASS+1)); echo "  ✅ $1"; }
fail() { FAIL=$((FAIL+1)); echo "  ❌ $1"; }
check() { if eval "$2"; then pass "$1"; else fail "$1"; fi; }

# ── Stub docker: containers live in $STATE/containers as
#    name|project|state|bindings|error   (bindings: space-separated host IPs)
STATE="$WORK/state"; mkdir -p "$STATE" "$WORK/bin"
CALLS="$WORK/docker-calls.log"; ALLCALLS="$WORK/all-docker-calls.log"
cat > "$WORK/bin/docker" <<'STUB'
#!/usr/bin/env bash
echo "docker $*" >> "$CALLS"; echo "docker $*" >> "$ALLCALLS"
db="$STATE/containers"; touch "$db"
row() { grep "^$1|" "$db"; }
setstate() { awk -F'|' -v OFS='|' -v n="$1" -v s="$2" -v e="${3:-}" '$1==n{$3=s;$5=e}1' "$db" > "$db.tmp" && mv "$db.tmp" "$db"; }
case "$1" in
  compose)
    # docker compose -f <file> <cmd>… ; project from COMPOSE_PROJECT_NAME
    shift; [ "$1" = "-f" ] && shift 2
    case "$1" in
      down) awk -F'|' -v p="$COMPOSE_PROJECT_NAME" '$2!=p' "$db" > "$db.tmp" && mv "$db.tmp" "$db" ;;
      up)   echo "${COMPOSE_PROJECT_NAME}-backend-1|${COMPOSE_PROJECT_NAME}|running||" >> "$db" ;;
    esac ;;
  ps)
    # docker ps -a [--filter label=com.docker.compose.project=X] [--format …] | -aq
    proj=""; for a in "$@"; do case "$a" in label=com.docker.compose.project=*) proj="${a#*=}"; proj="${proj#*=}";; esac; done
    [ -n "${FAKE_PS_FAIL:-}" ] && { echo "Cannot connect to the Docker daemon" >&2; exit 1; }
    # FAKE_VANISH: listed by `ps`, gone by the time it is inspected
    if [ "$2" = "-aq" ]; then cut -d'|' -f1 "$db"; [ -n "${FAKE_VANISH:-}" ] && echo "$FAKE_VANISH"; exit 0; fi
    if [ -n "$proj" ]; then awk -F'|' -v p="$proj" '$2==p{print $1}' "$db"; else cut -d'|' -f1 "$db"; fi ;;
  system|container)
    # what the old level 3 did: every stopped container on the host goes
    [ "$2" = "prune" ] && { awk -F'|' '$3=="running"' "$db" > "$db.tmp" && mv "$db.tmp" "$db"; } ;;
  image)
    case "$2" in
      ls) for a in "$@"; do case "$a" in label=com.docker.compose.project=*) echo "${a##*=}-backend:latest@sha256abc";; esac; done ;;
      prune) echo "Total reclaimed space: 0B" ;;
      inspect) [ -f "$STATE/image-present" ] || { echo "Error: No such image" >&2; exit 1; } ;;
    esac ;;
  inspect)
    # docker inspect [--type container] --format <tmpl> <name…>
    fmt=""; names=()
    while [ $# -gt 1 ]; do shift; case "$1" in --type) shift ;; --format) shift; fmt="$1" ;; *) names+=("$1") ;; esac; done
    for n in "${names[@]}"; do
      r=$(row "$n") || { echo "Error: No such container: $n" >&2; exit 1; }
      IFS='|' read -r name proj st binds err pol <<< "$r"
      case "$fmt" in
        *RestartPolicy*) echo "/$name|${pol:-always}|$st|$err" ;;
        *State.Status*)  echo "$st" ;;
        *State.Error*)   echo "$err" ;;
        *PortBindings*)  for ip in $binds; do [ "$ip" = "-" ] && ip=""; printf '[%s] ' "$ip"; done; echo ;;
      esac
    done ;;
  start)
    if [ -f "$STATE/start-fails" ]; then
      msg=$(cat "$STATE/start-fails"); setstate "$2" exited "$msg"; echo "Error response from daemon: $msg" >&2; exit 1
    fi
    setstate "$2" running ;;
  run)
    echo "$*" > "$STATE/last-run"
    if [ -f "$STATE/run-fails" ]; then echo "docker: Error response from daemon: $(cat "$STATE/run-fails")" >&2; exit 125; fi
    echo "ollama||running|127.0.0.1 172.17.0.1|" >> "$db"; echo "c0ffee" ;;
  pull) echo "PULL CALLED" >&2; exit 1 ;;
esac
exit 0
STUB
cat > "$WORK/bin/curl" <<'STUB'
#!/usr/bin/env bash
[ -f "$STATE/api-down" ] && exit 7
echo '{"version":"0.31.2"}'
STUB
chmod +x "$WORK/bin/docker" "$WORK/bin/curl"
export PATH="$WORK/bin:$PATH" STATE CALLS ALLCALLS

# ── Load the real library, then quiet the output helpers
export LOG_FILE="$WORK/deploy.log"; : > "$LOG_FILE"
# shellcheck source=/dev/null
. "$LIB_DIR/deploy-lib.sh"
set +e
OUT="$WORK/out.log"
dstatus() { echo "[deploy:$1] ${*:2}" >> "$OUT"; }
dwarn() { echo "WARN: $*" >> "$OUT"; }
dfail() { echo "FAIL: $*" >> "$OUT"; }
dinfo() { :; }; dok() { :; }
COMPOSE_FILE="$WORK/docker-compose.yml"; HEALTH_URL="https://localhost:3001/api/health"
OLLAMA_API_WAIT=0; OLLAMA_API_TRIES=2

reset() { : > "$CALLS"; : > "$OUT"; rm -f "$STATE"/*; touch "$STATE/containers"; }
add() { echo "$1" >> "$STATE/containers"; }
has_container() { grep -q "^$1|" "$STATE/containers"; }
out_has() { grep -qF -- "$1" "$OUT"; }

echo "── Rollback level 3 touches only the dev Compose project (#650)"

reset
add "portfolio_dev-backend-1|portfolio_dev|exited||"
add "portfolio_dev-nginx-1|portfolio_dev|exited||"
add "portfolio_prod-backend-1|portfolio_prod|running||"
add "ollama||exited|127.0.0.1 172.17.0.1|nvidia-persistenced/socket: no such file"
add "scratch-test||exited||"
DEPLOY_ENV=dev COMPOSE_PROJECT_NAME=portfolio_dev; export COMPOSE_PROJECT_NAME
_poll_health() { [ -f "$STATE/healthy-after-prune" ] && grep -q "image prune" "$CALLS"; }
touch "$STATE/healthy-after-prune"
_check_rollback_health >/dev/null; rc=$?
check "recovers at level 3 (rc 0)" '[ "$rc" -eq 0 ] && out_has "status=ok level=3"'
check "stopped ollama container outside the project survives" 'has_container ollama'
check "other stopped container outside the project survives" 'has_container scratch-test'
check "prod project's container survives" 'has_container portfolio_prod-backend-1'
check "never runs docker system prune / container prune" '! grep -qE "docker (system|container) prune" "$CALLS"'
check "every prune is filtered to the project label" '! grep "prune" "$CALLS" | grep -vq "label=com.docker.compose.project=portfolio_dev"'
check "image prune is scoped: image prune -a -f --filter label=…=portfolio_dev" 'grep -qx "docker image prune -a -f --filter label=com.docker.compose.project=portfolio_dev" "$CALLS"'
check "logs what it removes: removing=<project containers>" 'out_has "[deploy:rollback-prune] project=portfolio_dev removing=portfolio_dev-backend-1 "'
check "  and no container outside the project is listed" '! grep "rollback-prune" "$OUT" | grep -qE "ollama|scratch-test|portfolio_prod"'
check "  and the project images it removes" 'grep "rollback-prune" "$OUT" | grep -q "images=portfolio_dev-backend:latest"'

# No project name: never prune unfiltered
reset
add "ollama||exited||"
COMPOSE_PROJECT_NAME=""
_rollback_prune_project
check "no COMPOSE_PROJECT_NAME → status=skipped, nothing pruned" 'out_has "status=skipped reason=no-compose-project" && ! grep -q prune "$CALLS" && has_container ollama'

# Called directly: lists every project container, stopped ones included
reset
add "portfolio_dev-backend-1|portfolio_dev|exited||"
add "portfolio_dev-nginx-1|portfolio_dev|exited||"
add "ollama||exited||"
COMPOSE_PROJECT_NAME=portfolio_dev
_rollback_prune_project >/dev/null
check "removing= lists all the project's containers, stopped ones too, and they are gone" 'out_has "removing=portfolio_dev-backend-1,portfolio_dev-nginx-1 " && ! has_container portfolio_dev-nginx-1 && has_container ollama'

# Prod stops at level 2
reset
add "ollama||exited||"
DEPLOY_ENV=prod COMPOSE_PROJECT_NAME=portfolio_prod
_poll_health() { return 1; }
_check_rollback_health >/dev/null
check "prod never reaches level 3 (no prune at all)" '! grep -q prune "$CALLS" && out_has "level=manual"'

# The old command really would have deleted it (proves the stub is meaningful)
reset
add "ollama||exited||"
docker system prune -f >/dev/null
check "control: the old 'docker system prune -f' deletes the stopped ollama container" '! has_container ollama'

echo "── ensure_ollama (#651)"
DEPLOY_ENV=dev COMPOSE_PROJECT_NAME=portfolio_dev

EXPECTED_RUN="run --pull never -d --name ollama --restart always --gpus all -p 127.0.0.1:11434:11434 -p 172.17.0.1:11434:11434 -v ollama:/root/.ollama ollama/ollama:0.31.2"

reset; touch "$STATE/image-present"
ensure_ollama; rc=$?
check "missing → recreated with the exact flags and --pull never" '[ "$(cat "$STATE/last-run")" = "$EXPECTED_RUN" ]'
check "  status=recreated version=0.31.2, returns 0" '[ "$rc" -eq 0 ] && out_has "[deploy:ollama] status=recreated version=0.31.2"'

reset
ensure_ollama; rc=$?
check "missing + pinned image not on host → failed reason=image-missing, no run, no pull" '[ "$rc" -eq 0 ] && out_has "status=failed reason=image-missing" && ! grep -qE "docker (run|pull)" "$CALLS"'
check "  prints the fix (docker pull <pinned> && docker run …)" 'out_has "Fix: docker pull ollama/ollama:0.31.2 && docker run -d --name ollama"'

reset; touch "$STATE/image-present"; echo 'could not select device driver "" with capabilities: [[gpu]]' > "$STATE/run-fails"
ensure_ollama; rc=$?
check "missing, run fails with a GPU error → failed reason=gpu, returns 0" '[ "$rc" -eq 0 ] && out_has "status=failed reason=gpu action=run"'

reset; add "ollama||exited|127.0.0.1 172.17.0.1|"
ensure_ollama; rc=$?
check "stopped → docker start ollama" 'grep -qx "docker start ollama" "$CALLS"'
check "  status=started version=0.31.2, returns 0" '[ "$rc" -eq 0 ] && out_has "[deploy:ollama] status=started version=0.31.2"'
check "  never recreates or removes it" '! grep -qE "docker (run|rm)" "$CALLS"'

reset; add "ollama||exited|127.0.0.1 172.17.0.1|"
echo "OCI runtime create failed: error running prestart hook #0: /run/nvidia-persistenced/socket: no such file or directory" > "$STATE/start-fails"
ensure_ollama; rc=$?
check "start fails with the GPU error → failed reason=gpu, returns 0" '[ "$rc" -eq 0 ] && out_has "status=failed reason=gpu action=start"'
check "  says a reboot is needed and shows the last .State.Error" 'out_has "reboot needed for GPU containers" && out_has "nvidia-persistenced/socket"'

reset; add "ollama||exited|127.0.0.1 172.17.0.1|"; echo "port is already allocated" > "$STATE/start-fails"
ensure_ollama; rc=$?
check "start fails for another reason → failed reason=start-failed, returns 0" '[ "$rc" -eq 0 ] && out_has "status=failed reason=start-failed"'

reset; add "ollama||running|127.0.0.1 172.17.0.1|"
ensure_ollama; rc=$?
check "running → status=ok version=0.31.2, nothing started" '[ "$rc" -eq 0 ] && out_has "[deploy:ollama] status=ok version=0.31.2" && ! grep -qE "docker (start|run)" "$CALLS"'
check "  correct bindings → no binding warning" '! out_has "ollama-bindings"'

reset; add "ollama||running|-|"
ensure_ollama; rc=$?
check "running on all interfaces (-p 11434:11434) → WARN with the recreate command" '[ "$rc" -eq 0 ] && out_has "[deploy:ollama-bindings] status=warn" && out_has "docker rm -f ollama && docker run -d --name ollama --restart always --gpus all -p 127.0.0.1:11434:11434 -p 172.17.0.1:11434:11434"'
check "  never recreates it on its own" '! grep -qE "docker (rm|run)" "$CALLS"'

reset; add "ollama||running|127.0.0.1 192.168.1.50|"
ensure_ollama
check "running with a LAN address binding → WARN names it" 'out_has "bad=192.168.1.50"'

reset; add "ollama||running|127.0.0.1 172.17.0.1|"; touch "$STATE/api-down"
ensure_ollama; rc=$?
check "running but /api/version doesn't answer → failed reason=api-unreachable, returns 0" '[ "$rc" -eq 0 ] && out_has "status=failed reason=api-unreachable"'

reset; add "ollama||restarting|127.0.0.1 172.17.0.1|crash"
ensure_ollama; rc=$?
check "restarting (crash loop) → failed reason=state-restarting, not touched" '[ "$rc" -eq 0 ] && out_has "reason=state-restarting" && ! grep -qE "docker (start|run|rm|stop)" "$CALLS"'

reset; add "ollama||exited||"
OLLAMA_ENSURE=0 ensure_ollama; rc=$?
check "OLLAMA_ENSURE=0 → status=skipped, no docker calls" '[ "$rc" -eq 0 ] && out_has "status=skipped reason=disabled" && [ ! -s "$CALLS" ]'

check "no ensure_ollama path ever pulls an image" '! grep -q "^docker pull" "$ALLCALLS" && ! grep "^docker run" "$ALLCALLS" | grep -vq -- "--pull never"'
check "deploy.sh calls ensure_ollama after compose up, never fatal (|| true)" '[ "$(grep -c "^ *ensure_ollama || true" "$LIB_DIR/deploy.sh")" -eq 2 ]'

echo "── container-check.sh (server-update.ps1, #651)"
CC="$ROOT/scripts/ops/container-check.sh"

reset
add "portfolio_prod-backend-1|portfolio_prod|running|||always"
add "ollama||running|||always"
add "oneoff||exited|||no"
out=$(CONTAINER_CHECK_WAIT=0 bash "$CC" containers); rc=$?
check "all always/unless-stopped containers running → exit 0, ok line" '[ "$rc" -eq 0 ] && [[ "$out" == *"container-check ok containers=2"* ]]'

reset
add "portfolio_prod-backend-1|portfolio_prod|running|||always"
add "ollama||exited||OCI runtime create failed: /run/nvidia-persistenced/socket: no such file or directory|always"
add "watcher||exited||boom|unless-stopped"
add "oneoff||exited|||no"
out=$(CONTAINER_CHECK_WAIT=0 bash "$CC" containers); rc=$?
check "a stopped always container → exit 1 with FAIL name/state/error" '[ "$rc" -eq 1 ] && [[ "$out" == *"container-check FAIL name=ollama state=exited policy=always error=OCI runtime create failed: /run/nvidia-persistenced/socket"* ]]'
check "  unless-stopped containers are checked too" '[[ "$out" == *"FAIL name=watcher state=exited policy=unless-stopped"* ]]'
check "  restart policy 'no' is ignored" '[[ "$out" != *"oneoff"* ]]'
check "  GPU error → reboot hint" '[[ "$out" == *"reboot needed for GPU containers"* ]]'
check "  never starts anything" '! grep -qE "docker (start|run|rm|restart)" "$CALLS"'

# A container removed between `docker ps` and `docker inspect` (#658 review)
reset
add "portfolio_prod-backend-1|portfolio_prod|running|||always"
add "ollama||running|||always"
out=$(FAKE_VANISH=gone-in-between CONTAINER_CHECK_WAIT=0 bash "$CC" containers); rc=$?
check "a container vanishing between ps and inspect is skipped → exit 0, not docker-unreachable" '[ "$rc" -eq 0 ] && [[ "$out" == *"container-check ok containers=2"* && "$out" != *"docker-unreachable"* ]]'
add "watcher||exited||boom|always"
out=$(FAKE_VANISH=gone-in-between CONTAINER_CHECK_WAIT=0 bash "$CC" containers); rc=$?
check "  and a real stopped container is still reported alongside it" '[ "$rc" -eq 1 ] && [[ "$out" == *"FAIL name=watcher"* && "$out" != *"gone-in-between"* ]]'
out=$(FAKE_PS_FAIL=1 CONTAINER_CHECK_WAIT=0 bash "$CC" containers); rc=$?
check "docker ps failing → exit 1, reason=docker-unreachable" '[ "$rc" -eq 1 ] && [[ "$out" == *"container-check FAIL reason=docker-unreachable"* ]]'

NV="$WORK/nv"; mkdir -p "$NV"
echo "NVRM version: NVIDIA UNIX x86_64 Kernel Module  580.173  Mon Nov 10 2026" > "$NV/proc"
cat > "$WORK/bin/modinfo" <<'STUB'
#!/usr/bin/env bash
echo "${FAKE_MODINFO:-580.196.07}"
STUB
cat > "$WORK/bin/nvidia-smi" <<'STUB'
#!/usr/bin/env bash
echo "${FAKE_SMI:-580.196.07}"
STUB
chmod +x "$WORK/bin/modinfo" "$WORK/bin/nvidia-smi"
python3 -c 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1])' "$NV/socket" 2>/dev/null || true

out=$(NVIDIA_PROC_VERSION="$NV/proc" NVIDIA_SOCKET="$NV/socket" FAKE_SMI="Failed to initialize NVML: Driver/library version mismatch" bash "$CC" nvidia); rc=$?
check "loaded module 580.173 != installed 580.196.07 → exit 2, REBOOT NEEDED" '[ "$rc" -eq 2 ] && [[ "$out" == *"REBOOT NEEDED for GPU containers"* && "$out" == *"loaded module 580.173 != installed 580.196.07"* ]]'
echo "NVRM version: NVIDIA UNIX x86_64 Kernel Module  580.196.07  Wed Oct  7 2026" > "$NV/proc"
# systemctl stub for nvidia-persistenced: FAKE_PD_ENABLED / FAKE_PD_ACTIVE
cat > "$WORK/bin/systemctl" <<'STUB'
#!/usr/bin/env bash
case "$1" in
  is-enabled) echo "${FAKE_PD_ENABLED:-not-found}"; [ "${FAKE_PD_ENABLED:-}" = enabled ] ;;
  is-active)  echo "${FAKE_PD_ACTIVE:-inactive}"; [ "${FAKE_PD_ACTIVE:-}" = active ] ;;
esac
STUB
chmod +x "$WORK/bin/systemctl"
nv_socket_missing() { NVIDIA_PROC_VERSION="$NV/proc" NVIDIA_SOCKET="$NV/no-socket" bash "$CC" nvidia; }

out=$(FAKE_PD_ENABLED=enabled FAKE_PD_ACTIVE=inactive nv_socket_missing); rc=$?
check "socket missing, service enabled (not running) → exit 2" '[ "$rc" -eq 2 ] && [[ "$out" == *"no-socket missing (nvidia-persistenced enabled=enabled active=inactive)"* ]]'
out=$(FAKE_PD_ENABLED=static FAKE_PD_ACTIVE=failed nv_socket_missing); rc=$?
check "socket missing, service static + failed (the 2026-12-18 case) → exit 2" '[ "$rc" -eq 2 ]'
out=$(FAKE_PD_ENABLED=disabled FAKE_PD_ACTIVE=inactive nv_socket_missing); rc=$?
check "socket missing, service disabled → exit 0 (no reboot), note logged" '[ "$rc" -eq 0 ] && [[ "$out" == *"not expected, no reboot"* && "$out" == *"nvidia-check ok"* ]]'
out=$(FAKE_PD_ENABLED=masked FAKE_PD_ACTIVE=inactive nv_socket_missing); rc=$?
check "socket missing, service masked → exit 0 (no reboot)" '[ "$rc" -eq 0 ] && [[ "$out" == *"enabled=masked"* ]]'
out=$(nv_socket_missing); rc=$?
check "socket missing, no nvidia-persistenced unit → exit 0 (no reboot)" '[ "$rc" -eq 0 ]'
out=$(FAKE_PD_ENABLED=disabled FAKE_PD_ACTIVE=inactive NVIDIA_UPGRADED=1 nv_socket_missing); rc=$?
check "socket missing, service disabled, but NVIDIA upgraded this run → exit 2" '[ "$rc" -eq 2 ] && [[ "$out" == *"nvidia packages upgraded in this run"* ]]'
out=$(FAKE_PD_ENABLED=masked NVIDIA_UPGRADED=1 nv_socket_missing); rc=$?
check "socket missing, service masked, NVIDIA upgraded → exit 0 (a reboot can't bring a masked socket)" '[ "$rc" -eq 0 ]'
if [ -S "$NV/socket" ]; then
  out=$(NVIDIA_PROC_VERSION="$NV/proc" NVIDIA_SOCKET="$NV/socket" bash "$CC" nvidia); rc=$?
  check "versions match and socket present → exit 0" '[ "$rc" -eq 0 ] && [[ "$out" == *"nvidia-check ok loaded=580.196.07 installed=580.196.07"* ]]'
fi
# A PATH with no nvidia-smi or modinfo, even on a host that has them
mkdir -p "$WORK/minbin"; for t in grep head; do ln -sf "$(command -v $t)" "$WORK/minbin/$t"; done
out=$(PATH="$WORK/minbin" NVIDIA_PROC_VERSION="$NV/none" "$BASH" "$CC" nvidia); rc=$?
check "host without an NVIDIA driver → exit 0, skipped" '[ "$rc" -eq 0 ] && [[ "$out" == *"nvidia-check skipped reason=no-nvidia-driver"* ]]'

echo "── One set of Ollama settings (#650, #651)"
# shellcheck source=/dev/null
. "$ROOT/scripts/config/ollama.sh"
check "ollama_run_command is the safe command (loopback + docker0, pinned image)" '[ "$(ollama_run_command)" = "docker run -d --name ollama --restart always --gpus all -p 127.0.0.1:11434:11434 -p 172.17.0.1:11434:11434 -v ollama:/root/.ollama $OLLAMA_IMAGE" ]'
check "docs/INFRASTRUCTURE.md shows the same bindings and pinned image" 'grep -qF -- "-p 127.0.0.1:11434:11434 -p 172.17.0.1:11434:11434" "$ROOT/docs/INFRASTRUCTURE.md" && grep -qF "$OLLAMA_IMAGE" "$ROOT/docs/INFRASTRUCTURE.md"'
check "no doc or script publishes Ollama on all interfaces (-p 11434:11434)" '! grep -rqE -- "-p 11434:11434" "$ROOT/docs/INFRASTRUCTURE.md" "$ROOT/docs/RUNBOOK.md" "$ROOT/scripts/ops" "$ROOT/scripts/deploy"'
check "migration-restore.sh uses the shared settings" 'grep -q "config/ollama.sh" "$ROOT/scripts/ops/migration-restore.sh" && grep -q "ollama_run_args" "$ROOT/scripts/ops/migration-restore.sh"'
check "no deploy script runs docker system prune any more" '! grep -rqE "^[^#]*docker (system|container) prune" "$ROOT/scripts/deploy"'

echo
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
