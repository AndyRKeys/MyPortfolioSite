#!/usr/bin/env bash
# test-ssl-cert-names.sh — the prod deploy warns when the TLS cert misses a name (#608)
#
# Runs the real check_ssl_cert_health against certificates served by
# `openssl s_server` on a local port. systemctl and the logging helpers are
# stubs, so only the certificate checks are under test.
#
# Usage:  bash scripts/tests/test-ssl-cert-names.sh
# Needs:  openssl 1.1.1 or later (GitHub's Ubuntu runners have it).

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
command -v openssl >/dev/null || { echo "openssl not found" >&2; exit 2; }

WORK=$(mktemp -d)
SERVER_PID=""
stop_server() { [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null; wait "$SERVER_PID" 2>/dev/null; SERVER_PID=""; }
trap 'stop_server; rm -rf "$WORK"' EXIT
PASS=0; FAIL=0
pass() { PASS=$((PASS+1)); echo "  ✅ $1"; }
fail() { FAIL=$((FAIL+1)); echo "  ❌ $1"; }
assert() { if eval "$2"; then pass "$1"; else fail "$1  [$2]"; fi; }

PORT=18643
export DOMAIN=andykeys.test NGINX_PORT=$PORT

# ── Stubs
dinfo() { echo "INFO $*"; }; dok() { echo "OK $*"; }; dwarn() { echo "WARN $*"; }; dfail() { echo "FAIL $*"; }
dstatus() { echo "STATUS $*"; }; dsection() { :; }
systemctl() { echo "certbot.timer"; }
export -f dinfo dok dwarn dfail dstatus dsection systemctl

# serve <subjectAltName>: serves a fresh self-signed cert with those names on $PORT
serve() {
  stop_server
  openssl req -x509 -newkey rsa:2048 -nodes -days 90 -subj "/CN=${DOMAIN}" -addext "subjectAltName=$1" \
    -keyout "$WORK/key.pem" -out "$WORK/cert.pem" 2>/dev/null
  openssl s_server -accept "$PORT" -cert "$WORK/cert.pem" -key "$WORK/key.pem" -quiet -www >/dev/null 2>&1 &
  SERVER_PID=$!
  for _ in $(seq 50); do
    echo | timeout 2 openssl s_client -connect "localhost:$PORT" >/dev/null 2>&1 && return 0
    sleep 0.1
  done
  echo "s_server did not start" >&2; exit 2
}

# OUT is read in the strings passed to assert
# shellcheck disable=SC2034
check() { OUT=$(bash -c 'set -euo pipefail; source "$1"; check_ssl_cert_health' _ "$ROOT/scripts/deploy/deploy-lib-checks.sh" 2>&1); }
covers() { bash -c 'source "$1"; cert_covers_name "$2" "$3"' _ "$ROOT/scripts/deploy/deploy-lib-checks.sh" "$1" "$2"; }

echo "── matching names"
assert "exact name"                     'covers "DNS:andykeys.test, DNS:www.andykeys.test" www.andykeys.test'
assert "case doesn't matter"            'covers "DNS:WWW.AndyKeys.test" www.andykeys.test'
assert "a missing name"                 '! covers "DNS:andykeys.test" www.andykeys.test'
assert "a wildcard covers one label"    'covers "DNS:*.andykeys.test" www.andykeys.test'
assert "a wildcard doesn't cover the bare domain" '! covers "DNS:*.andykeys.test" andykeys.test'
assert "a wildcard doesn't cover two labels"      '! covers "DNS:*.andykeys.test" a.www.andykeys.test'
assert "a longer name isn't a match"    '! covers "DNS:www.andykeys.test.evil" www.andykeys.test'
assert "an empty list covers nothing"   '! covers "" andykeys.test'

echo "── the deploy check"
serve "DNS:andykeys.test"
check
assert "only the bare domain (today's prod cert): warns, naming www" \
  '[[ "$OUT" == *"STATUS ssl-cert-names status=warn host=andykeys.test missing=www.andykeys.test"* ]] && [[ "$OUT" == *"WARN TLS cert for andykeys.test doesn'"'"'t cover: www.andykeys.test"* ]]'
assert "expiry is still checked and fine" '[[ "$OUT" == *"STATUS ssl-cert status=ok"* ]]'

serve "DNS:andykeys.test,DNS:www.andykeys.test"
check
assert "both names: no name warning" \
  '[[ "$OUT" == *"STATUS ssl-cert-names status=ok"* ]] && [[ "$OUT" == *"OK TLS cert covers andykeys.test and www.andykeys.test"* ]] && [[ "$OUT" != *"doesn'"'"'t cover"* ]]'

serve "DNS:andykeys.test,DNS:*.andykeys.test"
check
assert "bare domain plus wildcard: no name warning" '[[ "$OUT" == *"STATUS ssl-cert-names status=ok"* ]]'

serve "DNS:www.andykeys.test"
check
assert "only www: warns, naming the bare domain" '[[ "$(grep -o "missing=[^ ]*" <<<"$OUT")" == "missing=andykeys.test" ]]'

serve "DNS:other.test"
check
assert "neither name: both listed" '[[ "$OUT" == *"missing=andykeys.test,www.andykeys.test"* ]]'

stop_server
check
assert "nothing served: one 'no cert' warning, no name check" \
  '[[ "$OUT" == *"STATUS ssl-cert status=warn reason=no-cert"* ]] && [[ "$OUT" != *"ssl-cert-names"* ]]'

echo
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
