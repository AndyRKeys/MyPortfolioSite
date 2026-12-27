/**
 * backend/scripts/send-deploy-push.js (#549 part 3), run as the deploy runs it:
 * a real node process with the report on stdin. Only paths that never reach a
 * push service are exercised: no VAPID keys, a bad report, or a database that
 * isn't there (port 1). The real send is in tests/db/reminders.db.test.js.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { generateVAPIDKeys } from 'web-push';

const SCRIPT = fileURLToPath(new URL('../../scripts/send-deploy-push.js', import.meta.url));
const REPORT = 'DEPLOY-REPORT v1\nverdict: COMPLETE\nenv: dev\nbranch: dev\nsha: 1234abc\n@@report\n[deploy:health] step=1 status=ok\n@@problems\n';
const vapid = generateVAPIDKeys();
const VAPID = { VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey, VAPID_SUBJECT: 'https://andykeys.me' };

function run(input, extraEnv = {}) {
  const env = { PATH: process.env.PATH, NODE_ENV: 'test', LOG_LEVEL: 'silent', DB_HOST: '127.0.0.1', DB_PORT: '1', ...extraEnv };
  return spawnSync(process.execPath, [SCRIPT], { input, env, encoding: 'utf8', cwd: path.dirname(SCRIPT), timeout: 30000 });
}

describe('send-deploy-push.js', () => {
  it('no VAPID keys → status=skipped reason=unset, exit 0', () => {
    const r = run(REPORT);
    expect(r.stdout).toContain('[deploy-report-push] status=skipped reason=unset devices=0');
    expect(r.status).toBe(0);
  });

  it('empty stdin → status=skipped reason=bad-report', () => {
    const r = run('', VAPID);
    expect(r.stdout).toContain('[deploy-report-push] status=skipped reason=bad-report devices=0');
    expect(r.status).toBe(0);
  });

  it('database not there → status=failed reason=db, exit 0, quickly', () => {
    const started = Date.now();
    const r = run(REPORT, VAPID);
    expect(r.stdout).toContain('[deploy-report-push] status=failed reason=db devices=0');
    expect(r.status).toBe(0);
    expect(Date.now() - started).toBeLessThan(25000);
  });

  it('prints exactly one status line and never the private key', () => {
    const r = run(REPORT, VAPID);
    expect(r.stdout.match(/\[deploy-report-push\]/g)).toHaveLength(1);
    expect(r.stdout + r.stderr).not.toContain(vapid.privateKey);
  });
});
