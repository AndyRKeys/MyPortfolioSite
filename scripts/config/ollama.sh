#!/usr/bin/env bash
# Ollama container settings (#650, #651). Sourced, never executed.
#
# The one place that says how the host's `ollama` container is run (fixed
# values: .env and the environment can't override them). Used by
# ensure_ollama (scripts/deploy/deploy-lib-docker.sh, every deploy) and
# scripts/ops/migration-restore.sh; docs/INFRASTRUCTURE.md shows the same
# command. Change a value here, not in those files.
#
# Ollama runs outside the Compose stacks, as one container shared by prod and
# dev. It publishes its API on loopback (for the host) and on the docker0
# bridge address (for the backend containers, via host.docker.internal), never
# on all interfaces, so it isn't reachable from the LAN (#649).

OLLAMA_CONTAINER="ollama"
# Pinned: deploys never pull. Updating Ollama is a deliberate step
# (docs/INFRASTRUCTURE.md → "Updating Ollama"):
# pull the new tag, change it here, then recreate the container.
OLLAMA_IMAGE="ollama/ollama:0.31.2"
OLLAMA_VOLUME="ollama"
OLLAMA_PORT="11434"
# docker0's address. Containers reach the host here (host.docker.internal).
OLLAMA_BRIDGE_IP="172.17.0.1"
# The only host addresses the API may be published on.
OLLAMA_BIND_IPS="127.0.0.1 ${OLLAMA_BRIDGE_IP}"

# ollama_run_args [--no-gpu]
# Prints the `docker run` arguments, one per line (read them with mapfile).
ollama_run_args() {
  local ip
  printf '%s\n' -d --name "$OLLAMA_CONTAINER" --restart always
  [ "${1:-}" = "--no-gpu" ] || printf '%s\n' --gpus all
  for ip in $OLLAMA_BIND_IPS; do
    printf '%s\n' -p "${ip}:${OLLAMA_PORT}:${OLLAMA_PORT}"
  done
  printf '%s\n' -v "${OLLAMA_VOLUME}:/root/.ollama" "$OLLAMA_IMAGE"
}

# ollama_run_command: the same command as one line, for messages and docs.
ollama_run_command() {
  local args
  mapfile -t args < <(ollama_run_args "$@")
  echo "docker run ${args[*]}"
}
