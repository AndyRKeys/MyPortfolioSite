#!/usr/bin/env bash
# test-restore.sh — tests for scripts/backup/db-restore.sh against real PostgreSQL (#597)
#
# Starts a throwaway PostgreSQL server in a temp folder (Unix socket only, no
# network port) and runs the real script against it. Only `docker` is a stub: it
# runs psql on that server and records stopping and starting the backend.
#
# Usage:  bash scripts/tests/test-restore.sh
# Needs:  bash, gzip and PostgreSQL's server programs. GitHub's Ubuntu runners
#         have them; elsewhere `apt install postgresql`, or set PG_BIN=<bin folder>.
#         Not as root: PostgreSQL refuses to run as root.
#
# RESTORE_SCRIPT=<file> tests another copy of the script, e.g. an old version.

set -uo pipefail

RESTORE_SCRIPT="${RESTORE_SCRIPT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../backup" && pwd)/db-restore.sh}"
PG_BIN="${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -n 1)}"
[ -x "$PG_BIN/initdb" ] || { echo "PostgreSQL server programs not found; set PG_BIN" >&2; exit 2; }

WORK=$(mktemp -d)
trap '"$PG_BIN/pg_ctl" -D "$WORK/pg" -m immediate stop >/dev/null 2>&1; rm -rf "$WORK"' EXIT
PASS=0; FAIL=0
pass() { PASS=$((PASS+1)); echo "  ✅ $1"; }
fail() { FAIL=$((FAIL+1)); echo "  ❌ $1"; }
assert() { if eval "$2"; then pass "$1"; else fail "$1  [$2]"; fi; }

export PG_BIN PGHOST="$WORK"
{ "$PG_BIN/initdb" -D "$WORK/pg" -U postgres -A trust -E UTF8 --no-sync &&
  "$PG_BIN/pg_ctl" -D "$WORK/pg" -w -l "$WORK/pg.log" -o "-c listen_addresses='' -k '$WORK' -c fsync=off" start
} > "$WORK/setup.log" 2>&1 || { cat "$WORK/setup.log" "$WORK/pg.log"; exit 2; }

# ── Stub
mkdir -p "$WORK/bin"
cat > "$WORK/bin/docker" <<'STUB'
#!/usr/bin/env bash
[ "$1 $2 $3" = "compose -f docker-compose.yml" ] || { echo "stub docker: unexpected: $*" >&2; exit 99; }
shift 3
case "$*" in
  "stop backend")  echo stop  >> "$CALLS"; [ "$STOP_MODE" = ok ] ;;
  "start backend") echo start >> "$CALLS"; [ "$START_MODE" = ok ] ;;
  "exec -T postgres psql "*)
    shift 4
    [ "$SWAP_MODE" = fail ] && [[ "$*" == *RENAME* ]] && { echo "connection to server was lost" >&2; exit 2; }
    exec "$PG_BIN/psql" "$@" ;;
  *) echo "stub docker: unexpected: $*" >&2; exit 99 ;;
esac
STUB
chmod +x "$WORK/bin/docker"

# These are called from the strings passed to assert, which shellcheck can't see
# shellcheck disable=SC2120
sql()       { "$PG_BIN/psql" -XAtq -U postgres -d "$1" -c "$2"; }
databases() { sql postgres "SELECT datname FROM pg_database WHERE NOT datistemplate AND datname <> 'postgres' ORDER BY 1" | xargs; }
# shellcheck disable=SC2120
rows()      { sql "${1:-portfolio_prod}" "SELECT string_agg(title, ',' ORDER BY id) FROM posts" 2>/dev/null; }
kept()      { databases | tr ' ' '\n' | grep '^portfolio_prod_before_restore_'; }
calls()     { xargs < "$CALLS"; }

# Fresh server state: portfolio_prod holds "current", the backup holds "from backup"
fresh() {
  local db
  export HOME="$WORK/home" CALLS="$WORK/calls" STOP_MODE=ok START_MODE=ok SWAP_MODE=ok
  unset BACKUP_DIR DB_USER DB_NAME REPO_DIR
  for db in $(databases); do sql postgres "DROP DATABASE \"$db\" WITH (FORCE)"; done
  rm -rf "$HOME"; mkdir -p "$HOME/MyPortfolioSite" "$HOME/backups/prod"; : > "$CALLS"
  sql postgres "CREATE DATABASE portfolio_prod"
  sql portfolio_prod "CREATE TABLE posts (id int PRIMARY KEY, title text); INSERT INTO posts VALUES (1, 'from backup')"
  sql portfolio_prod "CREATE TABLE filler AS SELECT g AS id, md5(g::text) AS v FROM generate_series(1, 5000) g"
  BACKUP="$HOME/backups/prod/portfolio-20261221-020001.sql.gz"
  "$PG_BIN/pg_dump" -U postgres portfolio_prod | gzip > "$BACKUP"
  sql portfolio_prod "UPDATE posts SET title = 'current'"
}
# restore <answer> [args…]
restore()   { local a="$1"; shift; OUT=$(cd "$HOME" && echo "$a" | PATH="$WORK/bin:$PATH" bash "$RESTORE_SCRIPT" "$@" 2>&1); RC=$?; }
untouched() { [ "$(databases)" = portfolio_prod ] && [ "$(rows)" = current ]; }
failed()    { [ "$RC" -ne 0 ] && [[ "$OUT" == *"[db-restore] ERROR"* ]] && [[ "$OUT" != *"Restore complete"* ]]; }

echo "── good restore"
fresh; restore y "$BACKUP"
assert "exits 0 and says complete" '[ "$RC" -eq 0 ] && [[ "$OUT" == *"Restore complete"* ]]'
assert "live database now holds the whole backup" '[ "$(rows)" = "from backup" ] && [ "$(sql portfolio_prod "SELECT count(*) FROM filler")" = 5000 ]'
assert "previous database is kept, and its name is shown" '[ "$(rows "$(kept)")" = current ] && [[ "$OUT" == *"$(kept)"* ]]'
assert "nothing else left behind" '[ "$(databases | wc -w)" -eq 2 ]'
assert "backend stopped once, then started" '[ "$(calls)" = "stop start" ]'
fresh; restore y backups/prod/portfolio-20261221-020001.sql.gz
assert "a relative path works" '[ "$RC" -eq 0 ] && [ "$(rows)" = "from backup" ]'
fresh; sql postgres "DROP DATABASE portfolio_prod"; restore y "$BACKUP"
assert "works when the live database is missing" '[ "$RC" -eq 0 ] && [ "$(databases)" = portfolio_prod ] && [ "$(rows)" = "from backup" ]'
fresh; sql postgres "CREATE DATABASE portfolio_prod_restoring"; restore y "$BACKUP"
assert "clears a half-restored database left by a killed run" '[ "$RC" -eq 0 ] && [ "$(rows)" = "from backup" ] && [[ "$(databases)" != *restoring* ]]'
fresh; "$PG_BIN/psql" -XAtq -U postgres -d portfolio_prod -c "SELECT pg_sleep(30)" >/dev/null 2>&1 & sleep 1; restore y "$BACKUP"
assert "an open connection to the live database doesn't block it" '[ "$RC" -eq 0 ] && [ "$(rows)" = "from backup" ]'

fresh; sql postgres "CREATE DATABASE portfolio_dev"; mkdir "$HOME/dev-checkout"; echo "DB_NAME=portfolio_dev" > "$HOME/dev-checkout/.env"
export REPO_DIR="$HOME/dev-checkout"; restore y "$BACKUP"
assert "REPO_DIR points it at another checkout; prod is untouched" '[ "$RC" -eq 0 ] && [ "$(rows portfolio_dev)" = "from backup" ] && [ "$(rows)" = current ] && [ -z "$(kept)" ]'

echo "── bad backup file: refused before anything is touched"
fresh; head -c 60000 "$BACKUP" > "$WORK/bad.sql.gz"; restore y "$WORK/bad.sql.gz"
assert "cut-off file" 'failed && untouched && [ -z "$(calls)" ]'
fresh; echo "not gzip" > "$WORK/bad.sql.gz"; restore y "$WORK/bad.sql.gz"
assert "not gzip" 'failed && untouched && [ -z "$(calls)" ]'
fresh; gunzip -c "$BACKUP" | head -n 40 | gzip > "$WORK/bad.sql.gz"; restore y "$WORK/bad.sql.gz"
assert "valid gzip, but the dump never finished" 'failed && untouched && [ -z "$(calls)" ]'

echo "── restore fails part way: the live database is untouched"
fresh; { gunzip -c "$BACKUP" | sed 's/^CREATE TABLE public.posts/CREATE TABEL public.posts/'; } | gzip > "$WORK/bad.sql.gz"; restore y "$WORK/bad.sql.gz"
assert "SQL error: fails, says the site is unaffected" 'failed && untouched && [[ "$OUT" == *"has not been changed"* ]]'
assert "SQL error: the backend was never stopped" '[ -z "$(calls)" ]'
fresh; STOP_MODE=fail; restore y "$BACKUP"
assert "backend won't stop: fails, tries to start it again" 'failed && untouched && [ "$(calls)" = "stop start" ]'
fresh; SWAP_MODE=fail; restore y "$BACKUP"
assert "swap fails: live database untouched, backend started again" 'failed && untouched && [ "$(calls)" = "stop start" ]'

echo "── backend doesn't come back"
fresh; START_MODE=fail; restore y "$BACKUP"
assert "fails, and says the data was restored but the backend is down" 'failed && [ "$(rows)" = "from backup" ] && [[ "$OUT" == *"backend did not start"* ]]'

echo "── prompts and usage"
fresh; restore n "$BACKUP"
assert "answering n changes nothing" '[ "$RC" -eq 0 ] && untouched && [ -z "$(calls)" ] && [[ "$OUT" == *Aborted* ]]'
fresh; restore y
assert "no argument: lists backups from ~/backups/prod" '[ "$RC" -eq 1 ] && [[ "$OUT" == *"$BACKUP"* ]] && untouched'
fresh; rm "$BACKUP"; restore y
assert "no argument and no backups: says so" '[ "$RC" -eq 1 ] && [[ "$OUT" == *"none found in $HOME/backups/prod"* ]]'

echo
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
