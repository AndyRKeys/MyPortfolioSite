#!/bin/bash
# Offsite backup sync to Backblaze B2 (or any configured rclone remote).
# Invoked automatically by db-backup.sh after a local backup completes.
# Can also be run manually to force a sync.
#
# Setup:
#   1. Create a Backblaze B2 account at backblaze.com (free up to 10 GB)
#   2. Create a bucket and application key
#   3. Run: rclone config  — add a remote named 'b2' (type: b2)
#   4. Optionally set RCLONE_REMOTE / RCLONE_BUCKET in .env
#
# Ships the files db-backup.sh writes: DB dumps and uploads archives (#592).
# Uses `rclone copy`, not `rclone sync`: sync deletes anything offsite that is
# missing locally, so local 7-day rotation (or a lost backup folder) would
# delete the offsite copies too.
set -eo pipefail

trap 'rc=$?; [ "$rc" -eq 0 ] || echo "[offsite-sync] ERROR Offsite sync FAILED (exit $rc)." >&2' EXIT

# Load .env for optional overrides
REPO_DIR="$HOME/MyPortfolioSite"
set -a; source "$REPO_DIR/.env" 2>/dev/null || true; set +a

RCLONE_REMOTE="${RCLONE_REMOTE:-b2}"
RCLONE_BUCKET="${RCLONE_BUCKET:-portfolio-backups}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/backups/prod}"   # same default as db-backup.sh

if ! command -v rclone &>/dev/null; then
    echo "rclone not installed. Install: sudo apt install rclone"
    exit 1
fi

if [[ $'\n'"$(rclone listremotes 2>/dev/null)" != *$'\n'"${RCLONE_REMOTE}:"* ]]; then
    echo "rclone remote '${RCLONE_REMOTE}' not configured. Run: rclone config"
    exit 1
fi

echo "[$(date -u +'%Y-%m-%dT%H:%M:%SZ')] Offsite sync → ${RCLONE_REMOTE}:${RCLONE_BUCKET}"

# Copy one kind of backup, then prune offsite copies older than 30 days.
# Pruning needs a local backup from the last 2 days: if backups have stopped,
# the old offsite copies are the only ones left and must stay.
ship() {
    local label="$1" pattern="$2" dest="${RCLONE_REMOTE}:${RCLONE_BUCKET}/$3/"

    rclone copy "$BACKUP_DIR" "$dest" \
        --include "$pattern" \
        --max-age 30d \
        --transfers 2 \
        --quiet

    if [ -n "$(find "$BACKUP_DIR" -maxdepth 1 -name "$pattern" -mtime -2)" ]; then
        rclone delete "$dest" --include "$pattern" --min-age 30d --quiet
        echo "  $label copied; offsite copies older than 30 days pruned."
    else
        echo "  [offsite-sync] WARN $label: no local backup from the last 2 days in $BACKUP_DIR — offsite copies not pruned."
    fi
}

ship "DB dumps"         "portfolio-*.sql.gz" db
ship "Uploads archives" "uploads-*.tar.gz"   uploads

echo "[$(date -u +'%Y-%m-%dT%H:%M:%SZ')] Offsite sync complete."
