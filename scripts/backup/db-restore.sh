#!/bin/bash
# Restore the PostgreSQL database from a local backup file.
# Usage: bash db-restore.sh <backup-file.sql.gz>
# Restores prod. For dev: REPO_DIR=~/MyPortfolioSite-dev bash db-restore.sh <file>
#
# The backup is checked, then loaded into a temporary database while the site
# stays up. Only a complete restore is swapped in, so a bad file or a failed
# load leaves the live database as it was (#597). The previous database is kept
# under a new name; the script prints the command to delete it.
#
# Every failure prints '[db-restore] ERROR' and exits non-zero.
set -eo pipefail

REPO_DIR="${REPO_DIR:-$HOME/MyPortfolioSite}"
BACKUP_FILE="${1:-}"
# Absolute path, because the script changes folder below
if [ -f "$BACKUP_FILE" ]; then BACKUP_FILE=$(realpath "$BACKUP_FILE"); fi

cd "$REPO_DIR"
set -a; source .env 2>/dev/null || true; set +a

BACKUP_DIR="${BACKUP_DIR:-$HOME/backups/prod}"   # same default as db-backup.sh
DB_USER="${DB_USER:-postgres}"
DB_NAME="${DB_NAME:-portfolio_prod}"
TEMP_DB="${DB_NAME}_restoring"
PREVIOUS_DB="${DB_NAME}_before_restore_$(date +%Y%m%d_%H%M%S)"

if [ ! -f "$BACKUP_FILE" ]; then
    echo "Usage: bash db-restore.sh <backup-file.sql.gz>"
    echo ""
    echo "Available backups:"
    ls -lht "$BACKUP_DIR"/*.sql.gz 2>/dev/null || echo "  (none found in $BACKUP_DIR)"
    exit 1
fi

# ON_ERROR_STOP: without it psql carries on after an SQL error and exits 0
psql_in() { docker compose -f docker-compose.yml exec -T postgres psql -X -q -v ON_ERROR_STOP=1 -U "$DB_USER" "$@"; }
admin()   { psql_in -d postgres "$@" < /dev/null; }

# ── Failure handling
STATE="$DB_NAME has not been changed."
TEMP_DB_CREATED=false
BACKEND_STOPPED=false
on_exit() {
    local rc=$?
    [ "$rc" -ne 0 ] || return 0
    echo "" >&2
    echo "[db-restore] ERROR Restore FAILED (exit $rc). $STATE" >&2
    if $TEMP_DB_CREATED; then
        admin -c "DROP DATABASE IF EXISTS \"$TEMP_DB\";" \
            || echo "[db-restore] WARN Could not remove $TEMP_DB; the next restore will." >&2
    fi
    if $BACKEND_STOPPED; then
        echo "Starting the backend again..." >&2
        docker compose -f docker-compose.yml start backend \
            || echo "[db-restore] ERROR The backend did not start; the site's API is down. Check: docker compose logs backend" >&2
    fi
}
trap on_exit EXIT

# ── Check the backup before touching anything
echo "=== Restore: $BACKUP_FILE ==="
echo "  Target database: $DB_NAME (user: $DB_USER)"
ENDING=$(gunzip -c "$BACKUP_FILE" | tail -n 20) \
    || { echo "[db-restore] ERROR The backup is damaged or not a gzip file." >&2; exit 1; }
# pg_dump writes this marker last, so it proves the dump was not cut short
[[ "$ENDING" == *"PostgreSQL database dump complete"* ]] \
    || { echo "[db-restore] ERROR The backup is incomplete (no 'dump complete' marker at the end)." >&2; exit 1; }
echo "  Backup file: complete"
echo ""

read -r -p "This will replace the data in $DB_NAME with this backup. Continue? [y/N] " CONFIRM
[ "$CONFIRM" = "y" ] || { echo "Aborted."; exit 0; }

# ── Load into a temporary database (the site stays up)
echo "Loading the backup into $TEMP_DB..."
admin -c "DROP DATABASE IF EXISTS \"$TEMP_DB\";"
admin -c "CREATE DATABASE \"$TEMP_DB\";"
TEMP_DB_CREATED=true
gunzip -c "$BACKUP_FILE" | psql_in -d "$TEMP_DB" > /dev/null

# ── Swap it in
echo "Stopping backend..."
BACKEND_STOPPED=true
docker compose -f docker-compose.yml stop backend

echo "Swapping databases..."
SWAP="ALTER DATABASE \"$TEMP_DB\" RENAME TO \"$DB_NAME\";"
HAD_DB=$(admin -At -c "SELECT count(*) FROM pg_database WHERE datname = '$DB_NAME';")
if [ "$HAD_DB" = 1 ]; then
    # A database can't be renamed while anything is connected to it
    admin -c "SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE datname = '$DB_NAME';" > /dev/null
    SWAP="ALTER DATABASE \"$DB_NAME\" RENAME TO \"$PREVIOUS_DB\"; $SWAP"
fi
# One -c string runs as one transaction: both renames happen, or neither
admin -c "$SWAP"
TEMP_DB_CREATED=false
STATE="The data WAS restored, but the backend did not start."

echo "Starting backend..."
BACKEND_STOPPED=false
docker compose -f docker-compose.yml start backend

echo ""
echo "=== Restore complete ==="
if [ "$HAD_DB" = 1 ]; then
    echo "The previous data is kept in $PREVIOUS_DB."
    echo "Once you have checked the site, delete it with:"
    echo "  docker compose -f $REPO_DIR/docker-compose.yml exec -T postgres psql -U $DB_USER -d postgres -c 'DROP DATABASE \"$PREVIOUS_DB\";'"
fi
