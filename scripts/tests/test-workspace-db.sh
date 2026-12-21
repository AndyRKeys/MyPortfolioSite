#!/usr/bin/env bash
# test-workspace-db.sh — Workspace tables and API on real PostgreSQL (#548)
#
# The main backend tests fake the database, so they can't check ordering, dates,
# constraints or transactions. This runs backend/tests/db against a throwaway server.
#
# Usage:  bash scripts/tests/test-workspace-db.sh
# Needs:  see lib-postgres.sh, plus `npm ci` in backend/.

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=scripts/tests/lib-postgres.sh
source "$ROOT/scripts/tests/lib-postgres.sh"

sql postgres 'CREATE DATABASE workspace_test' || exit 2
export DB_HOST="$PGHOST" DB_PORT=5432 DB_NAME=workspace_test DB_USER=postgres DB_PASSWORD=unused
cd "$ROOT/backend" && npx vitest run --config vitest.db.config.js "$@"
