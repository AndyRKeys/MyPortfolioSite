#!/usr/bin/env node
// Deploy results by push (#549 part 3) — run by scripts/deploy/deploy-lib-report.sh →
// send_deploy_report_push at the end of EVERY dev and prod deploy (complete,
// failed or rolled back), straight after the report email (#689):
//
//   docker compose exec -T backend node scripts/send-deploy-push.js < report
//
// The report arrives on stdin (the same text the email gets; format:
// utils/deployReport.js), never as arguments. Sends one push to this site's
// devices unless the Deploy results switch is off (utils/deployReportPush.js).
// Prints one machine-readable line,
// `[deploy-report-push] status=sent|skipped|failed reason=… devices=N`, which
// the deploy turns into `[deploy:report-push]`. Always exits 0: a push problem
// is a warning, never a rollback.
import { pool } from '../db/pool.js';
import { runDeployReportPush } from '../utils/deployReportPush.js';
import { MAX_INPUT_BYTES } from '../utils/deployReport.js';

async function readStdin() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    if (size < MAX_INPUT_BYTES) chunks.push(chunk);
    size += chunk.length;
  }
  return Buffer.concat(chunks).toString('utf8');
}

let result = { status: 'failed', reason: 'error', devices: 0 };
try {
  result = await runDeployReportPush({ input: await readStdin(), env: process.env });
} finally {
  console.log(`[deploy-report-push] status=${result.status} reason=${result.reason} devices=${result.devices}`);
  // A pg pool keeps the process alive; a timed-out query must not hold the deploy
  await Promise.race([pool.end().catch(() => {}), new Promise((r) => setTimeout(r, 2000))]);
  process.exit(0);
}
