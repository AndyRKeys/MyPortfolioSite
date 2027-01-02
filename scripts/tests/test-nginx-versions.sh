#!/usr/bin/env bash
# test-nginx-versions.sh — every page must link to versioned styles and scripts (#612)
#
# nginx tells browsers to keep stylesheets for a year, so a link without
# ?v=<commit> leaves returning visitors on old styles after a deploy.
# Renders each real template with only the settings its compose file supplies,
# runs nginx with it on local ports, and requests every page in the repo.
# The prod template is also checked for its www → bare-address redirect (#608).
# Each template is also checked for the trips mail location's 900 s wait (#776).
#
# Usage:  bash scripts/tests/test-nginx-versions.sh
# Needs:  nginx, envsubst, openssl and curl (GitHub's Ubuntu runners have them).

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
for tool in nginx envsubst openssl curl; do
  command -v "$tool" >/dev/null || { echo "$tool not found" >&2; exit 2; }
done

WORK=$(mktemp -d)
stop_nginx() { [ -f "$WORK/nginx.pid" ] && kill "$(cat "$WORK/nginx.pid")" 2>/dev/null; rm -f "$WORK/nginx.pid"; }
trap 'stop_nginx; rm -rf "$WORK"' EXIT
# shellcheck source=scripts/tests/lib-common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib-common.sh"

openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost \
  -keyout "$WORK/key.pem" -out "$WORK/cert.pem" 2>/dev/null
mapfile -t PAGES < <(cd "$ROOT" && git ls-files '*.html' ':!docs' ':!backend')

# Names set in the nginx service's `environment:` block. The nginx image leaves
# any other ${NAME} in the template as it is, so this must do the same.
compose_env_names() {
  awk '/^  [a-z]/ {svc=$1} svc=="nginx:" && /^    [a-z]/ {block=$1}
       svc=="nginx:" && block=="environment:" && /^      [A-Z_]+:/ {sub(":","",$1); print "${" $1 "}"}' "$1"
}

# test_template <template> <compose file> <version>
test_template() {
  local template="$1" compose="$2" version="$3" page html links bad="" css=0 js=0 css_url port=18443 scheme=https
  echo "── $template with $compose"
  [ "$template" = nginx-local.conf.template ] && { port=18080; scheme=http; }

  # Only ports, certificates and include paths differ from the deployed config
  DOMAIN=localhost REPO_DIR="$ROOT" APP_PORT=8080 BACKEND_HOST=backend DEPLOY_VERSION="$version" \
    envsubst "$(compose_env_names "$ROOT/$compose" | tr '\n' ' ')" < "$ROOT/scripts/config/$template" |
    sed -E "s#listen (443|3001) ssl;#listen 127.0.0.1:18443 ssl;#; s#listen 80;#listen 127.0.0.1:18080;#
            s#(ssl_certificate_key +).*#\1$WORK/key.pem;#; s#(ssl_certificate +).*#\1$WORK/cert.pem;#
            /options-ssl-nginx|ssl_dhparam/d
            s#/etc/nginx/snippets/security-headers.conf#$ROOT/scripts/config/nginx-security-headers.conf#" > "$WORK/site.conf"
  {
    echo "pid $WORK/nginx.pid; error_log $WORK/error.log; events {}"
    echo "http { include /etc/nginx/mime.types; access_log off;"
    for t in client_body proxy fastcgi uwsgi scgi; do echo "${t}_temp_path $WORK/$t;"; done
    echo "include $WORK/site.conf; }"
  } > "$WORK/nginx.conf"

  test_trips_mail_location "$ROOT/scripts/config/$template"

  if ! nginx -p "$WORK" -c "$WORK/nginx.conf" 2> "$WORK/start.log"; then
    fail "nginx starts: $(grep emerg "$WORK/start.log" | head -n 1)"; return
  fi
  pass "nginx starts"

  for page in "${PAGES[@]}"; do
    html=$(curl -skf --retry 3 --retry-connrefused "$scheme://localhost:$port/$page") || { bad+=" $page(not served)"; continue; }
    links=$(grep -oE '(href|src)="/[^"]*\.(css|js)(\?[^"]*)?"' <<< "$html")
    css=$((css + $(grep -cF ".css?v=$version\"" <<< "$links"))); js=$((js + $(grep -cF ".js?v=$version\"" <<< "$links")))
    grep -qvF "?v=$version\"" <<< "$links" && bad+=" $page"
  done
  if [ -z "$bad" ] && [ "$css" -gt 0 ] && [ "$js" -gt 0 ]; then
    pass "all ${#PAGES[@]} pages link only to versioned files ($css styles, $js scripts)"
  else
    fail "pages with unversioned links:${bad:- none} (versioned: $css styles, $js scripts)"
  fi

  css_url="$scheme://localhost:$port/resources/css/styles.css?v=$version"
  if curl -skf "$css_url" | cmp -s - "$ROOT/resources/css/styles.css"; then
    pass "the versioned stylesheet address serves the stylesheet"
  else
    fail "the versioned stylesheet address does not serve the stylesheet"
  fi
  if [ "$template" = nginx-portfolio.conf.template ]; then
    test_manifest "$scheme://localhost:$port" manifest.webmanifest "Andy Keys"
  else
    test_manifest "$scheme://localhost:$port" manifest.dev.webmanifest "AK dev"
  fi
  test_service_worker "$scheme://localhost:$port" "$version"
  [ "$template" = nginx-portfolio.conf.template ] && test_www_redirect
  stop_nginx; sleep 1
}

# Trips mail (#776): Check now and Read again can read PDFs and tours for
# minutes, so /api/trips/mail/ has its own location with 900 s timeouts, placed
# above /api/ and otherwise a copy of it; /api/ keeps nginx's 60 s default.
# block_of <template> <location line>: the block's lines, trimmed, timeouts dropped
block_of() {
  awk -v want="$2" '{line=$0; gsub(/^ +| +$/, "", line)}
       line == want {on=1; next} on && line == "}" {exit}
       on && line !~ /^proxy_(read|send)_timeout / {print line}' "$1"
}
test_trips_mail_location() {
  local file="$1" mail_line api_line mail_body api_body mail_block api_block
  mail_line=$(grep -n '^ *location \^~ /api/trips/mail/ *{' "$file" | head -n 1 | cut -d: -f1)
  api_line=$(grep -n '^ *location \^~ /api/ *{' "$file" | head -n 1 | cut -d: -f1)
  if [ -n "$mail_line" ] && [ -n "$api_line" ] && [ "$mail_line" -lt "$api_line" ]; then
    pass "location ^~ /api/trips/mail/ comes before location ^~ /api/"
  else
    fail "location ^~ /api/trips/mail/ missing or not before /api/ (lines: ${mail_line:-none}, ${api_line:-none})"; return
  fi
  mail_body=$(awk -v s="$mail_line" 'NR > s && /^ *} *$/ {exit} NR > s' "$file")
  api_body=$(awk -v s="$api_line" 'NR > s && /^ *} *$/ {exit} NR > s' "$file")
  if grep -q '^ *proxy_read_timeout 900s;' <<< "$mail_body" && grep -q '^ *proxy_send_timeout 900s;' <<< "$mail_body"; then
    pass "/api/trips/mail/ waits 900 s (proxy_read_timeout and proxy_send_timeout)"
  else
    fail "/api/trips/mail/ lacks proxy_read_timeout 900s / proxy_send_timeout 900s"
  fi
  mail_block=$(block_of "$file" 'location ^~ /api/trips/mail/ {')
  api_block=$(block_of "$file" 'location ^~ /api/ {')
  if [ -n "$api_block" ] && [ "$mail_block" = "$api_block" ]; then
    pass "/api/trips/mail/ proxies exactly like /api/ apart from the timeouts"
  else
    fail "/api/trips/mail/ differs from /api/: $(diff <(echo "$api_block") <(echo "$mail_block") | grep '^[<>]' | tr '\n' ' ')"
  fi
  if ! grep -q 'timeout' <<< "$api_body"; then
    pass "/api/ keeps nginx's default timeouts"
  else
    fail "/api/ sets its own timeout"
  fi
}

# The web app manifest (#549): its own type, always revalidated, with the
# security headers (a location that sets add_header must re-include them, #564).
# Prod serves manifest.webmanifest; dev and local serve manifest.dev.webmanifest
# at the same address, so the dev app installs orange as "AK dev".
# test_manifest <base url> <file expected> <short_name expected>
test_manifest() {
  local headers
  headers=$(curl -skf -D - -o "$WORK/manifest.out" "$1/manifest.webmanifest") || { fail "manifest is not served"; return; }
  if grep -q "\"short_name\": \"$3\"" "$WORK/manifest.out" && cmp -s "$WORK/manifest.out" "$ROOT/$2"; then
    pass "/manifest.webmanifest is $2 (short_name $3)"
  else
    fail "/manifest.webmanifest is not $2: $(grep -o '"short_name": "[^"]*"' "$WORK/manifest.out")"
  fi
  if grep -qi '^content-type: application/manifest+json' <<< "$headers" \
     && grep -qi '^cache-control: no-cache' <<< "$headers" \
     && grep -qi '^content-security-policy:' <<< "$headers"; then
    pass "manifest served as application/manifest+json, no-cache, with security headers"
  else
    fail "manifest headers wrong: $(grep -iE '^(content-type|cache-control|content-security-policy):' <<< "$headers" | cut -c1-60 | tr '\r\n' '  ')"
  fi
}

# The service worker (#549): nginx writes the deploy version into its first
# line, and the browser must always revalidate it so a deploy is picked up
test_service_worker() {
  local headers first
  headers=$(curl -skf -D - -o "$WORK/sw.out" "$1/sw.js") || { fail "sw.js is not served"; return; }
  first=$(head -n 1 "$WORK/sw.out")
  if [ "$first" = "const DEPLOY_VERSION = '$2';" ] && ! grep -q '__DEPLOY_VERSION__' "$WORK/sw.out"; then
    pass "sw.js carries the deploy version ($2)"
  else
    fail "sw.js first line is '$first', expected version $2"
  fi
  if grep -qi '^cache-control: no-cache' <<< "$headers" && grep -qi '^content-security-policy:' <<< "$headers" \
     && grep -qiE '^content-type: (application|text)/javascript' <<< "$headers"; then
    pass "sw.js served as JavaScript, no-cache, with security headers"
  else
    fail "sw.js headers wrong: $(grep -iE '^(content-type|cache-control):' <<< "$headers" | tr '\r\n' '  ')"
  fi
}

# The prod template (DOMAIN=localhost here) sends www and plain HTTP to
# https://localhost in one hop, keeping the path and query (#608)
redirect_of() { curl -sk -o /dev/null -w '%{http_code} %{redirect_url}' "$@"; }
test_www_redirect() {
  local got
  got=$(redirect_of --resolve www.localhost:18443:127.0.0.1 "https://www.localhost:18443/blog/?q=a%20b")
  [ "$got" = "301 https://localhost/blog/?q=a%20b" ] && pass "https://www → https://localhost, path and query kept" || fail "https://www redirect: got '$got'"
  got=$(redirect_of -H "Host: www.localhost" "http://127.0.0.1:18080/travel/?x=1")
  [ "$got" = "301 https://localhost/travel/?x=1" ] && pass "http://www → https://localhost in one hop" || fail "http://www redirect: got '$got'"
  got=$(redirect_of -H "Host: localhost" "http://127.0.0.1:18080/")
  [ "$got" = "301 https://localhost/" ] && pass "http:// → https://localhost" || fail "http redirect: got '$got'"
  got=$(curl -skI --resolve www.localhost:18443:127.0.0.1 "https://www.localhost:18443/" | grep -i '^strict-transport-security:')
  [ -n "$got" ] && pass "the www redirect sends the security headers (HSTS)" || fail "the www redirect sends no Strict-Transport-Security header"
  got=$(redirect_of "https://127.0.0.1:18443/")
  [ "${got%% *}" = 200 ] && pass "requests by IP still get the site (default server unchanged)" || fail "request by IP: got '$got'"
}

test_template nginx-portfolio.conf.template  docker-compose.yml       abc1234
test_template nginx-dev-server.conf.template docker-compose.yml       def5678
test_template nginx-local.conf.template      docker-compose.local.yml dev

echo
test_summary
