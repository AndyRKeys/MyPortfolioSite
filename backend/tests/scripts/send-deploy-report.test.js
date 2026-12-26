/**
 * backend/scripts/send-deploy-report.js (#689), run as the deploy runs it: a
 * real node process with the report on stdin. Only the paths that never reach
 * a transport are exercised (no mail credentials are passed in), so nothing is
 * ever sent; the send itself is covered in tests/utils/deployReport.test.js.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const SCRIPT = fileURLToPath(new URL('../../scripts/send-deploy-report.js', import.meta.url));
const REPORT = 'DEPLOY-REPORT v1\nverdict: COMPLETE\nenv: dev\nbranch: dev\nsha: 1234abc\n@@report\n[deploy:health] step=1 status=ok\n@@problems\n';

function run(input, extraEnv = {}) {
  // A clean environment: no OUTLOOK_* / SMTP_* can leak in from the container
  const env = { PATH: process.env.PATH, NODE_ENV: 'test', LOG_LEVEL: 'silent', ...extraEnv };
  return spawnSync(process.execPath, [SCRIPT], { input, env, encoding: 'utf8', cwd: path.dirname(SCRIPT), timeout: 20000 });
}

describe('send-deploy-report.js', () => {
  it('no ADMIN_EMAIL → status=skipped reason=no-admin-email, exit 0', () => {
    const r = run(REPORT);
    expect(r.stdout).toContain('[deploy-report-email] status=skipped reason=no-admin-email');
    expect(r.status).toBe(0);
  });

  it('no Outlook or SMTP settings → status=skipped reason=email-not-configured, exit 0', () => {
    const r = run(REPORT, { ADMIN_EMAIL: 'admin@example.com' });
    expect(r.stdout).toContain('[deploy-report-email] status=skipped reason=email-not-configured');
    expect(r.status).toBe(0);
  });

  it('never prints the admin email', () => {
    const r = run(REPORT, { ADMIN_EMAIL: 'admin@example.com' });
    expect(r.stdout + r.stderr).not.toContain('admin@example.com');
  });

  it('empty stdin → status=skipped reason=bad-report, nothing sent', () => {
    const r = run('', { ADMIN_EMAIL: 'admin@example.com', SMTP_HOST: 'smtp.invalid', SMTP_USER: 'u', SMTP_PASS: 'p' });
    expect(r.stdout).toContain('[deploy-report-email] status=skipped reason=bad-report');
    expect(r.status).toBe(0);
  });
});
