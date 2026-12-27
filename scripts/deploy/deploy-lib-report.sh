#!/usr/bin/env bash
# This file is sourced by deploy-lib.sh — do not execute directly.
# set -euo pipefail is inherited from the parent shell.

show_deployment_info() {
  dsection "Deployment details"

  cd "$REPO_DIR"

  local current_branch
  current_branch=$(git rev-parse --abbrev-ref HEAD)
  dinfo "Branch: $current_branch"

  local commit_sha
  commit_sha=$(git rev-parse --short HEAD)
  dinfo "Commit: $commit_sha"

  local commit_msg
  commit_msg=$(git log -1 --pretty=%B HEAD)
  dinfo "Message: $commit_msg"
}

log_deploy_summary() {
  local env_name="${1:-unknown}"
  local branch sha ts

  ts=$(date -u +'%Y-%m-%dT%H:%M:%SZ')
  branch=$(git -C "$REPO_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null || echo "unknown")
  sha=$(git -C "$REPO_DIR" rev-parse --short HEAD 2>/dev/null || echo "unknown")

  dstatus summary status=ok env="${env_name}" branch="${branch}" sha="${sha}"
}

# Loud final verdict banner printed immediately before the report box so the
# overall outcome is unmissable. Always printed (not gated by DEPLOY_QUIET).
# Usage: print_deploy_status <COMPLETE|ROLLED BACK|FAILED> <env-label>
print_deploy_status() {
  local status="$1" label="${2:-unknown}"
  local colour icon
  case "$status" in
    COMPLETE)      colour="${DEPLOY_GREEN}${DEPLOY_BOLD}";  icon="✅" ;;
    "DRY RUN")     colour="${DEPLOY_GREEN}${DEPLOY_BOLD}";  icon="🧪" ;;
    "ROLLED BACK") colour="${DEPLOY_YELLOW}${DEPLOY_BOLD}"; icon="↩️ " ;;
    *)             colour="${DEPLOY_RED}${DEPLOY_BOLD}";    icon="❌" ;;
  esac
  # #689: the report email goes out here, the one place every verdict passes
  # through, so its status line lands inside this run in the log (before the
  # banner the deploy history reads). Warn-only: `|| true` also turns off -e
  # inside it, so a mail problem never changes the verdict or exit code.
  send_deploy_report_email "$status" || true
  # #549: one push per deploy to this site's devices, same report, warn-only too
  send_deploy_report_push "$status" || true
  _print_box "$colour" "${icon}  DEPLOY ${status} — ${label} — $(_deploy_timestamp)"
}

# Final report + verdict at the normal end of deploy.sh (after regression).
# Usage: print_final_verdict <env-label>
print_final_verdict() {
  local env_name="${1:-unknown}"
  if [ "${DEPLOY_ROLLED_BACK:-0}" = "1" ]; then
    print_rolled_back_verdict "$env_name"
  elif [ "${REGRESSION_RC:-0}" -ne 0 ]; then
    print_deploy_report "$env_name — REGRESSION FAILED"
    print_deploy_status "FAILED" "$env_name"
  else
    print_deploy_report "$env_name"
    print_deploy_status "COMPLETE" "$env_name"
  fi
}

# Final report + verdict for a deploy that rolled back (#584). Shared by the
# normal end of deploy.sh, its EXIT trap (rollback then ddie, e.g. Vitest
# failure) and the manual --rollback path, so every rollback is reported as
# ROLLED BACK <from> → <to>, never as FAILED. Exit status is the caller's.
print_rolled_back_verdict() {
  local env_name="${1:-unknown}"
  local from="${ROLLBACK_FROM_SHA:-unknown}" to="${ROLLBACK_TO_SHA:-unknown}"
  dwarn "Rolled back: ${from:0:7} (failed) → ${to:0:7} (now serving)"
  print_deploy_report "$env_name — ROLLED BACK ${from:0:7} → ${to:0:7}"
  print_deploy_status "ROLLED BACK" "$env_name"
}

# Print a human-readable final deploy report by extracting all [deploy:*] and
# [regression] checkpoint lines written to LOG_FILE during this run.
# Always printed — not suppressed by DEPLOY_QUIET.
# Call as the very last step of a deploy script (after regression tests).
print_deploy_report() {
  local label="${1:-unknown}"
  local _title
  _title="Deploy Report — ${label} — $(date '+%Y-%m-%d %H:%M:%S')"

  # Collect checkpoint lines for this run, strip ANSI and ts= field.
  local lines=()
  while IFS= read -r line; do
    lines+=("$line")
  done < <(_deploy_report_lines)

  # Compute width from longest content line (title or any checkpoint line).
  local width=${#_title}
  for line in "${lines[@]}"; do
    [ "${#line}" -gt "$width" ] && width=${#line}
  done
  # Minimum 60, add 2 padding chars each side (handled by printf %-Ns below).
  [ "$width" -lt 60 ] && width=60

  local border; border=$(printf '═%.0s' $(seq 1 $((width + 4))))
  local _title_pad=$(( width + 2 - ${#_title} ))

  _out_emit ""
  _out_emit "╔${border}╗"
  _out_printf "║  %s%*s║\n" "$_title" "$_title_pad" ""
  _out_emit "╠${border}╣"
  for line in "${lines[@]}"; do
    _out_printf "║  %-${width}s  ║\n" "$line"
  done
  _out_emit "╚${border}╝"
  _out_emit ""
}

# This run's section of the deploy log (from init_log_banner on), ANSI stripped.
_deploy_run_log() {
  tail -n +"$(( ${DEPLOY_LOG_START:-0} + 1 ))" "$LOG_FILE" 2>/dev/null \
    | sed 's/\x1b\[[0-9;]*m//g' || true
}

# This run's [deploy:…] checkpoint lines: the rows of the report box.
_deploy_report_lines() {
  _deploy_run_log | grep -E '^\[deploy:' | sed 's/ ts=[^ ]*$//' || true
}

# This run's warnings and failures (#689), which the report box leaves out:
# [WARN] / [ERROR] / [FAIL] lines, Vitest "FAIL"/"×" test names, Playwright
# "✘" lines. The deploy timestamp prefix is dropped; checkpoint lines are
# already in the report. validate_env's dump of the (redacted) .env is left
# out: no .env value, not even a non-secret one, goes into an email. At most
# 400 lines (the email shows the first 100).
_deploy_problem_lines() {
  _deploy_run_log \
    | sed -E 's/^\[[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9:]{8}\] //' \
    | grep -vE '^\[deploy:' \
    | grep -E '\[(WARN|ERROR|FAIL)\]|^[[:space:]]*(FAIL|×|✗|✘)[[:space:]]' \
    | awk '
        /Current \.env contents/ { print "❌ [ERROR] (.env contents left out of the email: see the deploy log on the server)"; dump = 1; next }
        dump && /\[ERROR\]   (file: |  )/ { next }
        { dump = 0; print }' \
    | head -n 400 || true
}

# The report the email and the push both get on stdin (format: backend/utils/deployReport.js)
# Usage: _write_deploy_report <verdict> > file
_write_deploy_report() {
  local verdict="$1" sha
  sha=$(git -C "${REPO_DIR}" rev-parse --short HEAD 2>/dev/null || echo unknown)
  [ -n "${NEW_SHA:-}" ] && [ "${NEW_SHA}" != "none" ] && sha="${NEW_SHA:0:7}"
  echo "DEPLOY-REPORT v1"
  echo "verdict: ${verdict}"
  echo "env: ${DEPLOY_ENV:-unknown}"
  echo "branch: ${BRANCH:-unknown}"
  echo "sha: ${sha}"
  echo "from: ${ROLLBACK_FROM_SHA:-}"
  echo "to: ${ROLLBACK_TO_SHA:-}"
  echo "started: ${DEPLOY_STARTED_AT:-}"
  echo "finished: $(date +%s)"
  echo "log: ${LOG_FILE/#$HOME/\~}"
  echo "@@report"
  _deploy_report_lines
  echo "@@problems"
  _deploy_problem_lines
}

# ── Deploy report email (#689)
# One email per deploy, dev and prod, whatever the verdict: the full report
# (every [deploy:…] line), this run's warnings and failures, and next steps.
# Called once, by print_deploy_status. Sent from INSIDE the backend container
# (mail credentials never reach the host); the report goes in on stdin, never
# argv. Warn-only and never fatal. Prints one status line:
#   [deploy:report-email] status=ok|skipped|failed reason=…
# DEPLOY_REPORT_EMAIL=all (default) | failures (FAILED / ROLLED BACK only) | off.
# Dry runs never mail. On prod this is also the mail delivery check (was #566's
# prod-only deploy test email).
# Usage: send_deploy_report_email <COMPLETE|FAILED|ROLLED BACK|DRY RUN>
_DEPLOY_REPORT_EMAILED=0
send_deploy_report_email() {
  local verdict="${1:-FAILED}"
  # Once per deploy: an early failure path prints FAILED, then the EXIT trap again
  [ "$_DEPLOY_REPORT_EMAILED" = "1" ] && return 0
  _DEPLOY_REPORT_EMAILED=1

  if [ "${DRY_RUN:-0}" = "1" ] || [ "$verdict" = "DRY RUN" ]; then
    dstatus report-email status=skipped reason=dry-run
    return 0
  fi

  local mode="${DEPLOY_REPORT_EMAIL:-all}"
  case "$mode" in
    all|failures|off) ;;
    *) dwarn "DEPLOY_REPORT_EMAIL='${mode}' is not all, failures or off — using all"; mode=all ;;
  esac
  if [ "$mode" = "off" ]; then
    dstatus report-email status=skipped reason=off
    return 0
  fi
  if [ "$mode" = "failures" ] && [ "$verdict" = "COMPLETE" ]; then
    dstatus report-email status=skipped reason=failures-only
    return 0
  fi

  local svc="${BACKEND_SERVICE:-backend}"
  if [ -z "$(dc ps -q --status running "$svc" 2>/dev/null)" ]; then
    dstatus report-email status=skipped reason=no-backend verdict="${verdict// /-}"
    dwarn "Deploy report email not sent: no running $svc container to send it from — the log is the record: $LOG_FILE"
    return 0
  fi

  local report; report=$(mktemp) || { dstatus report-email status=failed reason=mktemp; return 0; }
  _write_deploy_report "$verdict" > "$report"

  # Bounded: a hung transport must not hold the deploy (and its lock) open
  local out rc=0
  out=$(timeout "${DEPLOY_REPORT_EMAIL_TIMEOUT:-120}" docker compose -f "$COMPOSE_FILE" \
          exec -T "$svc" node scripts/send-deploy-report.js < "$report" 2>&1) || rc=$?
  rm -f "$report"
  printf '%s\n' "$out" >> "$LOG_FILE"

  local line reason
  line=$(printf '%s\n' "$out" | grep -o '\[deploy-report-email\] status=.*' | tail -1)
  reason=$(printf '%s' "$line" | sed -n 's/.*reason=//p')
  case "$line" in
    *status=ok*)
      dstatus report-email status=ok verdict="${verdict// /-}" ;;
    *status=skipped*)
      dstatus report-email status=skipped reason="${reason:-unknown}"
      dwarn "Deploy report email skipped (${reason:-unknown}) — mail delivery NOT verified" ;;
    *)
      [ "$rc" -eq 124 ] && reason="timeout"
      dstatus report-email status=failed reason="$(printf '%s' "${reason:-exit-$rc}" | tr ' ' '-' | cut -c1-80)"
      dwarn "Deploy report email FAILED — magic-link and alert emails may not deliver either."
      dwarn "  ${line:-no [deploy-report-email] line (exit $rc); output is in $LOG_FILE}" ;;
  esac
  return 0
}

# ── Deploy results push (#549 part 3)
# One push per deploy, dev and prod, whatever the verdict, to this site's own
# devices (the backend container reads its own database), unless the admin's
# Settings → Notifications → Deploy results switch is off. Called once, by
# print_deploy_status, straight after the email. Sent from INSIDE the backend
# container (VAPID keys never reach the host); the same report as the email goes
# in on stdin, never argv. Warn-only and never fatal; bounded by
# DEPLOY_REPORT_PUSH_TIMEOUT (default 30 s). DEPLOY_REPORT_EMAIL doesn't affect
# it. Dry runs never push. Prints one status line:
#   [deploy:report-push] status=sent|skipped|failed reason=… devices=N
# reason=no-status-line: the backend has no send-deploy-push.js (an image from
# before #549 part 3, e.g. after a rollback) — the email is unaffected.
# Usage: send_deploy_report_push <COMPLETE|FAILED|ROLLED BACK|DRY RUN>
_DEPLOY_REPORT_PUSHED=0
send_deploy_report_push() {
  local verdict="${1:-FAILED}"
  [ "$_DEPLOY_REPORT_PUSHED" = "1" ] && return 0
  _DEPLOY_REPORT_PUSHED=1

  if [ "${DRY_RUN:-0}" = "1" ] || [ "$verdict" = "DRY RUN" ]; then
    dstatus report-push status=skipped reason=dry-run
    return 0
  fi

  local svc="${BACKEND_SERVICE:-backend}"
  if [ -z "$(dc ps -q --status running "$svc" 2>/dev/null)" ]; then
    dstatus report-push status=skipped reason=no-backend verdict="${verdict// /-}"
    dwarn "Deploy push not sent: no running $svc container to send it from"
    return 0
  fi

  local report; report=$(mktemp) || { dstatus report-push status=failed reason=mktemp; return 0; }
  _write_deploy_report "$verdict" > "$report"

  local out rc=0
  out=$(timeout "${DEPLOY_REPORT_PUSH_TIMEOUT:-30}" docker compose -f "$COMPOSE_FILE" \
          exec -T "$svc" node scripts/send-deploy-push.js < "$report" 2>&1) || rc=$?
  rm -f "$report"
  printf '%s\n' "$out" >> "$LOG_FILE"

  local line status reason devices
  line=$(printf '%s\n' "$out" | grep -o '\[deploy-report-push\] status=.*' | tail -1)
  status=$(printf '%s' "$line" | sed -n 's/.*status=\([a-z]*\).*/\1/p')
  reason=$(printf '%s' "$line" | sed -n 's/.*reason=\([^ ]*\).*/\1/p')
  devices=$(printf '%s' "$line" | sed -n 's/.*devices=\([0-9]*\).*/\1/p')
  if [ "$rc" -eq 124 ]; then
    dstatus report-push status=failed reason=timeout verdict="${verdict// /-}"
    dwarn "Deploy push timed out after ${DEPLOY_REPORT_PUSH_TIMEOUT:-30}s — the email is unaffected"
    return 0
  fi
  case "$status" in
    sent)
      dstatus report-push status=sent reason="${reason:-sent}" devices="${devices:-0}" verdict="${verdict// /-}" ;;
    skipped)
      dstatus report-push status=skipped reason="${reason:-unknown}" verdict="${verdict// /-}" ;;
    failed)
      dstatus report-push status=failed reason="${reason:-unknown}" verdict="${verdict// /-}"
      dwarn "Deploy push FAILED (${reason:-unknown}) — see the [push] lines above; the email is unaffected" ;;
    *)
      dstatus report-push status=skipped reason=no-status-line verdict="${verdict// /-}"
      dwarn "Deploy push: no [deploy-report-push] line (exit $rc) — the backend may predate #549 part 3; output is in $LOG_FILE" ;;
  esac
  return 0
}
