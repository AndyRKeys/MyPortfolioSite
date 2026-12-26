#!/usr/bin/env bash
# lib-postgres.sh — throwaway PostgreSQL server for script tests; source it, don't run it
#
# Starts a server in a temp folder (Unix socket only, no network port) and
# removes it when the test exits. Sets WORK, PG_BIN and PGHOST, and provides
# assert and sql <database> <statement>.
#
# Needs:  PostgreSQL's server programs. GitHub's Ubuntu runners have them;
#         elsewhere `apt install postgresql`, or set PG_BIN=<bin folder>.
#         Not as root: PostgreSQL refuses to run as root.

PG_BIN="${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -n 1)}"
[ -x "$PG_BIN/initdb" ] || { echo "PostgreSQL server programs not found; set PG_BIN" >&2; exit 2; }

WORK=$(mktemp -d)
trap '"$PG_BIN/pg_ctl" -D "$WORK/pg" -m immediate stop >/dev/null 2>&1; rm -rf "$WORK"' EXIT
# shellcheck source=scripts/tests/lib-common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib-common.sh"
assert() { if eval "$2"; then pass "$1"; else fail "$1  [$2]"; fi; }

export PG_BIN PGHOST="$WORK"
{ "$PG_BIN/initdb" -D "$WORK/pg" -U postgres -A trust -E UTF8 --no-sync &&
  "$PG_BIN/pg_ctl" -D "$WORK/pg" -w -l "$WORK/pg.log" -o "-c listen_addresses='' -k '$WORK' -c fsync=off" start
} > "$WORK/setup.log" 2>&1 || { cat "$WORK/setup.log" "$WORK/pg.log"; exit 2; }

sql() { "$PG_BIN/psql" -XAtq -U postgres -d "$1" -c "$2"; }
