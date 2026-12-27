#!/usr/bin/env bash
# Regression smoke tests — runs on the server post-deploy.
# Covers stable HTTP checks that should pass on every deploy.
#
# Usage:
#   bash scripts/tests/test-regression.sh \
#     --base-url https://dev.andykeys.me:3001 \
#     --compose-file /path/to/docker-compose.yml \
#     --service backend \
#     [--insecure]
#
# --insecure   Pass -k to curl (required for self-signed dev certs).
# --token      Token to use directly (skips minting; the test-runner scope
#              checks are skipped, as the token's scope is unknown). For manual
#              runs only: the value is on this script's own command line. The
#              deploy never passes it.
# --service    Docker Compose service name to mint the token in (default: backend).

set -euo pipefail

# ── Colours ──────────────────────────────────────────────────────────────────────

if [ -t 1 ]; then
  C_RED='\033[0;31m'; C_YELLOW='\033[0;33m'; C_GREEN='\033[0;32m'
  C_CYAN='\033[0;36m'; C_BOLD='\033[1m'; C_DIM='\033[2m'; C_RESET='\033[0m'
else
  C_RED=''; C_YELLOW=''; C_GREEN=''; C_CYAN=''; C_BOLD=''; C_DIM=''; C_RESET=''
fi

# shellcheck source=../deploy/output-lib.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../deploy/output-lib.sh"

# Honour the deploy's quiet mode (exported by dev/prod-deploy.sh). In quiet
# mode, suppress the header box, section headers, INFO lines and per-test
# PASS/SKIP rows — but ALWAYS keep FAIL rows, the final results box and the
# machine-readable [regression] line so failures stay diagnosable.
QUIET="${DEPLOY_QUIET:-0}"
say() { [ "$QUIET" = "1" ] || echo -e "$@"; }

# ── Args ────────────────────────────────────────────────────────────────────────

BASE_URL=""
TOKEN=""
COMPOSE_FILE=""
SERVICE="backend"
INSECURE=""
RESOLVE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --base-url)           BASE_URL="$2";      shift 2 ;;
    --token)              TOKEN="$2";         shift 2 ;;
    --compose-file)       COMPOSE_FILE="$2";  shift 2 ;;
    --service)            SERVICE="$2";       shift 2 ;;
    --insecure)           INSECURE="-k";      shift   ;;
    --resolve)            RESOLVE="$2";       shift 2 ;;
    --reset-rate-limits)                      shift   ;; # no-op: reset now runs unconditionally
    *) shift ;;
  esac
done

# Build curl --resolve args so the request connects to a reachable address
# (e.g. the LAN IP) while keeping the original Host/SNI for cert + routing.
# Needed because the server cannot route to its own public DNS name (no NAT
# hairpin), but the deploy must still test via the real hostname.
RESOLVE_ARGS=()
RESOLVE_IP=""
if [ -n "$RESOLVE" ]; then
  RESOLVE_ARGS=(--resolve "$RESOLVE")
  RESOLVE_IP="${RESOLVE##*:}"  # hostname:port:ip — extract the connect IP
fi

if [ -z "$BASE_URL" ]; then
  echo "Usage: $0 --base-url <url> --compose-file <file> [--service <name>] [--insecure]" >&2
  exit 1
fi

# ── Secret headers (#690) ────────────────────────────────────────────────────────
# Secrets never go on a command line: any process on the host can read one
# through `ps` or /proc/<pid>/cmdline. The service key and the test-runner
# token reach curl as `-H @file` (curl 7.55+), one header per file, in a 0700
# folder from mktemp -d that the EXIT trap removes. Files are written with the
# printf builtin under umask 077 and never printed.

SECRET_DIR=$(mktemp -d)
chmod 700 "$SECRET_DIR"
_cleanup_secrets() { [ -n "${SECRET_DIR:-}" ] && rm -rf "$SECRET_DIR"; return 0; }
trap _cleanup_secrets EXIT
# Signals end the script through exit, so the EXIT trap (and the clean-up) runs
trap 'exit 129' HUP; trap 'exit 130' INT; trap 'exit 143' TERM

# write_secret_header <file> <header line>: builtin only, so the value is never an argument
write_secret_header() {
  ( umask 077; printf '%s\n' "$2" > "$1" )
}

# ── Test-runner token (#615) ─────────────────────────────────────────────────────
# Minted inside the backend container by backend/scripts/mint-test-token.js,
# signed with SERVICE_JWT_SECRET: scope test-runner, 30 min. It can manage
# posts and travel memories only. This script never sees a secret and no
# longer signs admin tokens with JWT_SECRET.
#
# TOKEN_ENABLED is what the backend said: true = it accepts the token here,
# false = test-runner tokens are off here (prod, unless ALLOW_TEST_RUNNER_TOKENS=true),
# so the auth checks are skipped and the token is checked to be refused instead.
# Empty when --token was given or nothing could be minted.

TOKEN_ENABLED=""
if [ -z "$TOKEN" ] && [ -n "$COMPOSE_FILE" ]; then
  _mint_out=$(docker compose -f "$COMPOSE_FILE" exec -T "$SERVICE" \
    node scripts/mint-test-token.js 2>&1 || true)
  TOKEN=$(printf '%s\n' "$_mint_out" | grep '^eyJ' | tail -1 || true)
  if [ -n "$TOKEN" ]; then
    TOKEN_ENABLED=$(printf '%s\n' "$_mint_out" | grep -E '^enabled=(true|false)$' | tail -1 | cut -d= -f2 || true)
    [ -z "$TOKEN_ENABLED" ] && TOKEN_ENABLED="false"
    if [ "$TOKEN_ENABLED" = "true" ]; then
      say "  ${C_CYAN}${C_BOLD}ℹ  [INFO]${C_RESET}  test-runner token minted in $SERVICE container (30 min)"
    else
      say "  ${C_CYAN}${C_BOLD}ℹ  [INFO]${C_RESET}  test-runner tokens are off on this site — auth tests skipped, checking the token is refused"
    fi
  else
    # The mint script's own line says why (never a secret); docker's errors are kept short
    _mint_why=$(printf '%s\n' "$_mint_out" | grep -m1 '\[mint-test-token\]' || printf '%s\n' "$_mint_out" | head -1)
    echo -e "  ${C_YELLOW}${C_BOLD}⚠️  [WARN]${C_RESET}  Could not mint a test-runner token — auth tests will be skipped (${_mint_why:-no output})"
  fi
fi

# ── Service key auto-derivation (#406) ───────────────────────────────────────────
# Read SERVICE_KEY from the container so contact baseline tests can identify as
# the trusted service account and be exempt from rate limiting. Without this,
# back-to-back contact requests risk a 429 if prior test runs consumed slots.

SERVICE_KEY=""
if [ -n "$COMPOSE_FILE" ]; then
  SERVICE_KEY=$(docker compose -f "$COMPOSE_FILE" exec -T "$SERVICE" \
    printenv SERVICE_KEY 2>/dev/null | tr -d '\r\n' || true)
  if [ -n "$SERVICE_KEY" ]; then
    say "  ${C_CYAN}${C_BOLD}ℹ  [INFO]${C_RESET}  Service key loaded from $SERVICE container"
  else
    echo -e "  ${C_YELLOW}${C_BOLD}⚠️  [WARN]${C_RESET}  SERVICE_KEY not set in container — service account not authenticated; contact tests may be rate-limited; add SERVICE_KEY to .env"
  fi
fi

# Array form so it expands to nothing when SERVICE_KEY is empty. The header
# files hold the secrets; the arrays hold only their paths (#690).
SKEY_HEADER=()
if [ -n "$SERVICE_KEY" ]; then
  write_secret_header "$SECRET_DIR/service-key.hdr" "X-Service-Key: $SERVICE_KEY"
  SKEY_HEADER=(-H "@$SECRET_DIR/service-key.hdr")
fi
AUTH_HEADER=()
if [ -n "$TOKEN" ]; then
  write_secret_header "$SECRET_DIR/token.hdr" "Authorization: Bearer $TOKEN"
  AUTH_HEADER=(-H "@$SECRET_DIR/token.hdr")
fi

# ── Docker bridge gateway detection (#410) ───────────────────────────────────────
# When curl connects to the host via loopback (e.g. 127.0.0.1:443 on prod),
# Docker's NAT rewrites the source IP before the nginx container sees it, so
# the backend stores the bridge gateway (e.g. 172.20.0.1) rather than loopback.
# Ask Docker for it: the backend image has no `ip` command (#610).
DOCKER_GW=""
if [ -n "$COMPOSE_FILE" ]; then
  DOCKER_GW=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{println .Gateway}}{{end}}' \
    "$(docker compose -f "$COMPOSE_FILE" ps -q "$SERVICE" 2>/dev/null)" 2>/dev/null | head -1 | tr -d '\r\n' || true)
  if [ -n "$DOCKER_GW" ]; then
    say "  ${C_CYAN}${C_BOLD}ℹ  [INFO]${C_RESET}  Docker bridge gateway detected: $DOCKER_GW"
  else
    echo -e "  ${C_YELLOW}${C_BOLD}⚠️  [WARN]${C_RESET}  Could not detect Docker bridge gateway — rate-limit reset may be incomplete"
  fi
fi

# ── Helpers ──────────────────────────────────────────────────────────────────────

PASS=0; FAIL=0; SKIP=0
TMPFILE=$(mktemp)
TMPERR=$(mktemp)

# Deletes rate-limit rows for all IPs the regression runner may appear as:
# loopback (127.0.0.1 / ::1 / ::ffff:127.0.0.1), RESOLVE_IP (LAN IP on dev),
# and the Docker bridge gateway (the IP nginx sees when curl connects via
# loopback NAT on prod). Real user counters on other IPs are left intact.
# Called before and after the rate-limit section. Failing open matches the
# rate-limit middleware's own behaviour.
reset_rate_limits() {
  [ -n "$COMPOSE_FILE" ] || return 0
  if docker compose -f "$COMPOSE_FILE" exec -T \
      -e "RESOLVE_IP=${RESOLVE_IP}" \
      -e "DOCKER_GW=${DOCKER_GW}" \
      "$SERVICE" node --input-type=module -e "
    import('./db/pool.js')
      .then(async ({ pool }) => {
        const ips = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
        if (process.env.RESOLVE_IP) ips.push(process.env.RESOLVE_IP);
        if (process.env.DOCKER_GW)  ips.push(process.env.DOCKER_GW);
        await pool.query('DELETE FROM rate_limits WHERE ip = ANY(\$1)', [ips]);
        await pool.end();
      })
      .then(() => process.exit(0))
      .catch((e) => { process.stderr.write(String(e) + '\n'); process.exit(1); });
  " >/dev/null 2>&1; then
    say "  ${C_CYAN}${C_BOLD}ℹ  [INFO]${C_RESET}  Rate-limit counters reset"
  else
    echo -e "  ${C_YELLOW}${C_BOLD}⚠️  [WARN]${C_RESET}  Could not reset rate-limit counters — continuing"
  fi
}

trap 'rm -f "$TMPFILE" "$TMPERR"; _cleanup_secrets; reset_rate_limits' EXIT

check() {
  local name="$1" method="$2" url="$3" expect_status="$4" expect_body="${5:-}"
  shift $(( $# >= 5 ? 5 : $# ))
  # remaining args forwarded to curl (e.g. -H, -d)
  local extra=("$@")

  # curl -w prints the HTTP code (000 on connection failure) and exits non-zero
  # on failure; capture the printed code without appending a second one.
  local status
  status=$(curl -s -o "$TMPFILE" -w "%{http_code}" -X "$method" $INSECURE \
    "${RESOLVE_ARGS[@]}" "${extra[@]}" --stderr "$TMPERR" "$url" 2>/dev/null) || true
  [ -z "$status" ] && status="000"
  local body curl_err
  body=$(cat "$TMPFILE" 2>/dev/null || true)
  curl_err=$(cat "$TMPERR" 2>/dev/null | head -1 || true)

  local ok=true
  [ "$status" != "$expect_status" ] && ok=false
  [ -n "$expect_body" ] && [[ "$body" != *"$expect_body"* ]] && ok=false

  if $ok; then
    say "  ${C_GREEN}${C_BOLD}✅ [PASS]${C_RESET}  $name"
    PASS=$((PASS + 1))
  else
    local detail="expected $expect_status got $status"
    if [ "$status" = "000" ] && [ -n "$curl_err" ]; then
      detail="$detail | curl error: $curl_err"
    elif [ -n "$expect_body" ] && [[ "$body" != *"$expect_body"* ]]; then
      detail="$detail | body: $(echo "$body" | head -c 300 | tr -d '\n')"
    elif [ -n "$body" ] && [ "$status" != "$expect_status" ]; then
      detail="$detail | body: $(echo "$body" | head -c 300 | tr -d '\n')"
    fi
    echo -e "  ${C_RED}${C_BOLD}❌ [FAIL]${C_RESET}  $name — ${C_DIM}${detail}${C_RESET}"
    FAIL=$((FAIL + 1))
  fi
}

check_auth() {
  local name="$1" method="$2" url="$3" expect_status="$4" expect_body="${5:-}"
  shift $(( $# >= 5 ? 5 : $# ))
  local extra=("$@")

  if [ -z "$TOKEN" ] || [ "$TOKEN_ENABLED" = "false" ]; then
    local why="no token"
    [ "$TOKEN_ENABLED" = "false" ] && why="test-runner tokens off on this site"
    say "  ${C_YELLOW}${C_DIM}⏭  [SKIP]${C_RESET}  $name ${C_DIM}(${why})${C_RESET}"
    SKIP=$((SKIP + 1))
    return
  fi

  check "$name" "$method" "$url" "$expect_status" "$expect_body" \
    "${AUTH_HEADER[@]}" "${extra[@]}"
}

# Like check_auth, but only with a token minted here and accepted by this site:
# these check what the test-runner scope must NOT reach (#615).
check_runner_refused() {
  local name="$1" method="$2" url="$3"
  if [ "$TOKEN_ENABLED" != "true" ]; then
    say "  ${C_YELLOW}${C_DIM}⏭  [SKIP]${C_RESET}  $name ${C_DIM}(no minted test-runner token in use)${C_RESET}"
    SKIP=$((SKIP + 1))
    return
  fi
  check "$name" "$method" "$url" 403 "scope" "${AUTH_HEADER[@]}"
}

# ── Header ───────────────────────────────────────────────────────────────────────

if [ "$QUIET" != "1" ]; then
  case "$TOKEN_ENABLED" in
    true)  _reg_token_text='test-runner, minted in container' ;;
    false) _reg_token_text='test-runner off here — auth tests skipped' ;;
    *)     _reg_token_text=$([ -n "$TOKEN" ] && echo 'given with --token' || echo 'not available — auth tests skipped') ;;
  esac
  _reg_skey_text=$([ -n "$SERVICE_KEY" ] && echo 'loaded from container' || echo 'not set — contact tests may be flaky')
  _reg_gw_text=$([ -n "$DOCKER_GW" ] && echo "$DOCKER_GW" || echo 'not detected — reset may be incomplete')
  _print_multi_box "${C_CYAN}${C_BOLD}" 60 \
    "🧪 Regression Test Run — $(date '+%Y-%m-%d %H:%M:%S')" \
    "Base URL    : $BASE_URL" \
    "Token       : $_reg_token_text" \
    "Service key : $_reg_skey_text" \
    "Bridge GW   : $_reg_gw_text"
fi

# ── Rate limiting ────────────────────────────────────────────────────────────────
# Runs first, without the service account header, so the real limiter is exercised
# against an anonymous caller. /api/contact is limited to 3 requests/hour; the limiter
# fires before validation so invalid payloads still increment the counter (no
# emails sent). Targeted reset before (clean window) and after (leave prod clean —
# only loopback IPs deleted, real user counters are untouched).

say "${C_CYAN}${C_BOLD}🔷 ── Rate limiting ─────────────────────────────────────────${C_RESET}"
reset_rate_limits

for n in 1 2 3; do
  check "POST /api/contact #$n within limit returns 400" \
    POST "$BASE_URL/api/contact" 400 "" \
    -H "Content-Type: application/json" \
    -d '{"email":"bad","message":"x"}'
done

check "POST /api/contact #4 over limit returns 429" \
  POST "$BASE_URL/api/contact" 429 "Too many requests" \
  -H "Content-Type: application/json" \
  -d '{"email":"bad","message":"x"}'

reset_rate_limits  # targeted cleanup — loopback rows only

say ""

# ── No-auth baseline ─────────────────────────────────────────────────────────────
# Service key is active for contact checks so they are never rate-limited by prior
# test runs or real traffic sharing the same window.

say "${C_CYAN}${C_BOLD}🔷 ── No-auth baseline ──────────────────────────────────────${C_RESET}"

check "GET /api/posts returns 200" \
  GET "$BASE_URL/api/posts" 200

check "POST /api/contact missing name returns 400" \
  POST "$BASE_URL/api/contact" 400 "" \
  "${SKEY_HEADER[@]}" \
  -H "Content-Type: application/json" \
  -d '{"email":"test@example.com","message":"hello"}'

check "POST /api/contact invalid email returns 400" \
  POST "$BASE_URL/api/contact" 400 "" \
  "${SKEY_HEADER[@]}" \
  -H "Content-Type: application/json" \
  -d '{"name":"Test","email":"not-an-email","message":"hello"}'

check "GET /api/travel returns 200" \
  GET "$BASE_URL/api/travel" 200

check "GET /api/cv/exists returns 200 with exists field" \
  GET "$BASE_URL/api/cv/exists" 200 "exists"

check "POST /api/stats/visit?page=unknown returns 400" \
  POST "$BASE_URL/api/stats/visit?page=unknown" 400

check "Unknown route returns 404" \
  GET "$BASE_URL/api/does-not-exist" 404

# CORS: a browser at the canonical site host omits the non-standard port from
# the Origin header (e.g. https://dev.andykeys.me, not :3001). The backend must
# allow it via its SITE_HOST check. This is the exact failure from #357 —
# SITE_HOST was undefined in the container and every such origin was rejected
# with a 500. Derive the host from BASE_URL and assert the request is NOT
# rejected. Use /api/health (read-only, no DB write) rather than /api/debug/errors
# so the smoke test doesn't pollute the error log and trigger false alerts.
CORS_HOST="${BASE_URL#*://}"   # strip scheme
CORS_HOST="${CORS_HOST%%/*}"   # strip any path
CORS_HOST="${CORS_HOST%%:*}"   # strip port → bare hostname
check "GET /api/health with site-host Origin is not CORS-rejected" \
  GET "$BASE_URL/api/health" 200 "ok" \
  -H "Origin: https://${CORS_HOST}"

say ""

# ── Non-public files (2026-12-20 exposure) ───────────────────────────────────────
# nginx must never serve repo internals. HEAD-only (-I) so a failure can never
# copy file contents (e.g. .env secrets) into the deploy log via the failure detail.

say "${C_CYAN}${C_BOLD}🔷 ── Non-public files ──────────────────────────────────────${C_RESET}"

for path in /.env /.env.example /.git/HEAD /.git/config /docker-compose.yml \
            /CLAUDE.md /backend/package.json /scripts/deploy/deploy.sh /docs/RUNBOOK.md; do
  check "HEAD $path is not served (404)" HEAD "$BASE_URL$path" 404 "" -I
done
check "HEAD / still serves the homepage (200)" HEAD "$BASE_URL/" 200 "" -I
check "HEAD /resources/js/config.js still served (200)" HEAD "$BASE_URL/resources/js/config.js" 200 "" -I
check "HEAD /privacy/ serves the privacy notice (200; its folder is mounted, #717)" HEAD "$BASE_URL/privacy/" 200 "" -I

# ── Versioned styles and scripts (#612) ───────────────────────────────────────────
# Stylesheets are cached for a year, so a link without ?v=<commit> leaves
# returning visitors on old styles. nginx adds the version to every page.

for path in / /admin/; do
  page=$(curl -s $INSECURE "${RESOLVE_ARGS[@]}" "$BASE_URL$path" 2>/dev/null || true)
  unversioned=$(grep -oE '(href|src)="/[^"]*\.(css|js)"' <<< "$page" | tr '\n' ' ' || true)
  if [ -z "$unversioned" ] && grep -qE '\.css\?v=[^"]+"' <<< "$page"; then
    say "  ${C_GREEN}${C_BOLD}✅ [PASS]${C_RESET}  GET $path links to versioned styles and scripts"
    PASS=$((PASS + 1))
  else
    echo -e "  ${C_RED}${C_BOLD}❌ [FAIL]${C_RESET}  GET $path links to versioned styles and scripts — ${C_DIM}unversioned: ${unversioned:-none; no versioned stylesheet found}${C_RESET}"
    FAIL=$((FAIL + 1))
  fi
done

# ── Installable app (#549) ────────────────────────────────────────────────────────
# nginx writes the deploy version into sw.js, so each deploy is a new service
# worker with a new cache; a stale or unsubstituted sw.js leaves phones on old
# code. curl -i keeps the headers in the body so they can be matched.

say "${C_CYAN}${C_BOLD}🔷 ── Installable app ───────────────────────────────────────${C_RESET}"

home=$(curl -s $INSECURE "${RESOLVE_ARGS[@]}" "$BASE_URL/" 2>/dev/null || true)
site_version=$(grep -oE '\.css\?v=[^"]+"' <<< "$home" | head -n 1 | sed -E 's/.*\?v=([^"]+)"/\1/' || true)
sw=$(curl -s -i $INSECURE "${RESOLVE_ARGS[@]}" "$BASE_URL/sw.js" 2>/dev/null || true)
sw_version=$(grep -oE "^const DEPLOY_VERSION = '[^']*';" <<< "$sw" | sed -E "s/.*= '([^']*)';/\1/" || true)
# Checkpoint line for the deploy report (#549): plain, at the start of the
# line and printed even when DEPLOY_QUIET hides the rest
_sw_state=$([ -n "$sw_version" ] && [ "$sw_version" = "$site_version" ] && echo ok || echo mismatch)
echo "[deploy:sw] version=${sw_version:-none} site_version=${site_version:-none} status=${_sw_state}"
if grep -qE '^HTTP/[0-9.]+ 200' <<< "$sw" && grep -qi '^cache-control: no-cache' <<< "$sw" \
   && ! grep -qF '__DEPLOY_VERSION__' <<< "$sw" && [ -n "$site_version" ] && [ "$sw_version" = "$site_version" ]; then
  say "  ${C_GREEN}${C_BOLD}✅ [PASS]${C_RESET}  GET /sw.js is no-cache and carries the site version ($site_version)"
  PASS=$((PASS + 1))
else
  echo -e "  ${C_RED}${C_BOLD}❌ [FAIL]${C_RESET}  GET /sw.js is no-cache and carries the site version — ${C_DIM}status: $(head -n 1 <<< "$sw" | tr -d '\r'); sw version: ${sw_version:-none}; site version: ${site_version:-none}; cache-control: $(grep -i '^cache-control:' <<< "$sw" | tr -d '\r' || true)${C_RESET}"
  FAIL=$((FAIL + 1))
fi

manifest=$(curl -s -i $INSECURE "${RESOLVE_ARGS[@]}" "$BASE_URL/manifest.webmanifest" 2>/dev/null || true)
if grep -qE '^HTTP/[0-9.]+ 200' <<< "$manifest" && grep -qi '^content-type: application/manifest+json' <<< "$manifest" \
   && grep -qE '"start_url": *"/admin/"' <<< "$manifest"; then
  say "  ${C_GREEN}${C_BOLD}✅ [PASS]${C_RESET}  GET /manifest.webmanifest is application/manifest+json with start_url /admin/"
  PASS=$((PASS + 1))
else
  echo -e "  ${C_RED}${C_BOLD}❌ [FAIL]${C_RESET}  GET /manifest.webmanifest is application/manifest+json with start_url /admin/ — ${C_DIM}status: $(head -n 1 <<< "$manifest" | tr -d '\r'); $(grep -i '^content-type:' <<< "$manifest" | tr -d '\r' || echo 'no content-type')${C_RESET}"
  FAIL=$((FAIL + 1))
fi

say ""

# ── Vendored libraries + CSP (#564) ───────────────────────────────────────────────
# Third-party JS is self-hosted; CSP script-src must stay 'self' only. With -I,
# curl writes the response headers to the body file, so the CSP is matchable.

say "${C_CYAN}${C_BOLD}🔷 ── Vendored libraries + CSP ──────────────────────────────${C_RESET}"

for path in /resources/vendor/leaflet@1.9.4/leaflet.js /resources/vendor/leaflet@1.9.4/leaflet.css \
            /resources/vendor/leaflet@1.9.4/images/marker-icon.png \
            /resources/vendor/marked@18.4.4/marked.esm.js /resources/vendor/dompurify@3.5.2/purify.es.js \
            /resources/vendor/simplewebauthn-browser@7.4.0/index.js /resources/vendor/exifr@7.1.3/full.esm.js; do
  check "HEAD $path served (200)" HEAD "$BASE_URL$path" 200 "" -I
done
check "CSP script-src is 'self' only (no CDN origins)" HEAD "$BASE_URL/" 200 "script-src 'self';" -I
check "CSP sets object-src 'none'" HEAD "$BASE_URL/" 200 "object-src 'none'" -I

# HSTS (#565): sent only where the cert is trusted. Dev runs with --insecure
# (self-signed) and must NOT send it — HSTS would lock browsers out of dev.
if [ -z "$INSECURE" ]; then
  check "HSTS header sent (trusted cert)" HEAD "$BASE_URL/" 200 "Strict-Transport-Security: max-age=" -I
else
  hsts=$(curl -sI $INSECURE "${RESOLVE_ARGS[@]}" "$BASE_URL/" 2>/dev/null | grep -i '^strict-transport-security' || true)
  if [ -z "$hsts" ]; then
    say "  ${C_GREEN}${C_BOLD}✅ [PASS]${C_RESET}  No HSTS on self-signed env"
    PASS=$((PASS + 1))
  else
    echo -e "  ${C_RED}${C_BOLD}❌ [FAIL]${C_RESET}  No HSTS on self-signed env — ${C_DIM}got: ${hsts}${C_RESET}"
    FAIL=$((FAIL + 1))
  fi
fi

# ── Auth gating (protected routes must reject anonymous requests) ─────────────────
# One cheap request each — catches the worst regression: a protected mutating
# route going public. No token sent; all must be 401.

say "${C_CYAN}${C_BOLD}🔷 ── Auth gating ───────────────────────────────────────────${C_RESET}"

# Magic-link verify is POST-only (#566): a GET would put the bearer token in
# the URL and the access log. Dummy token — never a real one.
check "GET /api/auth/email/verify is retired (410)" \
  GET "$BASE_URL/api/auth/email/verify?token=regression-dummy" 410

check "GET /api/deploy/status without auth returns 401" \
  GET "$BASE_URL/api/deploy/status" 401

check "POST /api/upload without auth returns 401" \
  POST "$BASE_URL/api/upload" 401

check "DELETE /api/posts/1 without auth returns 401" \
  DELETE "$BASE_URL/api/posts/1" 401

check "DELETE /api/travel/1 without auth returns 401" \
  DELETE "$BASE_URL/api/travel/1" 401
# #567: the client error log must never be readable anonymously, in any env.
# Expect only the status (the body could contain stored URLs).
check "GET /api/debug/errors without auth returns 401" \
  GET "$BASE_URL/api/debug/errors?limit=1" 401

# #549: the push device list is admin-only
check "GET /api/push/devices without auth returns 401" \
  GET "$BASE_URL/api/push/devices" 401

say ""

# ── Auth-required baseline ────────────────────────────────────────────────────────

say "${C_CYAN}${C_BOLD}🔷 ── Auth-required baseline ────────────────────────────────${C_RESET}"

check_auth "POST /api/posts missing title returns 400" \
  POST "$BASE_URL/api/posts" 400 "" \
  -H "Content-Type: application/json" \
  -d '{"body_markdown":"test","post_date":"2026-01-01","post_type":"blog"}'

check_auth "POST /api/posts invalid date format returns 400" \
  POST "$BASE_URL/api/posts" 400 "" \
  -H "Content-Type: application/json" \
  -d '{"title":"test","body_markdown":"test","post_date":"not-a-date","post_type":"blog"}'

check_auth "POST /api/travel missing title returns 400" \
  POST "$BASE_URL/api/travel" 400 "" \
  -H "Content-Type: application/json" \
  -d '{"location":"Test","visit_date":"2026-01-01"}'

check "GET /api/stats/visits without auth returns 401" \
  GET "$BASE_URL/api/stats/visits" 401

# The test-runner token may manage posts and travel only (#615)
check_runner_refused "GET /api/stats/visits with the test-runner token returns 403" \
  GET "$BASE_URL/api/stats/visits"

check_runner_refused "GET /api/deploy/status with the test-runner token returns 403" \
  GET "$BASE_URL/api/deploy/status"

check_runner_refused "GET /api/auth/passkeys with the test-runner token returns 403" \
  GET "$BASE_URL/api/auth/passkeys"

# Off on this site (prod default): the backend must refuse the token outright
if [ "$TOKEN_ENABLED" = "false" ]; then
  check "POST /api/posts with a test-runner token is refused where they are off (403)" \
    POST "$BASE_URL/api/posts" 403 "not enabled" \
    "${AUTH_HEADER[@]}" -H "Content-Type: application/json" -d '{}'
fi

say ""

# ── Summary ───────────────────────────────────────────────────────────────────────

TOTAL=$((PASS + FAIL + SKIP))
STATUS=$([ "$FAIL" -eq 0 ] && echo "OK" || echo "FAIL")

if [ "$FAIL" -eq 0 ]; then
  RESULT_COLOUR="${C_GREEN}${C_BOLD}"
  RESULT_ICON="✅"
else
  RESULT_COLOUR="${C_RED}${C_BOLD}"
  RESULT_ICON="❌"
fi

_res_content_w=60
_res_title="${RESULT_ICON} Regression Results — ${STATUS}"
_res_title_w=$(_visual_width "$_res_title")
_res_title_pad=$(( _res_content_w - _res_title_w ))  # leading 2 spaces already in format string
_res_border=$(printf '═%.0s' $(seq 1 $(( _res_content_w + 2 ))))
echo ""
echo -e "${RESULT_COLOUR}╔${_res_border}╗${_OUT_RESET}"
printf "${RESULT_COLOUR}║  %s%*s║${_OUT_RESET}\n" "$_res_title" "$_res_title_pad" ""
echo -e "${RESULT_COLOUR}╠${_res_border}╣${_OUT_RESET}"
printf "${RESULT_COLOUR}║  %-${_res_content_w}s║${_OUT_RESET}\n" "Passed : $PASS / $TOTAL"
[ "$SKIP" -gt 0 ] && printf "${C_YELLOW}${C_BOLD}║  %-${_res_content_w}s║${_OUT_RESET}\n" "Skipped: $SKIP"
[ "$FAIL" -gt 0 ] && printf "${C_RED}${C_BOLD}║  %-${_res_content_w}s║${_OUT_RESET}\n" "Failed : $FAIL"
echo -e "${RESULT_COLOUR}╚${_res_border}╝${C_RESET}"
echo ""

# Machine-readable summary line — parsed by print_deploy_report, no colour codes
echo "[regression] status=${STATUS} passed=${PASS} failed=${FAIL} skipped=${SKIP} total=${TOTAL} url=${BASE_URL}"

[ "$FAIL" -eq 0 ]
