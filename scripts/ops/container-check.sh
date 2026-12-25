#!/usr/bin/env bash
# container-check.sh — after an OS update, check that containers meant to stay
# up came back, and whether the NVIDIA driver needs a reboot (#651).
#
# server-update.ps1 copies this to the server and runs it after the upgrade,
# and again after a reboot. It can also be run by hand on the server.
#
# On 2026-12-18 an `apt upgrade` updated the NVIDIA driver and restarted Docker.
# The site came back, but `ollama` failed ("/run/nvidia-persistenced/socket: no
# such file or directory") and nobody noticed for 6 days.
#
# Usage:
#   bash container-check.sh containers   # exit 1 if any always/unless-stopped container isn't running
#   bash container-check.sh status-file  # write ~/logs/containers-status.json for the admin
#                                        # Stats page (#606); exit 1 if any isn't running and healthy
#   bash container-check.sh --install-cron  # run status-file every 5 minutes (idempotent)
#   bash container-check.sh nvidia       # exit 2 if GPU containers need a reboot, else 0
#                                        # (a missing persistenced socket counts only if
#                                        # the service is enabled/active or nvidia was upgraded)
#
# Settings (env):
#   CONTAINER_CHECK_WAIT  seconds to wait for containers still starting (default 60)
#   NVIDIA_UPGRADED=1     nvidia-* packages were upgraded in this run (adds context to the hint)
#   NVIDIA_PROC_VERSION   file with the loaded module's version (default /proc/driver/nvidia/version)
#   NVIDIA_SOCKET         persistenced socket (default /run/nvidia-persistenced/socket)
#   CONTAINER_STATUS_FILE status-file output (default ~/logs/containers-status.json)
#
# Read-only: never starts, stops or removes anything; never needs sudo.
# (status-file writes only its own status file; --install-cron edits only the
# user's crontab.)

set -uo pipefail

_log() { echo "[server-update] $*"; }

# _restart_policy_containers — "name|policy|state|error" for every container
# whose restart policy is always or unless-stopped.
# Only `docker ps` failing means Docker is unreachable (return 1). Each
# container is inspected on its own, so one removed between `ps` and
# `inspect` is skipped instead of failing the whole check.
_restart_policy_containers() {
  local ids id line
  ids=$(docker ps -aq 2>/dev/null) || return 1
  for id in $ids; do
    line=$(docker inspect --format '{{.Name}}|{{.HostConfig.RestartPolicy.Name}}|{{.State.Status}}|{{.State.Error}}' "$id" 2>/dev/null) || continue
    line="${line#/}"
    case "$(cut -d'|' -f2 <<< "$line")" in
      always|unless-stopped) printf '%s\n' "$line" ;;
    esac
  done
  return 0
}

check_containers() {
  local wait="${CONTAINER_CHECK_WAIT:-60}" waited=0 list bad
  if ! command -v docker >/dev/null 2>&1; then
    _log "container-check FAIL reason=docker-not-found"
    return 1
  fi
  while :; do
    if ! list=$(_restart_policy_containers); then
      _log "container-check FAIL reason=docker-unreachable (is the Docker daemon running? sudo systemctl status docker)"
      return 1
    fi
    bad=$(awk -F'|' '$3 != "running"' <<< "$list" | grep -v '^$' || true)
    # Stop waiting when everything runs, or nothing is still on its way up
    # (restarting / created); exited or dead containers won't fix themselves.
    if [ -z "$bad" ] || ! awk -F'|' '$3 == "restarting" || $3 == "created"' <<< "$bad" | grep -q .; then
      break
    fi
    [ "$waited" -ge "$wait" ] && break
    sleep 5; waited=$((waited + 5))
  done

  local total running
  total=$(grep -c . <<< "$list" || true)
  if [ -z "$bad" ]; then
    _log "container-check ok containers=${total} (restart policy always/unless-stopped, all running)"
    return 0
  fi

  local name policy state err gpu=0
  while IFS='|' read -r name policy state err; do
    [ -z "$name" ] && continue
    _log "container-check FAIL name=${name} state=${state} policy=${policy} error=${err:-none}"
    grep -qiE 'nvidia|gpu|nvml|could not select device driver' <<< "$err" && gpu=1
  done <<< "$bad"
  running=$(( total - $(grep -c . <<< "$bad") ))
  _log "container-check summary running=${running}/${total} — start a fixed container with: docker start <name>; logs: docker logs --tail=50 <name>"
  if [ "$gpu" = "1" ]; then
    _log "container-check hint: a GPU container failed to start — reboot needed for GPU containers (or: sudo systemctl restart nvidia-persistenced), then: docker start <name>. RUNBOOK: 'GPU container won't start after a driver update'."
  fi
  return 1
}

# ── Status file for the admin Stats page (#606) ──────────────────────────────
# One snapshot, no waiting: every always/unless-stopped container on the host
# (dev, prod, ollama) must be running, and healthy when it has a health check
# ("starting" counts as fine). Written atomically to ~/logs, which the backend
# mounts read-only. Only names, states and counts go in the file: never the
# containers' error text (that stays in this script's log line).
CONTAINER_STATUS_FILE="${CONTAINER_STATUS_FILE:-$HOME/logs/containers-status.json}"

_status_log() { echo "[container-check] $*"; }

write_container_status() {
  local list total=0 running=0 problems="" result=ok name policy state err health tmp
  if ! command -v docker >/dev/null 2>&1; then
    problems="docker-not-found"; result=failed
  elif ! list=$(_restart_policy_containers); then
    problems="docker-unreachable"; result=failed
  else
    while IFS='|' read -r name policy state err; do
      [ -z "$name" ] && continue
      # Names go into JSON: keep only characters Docker allows in names
      name=$(tr -cd 'A-Za-z0-9_.-' <<< "$name")
      total=$((total + 1))
      if [ "$state" != "running" ]; then
        problems+="${problems:+ }${name}:$(tr -cd 'a-z' <<< "$state")"; continue
      fi
      health=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$name" 2>/dev/null || true)
      if [ "$health" = "unhealthy" ]; then
        problems+="${problems:+ }${name}:unhealthy"; continue
      fi
      running=$((running + 1))
    done <<< "$list"
    [ -n "$problems" ] && result=failed
  fi
  tmp="$CONTAINER_STATUS_FILE.tmp.$$"
  if mkdir -p "$(dirname "$CONTAINER_STATUS_FILE")" 2>/dev/null \
     && printf '{"version":1,"job":"containers","finished_at":"%s","result":"%s","total":%d,"running":%d,"problems":"%s"}\n' \
          "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$result" "$total" "$running" "$problems" > "$tmp" 2>/dev/null \
     && mv -f "$tmp" "$CONTAINER_STATUS_FILE" 2>/dev/null; then
    _status_log "status result=${result} total=${total} running=${running}${problems:+ problems=$problems}"
  else
    rm -f "$tmp" 2>/dev/null
    _status_log "WARN status file not written: $CONTAINER_STATUS_FILE (the admin Stats page will show no information)"
    return 1
  fi
  [ "$result" = ok ]
}

install_status_cron() {
  local dir line
  dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  line="*/5 * * * * /bin/bash $dir/container-check.sh status-file >> $HOME/logs/container-check.log 2>&1"
  mkdir -p "$HOME/logs"
  ( crontab -l 2>/dev/null | grep -v 'container-check.sh status-file'; echo "$line" ) | crontab -
  _status_log "cron installed: $line"
}

# check_nvidia — return 2 (and say why) when GPU containers need a reboot:
# the loaded kernel module's version differs from the installed driver's, or
# the nvidia-persistenced socket is missing. 0 otherwise (also on hosts
# without an NVIDIA driver).
check_nvidia() {
  local proc="${NVIDIA_PROC_VERSION:-/proc/driver/nvidia/version}"
  local socket="${NVIDIA_SOCKET:-/run/nvidia-persistenced/socket}"
  local loaded="" installed="" smi="" reasons=()

  if [ ! -r "$proc" ] && ! command -v nvidia-smi >/dev/null 2>&1; then
    _log "nvidia-check skipped reason=no-nvidia-driver"
    return 0
  fi
  [ -r "$proc" ] && loaded=$(grep -oE 'Kernel Module( for [^ ]+)? +[0-9]+(\.[0-9]+)+' "$proc" | grep -oE '[0-9]+(\.[0-9]+)+$' | head -n1)
  # The userspace side: nvidia-smi fails with "Driver/library version mismatch"
  # when it differs from the loaded module; modinfo gives the installed module.
  if command -v nvidia-smi >/dev/null 2>&1; then
    smi=$(nvidia-smi --query-gpu=driver_version --format=csv,noheader 2>&1 | head -n1)
  fi
  installed=$(modinfo -F version nvidia 2>/dev/null | head -n1 || true)

  if [[ "$smi" == *ismatch* || "$smi" == *"Failed to initialize NVML"* ]]; then
    reasons+=("nvidia-smi: ${smi}")
  fi
  if [ -n "$loaded" ] && [ -n "$installed" ] && [ "$loaded" != "$installed" ]; then
    reasons+=("loaded module ${loaded} != installed ${installed}")
  fi
  # A missing persistenced socket only means "reboot" when the socket is
  # expected: the service is enabled/static or active (or failed trying), the
  # driver was upgraded in this run, or the version check above already failed.
  # A disabled, masked or absent service never has a socket, and counting it
  # would reboot prod (and stop it at the disk-unlock prompt) on every update.
  if [ ! -S "$socket" ]; then
    local enabled active expected=0
    enabled=$(systemctl is-enabled nvidia-persistenced 2>/dev/null | head -n1)
    active=$(systemctl is-active nvidia-persistenced 2>/dev/null | head -n1)
    case "$enabled" in enabled|enabled-runtime|static|alias|indirect|generated|linked|linked-runtime) expected=1 ;; esac
    case "$active" in active|activating|reloading|failed) expected=1 ;; esac
    [ "${NVIDIA_UPGRADED:-0}" = "1" ] && expected=1
    [ "${#reasons[@]}" -gt 0 ] && expected=1
    case "$enabled" in masked|masked-runtime) expected=0 ;; esac
    if [ "$expected" = "1" ]; then
      reasons+=("${socket} missing (nvidia-persistenced enabled=${enabled:-unknown} active=${active:-unknown})")
    else
      _log "nvidia-check note: ${socket} missing, but nvidia-persistenced is enabled=${enabled:-unknown} active=${active:-unknown} — not expected, no reboot"
    fi
  fi

  if [ "${#reasons[@]}" -eq 0 ]; then
    _log "nvidia-check ok loaded=${loaded:-unknown} installed=${installed:-unknown}"
    return 0
  fi
  local why; why=$(printf '%s; ' "${reasons[@]}"); why="${why%; }"
  _log "nvidia-check REBOOT NEEDED for GPU containers${NVIDIA_UPGRADED:+ (nvidia packages upgraded in this run)}: ${why}"
  _log "nvidia-check fix: reboot (server-update.ps1 does this unless -Reboot:\$false), or try: sudo systemctl restart nvidia-persistenced && docker start ollama"
  return 2
}

case "${1:-}" in
  containers) check_containers ;;
  status-file) write_container_status ;;
  --install-cron) install_status_cron ;;
  nvidia)     check_nvidia ;;
  *) echo "usage: container-check.sh containers|status-file|--install-cron|nvidia" >&2; exit 64 ;;
esac
