#!/bin/bash
# Nightly backup with rotation — PostgreSQL dump and uploaded media.
# Cron: 0 2 * * * ~/MyPortfolioSite/scripts/backup/db-backup.sh >> ~/backup.log 2>&1
# Keeps 7 days of backups locally, and always the latest three; triggers offsite sync if rclone is configured.
#
# Uploads live in a Docker volume, not in the repo's uploads/ folder, so they are
# archived from inside the backend container (#592).
#
# Each backup is written to a hidden .partial-* file, verified, then renamed, so
# a file under its final name is always a complete one. The two parts are
# independent: if one fails the other is still kept, nothing is pruned, and the
# script exits 1. Find failures with: grep '\[db-backup\] ERROR' ~/backup.log
set -eo pipefail

FAILED_PARTS=""
DB_TMP=""
UPLOADS_TMP=""

now()  { date -u +'%Y-%m-%dT%H:%M:%SZ'; }
fail() { echo "[db-backup] ERROR $*" >&2; }

# ── Status file for the admin Stats page (#606) ─────────────────────────────
# Written on every run, good or failed, to ~/logs (mounted read-only in the
# backend). Only numbers, an ISO time and part names: never .env values.
BACKUP_STATUS_FILE="${BACKUP_STATUS_FILE:-$HOME/logs/backup-status.json}"
DB_FINAL=""
UPLOADS_FINAL=""
UPLOADS_FILES=""
num_or_null() { [[ "$1" =~ ^[0-9]+$ ]] && echo "$1" || echo null; }
write_status() {
    local rc=$1 result=ok dir="${BACKUP_DIR:-}" db=null up=null files=null dir_bytes=null count=null free=null tmp
    [ "$rc" -eq 0 ] || result=failed
    [ -n "$DB_FINAL" ] && db=$(num_or_null "$(stat -c %s "$DB_FINAL" 2>/dev/null)")
    if [ -n "$UPLOADS_FINAL" ]; then
        up=$(num_or_null "$(stat -c %s "$UPLOADS_FINAL" 2>/dev/null)")
        files=$(num_or_null "$UPLOADS_FILES")
    fi
    if [ -n "$dir" ] && [ -d "$dir" ]; then
        dir_bytes=$(num_or_null "$(du -sb "$dir" 2>/dev/null | cut -f1)")
        count=$(num_or_null "$(find "$dir" -maxdepth 1 -type f \( -name 'portfolio-*' -o -name 'uploads-*' \) | wc -l | tr -d ' ')")
        free=$(num_or_null "$(df -PB1 "$dir" 2>/dev/null | awk 'NR == 2 { print $4 }')")
    fi
    tmp="$BACKUP_STATUS_FILE.tmp"
    if mkdir -p "$(dirname "$BACKUP_STATUS_FILE")" 2>/dev/null && printf '{"version":1,"job":"backup","finished_at":"%s","result":"%s","failed_parts":"%s","exit_code":%d,"db_bytes":%s,"uploads_bytes":%s,"uploads_files":%s,"backup_dir_bytes":%s,"backup_files":%s,"disk_free_bytes":%s}\n' \
            "$(now)" "$result" "$(echo ${FAILED_PARTS:-$([ "$rc" -eq 0 ] || echo setup)})" "$rc" "$db" "$up" "$files" "$dir_bytes" "$count" "$free" > "$tmp" 2>/dev/null \
        && mv -f "$tmp" "$BACKUP_STATUS_FILE" 2>/dev/null; then
        echo "  Status file: $BACKUP_STATUS_FILE (result=$result)"
    else
        rm -f "$tmp" 2>/dev/null
        echo "  [db-backup] WARN status file not written: $BACKUP_STATUS_FILE (the admin Stats page will show no information)"
    fi
}

on_exit() {
    local rc=$?
    rm -f "$DB_TMP" "$UPLOADS_TMP"
    write_status "$rc"
    [ "$rc" -eq 0 ] || echo "[$(now)] [db-backup] ERROR Backup FAILED (parts:${FAILED_PARTS:- setup}, exit $rc)." >&2
}
trap on_exit EXIT

REPO_DIR="$HOME/MyPortfolioSite"
cd "$REPO_DIR"

# Load .env first so BACKUP_DIR and DB credentials are available before use
set -a; source .env 2>/dev/null || true; set +a

BACKUP_DIR="${BACKUP_DIR:-$HOME/backups/prod}"
TIMESTAMP=$(date +%Y%m%d-%H%M%S)

# Backups hold the whole database and every upload, so only this user may read
# them (#587). umask covers everything written from here on; chmod fixes the
# folder and any backups made before this was added.
umask 077
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR" \
    || echo "  [db-backup] WARN permissions: could not make $BACKUP_DIR owner-only (700)"
LOOSE=$(find "$BACKUP_DIR" -maxdepth 1 -type f \( -name 'portfolio-*' -o -name 'uploads-*' \) -perm /077 \
    -print -exec chmod 600 {} + | wc -l)
if [ "$LOOSE" -gt 0 ]; then
    echo "  [db-backup] NOTE permissions: made $LOOSE older backup file(s) owner-only (600)."
fi

echo "[$(now)] Starting backup..."

# stdin is closed off because `exec -T` would otherwise read the caller's
in_container() { docker compose -f docker-compose.yml exec -T "$@" < /dev/null; }

# ── DB dump ───────────────────────────────────────────────────────────────────
# Functions called from an `if` run without `set -e`, so every step is checked.
backup_db() {
    local final="$BACKUP_DIR/portfolio-$TIMESTAMP.sql.gz" ending
    DB_TMP="$BACKUP_DIR/.partial-db-$TIMESTAMP"

    in_container postgres \
        pg_dump -U "${DB_USER:-postgres}" "${DB_NAME:-portfolio_prod}" \
        | gzip > "$DB_TMP" \
        || { fail "db: pg_dump or gzip failed (see the error above) — no dump saved"; return 1; }

    # pg_dump writes this marker last, so it proves the dump was not cut short
    ending=$(gunzip -c "$DB_TMP" | tail -n 20) \
        || { fail "db: dump is not a readable gzip file — not saved"; return 1; }
    [[ "$ending" == *"PostgreSQL database dump complete"* ]] \
        || { fail "db: dump is incomplete (no 'dump complete' marker at the end) — not saved"; return 1; }

    mv "$DB_TMP" "$final" || { fail "db: could not move the dump to $final"; return 1; }
    DB_FINAL="$final"
    echo "  DB:      $final ($(du -sh "$final" | cut -f1))"
}

# ── Uploads backup ────────────────────────────────────────────────────────────
backup_uploads() {
    local final="$BACKUP_DIR/uploads-$TIMESTAMP.tar.gz" volume_files
    UPLOADS_TMP="$BACKUP_DIR/.partial-uploads-$TIMESTAMP"

    volume_files=$(in_container backend find /app/uploads -type f | wc -l | tr -d ' ') \
        || { fail "uploads: could not list /app/uploads in the backend container — is it running?"; return 1; }

    in_container backend tar czf - -C /app/uploads . > "$UPLOADS_TMP" \
        || { fail "uploads: tar in the backend container failed (see the error above) — no archive saved"; return 1; }

    UPLOADS_FILES=$(tar tvzf "$UPLOADS_TMP" | awk '/^-/ { n++ } END { print n + 0 }') \
        || { fail "uploads: archive is unreadable or truncated — not saved"; return 1; }
    if [ "$UPLOADS_FILES" -eq 0 ] && [ "$volume_files" -gt 0 ]; then
        fail "uploads: archive has no files but the volume has $volume_files — not saved"
        return 1
    fi

    mv "$UPLOADS_TMP" "$final" || { fail "uploads: could not move the archive to $final"; return 1; }
    UPLOADS_FINAL="$final"
    echo "  Uploads: $final ($(du -sh "$final" | cut -f1), $UPLOADS_FILES files; volume had $volume_files)"
    if [ "$UPLOADS_FILES" -eq 0 ]; then
        echo "  [db-backup] NOTE uploads: the volume is empty, so the archive is too. Older uploads archives are kept."
    elif [ "$UPLOADS_FILES" -lt "$volume_files" ]; then
        echo "  [db-backup] WARN uploads: archive has fewer files than the volume had (files deleted during the backup?)"
    fi
}

if ! backup_db;      then FAILED_PARTS="$FAILED_PARTS db"; fi
if ! backup_uploads; then FAILED_PARTS="$FAILED_PARTS uploads"; fi

# ── Rotation: prune backups older than 7 days, but keep the latest three ──────
# Age alone is not safe: the server was off from July to December 2026, and the
# first run afterwards deleted every older backup, leaving a single copy.
KEEP_DAYS=7
KEEP_LATEST=3
prune() {
    local d='[0-9]' files i
    # Timestamped names sort oldest first. Partial and hand-named files don't match.
    # shellcheck disable=SC2206  # $d must stay unquoted to act as a pattern
    files=("$BACKUP_DIR/$1-"$d$d$d$d$d$d$d$d-$d$d$d$d$d$d"$2")
    for (( i = 0; i < ${#files[@]} - KEEP_LATEST; i++ )); do
        find "${files[i]}" -mtime +"$KEEP_DAYS" -print -delete | sed 's/^/  Pruned:  /'
    done
}

# Only after a fully good run: with backups failing night after night, pruning
# would delete the last good copies. An emptied volume is the same risk for
# uploads, so an empty archive never pushes out older ones.
if [ -z "$FAILED_PARTS" ]; then
    prune portfolio .sql.gz
    if [ "${UPLOADS_FILES:-0}" -gt 0 ]; then
        prune uploads .tar.gz
    fi
    # Left behind only if an earlier run was killed outright
    find "$BACKUP_DIR" -name ".partial-*" -mtime +1 -delete
    echo "  Rotation done: removed backups older than $KEEP_DAYS days, always keeping the latest $KEEP_LATEST of each type."
else
    echo "  [db-backup] WARN Pruning skipped because this run failed; older backups kept."
fi
echo "  Backup folder: $(du -sh "$BACKUP_DIR" | cut -f1) used, $(df -Ph "$BACKUP_DIR" | awk 'NR == 2 { print $4 }') free on disk."

# ── Offsite sync (non-blocking, if rclone is configured) ─────────────────────
# Runs even after a partial failure, so the part that worked still goes offsite.
if command -v rclone &>/dev/null && [ -n "$(rclone listremotes 2>/dev/null)" ]; then
    "$REPO_DIR/scripts/backup/offsite-sync.sh" >> "$HOME/offsite-sync.log" 2>&1 &
    echo "  Offsite sync started in background."
fi

[ -z "$FAILED_PARTS" ] || exit 1
echo "[$(now)] Backup complete."
