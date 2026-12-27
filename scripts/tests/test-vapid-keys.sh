#!/usr/bin/env bash
# test-vapid-keys.sh — scripts/setup/vapid-keys.sh writes a VAPID key pair into
# .env without ever printing the private key (#549)
#
# Usage:  bash scripts/tests/test-vapid-keys.sh   (needs bash, openssl, grep)

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$ROOT/scripts/setup/vapid-keys.sh"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
# shellcheck source=scripts/tests/lib-common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib-common.sh"
assert() { if eval "$2"; then pass "$1"; else fail "$1  [$2]"; fi; }
val() { grep -E "^$1=" "$2" | tail -n1 | cut -d= -f2-; }

echo "vapid-keys.sh (#549)"

# ── Fresh keys into the template's empty lines
cat > "$WORK/.env" <<'ENV'
# ── Push notifications (#549)
VAPID_PUBLIC_KEY=
VAPID_PRIVATE_KEY=
VAPID_SUBJECT=
OTHER=keep me
ENV
chmod 600 "$WORK/.env"
OUT=$(bash "$SCRIPT" "$WORK/.env" 2>&1); RC=$?
PUB=$(val VAPID_PUBLIC_KEY "$WORK/.env"); PRIV=$(val VAPID_PRIVATE_KEY "$WORK/.env")
assert "exits 0" '[[ $RC -eq 0 ]]'
assert "public key: 65-byte uncompressed P-256 point, base64url (87 chars, starts B)" '[[ "$PUB" =~ ^B[A-Za-z0-9_-]{86}$ ]]'
assert "private key: 32 bytes, base64url (43 chars)" '[[ "$PRIV" =~ ^[A-Za-z0-9_-]{43}$ ]]'
assert "VAPID_SUBJECT is set to https://andykeys.me" '[[ "$(val VAPID_SUBJECT "$WORK/.env")" == "https://andykeys.me" ]]'
assert "the private key is never printed" '[[ -n "$PRIV" && "$OUT" != *"$PRIV"* ]]'
assert "each key appears once (filled in place, not appended)" '[[ $(grep -c "^VAPID_PRIVATE_KEY=" "$WORK/.env") -eq 1 && $(grep -c "^VAPID_PUBLIC_KEY=" "$WORK/.env") -eq 1 ]]'
assert "other lines and comments are kept" 'grep -qx "OTHER=keep me" "$WORK/.env" && grep -q "^# ── Push notifications" "$WORK/.env"'
assert "the file stays mode 600" '[[ "$(stat -c %a "$WORK/.env")" == "600" ]]'
assert "says to redeploy" '[[ "$OUT" == *"edeploy"* ]]'

# ── The private key matches the public key (derive the public point back from it)
DER_HEX="30310201010420$(printf %s "$PRIV" | tr '_-' '/+' | sed 's/$/=/' | base64 -d 2>/dev/null | od -An -tx1 | tr -d ' \n')a00a06082a8648ce3d030107"
DERIVED=$(printf %s "$DER_HEX" | xxd -r -p 2>/dev/null | openssl ec -inform DER -pubout -outform DER 2>/dev/null | tail -c 65 | base64 -w0 | tr '+/' '-_' | tr -d '=')
assert "the private key belongs to the public key" '[[ -n "$DERIVED" && "$DERIVED" == "$PUB" ]]'

# ── Keys already set: refused, file untouched
cp "$WORK/.env" "$WORK/before"
OUT=$(bash "$SCRIPT" "$WORK/.env" 2>&1); RC=$?
assert "refuses when keys are already set (exit 1)" '[[ $RC -eq 1 ]]'
assert "and leaves .env unchanged" 'cmp -s "$WORK/.env" "$WORK/before"'
assert "and says --force replaces them" '[[ "$OUT" == *"--force"* ]]'
assert "and never prints the existing private key" '[[ "$OUT" != *"$PRIV"* ]]'

# ── --force replaces them; an existing subject is kept
sed -i 's|^VAPID_SUBJECT=.*|VAPID_SUBJECT=mailto:x@example.com|' "$WORK/.env"
OUT=$(bash "$SCRIPT" --force "$WORK/.env" 2>&1); RC=$?
NEW=$(val VAPID_PRIVATE_KEY "$WORK/.env")
assert "--force: exits 0 with new keys" '[[ $RC -eq 0 && -n "$NEW" && "$NEW" != "$PRIV" ]]'
assert "--force: keeps an existing VAPID_SUBJECT" '[[ "$(val VAPID_SUBJECT "$WORK/.env")" == "mailto:x@example.com" ]]'
assert "--force: warns that every device must press Enable again" '[[ "$OUT" == *"Enable"* ]]'
assert "--force: neither private key is printed" '[[ "$OUT" != *"$NEW"* && "$OUT" != *"$PRIV"* ]]'

# ── Lines missing altogether (an older .env): appended
printf 'OTHER=x\n' > "$WORK/old.env"
bash "$SCRIPT" "$WORK/old.env" >/dev/null 2>&1; RC=$?
assert "an .env without VAPID lines gets all three appended" '[[ $RC -eq 0 && -n "$(val VAPID_PRIVATE_KEY "$WORK/old.env")" && -n "$(val VAPID_PUBLIC_KEY "$WORK/old.env")" && -n "$(val VAPID_SUBJECT "$WORK/old.env")" ]]'

# ── Bad usage
bash "$SCRIPT" "$WORK/missing.env" >/dev/null 2>&1; RC=$?
assert "a missing file is refused (exit 2)" '[[ $RC -eq 2 ]]'

# ── The secret never reaches a command line
assert "the script never puts a key in a command's arguments (no echo/sed/awk -v of the value)" \
  '! grep -nE "(sed|awk|perl)[^#]*\\\$(PRIV|priv|PRIVATE)" "$SCRIPT"'

echo
test_summary
