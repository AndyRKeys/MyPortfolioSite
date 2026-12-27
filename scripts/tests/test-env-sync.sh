#!/usr/bin/env bash
# test-env-sync.sh — sync_env_from_template (deploy-lib-env.sh) never loses a
# setting that has a value when a branch with an older template is deployed (#739)
#
# Usage:  bash scripts/tests/test-env-sync.sh   (needs bash and coreutils; temp files only)

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
# shellcheck source=scripts/tests/lib-common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib-common.sh"
assert() { if eval "$2"; then pass "$1"; else fail "$1  [$2]"; fi; }

# Runs the real function in its own shell with plain loggers.
# sync <template> [DRY_RUN]; output in $OUT, exit status in $RC
ENV_FILE="$WORK/.env"
sync() {
  OUT=$(ENV_FILE="$ENV_FILE" ENV_TEMPLATE="$1" DRY="${2:-0}" ROOT="$ROOT" bash -c '
    set -euo pipefail
    dsection() { :; }
    dstatus() { local n="$1"; shift; echo "[deploy:$n] $*"; }
    for f in dok dlog dinfo dwarn; do eval "$f() { echo \"$f: \$*\"; }"; done
    ddie() { echo "ddie: $*"; exit 9; }
    PLACEHOLDER_PATTERNS=("change-me" "your-")
    source "$ROOT/scripts/deploy/deploy-lib-env.sh"
    _dry_run() { [ "$DRY" = 1 ]; }
    sync_env_from_template' 2>&1); RC=$?
}
count() { grep -c "$1" "$ENV_FILE"; }
backups() { find "$WORK" -maxdepth 1 -name '.env.bak-*' | wc -l; }

printf '# Site\nSITE_HOST=\n\n# Push\nPUSH_PUBLIC=\nPUSH_PRIVATE=\n\n# Logs\nLOG_LEVEL=info\n' > "$WORK/new.example"
printf '# Site\nSITE_HOST=\n\n# Logs\nLOG_LEVEL=info\n' > "$WORK/old.example"
SECRET='s3cr3t $x #y "q"=='
printf '# Site\nSITE_HOST=dev.test\n\n# Push\nPUSH_PUBLIC=pub-value\nPUSH_PRIVATE=%s\n\n# Logs\nLOG_LEVEL=debug\n' "$SECRET" > "$ENV_FILE"
cp "$ENV_FILE" "$WORK/original"

echo "sync_env_from_template"

echo "── a branch whose template lacks two settings"
sync "$WORK/old.example" 1
assert "dry run: reports them as kept, changes nothing" '[[ $RC -eq 0 && "$OUT" == *"status=dry-run"*"would_drop=0"*"would_keep=2"* && $(backups) -eq 0 ]] && cmp -s "$ENV_FILE" "$WORK/original"'
sync "$WORK/old.example"
assert "succeeds and reports kept=2, dropped=0" '[[ $RC -eq 0 && "$OUT" == *"status=rebuilt"*"dropped=0"*"kept=2"* ]]'
assert "both values are still in .env, exactly as they were" 'grep -qxF "PUSH_PUBLIC=pub-value" "$ENV_FILE" && grep -qxF "PUSH_PRIVATE=$SECRET" "$ENV_FILE"'
assert "warns with their names, never their values" '[[ "$OUT" == *"dwarn:"*"PUSH_PUBLIC"* && "$OUT" == *"PUSH_PRIVATE"* && "$OUT" != *"pub-value"* && "$OUT" != *"s3cr3t"* ]]'
assert "the old .env is backed up" '[[ $(backups) -eq 1 ]]'

echo "── the same branch again"
cp "$ENV_FILE" "$WORK/after-first"
sync "$WORK/old.example"
assert "no rebuild, no second backup, one kept section" '[[ $RC -eq 0 && "$OUT" == *"status=ok"*"kept=2"* && $(backups) -eq 1 && $(count "Kept by the deploy") -eq 1 ]] && cmp -s "$ENV_FILE" "$WORK/after-first"'

echo "── a branch whose template has them again"
sync "$WORK/new.example"
assert ".env is exactly what it was at the start: values back in place, section gone" '[[ $RC -eq 0 ]] && cmp -s "$ENV_FILE" "$WORK/original"'

echo "── settings with no value"
printf 'SITE_HOST=dev.test\nLOG_LEVEL=debug\nRETIRED=\n' > "$ENV_FILE"
sync "$WORK/old.example"
assert "are dropped" '[[ $RC -eq 0 && "$OUT" == *"dropped=1"*"kept=0"* && $(count "^RETIRED=") -eq 0 && $(count "Kept by the deploy") -eq 0 ]]'

echo "── a value an older deploy already dropped (this change is not in its scripts)"
rm -f "$WORK"/.env.bak-*
cp "$WORK/original" "$WORK/.env.bak-20260101-000000"
printf '# Site\nSITE_HOST=dev.test\n\n# Logs\nLOG_LEVEL=debug\n' > "$ENV_FILE"
sync "$WORK/new.example"
assert "comes back empty, with a warning naming the setting and the backup, not its value" '[[ $RC -eq 0 && $(count "^PUSH_PUBLIC=$") -eq 1 && "$OUT" == *"dwarn:"*"PUSH_PUBLIC"*".env.bak-20260101-000000"* && "$OUT" != *"pub-value"* ]]'

echo "── a new setting that never had a value"
rm -f "$WORK"/.env.bak-*
printf '# Site\nSITE_HOST=dev.test\n\n# Logs\nLOG_LEVEL=debug\n' > "$ENV_FILE"
cp "$ENV_FILE" "$WORK/.env.bak-20260101-000000"
sync "$WORK/new.example"
assert "gets no such warning" '[[ $RC -eq 0 && "$OUT" != *".env.bak-20260101-000000"* ]]'

test_summary
