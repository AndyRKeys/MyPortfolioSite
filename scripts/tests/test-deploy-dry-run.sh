#!/usr/bin/env bash
# test-deploy-dry-run.sh — deploy.sh --dry-run is read-only (#616 review)
#
# Runs the REAL deploy.sh --env dev <branch> --dry-run --auto-yes against a
# throwaway HOME: a checkout cloned from a throwaway origin, a made-up .env
# with things a real deploy would change (an outdated NGINX_SERVICE, a
# placeholder LAN_IP, keys missing from the template, a stale compose stack,
# no dev certs). `docker`, `ip` and `sudo` are stubs on PATH that only record
# how they were called. Then checks that nothing was written: HEAD, branch,
# working tree, .env (and no .env backup), certs, containers.
#
# Usage:  bash scripts/tests/test-deploy-dry-run.sh
# Needs:  bash, git, openssl, curl. No Docker, no network, no server.

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

PASS=0; FAIL=0
pass() { PASS=$((PASS+1)); echo "  ✅ $1"; }
fail() { FAIL=$((FAIL+1)); echo "  ❌ $1"; }
assert_eq() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1 (expected '$3', got '$2')"; fi; }
assert_has() { if grep -qE -- "$2" "$3"; then pass "$1"; else fail "$1 (no /$2/ in $3)"; tail -n 20 "$3" | sed 's/^/      | /'; fi; }
assert_lacks() { if grep -qE -- "$2" "$3"; then fail "$1 (unexpected /$2/ in $3)"; grep -E -- "$2" "$3" | head -5 | sed 's/^/      | /'; else pass "$1"; fi; }

# ── Throwaway origin with dev and feature/x (one commit ahead), and the checkout on dev
REPO="$WORK/MyPortfolioSite-dev"
git init -q --bare -b dev "$WORK/origin.git"
git clone -q "$WORK/origin.git" "$WORK/seed" 2>/dev/null
cp "$ROOT/.env.dev-server.example" "$WORK/seed/.env.dev-server.example"
printf 'services: {}\n' > "$WORK/seed/docker-compose.yml"
printf '.env\n.env.*\n!.env.dev-server.example\n' > "$WORK/seed/.gitignore"
echo one > "$WORK/seed/page.html"
# #652: the host scripts installer is in the branch, so a dry run can name it
mkdir -p "$WORK/seed/scripts/setup"
cp "$ROOT/scripts/setup/install-claude-session.sh" "$ROOT/scripts/setup/claude-session-launch.sh" "$ROOT/scripts/setup/ai-lab-daemon.sh" "$WORK/seed/scripts/setup/"
git -C "$WORK/seed" add -A
git -C "$WORK/seed" -c user.email=t@example.invalid -c user.name=t commit -qm base
git -C "$WORK/seed" push -q origin HEAD:dev 2>/dev/null
echo two > "$WORK/seed/page.html"
git -C "$WORK/seed" -c user.email=t@example.invalid -c user.name=t commit -qam "feature change"
git -C "$WORK/seed" push -q origin HEAD:refs/heads/feature/x 2>/dev/null
git clone -q -b dev "$WORK/origin.git" "$REPO" 2>/dev/null

# A made-up .env (no real values). A real deploy with --auto-yes would rewrite
# it: template rebuild (keys missing), NGINX_SERVICE migration, LAN_IP write.
cat > "$REPO/.env" <<'EOF'
SITE_HOST=dev.test.invalid
COMPOSE_PROJECT_NAME=portfolio_drytest
NGINX_SERVICE=nginx-dev
BACKEND_SERVICE=backend
PORT=8080
NGINX_PORT=39999
NGINX_HTTP_HOST_PORT=39998
NGINX_CONF_TEMPLATE=nginx-dev.conf.template
CERT_MOUNT_SRC=./scripts/config/certs
CERT_MOUNT_DST=/etc/nginx/certs
CERT_MODE=self-signed
ROLLBACK_BRANCH=dev
BACKUP_DIR=/nonexistent/backups
DB_NAME=portfolio_drytest
DB_USER=drytest
DB_PASSWORD=not-a-real-password-0123456789
JWT_SECRET=not-a-real-secret-0123456789abcdefghijklmnop
WEBAUTHN_RP_ID=dev.test.invalid
WEBAUTHN_ORIGIN=https://dev.test.invalid:39999
FRONTEND_URL=https://dev.test.invalid:39999
ADMIN_EMAIL=admin@test.invalid
LAN_IP=192.168.x.x
OBSOLETE_KEY=gone-from-template
EOF

# ── Stubs: record every call; answer only what a dry run asks
STUB="$WORK/bin"; mkdir -p "$STUB"
CALLS="$WORK/docker-calls.log"; : > "$CALLS"
cat > "$STUB/docker" <<EOF
#!/usr/bin/env bash
echo "docker \$*" >> "$CALLS"
case "\$*" in
  info*) exit 0 ;;
  "compose version"*) echo "Docker Compose version v2-stub"; exit 0 ;;
  "compose ls"*) echo '[{"Name":"myportfoliosite-dev","Status":"running(2)"}]'; exit 0 ;;
  *" config --services"*) printf 'backend\nnginx\npostgres\n'; exit 0 ;;
  *" run --rm --no-deps nginx nginx -t"*) echo "nginx: configuration file test is successful"; exit 0 ;;
  *) echo "docker stub: unexpected call: \$*" >&2; exit 1 ;;
esac
EOF
cat > "$STUB/ip" <<'EOF'
#!/usr/bin/env bash
echo "1.1.1.1 via 10.0.0.1 dev eth0 src 10.0.0.5 uid 1000"
EOF
printf '#!/usr/bin/env bash\nexit 1\n' > "$STUB/sudo"
chmod +x "$STUB"/*

state() {
  printf '%s|%s|%s|%s|%s' "$(git -C "$REPO" rev-parse HEAD)" "$(git -C "$REPO" symbolic-ref --short HEAD)" \
    "$(git -C "$REPO" status --porcelain --ignored | tr '\n' ';')" "$(cat "$REPO/page.html")" "$(sha256sum < "$REPO/.env")"
}
listing() { (cd "$WORK" && find . -path ./bin -prune -o -path ./out.log -prune -o -path ./docker-calls.log -prune -o -path ./logs -prune -o -path ./files.\* -prune -o -print | LC_ALL=C sort); }
CERTS="$ROOT/scripts/config/certs"
certs_before=$(ls -A "$CERTS" 2>/dev/null | tr '\n' ' ')
ROOT_STATUS_BEFORE=$(git -C "$ROOT" status --porcelain --ignored -- scripts/config 2>/dev/null)

echo "── deploy.sh --env dev feature/x --dry-run --auto-yes (checkout on dev)"
before=$(state); listing > "$WORK/files.before"
HOME="$WORK" PATH="$STUB:$PATH" bash "$ROOT/scripts/deploy/deploy.sh" --env dev feature/x --dry-run --auto-yes < /dev/null > "$WORK/out.log" 2>&1
rc=$?
LOG="$WORK/logs/dev-deploy.log"
assert_eq "exits 0" "$rc" "0"
assert_eq "HEAD, branch, git status, tracked files and .env unchanged" "$(state)" "$before"
listing > "$WORK/files.after"
if diff "$WORK/files.before" "$WORK/files.after" > "$WORK/files.diff"; then
  pass "no file created or removed anywhere in HOME (no .env backup, no temp files)"
else
  fail "files created or removed in HOME:"; sed 's/^/      | /' "$WORK/files.diff"
fi
assert_eq "no dev certs generated" "$(ls -A "$CERTS" 2>/dev/null | tr '\n' ' ')" "$certs_before"
assert_eq "nothing new under the deploying repo's scripts/config" "$(git -C "$ROOT" status --porcelain --ignored -- scripts/config 2>/dev/null)" "$ROOT_STATUS_BEFORE"
assert_has "ends on the DRY RUN banner" "DEPLOY DRY RUN — dev —" "$LOG"
assert_lacks "no FAILED banner after it (EXIT trap)" "DEPLOY FAILED" "$LOG"
assert_has "compares checkout with origin/feature/x: 1 behind, 1 file" "\[deploy:dry-run-target\] (step=[0-9]+ )?status=ok current=dev current_sha=[0-9a-f]{7} branch=feature/x target_sha=[0-9a-f]{7} behind=1 ahead=0 files_changed=1 dirty=0" "$LOG"
assert_has "says a real deploy would switch dev → feature/x" "would switch the checkout from dev to feature/x" "$LOG"
assert_has ".env rebuild reported, not done" "\[deploy:envsync\] (step=[0-9]+ )?status=dry-run .*would_drop=1" "$LOG"
assert_has "NGINX_SERVICE migration reported, not done (despite --auto-yes)" "dry run — .env not changed; a real deploy with --auto-yes would set NGINX_SERVICE='nginx'" "$LOG"
assert_has "LAN_IP detected for the checks, not written" "\[deploy:lan-ip\] (step=[0-9]+ )?status=detected reason=dry-run-not-written" "$LOG"
assert_has "stale stack reported, not torn down (despite --auto-yes)" "dry run — not torn down; a real deploy with --auto-yes would run: docker compose -p .* down" "$LOG"
assert_has "  status says dry-run, removed=0" "\[deploy:stalecleanup\] (step=[0-9]+ )?status=dry-run stale=1 removed=0" "$LOG"
assert_has "cert generation reported, not done" "\[deploy:certs\] (step=[0-9]+ )?status=dry-run reason=would-regenerate" "$LOG"
assert_has "final summary names target and current commits" "commit: +[0-9a-f]{7} \(checkout now at [0-9a-f]{7}\)" "$LOG"
assert_lacks "docker: no up, down, build, exec, stop, rm or restart" "docker .*( up | down| build| exec | stop| rm | restart)" "$CALLS"
assert_has "docker: the only container is the throwaway nginx -t (run --rm)" "docker compose -f .* run --rm --no-deps nginx nginx -t" "$CALLS"
assert_lacks "docker: no unexpected calls" "unexpected call" "$WORK/out.log"

echo "── deploy.sh --dry-run --install-host-scripts (#652): reports, installs nothing"
# An installed copy of the AI Lab scripts that a real refresh would replace
INST="$WORK/.local/lib/claude-session"; mkdir -p "$INST"
echo "# old launcher" > "$INST/claude-session-launch.sh"; echo "# old daemon" > "$INST/ai-lab-daemon.sh"
inst_before=$(cat "$INST"/* | sha256sum); before=$(state); listing > "$WORK/files.before"
HOME="$WORK" PATH="$STUB:$PATH" bash "$ROOT/scripts/deploy/deploy.sh" --env dev feature/x --dry-run --install-host-scripts --auto-yes < /dev/null > "$WORK/out.log" 2>&1
rc=$?
assert_eq "exits 0" "$rc" "0"
assert_has "ends on the DRY RUN banner" "DEPLOY DRY RUN — dev —" "$LOG"
assert_has "names the installer, the branch and the target commit, status=dry-run" "\[deploy:host-scripts\] (step=[0-9]+ )?installer=claude-session branch=feature/x sha=[0-9a-f]{7} status=dry-run$" "$LOG"
assert_has "says what it would run" "would run scripts/setup/install-claude-session.sh --refresh from feature/x @ [0-9a-f]{7} once every check has passed \(nothing installed now\)" "$LOG"
assert_lacks "the installer never ran" "\[claude-session-install\]" "$LOG"
assert_eq "installed copies unchanged" "$(cat "$INST"/* | sha256sum)" "$inst_before"
assert_eq "checkout and .env unchanged" "$(state)" "$before"
listing > "$WORK/files.after"
if diff "$WORK/files.before" "$WORK/files.after" > "$WORK/files.diff"; then pass "no file created or removed (no INSTALLED record)"; else fail "files created or removed:"; sed 's/^/      | /' "$WORK/files.diff"; fi
rm -rf "$WORK/.local"

echo "── deploy.sh --dry-run without origin/<branch>"
before=$(state)
HOME="$WORK" PATH="$STUB:$PATH" bash "$ROOT/scripts/deploy/deploy.sh" --env dev no-such-branch --dry-run < /dev/null > "$WORK/out.log" 2>&1
rc=$?
assert_eq "exits 1" "$rc" "1"
assert_has "says origin/<branch> is missing and nothing changed" "origin/no-such-branch not found .*Nothing was changed" "$LOG"
assert_eq "checkout unchanged" "$(state)" "$before"

echo "── deploy.sh --dry-run with no .env: refuses, creates nothing"
mv "$REPO/.env" "$WORK/env.saved"
HOME="$WORK" PATH="$STUB:$PATH" bash "$ROOT/scripts/deploy/deploy.sh" --env dev dev --dry-run < /dev/null > "$WORK/out.log" 2>&1
rc=$?
assert_eq "exits 1" "$rc" "1"
[ -e "$REPO/.env" ] && fail "  .env was created from the template" || pass "  .env not created"
assert_has "  says a real deploy would copy the template" "Dry run: .env not found .*would copy it from the template" "$LOG"
mv "$WORK/env.saved" "$REPO/.env"

echo ""
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
