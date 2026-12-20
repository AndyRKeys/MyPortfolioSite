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
# Idempotent — safe to re-run. Needs interactive sudo.
#
# Usage:
#   bash scripts/infra/install-certbot-hooks.sh [nginx-container-name]
#   (default container: portfolio_prod-nginx-1)
set -euo pipefail

NGINX_CONTAINER="${1:-portfolio_prod-nginx-1}"
HOOK_DIR="/etc/letsencrypt/renewal-hooks"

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

# ── verify ──
if systemctl list-timers --all 2>/dev/null | grep -q "certbot"; then
  log "Renewal timer present ✓"
else
  log "ERROR: no certbot systemd timer found — renewal will not run automatically." >&2
  exit 1
fi

log "Done. Prove the full cycle (stops nginx briefly) with: sudo certbot renew --dry-run"
