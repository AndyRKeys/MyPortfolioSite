#!/usr/bin/env bash
# log-retention.sh — an age limit on the portfolio containers' Docker logs (#717).
#
# The nginx access log and the backend's request lines hold visitors' IP
# addresses, pages and browsers. Docker's json-file driver caps their size
# (x-logging in docker-compose.yml: 20 MB x 5 files per container) but not
# their age, and the log files are root-only, so they can't be trimmed without
# sudo. A container's log is deleted with the container, though, and every
# deploy recreates them (`docker compose down` + `up`). So no line can be older
# than the container that wrote it, and this script keeps every portfolio
# container younger than the limit: one older than RECREATE_AFTER_DAYS gets its
# compose project recreated, as a deploy would, minus the build.
#
# Safety (#717 review): .env is loaded with the deploy's own load_env
# (deploy-lib-env.sh, values verbatim); the recreate is refused when compose's
# config hash differs from the running containers' (.env or compose edited since
# the last deploy); after it, the stack must be running and the backend healthy
# within LOG_RETENTION_WAIT seconds (default 180). One-off (`compose run`)
# containers never trigger a recreate; over the limit they FAIL with a docker rm hint.
#
#   bash log-retention.sh check            # read-only: report ages; exit 1 if any is over the limit
#   bash log-retention.sh enforce          # recreate a project with a container over RECREATE_AFTER_DAYS
#   bash log-retention.sh enforce --dry-run  # say what enforce would do, change nothing
#
# rotate-ops-logs.sh runs `enforce` every night (03:17 cron, from the prod
# checkout), so a failure here marks the Stats page's Log rotation row failed.
#
# Settings (env):
#   LOG_RETENTION_PROJECTS  compose projects to look after (default "portfolio_prod portfolio_dev").
#                           Only containers labelled with one of these projects, and whose name
#                           starts with "<project>-", are ever looked at or recreated: never
#                           Ollama, the Claude session, Home Assistant or anything else.
#   LOG_MAX_DAYS            the promised limit (default 30, as stated on /privacy/)
#   RECREATE_AFTER_DAYS     recreate from this age (default 28: two nights' margin, so one
#                           failed or missed run still keeps every line under LOG_MAX_DAYS)
#
# Log lines: [log-retention] ok|recreate|FAIL|WARN … — no log content is ever
# read or printed, only container names, ages and compose paths.
set -uo pipefail

PROJECTS="${LOG_RETENTION_PROJECTS:-portfolio_prod portfolio_dev}"
MAX_DAYS="${LOG_MAX_DAYS:-30}"
RECREATE_DAYS="${RECREATE_AFTER_DAYS:-28}"
DAY=86400

_log() { echo "[log-retention] $*"; }

case "$MAX_DAYS$RECREATE_DAYS" in *[!0-9]*|'') _log "FAIL reason=bad-setting LOG_MAX_DAYS=$MAX_DAYS RECREATE_AFTER_DAYS=$RECREATE_DAYS (whole days only)"; exit 2 ;; esac
if [ "$RECREATE_DAYS" -ge "$MAX_DAYS" ]; then
  _log "FAIL reason=bad-setting RECREATE_AFTER_DAYS=$RECREATE_DAYS must be below LOG_MAX_DAYS=$MAX_DAYS"; exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WAIT="${LOG_RETENTION_WAIT:-180}"
POLL="${LOG_RETENTION_POLL:-5}"

# _containers <project> — "name|created_epoch|working_dir|config_files|oneoff|service|config_hash"
# for each container of the project (running or not) on stdout; its own log
# lines go to stderr. Return 1 if Docker can't be asked.
_containers() {
  local project="$1" ids id line name created wd cfg oneoff svc hash epoch
  ids=$(docker ps -aq --filter "label=com.docker.compose.project=$project" 2>/dev/null) || return 1
  for id in $ids; do
    line=$(docker inspect --format '{{.Name}}|{{.Created}}|{{index .Config.Labels "com.docker.compose.project.working_dir"}}|{{index .Config.Labels "com.docker.compose.project.config_files"}}|{{index .Config.Labels "com.docker.compose.oneoff"}}|{{index .Config.Labels "com.docker.compose.service"}}|{{index .Config.Labels "com.docker.compose.config-hash"}}' "$id" 2>/dev/null) || continue
    IFS='|' read -r name created wd cfg oneoff svc hash <<< "${line#/}"
    # Belt and braces: the name must match the project too
    case "$name" in "$project"-*) ;; *) _log "WARN skipped name=$name — labelled project=$project but not named like it" >&2; continue ;; esac
    epoch=$(date -d "$created" +%s 2>/dev/null) || { _log "FAIL name=$name reason=unreadable-created value=$created" >&2; epoch=bad; }
    printf '%s|%s|%s|%s|%s|%s|%s\n' "$name" "$epoch" "$wd" "$cfg" "${oneoff:-False}" "$svc" "$hash"
  done
  return 0
}

# _recreate <project> <working_dir> <config_files> <dry> <service=hash ...>
# Recreate every service container of the project from its own compose file,
# with .env loaded exactly as deploy.sh loads it (load_env from
# deploy-lib-env.sh: values verbatim and exported, so compose's own .env
# parser, which cuts values at "$" and " #", never decides them). Refuses when
# compose would now build a different config than the running containers carry
# (.env or compose file edited since the last deploy). Runs in a subshell, so
# nothing loaded here leaks into the next project. dry=1: check only.
_recreate() {
  local project="$1" wd="$2" cfg="$3" dry="$4"; shift 4
  local running_hashes=("$@")
  (
    local nginx version="" args=() f files=() now_hashes pair svc want got
    if [ -z "$wd" ] || [ ! -d "$wd" ] || [ -z "$cfg" ]; then
      _log "FAIL project=$project reason=no-compose-dir working_dir=${wd:-unset} — recreate by hand: run a deploy for this environment"
      exit 1
    fi
    IFS=',' read -r -a files <<< "$cfg"
    for f in "${files[@]}"; do
      [ -f "$f" ] || { _log "FAIL project=$project reason=compose-file-missing file=$f — run a deploy for this environment"; exit 1; }
      args+=(-f "$f")
    done
    ENV_FILE="$wd/.env"
    [ -f "$ENV_FILE" ] || { _log "FAIL project=$project reason=env-missing file=$ENV_FILE — run a deploy for this environment"; exit 1; }
    # shellcheck source=scripts/deploy/deploy-lib-env.sh
    . "$SCRIPT_DIR/../deploy/deploy-lib-env.sh" || { _log "FAIL project=$project reason=no-deploy-lib"; exit 1; }
    load_env
    nginx=$(docker ps -aq --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=nginx" 2>/dev/null | head -n1)
    if [ -n "$nginx" ]; then
      version=$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$nginx" 2>/dev/null | sed -n 's/^DEPLOY_VERSION=//p' | head -n1)
    fi
    version=$(tr -cd 'A-Za-z0-9._-' <<< "${version:-}")
    export DEPLOY_VERSION="${version:-dev}"
    cd "$wd" || exit 1

    # Same config as the last deploy? Compose's hash per service must match the
    # com.docker.compose.config-hash label each running container was made with.
    if ! now_hashes=$(docker compose -p "$project" --project-directory "$wd" "${args[@]}" config --hash '*' 2>/dev/null); then
      _log "FAIL project=$project reason=compose-config-failed — check: docker compose -p $project config -q (in $wd)"
      exit 1
    fi
    for pair in "${running_hashes[@]}"; do
      svc="${pair%%=*}"; want="${pair#*=}"
      got=$(awk -v s="$svc" '$1 == s { print $2; exit }' <<< "$now_hashes")
      if [ -z "$want" ] || [ "$got" != "$want" ]; then
        _log "FAIL project=$project reason=config-changed-since-deploy service=$svc — config changed since last deploy (.env or compose file edited?): not recreating; run a deploy for this environment"
        exit 1
      fi
    done

    if [ "$dry" = 1 ]; then
      _log "dry run — would recreate project=$project from $wd (config matches the last deploy, deploy_version=${version:-unset})"
      exit 0
    fi
    _log "recreate project=$project dir=$wd deploy_version=${version:-unset} — docker compose up -d --force-recreate --no-build"
    if ! (docker compose -p "$project" --project-directory "$wd" "${args[@]}" up -d --force-recreate --no-build 2>&1 | sed 's/^/[log-retention]   /'; exit "${PIPESTATUS[0]}"); then
      _log "FAIL project=$project reason=compose-up-failed — check: docker compose -p $project ps; fix by running a deploy for this environment"
      exit 1
    fi
    exit 0
  )
}

# _healthy <project> — wait up to WAIT seconds for every service container of
# the project to be running, and healthy where it has a health check (the
# backend). Logs and returns 1 with what is wrong if the wait runs out.
_healthy() {
  local project="$1" waited=0 list name epoch wd cfg oneoff svc hash st bad
  while :; do
    bad=""
    list=$(_containers "$project" 2>/dev/null) || list=""
    while IFS='|' read -r name epoch wd cfg oneoff svc hash; do
      [ -z "$name" ] || [ "$oneoff" = True ] && continue
      st=$(docker inspect --format '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$name" 2>/dev/null) || st="missing|"
      case "$st" in
        "running|"|"running|healthy") ;;
        "running|"*) bad+="${bad:+ }$name:running/${st#running|}" ;;
        *) bad+="${bad:+ }$name:${st%%|*}" ;;
      esac
    done <<< "$list"
    [ -z "$list" ] && bad="no-containers"
    if [ -z "$bad" ]; then
      _log "healthy project=$project after ${waited}s"
      return 0
    fi
    if [ "$waited" -ge "$WAIT" ]; then
      _log "FAIL project=$project reason=unhealthy-after-recreate waited=${waited}s — $bad — the site may be down: docker compose -p $project ps; docker compose -p $project logs --tail=50 backend; fix by running a deploy for this environment"
      return 1
    fi
    sleep "$POLL"; waited=$((waited + POLL))
  done
}

# _run <mode> <dry_run> — one pass over every project. Exit status: 0 all within
# the limit (after any recreate), 1 otherwise.
_run() {
  local mode="$1" dry="$2" now rc=0 project list name epoch wd cfg oneoff svc hash age_days oldest due_wd due_cfg total=0 recreated=0
  local hashes=()
  now=$(date +%s)
  if ! command -v docker >/dev/null 2>&1; then
    _log "FAIL reason=docker-not-found"; return 1
  fi
  for project in $PROJECTS; do
    if ! list=$(_containers "$project"); then
      _log "FAIL project=$project reason=docker-unreachable (is the Docker daemon running?)"; rc=1; continue
    fi
    oldest=0; due_wd=""; due_cfg=""; hashes=()
    while IFS='|' read -r name epoch wd cfg oneoff svc hash; do
      [ -z "$name" ] && continue
      if [ "$epoch" = bad ]; then rc=1; continue; fi
      age_days=$(( (now - epoch) / DAY ))
      # One-off containers (`compose run`) are not part of the stack: a recreate
      # wouldn't remove them, so they never trigger one. Over the limit: FAIL.
      if [ "$oneoff" = True ]; then
        if [ "$age_days" -ge "$MAX_DAYS" ]; then
          _log "FAIL name=$name reason=old-one-off age_days=$age_days limit_days=$MAX_DAYS — a leftover one-off container keeps its log; remove it: docker rm $name"
          rc=1
        fi
        continue
      fi
      total=$((total + 1))
      hashes+=("$svc=$hash")
      [ "$age_days" -gt "$oldest" ] && oldest=$age_days
      if [ "$age_days" -ge "$MAX_DAYS" ]; then
        _log "FAIL name=$name age_days=$age_days limit_days=$MAX_DAYS — its log may hold lines older than the limit"
      elif [ "$age_days" -ge "$RECREATE_DAYS" ]; then
        _log "WARN name=$name age_days=$age_days recreate_after_days=$RECREATE_DAYS"
      fi
      if [ "$age_days" -ge "$RECREATE_DAYS" ] && [ -z "$due_wd" ]; then due_wd="$wd"; due_cfg="$cfg"; fi
    done <<< "$list"

    if [ -z "$due_wd" ] || [ "$mode" = check ]; then
      [ "$oldest" -ge "$MAX_DAYS" ] && rc=1
      continue
    fi
    if [ "$dry" = 1 ]; then
      _recreate "$project" "$due_wd" "$due_cfg" 1 "${hashes[@]}" || rc=1
      [ "$oldest" -ge "$MAX_DAYS" ] && rc=1
      continue
    fi
    local started; started=$(date +%s)
    if _recreate "$project" "$due_wd" "$due_cfg" 0 "${hashes[@]}"; then
      recreated=$((recreated + 1))
      # Check again: every service container must now be newer than the recreate
      local after a_name a_epoch a_wd a_cfg a_oneoff a_svc a_hash left=0
      after=$(_containers "$project") || after=""
      while IFS='|' read -r a_name a_epoch a_wd a_cfg a_oneoff a_svc a_hash; do
        [ -z "$a_name" ] || [ "$a_oneoff" = True ] && continue
        if [ "$a_epoch" = bad ] || [ "$a_epoch" -lt "$started" ]; then
          _log "FAIL name=$a_name reason=still-old-after-recreate — not part of the compose file? remove it: docker rm $a_name"
          left=1
        fi
      done <<< "$after"
      _healthy "$project" || left=1
      [ "$left" -eq 0 ] && _log "recreated project=$project — its logs now start today" || rc=1
    else
      rc=1
    fi
  done
  if [ "$rc" -eq 0 ]; then
    _log "ok mode=$mode containers=$total recreated=$recreated limit_days=$MAX_DAYS recreate_after_days=$RECREATE_DAYS"
  else
    _log "FAIL mode=$mode containers=$total recreated=$recreated limit_days=$MAX_DAYS — the /privacy/ promise may not hold; RUNBOOK: 'Server log age limit'"
  fi
  return "$rc"
}

case "${1:-}" in
  check)   _run check 0 ;;
  enforce) if [ "${2:-}" = "--dry-run" ]; then _run enforce 1; else _run enforce 0; fi ;;
  *) echo "usage: log-retention.sh check|enforce [--dry-run]" >&2; exit 64 ;;
esac
