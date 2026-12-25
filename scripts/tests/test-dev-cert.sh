#!/usr/bin/env bash
# test-dev-cert.sh: tests for the dev site's Let's Encrypt cert (#626):
#   scripts/infra/dev-cert.sh       (setup / renew / install / cron)
#   scripts/infra/acme-dns-auth.py  (certbot DNS-01 hook)
#   scripts/setup/generate-dev-certs.sh (keeps a CA-issued cert)
#
# Usage:  bash scripts/tests/test-dev-cert.sh
# Needs:  bash, python3, openssl, coreutils. No server, no network.
# The acme-dns API is a local python stand-in. docker, dig and crontab are
# stubs that record their calls. Certificates are real (openssl).

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK=$(mktemp -d)
SERVER_PID=""
cleanup() { [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null; rm -rf "$WORK"; }
trap cleanup EXIT
PASS=0; FAIL=0
t_pass() { PASS=$((PASS+1)); echo "  ✅ $1"; }
t_fail() { FAIL=$((FAIL+1)); echo "  ❌ $1"; }
assert() { if eval "$2"; then t_pass "$1"; else t_fail "$1  [$2]"; fi; }

# ── Fixtures

# Self-signed cert + key: make_selfsigned <dir> <cn> <san>
make_selfsigned() {
  mkdir -p "$1"
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days "${4:-90}" \
    -keyout "$1/privkey.pem" -out "$1/fullchain.pem" -subj "/CN=$2" -addext "subjectAltName=$3" 2>/dev/null
}

# CA-issued leaf (issuer != subject): make_ca_issued <dir> <cn> [days]
make_ca_issued() {
  local d="$1"; mkdir -p "$d"
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 365 \
    -keyout "$WORK/ca.key" -out "$WORK/ca.crt" -subj "/CN=Test CA" 2>/dev/null
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
    -keyout "$d/privkey.pem" -out "$WORK/leaf.csr" -subj "/CN=$2" 2>/dev/null
  printf 'subjectAltName=DNS:%s\n' "$2" > "$WORK/leaf.ext"
  openssl x509 -req -in "$WORK/leaf.csr" -CA "$WORK/ca.crt" -CAkey "$WORK/ca.key" -CAcreateserial \
    -days "${3:-90}" -extfile "$WORK/leaf.ext" -out "$d/fullchain.pem" 2>/dev/null
}

# ── Local acme-dns stand-in
# MODE file: ok | wrong-txt | 401. Logs each request's headers + body.

cat > "$WORK/acme_stub.py" <<'PY'
import json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer
work = sys.argv[1]
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _send(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code); self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(n) or b"{}")
        with open(f"{work}/requests.log", "a") as f:
            f.write(json.dumps({"path": self.path, "user": self.headers.get("X-Api-User"),
                                "key": self.headers.get("X-Api-Key"), "body": body}) + "\n")
        mode = open(f"{work}/MODE").read().strip()
        if self.path == "/register":
            return self._send(201, {"username": "u-123", "password": "s3cret-pw",
                                    "fulldomain": "abc123.acme.test", "subdomain": "abc123", "allowfrom": []})
        if self.path == "/update":
            if mode == "401" or self.headers.get("X-Api-Key") != "s3cret-pw":
                return self._send(401, {"error": "forbidden"})
            txt = "something-else" if mode == "wrong-txt" else body["txt"]
            return self._send(200, {"txt": txt})
        self._send(404, {})
s = HTTPServer(("127.0.0.1", 0), H)
open(f"{work}/PORT", "w").write(str(s.server_port))
s.serve_forever()
PY
echo ok > "$WORK/MODE"
python3 "$WORK/acme_stub.py" "$WORK" & SERVER_PID=$!
for _ in $(seq 50); do [ -s "$WORK/PORT" ] && break; sleep 0.1; done
ACME="http://127.0.0.1:$(cat "$WORK/PORT")"

# ── acme-dns-auth.py

echo "── acme-dns-auth.py (certbot hook)"
HOOK="$ROOT/scripts/infra/acme-dns-auth.py"
cat > "$WORK/creds.json" <<EOF
{"server": "$ACME", "username": "u-123", "password": "s3cret-pw", "subdomain": "abc123", "fulldomain": "abc123.acme.test"}
EOF
VAL="a-43-char-validation-token-aaaaaaaaaaaaaaaa"
run_hook() { CERTBOT_DOMAIN=dev.example.test CERTBOT_VALIDATION="$VAL" ACME_DNS_CREDS="$WORK/creds.json" python3 "$HOOK" 2>&1; }

: > "$WORK/requests.log"
out=$(run_hook); rc=$?
assert "sets the TXT value and exits 0" '[ $rc -eq 0 ] && [[ "$out" == *"status=ok"* ]]'
assert "sends subdomain + validation, authenticated" 'grep -q "\"subdomain\": \"abc123\", \"txt\": \"$VAL\"" "$WORK/requests.log" && grep -q "\"user\": \"u-123\"" "$WORK/requests.log"'
assert "never prints the password" '[[ "$out" != *"s3cret-pw"* ]]'

echo wrong-txt > "$WORK/MODE"; out=$(run_hook); rc=$?
assert "fails when acme-dns stores a different value" '[ $rc -ne 0 ] && [[ "$out" == *"reason=not-stored"* ]]'

echo 401 > "$WORK/MODE"; out=$(run_hook); rc=$?
assert "fails on HTTP 401, says so" '[ $rc -ne 0 ] && [[ "$out" == *"reason=http-401"* ]] && [[ "$out" != *"s3cret-pw"* ]]'
echo ok > "$WORK/MODE"

out=$(CERTBOT_DOMAIN=d CERTBOT_VALIDATION=v ACME_DNS_CREDS="$WORK/nope.json" python3 "$HOOK" 2>&1); rc=$?
assert "fails on missing credentials, names the fix" '[ $rc -ne 0 ] && [[ "$out" == *"reason=bad-credentials"* ]] && [[ "$out" == *"dev-cert.sh setup"* ]]'

out=$(ACME_DNS_CREDS="$WORK/creds.json" python3 "$HOOK" 2>&1); rc=$?
assert "fails without certbot's environment" '[ $rc -ne 0 ] && [[ "$out" == *"reason=missing-env"* ]]'

out=$(sed "s#$ACME#http://127.0.0.1:9#" "$WORK/creds.json" > "$WORK/creds-down.json"; \
  CERTBOT_DOMAIN=d CERTBOT_VALIDATION=v ACME_DNS_CREDS="$WORK/creds-down.json" python3 "$HOOK" 2>&1); rc=$?
assert "fails when acme-dns is unreachable" '[ $rc -ne 0 ] && [[ "$out" == *"reason=unreachable"* ]]'

# ── dev-cert.sh: stubs

export DEV_CERT_DOMAIN=dev.example.test
export DEV_CERT_HOME="$WORK/home"
export DEV_CERT_DEST="$WORK/dest"
export DEV_CERT_LOG="$WORK/logs/dev-cert-renew.log"
export ACME_DNS_SERVER="$ACME"
export VERIFY_SLEEP=0
STUBS="$WORK/stubs"; mkdir -p "$STUBS"

# docker: records calls. `run` behaviour from $WORK/CERTBOT (issue | fail | noop);
# `issue` writes a CA-issued cert into the mounted config dir. `ps` lists nginx
# unless $WORK/NGINX_DOWN exists.
cat > "$STUBS/docker" <<EOF
#!/usr/bin/env bash
echo "\$*" >> "$WORK/docker.log"
case "\$1" in
  ps)   [ -e "$WORK/NGINX_DOWN" ] || echo portfolio_dev-nginx-1 ;;
  exec) exit 0 ;;
  run)
    case "\$(cat "$WORK/CERTBOT" 2>/dev/null || echo issue)" in
      fail) echo "certbot: challenge failed" >&2; exit 1 ;;
      noop) exit 0 ;;
      issue)
        . "$WORK/fixtures.sh"
        rm -rf "$WORK/home/config/live/dev.example.test"
        make_ca_issued "$WORK/home/config/live/dev.example.test" dev.example.test 90 ;;
    esac ;;
esac
EOF
# dig: NS → ns1.example.test. CNAME → contents of $WORK/CNAME (may be empty).
cat > "$STUBS/dig" <<EOF
#!/usr/bin/env bash
echo "\$*" >> "$WORK/dig.log"
case "\$*" in
  *" NS "*)    echo "ns1.example.test." ;;
  *" CNAME "*) cat "$WORK/CNAME" 2>/dev/null ;;
esac
EOF
# crontab: -l prints $WORK/crontab, "-" replaces it.
cat > "$STUBS/crontab" <<EOF
#!/usr/bin/env bash
if [ "\$1" = "-l" ]; then cat "$WORK/crontab" 2>/dev/null; else cat > "$WORK/crontab"; fi
EOF
chmod +x "$STUBS"/*
{ declare -f make_ca_issued; echo "WORK=$WORK"; } > "$WORK/fixtures.sh"
export DOCKER="$STUBS/docker" DIG="$STUBS/dig" CRONTAB="$STUBS/crontab"

# Source the script's functions. Run commands in subshells, because they use set -e.
# shellcheck source=/dev/null
. "$ROOT/scripts/infra/dev-cert.sh"
set +e
DC="$ROOT/scripts/infra/dev-cert.sh"
# The served cert is whatever was installed (nginx is a stub).
SERVED_OVERRIDE='served_fingerprint() { cert_fingerprint "$DEST_CRT"; }'
dc() { ( set -e; eval "$SERVED_OVERRIDE"; "$@" ); }

echo "── dev-cert.sh: run_certbot keeps prod's certbot out of it"
: > "$WORK/docker.log"; echo noop > "$WORK/CERTBOT"
dc run_certbot --version >/dev/null 2>&1
call=$(cat "$WORK/docker.log")
assert "runs as this user, not root" '[[ "$call" == *"--user $(id -u):$(id -g)"* ]]'
assert "state lives in DEV_CERT_HOME" '[[ "$call" == *"-v $WORK/home/config:/etc/letsencrypt"* ]]'
assert "never mounts the host's /etc/letsencrypt (prod)" '! grep -qE -- "-v /etc/letsencrypt" "$WORK/docker.log"'
assert "uses the digest-pinned certbot image" '[[ "$call" == *"certbot/certbot:v"*"@sha256:"* ]]'
assert "mounts the hook read-only" '[[ "$call" == *"acme-dns-auth.py:/hooks/acme-dns-auth.py:ro"* ]]'

echo "── dev-cert.sh: setup without the CNAME"
rm -rf "$WORK/home" "$WORK/dest" "$WORK/crontab"; : > "$WORK/CNAME"; : > "$WORK/docker.log"
out=$(bash "$DC" setup 2>&1); rc=$?
assert "registers with acme-dns, saves credentials (mode 600)" '[ -s "$WORK/home/config/acme-dns.json" ] && [ "$(stat -c %a "$WORK/home/config/acme-dns.json")" = 600 ]'
assert "credentials file records the server URL" 'grep -q "\"server\": \"$ACME\"" "$WORK/home/config/acme-dns.json"'
assert "stops with exit 3 and prints the CNAME to add" '[ $rc -eq 3 ] && [[ "$out" == *"_acme-challenge.dev"* ]] && [[ "$out" == *"abc123.acme.test"* ]]'
assert "asks the domain's own name server, not a resolver" 'grep -q "@ns1.example.test" "$WORK/dig.log"'
assert "doesn't run certbot or print the password" '! grep -q "^run" "$WORK/docker.log" && [[ "$out" != *"s3cret-pw"* ]]'

echo "── dev-cert.sh: setup with the CNAME"
echo "ABC123.acme.test." > "$WORK/CNAME"     # case + trailing dot as dig prints it
mkdir -p "$WORK/dest"; make_selfsigned "$WORK/old" dev.example.test "DNS:dev.example.test,IP:192.168.1.5"
cp "$WORK/old/fullchain.pem" "$WORK/dest/dev-server.crt"; cp "$WORK/old/privkey.pem" "$WORK/dest/dev-server.key"
echo "0 2 * * * /backup.sh" > "$WORK/crontab"
echo issue > "$WORK/CERTBOT"; : > "$WORK/docker.log"; : > "$WORK/requests.log"
out=$(dc cmd_setup 2>&1); rc=$?
assert "succeeds" '[ $rc -eq 0 ] && [[ "$out" == *"setup status=ok"* ]]'
assert "registers only once" '! grep -q /register "$WORK/requests.log"'
assert "issues with the DNS hook, non-interactive" 'grep -q "certonly --manual --preferred-challenges dns --manual-auth-hook python3 /hooks/acme-dns-auth.py --non-interactive" "$WORK/docker.log"'
assert "installs the new cert where nginx reads it" 'cmp -s "$WORK/home/config/live/dev.example.test/fullchain.pem" "$WORK/dest/dev-server.crt"'
assert "key is mode 600, cert 644" '[ "$(stat -c %a "$WORK/dest/dev-server.key")" = 600 ] && [ "$(stat -c %a "$WORK/dest/dev-server.crt")" = 644 ]'
assert "keeps the previous pair as .prev" 'cmp -s "$WORK/old/fullchain.pem" "$WORK/dest/dev-server.crt.prev" && [ -f "$WORK/dest/dev-server.key.prev" ]'
assert "tests nginx config, then reloads" 'grep -q "exec portfolio_dev-nginx-1 nginx -t" "$WORK/docker.log" && grep -q "exec portfolio_dev-nginx-1 nginx -s reload" "$WORK/docker.log"'
assert "adds the daily renew cron line, keeps the existing job" 'grep -q "dev-cert.sh renew >> $DEV_CERT_LOG 2>&1 # dev-cert renew (#626)" "$WORK/crontab" && grep -q "/backup.sh" "$WORK/crontab"'

echo noop > "$WORK/CERTBOT"; : > "$WORK/docker.log"   # --keep-until-expiring: certbot keeps the cert
out=$(dc cmd_setup 2>&1); rc=$?
assert "re-run: install unchanged, no reload, one cron line" '[ $rc -eq 0 ] && [[ "$out" == *"install status=unchanged"* ]] && ! grep -q "reload" "$WORK/docker.log" && [ "$(grep -c "#626" "$WORK/crontab")" -eq 1 ]'

echo "── dev-cert.sh: setup --dry-run"
: > "$WORK/docker.log"; cp "$WORK/dest/dev-server.crt" "$WORK/before.crt"
out=$(dc cmd_setup --dry-run 2>&1); rc=$?
assert "passes --dry-run to certbot, installs nothing" '[ $rc -eq 0 ] && grep -q -- "--dry-run" "$WORK/docker.log" && ! grep -q "exec" "$WORK/docker.log" && [[ "$out" == *"mode=dry-run"* ]]'

echo "── dev-cert.sh: install_cert safety"
cp "$WORK/dest/dev-server.crt" "$WORK/before.crt"
make_selfsigned "$WORK/other" x "DNS:x"
cp "$WORK/other/privkey.pem" "$WORK/home/config/live/dev.example.test/privkey.pem"   # wrong key
out=$(dc install_cert 2>&1); rc=$?
assert "refuses a key that doesn't match the cert, leaves nginx's files alone" '[ $rc -ne 0 ] && [[ "$out" == *"reason=key-cert-mismatch"* ]] && cmp -s "$WORK/before.crt" "$WORK/dest/dev-server.crt"'

echo "── dev-cert.sh: renew"
echo issue > "$WORK/CERTBOT"; : > "$WORK/docker.log"
out=$(bash -c ". '$DC'; $SERVED_OVERRIDE; set -e; cmd_renew" 2>&1); rc=$?
assert "renewed cert is installed and nginx reloaded" '[ $rc -eq 0 ] && [[ "$out" == *"renew status=ok"*"installed=1"* ]] && grep -q "nginx -s reload" "$WORK/docker.log"'
assert "calls certbot renew for this cert only" 'grep -q "renew --cert-name dev.example.test --non-interactive" "$WORK/docker.log"'

echo fail > "$WORK/CERTBOT"; cp "$WORK/dest/dev-server.crt" "$WORK/before.crt"; : > "$WORK/docker.log"
out=$(bash -c ". '$DC'; $SERVED_OVERRIDE; set -e; cmd_renew" 2>&1); rc=$?
assert "certbot failure: exit 1, says why, cert untouched, no reload" '[ $rc -eq 1 ] && [[ "$out" == *"renew status=failed reason=certbot"* ]] && cmp -s "$WORK/before.crt" "$WORK/dest/dev-server.crt" && ! grep -q reload "$WORK/docker.log"'

touch "$WORK/NGINX_DOWN"; echo issue > "$WORK/CERTBOT"
out=$(bash -c ". '$DC'; set -e; cmd_renew" 2>&1); rc=$?
assert "nginx down: installs, skips reload, says the next deploy loads it" '[ $rc -eq 0 ] && [[ "$out" == *"reason=nginx-not-running"* ]]'
rm -f "$WORK/NGINX_DOWN"

out=$(DEV_CERT_HOME="$WORK/empty" bash "$DC" renew 2>&1); rc=$?
assert "not set up: renew fails loudly with the fix" '[ $rc -eq 1 ] && [[ "$out" == *"reason=not-set-up"* ]]'

echo "── dev-cert.sh: renew status file (#606)"
ST="$WORK/logs/dev-cert-status.json"
sget() { python3 -c 'import json,sys; v=json.load(open(sys.argv[1])).get(sys.argv[2]); print("null" if v is None else v)' "$ST" "$1"; }
rm -f "$ST"; echo issue > "$WORK/CERTBOT"; : > "$WORK/docker.log"
out=$(bash -c ". '$DC'; $SERVED_OVERRIDE; set -e; cmd_renew" 2>&1); rc=$?
assert "renew ok: status file next to the renew log, result ok, days_left a number" '[ $rc -eq 0 ] && [ "$(sget result)" = ok ] && [ "$(sget job)" = dev-cert-renew ] && [[ "$(sget days_left)" =~ ^[0-9]+$ ]] && [ "$(sget reason)" = "" ]'
assert "renew ok: finished_at is ISO UTC, no temporary file left" '[[ "$(sget finished_at)" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] && [ ! -e "$ST.tmp" ]'
echo fail > "$WORK/CERTBOT"
out=$(bash -c ". '$DC'; $SERVED_OVERRIDE; set -e; cmd_renew" 2>&1); rc=$?
assert "certbot failure: status says failed, reason certbot" '[ $rc -eq 1 ] && [ "$(sget result)" = failed ] && [ "$(sget reason)" = certbot ]'
echo issue > "$WORK/CERTBOT"
out=$(bash -c ". '$DC'; served_fingerprint() { echo AA:BB; }; set -e; cmd_renew" 2>&1); rc=$?
assert "served cert mismatch: status failed, reason served" '[ $rc -ne 0 ] && [ "$(sget result)" = failed ] && [ "$(sget reason)" = served ]'
out=$(DEV_CERT_HOME="$WORK/empty" bash "$DC" renew 2>&1); rc=$?
assert "not set up: status failed, reason not-set-up" '[ $rc -eq 1 ] && [ "$(sget result)" = failed ] && [ "$(sget reason)" = not-set-up ]'

# Final review (#606): an unreadable installed cert must still produce a status file
rm -f "$ST"; mkdir -p "$WORK/broken"; echo garbage > "$WORK/broken/dev-server.crt"
out=$(DEV_CERT_DEST="$WORK/broken" bash -c ". '$DC'; set -euo pipefail; RENEW_STAGE=expiry; write_renew_status 1; echo after-write" 2>&1); rc=$?
assert "unreadable cert: status still written (failed, expiry, days_left null) under set -euo pipefail" '[[ "$out" == *after-write* ]] && [ "$(sget result)" = failed ] && [ "$(sget reason)" = expiry ] && [ "$(sget days_left)" = null ]'
rm -f "$ST"; rm -f "$WORK/broken/dev-server.crt"
out=$(DEV_CERT_DEST="$WORK/broken" bash -c ". '$DC'; set -euo pipefail; RENEW_STAGE=setup; write_renew_status 1; echo after-write" 2>&1); rc=$?
assert "missing cert: status still written with days_left null" '[[ "$out" == *after-write* ]] && [ "$(sget result)" = failed ] && [ "$(sget days_left)" = null ]'

echo "── dev-cert.sh: served cert and expiry checks"
out=$(bash -c ". '$DC'; served_fingerprint() { echo AA:BB; }; set -e; verify_served" 2>&1); rc=$?
assert "nginx serving a different cert is a failure" '[ $rc -ne 0 ] && [[ "$out" == *"reason=fingerprint-mismatch"* ]]'
make_ca_issued "$WORK/soon" dev.example.test 10
out=$(DEV_CERT_DEST="$WORK/soon2" bash -c "mkdir -p '$WORK/soon2'; cp '$WORK/soon/fullchain.pem' '$WORK/soon2/dev-server.crt'; . '$DC'; report_expiry" 2>&1); rc=$?
assert "under 21 days left is a warning that names the log" '[ $rc -ne 0 ] && [[ "$out" == *"expiry status=warn"* ]] && [[ "$out" == *"dev-cert-renew.log"* ]]'

# ── generate-dev-certs.sh

echo "── generate-dev-certs.sh keeps a CA-issued cert"
G="$WORK/gen"; mkdir -p "$G/scripts/config/certs"
make_ca_issued "$G/le" dev.example.test 90
cp "$G/le/fullchain.pem" "$G/scripts/config/certs/dev-server.crt"; cp "$G/le/privkey.pem" "$G/scripts/config/certs/dev-server.key"
out=$(cd "$G" && bash "$ROOT/scripts/setup/generate-dev-certs.sh" 192.168.1.5 dev.example.test 2>&1)
assert "CA-issued cert for the host is kept (no IP in it)" '[[ "$out" == *"Keeping CA-issued"* ]] && cmp -s "$G/le/fullchain.pem" "$G/scripts/config/certs/dev-server.crt"'

make_selfsigned "$G/ss" dev.example.test "DNS:dev.example.test"
cp "$G/ss/fullchain.pem" "$G/scripts/config/certs/dev-server.crt"; cp "$G/ss/privkey.pem" "$G/scripts/config/certs/dev-server.key"
out=$(cd "$G" && bash "$ROOT/scripts/setup/generate-dev-certs.sh" 192.168.1.5 dev.example.test 2>&1)
assert "self-signed cert missing the IP is still regenerated" '[[ "$out" == *"Regenerating"* ]] && openssl x509 -in "$G/scripts/config/certs/dev-server.crt" -noout -ext subjectAltName | grep -q "192.168.1.5"'

make_ca_issued "$G/le2" other.example.test 90
cp "$G/le2/fullchain.pem" "$G/scripts/config/certs/dev-server.crt"; cp "$G/le2/privkey.pem" "$G/scripts/config/certs/dev-server.key"
out=$(cd "$G" && bash "$ROOT/scripts/setup/generate-dev-certs.sh" 192.168.1.5 dev.example.test 2>&1)
assert "CA-issued cert for a different host is replaced" '[[ "$out" != *"Keeping CA-issued"* ]] && openssl x509 -in "$G/scripts/config/certs/dev-server.crt" -noout -ext subjectAltName | grep -q "DNS:dev.example.test"'

echo
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
