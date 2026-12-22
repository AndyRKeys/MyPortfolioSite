#!/usr/bin/env bash
# test-certbot-hooks.sh — install-certbot-hooks.sh keeps both names on the cert (#608)
#
# Runs the real script against a throwaway LE_DIR. sudo, snap, certbot, docker
# and systemctl are stubs on PATH: nothing touches /etc, nginx or Let's Encrypt.
# The certificates are real (openssl), so the name check reads real ones.
#
# Usage:  bash scripts/tests/test-certbot-hooks.sh
# Needs:  bash, openssl 1.1.1 or later.

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
PASS=0; FAIL=0
pass() { PASS=$((PASS+1)); echo "  ✅ $1"; }
fail() { FAIL=$((FAIL+1)); echo "  ❌ $1"; }
assert() { if eval "$2"; then pass "$1"; else fail "$1  [$2]"; fi; }

export CALLS="$WORK/calls" LE_DIR="$WORK/le" DOMAIN=andykeys.test
mkdir -p "$WORK/bin"

# make_cert <subjectAltName>: the live cert, as certbot would leave it
make_cert() {
  mkdir -p "$LE_DIR/live/$DOMAIN"
  openssl req -x509 -newkey rsa:2048 -nodes -days 90 -subj "/CN=$DOMAIN" -addext "subjectAltName=$1" \
    -keyout "$WORK/key.pem" -out "$LE_DIR/live/$DOMAIN/cert.pem" 2>/dev/null
}
export -f make_cert; export WORK

# ── Stubs
cat > "$WORK/bin/sudo" <<'STUB'
#!/usr/bin/env bash
# Runs the command as this user, except ones that would touch the real system
case "$1" in
  ln|snap) echo "sudo $*" >> "$CALLS" ;;
  *) "$@" ;;
esac
STUB
cat > "$WORK/bin/certbot" <<'STUB'
#!/usr/bin/env bash
echo "certbot $*" >> "$CALLS"
[ "${CERTBOT_MODE:-ok}" = ok ] || { echo "Challenge failed for domain www.andykeys.test" >&2; exit 1; }
make_cert "DNS:$DOMAIN,DNS:www.$DOMAIN"
STUB
cat > "$WORK/bin/docker" <<'STUB'
#!/usr/bin/env bash
echo "docker $*" >> "$CALLS"
STUB
cat > "$WORK/bin/systemctl" <<'STUB'
#!/usr/bin/env bash
echo "snap.certbot.renew.timer"
STUB
chmod +x "$WORK/bin/"*

run() {
  : > "$CALLS"
  OUT=$(PATH="$WORK/bin:$PATH" bash "$ROOT/scripts/infra/install-certbot-hooks.sh" 2>&1); RC=$?
}
names() { openssl x509 -in "$LE_DIR/live/$DOMAIN/cert.pem" -noout -ext subjectAltName | tail -n +2 | tr -d ' '; }
calls() { grep -E "^(docker|certbot)" "$CALLS" | tr '\n' '|'; }

echo "── hooks"
rm -rf "$LE_DIR"; make_cert "DNS:$DOMAIN,DNS:www.$DOMAIN"; run
assert "exits 0" '[ "$RC" -eq 0 ]'
assert "stop and start hooks written and executable" \
  '[ -x "$LE_DIR/renewal-hooks/pre/stop-nginx.sh" ] && grep -q "^docker stop portfolio_prod-nginx-1$" "$LE_DIR/renewal-hooks/pre/stop-nginx.sh" && [ -x "$LE_DIR/renewal-hooks/post/start-nginx.sh" ] && grep -q "^docker start portfolio_prod-nginx-1$" "$LE_DIR/renewal-hooks/post/start-nginx.sh"'

echo "── certificate names"
assert "both names: says so, no reissue, nginx untouched" '[[ "$OUT" == *"Certificate covers andykeys.test and www.andykeys.test"* ]] && [ -z "$(calls)" ]'

rm -rf "$LE_DIR"; make_cert "DNS:$DOMAIN"; run
assert "bare domain only (today's prod cert): exits 0, says what's missing" '[ "$RC" -eq 0 ] && [[ "$OUT" == *"missing www.andykeys.test"* ]] && [[ "$OUT" == *"Reissued with andykeys.test and www.andykeys.test"* ]]'
assert "stops nginx, expands the same cert with both names, starts nginx, in that order" \
  '[ "$(calls)" = "docker stop portfolio_prod-nginx-1|certbot certonly --standalone --non-interactive --cert-name andykeys.test --expand -d andykeys.test -d www.andykeys.test|docker start portfolio_prod-nginx-1|" ]'
assert "no --pre-hook/--post-hook saved into the renewal config" '! grep -q -- "-hook" "$CALLS"'
assert "the cert now names both" '[ "$(names)" = "DNS:andykeys.test,DNS:www.andykeys.test" ]'
run
assert "second run: nothing to do" '[ "$RC" -eq 0 ] && [ -z "$(calls)" ]'

rm -rf "$LE_DIR"; make_cert "DNS:*.$DOMAIN"; run
assert "wildcard only: reissues for the bare domain" '[[ "$OUT" == *"missing andykeys.test"* ]] && [[ "$(calls)" == *"certbot certonly"* ]]'

rm -rf "$LE_DIR"; make_cert "DNS:$DOMAIN"; CERTBOT_MODE=fail; export CERTBOT_MODE; run; unset CERTBOT_MODE
assert "certbot fails: exits 1 with the reason and what to check" '[ "$RC" -eq 1 ] && [[ "$OUT" == *"ERROR: certbot failed (exit 1)"* ]] && [[ "$OUT" == *"www.andykeys.test resolves to this server"* ]]'
assert "certbot fails: nginx is started again" '[[ "$(calls)" == *"docker start portfolio_prod-nginx-1|" ]]'
assert "certbot fails: old cert left alone" '[ "$(names)" = "DNS:andykeys.test" ]'

rm -rf "$LE_DIR"; run
assert "no cert yet: skips the check, no certbot, nginx untouched" '[ "$RC" -eq 0 ] && [[ "$OUT" == *"No certificate for andykeys.test yet"* ]] && [ -z "$(calls)" ]'

echo
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
