#!/usr/bin/env bash
# rotate-ops-logs.sh — daily size-based rotation of cron/ops logs (#559).
#
# Deploy logs (~/logs/{dev,prod}-deploy.log) are NOT handled here: deploy.sh
# rotates them at the start of each deploy, the one moment nothing streams them.
#
#   bash ~/MyPortfolioSite/scripts/ops/rotate-ops-logs.sh                # rotate now
#   bash ~/MyPortfolioSite/scripts/ops/rotate-ops-logs.sh --install-cron # add daily cron (idempotent)
#
# Each run writes ~/logs/log-rotate-status.json for the admin Stats page (#606).
# A clean prod deploy of main installs the cron line (install_ops_crons).
#
# It also enforces the age limit on the portfolio containers' Docker logs
# (log-retention.sh enforce, #717): a failure there fails this run too, so the
# Stats page's Log rotation row shows it.
#
# Cron runs at 03:17, after the 02:00 backup. A writer that has the file open
# mid-rotation (e.g. container-check.sh every 5 min) just finishes into the .1 copy.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
. "$SCRIPT_DIR/rotate-log.sh"

OPS_LOGS=(
  "$HOME/logs/server-update.log"
  "$HOME/logs/container-check.log"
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

# Docker log age limit (#717): its own [log-retention] lines go to this log
bash "$SCRIPT_DIR/log-retention.sh" enforce || rc=1

# Status file for the admin Stats page (#606): result and exit code only
status_file="${LOG_ROTATE_STATUS_FILE:-$HOME/logs/log-rotate-status.json}"
result=ok; [ "$rc" -eq 0 ] || result=failed
tmp="$status_file.tmp.$$"
mkdir -p "$(dirname "$status_file")" 2>/dev/null
if printf '{"version":1,"job":"log-rotate","finished_at":"%s","result":"%s","exit_code":%d}\n' \
     "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$result" "$rc" > "$tmp" 2>/dev/null && mv -f "$tmp" "$status_file" 2>/dev/null; then
  echo "[log-rotate] status result=$result"
else
  rm -f "$tmp" 2>/dev/null
  echo "[log-rotate] WARN status file not written: $status_file"
fi
exit "$rc"
