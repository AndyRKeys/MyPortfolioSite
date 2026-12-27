/**
 * Deploy results by push (#549 part 3). After every dev and prod deploy
 * (complete, failed or rolled back) scripts/deploy/deploy-lib-report.sh →
 * send_deploy_report_push pipes the same report the email gets into the
 * backend container on stdin:
 *
 *   docker compose exec -T backend node scripts/send-deploy-push.js < report
 *
 * The push goes to this site's own devices (its own database), through the
 * login-alert sender (utils/push.js), unless the Deploy results switch is off.
 * It holds the verdict, env, branch (cleaned and redacted as the email does),
 * short sha and the Vitest / regression counts and
 * any skipped suites — never a problem line, a test
 * name, a secret or a .env value. The email (utils/deployReport.js) is separate
 * and unchanged.
 */
import { parseDeployReport, cleanReportValue, shortSha, MAX_INPUT_BYTES } from './deployReport.js';
import { skippedSuites } from './deployLogParser.js';
import { checkVapidEnv } from './vapidConfig.js';
import { sendToAllDevices } from './push.js';
import { readPushSettings } from './pushSettings.js';
import { DEPLOY_PUSH_TIMEOUT_MS, DEPLOY_PUSH_TTL_S } from './constants.js';

const COUNT_LINES = { vitest: '[deploy:vitest]', regression: '[deploy:regression]' };
const LABELS = { vitest: 'Vitest', regression: 'Regression' };

/** { vitest?, regression? } of { passed, failed }, digits only; the last line of each kind wins. */
export function deployCounts(reportLines) {
  const out = {};
  for (const line of reportLines ?? []) {
    for (const [kind, prefix] of Object.entries(COUNT_LINES)) {
      if (!line.startsWith(prefix)) continue;
      const passed = /\bpassed=(\d+)\b/.exec(line)?.[1];
      const failed = /\bfailed=(\d+)\b/.exec(line)?.[1];
      if (passed !== undefined && failed !== undefined) out[kind] = { passed: Number(passed), failed: Number(failed) };
    }
  }
  return out;
}

/** The push message for a parsed report. report.problems is never read. */
export function buildDeployPush(report) {
  const env = cleanReportValue(report.env);
  const first = report.verdict === 'ROLLED BACK'
    ? `ROLLED BACK ${shortSha(report.from)} → ${shortSha(report.to)}`
    : `${cleanReportValue(report.branch)}@${shortSha(report.sha)}`;
  const counts = deployCounts(report.reportLines);
  const lines = [first, ...Object.entries(counts).map(([k, c]) => `${LABELS[k]} ${c.passed} passed, ${c.failed} failed`)];
  const skipped = [...new Set((report.reportLines ?? []).flatMap(skippedSuites))];
  if (skipped.length) lines.push(`Tests skipped: ${skipped.join(', ')}`);
  return { title: `Deploy ${report.verdict} — ${env}`, body: lines.join('\n'), url: '/admin/deploy.html', tag: 'deploy', kind: 'deploy' };
}

const outcome = (status, reason, devices = 0) => ({ status, reason, devices });

/**
 * Sends the deploy push. Returns { status: 'sent'|'skipped'|'failed', reason, devices }.
 * Never throws. Reasons: unset | invalid | bad-report | db | off | timeout |
 * no-devices | all-failed | error | sent.
 */
export async function runDeployReportPush({
  input, env = process.env, readSettings = readPushSettings, send = sendToAllDevices, timeoutMs = DEPLOY_PUSH_TIMEOUT_MS,
} = {}) {
  const vapid = checkVapidEnv(env);
  if (!vapid.ok) return outcome('skipped', vapid.reason === 'unset' ? 'unset' : 'invalid');
  const report = parseDeployReport(String(input ?? '').slice(0, MAX_INPUT_BYTES));
  if (!report) return outcome('skipped', 'bad-report');

  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(outcome('failed', 'timeout')), timeoutMs); });
  const work = (async () => {
    let settings;
    try {
      settings = await readSettings({ env });
    } catch {
      return outcome('failed', 'db');   // the devices live in the same database
    }
    if (settings?.deployResults === false) return outcome('skipped', 'off');
    let r;
    try {
      r = await send(buildDeployPush(report), { env, ttl: DEPLOY_PUSH_TTL_S });
    } catch {
      return outcome('failed', 'error');
    }
    if (r?.status === 'sent') return outcome('sent', 'sent', r.sent ?? 0);
    if (r?.status === 'skipped') return outcome('skipped', r.reason || 'skipped');
    return outcome('failed', r?.reason === 'error' ? 'db' : (r?.reason || 'error'));
  })();
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
