#!/usr/bin/env bash
# test-deploy-report-email.sh — the deploy report email (#689) and push (#549)
#
# Every dev and prod deploy mails its report once, whatever the verdict. This
# drives the REAL deploy-lib.sh verdict functions and deploy.sh's real EXIT
# trap handler through each verdict path, and runs the real deploy.sh for an
# early failure. `docker` is a stub on PATH that records its argv and saves
# what the sender got on stdin; nothing is ever mailed.
#
# Checks: the report goes in on stdin and never on argv; each verdict path
# (complete, regression failed, rolled back, early exit through the trap)
# calls the sender exactly once; DEPLOY_REPORT_EMAIL=failures / off and dry
# runs send nothing; no backend → status=skipped reason=no-backend; a failing
# or hanging sender never changes the deploy's exit code.
#
# Deploy push (#549 part 3): every verdict path also runs
# `exec -T backend node scripts/send-deploy-push.js` exactly once, with the same
# report on stdin (saved to push.N); DEPLOY_REPORT_EMAIL doesn't affect it; dry
# runs and no backend skip it; a backend without the script (pre-#549 image after
# a rollback) gives reason=no-status-line; a hang gives reason=timeout; none of
# it changes the email or the exit code.
#
# Usage:  bash scripts/tests/test-deploy-report-email.sh
# Needs:  bash, git, coreutils (timeout). No Docker, no network, no server.

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK=$(mktemp -d)
trap '[ -n "${KEEP_WORK:-}" ] && echo "kept $WORK" || rm -rf "$WORK"' EXIT

PASS=0; FAIL=0
pass() { PASS=$((PASS+1)); echo "  ✅ $1"; }
fail() { FAIL=$((FAIL+1)); echo "  ❌ $1"; }
assert_eq() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1 (expected '$3', got '$2')"; fi; }
assert_has() { if grep -qE -- "$2" "$3" 2>/dev/null; then pass "$1"; else fail "$1 (no /$2/ in $(basename "$3"))"; tail -n 15 "$3" 2>/dev/null | sed 's/^/      | /'; fi; }
assert_lacks() { if grep -qE -- "$2" "$3" 2>/dev/null; then fail "$1 (unexpected /$2/ in $(basename "$3"))"; grep -E -- "$2" "$3" | head -3 | sed 's/^/      | /'; else pass "$1"; fi; }
assert_hasF() { if grep -qF -- "$2" "$3" 2>/dev/null; then pass "$1"; else fail "$1 (no '$2' in $(basename "$3"))"; fi; }
assert_lacksF() { if grep -qF -- "$2" "$3" 2>/dev/null; then fail "$1 (unexpected '$2' in $(basename "$3"))"; else pass "$1"; fi; }

# ── Throwaway repo standing in for the deployed checkout
REPO="$WORK/repo"
git init -q -b main "$REPO"
echo one > "$REPO/f"; git -C "$REPO" add f
git -C "$REPO" -c user.email=t@example.invalid -c user.name=t commit -qm c1
SHA=$(git -C "$REPO" rev-parse --short HEAD)

# ── docker stub: argv to calls.log; the sender's stdin to stdin.N
# Behaviour switches (files in $WORK): no-backend, send-fail, send-hang,
# push-noline (an image without send-deploy-push.js), push-hang
STUB="$WORK/bin"; mkdir -p "$STUB"
cat > "$STUB/docker" <<EOF
#!/usr/bin/env bash
printf 'docker' >> "$WORK/calls.log"; printf ' %q' "\$@" >> "$WORK/calls.log"; echo >> "$WORK/calls.log"
case "\$*" in
  *" ps -q --status running "*)
    [ -e "$WORK/no-backend" ] || echo 0123456789ab
    exit 0 ;;
  *" exec -T "*" node scripts/send-deploy-report.js")
    n=\$(ls "$WORK"/stdin.* 2>/dev/null | wc -l)
    cat > "$WORK/stdin.\$((n + 1))"
    if [ -e "$WORK/send-hang" ]; then sleep 30; fi
    if [ -e "$WORK/send-fail" ]; then
      echo "[deploy-report-email] status=failed reason=invalid_grant: token expired"; exit 1
    fi
    echo '{"level":30,"msg":"[email] Deploy report email sent"}'
    echo "[deploy-report-email] status=ok reason=sent"; exit 0 ;;
  *" exec -T "*" node scripts/send-deploy-push.js")
    n=\$(ls "$WORK"/push.* 2>/dev/null | wc -l)
    cat > "$WORK/push.\$((n + 1))"
    if [ -e "$WORK/push-hang" ]; then sleep 30; fi
    if [ -e "$WORK/push-noline" ]; then
      echo "Error: Cannot find module '/app/scripts/send-deploy-push.js'" >&2; exit 1
    fi
    echo '{"level":30,"msg":"[push] done — kind=deploy sent=1 failed=0 removed=0"}'
    echo "[deploy-report-push] status=sent reason=sent devices=1"; exit 0 ;;
  *) echo "docker stub: unexpected call: \$*" >&2; exit 1 ;;
esac
EOF
chmod +x "$STUB/docker"

# ── Driver: the real libraries and deploy.sh's real EXIT trap handler, then
# one verdict path, ending the way deploy.sh does
HOSTILE_BRANCH='feature/<img src=x onerror=alert(1)>'
cat > "$WORK/driver.sh" <<EOF
set -euo pipefail
export LOG_FILE="$WORK/deploy.log" COMPOSE_FILE="$WORK/docker-compose.yml" REPO_DIR="$REPO"
DEPLOY_ENV=dev; BRANCH='$HOSTILE_BRANCH'; BACKEND_SERVICE=backend
. "$ROOT/scripts/deploy/deploy-lib.sh"
eval "\$(sed -n '/^_deploy_exit_handler() {/,/^}/p' "$ROOT/scripts/deploy/deploy.sh")"
_DEPLOY_REPORT_PRINTED=0
trap '_deploy_exit_handler' EXIT
init_log_banner "Dev Deploy"
dstatus health status=ok url=https://localhost:3001/api/health attempts=1
dwarn "Backup is 3 days old"
case "\$1" in
  complete)
    REGRESSION_RC=0; _DEPLOY_REPORT_PRINTED=1; print_final_verdict dev; exit 0 ;;
  regression-failed)   # rollback itself failed, so the verdict is FAILED
    echo "  ❌ [FAIL]  GET /api/posts — expected 200, got 502" >> "\$LOG_FILE"
    REGRESSION_RC=1; _DEPLOY_REPORT_PRINTED=1; print_final_verdict dev
    ddie "Regression smoke tests failed — rolled back; see report above" ;;
  rolled-back)
    REGRESSION_RC=1; DEPLOY_ROLLED_BACK=1; ROLLBACK_FROM_SHA=6c32cca000; ROLLBACK_TO_SHA=3329ba3fff
    _DEPLOY_REPORT_PRINTED=1; print_final_verdict dev
    ddie "Regression smoke tests failed — rolled back; see report above" ;;
  early-fail)          # e.g. Vitest failed and the rollback failed too
    echo " FAIL  tests/routes/posts.test.js > posts > creates a draft" >> "\$LOG_FILE"
    dstatus vitest suite=backend status=failed tests=900 passed=899 failed=1
    ddie "Deploy failed: tests did not pass" ;;
  early-rollback)      # check failed → _do_rollback ok → ddie (#584)
    DEPLOY_ROLLED_BACK=1; ROLLBACK_FROM_SHA=aaaaaaa000; ROLLBACK_TO_SHA=bbbbbbb000
    ddie "Deploy failed — health check timed out" ;;
  port-fail)           # deploy.sh prints FAILED, then exits into the trap
    print_deploy_status "FAILED" dev; exit 1 ;;
  set-e)               # an unexpected command failure under set -e
    false ;;
  dry-run)
    DRY_RUN=1; _DEPLOY_REPORT_PRINTED=1; print_deploy_status "DRY RUN" dev; exit 0 ;;
  dry-run-fail)
    DRY_RUN=1; ddie "origin/x not found" ;;
esac
EOF

# run_case <name> <scenario> [VAR=value ...] — fresh log, calls and stdin
run_case() {
  local name="$1" scenario="$2"; shift 2
  echo "── $name"
  rm -f "$WORK"/stdin.* "$WORK"/push.* "$WORK/calls.log" "$WORK/deploy.log" "$WORK/out.log"
  : > "$WORK/calls.log"
  env "$@" PATH="$STUB:$PATH" bash "$WORK/driver.sh" "$scenario" > "$WORK/out.log" 2>&1
  RC=$?
  SENDS=$(ls "$WORK"/stdin.* 2>/dev/null | wc -l | tr -d ' ')
  PUSHES=$(ls "$WORK"/push.* 2>/dev/null | wc -l | tr -d ' ')
}
STDIN="$WORK/stdin.1"; PUSHIN="$WORK/push.1"; LOG="$WORK/deploy.log"; CALLS="$WORK/calls.log"
# assert_pushed_once <verdict>: one push, same report as the email, argv clean, status line
assert_pushed_once() {
  assert_eq "push: sent exactly once" "$PUSHES" "1"
  # Written just after the email, so its own finished: second and the email's status line may differ
  local same='^(finished: |\[deploy:report-email\])'
  if diff <(grep -vE "$same" "$STDIN") <(grep -vE "$same" "$PUSHIN") >/dev/null; then pass "push: the same report as the email, on stdin"; else fail "push: stdin differs from the email's"; fi
  assert_has "push: argv is compose exec -T backend node scripts/send-deploy-push.js and nothing else" "^docker compose -f [^ ]+ exec -T backend node scripts/send-deploy-push.js$" "$CALLS"
  assert_has "push: status line" "\[deploy:report-push\] step=[0-9]+ status=sent reason=sent devices=1 verdict=$1" "$LOG"
}

run_case "COMPLETE" complete
assert_eq "exit 0" "$RC" "0"
assert_eq "sender called exactly once" "$SENDS" "1"
assert_has "stdin: verdict COMPLETE, env, branch, commit" "^verdict: COMPLETE$" "$STDIN"
assert_hasF "stdin: hostile branch name as data" "branch: $HOSTILE_BRANCH" "$STDIN"
assert_has "stdin: commit" "^sha: $SHA$" "$STDIN"
assert_has "stdin: start time (epoch)" "^started: [0-9]{9,}$" "$STDIN"
assert_has "stdin: every [deploy:…] line of the run" "^\[deploy:health\] step=[0-9]+ status=ok" "$STDIN"
assert_has "stdin: warnings, without the log timestamp" "^⚠️  \[WARN\]  Backup is 3 days old$" "$STDIN"
assert_has "stdin: log path with ~ for HOME" "^log: " "$STDIN"
assert_lacksF "argv: no report content" "DEPLOY-REPORT" "$CALLS"
assert_lacksF "argv: no [deploy:…] lines" "deploy:health" "$CALLS"
assert_lacksF "argv: no branch name" "onerror" "$CALLS"
assert_has "argv: compose exec -T backend node scripts/send-deploy-report.js and nothing else" "^docker compose -f [^ ]+ exec -T backend node scripts/send-deploy-report.js$" "$CALLS"
assert_has "status line ok, before the verdict banner" "\[deploy:report-email\] step=[0-9]+ status=ok verdict=COMPLETE" "$LOG"
if [ "$(grep -n 'report-email' "$LOG" | head -1 | cut -d: -f1)" -lt "$(grep -n 'DEPLOY COMPLETE' "$LOG" | head -1 | cut -d: -f1)" ]; then
  pass "status line is inside the run (before the banner the deploy history reads)"
else
  fail "status line comes after the banner"
fi
assert_lacks "no unexpected docker calls" "unexpected call" "$WORK/out.log"
assert_pushed_once COMPLETE

run_case "FAILED: regression failed (no rollback)" regression-failed
assert_eq "exit 1 (unchanged)" "$RC" "1"
assert_eq "sender called exactly once" "$SENDS" "1"
assert_has "verdict FAILED" "^verdict: FAILED$" "$STDIN"
assert_hasF "failed regression check listed" "❌ [FAIL]  GET /api/posts — expected 200, got 502" "$STDIN"
assert_pushed_once FAILED

run_case "ROLLED BACK at the end of the deploy" rolled-back
assert_eq "exit 1 (unchanged)" "$RC" "1"
assert_eq "sender called exactly once" "$SENDS" "1"
assert_has "verdict ROLLED BACK" "^verdict: ROLLED BACK$" "$STDIN"
assert_has "from and to" "^from: 6c32cca000$" "$STDIN"
assert_has "  to" "^to: 3329ba3fff$" "$STDIN"
assert_pushed_once ROLLED-BACK

run_case "FAILED through the EXIT trap (ddie)" early-fail
assert_eq "exit 1 (unchanged)" "$RC" "1"
assert_eq "sender called exactly once" "$SENDS" "1"
assert_has "verdict FAILED" "^verdict: FAILED$" "$STDIN"
assert_hasF "failed test name listed" "FAIL  tests/routes/posts.test.js > posts > creates a draft" "$STDIN"
assert_hasF "the ddie reason listed" "[ERROR] Deploy failed: tests did not pass" "$STDIN"
assert_has "failed checkpoint in the report section" "^\[deploy:vitest\] .*status=failed" "$STDIN"
assert_pushed_once FAILED

run_case "ROLLED BACK through the EXIT trap (#584)" early-rollback
assert_eq "exit 1 (unchanged)" "$RC" "1"
assert_eq "sender called exactly once" "$SENDS" "1"
assert_has "verdict ROLLED BACK" "^verdict: ROLLED BACK$" "$STDIN"

run_case "FAILED printed, then the trap prints it again" port-fail
assert_eq "exit 1 (unchanged)" "$RC" "1"
assert_eq "sender still called exactly once" "$SENDS" "1"
assert_eq "one status line" "$(grep -c '^\[deploy:report-email\]' "$LOG")" "1"
assert_eq "push still sent exactly once" "$PUSHES" "1"
assert_eq "one push status line" "$(grep -c '^\[deploy:report-push\]' "$LOG")" "1"

run_case "Unexpected set -e exit" set-e
assert_eq "exit 1 (unchanged)" "$RC" "1"
assert_eq "sender called exactly once" "$SENDS" "1"
assert_has "verdict FAILED" "^verdict: FAILED$" "$STDIN"

run_case "DEPLOY_REPORT_EMAIL=failures, clean deploy" complete DEPLOY_REPORT_EMAIL=failures
assert_eq "exit 0" "$RC" "0"
assert_eq "nothing sent" "$SENDS" "0"
assert_has "status=skipped reason=failures-only" "\[deploy:report-email\] step=[0-9]+ status=skipped reason=failures-only" "$LOG"

run_case "DEPLOY_REPORT_EMAIL=failures, failed deploy" early-fail DEPLOY_REPORT_EMAIL=failures
assert_eq "sent once" "$SENDS" "1"

run_case "DEPLOY_REPORT_EMAIL=failures, rolled back" rolled-back DEPLOY_REPORT_EMAIL=failures
assert_eq "sent once" "$SENDS" "1"

run_case "DEPLOY_REPORT_EMAIL=off, failed deploy" early-fail DEPLOY_REPORT_EMAIL=off
assert_eq "exit 1 (unchanged)" "$RC" "1"
assert_eq "nothing sent" "$SENDS" "0"
assert_lacksF "no email call at all" "send-deploy-report.js" "$CALLS"
assert_eq "the push still goes: DEPLOY_REPORT_EMAIL is for the email only" "$PUSHES" "1"
assert_has "status=skipped reason=off" "\[deploy:report-email\] step=[0-9]+ status=skipped reason=off" "$LOG"

run_case "DEPLOY_REPORT_EMAIL=bogus → warns, sends as all" complete DEPLOY_REPORT_EMAIL=bogus
assert_eq "sent once" "$SENDS" "1"
assert_hasF "warns about the value" "DEPLOY_REPORT_EMAIL='bogus' is not all, failures or off" "$LOG"

run_case "Dry run" dry-run
assert_eq "exit 0" "$RC" "0"
assert_eq "nothing sent" "$SENDS" "0"
assert_eq "no docker call at all" "$(wc -l < "$CALLS" | tr -d ' ')" "0"
assert_has "status=skipped reason=dry-run" "status=skipped reason=dry-run" "$LOG"
assert_has "push: status=skipped reason=dry-run" "\[deploy:report-push\] step=[0-9]+ status=skipped reason=dry-run" "$LOG"

run_case "Dry run that fails" dry-run-fail
assert_eq "exit 1" "$RC" "1"
assert_eq "nothing sent" "$SENDS" "0"
assert_eq "no push" "$PUSHES" "0"

touch "$WORK/no-backend"
run_case "No backend running" early-fail
rm -f "$WORK/no-backend"
assert_eq "exit 1 (unchanged)" "$RC" "1"
assert_eq "nothing sent" "$SENDS" "0"
assert_has "status=skipped reason=no-backend" "\[deploy:report-email\] step=[0-9]+ status=skipped reason=no-backend" "$LOG"
assert_eq "no push" "$PUSHES" "0"
assert_has "push: status=skipped reason=no-backend" "\[deploy:report-push\] step=[0-9]+ status=skipped reason=no-backend" "$LOG"
assert_has "verdict still FAILED" "DEPLOY FAILED — dev" "$LOG"

touch "$WORK/send-fail"
run_case "Sender fails on a clean deploy" complete
assert_eq "exit 0 (unchanged)" "$RC" "0"
assert_eq "tried once" "$SENDS" "1"
assert_has "status=failed with the reason" "\[deploy:report-email\] step=[0-9]+ status=failed reason=invalid_grant:-token-expired" "$LOG"
assert_has "verdict still COMPLETE" "DEPLOY COMPLETE — dev" "$LOG"
run_case "Sender fails on a failed deploy" early-fail
assert_eq "exit 1 (unchanged)" "$RC" "1"
rm -f "$WORK/send-fail"

touch "$WORK/send-hang"
run_case "Sender hangs (timeout)" complete DEPLOY_REPORT_EMAIL_TIMEOUT=2
rm -f "$WORK/send-hang"
assert_eq "exit 0 (unchanged)" "$RC" "0"
assert_has "status=failed reason=timeout" "\[deploy:report-email\] step=[0-9]+ status=failed reason=timeout" "$LOG"

touch "$WORK/push-noline"
run_case "Backend without the push script (rolled back to an older image)" rolled-back
rm -f "$WORK/push-noline"
assert_eq "exit 1 (unchanged)" "$RC" "1"
assert_has "push: status=skipped reason=no-status-line" "\[deploy:report-push\] step=[0-9]+ status=skipped reason=no-status-line" "$LOG"
assert_has "the email still ok" "\[deploy:report-email\] step=[0-9]+ status=ok verdict=ROLLED-BACK" "$LOG"
assert_has "verdict still ROLLED BACK" "DEPLOY ROLLED BACK — dev" "$LOG"

touch "$WORK/push-hang"
run_case "Push hangs (timeout)" complete DEPLOY_REPORT_PUSH_TIMEOUT=2
rm -f "$WORK/push-hang"
assert_eq "exit 0 (unchanged)" "$RC" "0"
assert_has "push: status=failed reason=timeout" "\[deploy:report-push\] step=[0-9]+ status=failed reason=timeout" "$LOG"
assert_has "the email still ok" "\[deploy:report-email\] step=[0-9]+ status=ok verdict=COMPLETE" "$LOG"

# ── The real deploy.sh: an early failure goes through the trap and mails once
echo "── real deploy.sh: early failure (bad .env) → EXIT trap → one email"
H="$WORK/home"; mkdir -p "$H"
git clone -q "$REPO" "$H/MyPortfolioSite-dev" 2>/dev/null
cp "$ROOT/.env.dev-server.example" "$H/MyPortfolioSite-dev/.env.dev-server.example"
# Every template key, made-up values; JWT_SECRET too short → validate_env dies
grep -E '^[A-Z_][A-Z0-9_]*=' "$ROOT/.env.dev-server.example" | sed 's/=.*/=made-up-value/' > "$H/MyPortfolioSite-dev/.env"
cat >> "$H/MyPortfolioSite-dev/.env" <<'EOF'
DEPLOY_ENV=dev
SITE_HOST=dev.test.invalid
COMPOSE_PROJECT_NAME=portfolio_reporttest
NGINX_SERVICE=nginx
BACKEND_SERVICE=backend
NGINX_PORT=39999
CERT_MODE=self-signed
LAN_IP=10.0.0.5
JWT_SECRET=short
WEBAUTHN_RP_ID=dev.test.invalid
WEBAUTHN_ORIGIN=https://dev.test.invalid:39999
EOF
cat > "$STUB/real-docker-wrap" <<EOF
#!/usr/bin/env bash
case "\$*" in
  info*) exit 0 ;;
  "compose version"*) echo "Docker Compose version v2-stub"; exit 0 ;;
  "compose ls"*) echo '[]'; exit 0 ;;
  *" config --services"*) printf 'backend\nnginx\npostgres\n'; exit 0 ;;
esac
exec "$STUB/docker-inner" "\$@"
EOF
mv "$STUB/docker" "$STUB/docker-inner"; mv "$STUB/real-docker-wrap" "$STUB/docker"; chmod +x "$STUB/docker"
printf '#!/usr/bin/env bash\nexit 1\n' > "$STUB/sudo"; chmod +x "$STUB/sudo"
printf '#!/usr/bin/env bash\necho "1.1.1.1 via 10.0.0.1 dev eth0 src 10.0.0.5 uid 1000"\n' > "$STUB/ip"; chmod +x "$STUB/ip"
rm -f "$WORK"/stdin.* "$WORK"/push.*; : > "$CALLS"
HOME="$H" PATH="$STUB:$PATH" bash "$ROOT/scripts/deploy/deploy.sh" --env dev main --auto-yes < /dev/null > "$WORK/out.log" 2>&1
RC=$?
SENDS=$(ls "$WORK"/stdin.* 2>/dev/null | wc -l | tr -d ' ')
RLOG="$H/logs/dev-deploy.log"
assert_eq "exit 1" "$RC" "1"
assert_has "died in .env validation" "JWT_SECRET is too short" "$RLOG"
assert_eq "sender called exactly once" "$SENDS" "1"
assert_eq "push called exactly once" "$(ls "$WORK"/push.* 2>/dev/null | wc -l | tr -d ' ')" "1"
assert_has "verdict FAILED" "^verdict: FAILED$" "$STDIN"
assert_has "branch main, env dev" "^branch: main$" "$STDIN"
assert_has "  env dev" "^env: dev$" "$STDIN"
assert_hasF "the validation error is in the problems section" "JWT_SECRET is too short" "$STDIN"
assert_has "status line in the deploy log" "\[deploy:report-email\] step=[0-9]+ status=ok verdict=FAILED" "$RLOG"
assert_lacksF "argv: no report content" "DEPLOY-REPORT" "$CALLS"
assert_lacksF "argv: the short secret never appears" "short" "$CALLS"
assert_lacksF "no secret value in what was mailed" "JWT_SECRET=short" "$STDIN"
assert_hasF "validate_env's .env dump is left out, with a pointer to the log" "(.env contents left out of the email" "$STDIN"
assert_lacksF "  no .env value at all (not even non-secret ones)" "dev.test.invalid" "$STDIN"
assert_lacksF "  no .env template comments" "Dev server environment" "$STDIN"
assert_lacks "  no KEY=value line from .env" "^❌ \[ERROR\] +[A-Z_]+=" "$STDIN"
assert_has "  lines after the dump still listed" "\[ERROR\] Fix the above .env issues then re-run" "$STDIN"

# ── Static: the old prod-only test email is gone; deploy.sh ends through print_final_verdict
echo "── static checks"
if grep -rqE 'send_deploy_test_email|send-deploy-email|sendDeployTestEmail' "$ROOT/scripts/deploy" "$ROOT/backend/utils" "$ROOT/backend/scripts"; then
  fail "the old prod-only deploy test email is still referenced"
else
  pass "the old prod-only deploy test email is gone"
fi
grep -q '^print_final_verdict "\$DEPLOY_ENV"$' "$ROOT/scripts/deploy/deploy.sh" \
  && pass "deploy.sh's normal end uses print_final_verdict" || fail "deploy.sh does not end through print_final_verdict"
[ "$(grep -c 'send_deploy_report_email' "$ROOT/scripts/deploy/deploy.sh")" = "0" ] \
  && pass "deploy.sh never calls the sender directly (print_deploy_status does, once)" || fail "deploy.sh calls send_deploy_report_email directly"
[ "$(grep -c 'send_deploy_report_push' "$ROOT/scripts/deploy/deploy.sh")" = "0" ] \
  && pass "deploy.sh never calls the push directly (print_deploy_status does, once)" || fail "deploy.sh calls send_deploy_report_push directly"

echo ""
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
