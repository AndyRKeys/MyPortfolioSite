#!/usr/bin/env node
// Post-deploy email smoke test — run by scripts/deploy/deploy.sh on PROD after
// the regression suite passes:
//
//   docker compose exec -T backend node scripts/send-deploy-email.js <env> <commit> <branch>
//
// Sends a real email to ADMIN_EMAIL through the live transport (Outlook Graph
// or SMTP), proving magic-link / alert mail actually delivers. Prints one
// machine-readable line, `[deploy-email] status=ok|skipped|failed …`, which
// deploy-lib-health.sh → send_deploy_test_email parses. Exit 1 only on a send
// failure; the deploy treats that as a warning, not a rollback.
import { isEmailConfigured, sendDeployTestEmail } from '../utils/email.js';

const [env = 'unknown', commit = 'unknown', branch = 'unknown'] = process.argv.slice(2);
const to = process.env.ADMIN_EMAIL;

if (!to) {
  console.log('[deploy-email] status=skipped reason=no-admin-email');
  process.exit(0);
}
if (!isEmailConfigured()) {
  console.log('[deploy-email] status=skipped reason=email-not-configured');
  process.exit(0);
}

try {
  await sendDeployTestEmail({ to, env, commit, branch });
  console.log('[deploy-email] status=ok');
} catch (err) {
  // Reason only — never the credentials or the full error object.
  console.log(`[deploy-email] status=failed reason=${String(err?.message || err).replace(/\s+/g, ' ').slice(0, 200)}`);
  process.exit(1);
}
