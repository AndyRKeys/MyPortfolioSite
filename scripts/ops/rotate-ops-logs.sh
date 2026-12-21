#!/usr/bin/env bash
# rotate-ops-logs.sh — daily size-based rotation of cron/ops logs (#559).
#
# Deploy logs (~/logs/{dev,prod}-deploy.log) are NOT handled here: deploy.sh
# rotates them at the start of each deploy, the one moment nothing streams them.
#
#   bash ~/MyPortfolioSite/scripts/ops/rotate-ops-logs.sh                # rotate now
#   bash ~/MyPortfolioSite/scripts/ops/rotate-ops-logs.sh --install-cron # add daily cron (idempotent)
#
# Cron runs at 03:17, after the 02:00 backup. A writer that has the file open
# mid-rotation (e.g. monitor.sh every 5 min) just finishes into the .1 copy.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
. "$SCRIPT_DIR/rotate-log.sh"

OPS_LOGS=(
  "$HOME/logs/monitor.log"
  "$HOME/logs/server-update.log"
  "$HOME/backup.log"
  "$HOME/offsite-sync.log"
)

if [ "${1:-}" = "--install-cron" ]; then
  line="17 3 * * * /bin/bash $SCRIPT_DIR/rotate-ops-logs.sh >> $HOME/logs/log-rotate.log 2>&1"
  mkdir -p "$HOME/logs"
  ( crontab -l 2>/dev/null | grep -v 'rotate-ops-logs.sh'; echo "$line" ) | crontab -
  echo "[log-rotate] cron installed: $line"
  exit 0
fi

echo "[log-rotate] run $(date '+%Y-%m-%d %H:%M:%S')"
rc=0
for f in "${OPS_LOGS[@]}" "$HOME/logs/log-rotate.log"; do
  rotate_log "$f" || rc=1
done
exit "$rc"
