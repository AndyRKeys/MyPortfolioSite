#!/bin/bash
# Tests for scripts/infra/debug-network.sh (#676): the read-only "why isn't
# the site loading" report for the Docker server. Every outside command (ip,
# journalctl, curl, getent, docker, ss, systemctl, openssl) is a stub on PATH,
# steered by STUB_* variables. Nothing real is touched.
set -u
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/scripts/infra/debug-network.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
PASS=0; FAIL=0
pass() { echo "  ✅ $1"; PASS=$((PASS + 1)); }
fail() { echo "  ❌ $1"; FAIL=$((FAIL + 1)); }
has()  { grep -qE -- "$2" "$WORK/out" && pass "$1" || { fail "$1 (no /$2/)"; }; }
hasnt(){ grep -qE -- "$2" "$WORK/out" && fail "$1 (found /$2/)" || pass "$1"; }

STUB="$WORK/bin"; mkdir -p "$STUB"
# Log lines the docker stub returns: one ordinary request (with a visitor IP), one backend error, one nginx access line, one nginx error
export STUB_LOGS_FILE="$WORK/logs.txt"
cat > "$STUB_LOGS_FILE" <<'LOGS'
{"level":30,"msg":"request completed","x-real-ip":"198.51.100.77"}
{"level":50,"msg":"[db] query failed — timeout"}
1.2.3.4 - - "GET / HTTP/1.1" 200
2026/12/25 [error] 12#12: upstream timed out
LOGS
stub() { printf '#!/bin/bash\n%s\n' "$2" > "$STUB/$1"; chmod +x "$STUB/$1"; }
stub ip 'case "$*" in *brief*addr*) echo "eno1 UP 192.168.1.50/24";; *brief*link*) echo "eno1 UP aa:bb";; *route*) echo "default via 192.168.1.1 dev eno1";; esac'
stub journalctl 'printf "%b" "${STUB_KERNEL:-}"'
stub curl 'url="${*: -1}"
case "$url" in
  *ipify*) echo "${STUB_PUBLIC_IP:-203.0.113.7}";;
  *61208*) echo "${STUB_GLANCES:-200}";;
  *localhost:3001/api/health*) echo "${STUB_DEV_API:-200}";;
  *localhost:3001*) echo "${STUB_DEV_WEB:-200}";;
  *localhost/api/health*) echo "${STUB_PROD_API:-200}";;
  https://localhost*) echo "${STUB_PROD_WEB:-200}";;
  http://localhost*) echo "301";;
  *) echo "000";;
esac'
stub getent 'case "$2" in dev.*) echo "${STUB_DEV_DNS:-203.0.113.7} $2";; *) echo "${STUB_PROD_DNS:-203.0.113.7} $2";; esac'
stub docker 'case "$1" in
  ps) printf "%b" "${STUB_PS:-portfolio_prod-backend-1\trunning\tUp 2 hours (healthy)\nportfolio_prod-nginx-1\trunning\tUp 2 hours\nportfolio_prod-postgres-1\trunning\tUp 2 hours (healthy)\nportfolio_dev-backend-1\trunning\tUp 5 minutes (healthy)\nportfolio_dev-nginx-1\trunning\tUp 5 minutes\nportfolio_dev-postgres-1\trunning\tUp 5 minutes (healthy)\nollama\trunning\tUp 3 days\n}";;
  exec) echo "nginx: configuration file /etc/nginx/nginx.conf test is successful";;
  logs) cat "$STUB_LOGS_FILE";;
  info) exit "${STUB_DOCKER_DOWN:-0}";;
esac'
stub ss 'printf "%b" "${STUB_SS:-LISTEN 0 511 0.0.0.0:80 0.0.0.0:*\nLISTEN 0 511 0.0.0.0:443 0.0.0.0:*\nLISTEN 0 511 0.0.0.0:3001 0.0.0.0:*\nLISTEN 0 511 0.0.0.0:61208 0.0.0.0:*\n}"'
stub systemctl 'echo "${STUB_DAEMON:-active}"'
stub openssl 'echo "notAfter=Mar 24 15:06:25 2027 GMT"'
stub timeout 'shift; "$@"'
stub hostname 'echo ak-home-server'

# Only basic utilities plus the stubs, so a removed stub really is a missing tool
CORE="$WORK/core"; mkdir -p "$CORE"
for t in bash env grep awk sed date cat head tail tr cut sort uniq wc printf mktemp rm dirname basename sleep; do
  p=$(command -v "$t") && ln -s "$p" "$CORE/$t"
done
run() { env PATH="$STUB:$CORE" HOME="$WORK/home" "$@" bash "$SCRIPT" > "$WORK/out" 2>&1; echo $? > "$WORK/rc"; }
mkdir -p "$WORK/home/MyPortfolioSite"; echo "JWT_SECRET=supersecret-value-123" > "$WORK/home/MyPortfolioSite/.env"

echo "── All healthy"
run env
has "report header names the host" "DEBUG REPORT .* ak-home-server"
has "lists the containers with their health" "portfolio_prod-backend-1 +running +Up 2 hours \\(healthy\\)"
has "prod site answers" "https://localhost/ +HTTP 200"
has "dev API answers" "https://localhost:3001/api/health +HTTP 200"
has "DNS matches the public IP" "andykeys.me -> 203.0.113.7 \(matches public IP\)"
has "certificate expiry shown" "notAfter=Mar 24"
has "summary says no problems" "No problems found"
[ "$(cat "$WORK/rc")" = 0 ] && pass "exit 0 when healthy" || fail "exit $(cat "$WORK/rc") when healthy"
hasnt "never prints a .env value" "supersecret"
hasnt "no PM2 or host nginx" "pm2|systemctl status nginx"
has "backend errors shown" "\\[db\\] query failed"
has "nginx errors shown" "\\[error\\] 12#12: upstream timed out"
hasnt "ordinary request lines (with visitor IPs) left out" "198.51.100.77|request completed"

echo "── dev on a home-network address is expected (dev is LAN-only)"
run env STUB_DEV_DNS=192.168.68.81
has "LAN address noted, not a problem" "dev.andykeys.me -> 192.168.68.81 \\(local network address"
has "still no problems" "No problems found"
run env STUB_PROD_DNS=192.168.68.81
has "prod on a LAN address IS a problem" "PROBLEM: andykeys.me resolves to a local network address"

echo "── Problems are named in the summary, exit 1"
run env STUB_KERNEL='Dec 22 10:00 kernel: e1000e: eno1 NIC Link is Down\n'
has "link-down event flagged (the splitter outage)" "PROBLEM: network link went down"
[ "$(cat "$WORK/rc")" = 1 ] && pass "exit 1 with a problem" || fail "exit $(cat "$WORK/rc") with a problem"

run env STUB_PROD_DNS=198.51.100.9
has "DNS mismatch flagged (DDNS)" "PROBLEM: andykeys.me resolves to 198.51.100.9 but the public IP is 203.0.113.7"

run env STUB_PS='portfolio_prod-backend-1\texited\tExited (1) 3 minutes ago\nportfolio_prod-nginx-1\trunning\tUp 1 hour\nportfolio_dev-backend-1\trunning\tUp 9 minutes (unhealthy)\n'
has "exited container flagged" "PROBLEM: container portfolio_prod-backend-1 is exited"
has "unhealthy container flagged" "PROBLEM: container portfolio_dev-backend-1 is unhealthy"

run env STUB_PROD_WEB=502
has "bad local response flagged" "PROBLEM: https://localhost/ answered HTTP 502"

run env STUB_SS='LISTEN 0 511 0.0.0.0:80 0.0.0.0:*\n'
has "missing listener flagged" "PROBLEM: nothing listening on port 443"

run env STUB_DAEMON=inactive
has "deploy daemon down flagged" "PROBLEM: deploy-daemon is inactive"

run env STUB_DOCKER_DOWN=1
has "docker unreachable flagged" "PROBLEM: Docker is not reachable"

echo "── A missing tool is reported, not fatal"
rm "$STUB/ss"
run env
has "ss missing noted" "ss not available"
[ -s "$WORK/out" ] && grep -q "END OF REPORT" "$WORK/out" && pass "report still finishes" || fail "report did not finish"

echo ""
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
