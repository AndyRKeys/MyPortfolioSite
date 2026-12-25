#!/bin/bash
# "Why isn't the site loading?" — a read-only network and service report for
# ak-home-server (Docker Compose: portfolio_prod + portfolio_dev + ollama).
#
#   bash ~/MyPortfolioSite/scripts/infra/debug-network.sh
#
# Needs no sudo and changes nothing. Ends with a list of likely problems and
# exits 1 if it found any. It never reads .env files. The output holds IP
# addresses and log lines, so share it with Claude or keep it private rather
# than posting it publicly.
#
# Order matters: the 2026-12 outage looked like DNS but was a network link
# going down (an unplugged powered splitter), so the link is checked first.
# Rewritten for Docker in #676 (the Pi-era version used PM2 and host nginx).

PROD_DOMAIN="${PROD_DOMAIN:-andykeys.me}"
DEV_DOMAIN="${DEV_DOMAIN:-dev.andykeys.me}"
BAR="======================================="
PROBLEMS=()

have()    { command -v "$1" >/dev/null 2>&1; }
section() { echo ""; echo "--- $1 ---"; }
problem() { PROBLEMS+=("$1"); echo "  !! $1"; }
missing() { echo "  ($1 not available)"; }

echo "$BAR"
echo "DEBUG REPORT — $(date '+%Y-%m-%d %H:%M:%S %Z') — $(hostname 2>/dev/null || echo unknown-host)"
echo "$BAR"

# ── 1. Network link and routes
section "Network interfaces"
if have ip; then
  ip -brief addr show 2>&1
  ip -brief link show 2>&1
  section "Default route"
  ip route show default 2>&1 || true
  ip route show default 2>/dev/null | grep -q default || problem "no default route (no way out to the internet)"
else
  missing ip
fi

section "Link up/down events in the kernel log (last 24 h)"
if have journalctl; then
  link_events=$(journalctl -k --since "-24h" --no-pager 2>/dev/null | grep -iE "link is (down|up)|link (down|up)" || true)
  if [ -n "$link_events" ]; then
    echo "$link_events" | tail -20
    echo "$link_events" | grep -qi "down" && problem "network link went down in the last 24 h (check the cable and the powered splitter first)"
  else
    echo "  none"
  fi
else
  missing journalctl
fi

# ── 2. Public IP and DNS (DDNS)
section "Public IP and DNS"
public_ip=""
if have curl; then
  public_ip=$(curl -s --max-time 5 https://api.ipify.org 2>/dev/null)
  echo "  public IP: ${public_ip:-unknown (no internet?)}"
  [ -n "$public_ip" ] || problem "could not reach the internet to read the public IP"
else
  missing curl
fi
for domain in "$PROD_DOMAIN" "$DEV_DOMAIN"; do
  if have getent; then
    resolved=$(getent ahostsv4 "$domain" 2>/dev/null | awk 'NR==1 {print $1}')
  else
    resolved=""
  fi
  if [ -z "$resolved" ]; then
    echo "  $domain -> (does not resolve)"
    problem "$domain does not resolve"
  elif [[ "$resolved" =~ ^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.) ]]; then
    # dev is local-network only by design; prod must be public
    if [ "$domain" = "$DEV_DOMAIN" ]; then
      echo "  $domain -> $resolved (local network address: dev is home-network only, expected)"
    else
      echo "  $domain -> $resolved (local network address)"
      problem "$domain resolves to a local network address ($resolved); visitors outside the home network can't reach it"
    fi
  elif [ -n "$public_ip" ] && [ "$resolved" != "$public_ip" ]; then
    echo "  $domain -> $resolved (public IP is $public_ip)"
    problem "$domain resolves to $resolved but the public IP is $public_ip (DDNS not updated?)"
  else
    echo "  $domain -> $resolved (matches public IP)"
  fi
done

# ── 3. Containers
section "Containers"
if have docker && docker info >/dev/null 2>&1; then
  # Health is only in the Status text, e.g. "Up 2 hours (healthy)"
  ps_out=$(docker ps -a --filter name=portfolio_ --filter name=ollama --format '{{.Names}}\t{{.State}}\t{{.Status}}' 2>&1)
  printf '%s\n' "$ps_out" | awk -F'\t' 'NF {printf "  %-28s %-9s %s\n", $1, $2, $3}'
  while IFS=$'\t' read -r name state status; do
    [ -n "$name" ] || continue
    if [ "$state" != "running" ]; then
      problem "container $name is $state"
    elif [[ "$status" == *"(unhealthy)"* ]]; then
      problem "container $name is unhealthy"
    fi
  done <<< "$ps_out"
  for env in prod dev; do
    section "nginx config test ($env)"
    docker exec "portfolio_${env}-nginx-1" nginx -t 2>&1 | tail -2 || problem "nginx config test failed ($env)"
  done
elif have docker; then
  problem "Docker is not reachable (is the docker service running? is this user in the docker group?)"
else
  missing docker
fi

# ── 4. Listening ports
section "Listening ports (80, 443, 3001 dev, 61208 Glances)"
if have ss; then
  listeners=$(ss -tln 2>/dev/null)
  for port in 80 443 3001 61208; do
    if echo "$listeners" | grep -qE "[:.]${port}[[:space:]]"; then
      echo "  $port listening"
    else
      echo "  $port NOT listening"
      problem "nothing listening on port $port"
    fi
  done
else
  missing ss
fi

# ── 5. Local requests (through nginx, skipping DNS and the router)
section "Local requests"
check_url() {  # url, expected first digit(s) regex
  local code
  code=$(curl -sk -o /dev/null --max-time 8 -w '%{http_code}' "$1" 2>/dev/null)
  printf '  %-36s HTTP %s\n' "$1" "${code:-000}"
  echo "${code:-000}" | grep -qE "^$2" || problem "$1 answered HTTP ${code:-000}"
}
if have curl; then
  check_url "http://localhost/" "3"
  check_url "https://localhost/" "2"
  check_url "https://localhost/api/health" "2"
  check_url "https://localhost:3001/" "2"
  check_url "https://localhost:3001/api/health" "2"
  check_url "http://localhost:61208/api/4/status" "2"
fi

# ── 6. Certificates served
section "Certificates served"
if have openssl; then
  for target in "$PROD_DOMAIN:443" "$DEV_DOMAIN:3001"; do
    host="${target%:*}"
    echo "  $target: $(echo | timeout 6 openssl s_client -connect "localhost:${target#*:}" -servername "$host" 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null || echo 'could not read')"
  done
else
  missing openssl
fi

# ── 7. Host services
section "Host services"
if have systemctl; then
  for unit in deploy-daemon glances; do
    state=$(systemctl is-active "$unit" 2>/dev/null)
    echo "  $unit: ${state:-unknown}"
    [ "$state" = "active" ] || problem "$unit is ${state:-unknown}"
  done
else
  missing systemctl
fi

# ── 8. Recent errors in the prod logs
# Warnings and errors only: ordinary request lines carry visitors' IP addresses
if have docker && docker info >/dev/null 2>&1; then
  for c in portfolio_prod-nginx-1 portfolio_prod-backend-1; do
    section "Recent warnings and errors: $c (last 300 lines)"
    # JSON (backend) lines shortened to level, message and error; nginx lines kept as they are
    errs=$(docker logs --tail 300 "$c" 2>&1 | grep -E '"level":(40|50|60)|\[(warn|error|crit|alert|emerg)\]' | tail -10 \
      | sed -E 's/^\{"level":([0-9]+).*"message":"([^"]{0,160})[^"]*".*"msg":"([^"]{0,160})[^"]*".*/  level=\1 \3 — \2/; t
                s/^\{"level":([0-9]+).*"msg":"([^"]{0,200})[^"]*".*/  level=\1 \2/')
    echo "${errs:-  none}"
  done
fi

# ── Summary
echo ""
echo "$BAR"
if [ ${#PROBLEMS[@]} -eq 0 ]; then
  echo "No problems found."
else
  echo "Likely problems (${#PROBLEMS[@]}):"
  for p in "${PROBLEMS[@]}"; do echo "  PROBLEM: $p"; done
fi
echo "$BAR"
echo "END OF REPORT"
[ ${#PROBLEMS[@]} -eq 0 ]
