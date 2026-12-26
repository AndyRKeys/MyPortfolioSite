#!/usr/bin/env bash
# vapid-keys.sh — generate a VAPID key pair for push notifications (#549) and
# write it straight into an .env file. The private key is never printed and
# never appears in any command's arguments: it lives in shell variables and
# pipes only, and the file is rewritten with bash builtins.
#
# Usage:
#   bash scripts/setup/vapid-keys.sh [--force] <path/to/.env>
#     dev:  bash ~/MyPortfolioSite-dev/scripts/setup/vapid-keys.sh ~/MyPortfolioSite-dev/.env
#     prod: bash ~/MyPortfolioSite-dev/scripts/setup/vapid-keys.sh ~/MyPortfolioSite/.env
#
# Fills the VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY lines (appends them if the file
# has none), and sets VAPID_SUBJECT=https://andykeys.me only if it is empty.
# Refuses if keys are already set; --force replaces them, after which every
# subscribed device has to press Enable again. Redeploy afterwards.
#
# Exit: 0 written, 1 keys already set (nothing changed), 2 usage / file / openssl error.
# Needs: bash, openssl, od, xxd, base64.

set -euo pipefail

FORCE=0
if [[ "${1:-}" == "--force" ]]; then FORCE=1; shift; fi
ENV_FILE="${1:-}"
DEFAULT_SUBJECT='https://andykeys.me'

die() { echo "[vapid-keys] ERROR: $1" >&2; exit "${2:-2}"; }

[[ -n "$ENV_FILE" ]] || die "usage: vapid-keys.sh [--force] <path/to/.env>"
[[ -f "$ENV_FILE" ]] || die "no such file: $ENV_FILE"
[[ -w "$ENV_FILE" ]] || die "not writable: $ENV_FILE"
for tool in openssl od xxd base64; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool is not installed"
done

# ── Already set?
current() { # value of KEY in the file (last one wins), or empty
  local key="$1" line value=''
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" == "$key="* ]] && value="${line#"$key="}"
  done < "$ENV_FILE"
  printf '%s' "$value"
}
if [[ -n "$(current VAPID_PUBLIC_KEY)$(current VAPID_PRIVATE_KEY)" && $FORCE -ne 1 ]]; then
  echo "[vapid-keys] VAPID keys are already set in $ENV_FILE — nothing changed." >&2
  echo "[vapid-keys] --force replaces them (every subscribed device then has to press Enable again)." >&2
  exit 1
fi

# ── Generate: a P-256 key, as raw bytes, base64url without padding
b64url() { xxd -r -p | base64 -w0 | tr '+/' '-_' | tr -d '='; }
DER_HEX=$(openssl ecparam -name prime256v1 -genkey -noout 2>/dev/null \
  | openssl ec -outform DER 2>/dev/null | od -An -v -tx1 | tr -d ' \n') || die "openssl could not generate a key"
# ECPrivateKey (RFC 5915) for prime256v1: 30 77 02 01 01 04 20 <32-byte key>
# a0 0a <curve OID> a1 44 03 42 00 <65-byte uncompressed point, starting 04>
[[ ${#DER_HEX} -eq 242 && "$DER_HEX" == 30770201010420* && "${DER_HEX:112:2}" == "04" ]] \
  || die "openssl returned an unexpected key format"
PRIVATE_KEY=$(printf '%s' "${DER_HEX:14:64}" | b64url)
PUBLIC_KEY=$(printf '%s' "${DER_HEX:112:130}" | b64url)
unset DER_HEX
[[ ${#PRIVATE_KEY} -eq 43 && ${#PUBLIC_KEY} -eq 87 ]] || die "the generated key has the wrong length"

# ── Rewrite the file with builtins only, keeping its mode and owner
SUBJECT_NOW=$(current VAPID_SUBJECT)
TMP=$(umask 077 && mktemp "$(dirname "$ENV_FILE")/.vapid-keys.XXXXXX")
trap 'rm -f "$TMP"' EXIT
seen_pub=0 seen_priv=0 seen_subj=0
{
  while IFS= read -r line || [[ -n "$line" ]]; do
    case "$line" in
      VAPID_PUBLIC_KEY=*)  printf 'VAPID_PUBLIC_KEY=%s\n' "$PUBLIC_KEY"; seen_pub=1 ;;
      VAPID_PRIVATE_KEY=*) printf 'VAPID_PRIVATE_KEY=%s\n' "$PRIVATE_KEY"; seen_priv=1 ;;
      VAPID_SUBJECT=*)     if [[ -z "$SUBJECT_NOW" ]]; then printf 'VAPID_SUBJECT=%s\n' "$DEFAULT_SUBJECT"; else printf '%s\n' "$line"; fi; seen_subj=1 ;;
      *)                   printf '%s\n' "$line" ;;
    esac
  done < "$ENV_FILE"
  [[ $seen_pub -eq 1 ]]  || printf 'VAPID_PUBLIC_KEY=%s\n' "$PUBLIC_KEY"
  [[ $seen_priv -eq 1 ]] || printf 'VAPID_PRIVATE_KEY=%s\n' "$PRIVATE_KEY"
  [[ $seen_subj -eq 1 ]] || printf 'VAPID_SUBJECT=%s\n' "$DEFAULT_SUBJECT"
} > "$TMP"
cat "$TMP" > "$ENV_FILE"   # same inode: mode and owner unchanged
unset PRIVATE_KEY

echo "[vapid-keys] Wrote a new VAPID key pair to $ENV_FILE (the private key is not shown)."
if [[ -z "$SUBJECT_NOW" ]]; then echo "[vapid-keys] VAPID_SUBJECT set to $DEFAULT_SUBJECT"; else echo "[vapid-keys] VAPID_SUBJECT kept as it was"; fi
if [[ $FORCE -eq 1 ]]; then
  echo "[vapid-keys] The keys were replaced: every subscribed device has to press Enable again (Settings → Notifications)."
fi
echo "[vapid-keys] Redeploy for the backend to pick them up."
