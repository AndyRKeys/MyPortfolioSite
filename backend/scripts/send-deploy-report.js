#!/usr/bin/env node
// Deploy report email (#689) — run by scripts/deploy/deploy-lib-report.sh →
// send_deploy_report_email at the end of EVERY dev and prod deploy (passed,
// failed or rolled back):
//
//   docker compose exec -T backend node scripts/send-deploy-report.js < report
//
// The report arrives on stdin (format: utils/deployReport.js), never as
// arguments. Sends it to ADMIN_EMAIL through the live transport (Outlook Graph
// or SMTP), so on prod it also proves magic-link / alert mail delivers. Prints
// one machine-readable line, `[deploy-report-email] status=ok|skipped|failed
// reason=…`, which the deploy turns into `[deploy:report-email]`. Exit 1 only
// on a send failure; the deploy treats that as a warning, never a rollback.
import { isEmailConfigured, sendDeployReportEmail } from '../utils/email.js';
import { runDeployReportEmail, MAX_INPUT_BYTES } from '../utils/deployReport.js';

async function readStdin() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    if (size < MAX_INPUT_BYTES) chunks.push(chunk);
    size += chunk.length;
  }
  return Buffer.concat(chunks).toString('utf8');
}

const input = await readStdin();
const { status, reason } = await runDeployReportEmail({
  input,
  env: process.env,
  isConfigured: isEmailConfigured,
  send: sendDeployReportEmail,
});
console.log(`[deploy-report-email] status=${status} reason=${reason}`);
if (status === 'failed') process.exit(1);
