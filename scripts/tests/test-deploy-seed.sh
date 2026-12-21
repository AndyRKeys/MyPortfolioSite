#!/usr/bin/env bash
# test-deploy-seed.sh — seeding dev from the deploy (--seed), and seeding without duplicates
#
# Runs the real deploy.sh argument checks, run_dev_seed and seed-dev-data.sh.
# curl, `docker compose` and the seed script's backend are stubs: nothing is
# deployed and no server is contacted.
#
# Usage:  bash scripts/tests/test-deploy-seed.sh   (needs bash, sed, grep)

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
PASS=0; FAIL=0
pass() { PASS=$((PASS+1)); echo "  ✅ $1"; }
fail() { FAIL=$((FAIL+1)); echo "  ❌ $1"; }
assert() { if eval "$2"; then pass "$1"; else fail "$1  [$2]"; fi; }

echo "── deploy.sh --seed"
# HOME is empty, so if the refusal were missing the deploy would find no repo and stop anyway
OUT=$(HOME="$WORK" bash "$ROOT/scripts/deploy/deploy.sh" --env prod --seed 2>&1); RC=$?
assert "prod refuses --seed before doing anything" '[ "$RC" -eq 1 ] && [[ "$OUT" == *"--seed is for dev only"* ]] && [[ "$OUT" != *"[deploy:"* ]]'
OUT=$(HOME="$WORK" bash "$ROOT/scripts/deploy/deploy.sh" --env dev --sede 2>&1); RC=$?
assert "an unknown option is refused, not ignored" '[ "$RC" -eq 1 ] && [[ "$OUT" == *"Unknown option: --sede"* ]]'

echo "── run_dev_seed"
export LOG_FILE="$WORK/deploy.log" REPO_DIR="$WORK/repo"
mkdir -p "$REPO_DIR/scripts/dev"
dinfo() { echo "INFO $*"; }; dok() { echo "OK $*"; }; dwarn() { echo "WARN $*"; }; dfail() { echo "FAIL $*"; }
dstatus() { echo "STATUS $*"; }; dsection() { :; }
export -f dinfo dok dwarn dfail dstatus dsection
fake_seed() { printf '%s\n' "$1" > "$REPO_DIR/scripts/dev/seed-dev-data.sh"; }
run() { OUT=$(bash -c 'set -euo pipefail; source "$1"; shift; "$@"; echo "SEED_RC=$SEED_RC"' _ "$ROOT/scripts/deploy/deploy-lib-tests.sh" "$@" 2>&1); }

fake_seed 'echo "  Seeded : 3 items"; echo "  Skipped: 23 items"; echo "[seed:workspace] added=0 skipped=14 failed=0"; echo "[seed:workspace] check=ok wrong=0 due_now=6"; pwd > "$LOG_FILE.cwd"'
: > "$LOG_FILE"; run run_dev_seed
assert "a good run reports ok with its counts" '[[ "$OUT" == *"STATUS seed status=ok added=3 skipped=23 workspace=ok"* ]] && [[ "$OUT" == *"SEED_RC=0"* ]]'
assert "it runs from the repo, and its output goes to the deploy log" '[ "$(cat "$LOG_FILE.cwd")" = "$REPO_DIR" ] && grep -q "check=ok" "$LOG_FILE"'

fake_seed 'echo "  [FAIL] Blog: x (HTTP 500)"; echo "[seed:workspace] check=failed wrong=2 due_now=4"; exit 1'
: > "$LOG_FILE"; run run_dev_seed
assert "a failed run reports failed, shows why, and sets SEED_RC" '[[ "$OUT" == *"STATUS seed status=failed"* ]] && [[ "$OUT" == *"[FAIL] Blog: x (HTTP 500)"* ]] && [[ "$OUT" == *"SEED_RC=1"* ]]'

DEPLOY_ROLLED_BACK=1 run run_dev_seed
assert "after a rollback it doesn't seed, and says why" '[[ "$OUT" == *"STATUS seed status=skipped reason=rolled-back"* ]] && [[ "$OUT" == *"SEED_RC=0"* ]]'
REGRESSION_RC=1 run run_dev_seed
assert "after failed regression tests it doesn't seed" '[[ "$OUT" == *"STATUS seed status=skipped reason=regression-failed"* ]]'

echo "── seed-dev-data.sh skips what's already there"
POSTS="$WORK/posts"; : > "$POSTS"
# curl: lists return the titles posted so far; posts are recorded; everything else is 200
curl() {
  local out="" method=GET url="" data=""
  while [ $# -gt 0 ]; do
    case "$1" in -o) out="$2"; shift 2 ;; -X) method="$2"; shift 2 ;; -d) data="$2"; shift 2 ;; -w|-H) shift 2 ;; -*) shift ;; *) url="$1"; shift ;; esac
  done
  if [ "$method" = POST ]; then
    printf '%s\n' "$data" | sed -n 's/^ *"title": *"\(.*\)",$/\1/p' >> "$POSTS"; echo '{}' > "$out"
  elif [[ "$url" == */all ]]; then
    { printf '['; sed 's/.*/{"id":1,"title":"&","slug":"x"},/' "$POSTS" | tr -d '\n' | sed 's/,$//'; printf ']'; } > "$out"
  fi
  printf 200
}
docker() { echo "[seed:workspace] check=ok wrong=0 due_now=6"; }
export -f curl docker; export POSTS
seed() { OUT=$(cd "$WORK" && TOKEN=x BASE_URL=https://dev.test bash "$ROOT/scripts/dev/seed-dev-data.sh" 2>&1); RC=$?; }
seed; first=$(wc -l < "$POSTS")
assert "first run adds all 26 posts and memories" '[ "$RC" -eq 0 ] && [ "$first" -eq 26 ] && [[ "$OUT" == *"Seeded : 26 items"* ]]'
seed
assert "second run adds none, and says they were skipped" '[ "$RC" -eq 0 ] && [ "$(wc -l < "$POSTS")" -eq 26 ] && [[ "$OUT" == *"Skipped: 26 items"* ]]'
sed -i '/^London — Spring 2025$/d' "$POSTS"; seed
assert "only what's missing is added again" '[ "$(grep -c "^London — Spring 2025$" "$POSTS")" -eq 1 ] && [[ "$OUT" == *"Seeded : 1 items"* ]]'
curl() { [ "$*" != "${*%/all}" ] && { printf 500; return; }; printf 200; }; export -f curl
seed
assert "if the existing titles can't be read, nothing is added and it fails" '[ "$RC" -eq 1 ] && [[ "$OUT" == *"Couldn'"'"'t list existing"* ]] && [[ "$OUT" != *"[OK]"* ]]'

echo
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
