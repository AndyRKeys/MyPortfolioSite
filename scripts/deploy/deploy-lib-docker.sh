#!/usr/bin/env bash
# This file is sourced by deploy-lib.sh — do not execute directly.
# set -euo pipefail is inherited from the parent shell.

# ── Last-good state tracking ──────────────────────────────────────────────────

_save_last_good_state() {
  local branch="$1"
  local sha="$2"
  local state_file="${LAST_GOOD_STATE_FILE:-${HOME}/.last-good-deploy}"

  if [ -z "$state_file" ]; then
    return  # State tracking disabled if file path not set
  fi

  if echo "BRANCH=$branch" > "$state_file"; then
    echo "SHA=$sha" >> "$state_file"
    dinfo "Saved last-good state: $branch@${sha:0:7}"
  else
    dwarn "Could not save last-good state to $state_file"
  fi
}

_restore_last_good_state() {
  local state_file="${LAST_GOOD_STATE_FILE:-${HOME}/.last-good-deploy}"

  if [ -z "$state_file" ] || [ ! -f "$state_file" ]; then
    return 1  # No saved state
  fi

  # Parse (never source) the state file: sourcing would overwrite the
  # caller's global BRANCH, and executes whatever the file contains.
  local lg_branch lg_sha
  lg_branch=$(sed -n 's/^BRANCH=//p' "$state_file" | head -n1)
  lg_sha=$(sed -n 's/^SHA=//p' "$state_file" | head -n1)

  if [ -n "$lg_branch" ] && [ -n "$lg_sha" ]; then
    echo "$lg_branch" "$lg_sha"
    return 0
  fi

  return 1
}

_check_rollback_health() {
  # Confirms the rollback is serving traffic. If not, escalates through
  # increasingly aggressive recovery attempts before giving up.
  #
  # Level 1 — rollback already brought containers up; just poll health.
  # Level 2 — no-cache rebuild: stale image layers may be the problem.
  # Level 3 — dev only: remove this Compose project's own containers and
  #           images (_rollback_prune_project), then rebuild. Never touches
  #           other containers on the host, named volumes or pulled images (#650).
  #           Prod stops at level 2.
  # Manual  — all levels failed; print exact commands for operator.

  dwarn "Checking rollback health at $HEALTH_URL ..."

  if _poll_health 12 5; then
    dstatus rollback-health status=ok level=1
    dok "Rollback is live and healthy."
    return 0
  fi

  # ── Level 2: no-cache rebuild ─────────────────────────────────────────────
  dstatus rollback-health status=failed level=1
  dwarn "Rollback unhealthy — escalating to level 2: no-cache image rebuild..."
  dc down --remove-orphans 2>&1 | tee -a "$LOG_FILE" || true
  dc up -d --build --no-cache 2>&1 | tee -a "$LOG_FILE" || true

  if _poll_health 12 5; then
    dstatus rollback-health status=ok level=2
    dok "Recovered at level 2 (no-cache rebuild)."
    return 0
  fi

  # ── Level 3: project-scoped prune + rebuild (dev only) ───────────────────
  dstatus rollback-health status=failed level=2
  if [ "${DEPLOY_ENV:-}" = "dev" ]; then
    dwarn "Escalating to level 3: remove project ${COMPOSE_PROJECT_NAME:-?}'s containers and images, then rebuild (dev only)..."
    dwarn "Other containers on the host, named volumes (data) and pulled images are not touched."
    _rollback_prune_project
    dc up -d --build 2>&1 | tee -a "$LOG_FILE" || true

    if _poll_health 12 5; then
      dstatus rollback-health status=ok level=3
      dok "Recovered at level 3 (project prune + rebuild)."
      return 0
    fi
    dstatus rollback-health status=failed level=3
  fi

  # ── All levels exhausted — manual intervention required ───────────────────
  dstatus rollback-health status=failed level=manual
  dfail "All automated recovery attempts failed. Manual intervention required."
  dfail ""
  dfail "Diagnostic commands:"
  dfail "  docker compose -f $COMPOSE_FILE logs --tail=50 ${BACKEND_SERVICE:-backend}"
  dfail "  docker compose -f $COMPOSE_FILE logs --tail=30 ${NGINX_SERVICE:-nginx}"
  dfail "  docker compose -f $COMPOSE_FILE ps"
  dfail ""
  dfail "To attempt a manual recovery:"
  dfail "  docker compose -f $COMPOSE_FILE down --remove-orphans"
  dfail "  docker compose -f $COMPOSE_FILE up -d --build"
}

# _rollback_prune_project
# Level 3 clean-up, limited to this deploy's Compose project (#650). It used to
# run `docker system prune -f`, which deletes EVERY stopped container on the
# host — most likely how the stopped `ollama` container was lost in 2026-12.
# Now it removes only:
#   - the project's containers and networks (`dc down --remove-orphans`),
#   - images labelled com.docker.compose.project=<project>, i.e. the ones
#     Compose built for this project (portfolio_dev-backend), so the rebuild
#     starts from scratch. Pulled images (postgres, nginx) carry no such label.
# Never `docker system prune`, `docker container prune` or a prune without the
# project filter. Named volumes are never removed. Build cache is left alone:
# level 2 already rebuilt with --no-cache.
_rollback_prune_project() {
  local project="${COMPOSE_PROJECT_NAME:-}"
  if [ -z "$project" ]; then
    dstatus rollback-prune status=skipped reason=no-compose-project
    dwarn "[deploy:rollback-prune] COMPOSE_PROJECT_NAME is not set — nothing pruned (a prune without the project filter would hit every container on the host)"
    return 0
  fi
  local filter="label=com.docker.compose.project=${project}" containers images
  containers=$(docker ps -a --filter "$filter" --format '{{.Names}}' 2>/dev/null | sort | paste -sd, -)
  images=$(docker image ls -a --filter "$filter" --format '{{.Repository}}:{{.Tag}}@{{.ID}}' 2>/dev/null | sort -u | paste -sd, -)
  dstatus rollback-prune project="$project" removing="${containers:-none}" images="${images:-none}"
  dc down --remove-orphans 2>&1 | tee -a "$LOG_FILE" || true
  docker image prune -a -f --filter "$filter" 2>&1 | tee -a "$LOG_FILE" || true
}

# mark_deploy_good
# Records the current HEAD as the last-good deployment — ONLY after the whole
# deploy (tests, browser checks, regression) has passed (#579). Saving it any
# earlier made a post-health failure "roll back" to the commit that failed.
mark_deploy_good() {
  cd "$REPO_DIR"
  if [ "${DEPLOY_ROLLED_BACK:-0}" = "1" ]; then
    dstatus last-good status=unchanged reason=rolled-back
    return 0
  fi
  if [ "${REGRESSION_RC:-0}" -ne 0 ]; then
    dstatus last-good status=unchanged reason=regression-failed
    return 0
  fi
  # #742: nothing says a commit with skipped tests is safe to go back to
  if [ -n "$(skipped_test_suites)" ]; then
    dstatus last-good status=unchanged reason=tests-skipped suites="$(skipped_test_suites)"
    return 0
  fi
  local branch sha
  branch=$(git rev-parse --abbrev-ref HEAD)
  sha=$(git rev-parse HEAD)
  _save_last_good_state "$branch" "$sha"
  dstatus last-good status=saved branch="$branch" sha="${sha:0:7}"
}

# _perform_rollback_containers
# Runs dc down + dc up + sets DEPLOY_ROLLED_BACK=1 + checks rollback health.
# Assumes git has already been set to the target state.
# Returns 0 on success, 1 if dc up fails (health check may still recover).
_perform_rollback_containers() {
  dc down --remove-orphans 2>&1 | tee -a "$LOG_FILE" || true
  dc up -d --build 2>&1 | tee -a "$LOG_FILE"
  [ "${PIPESTATUS[0]}" -eq 0 ] \
    || { dfail "[rollback] dc up failed — manual recovery required"; return 1; }
  DEPLOY_ROLLED_BACK=1
  _check_rollback_health
}

# ── Rollback helper ───────────────────────────────────────────────────────────

_do_rollback() {
  local reason="$1"

  cd "$REPO_DIR"

  # The commit serving right now. A rollback target equal to this is a no-op
  # and must never be reported as a successful rollback (#579).
  local current_sha
  current_sha=$(git rev-parse HEAD 2>/dev/null || echo "none")
  ROLLBACK_FROM_SHA="$current_sha"
  ROLLBACK_TO_SHA=""

  local lg_branch="" lg_sha=""
  read -r lg_branch lg_sha < <(_restore_last_good_state 2>/dev/null) || true

  # ── 1. Last fully successful deploy (saved by mark_deploy_good)
  if [ -n "$lg_sha" ] && [ "$lg_sha" != "$current_sha" ]; then
    dstatus rollback reason="$reason" from="${current_sha:0:7}" target="${lg_branch}@${lg_sha:0:7}" method=last-good-state
    dwarn "Rolling back ${current_sha:0:7} → last-good ${lg_branch}@${lg_sha:0:7} after: $reason"
    git checkout -B "$lg_branch" "$lg_sha" 2>&1 | tee -a "$LOG_FILE"; [ "${PIPESTATUS[0]}" -eq 0 ] \
      || { dfail "[rollback] git checkout to ${lg_sha:0:7} failed — manual recovery required"; return 1; }
    _perform_rollback_containers
    ROLLBACK_TO_SHA=$(git rev-parse HEAD)
    return
  fi
  [ -n "$lg_sha" ] && dwarn "[rollback] last-good state is the failing commit ${lg_sha:0:7} — skipping it"

  # ── 2. Known-stable branch (e.g. dev for a feature-branch deploy)
  if [ -n "${ROLLBACK_BRANCH:-}" ] && [ "${ROLLBACK_BRANCH}" != "${BRANCH:-}" ]; then
    git fetch origin "$ROLLBACK_BRANCH" 2>&1 | tee -a "$LOG_FILE"; [ "${PIPESTATUS[0]}" -eq 0 ] \
      || { dfail "[rollback] git fetch for '$ROLLBACK_BRANCH' failed — manual recovery required"; return 1; }
    local stable_sha
    stable_sha=$(git rev-parse "origin/$ROLLBACK_BRANCH" 2>/dev/null || echo "none")
    if [ "$stable_sha" != "none" ] && [ "$stable_sha" != "$current_sha" ]; then
      dstatus rollback reason="$reason" from="${current_sha:0:7}" target="${ROLLBACK_BRANCH}@${stable_sha:0:7}" method=stable-branch
      dwarn "Rolling back ${current_sha:0:7} → stable branch '$ROLLBACK_BRANCH' (${stable_sha:0:7}) after: $reason"
      git checkout -B "$ROLLBACK_BRANCH" "origin/$ROLLBACK_BRANCH" 2>&1 | tee -a "$LOG_FILE"; [ "${PIPESTATUS[0]}" -eq 0 ] \
        || { dfail "[rollback] git checkout to '$ROLLBACK_BRANCH' failed — manual recovery required"; return 1; }
      _perform_rollback_containers
      ROLLBACK_TO_SHA=$(git rev-parse HEAD)
      return
    fi
    dwarn "[rollback] stable branch '$ROLLBACK_BRANCH' is the failing commit — skipping it"
  fi

  # ── 3. Commit deployed before this deploy (recorded by switch-branch.sh)
  if [ "${PRE_SHA:-none}" != "none" ] && [ "${PRE_SHA}" != "$current_sha" ]; then
    dstatus rollback reason="$reason" from="${current_sha:0:7}" target="${PRE_SHA:0:7}" method=previous-commit
    dwarn "Rolling back ${current_sha:0:7} → previously deployed ${PRE_SHA:0:7} after: $reason"
    git reset --hard "$PRE_SHA" 2>&1 | tee -a "$LOG_FILE"; [ "${PIPESTATUS[0]}" -eq 0 ] \
      || { dfail "[rollback] git reset to ${PRE_SHA:0:7} failed — manual recovery required"; return 1; }
    _perform_rollback_containers
    ROLLBACK_TO_SHA=$(git rev-parse HEAD)
    return
  fi

  # ── Nothing different to roll back to: say so loudly. The failing commit is
  # still serving; DEPLOY_ROLLED_BACK stays 0 so the report says FAILED.
  dstatus rollback reason="$reason" from="${current_sha:0:7}" method=none status=no-rollback-available
  dfail "[rollback] NO ROLLBACK PERFORMED — no earlier commit available (last-good, stable branch and pre-deploy commit all equal ${current_sha:0:7})."
  dfail "[rollback] The failing commit ${current_sha:0:7} is STILL SERVING. Roll back manually:"
  dfail "[rollback]   bash scripts/deploy/deploy.sh --env ${DEPLOY_ENV:-<env>} --rollback <good-sha>"
}

# Tear down any compose stacks that this codebase used to use under a
# different COMPOSE_PROJECT_NAME. `docker compose up --remove-orphans` only
# cleans orphans within the current project, so containers from earlier
# project names (e.g. myportfoliosite-dev before the compose unification)
# linger forever, holding ports and confusing nginx/backend dependency
# resolution. Detect them via `docker compose ls -a` and tear them down.
cleanup_stale_compose_projects() {
  dsection "Phase 3d: cleaning up stale compose stacks"

  # Project names this codebase has used historically that are safe to tear
  # down. ONLY include names that can never be an active prod or dev stack:
  # - myportfoliosite-dev: old dev stack name before compose unification
  # Do NOT include myportfoliosite — prod still uses that name until the
  # #300 PR is merged and prod is migrated to portfolio_prod.
  local known_stale_projects=(
    myportfoliosite-dev
  )

  local active_projects
  if ! active_projects=$(docker compose ls -a --format json 2>/dev/null \
        | grep -oE '"Name":"[^"]+"' | cut -d'"' -f4 | sort -u); then
    dstatus stalecleanup status=skipped reason=compose-ls-failed
    dwarn "Could not list compose projects — skipping stale-stack cleanup"
    return 0
  fi

  local interactive=0
  if _dry_run; then
    interactive=3  # dry run: report only
  elif [ "${AUTO_YES:-0}" = "1" ]; then
    interactive=2
  elif [ -t 0 ]; then
    interactive=1
  fi

  local stale_found=()
  local proj
  for proj in "${known_stale_projects[@]}"; do
    # Never tear down the project this deploy is running as.
    [ "$proj" = "${COMPOSE_PROJECT_NAME:-}" ] && continue
    if grep -qx "$proj" <<< "$active_projects"; then
      stale_found+=("$proj")
    fi
  done

  if [ "${#stale_found[@]}" -eq 0 ]; then
    dstatus stalecleanup status=ok stale=0
    dok "No stale compose stacks present"
    return 0
  fi

  local _say
  if [ "$interactive" = "2" ]; then _say=dinfo; else _say=dwarn; fi
  $_say "Found ${#stale_found[@]} stale compose stack(s): ${stale_found[*]}"
  $_say "  These predate the compose unification (COMPOSE_PROJECT_NAME=${COMPOSE_PROJECT_NAME:-?})"
  $_say "  and will block ports / confuse dependency resolution if left running."

  local removed=0
  for proj in "${stale_found[@]}"; do
    local do_remove=0
    case "$interactive" in
      2) dinfo "  auto-accepting (--auto-yes): tearing down project '$proj'"
         do_remove=1 ;;
      1) printf "  Tear down compose project '%s'? [Y/n] " "$proj"
         local reply
         read -r reply
         case "$reply" in
           ''|y|Y|yes|YES) do_remove=1 ;;
         esac ;;
      3) dinfo "  dry run — not torn down; a real deploy with --auto-yes would run: docker compose -p $proj down --remove-orphans" ;;
      *) dwarn "  non-interactive run — manually run: docker compose -p $proj down --remove-orphans" ;;
    esac

    if [ "$do_remove" = "1" ]; then
      if docker compose -p "$proj" down --remove-orphans 2>&1 | _log_cmd; then
        removed=$((removed + 1))
        dok "  $proj torn down"
      else
        dwarn "  failed to tear down $proj — may need manual cleanup"
      fi
    fi
  done

  if _dry_run; then
    dstatus stalecleanup status=dry-run stale="${#stale_found[@]}" removed=0
  else
    dstatus stalecleanup status=cleaned stale="${#stale_found[@]}" removed="$removed"
  fi
}

# ── Dev certificates (HTTPS with self-signed) ──────────────────────────────────

ensure_dev_certs() {
  local lan_ip="$1"
  local webauthn_host="${2:-}"
  local script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  local cert_script="${script_dir}/../setup/generate-dev-certs.sh"
  local cert_dir="${script_dir}/../config/certs"
  local cert_file="${cert_dir}/dev-server.crt"
  local key_file="${cert_dir}/dev-server.key"

  # WebAuthn needs the cert to cover the hostname (the RP ID), not the IP.
  local cert_match="${webauthn_host:-$lan_ip}"

  dsection "Checking SSL certificates for HTTPS on port 3001"

  if ! [ -f "$cert_script" ]; then
    ddie "Certificate generation script not found at $cert_script"
  fi

  # Idempotency check: only regenerate if certs are missing or the hostname
  # (or IP, when no hostname) isn't present in the cert SAN.
  local should_regenerate=false
  if [ -f "$cert_file" ] && [ -f "$key_file" ]; then
    if openssl x509 -noout -text -in "$cert_file" 2>/dev/null | grep -E "DNS:|IP Address:" | grep -q "$cert_match"; then
      dok "SSL certificates present and cover $cert_match — skipping regeneration"
    else
      dwarn "Certificate does not cover $cert_match, regenerating..."
      should_regenerate=true
    fi
  else
    dwarn "Dev certificates missing, generating fresh dev certificates..."
    should_regenerate=true
  fi

  # Dry run: never write certs — report and stop checking here
  if [ "$should_regenerate" = true ] && _dry_run; then
    dstatus certs status=dry-run reason=would-regenerate host="$cert_match"
    dwarn "Dry run: certificates not generated — a real deploy would (re)generate them for $cert_match"
    return 0
  fi

  # Generate certificates if needed
  if [ "$should_regenerate" = true ]; then
    if bash "$cert_script" "$lan_ip" "$webauthn_host" 2>&1 | _log_cmd; then
      dinfo "Certificate generation passed"
    else
      dstatus certs status=failed reason=generation-failed
      ddie "Failed to generate SSL certificates. Check LAN_IP / SITE_HOST in .env."
    fi
  fi

  # Verify certificate files exist
  if ! [ -f "$cert_file" ]; then
    dstatus certs status=failed reason=cert-file-missing
    ddie "Certificate file not found at $cert_file after generation"
  fi
  if ! [ -f "$key_file" ]; then
    dstatus certs status=failed reason=key-file-missing
    ddie "Certificate key file not found at $key_file after generation"
  fi

  # Verify certificate validity
  if ! openssl x509 -in "$cert_file" -noout >/dev/null 2>&1; then
    dstatus certs status=failed reason=invalid-cert
    ddie "Certificate at $cert_file is invalid or corrupted"
  fi

  # Verify certificate hasn't expired
  local expiry_date issuer subject cert_kind=self-signed days_left=""
  expiry_date=$(openssl x509 -enddate -noout -in "$cert_file" 2>/dev/null | cut -d= -f2)
  issuer=$(openssl x509 -issuer -noout -in "$cert_file" 2>/dev/null | sed 's/^issuer=//')
  subject=$(openssl x509 -subject -noout -in "$cert_file" 2>/dev/null | sed 's/^subject=//')
  [ -n "$issuer" ] && [ "$issuer" != "$subject" ] && cert_kind=ca-issued
  if [ -z "$expiry_date" ]; then
    dwarn "Could not verify certificate expiry date"
  else
    days_left=$(( ( $(date -d "$expiry_date" +%s) - $(date +%s) ) / 86400 ))
    dinfo "Certificate ($cert_kind) expires: $expiry_date ($days_left days)"
    # A Let's Encrypt cert (scripts/infra/dev-cert.sh, #626) renews at 30 days
    # left. Under 21 means the daily renewal is failing. Warn only: an expired
    # dev cert gives a browser warning, which is no reason to block a deploy.
    if [ "$cert_kind" = ca-issued ] && [ "$days_left" -lt 21 ]; then
      dwarn "Dev TLS cert expires in $days_left days. Renewal is failing: check ~/logs/dev-cert-renew.log and run: bash scripts/infra/dev-cert.sh status"
    fi
  fi

  # Verify certificate covers the WebAuthn host (or IP when no host configured)
  if ! openssl x509 -noout -text -in "$cert_file" 2>/dev/null | grep -E "DNS:|IP Address:" | grep -q "$cert_match"; then
    dwarn "Certificate may not cover $cert_match"
  fi

  # Verify file permissions (nginx needs read access)
  if ! [ -r "$cert_file" ] || ! [ -r "$key_file" ]; then
    dstatus certs status=failed reason=permissions
    ddie "Certificate files exist but are not readable (permissions issue)"
  fi

  dstatus certs status=ok host="$cert_match" kind="$cert_kind" days_left="${days_left:-unknown}"
  dok "SSL certificates verified and ready for $cert_match"
}

# ── Nginx config pre-flight ────────────────────────────────────────────────────

check_nginx_config() {
  local nginx_service="${1:-nginx}"

  dsection "Pre-flight: nginx configuration test"

  # Runs nginx -t inside a throw-away container using the same compose env and
  # volume mounts, so template substitution and cert paths are tested for real.
  # Capture output so we can surface it inline on failure (in non-verbose mode
  # _log_cmd only writes to the log file, hiding the real error from the operator).
  local nginx_output nginx_failed=0
  # Wrap in `if` so set -e doesn't abort on a non-zero exit before we capture
  # and surface the output.
  if ! nginx_output=$(dc run --rm --no-deps "$nginx_service" nginx -t 2>&1); then
    nginx_failed=1
  fi
  echo "$nginx_output" | _log_cmd
  if [ "$nginx_failed" -eq 1 ]; then
    dstatus nginx status=failed reason=config-test-failed
    dfail ""
    dfail "Nginx config test failed. Common causes:"
    dfail "  • SSL cert or key file missing at the path mounted into the container"
    dfail "  • Syntax error in nginx config template"
    dfail "  • Environment variable not set (check .env and COMPOSE_FILE)"
    dfail ""
    dfail "nginx -t output:"
    while IFS= read -r line; do
      dfail "  $line"
    done <<< "$nginx_output"
    # Return rather than ddie so the caller can trigger rollback before exiting.
    return 1
  fi

  dstatus nginx status=ok
  dok "Nginx config test passed"

  # Deliberately do NOT touch the running nginx container here. A config-diff
  # check used to `dc rm -fs` nginx at this point, but it was doubly broken:
  #   1. The "newly rendered" config was captured with `dc run ... sh -c cat`,
  #      and the nginx image entrypoint only runs its /docker-entrypoint.d/
  #      templating (envsubst) when the command is nginx itself — so the
  #      comparison saw the stock default.conf, ALWAYS differed, and nginx was
  #      force-removed ~3s into every deploy (70/70 recent runs). That kill
  #      dropped the admin deploy terminal's SSE connection before a single
  #      log line reached the browser (#487).
  #   2. It was redundant: compose_up_with_rollback runs `dc down` + `up -d
  #      --build`, so nginx is always recreated with fresh config at Phase 5.
  # Keeping nginx alive through pre-flight lets steps 1-12 stream to the admin
  # terminal; the frontend's restart/recover handling covers the Phase 5 drop.
}

# ── Schema apply ─────────────────────────────────────────────────────────────
# Applies schema.sql to the running postgres container. Safe to re-run — all
# statements use IF NOT EXISTS / IF NOT. Called after compose up so the DB is
# guaranteed to be healthy before we attempt the psql connection.

# psql -f carries on after a failed statement and still exits 0, so look for errors
# in its output (#610). Carrying on is deliberate: the other tables still get created.
apply_schema() {
  dsection "Phase 5b: applying DB schema"
  local postgres_service="${POSTGRES_SERVICE:-postgres}" db="${DB_NAME:-portfolio_prod}" out rc=0 errors

  # Hide "already exists, skipping" notices; warnings and errors still show (#610)
  out=$(dc exec -T -e PGOPTIONS="-c client_min_messages=warning" "$postgres_service" \
      psql -U "${DB_USER:-postgres}" -d "$db" \
      -f /docker-entrypoint-initdb.d/01-schema.sql 2>&1) || rc=$?
  printf '%s\n' "$out" >> "$LOG_FILE"
  errors=$(grep -E '(ERROR|FATAL|PANIC):' <<< "$out" || true)

  if [ "$rc" -ne 0 ] || [ -n "$errors" ]; then
    dstatus schema status=warn reason=apply-failed db="$db"
    dwarn "Schema apply failed on ${db} — tables or columns may be missing: ${errors:-psql exited $rc}"
    dwarn "Full output: $LOG_FILE"
  else
    dstatus schema status=ok
    dok "Schema applied successfully"
  fi
}

# ── AI lab queue dir

# Create ~/ai-lab-queue as the deploying user before compose up (#642). The
# backend bind-mounts it; if it is missing Docker creates it root-owned and the
# claude-lab daemon (runs as this user) can no longer write status.json.
ensure_ai_lab_queue_dir() {
  local dir="${HOME}/ai-lab-queue" owner
  if [ -d "$dir" ]; then
    dstatus ai-lab-queue exists dir="$dir"
  else
    mkdir -p "$dir"
    dstatus ai-lab-queue created dir="$dir"
  fi
  owner=$(stat -c %u "$dir" 2>/dev/null || echo "")
  if [ -n "$owner" ] && [ "$owner" != "$(id -u)" ]; then
    dwarn "[deploy:ai-lab-queue] $dir is owned by uid $owner, not $(id -un) — the claude-lab daemon cannot write to it. Fix: sudo chown -R $(id -un): $dir"
  fi
}

# ── Ollama container (#651)

# Ollama runs outside the Compose stacks (scripts/config/ollama.sh). Nothing
# else notices when it doesn't come back after a Docker restart or a driver
# update (it was down 6 days in 2026-12), so every deploy, dev and prod, checks
# it after compose up:
#   missing  → recreate it with the pinned settings (models volume reused)
#   stopped  → docker start
#   running  → GET /api/version from the host, and check its port bindings
# Warning only: always returns 0, never a rollback — the site works without
# Ollama (AI drafts fall back to the Anthropic API). Never pulls an image.
# OLLAMA_ENSURE=0 turns it off (e.g. a host without Ollama).
# Logs: [deploy:ollama] status=ok|started|recreated|failed|skipped reason=…

# _ollama_api_version [tries] — prints the version from GET /api/version on
# loopback; returns 1 if it never answers.
_ollama_api_version() {
  local tries="${1:-1}" i body
  for ((i = 1; i <= tries; i++)); do
    if body=$(curl -s --max-time 3 "http://127.0.0.1:${OLLAMA_PORT}/api/version" 2>/dev/null) \
        && [[ "$body" == *'"version"'* ]]; then
      sed -n 's/.*"version" *: *"\([^"]*\)".*/\1/p' <<< "$body"
      return 0
    fi
    [ "$i" -lt "$tries" ] && sleep "${OLLAMA_API_WAIT:-2}"
  done
  return 1
}

# _ollama_is_gpu_error <text> — true for the errors a GPU container gets when
# the NVIDIA driver/runtime isn't ready (e.g. the 2026-12-18 upgrade:
# "/run/nvidia-persistenced/socket: no such file or directory").
_ollama_is_gpu_error() {
  grep -qiE 'nvidia|gpu|nvml|could not select device driver|cdi' <<< "$1"
}

# _ollama_report_failure <action> <output> — classify a failed start/run and
# print the fix. GPU errors need a reboot, which a deploy can't do.
_ollama_report_failure() {
  local action="$1" out="$2" state_err
  state_err=$(docker inspect --type container --format '{{.State.Error}}' "$OLLAMA_CONTAINER" 2>/dev/null || true)
  local detail="${state_err:-$out}"
  detail=$(tr '\n' ' ' <<< "$detail" | cut -c1-300)
  if _ollama_is_gpu_error "$out $state_err"; then
    dstatus ollama status=failed reason=gpu action="$action"
    dwarn "[deploy:ollama] $OLLAMA_CONTAINER failed to $action: GPU not available — reboot needed for GPU containers. Last error: $detail"
    dwarn "[deploy:ollama] Fix: reboot the server (or: sudo systemctl restart nvidia-persistenced), then: docker start $OLLAMA_CONTAINER. RUNBOOK: 'GPU container won't start after a driver update'."
  else
    dstatus ollama status=failed reason="${action}-failed"
    dwarn "[deploy:ollama] $OLLAMA_CONTAINER failed to $action. Last error: $detail"
    dwarn "[deploy:ollama] Check: docker logs --tail=50 $OLLAMA_CONTAINER ; docker inspect --format '{{.State.Error}}' $OLLAMA_CONTAINER"
  fi
}

# _ollama_check_bindings — WARN if the API is published anywhere other than
# loopback / docker0 (all interfaces would expose it to the LAN, #649).
_ollama_check_bindings() {
  local ips bad="" ip
  ips=$(docker inspect --type container \
      --format '{{range $p, $b := .HostConfig.PortBindings}}{{range $b}}[{{.HostIp}}] {{end}}{{end}}' \
      "$OLLAMA_CONTAINER" 2>/dev/null || true)
  for ip in $ips; do
    ip="${ip#[}"; ip="${ip%]}"
    [[ " $OLLAMA_BIND_IPS " == *" $ip "* ]] || bad+="${ip:-0.0.0.0(all)} "
  done
  if [ -n "$bad" ]; then
    dstatus ollama-bindings status=warn bad="${bad% }"
    dwarn "[deploy:ollama] $OLLAMA_CONTAINER publishes port $OLLAMA_PORT on ${bad% } — only ${OLLAMA_BIND_IPS// / and } are allowed (it would be reachable from the LAN, #649)."
    dwarn "[deploy:ollama] Recreate it (models are kept in the '$OLLAMA_VOLUME' volume): docker rm -f $OLLAMA_CONTAINER && $(ollama_run_command)"
    return 1
  fi
  return 0
}

ensure_ollama() {
  if [ "${OLLAMA_ENSURE:-1}" = "0" ]; then
    dstatus ollama status=skipped reason=disabled
    return 0
  fi
  local conf="${_DEPLOY_LIB_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}/../config/ollama.sh"
  if [ ! -f "$conf" ]; then
    dstatus ollama status=failed reason=config-missing
    dwarn "[deploy:ollama] $conf not found — Ollama not checked"
    return 0
  fi
  # shellcheck source=../config/ollama.sh
  . "$conf"

  local state out version
  state=$(docker inspect --type container --format '{{.State.Status}}' "$OLLAMA_CONTAINER" 2>/dev/null) || state=missing

  if _dry_run; then
    dstatus ollama status=dry-run state="$state"
    return 0
  fi

  case "$state" in
    missing)
      if ! docker image inspect "$OLLAMA_IMAGE" >/dev/null 2>&1; then
        dstatus ollama status=failed reason=image-missing image="$OLLAMA_IMAGE"
        dwarn "[deploy:ollama] No $OLLAMA_CONTAINER container, and the pinned image $OLLAMA_IMAGE isn't on this host. Deploys never pull images."
        dwarn "[deploy:ollama] Fix: docker pull $OLLAMA_IMAGE && $(ollama_run_command)"
        return 0
      fi
      local args
      mapfile -t args < <(ollama_run_args)
      dinfo "[deploy:ollama] no $OLLAMA_CONTAINER container — recreating: $(ollama_run_command)"
      if ! out=$(docker run --pull never "${args[@]}" 2>&1); then
        printf '%s\n' "$out" >> "$LOG_FILE"
        _ollama_report_failure run "$out"
        return 0
      fi
      printf '%s\n' "$out" >> "$LOG_FILE"
      state=recreated
      ;;
    running)
      ;;
    exited|created|dead)
      dinfo "[deploy:ollama] $OLLAMA_CONTAINER is $state — starting it"
      if ! out=$(docker start "$OLLAMA_CONTAINER" 2>&1); then
        printf '%s\n' "$out" >> "$LOG_FILE"
        _ollama_report_failure start "$out"
        return 0
      fi
      state=started
      ;;
    *)
      # restarting (crash loop), paused, removing: report, don't interfere
      dstatus ollama status=failed reason="state-${state}"
      dwarn "[deploy:ollama] $OLLAMA_CONTAINER is '$state' — not touched. Last error: $(docker inspect --type container --format '{{.State.Error}}' "$OLLAMA_CONTAINER" 2>/dev/null || echo unknown)"
      dwarn "[deploy:ollama] Check: docker logs --tail=50 $OLLAMA_CONTAINER"
      return 0
      ;;
  esac

  _ollama_check_bindings || true

  local tries=1
  [ "$state" = running ] || tries="${OLLAMA_API_TRIES:-10}"
  if version=$(_ollama_api_version "$tries"); then
    case "$state" in
      running) dstatus ollama status=ok version="$version" ;;
      *)       dstatus ollama status="$state" version="$version"
               dwarn "[deploy:ollama] $OLLAMA_CONTAINER was not running — $state it (now answering, version $version)" ;;
    esac
  else
    dstatus ollama status=failed reason=api-unreachable state="$state"
    dwarn "[deploy:ollama] $OLLAMA_CONTAINER is up ($state) but http://127.0.0.1:${OLLAMA_PORT}/api/version doesn't answer. Check: docker logs --tail=50 $OLLAMA_CONTAINER"
  fi
  return 0
}

# ── Compose and rollback ───────────────────────────────────────────────────────

compose_up_with_rollback() {
  local service_name="$1"   # e.g. backend

  dsection "Phase 5: building and starting services"
  # Warn about any containers from this compose project that are no longer
  # defined in the current compose file — these are orphans from a service
  # rename (e.g. postgres → postgres-dev). --remove-orphans below stops them,
  # but surfacing them first gives a clear record of what was cleaned up.
  local running_services defined_services
  running_services=$(dc ps --all --format '{{.Service}}' 2>/dev/null | sort -u || true)
  defined_services=$(dc config --services 2>/dev/null | sort -u || true)
  if [ -n "$running_services" ] && [ -n "$defined_services" ]; then
    while IFS= read -r svc; do
      [ -z "$svc" ] && continue
      if ! echo "$defined_services" | grep -qxF "$svc"; then
        dwarn "Orphan container detected: service '$svc' (not in current compose file — will be removed)"
      fi
    done <<< "$running_services"
  fi

  dinfo "Stopping existing stack before rebuild..."
  dc down --remove-orphans 2>&1 | _log_cmd || true

  # Pass commit SHA to nginx container so sub_filter can cache-bust JS module imports in HTML
  DEPLOY_VERSION=$(git -C "$REPO_DIR" rev-parse --short HEAD 2>/dev/null || echo "dev")
  export DEPLOY_VERSION
  dinfo "DEPLOY_VERSION=$DEPLOY_VERSION"

  ensure_ai_lab_queue_dir

  dinfo "Running: docker compose -f $COMPOSE_FILE up -d --build"

  if ! dc up -d --build 2>&1 | _log_cmd; then
    dstatus compose status=failed service="$service_name"
    dfail "docker compose up failed. Container logs for $service_name:"
    dc logs --tail=40 "$service_name" 2>&1 | mask_ips | tee -a "$LOG_FILE" || true
    _do_rollback "docker compose up failed"
    ddie "Deploy failed — see above for details."
  fi

  # If NGINX_SERVICE is set, verify it actually started — nginx exits immediately
  # on config errors, so catching it here avoids a silent 60s health check timeout.
  if [ -n "${NGINX_SERVICE:-}" ]; then
    sleep 2  # allow nginx to finish initialising or fail-fast
    local nginx_state
    nginx_state=$(dc ps --format '{{.State}}' "$NGINX_SERVICE" 2>/dev/null \
      || dc ps "$NGINX_SERVICE" 2>/dev/null | awk 'NR==2{print $4}' \
      || echo "unknown")

    if [[ "$nginx_state" != "running" ]]; then
      dstatus compose status=failed service="$NGINX_SERVICE" reason="nginx-not-running state=${nginx_state}"
      dfail "Nginx container is not running (state: $nginx_state)"
      dfail ""
      dfail "Nginx logs:"
      dc logs --tail=30 "$NGINX_SERVICE" 2>&1 | mask_ips | tee -a "$LOG_FILE" || true
      _do_rollback "nginx failed to start"
      ddie "Nginx failed to start — check the nginx config and cert paths above."
    fi

    dok "Nginx container is running"
  fi

  dstatus compose status=ok service="$service_name"
}
