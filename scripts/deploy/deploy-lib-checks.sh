#!/usr/bin/env bash
# This file is sourced by deploy-lib.sh — do not execute directly.
# set -euo pipefail is inherited from the parent shell.

check_port_availability() {
  # Checks that all ports required by nginx are free on the host before Docker
  # tries to bind them. Reports the holding process by name so the operator
  # knows exactly what to kill. Backend port is intentionally excluded — it is
  # no longer bound to the host (health checks go through nginx).
  local ports=("$@")
  local blocked=0

  dsection "Pre-flight: port availability"

  for port in "${ports[@]}"; do
    local holder
    # ss is available on all modern Ubuntu/Debian; grep the LISTEN state only.
    holder=$(ss -tlnp 2>/dev/null | awk -v p=":${port} " '$0 ~ p {match($0, /users:\(\("[^"]+/, a); gsub(/users:\(\("|".*/, "", a[0]); print a[0]; exit}')
    if [ -n "$holder" ]; then
      dstatus port-check status=blocked port="$port" process="$holder"
      dwarn "Port $port is already bound by: $holder"
      blocked=1
    else
      dstatus port-check status=free port="$port"
    fi
  done

  if [ "$blocked" -eq 1 ]; then
    dfail "One or more required ports are in use. Free them before deploying."
    dfail "Find the process: sudo lsof -i :<port>"
    return 1
  fi
}

check_disk_space() {
  local min_gb="${1:-1}"
  local min_kb=$(( min_gb * 1024 * 1024 ))
  local target_dir="${REPO_DIR:-$HOME}"
  local free_kb

  dsection "Pre-build disk space check"

  free_kb=$(df -k "$target_dir" 2>/dev/null | awk 'NR==2 {print $4}')
  if [ -z "$free_kb" ]; then
    dstatus disk status=unknown reason=df-failed
    dwarn "Could not determine free disk space — continuing anyway."
    return 0
  fi

  local free_gb=$(( free_kb / 1024 / 1024 ))
  local free_mb=$(( free_kb / 1024 ))

  if [ "$free_kb" -lt "$min_kb" ]; then
    dstatus disk status=low free="${free_mb}MB" min="${min_gb}GB"
    dwarn "Low disk space: ${free_mb}MB free (recommended ≥ ${min_gb}GB for Docker builds)."
    dwarn "Docker image builds may fail. Free space on $(df -k "$target_dir" | awk 'NR==2{print $6}') before retrying."
    dwarn "Continuing — this is a warning, not a hard stop."
  else
    dstatus disk status=ok free="${free_gb}GB"
    dok "Disk space OK: ${free_gb}GB free on $(df -k "$target_dir" | awk 'NR==2{print $6}')"
  fi
}

# Delete client_errors rows older than 30 days. A failure warns but never blocks
# the deploy. Keep this to one statement: psql -c runs several as one transaction,
# so an error in a later one silently undoes the delete (#593).
prune_client_errors() {
  local postgres_service="${POSTGRES_SERVICE:-postgres}" db="${DB_NAME:-portfolio_prod}" out
  if out=$(dc exec -T "$postgres_service" \
      psql -X -U "${DB_USER:-postgres}" -d "$db" -c \
      "DELETE FROM client_errors WHERE received_at < NOW() - INTERVAL '30 days'" 2>&1) \
    && [[ "$out" =~ DELETE\ ([0-9]+) ]]; then
    dstatus client-errors status=ok deleted="${BASH_REMATCH[1]}"
    dinfo "client_errors pruned — ${BASH_REMATCH[1]} rows older than 30 days removed"
  else
    dstatus client-errors status=warn reason=prune-failed db="$db"
    dwarn "client_errors prune failed on ${db} — old rows were not removed: ${out//$'\n'/ }"
  fi
}

# Warn if the public DNS A record for DOMAIN doesn't match the server's current
# public IP. Runs as a warning-only preflight — a mismatch means traffic is
# going to the wrong server but it shouldn't block the deploy itself.
# Requires: DOMAIN env var set, dig available (dnsutils), curl available.
check_ddns_sync() {
  local domain="${DOMAIN:-}"

  if [ -z "$domain" ]; then
    dwarn "DDNS check skipped — DOMAIN not set"
    return 0
  fi

  dsection "DDNS sync check"

  if ! command -v dig >/dev/null 2>&1; then
    dwarn "dig not found — install dnsutils to enable DDNS check: sudo apt install dnsutils"
    return 0
  fi

  local public_ip dns_ip
  public_ip=$(curl -s --max-time 5 ifconfig.me 2>/dev/null || echo "")
  dns_ip=$(dig +short "$domain" @8.8.8.8 2>/dev/null | tail -1 || echo "")

  if [ -z "$public_ip" ]; then
    dwarn "Could not determine server public IP — skipping DDNS check"
    return 0
  fi

  if [ -z "$dns_ip" ]; then
    dwarn "Could not resolve DNS for $domain — skipping DDNS check"
    return 0
  fi

  dinfo "Server public IP : $public_ip"
  dinfo "DNS A record     : $dns_ip (for $domain)"

  if [ "$public_ip" = "$dns_ip" ]; then
    dstatus ddns status=ok domain="$domain"
    dok "DDNS in sync: $domain → $public_ip ✓"
  else
    dstatus ddns status=mismatch domain="$domain"
    dwarn "DDNS out of sync: $domain resolves to $dns_ip but server IP is $public_ip"
    dwarn "Traffic may be going to the wrong server."
    dwarn "Run: sudo ddclient -daemon=0 -verbose -noquiet"
    dwarn "Or update manually in Namecheap Advanced DNS."
    dwarn "Continuing deploy — site may be unreachable externally until DNS is fixed."
  fi
}

# Detect the primary non-loopback IPv4 address and write it into ENV_FILE when
# LAN_IP is unset or still a placeholder. Dev-only: prod uses a public domain.
# Reads: LAN_IP, PLACEHOLDER_PATTERNS, ENV_FILE. Exports LAN_IP on success.
auto_detect_lan_ip() {
  local current="${LAN_IP:-}"
  local is_placeholder=0

  if [ -z "$current" ]; then
    is_placeholder=1
  else
    for pattern in "${PLACEHOLDER_PATTERNS[@]}"; do
      if [[ "$current" == *"$pattern"* ]]; then
        is_placeholder=1
        break
      fi
    done
  fi

  if [ "$is_placeholder" = "0" ]; then
    dstatus lan-ip status=ok reason=already-configured
    return 0
  fi

  dinfo "LAN_IP is unset or a placeholder — attempting auto-detection..."

  local detected
  # ip route is most reliable on Ubuntu; hostname -I is the fallback
  detected=$(ip route get 1.1.1.1 2>/dev/null | awk '/src/{for(i=1;i<=NF;i++) if($i=="src") print $(i+1)}' | head -1)
  if [ -z "$detected" ]; then
    detected=$(hostname -I 2>/dev/null | awk '{print $1}')
  fi

  if [ -z "$detected" ] || [[ "$detected" == "127."* ]]; then
    dstatus lan-ip status=failed reason=no-non-loopback-ip
    dwarn "Could not detect a non-loopback LAN IP — set LAN_IP manually in $ENV_FILE"
    return 0
  fi

  dinfo "Detected LAN IP: $detected"

  if _dry_run; then
    # Used for this run's checks only; .env is left as it is
    export LAN_IP="$detected"
    dstatus lan-ip status=detected reason=dry-run-not-written
    dinfo "Dry run: .env not changed — a real deploy would write LAN_IP=$detected to $ENV_FILE"
    return 0
  fi

  if grep -qE '^LAN_IP=' "$ENV_FILE" 2>/dev/null; then
    sed -i "s|^LAN_IP=.*|LAN_IP=${detected}|" "$ENV_FILE"
  else
    echo "LAN_IP=${detected}" >> "$ENV_FILE"
  fi

  export LAN_IP="$detected"
  dstatus lan-ip status=detected reason=written-to-env
  dok "LAN_IP set to $detected in $ENV_FILE"
}

# Warn if UFW is active but has no rule allowing the given port.
# Non-fatal — missing a rule is surfaced as a warning, not a deploy failure,
# since UFW may simply not be installed or the rule may use a different subnet.
# Usage: check_ufw_port <port>
check_ufw_port() {
  local port="${1:?check_ufw_port requires a port argument}"

  dsection "Checking firewall (UFW) for port $port"

  if ! command -v ufw &>/dev/null; then
    dstatus firewall status=skipped reason=ufw-not-installed
    dinfo "UFW not installed — skipping firewall check"
    return 0
  fi

  local ufw_status
  if ! ufw_status=$(try_root ufw status 2>/dev/null); then
    dstatus firewall status=skipped reason=needs-root-no-passwordless-sudo
    dinfo "Skipping UFW check — needs root and passwordless sudo is unavailable in this non-interactive deploy."
    dinfo "To enable the check, allow just this read-only command without a password:"
    dinfo "  echo \"\$USER ALL=(root) NOPASSWD: /usr/sbin/ufw status\" | sudo tee /etc/sudoers.d/deploy-ufw-status"
    return 0
  fi

  if echo "$ufw_status" | grep -q "$port"; then
    dstatus firewall status=ok port="$port"
    dok "UFW rule for port $port is present"
  else
    dstatus firewall status=warn port="$port" reason=no-rule
    dwarn "No UFW rule found for port $port."
    dwarn "The dev site may not be reachable from other LAN devices."
    dwarn "To open port $port to your LAN:"
    dwarn "  sudo ufw allow from 192.168.0.0/16 to any port $port comment 'Dev site LAN-only'"
    dwarn "Continuing anyway — this is a warning, not an error."
  fi
}

# Non-fatal: warns if scheduled backups are not configured or recent backup
# files are missing. Runs post-deploy so it surfaces in every deploy log.
# Checks:
#   1. A cron job or systemd timer referencing a backup script exists.
#   2. Recent backup files exist under ~/backups (within 2 days).
# Both checks are warn-only — missing backups don't block a deploy, but the
# warning is logged loudly so it cannot be silently ignored. (#164)
check_backup_health() {
  dsection "Backup health check"
  local ok=1
  # Scan the parent ~/backups tree rather than BACKUP_DIR from the deploy env.
  # The cron job always runs from ~/MyPortfolioSite and resolves its own BACKUP_DIR
  # from the prod .env — which may differ from the dev deploy env. Scanning the
  # parent with maxdepth 2 finds files under prod/, dev/, or a flat layout.
  local backup_dir="${HOME}/backups"
  local max_age_days=2

  # ── Check 1: cron/systemd timer configured ───────────────────────────────
  local cron_found=0
  if crontab -l 2>/dev/null | grep -q "db-backup"; then
    cron_found=1
  elif systemctl list-timers --all 2>/dev/null | grep -q "db-backup"; then
    cron_found=1
  fi

  local cron_entry="0 2 * * * ${REPO_DIR}/scripts/backup/db-backup.sh >> ${HOME}/backup.log 2>&1"

  if [ "$cron_found" = "1" ]; then
    dstatus backup-schedule status=ok
    dok "Backup schedule: cron/timer found ✓"
  else
    local install_cron=0
    if [ "${AUTO_YES:-0}" = "1" ]; then
      install_cron=1
    elif [ -t 0 ]; then
      printf "\n[backup] No backup cron job found. Install one now? [Y/n] "
      read -r answer
      [[ "$answer" =~ ^[Yy]?$ ]] && install_cron=1
    fi

    if [ "$install_cron" = "1" ]; then
      (crontab -l 2>/dev/null; echo "$cron_entry") | crontab -
      if crontab -l 2>/dev/null | grep -q "db-backup"; then
        dstatus backup-schedule status=installed
        dok "Installed backup cron: ${cron_entry}"
      else
        dstatus backup-schedule status=warn
        dwarn "Cron install attempted but could not be verified — add manually: crontab -e"
        dwarn "  ${cron_entry}"
        ok=0
      fi
    else
      dstatus backup-schedule status=warn
      dwarn "No backup cron job found — add manually: crontab -e"
      dwarn "  ${cron_entry}"
      ok=0
    fi
  fi

  # ── Check 2: backup directory exists (create if missing) (#352) ─────────
  # Sanity check: BACKUP_DIR must be under the current user's home. A path
  # like /home/ak/backups synced from a template with a hardcoded username
  # will fail mkdir for any other SSH user — catch it early with a clear fix.
  if [[ "$backup_dir" == /home/* ]] && [[ "$backup_dir" != "$HOME"* ]]; then
    dstatus backup-files status=warn dir="$backup_dir"
    dwarn "BACKUP_DIR (${backup_dir}) belongs to a different user (running as: $(whoami))."
    dwarn "Update BACKUP_DIR in .env — suggested value: ${HOME}/backups"
    ok=0
  elif [ ! -d "$backup_dir" ]; then
    local create=0
    if [ "${AUTO_YES:-0}" = "1" ]; then
      create=1
    elif [ -t 0 ]; then
      printf "\n[backup] Backup directory %s does not exist. Create it now? [Y/n] " "$backup_dir"
      read -r answer
      [[ "$answer" =~ ^[Yy]?$ ]] && create=1
    fi

    if [ "$create" = "1" ]; then
      if mkdir -p "$backup_dir" 2>/dev/null; then
        dstatus backup-files status=created dir="$backup_dir"
        dok "Created backup directory: ${backup_dir}"
        dinfo "Add the backup cron job if not already present:"
        dinfo "  crontab -e"
        dinfo "  ${cron_entry}"
      else
        dstatus backup-files status=warn dir="$backup_dir"
        dwarn "Could not create ${backup_dir} — permission denied."
        dwarn "Set BACKUP_DIR to a writable path in .env, e.g. ${HOME}/backups"
        ok=0
      fi
    else
      dstatus backup-files status=warn dir="$backup_dir"
      dwarn "Backup directory ${backup_dir} does not exist — backups not configured (#164)"
      ok=0
    fi
  fi

  # ── Check 3: recent backup files exist ───────────────────────────────────
  if [ -d "$backup_dir" ]; then
    local recent
    recent=$(find "$backup_dir" -maxdepth 2 -name "*.sql*" -o -name "*.dump" -o -name "*.tar*" \
      2>/dev/null | xargs -r ls -t 2>/dev/null | head -1)
    if [ -n "$recent" ]; then
      local age_days
      age_days=$(( ( $(date +%s) - $(stat -c %Y "$recent" 2>/dev/null || echo 0) ) / 86400 ))
      if [ "$age_days" -le "$max_age_days" ]; then
        dstatus backup-files status=ok age_days="$age_days"
        dok "Most recent backup: $(basename "$recent") (${age_days}d ago) ✓"
      else
        dstatus backup-files status=warn age_days="$age_days"
        dwarn "Most recent backup is ${age_days} days old (threshold: ${max_age_days}d) — check backup job (#164)"
        ok=0
      fi
    else
      local run_backup=0
      if [ "${AUTO_YES:-0}" = "1" ]; then
        run_backup=1
      elif [ -t 0 ]; then
        printf "\n[backup] No backup files found. Run an initial backup now? [Y/n] "
        read -r answer
        [[ "$answer" =~ ^[Yy]?$ ]] && run_backup=1
      fi

      if [ "$run_backup" = "1" ]; then
        dinfo "Running initial backup..."
        local timestamp
        timestamp=$(date +%Y%m%d-%H%M%S)
        local db_backup="${backup_dir}/portfolio-${timestamp}.sql.gz"
        if dc exec -T postgres \
            pg_dump -U "${DB_USER:-postgres}" "${DB_NAME:-portfolio}" \
            2>/dev/null | gzip > "$db_backup" && [ -s "$db_backup" ]; then
          chmod 600 "$db_backup"   # the whole database: owner-only, as db-backup.sh does (#587)
          dstatus backup-files status=ok dir="$backup_dir"
          dok "Initial backup created: $(basename "$db_backup") ($(du -sh "$db_backup" | cut -f1))"
        else
          rm -f "$db_backup"
          dstatus backup-files status=warn dir="$backup_dir"
          dwarn "Initial backup failed — check containers are healthy and DB credentials are correct"
          ok=0
        fi
      else
        dstatus backup-files status=warn dir="$backup_dir"
        dwarn "No backup files found in ${backup_dir} — backups may never have run (#164)"
        ok=0
      fi
    fi
  fi

  if [ "$ok" = "0" ]; then
    dwarn "Backup health: one or more checks failed — see RUNBOOK.md §Backups to set up automated backups"
  fi
}

# Non-fatal but loud: inspects the Let's Encrypt cert prod nginx is actually
# serving, plus the renewal machinery around it. Added after the prod cert
# silently expired for ~4.5 months because certbot was never installed after
# the SSD migration and nothing looked at expiry (#554).
# Checks:
#   1. Days until the served cert expires. certbot renews at 30 days left, so
#      under 21 means renewal is failing (WARN); expired is an ERROR line.
#   2. A certbot systemd timer exists (snap.certbot.renew.timer or certbot.timer).
#   3. The pre/post hooks that free port 80 for the standalone authenticator
#      are installed and executable.
# Fix for 2+3: bash scripts/infra/install-certbot-hooks.sh
# Does not block the deploy — a failed deploy won't renew a cert.
# True if a subjectAltName list as `openssl x509 -ext subjectAltName` prints it
# ("DNS:a.example, DNS:*.b.example") covers name. Case doesn't matter, and a
# wildcard covers exactly one extra label, as browsers apply it.
cert_covers_name() {
  local list="${1,,}" name="${2,,}" entry first
  local IFS=','
  for entry in $list; do
    entry="${entry//[[:space:]]/}"
    entry="${entry#dns:}"
    [ "$entry" = "$name" ] && return 0
    if [[ "$entry" == '*.'* ]]; then
      first="${name%%.*}"
      [ -n "$first" ] && [ "$name" = "${first}.${entry#\*.}" ] && return 0
    fi
  done
  return 1
}

check_ssl_cert_health() {
  dsection "SSL certificate health"
  local host="${DOMAIN:-}" port="${NGINX_PORT:-443}" warn_days=21 ok=1

  if [ -z "$host" ]; then
    dstatus ssl-cert status=skip reason=no-domain
    dwarn "SSL check skipped — DOMAIN is not set"
    return 0
  fi

  # ── Check 1: served cert expiry ──
  local cert end_date=""
  cert=$(echo | timeout 10 openssl s_client -connect "localhost:${port}" -servername "$host" 2>/dev/null \
    | openssl x509 2>/dev/null) || true
  [ -n "$cert" ] && { end_date=$(openssl x509 -noout -enddate <<<"$cert" 2>/dev/null | cut -d= -f2) || true; }
  if [ -z "$end_date" ]; then
    dstatus ssl-cert status=warn reason=no-cert host="$host" port="$port"
    dwarn "Could not read the TLS cert served on localhost:${port} for ${host} — is nginx up?"
    ok=0
  else
    local days_left
    days_left=$(( ( $(date -d "$end_date" +%s) - $(date +%s) ) / 86400 ))
    if [ "$days_left" -lt 0 ]; then
      dstatus ssl-cert status=expired host="$host" expires="$end_date" days_left="$days_left"
      dfail "TLS cert for ${host} EXPIRED ${end_date} ($(( -days_left )) days ago) — visitors get browser errors"
      dfail "Renew: sudo certbot renew --cert-name ${host}   (see PROD_ENVIRONMENT.md §SSL renewal)"
      ok=0
    elif [ "$days_left" -lt "$warn_days" ]; then
      dstatus ssl-cert status=warn host="$host" expires="$end_date" days_left="$days_left"
      dwarn "TLS cert for ${host} expires in ${days_left} days (${end_date}) — auto-renewal should have run by now"
      dwarn "Check: sudo certbot renew --dry-run ; sudo journalctl -u snap.certbot.renew.service"
      ok=0
    else
      dstatus ssl-cert status=ok host="$host" expires="$end_date" days_left="$days_left"
      dok "TLS cert for ${host} valid for ${days_left} more days ✓"
    fi
  fi

  # ── Check 2: the cert names every public name prod nginx answers to (#608) ──
  # Those are DOMAIN and www.DOMAIN (server_name in nginx-portfolio.conf.template).
  if [ -n "$cert" ]; then
    local sans name missing_names=""
    sans=$(openssl x509 -noout -ext subjectAltName <<<"$cert" 2>/dev/null | tail -n +2) || true
    for name in "$host" "www.${host}"; do
      cert_covers_name "$sans" "$name" || missing_names="${missing_names:+$missing_names }$name"
    done
    if [ -n "$missing_names" ]; then
      dstatus ssl-cert-names status=warn host="$host" missing="${missing_names// /,}"
      dwarn "TLS cert for ${host} doesn't cover: ${missing_names} — visitors using that address get a name-mismatch warning"
      dwarn "Fix (reissues with every name; prod down up to a minute): bash ~/MyPortfolioSite/scripts/infra/install-certbot-hooks.sh"
      ok=0
    else
      dstatus ssl-cert-names status=ok host="$host"
      dok "TLS cert covers ${host} and www.${host} ✓"
    fi
  fi

  # ── Check 3: renewal timer ──
  if systemctl list-timers --all 2>/dev/null | grep -q "certbot"; then
    dstatus ssl-renew-timer status=ok
    dok "certbot renewal timer present ✓"
  else
    dstatus ssl-renew-timer status=missing
    dwarn "No certbot systemd timer — certs will NOT auto-renew. Fix: bash scripts/infra/install-certbot-hooks.sh"
    ok=0
  fi

  # ── Check 4: port-80 hooks ──
  local hook missing=0
  for hook in /etc/letsencrypt/renewal-hooks/pre/stop-nginx.sh /etc/letsencrypt/renewal-hooks/post/start-nginx.sh; do
    if [ ! -x "$hook" ]; then
      dstatus ssl-renew-hook status=missing hook="$hook"
      dwarn "Renewal hook missing or not executable: ${hook}"
      missing=1
    fi
  done
  if [ "$missing" = "1" ]; then
    dwarn "Without the hooks, renewal fails (nginx holds port 80). Fix: bash scripts/infra/install-certbot-hooks.sh"
    ok=0
  else
    dstatus ssl-renew-hook status=ok
    dok "certbot nginx stop/start hooks installed ✓"
  fi

  if [ "$ok" = "0" ]; then
    dwarn "SSL health: one or more checks failed — see PROD_ENVIRONMENT.md §SSL renewal"
  fi
}

# ── Deploy daemon refresh (#629 review) ───────────────────────────────────────
# systemd runs an installed copy of the deploy daemon (~/.local/lib/deploy-daemon/
# current), not the one in a checkout the daemon itself switches between
# branches. It is refreshed only from released code: here, after a clean prod
# deploy, from the prod repo on main. Never fatal — the deploy has already
# succeeded; a failure is a WARN with the installer's reason. The running
# daemon keeps its old code until it is restarted (the installer says so).
refresh_deploy_daemon() {
  [ "$DEPLOY_ENV" = "prod" ] || return 0
  dsection "Deploy daemon install"
  local installer="$REPO_DIR/scripts/deploy/install-deploy-daemon.sh"
  local on
  on=$(git -C "$REPO_DIR" symbolic-ref --quiet --short HEAD 2>/dev/null || true)
  if [ "$on" != "main" ]; then
    dwarn "Deploy daemon not refreshed: $REPO_DIR is on '${on:-detached HEAD}', not main"
    dstatus daemon-install status=skipped reason=not-on-main branch="${on:-detached}"
    return 0
  fi
  if [ ! -f "$installer" ]; then
    dstatus daemon-install status=skipped reason=no-installer
    return 0
  fi
  local out rc=0
  out=$(bash "$installer" --source "$REPO_DIR" 2>&1) || rc=$?
  printf '%s\n' "$out" | _log_cmd
  if [ "$rc" -ne 0 ]; then
    dwarn "Deploy daemon not refreshed (installer exit $rc) — see the [deploy-daemon-install] lines above"
    dstatus daemon-install status=failed rc="$rc"
  elif grep -q '\] installed release=' <<<"$out"; then
    dwarn "Deploy daemon code changed — restart it to load the new copy: sudo systemctl restart deploy-daemon"
    dstatus daemon-install status=installed restart=needed
  else
    dstatus daemon-install status=up-to-date
  fi
  return 0
}

# ── Claude session / AI Lab refresh (#642) ────────────────────────────────────
# The launcher and the AI Lab daemon run as installed copies in
# ~/.local/lib/claude-session (outside every checkout, so a branch switch in the
# dev repo can't change what runs at boot). Same rule as the deploy daemon:
# refreshed only after a clean prod deploy, from the prod repo on main. Uses
# install-claude-session.sh --refresh: copies changed scripts, restarts
# claude-lab only if the daemon changed (never the Claude session), never
# rewrites the settings, never uses sudo. Not installed → skipped. Never fatal.
# A dev deploy can also run it from the deployed branch: install_host_scripts.

# Reads a `install-claude-session.sh --refresh` run: _claude_session_result
# <output> <exit code> sets REFRESH_STATUS (installed | up-to-date | skipped |
# failed) and REFRESH_DETAIL (key=value words for the status line). Shared by
# refresh_claude_session (prod, main) and install_host_scripts (dev, #652).
_claude_session_result() {
  local out="$1" rc="$2" summary
  REFRESH_DETAIL=""
  summary=$(grep -o 'refresh launcher=.*' <<<"$out" | tail -1 || true)
  if [ "$rc" -ne 0 ]; then
    REFRESH_STATUS=failed; REFRESH_DETAIL="rc=$rc"
  elif grep -q 'refresh skipped: not installed' <<<"$out"; then
    REFRESH_STATUS=skipped; REFRESH_DETAIL="reason=not-installed"
  elif grep -qE '(^| )(launcher|daemon)=updated( |$)' <<<"${summary#refresh }"; then
    REFRESH_STATUS=installed; REFRESH_DETAIL="${summary#refresh }"
  else
    REFRESH_STATUS=up-to-date
  fi
}

refresh_claude_session() {
  [ "$DEPLOY_ENV" = "prod" ] || return 0
  dsection "Claude session (AI Lab) refresh"
  local installer="$REPO_DIR/scripts/setup/install-claude-session.sh"
  local on
  on=$(git -C "$REPO_DIR" symbolic-ref --quiet --short HEAD 2>/dev/null || true)
  if [ "$on" != "main" ]; then
    dstatus claude-session status=skipped reason=not-on-main branch="${on:-detached}"
    return 0
  fi
  if [ ! -f "$installer" ]; then
    dstatus claude-session status=skipped reason=no-installer
    return 0
  fi
  local out rc=0
  out=$(bash "$installer" --refresh 2>&1) || rc=$?
  printf '%s\n' "$out" | _log_cmd
  _claude_session_result "$out" "$rc"
  [ "$REFRESH_STATUS" = failed ] \
    && dwarn "Claude session scripts not refreshed (installer exit $rc) — see the [claude-session-install] lines above"
  # shellcheck disable=SC2086 # REFRESH_DETAIL is key=value words
  dstatus claude-session status="$REFRESH_STATUS" $REFRESH_DETAIL
  return 0
}

# ── Ops cron lines for the admin Stats page (#606) ────────────────────────────
# Two user cron lines, both run from the prod repo: the container status check
# every 5 minutes and the nightly ops log rotation (each writes a status file
# the Stats page reads). Same rule as the deploy daemon: installed only after a
# clean prod deploy, from the prod repo on main, so unmerged code never runs
# from cron. Each installer is idempotent (one line each) and needs no sudo.
# Never fatal.
install_ops_crons() {
  [ "$DEPLOY_ENV" = "prod" ] || return 0
  dsection "Ops cron lines (container status, log rotation)"
  local on
  on=$(git -C "$REPO_DIR" symbolic-ref --quiet --short HEAD 2>/dev/null || true)
  if [ "$on" != "main" ]; then
    dstatus ops-crons status=skipped reason=not-on-main branch="${on:-detached}"
    return 0
  fi
  local failed="" out rc script
  for script in scripts/ops/container-check.sh scripts/ops/rotate-ops-logs.sh; do
    if [ ! -f "$REPO_DIR/$script" ]; then
      failed+="${failed:+,}$(basename "$script" .sh):missing"; continue
    fi
    rc=0
    out=$(bash "$REPO_DIR/$script" --install-cron 2>&1) || rc=$?
    printf '%s\n' "$out" | _log_cmd
    [ "$rc" -eq 0 ] || failed+="${failed:+,}$(basename "$script" .sh):rc=$rc"
  done
  if [ -n "$failed" ]; then
    dwarn "Ops cron lines not all installed ($failed) — the Stats page's Containers or Log rotation row will go stale"
    dstatus ops-crons status=failed failed="$failed"
  else
    dstatus ops-crons status=ok
  fi
  return 0
}

# ── Install host scripts from a dev deploy (#652) ─────────────────────────────
# deploy.sh --install-host-scripts (dev only; the Deploy page's "Install host
# scripts" option). After a clean deploy it runs the installers below from the
# dev checkout at the commit just deployed, so an unmerged change to host-side
# scripts can be tried without SSH. The installed copies keep running after a
# reboot and later deploys until main is reinstalled (the next prod deploy of
# main, refresh_claude_session, or a dev deploy of dev with this option).
#
# Every scripts/**/install-*.sh goes on exactly one of the two lists below
# (#665; test-deploy-host-scripts.sh fails otherwise). Nothing from the
# trigger or the browser chooses what runs here.
#
# The allowlist. Each entry is name|installer path in the repo|refresh flag.
# Every installer that can refresh its copies without sudo belongs here: give
# it a --refresh mode that only swaps script copies, and a case in
# _host_script_result. test-deploy-host-scripts.sh runs each one with a sudo
# that fails.
HOST_SCRIPT_INSTALLERS=(
  "claude-session|scripts/setup/install-claude-session.sh|--refresh"
)

# Installers a deploy never runs. Each entry is path|reason, and the reason is
# one of:
#   needs-root        installing needs sudo or root (sudoers, systemd units,
#                     certbot hooks), which a deploy never has
#   dev-or-main-only  install-deploy-daemon.sh: it installs only from dev or
#                     main (#629 review), and a deploy can't restart its own
#                     daemon
HOST_SCRIPT_EXCLUDED=(
  "scripts/deploy/install-deploy-daemon.sh|dev-or-main-only"
  "scripts/infra/install-certbot-hooks.sh|needs-root"
  "scripts/setup/install-dev-autostart.sh|needs-root"
  "scripts/setup/install-prod-autostart.sh|needs-root"
)

# Reads one installer's run into REFRESH_STATUS / REFRESH_DETAIL
_host_script_result() { # name output rc
  case "$1" in
    claude-session) _claude_session_result "$2" "$3" ;;
    *) REFRESH_STATUS=failed; REFRESH_DETAIL="reason=no-result-reader" ;;
  esac
}

# Dry run: says what would run, from which commit; installs nothing
describe_host_scripts_install() {
  local entry name path flag
  for entry in "${HOST_SCRIPT_INSTALLERS[@]}"; do
    IFS='|' read -r name path flag <<<"$entry"
    if git -C "$REPO_DIR" cat-file -e "${NEW_SHA:-HEAD}:$path" 2>/dev/null; then
      dstatus host-scripts installer="$name" branch="$BRANCH" sha="${NEW_SHA:0:7}" status=dry-run
      dinfo "  host scripts:  would run $path $flag from $BRANCH @ ${NEW_SHA:0:7} once every check has passed (nothing installed now)"
    else
      dstatus host-scripts installer="$name" branch="$BRANCH" sha="${NEW_SHA:0:7}" status=dry-run reason=no-installer
      dinfo "  host scripts:  $path is not in $BRANCH @ ${NEW_SHA:0:7}; a real deploy would skip it"
    fi
  done
}

# The suites this deploy's flags leave out, e.g. "backend,browser" (#742);
# nothing if none. The names are the contract with backend/utils/deployLogParser.js.
skipped_test_suites() {
  local s=""
  if [ "${SKIP_VITEST:-0}" = "1" ];     then s="backend"; fi
  if [ "${SKIP_BROWSER:-0}" = "1" ];    then s="${s:+$s,}browser"; fi
  if [ "${SKIP_REGRESSION:-0}" = "1" ]; then s="${s:+$s,}regression"; fi
  printf '%s' "$s"
}

install_host_scripts() {
  HOST_SCRIPTS_RC=0
  local entry name path flag branch sha skip="" out rc
  if [ "$DEPLOY_ENV" != "dev" ]; then
    # deploy.sh refuses the flag on prod before anything runs; this is the backstop
    dstatus host-scripts status=refused reason=not-dev env="$DEPLOY_ENV"
    dwarn "Host scripts not installed: --install-host-scripts is for dev only"
    return 0
  fi
  branch=$(git -C "$REPO_DIR" symbolic-ref --quiet --short HEAD 2>/dev/null || echo detached)
  sha=$(git -C "$REPO_DIR" rev-parse --verify --quiet HEAD 2>/dev/null || echo unknown)
  if [ "${DEPLOY_ROLLED_BACK:-0}" = "1" ]; then
    skip=rolled-back
  elif [ "${REGRESSION_RC:-0}" -ne 0 ]; then
    skip=regression-failed
  elif [ -z "${NEW_SHA:-}" ] || [ "$sha" != "$NEW_SHA" ]; then
    # Only ever the commit that was just deployed and checked
    skip=not-deployed-commit
  fi
  if [ -n "$skip" ]; then
    for entry in "${HOST_SCRIPT_INSTALLERS[@]}"; do
      IFS='|' read -r name path flag <<<"$entry"
      dstatus host-scripts installer="$name" branch="$branch" sha="${sha:0:7}" status=skipped reason="$skip"
    done
    dwarn "Host scripts not installed: $skip (installed copies left as they were)"
    return 0
  fi
  dsection "Host scripts (install from ${branch})"
  skip=$(skipped_test_suites)
  [ -n "$skip" ] && dwarn "Host scripts: installing from a commit whose tests were skipped (${skip//,/, })"
  for entry in "${HOST_SCRIPT_INSTALLERS[@]}"; do
    IFS='|' read -r name path flag <<<"$entry"
    if [ ! -f "$REPO_DIR/$path" ]; then
      dstatus host-scripts installer="$name" branch="$branch" sha="${sha:0:7}" status=skipped reason=no-installer
      dwarn "Host scripts: $path is not in this branch — skipped"
      continue
    fi
    rc=0
    out=$(cd "$REPO_DIR" && bash "$path" "$flag" 2>&1) || rc=$?
    printf '%s\n' "$out" | _log_cmd
    _host_script_result "$name" "$out" "$rc"
    # shellcheck disable=SC2086 # REFRESH_DETAIL is key=value words
    dstatus host-scripts installer="$name" branch="$branch" sha="${sha:0:7}" status="$REFRESH_STATUS" $REFRESH_DETAIL
    case "$REFRESH_STATUS" in
      failed)
        HOST_SCRIPTS_RC=1
        dwarn "Host scripts: $name not installed (exit $rc). The deploy itself passed and stays — see the installer lines above" ;;
      installed|up-to-date)
        if [ "$branch" != "main" ]; then
          dwarn "Host scripts: $name now runs $branch @ ${sha:0:7}, and keeps running after a reboot until main is reinstalled (next prod deploy of main, or deploy dev's dev branch with this option)"
        else
          dok "Host scripts: $name installed from $branch @ ${sha:0:7}"
        fi ;;
      skipped)
        dinfo "Host scripts: $name is not installed on this host — nothing to refresh" ;;
    esac
  done
  return 0
}
