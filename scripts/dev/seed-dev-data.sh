#!/usr/bin/env bash
# seed-dev-data.sh — add the sample data to the dev-server database.
#
# Bash counterpart to Seed-DevData.ps1, targeting the Ubuntu dev-server stack.
# deploy.sh --seed runs this (run_dev_seed in deploy-lib-tests.sh).
#
# Adds, from the one sample list in backend/scripts/seed-data.js (#616):
#   - 15 published blog posts, 3 drafts
#   - 6 published travel memories (with coordinates), 2 drafts
#   - 14 Workspace tasks with tags, dated from today
#   - 6 Workspace notes in Markdown, 2 pinned
#   - 6 Workspace snippets (bash, sql, powershell, html) and 6 bookmarks
#   - 4 Workspace routines (1 paused); the daily job makes their tasks when due
#   - 2 trips with their bookings (#731): one past, one 45 days ahead, so no
#     trip push or reminder fires on dev
# The same list and code as "Add sample data" on the dev Deploy page, so
# "Remove sample data" there removes exactly what this adds (is_sample).
#
# It runs backend/scripts/seed-dev.js inside the backend container, which
# saves straight to the dev database: no login token, curl or JSON tools are
# needed here. That script refuses to run unless the container's DEPLOY_ENV is dev.
#
# Safe to run multiple times: anything whose title is already there is skipped,
# so nothing is added twice. Then each item is read back (tasks for their
# group, notes for their tags and pinned state, snippets, bookmarks and
# routines for their tags, trips for their bookings). Exits 1 if anything couldn't
# be added or checked.
#
# Usage (from the dev-branch checkout, e.g. ~/MyPortfolioSite-dev):
#   bash scripts/dev/seed-dev-data.sh
#
# Overridable via environment variable (both have .env / built-in fallbacks):
#   COMPOSE_FILE  (default: COMPOSE_FILE from .env, else docker-compose.yml)
#   BACKEND_SVC   (default: BACKEND_SERVICE from .env, else backend)

set -uo pipefail

# ── Read .env into local vars (explicit env overrides always win) ─────────────
_env_compose=""
_env_backend=""
if [ -f ".env" ]; then
  _env_compose=$(grep -m1 '^COMPOSE_FILE=' .env 2>/dev/null | cut -d= -f2- | tr -d '[:space:]')
  _env_backend=$(grep -m1 '^BACKEND_SERVICE=' .env 2>/dev/null | cut -d= -f2- | tr -d '[:space:]')
fi

COMPOSE_FILE="${COMPOSE_FILE:-${_env_compose:-docker-compose.yml}}"
BACKEND_SVC="${BACKEND_SVC:-${_env_backend:-backend}}"

echo ""
printf '%0.s=' {1..52}; echo ""
echo "  Dev Data Seeder — $(date '+%Y-%m-%d %H:%M:%S')"
echo "  Target: ${BACKEND_SVC} in ${COMPOSE_FILE}"
printf '%0.s=' {1..52}; echo ""
echo ""

status=0
docker compose -f "$COMPOSE_FILE" exec -T "$BACKEND_SVC" node scripts/seed-dev.js || status=$?

echo ""
if [ "$status" -ne 0 ]; then
  echo "  Seeding FAILED (exit $status), see the lines above."
  echo "  Is the backend running?  docker compose -f ${COMPOSE_FILE} ps ${BACKEND_SVC}"
fi
printf '%0.s=' {1..52}; echo ""
echo ""
exit "$status"
