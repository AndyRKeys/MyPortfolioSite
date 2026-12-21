#!/usr/bin/env bash
# test-prune-client-errors.sh — tests for prune_client_errors against real PostgreSQL (#593)
#
# Runs the real function from scripts/deploy/deploy-lib-checks.sh on a table
# created from the real schema.sql. Only the `docker compose` and logging
# helpers are stubs.
#
# Usage:  bash scripts/tests/test-prune-client-errors.sh   (needs: see lib-postgres.sh)

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=scripts/tests/lib-postgres.sh
source "$ROOT/scripts/tests/lib-postgres.sh"

# ── Stubs
dc() {
  [ "$1 $2 $3 $4" = "exec -T postgres psql" ] || { echo "stub dc: unexpected: $*" >&2; return 99; }
  shift 4
  "$PG_BIN/psql" "$@"
}
dinfo() { echo "INFO $*"; }
dwarn() { echo "WARN $*"; }
dstatus() { echo "STATUS $*"; }
export -f dc dinfo dwarn dstatus

# Fresh table: <n> rows older than 30 days, plus one of 29 days and one new
fresh() {
  export DB_USER=postgres DB_NAME=portfolio_test
  sql postgres "DROP DATABASE IF EXISTS portfolio_test" 2>/dev/null
  sql postgres "CREATE DATABASE portfolio_test"
  sql portfolio_test "$(sed -n '/^CREATE TABLE IF NOT EXISTS client_errors/,/^);/p' "$ROOT/backend/db/schema.sql")"
  sql portfolio_test "INSERT INTO client_errors (type, message, received_at)
    SELECT 'old', 'x', now() - interval '31 days' FROM generate_series(1, $1)
    UNION ALL VALUES ('recent', 'x', now() - interval '29 days'), ('new', 'x', now())"
}
# OUT and left() are used in the strings passed to assert, which shellcheck can't see
# shellcheck disable=SC2034
# Same shell options as a deploy, so a failure that would abort one shows up here
prune() { OUT=$(bash -c 'set -euo pipefail; source "$1"; prune_client_errors; echo CONTINUED' _ "$ROOT/scripts/deploy/deploy-lib-checks.sh" 2>&1); }
# shellcheck disable=SC2329
left()  { sql portfolio_test "SELECT string_agg(type, ',' ORDER BY received_at) FROM client_errors"; }

echo "── deletes rows older than 30 days"
fresh 11; prune
assert "old rows are really gone; newer ones stay" '[ "$(left)" = recent,new ]'
assert "reports how many it deleted" '[[ "$OUT" == *"INFO client_errors pruned — 11 rows"* ]] && [[ "$OUT" != *WARN* ]]'
prune
assert "nothing left to delete: reports 0" '[ "$(left)" = recent,new ] && [[ "$OUT" == *"INFO client_errors pruned — 0 rows"* ]]'

fresh 3; prune
assert "logs a status line that quiet (dev) deploys show too" '[[ "$OUT" == *"STATUS client-errors status=ok deleted=3"* ]]'

echo "── failures are shown, and don't stop the deploy"
fresh 1; sql portfolio_test "ALTER TABLE client_errors RENAME TO gone"; prune
assert "SQL error: warns with the reason, never says pruned" '[[ "$OUT" == *"WARN "*"relation \"client_errors\" does not exist"* ]] && [[ "$OUT" != *"pruned —"* ]]'
assert "SQL error: status line says warn" '[[ "$OUT" == *"STATUS client-errors status=warn"* ]]'
assert "SQL error: the deploy carries on" '[[ "$OUT" == *CONTINUED ]]'
fresh 1; export DB_NAME=missing; prune
assert "can't connect: warns with the reason, and carries on" '[[ "$OUT" == *"WARN "*"database \"missing\" does not exist"* ]] && [[ "$OUT" == *CONTINUED ]]'

echo
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
