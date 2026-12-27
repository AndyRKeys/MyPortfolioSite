#!/usr/bin/env bash
# test-redact-env.sh — redact_env hides secret values in deploy logs (#549)
#
# Push keys (#549): VAPID_PRIVATE_KEY is a signing secret, and VAPID_SUBJECT
# may be a mailto: address, so every VAPID_* value must be redacted.
#
# Usage:  bash scripts/tests/test-redact-env.sh   (needs bash, grep)

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
# shellcheck source=scripts/tests/lib-common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib-common.sh"
assert() { if eval "$2"; then pass "$1"; else fail "$1  [$2]"; fi; }

cat > "$WORK/.env" <<'ENV'
# comment line
VAPID_PUBLIC_KEY=BPubFakePublicKeyValue
VAPID_PRIVATE_KEY=privFakePrivateKeyValue
VAPID_SUBJECT=mailto:owner@example.com
SECURITY_WEBHOOK_URL=https://ha.example.com/api/webhook/hook-id-1
PLAIN=visible
ENV

# shellcheck source=scripts/deploy/deploy-lib.sh
OUT=$(bash -c 'source "$1/scripts/deploy/deploy-lib.sh" && redact_env "$2"' _ "$ROOT" "$WORK/.env" 2>&1)

echo "redact_env (#549)"
assert "VAPID_PUBLIC_KEY is redacted"  '[[ "$OUT" == *"VAPID_PUBLIC_KEY=[redacted]"* ]]'
assert "VAPID_PRIVATE_KEY is redacted" '[[ "$OUT" == *"VAPID_PRIVATE_KEY=[redacted]"* ]] && [[ "$OUT" != *"privFakePrivateKeyValue"* ]]'
assert "VAPID_SUBJECT is redacted, so no email reaches the log" '[[ "$OUT" == *"VAPID_SUBJECT=[redacted]"* ]] && [[ "$OUT" != *"owner@example.com"* ]]'
assert "the webhook URL stays redacted (#684)" '[[ "$OUT" != *"hook-id-1"* ]]'
assert "other values pass through" '[[ "$OUT" == *"PLAIN=visible"* ]]'
assert "comments pass through" '[[ "$OUT" == *"# comment line"* ]]'

echo
test_summary
