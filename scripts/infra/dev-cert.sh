#!/usr/bin/env bash
# dev-cert.sh: trusted Let's Encrypt certificate for the LAN dev site (#626).
#
# The dev site resolves to a private address (dev.andykeys.me → 192.168.68.81),
# so Let's Encrypt can't reach it for HTTP-01. This uses DNS-01 through acme-dns
# (https://github.com/joohoi/acme-dns). A one-time Namecheap CNAME,
#   _acme-challenge.dev.andykeys.me → <id>.auth.acme-dns.io
# lets certbot set the challenge TXT record without any Namecheap API access.
#
# certbot runs in Docker as this user, with its own state in $DEV_CERT_HOME.
# It never touches prod's host certbot (/etc/letsencrypt), whose global renewal
# hooks stop prod nginx (install-certbot-hooks.sh). No sudo needed.
#
# The cert is installed at the paths dev nginx already uses
# (scripts/config/certs/dev-server.{crt,key}), then nginx is reloaded.
#
# Usage:
#   bash scripts/infra/dev-cert.sh setup [--dry-run]
#       One-time, safe to re-run. Registers with acme-dns, checks the CNAME
#       (and prints it if missing), gets the cert, installs it and adds the
#       daily renewal cron job. With --dry-run it tests issuance against the
#       Let's Encrypt staging server and changes nothing else.
#   bash scripts/infra/dev-cert.sh renew
#       Run daily by cron. Renews when due (30 days left), installs and reloads
#       nginx only if the cert changed, checks what nginx serves.
#   bash scripts/infra/dev-cert.sh status
#       Read-only summary: credentials, CNAME, cert expiry, served cert, cron.
#
# Every outcome logs one greppable "[dev-cert] <step> status=..." line.
# Renewal output goes to ~/logs/dev-cert-renew.log.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"

DEV_CERT_DOMAIN="${DEV_CERT_DOMAIN:-dev.andykeys.me}"
DEV_CERT_HOME="${DEV_CERT_HOME:-$HOME/dev-certs}"
DEV_CERT_DEST="${DEV_CERT_DEST:-$REPO_DIR/scripts/config/certs}"
DEV_CERT_LOG="${DEV_CERT_LOG:-$HOME/logs/dev-cert-renew.log}"
# Read by the admin Stats page (#606): next to the renew log, in ~/logs by default
DEV_CERT_STATUS_FILE="${DEV_CERT_STATUS_FILE:-$(dirname "$DEV_CERT_LOG")/dev-cert-status.json}"
DEV_NGINX_CONTAINER="${DEV_NGINX_CONTAINER:-portfolio_dev-nginx-1}"
DEV_NGINX_PORT="${DEV_NGINX_PORT:-3001}"
ACME_DNS_SERVER="${ACME_DNS_SERVER:-https://auth.acme-dns.io}"
# Pinned by digest: bump on purpose, then run `setup --dry-run`.
CERTBOT_IMAGE="${CERTBOT_IMAGE:-certbot/certbot:v5.12.1@sha256:413b8d8eecba42541b89c2e0fa9bcc858ac110447371a7f4fd79b789283344dc}"
# certbot renews at 30 days left. Under this, renewal is failing.
DEV_CERT_WARN_DAYS="${DEV_CERT_WARN_DAYS:-21}"
DOCKER="${DOCKER:-docker}"
DIG="${DIG:-dig}"
CRONTAB="${CRONTAB:-crontab}"

CREDS="$DEV_CERT_HOME/config/acme-dns.json"
LIVE="$DEV_CERT_HOME/config/live/$DEV_CERT_DOMAIN"
DEST_CRT="$DEV_CERT_DEST/dev-server.crt"
DEST_KEY="$DEV_CERT_DEST/dev-server.key"
CRON_TAG="# dev-cert renew (#626)"

log()  { echo "[dev-cert] $(date -u +%Y-%m-%dT%H:%M:%SZ) $*"; }
fail() { log "$*" >&2; return 1; }

# ── Helpers

# Read one field from the credentials file without printing the rest.
creds_field() {
  python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$CREDS" "$1"
}

cert_end_date() { openssl x509 -in "$1" -noout -enddate 2>/dev/null | cut -d= -f2; }

days_until() { echo $(( ( $(date -d "$1" +%s) - $(date +%s) ) / 86400 )); }

cert_fingerprint() { openssl x509 -in "$1" -noout -fingerprint -sha256 2>/dev/null | cut -d= -f2; }

# Fingerprint of the certificate dev nginx is actually serving.
served_fingerprint() {
  echo | timeout 10 openssl s_client -connect "localhost:$DEV_NGINX_PORT" \
      -servername "$DEV_CERT_DOMAIN" 2>/dev/null \
    | openssl x509 -noout -fingerprint -sha256 2>/dev/null | cut -d= -f2
}

# Ask the domain's own name servers, not a resolver. A resolver that looked up
# the name before the record existed would serve the cached "no such name"
# for up to an hour.
authoritative_ns() {
  local zone="${DEV_CERT_DOMAIN#*.}"
  "$DIG" +short NS "$zone" | head -1 | sed 's/\.$//'
}

run_certbot() {
  mkdir -p "$DEV_CERT_HOME/config" "$DEV_CERT_HOME/work" "$DEV_CERT_HOME/logs"
  "$DOCKER" run --rm \
    --user "$(id -u):$(id -g)" \
    -v "$DEV_CERT_HOME/config:/etc/letsencrypt" \
    -v "$DEV_CERT_HOME/work:/var/lib/letsencrypt" \
    -v "$DEV_CERT_HOME/logs:/var/log/letsencrypt" \
    -v "$SCRIPT_DIR/acme-dns-auth.py:/hooks/acme-dns-auth.py:ro" \
    "$CERTBOT_IMAGE" "$@"
}

# ── Steps

register_acme_dns() {
  if [ -s "$CREDS" ]; then
    log "register status=skip reason=already-registered record=$(creds_field fulldomain)"
    return 0
  fi
  mkdir -p "$(dirname "$CREDS")"
  chmod 700 "$DEV_CERT_HOME" "$(dirname "$CREDS")"
  local reply
  if ! reply=$(curl -fsS --max-time 30 -X POST "$ACME_DNS_SERVER/register"); then
    fail "register status=failed reason=unreachable server=$ACME_DNS_SERVER"
    return 1
  fi
  # Save with the server URL added, readable by this user only.
  ( umask 077
    printf '%s' "$reply" | python3 -c '
import json, sys
d = json.load(sys.stdin)
for k in ("username", "password", "subdomain", "fulldomain"):
    if not d.get(k):
        sys.exit(f"reply has no {k}")
d["server"] = sys.argv[1]
json.dump(d, open(sys.argv[2], "w"), indent=2)
' "$ACME_DNS_SERVER" "$CREDS" ) || { fail "register status=failed reason=bad-reply server=$ACME_DNS_SERVER"; return 1; }
  log "register status=ok server=$ACME_DNS_SERVER record=$(creds_field fulldomain)"
}

# Returns 0 when _acme-challenge.<domain> is a CNAME to our acme-dns record.
check_cname() {
  local want got ns
  want="$(creds_field fulldomain)"
  ns="$(authoritative_ns)"
  if [ -z "$ns" ]; then
    fail "cname status=failed reason=no-nameserver zone=${DEV_CERT_DOMAIN#*.}"
    return 1
  fi
  got="$("$DIG" +short CNAME "_acme-challenge.$DEV_CERT_DOMAIN" @"$ns" | head -1 | sed 's/\.$//')"
  if [ "${got,,}" = "${want,,}" ]; then
    log "cname status=ok name=_acme-challenge.$DEV_CERT_DOMAIN target=$want ns=$ns"
    return 0
  fi
  log "cname status=missing name=_acme-challenge.$DEV_CERT_DOMAIN want=$want got=${got:-none} ns=$ns"
  return 1
}

print_cname_instructions() {
  local host="_acme-challenge.${DEV_CERT_DOMAIN%%.*}"
  cat <<EOF

  Add this record in Namecheap → Domain List → ${DEV_CERT_DOMAIN#*.} → Advanced DNS:

    Type:   CNAME Record
    Host:   $host
    Value:  $(creds_field fulldomain)
    TTL:    Automatic

  Then run this again:  bash scripts/infra/dev-cert.sh setup

EOF
}

issue_cert() {
  local dry_run="${1:-}"
  local args=(certonly --manual --preferred-challenges dns
    --manual-auth-hook "python3 /hooks/acme-dns-auth.py"
    --non-interactive --agree-tos --register-unsafely-without-email
    --cert-name "$DEV_CERT_DOMAIN" -d "$DEV_CERT_DOMAIN" --keep-until-expiring)
  [ "$dry_run" = "--dry-run" ] && args+=(--dry-run)
  if run_certbot "${args[@]}"; then
    log "issue status=ok domain=$DEV_CERT_DOMAIN ${dry_run:+mode=dry-run}"
  else
    fail "issue status=failed domain=$DEV_CERT_DOMAIN reason=certbot see=$DEV_CERT_HOME/logs/letsencrypt.log"
    return 1
  fi
}

reload_nginx() {
  if ! "$DOCKER" ps --format '{{.Names}}' | grep -qx "$DEV_NGINX_CONTAINER"; then
    log "reload status=skip reason=nginx-not-running container=$DEV_NGINX_CONTAINER (the next deploy loads the cert)"
    return 0
  fi
  local out
  if ! out=$("$DOCKER" exec "$DEV_NGINX_CONTAINER" nginx -t 2>&1); then
    fail "reload status=failed reason=config-test container=$DEV_NGINX_CONTAINER output=$(echo "$out" | tail -2 | tr '\n' ' ')"
    return 1
  fi
  "$DOCKER" exec "$DEV_NGINX_CONTAINER" nginx -s reload >/dev/null
  log "reload status=ok container=$DEV_NGINX_CONTAINER"
}

# Copy the live cert to the paths nginx uses. Returns 0 when installed or
# already current. Sets INSTALLED=1 only when files changed.
install_cert() {
  INSTALLED=0
  local src_crt="$LIVE/fullchain.pem" src_key="$LIVE/privkey.pem"
  if [ ! -r "$src_crt" ] || [ ! -r "$src_key" ]; then
    fail "install status=failed reason=no-live-cert dir=$LIVE"
    return 1
  fi
  # Refuse a key that doesn't belong to the cert: nginx would fail to start.
  if [ "$(openssl x509 -in "$src_crt" -noout -pubkey | sha256sum)" != \
       "$(openssl pkey -in "$src_key" -pubout | sha256sum)" ]; then
    fail "install status=failed reason=key-cert-mismatch dir=$LIVE"
    return 1
  fi
  if cmp -s "$src_crt" "$DEST_CRT" && cmp -s "$src_key" "$DEST_KEY"; then
    log "install status=unchanged dest=$DEST_CRT"
    return 0
  fi
  mkdir -p "$DEV_CERT_DEST"
  # Keep the previous pair, so a rollback is one copy away.
  if [ -f "$DEST_CRT" ] && [ -f "$DEST_KEY" ]; then
    cp -p "$DEST_CRT" "$DEST_CRT.prev"
    cp -p "$DEST_KEY" "$DEST_KEY.prev"
  fi
  ( umask 077; cp "$src_key" "$DEST_KEY.tmp" )
  cp "$src_crt" "$DEST_CRT.tmp"
  chmod 600 "$DEST_KEY.tmp"; chmod 644 "$DEST_CRT.tmp"
  mv -f "$DEST_KEY.tmp" "$DEST_KEY"
  mv -f "$DEST_CRT.tmp" "$DEST_CRT"
  INSTALLED=1
  log "install status=ok dest=$DEST_CRT expires=\"$(cert_end_date "$DEST_CRT")\""
}

# Check nginx serves the installed cert. Reloads take a moment to reach workers.
verify_served() {
  if ! "$DOCKER" ps --format '{{.Names}}' | grep -qx "$DEV_NGINX_CONTAINER"; then
    log "served status=skip reason=nginx-not-running"
    return 0
  fi
  local want got="" i
  want="$(cert_fingerprint "$DEST_CRT")"
  for i in 1 2 3 4 5; do
    got="$(served_fingerprint)"
    [ "$got" = "$want" ] && { log "served status=ok port=$DEV_NGINX_PORT"; return 0; }
    sleep "${VERIFY_SLEEP:-1}"
  done
  fail "served status=failed reason=fingerprint-mismatch port=$DEV_NGINX_PORT want=$want got=${got:-none}"
  return 1
}

report_expiry() {
  local end days
  end="$(cert_end_date "$DEST_CRT")"
  if [ -z "$end" ]; then
    fail "expiry status=failed reason=unreadable file=$DEST_CRT"
    return 1
  fi
  days="$(days_until "$end")"
  if [ "$days" -lt "$DEV_CERT_WARN_DAYS" ]; then
    log "expiry status=warn days_left=$days expires=\"$end\" (renewal should have run at 30 days, check $DEV_CERT_LOG)"
    return 1
  fi
  log "expiry status=ok days_left=$days expires=\"$end\""
}

ensure_cron() {
  local line="17 4 * * * bash $SCRIPT_DIR/dev-cert.sh renew >> $DEV_CERT_LOG 2>&1 $CRON_TAG"
  local current
  current="$("$CRONTAB" -l 2>/dev/null || true)"
  if grep -qxF "$line" <<<"$current"; then
    log "cron status=skip reason=present"
    return 0
  fi
  # Replace any older copy of our line, keep everything else.
  { grep -vF "$CRON_TAG" <<<"$current" | sed '/^$/d' || true; echo "$line"; } | "$CRONTAB" -
  log "cron status=ok schedule=\"17 4 * * *\" log=$DEV_CERT_LOG"
}

# ── Commands

cmd_setup() {
  local dry_run="${1:-}"
  log "setup start domain=$DEV_CERT_DOMAIN home=$DEV_CERT_HOME ${dry_run:+mode=dry-run}"
  register_acme_dns
  if ! check_cname; then
    print_cname_instructions
    return 3
  fi
  issue_cert "$dry_run"
  if [ "$dry_run" = "--dry-run" ]; then
    log "setup status=ok mode=dry-run (staging issuance worked; run without --dry-run to install)"
    return 0
  fi
  install_cert
  if [ "$INSTALLED" = 1 ]; then reload_nginx; fi
  verify_served
  ensure_cron
  report_expiry
  log "setup status=ok domain=$DEV_CERT_DOMAIN"
}

# ── Renew status file (#606)
# Written on every renew, good or failed: the step that failed is the reason.
RENEW_STAGE=""
write_renew_status() {
  local rc=$1 result=ok reason="" days=null end tmp="$DEV_CERT_STATUS_FILE.tmp"
  if [ "$rc" -ne 0 ]; then result=failed; reason="${RENEW_STAGE:-unknown}"; fi
  # A missing or unreadable cert must not stop the write (set -euo pipefail)
  end="$(cert_end_date "$DEST_CRT" || true)"
  if [ -n "$end" ]; then days="$(days_until "$end" 2>/dev/null || echo null)"; fi
  [[ "$days" =~ ^-?[0-9]+$ ]] || days=null
  if mkdir -p "$(dirname "$DEV_CERT_STATUS_FILE")" 2>/dev/null \
      && printf '{"version":1,"job":"dev-cert-renew","finished_at":"%s","result":"%s","days_left":%s,"reason":"%s"}\n' \
           "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$result" "$days" "$reason" > "$tmp" 2>/dev/null \
      && mv -f "$tmp" "$DEV_CERT_STATUS_FILE" 2>/dev/null; then
    log "status-file status=written result=$result file=$DEV_CERT_STATUS_FILE"
  else
    rm -f "$tmp" 2>/dev/null
    log "status-file status=failed WARN status file not written file=$DEV_CERT_STATUS_FILE" >&2
  fi
}

cmd_renew() {
  trap 'write_renew_status $?' EXIT
  RENEW_STAGE=setup
  mkdir -p "$(dirname "$DEV_CERT_LOG")"
  # shellcheck source=/dev/null
  . "$REPO_DIR/scripts/ops/rotate-log.sh"
  rotate_log "$DEV_CERT_LOG"
  RENEW_STAGE=not-set-up
  if [ ! -f "$LIVE/fullchain.pem" ]; then
    fail "renew status=failed reason=not-set-up fix='bash scripts/infra/dev-cert.sh setup'"
    return 1
  fi
  local rc=0
  RENEW_STAGE=certbot
  run_certbot renew --cert-name "$DEV_CERT_DOMAIN" --non-interactive || rc=$?
  if [ "$rc" -ne 0 ]; then
    log "renew status=failed reason=certbot exit=$rc see=$DEV_CERT_HOME/logs/letsencrypt.log" >&2
    report_expiry || true
    return 1
  fi
  RENEW_STAGE=install
  install_cert
  RENEW_STAGE=reload
  if [ "$INSTALLED" = 1 ]; then reload_nginx; fi
  RENEW_STAGE=served
  verify_served
  RENEW_STAGE=expiry
  report_expiry
  log "renew status=ok domain=$DEV_CERT_DOMAIN installed=$INSTALLED"
}

cmd_status() {
  local bad=0
  if [ -s "$CREDS" ]; then
    log "status creds=present record=$(creds_field fulldomain)"
    check_cname || bad=1
  else
    log "status creds=missing (run setup)"; bad=1
  fi
  if [ -f "$LIVE/fullchain.pem" ]; then
    log "status live-cert expires=\"$(cert_end_date "$LIVE/fullchain.pem")\""
  else
    log "status live-cert=missing"; bad=1
  fi
  if [ -f "$DEST_CRT" ]; then
    log "status installed issuer=\"$(openssl x509 -in "$DEST_CRT" -noout -issuer | sed 's/^issuer=//')\""
    report_expiry || bad=1
  fi
  verify_served || bad=1
  if "$CRONTAB" -l 2>/dev/null | grep -qF "$CRON_TAG"; then
    log "status cron=present"
  else
    log "status cron=missing"; bad=1
  fi
  return "$bad"
}

main() {
  case "${1:-}" in
    setup)  shift; cmd_setup "${1:-}" ;;
    renew)  cmd_renew ;;
    status) cmd_status ;;
    *) echo "Usage: bash scripts/infra/dev-cert.sh setup [--dry-run] | renew | status" >&2; return 2 ;;
  esac
}

# Run only when executed, so tests can source the functions.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  main "$@"
fi
