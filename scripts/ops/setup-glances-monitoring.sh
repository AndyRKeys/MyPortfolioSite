#!/usr/bin/env bash

# setup-glances-monitoring.sh
#
# Configure Glances to run in web server mode on this host via systemd, so that
# external monitoring (e.g. Home Assistant Glances integration) can scrape
# metrics from http://<host>:61208.
#
# This script is intended to be run directly on ak-home-server (Ubuntu) with
# sudo/root privileges:
#   sudo bash scripts/ops/setup-glances-monitoring.sh
#
# It is safe to re-run: the systemd unit will be created or updated in-place.
#
# API only (#668): Ubuntu's glances 4.x package strips the built web UI, and
# plain `glances -w` crashes at startup looking for it (a restart loop that
# went unnoticed for five days). Home Assistant only uses the REST API, so the
# unit runs `glances -w --disable-webui`. After the restart the script checks
# the service stays active and /api/4/status answers, and exits 1 with the
# last journal lines if not.
#
# Env (tests): GLANCES_UNIT_PATH (default /etc/systemd/system/glances.service),
# GLANCES_CHECK_WAIT seconds before the check (default 10).

set -euo pipefail

UNIT_PATH="${GLANCES_UNIT_PATH:-/etc/systemd/system/glances.service}"
CHECK_WAIT="${GLANCES_CHECK_WAIT:-10}"
API_URL="http://localhost:61208/api/4/status"

echo "[setup-glances-monitoring] Detecting glances binary..."
if ! GLANCES_BIN="$(command -v glances)"; then
  echo "ERROR: glances binary not found in PATH. Install glances first, e.g.:" >&2
  echo "  sudo apt update && sudo apt install glances" >&2
  exit 1
fi

echo "[setup-glances-monitoring] Using glances binary at: ${GLANCES_BIN}"

TMP_UNIT="$(mktemp)"
cat > "${TMP_UNIT}" <<EOF
[Unit]
Description=Glances in Web Server Mode
After=network.target

[Service]
ExecStart=${GLANCES_BIN} -w --disable-webui
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

echo "[setup-glances-monitoring] Installing systemd unit to ${UNIT_PATH}..."
cp "${TMP_UNIT}" "${UNIT_PATH}"
rm -f "${TMP_UNIT}"

chmod 644 "${UNIT_PATH}"

echo "[setup-glances-monitoring] Reloading systemd daemon..."
systemctl daemon-reload

echo "[setup-glances-monitoring] Enabling glances.service..."
systemctl enable glances.service

echo "[setup-glances-monitoring] Restarting glances.service..."
systemctl restart glances.service

# ── Check it stays up: a crash loop shows as active for a moment, so wait first
echo "[setup-glances-monitoring] Waiting ${CHECK_WAIT}s, then checking the service and ${API_URL}..."
sleep "${CHECK_WAIT}"
state="$(systemctl is-active glances.service 2>/dev/null || true)"
if [ "${state}" != "active" ]; then
  echo "[setup-glances-monitoring] check status=failed reason=not-active state=${state:-unknown} — last journal lines:" >&2
  journalctl -u glances.service -n 15 --no-pager >&2 || true
  exit 1
fi
http="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "${API_URL}" || true)"
if [ "${http}" != "200" ]; then
  echo "[setup-glances-monitoring] check status=failed reason=api http=${http:-none} url=${API_URL} — last journal lines:" >&2
  journalctl -u glances.service -n 15 --no-pager >&2 || true
  exit 1
fi
echo "[setup-glances-monitoring] check status=ok state=active api=${API_URL} http=200"

echo
echo "Glances systemd service configured (API only). Verify from another host with, for example:"
echo "  curl http://<ak-home-server-ip>:61208/api/4/cpu"
