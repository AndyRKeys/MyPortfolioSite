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
#   bash container-check.sh nvidia       # exit 2 if GPU containers need a reboot, else 0
#
# Settings (env):
#   CONTAINER_CHECK_WAIT  seconds to wait for containers still starting (default 60)
#   NVIDIA_UPGRADED=1     nvidia-* packages were upgraded in this run (adds context to the hint)
#   NVIDIA_PROC_VERSION   file with the loaded module's version (default /proc/driver/nvidia/version)
#   NVIDIA_SOCKET         persistenced socket (default /run/nvidia-persistenced/socket)
#
# Read-only: never starts, stops or removes anything; never needs sudo.

set -uo pipefail

_log() { echo "[server-update] $*"; }

# _restart_policy_containers — "name|policy|state|error" for every container
# whose restart policy is always or unless-stopped.
_restart_policy_containers() {
  local ids
  ids=$(docker ps -aq 2>/dev/null) || return 1
  [ -z "$ids" ] && return 0
  # shellcheck disable=SC2086
  docker inspect --format '{{.Name}}|{{.HostConfig.RestartPolicy.Name}}|{{.State.Status}}|{{.State.Error}}' $ids 2>/dev/null \
    | sed 's#^/##' \
    | awk -F'|' '$2 == "always" || $2 == "unless-stopped"'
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
  # Only where nvidia-persistenced is installed: without it there's no socket
  # to expect, and this would ask for a reboot after every update.
  if [ ! -S "$socket" ] && { command -v nvidia-persistenced >/dev/null 2>&1 || [ -n "${NVIDIA_SOCKET:-}" ]; }; then
    reasons+=("${socket} missing")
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
  nvidia)     check_nvidia ;;
  *) echo "usage: container-check.sh containers|nvidia" >&2; exit 64 ;;
esac
