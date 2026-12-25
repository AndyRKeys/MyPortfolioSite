#!/usr/bin/env bash
# test-backup.sh — unit tests for scripts/backup/db-backup.sh and offsite-sync.sh (#592)
#
# Runs the real scripts in a throwaway HOME. `docker` and `rclone` are stubs on
# PATH; the docker stub runs real tar/find on a folder standing in for the
# uploads volume, so archives and restores are real.
#
# Usage:  bash scripts/tests/test-backup.sh
# Needs:  bash, tar, gzip, coreutils (GNU touch -d). No server, no Docker.
#
# BACKUP_SCRIPTS=<dir> tests another copy of the scripts, e.g. an old version.

set -uo pipefail

BACKUP_SCRIPTS="${BACKUP_SCRIPTS:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../backup" && pwd)}"

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
PASS=0; FAIL=0
pass() { PASS=$((PASS+1)); echo "  ✅ $1"; }
fail() { FAIL=$((FAIL+1)); echo "  ❌ $1"; }
assert() { if eval "$2"; then pass "$1"; else fail "$1  [$2]"; fi; }

# ── Stubs
mkdir -p "$WORK/bin" "$WORK/bin-rclone"
cat > "$WORK/bin/docker" <<'STUB'
#!/usr/bin/env bash
# Expects: compose -f docker-compose.yml exec -T <service> <command…>
[ "$1 $2 $3 $4 $5" = "compose -f docker-compose.yml exec -T" ] || { echo "stub docker: unexpected: $*" >&2; exit 99; }
service="$6"; shift 6
case "$service:$1" in
  postgres:pg_dump)
    [ "$DB_MODE" = down ] && { echo 'service "postgres" is not running' >&2; exit 1; }
    echo "-- PostgreSQL database dump"; echo "CREATE TABLE posts (id int);"
    [ "$DB_MODE" = midfail ]   && { echo "pg_dump: error: connection lost" >&2; exit 1; }
    [ "$DB_MODE" = cutshort ]  && exit 0
    printf '%s\n' "--" "-- PostgreSQL database dump complete" "--" "" "\\unrestrict abc123" ;;
  backend:find)
    [ "$UP_MODE" = down ] && { echo 'service "backend" is not running' >&2; exit 1; }
    find "$VOLUME" -type f ;;
  backend:tar)
    [ "$*" = "tar czf - -C /app/uploads ." ] || { echo "stub docker: unexpected tar: $*" >&2; exit 99; }
    case "$UP_MODE" in
      tarfail)   tar czf - -C "$VOLUME" . | head -c 60; echo "tar: read error" >&2; exit 2 ;;
      truncated) tar czf - -C "$VOLUME" . | head -c 60 ;;
      nofiles)   tar czf - -C "$EMPTY" . ;;
      *)         tar czf - -C "$VOLUME" . ;;
    esac ;;
  *) echo "stub docker: unexpected: $service $*" >&2; exit 99 ;;
esac
STUB
cat > "$WORK/bin-rclone/rclone" <<'STUB'
#!/usr/bin/env bash
if [ "$1" = listremotes ]; then echo "b2:"; exit 0; fi
echo "$*" >> "$RCLONE_CALLS"
[ "${RCLONE_MODE:-ok}" = ok ]
STUB
chmod +x "$WORK/bin/docker" "$WORK/bin-rclone/rclone"

# Fresh HOME with a repo, an uploads volume holding 3 files, and old backups
fresh() {
  export HOME="$WORK/home" VOLUME="$WORK/volume" EMPTY="$WORK/empty" RCLONE_CALLS="$WORK/rclone.calls"
  export DB_MODE=ok UP_MODE=ok
  unset BACKUP_DIR RCLONE_REMOTE RCLONE_BUCKET DB_USER DB_NAME
  rm -rf "$HOME" "$VOLUME" "$EMPTY" "$RCLONE_CALLS"
  REPO="$HOME/MyPortfolioSite"; B="$HOME/backups/prod"
  mkdir -p "$REPO/scripts/backup" "$REPO/uploads" "$B" "$VOLUME/original" "$VOLUME/thumb" "$EMPTY"
  : > "$REPO/uploads/.gitkeep"; : > "$RCLONE_CALLS"
  cp "$BACKUP_SCRIPTS"/*.sh "$REPO/scripts/backup/"; chmod +x "$REPO/scripts/backup/"*.sh
  echo "cv" > "$VOLUME/cv.pdf"
  head -c 50000 /dev/urandom > "$VOLUME/original/a photo.jpg"
  head -c 5000  /dev/urandom > "$VOLUME/thumb/clip é.jpg"
  # One 10-day-old backup and three 3-day-old ones of each type
  local day
  old_db 01 10; old_up 01 10
  for day in 02 03 04; do old_db "$day" 3; old_up "$day" 3; done
}
# old_db <day> <age in days>: earlier backups are named 2001-01-<day>, so they
# sort before the one the script makes and are easy to tell apart from it
old_db()   { echo old > "$B/portfolio-200101$1-020000.sql.gz"; touch -d "$2 days ago" "$B/portfolio-200101$1-020000.sql.gz"; }
old_up()   { echo old > "$B/uploads-200101$1-020000.tar.gz";   touch -d "$2 days ago" "$B/uploads-200101$1-020000.tar.gz"; }
db_days()  { ls "$B" | sed -n 's/^portfolio-200101\(..\)-020000\.sql\.gz$/\1/p' | xargs; }
up_days()  { ls "$B" | sed -n 's/^uploads-200101\(..\)-020000\.tar\.gz$/\1/p' | xargs; }
no_old()   { rm -f "$B"/portfolio-2001* "$B"/uploads-2001*; }
run()      { OUT=$(PATH="$WORK/bin:$PATH" bash "$REPO/scripts/backup/db-backup.sh" 2>&1); RC=$?; }
offsite()  { OUT=$(PATH="$WORK/bin-rclone:$PATH" bash "$REPO/scripts/backup/offsite-sync.sh" 2>&1); RC=$?; }
new_db()   { ls "$B"/portfolio-20[2-9]*.sql.gz 2>/dev/null; }
new_up()   { ls "$B"/uploads-20[2-9]*.tar.gz 2>/dev/null; }
sums()     { (cd "$1" && find . -type f -exec sha256sum {} + | sort); }
old_kept() { [ "$(db_days)" = "01 02 03 04" ] && [ "$(up_days)" = "01 02 03 04" ]; }
no_partials() { [ -z "$(find "$B" -name '.partial-*')" ]; }

echo "── db-backup: good run"
fresh; run
assert "exits 0 and says complete" '[ "$RC" -eq 0 ] && [[ "$OUT" == *"Backup complete."* ]]'
assert "logs the file count" '[[ "$OUT" == *"3 files; volume had 3"* ]]'
assert "DB dump saved whole" '[[ "$(gunzip -c "$(new_db)")" == *"CREATE TABLE posts"*"dump complete"* ]]'
mkdir "$WORK/restored"; tar xzf "$(new_up)" -C "$WORK/restored" 2>/dev/null
assert "restored uploads match the volume by checksum" '[ "$(sums "$WORK/restored")" = "$(sums "$VOLUME")" ]'
assert "older than 7 days pruned, 3-day-old kept even past the latest three" '[ "$(db_days)" = "02 03 04" ] && [ "$(up_days)" = "02 03 04" ]'
assert "no partial files left" no_partials

echo "── db-backup: empty volume"
fresh; rm -rf "$VOLUME"; mkdir -p "$VOLUME/original"; run
assert "not an error, but logged" '[ "$RC" -eq 0 ] && [[ "$OUT" == *"volume is empty"* ]]'
assert "older uploads archives kept, old DB dump pruned" '[ "$(up_days)" = "01 02 03 04" ] && [ "$(db_days)" = "02 03 04" ]'

echo "── db-backup: rotation always keeps the latest three"
fresh; no_old; for d in 01 02 03 04 05; do old_db "$d" 140; old_up "$d" 140; done; run
assert "long gap: new backup plus the two newest old ones survive" '[ "$RC" -eq 0 ] && [ "$(db_days)" = "04 05" ] && [ "$(up_days)" = "04 05" ] && [ -s "$(new_db)" ] && [ -s "$(new_up)" ]'
fresh; no_old; old_db 01 140; old_up 01 140; run
assert "fewer than three files: nothing pruned" '[ "$RC" -eq 0 ] && [ "$(db_days)" = "01" ] && [ "$(up_days)" = "01" ]'
fresh; no_old; for d in 01 02 03 04 05 06; do old_db "$d" 20; done; old_up 01 20; run
assert "types counted separately: many dumps don't cost an uploads archive" '[ "$(db_days)" = "05 06" ] && [ "$(up_days)" = "01" ]'
fresh; no_old; old_db 01 20; old_db 02 30; old_db 03 40; old_db 04 50; run
assert "latest is judged by the name, not the file time" '[ "$(db_days)" = "03 04" ]'
fresh; no_old; for d in 01 02 03; do old_db "$d" 20; done
for f in .partial-db-20990101-020000 portfolio-20990101-020000.sql.gz.partial portfolio-20990102-manual.sql.gz; do echo x > "$B/$f"; done; run
assert "partial and hand-named files don't count towards the three" '[ "$(db_days)" = "02 03" ] && [ -e "$B/portfolio-20990102-manual.sql.gz" ]'

echo "── db-backup: uploads failures"
for mode in "down:could not list" "tarfail:tar in the backend container failed" "truncated:unreadable or truncated" "nofiles:has no files but the volume has 3"; do
  fresh; UP_MODE="${mode%%:*}"; run
  assert "$UP_MODE: exits 1 with a clear error, never says complete" '[ "$RC" -eq 1 ] && [[ "$OUT" == *"[db-backup] ERROR uploads: "*"${mode#*:}"* ]] && [[ "$OUT" == *"Backup FAILED (parts: uploads"* ]] && [[ "$OUT" != *"Backup complete."* ]]'
  assert "$UP_MODE: no archive, no partials, DB dump kept, nothing pruned" '[ -z "$(new_up)" ] && no_partials && [ -s "$(new_db)" ] && old_kept'
done

echo "── db-backup: DB failures"
for mode in "down:pg_dump or gzip failed" "midfail:pg_dump or gzip failed" "cutshort:dump is incomplete"; do
  fresh; DB_MODE="${mode%%:*}"; run
  assert "$DB_MODE: exits 1 with a clear error, never says complete" '[ "$RC" -eq 1 ] && [[ "$OUT" == *"[db-backup] ERROR db: ${mode#*:}"* ]] && [[ "$OUT" == *"Backup FAILED (parts: db"* ]] && [[ "$OUT" != *"Backup complete."* ]]'
  assert "$DB_MODE: no dump, no partials, uploads still saved, nothing pruned" '[ -z "$(new_db)" ] && no_partials && [ -s "$(new_up)" ] && old_kept'
done
fresh; DB_MODE=down; UP_MODE=down; run
assert "both down: both reported" '[ "$RC" -eq 1 ] && [[ "$OUT" == *"(parts: db uploads"* ]] && old_kept'
fresh; mv "$REPO" "$REPO.x"
OUT=$(PATH="$WORK/bin:$PATH" bash "$REPO.x/scripts/backup/db-backup.sh" 2>&1); RC=$?
assert "repo missing: fails loudly" '[ "$RC" -ne 0 ] && [[ "$OUT" == *"Backup FAILED"* ]] && old_kept'

echo "── db-backup: owner-only permissions (#587)"
mode() { stat -c %a "$1"; }
fresh; chmod 775 "$B"; run
assert "new dump and archive are 600" '[ "$(mode "$(new_db)")" = 600 ] && [ "$(mode "$(new_up)")" = 600 ]'
assert "backup folder is 700" '[ "$(mode "$B")" = 700 ]'
assert "older backups made 600, and the run says how many" '[ -z "$(find "$B" -type f -perm /077)" ] && [[ "$OUT" == *"made 8 older backup file(s) owner-only"* ]]'
run
assert "second run: nothing to fix, no note" '[ "$RC" -eq 0 ] && [[ "$OUT" != *"older backup file(s)"* ]]'
fresh; echo x > "$B/notes.txt"; chmod 644 "$B/notes.txt"; run
assert "files that aren't backups are left alone" '[ "$(mode "$B/notes.txt")" = 644 ]'
fresh; rm -rf "$B"; run
assert "folder created owner-only" '[ "$RC" -eq 0 ] && [ "$(mode "$B")" = 700 ]'

echo "── offsite-sync"
fresh; run; offsite
assert "ships DB dumps and uploads archives from the backup folder" '[ "$RC" -eq 0 ] && grep -qF "copy $B b2:portfolio-backups/db/ --include portfolio-*.sql.gz" "$RCLONE_CALLS" && grep -qF "copy $B b2:portfolio-backups/uploads/ --include uploads-*.tar.gz" "$RCLONE_CALLS"'
assert "never uses rclone sync" '! grep -q "^sync" "$RCLONE_CALLS"'
assert "prunes offsite only past 30 days" '[ "$(grep -c "^delete .*--min-age 30d" "$RCLONE_CALLS")" -eq 2 ]'
fresh; offsite
assert "no recent local backup: offsite copies not pruned" '[ "$RC" -eq 0 ] && ! grep -q "^delete" "$RCLONE_CALLS" && [[ "$OUT" == *"not pruned"* ]]'
fresh; run; RCLONE_MODE=fail; export RCLONE_MODE; offsite; unset RCLONE_MODE
assert "rclone failure: exits non-zero, says so, prunes nothing" '[ "$RC" -ne 0 ] && [[ "$OUT" == *"[offsite-sync] ERROR"* ]] && ! grep -q "^delete" "$RCLONE_CALLS"'
fresh; UP_MODE=down; PATH="$WORK/bin-rclone:$PATH" run
for _ in 1 2 3 4 5 6 7 8 9 10; do grep -q "Offsite sync complete" "$HOME/offsite-sync.log" 2>/dev/null && break; sleep 1; done
assert "db-backup still starts offsite sync after a partial failure" '[ "$RC" -eq 1 ] && grep -q "copy .*/db/" "$RCLONE_CALLS"'

echo "── db-backup: status file for the admin Stats page (#606)"
S() { echo "$HOME/logs/backup-status.json"; }
jget() { python3 -c 'import json,sys; v=json.load(open(sys.argv[1])).get(sys.argv[2]); print("null" if v is None else v)' "$(S)" "$1"; }
fresh; printf 'DB_PASSWORD=sekret\nDB_USER=postgres\n' > "$REPO/.env"; run
assert "good run: status file written as valid JSON" '[ "$RC" -eq 0 ] && python3 -c "import json,sys; json.load(open(sys.argv[1]))" "$(S)"'
assert "good run: result ok, exit 0, job backup, version 1" '[ "$(jget result)" = ok ] && [ "$(jget exit_code)" = 0 ] && [ "$(jget job)" = backup ] && [ "$(jget version)" = 1 ]'
assert "good run: sizes are this run's files" '[ "$(jget db_bytes)" = "$(stat -c %s "$(new_db)")" ] && [ "$(jget uploads_bytes)" = "$(stat -c %s "$(new_up)")" ]'
assert "good run: uploads_files matches the archive (3)" '[ "$(jget uploads_files)" = 3 ]'
assert "good run: folder totals and free space are numbers" '[[ "$(jget backup_dir_bytes)" =~ ^[0-9]+$ ]] && [ "$(jget backup_files)" = "$(ls "$B" | grep -cE "^(portfolio|uploads)-")" ] && [[ "$(jget disk_free_bytes)" =~ ^[0-9]+$ ]]'
assert "good run: finished_at is an ISO UTC time" '[[ "$(jget finished_at)" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]]'
assert "no .env values in the status file" '! grep -q sekret "$(S)"'
assert "no temporary status file left" '[ -z "$(find "$HOME/logs" -name "*.tmp")" ]'
fresh; DB_MODE=down; run
assert "failed DB: result failed, failed_parts names db, db_bytes null, exit code non-zero" '[ "$RC" -eq 1 ] && [ "$(jget result)" = failed ] && [[ "$(jget failed_parts)" == *db* ]] && [ "$(jget db_bytes)" = null ] && [ "$(jget exit_code)" = 1 ]'
assert "failed DB: uploads part still reported" '[ "$(jget uploads_files)" = 3 ]'
fresh; UP_MODE=down; run
assert "failed uploads: uploads_bytes and uploads_files null" '[ "$(jget result)" = failed ] && [ "$(jget uploads_bytes)" = null ] && [ "$(jget uploads_files)" = null ]'
fresh; mv "$REPO" "$REPO.x"
OUT=$(PATH="$WORK/bin:$PATH" bash "$REPO.x/scripts/backup/db-backup.sh" 2>&1); RC=$?
assert "setup failure: status file still says failed" '[ "$RC" -ne 0 ] && [ "$(jget result)" = failed ]'
fresh; mkdir -p "$HOME/logs"; chmod 500 "$HOME/logs"; run; chmod 700 "$HOME/logs"
assert "unwritable logs folder: backup still succeeds and warns" '[ "$RC" -eq 0 ] && [[ "$OUT" == *"WARN status file not written"* ]]'

echo
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
