#!/usr/bin/env bash
# install-certbot-hooks.sh — install certbot (snap) and the renewal hooks that
# let the `standalone` authenticator bind port 80 while prod nginx is running.
#
# Why: prod nginx runs in Docker and holds ports 80/443. certbot's standalone
# authenticator needs port 80 for the HTTP-01 challenge, so every renewal must
# stop the nginx container first and start it again afterwards (the restart is
# also what makes nginx load the new cert). The snap's own systemd timer
# (snap.certbot.renew.timer, twice daily) drives renewal; these hooks run
# around it. Replaces the old cron + scripts/backup/certbot-renew.sh. (#554)
#
# It also makes sure the certificate names every address nginx answers to,
# DOMAIN and www.DOMAIN, and reissues it with both if one is missing (#608).
# Renewal keeps a certificate's names, so that can't happen on its own.
#
# Idempotent — safe to re-run. Needs interactive sudo.
#
# Usage:
#   [DOMAIN=andykeys.me] bash scripts/infra/install-certbot-hooks.sh [nginx-container-name]
#   (default container: portfolio_prod-nginx-1)
set -euo pipefail

NGINX_CONTAINER="${1:-portfolio_prod-nginx-1}"
DOMAIN="${DOMAIN:-andykeys.me}"
LE_DIR="${LE_DIR:-/etc/letsencrypt}"   # the tests point this at a throwaway folder
HOOK_DIR="$LE_DIR/renewal-hooks"

# cert_covers_name, shared with the deploy's certificate check
# shellcheck source=scripts/deploy/deploy-lib-checks.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/deploy/deploy-lib-checks.sh"

log() { echo "[certbot-hooks] $*"; }

# ── certbot binary + renewal timer ──
if [ -x /snap/bin/certbot ]; then
  log "certbot snap already installed — skipping."
else
  log "Installing certbot via snap..."
  sudo snap install --classic certbot
fi
sudo ln -sf /snap/bin/certbot /usr/bin/certbot

# ── renewal hooks ──
# Written whole each run so a hand-edited or line-wrapped hook gets repaired.
write_hook() {
  local path="$1" cmd="$2"
  printf '#!/bin/sh\n# Managed by scripts/infra/install-certbot-hooks.sh (#554)\n%s\n' "$cmd" \
    | sudo tee "$path" >/dev/null
  sudo chmod 755 "$path"
  log "Wrote $path → $cmd"
}

sudo mkdir -p "$HOOK_DIR/pre" "$HOOK_DIR/post"
write_hook "$HOOK_DIR/pre/stop-nginx.sh"  "docker stop $NGINX_CONTAINER"
write_hook "$HOOK_DIR/post/start-nginx.sh" "docker start $NGINX_CONTAINER"

# ── certificate names (#608) ──
# Before the first certificate exists there is nothing to check:
# server-setup.sh requests one with both names.
CERT="$LE_DIR/live/$DOMAIN/cert.pem"
if ! sudo test -f "$CERT"; then
  log "No certificate for $DOMAIN yet — skipping the name check (server-setup.sh requests both names)."
else
  sans=$(sudo openssl x509 -in "$CERT" -noout -ext subjectAltName 2>/dev/null | tail -n +2) || sans=""
  missing=()
  for name in "$DOMAIN" "www.$DOMAIN"; do
    cert_covers_name "$sans" "$name" || missing+=("$name")
  done
  if [ "${#missing[@]}" -eq 0 ]; then
    log "Certificate covers $DOMAIN and www.$DOMAIN ✓"
  else
    # Stop and start nginx here rather than with --pre-hook/--post-hook:
    # certonly would save those into the renewal config, doubling the hooks above.
    log "Certificate is missing ${missing[*]} — reissuing it with both names. Prod is down for up to a minute..."
    trap 'docker start "$NGINX_CONTAINER" >/dev/null' EXIT
    docker stop "$NGINX_CONTAINER" >/dev/null
    rc=0
    sudo certbot certonly --standalone --non-interactive --cert-name "$DOMAIN" --expand \
      -d "$DOMAIN" -d "www.$DOMAIN" || rc=$?
    docker start "$NGINX_CONTAINER" >/dev/null
    trap - EXIT
    if [ "$rc" -ne 0 ]; then
      log "ERROR: certbot failed (exit $rc). nginx is back up with the old certificate." >&2
      log "Check that www.$DOMAIN resolves to this server and port 80 is reachable, then re-run this script." >&2
      exit 1
    fi
    log "Reissued with $DOMAIN and www.$DOMAIN ✓ (renewals keep both from now on)"
  fi
fi

# ── verify ──
if systemctl list-timers --all 2>/dev/null | grep -q "certbot"; then
  log "Renewal timer present ✓"
else
  log "ERROR: no certbot systemd timer found — renewal will not run automatically." >&2
  exit 1
fi

log "Done. Prove the full cycle (stops nginx briefly) with: sudo certbot renew --dry-run"
