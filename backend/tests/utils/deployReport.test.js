/**
 * Deploy report email (#689): the email deploy.sh sends after every dev and
 * prod deploy. Covers the stdin format, the subject per verdict, HTML escaping
 * (branch names come from git), redaction, the size cap, the warnings and
 * failures section, next steps, and the send runner's skipped/failed paths.
 * No real mail: the runner gets a fake send function.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  parseDeployReport,
  buildDeployReportEmail,
  redactReportLine,
  runDeployReportEmail,
  MAX_PROBLEM_LINES,
  MAX_LINE_CHARS,
} from '../../utils/deployReport.js';

function input({ verdict = 'COMPLETE', env = 'dev', branch = 'dev', sha = '1234abc', from = '', to = '',
  started = '1766664000', finished = '1766664245', report = [], problems = [] } = {}) {
  return [
    'DEPLOY-REPORT v1',
    `verdict: ${verdict}`,
    `env: ${env}`,
    `branch: ${branch}`,
    `sha: ${sha}`,
    `from: ${from}`,
    `to: ${to}`,
    `started: ${started}`,
    `finished: ${finished}`,
    'log: ~/logs/dev-deploy.log',
    '@@report',
    ...report,
    '@@problems',
    ...problems,
    '',
  ].join('\n');
}

describe('parseDeployReport', () => {
  it('reads the header and both sections', () => {
    const r = parseDeployReport(input({
      report: ['[deploy:health] step=9 status=ok', '[deploy:vitest] step=11 status=ok tests=10'],
      problems: ['⚠️  [WARN]  Backup is 3 days old'],
    }));
    expect(r.verdict).toBe('COMPLETE');
    expect(r.env).toBe('dev');
    expect(r.branch).toBe('dev');
    expect(r.sha).toBe('1234abc');
    expect(r.startedAt).toBe(1766664000);
    expect(r.finishedAt).toBe(1766664245);
    expect(r.reportLines).toEqual(['[deploy:health] step=9 status=ok', '[deploy:vitest] step=11 status=ok tests=10']);
    expect(r.problems).toEqual(['⚠️  [WARN]  Backup is 3 days old']);
  });

  it('returns null when the input is not a deploy report', () => {
    expect(parseDeployReport('')).toBeNull();
    expect(parseDeployReport('hello\nworld')).toBeNull();
  });

  it('treats an unknown verdict as FAILED', () => {
    expect(parseDeployReport(input({ verdict: 'WHATEVER' })).verdict).toBe('FAILED');
  });
});

describe('buildDeployReportEmail — subject per verdict', () => {
  it('COMPLETE', () => {
    const { subject } = buildDeployReportEmail(parseDeployReport(input({ env: 'prod', branch: 'main', sha: 'ae1a482' })));
    expect(subject).toBe('✅ prod deploy COMPLETE — main@ae1a482');
  });

  it('FAILED', () => {
    const { subject } = buildDeployReportEmail(parseDeployReport(input({ verdict: 'FAILED', branch: 'feature/x' })));
    expect(subject).toBe('❌ dev deploy FAILED — feature/x@1234abc');
  });

  it('ROLLED BACK names from → to (short SHAs)', () => {
    const { subject } = buildDeployReportEmail(parseDeployReport(input({
      verdict: 'ROLLED BACK', from: '6c32cca0000000000000000000000000000000000', to: '3329ba3ffffffffffffffffffffffffffffffffff',
    })));
    expect(subject).toBe('↩️ dev deploy ROLLED BACK 6c32cca → 3329ba3');
  });

  it('a hostile branch name cannot add header lines to the subject', () => {
    const { subject } = buildDeployReportEmail(parseDeployReport(input({ branch: 'x\rBcc: evil@example.com' })));
    expect(subject).not.toMatch(/[\r\n]/);
  });
});

describe('buildDeployReportEmail — body', () => {
  const hostile = '<img src=x onerror=alert(1)>';

  it('escapes a hostile branch name and every report and problem line in the HTML', () => {
    const { html, text } = buildDeployReportEmail(parseDeployReport(input({
      verdict: 'FAILED',
      branch: hostile,
      report: [`[deploy:dry-run-target] branch=${hostile}`],
      problems: [`❌ [ERROR] ${hostile} broke`],
    })));
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    // The text part is plain text: shown as is, never rendered
    expect(text).toContain(hostile);
  });

  it('has the verdict, UK start/finish times and the duration', () => {
    const { text, html } = buildDeployReportEmail(parseDeployReport(input()));
    expect(text).toContain('Verdict:  COMPLETE');
    // 1766664000 = 2025-12-25 12:00:00 UTC = 12:00 in the UK (GMT)
    expect(text).toMatch(/Started:\s+25 Dec 2025, 12:00:00 GMT/);
    expect(text).toMatch(/Finished:\s+25 Dec 2025, 12:04:05 GMT/);
    expect(text).toContain('Duration: 4m 05s');
    expect(html).toContain('4m 05s');
  });

  it('uses BST in the summer', () => {
    // 1782907200 = 2026-07-01 12:00:00 UTC = 13:00 BST
    const { text } = buildDeployReportEmail(parseDeployReport(input({ started: '1782907200', finished: '1782907200' })));
    expect(text).toMatch(/Started:\s+1 Jul 2026, 13:00:00 BST/);
  });

  it('lists every report line in both parts', () => {
    const report = ['[deploy:health] step=9 status=ok', '[deploy:regression] step=20 status=ok tests=30'];
    const { text, html } = buildDeployReportEmail(parseDeployReport(input({ report })));
    for (const line of report) {
      expect(text).toContain(line);
      expect(html).toContain(line);
    }
  });

  it('lists warnings and failed test names in full', () => {
    const problems = [
      '❌ [ERROR] Backend tests failed (2 failed of 900) — initiating rollback',
      ' FAIL  tests/routes/posts.test.js > posts > creates a draft',
      '  ❌ [FAIL]  GET /api/health — expected 200, got 502',
    ];
    const { text, html } = buildDeployReportEmail(parseDeployReport(input({ verdict: 'FAILED', problems })));
    expect(text).toContain('Warnings and failures (3)');
    for (const p of problems) expect(text).toContain(p);
    expect(html).toContain('tests/routes/posts.test.js &gt; posts &gt; creates a draft');
  });

  it('says so when there were no warnings', () => {
    const { text } = buildDeployReportEmail(parseDeployReport(input()));
    expect(text).toContain('Warnings and failures: none');
  });

  it('caps the size: too many or too long lines are cut, with a pointer to the log', () => {
    const problems = Array.from({ length: 5000 }, (_, i) => `[WARN] problem ${i} ${'x'.repeat(2000)}`);
    const report = Array.from({ length: 2000 }, (_, i) => `[deploy:step${i}] ${'y'.repeat(2000)}`);
    const { text, html } = buildDeployReportEmail(parseDeployReport(input({ verdict: 'FAILED', problems, report })));
    expect(text).toContain(`${5000 - MAX_PROBLEM_LINES} more lines`);
    expect(text).toContain('~/logs/dev-deploy.log');
    expect(text).not.toContain(`problem ${MAX_PROBLEM_LINES} `);
    expect(text.length).toBeLessThan(200_000);
    expect(html.length).toBeLessThan(250_000);
    const longest = Math.max(...text.split('\n').map((l) => l.length));
    expect(longest).toBeLessThanOrEqual(MAX_LINE_CHARS + 2);
  });

  it('next steps: daemon restart when the deploy says restart=needed', () => {
    const { text } = buildDeployReportEmail(parseDeployReport(input({
      report: ['[deploy:daemon-install] step=30 status=installed restart=needed'],
    })));
    expect(text).toContain('sudo systemctl restart deploy-daemon');
  });

  it('next steps: a rolled-back deploy says what is serving and where the log is', () => {
    const { text } = buildDeployReportEmail(parseDeployReport(input({ verdict: 'ROLLED BACK', from: 'aaaaaaa', to: 'bbbbbbb' })));
    expect(text).toMatch(/bbbbbbb .*serving/);
    expect(text).toContain('~/logs/dev-deploy.log');
  });

  it('a clean deploy with nothing to do says so', () => {
    const { text } = buildDeployReportEmail(parseDeployReport(input()));
    expect(text).toContain('Next steps: none');
  });
});

describe('redactReportLine', () => {
  it('hides email addresses, JWTs and secret-looking KEY=value pairs', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJpZCI6MX0.c2lnbmF0dXJlLXZhbHVl';
    const out = redactReportLine(`to=andy.admin@example.com token ${jwt} JWT_SECRET=abc123 OUTLOOK_REFRESH_TOKEN=zzz DB_PASSWORD=pw`);
    expect(out).not.toContain('andy.admin@example.com');
    expect(out).toContain('an***@example.com');
    expect(out).not.toContain(jwt);
    expect(out).not.toMatch(/abc123|zzz|=pw/);
    expect(out).toContain('JWT_SECRET=[redacted]');
  });

  it('hides webhook URLs, which carry their id (#684)', () => {
    const out = redactReportLine('SECURITY_WEBHOOK_URL=https://ha.example.com/api/webhook/hook-id-123 ERROR_WEBHOOK_URL=https://x/y');
    expect(out).toBe('SECURITY_WEBHOOK_URL=[redacted] ERROR_WEBHOOK_URL=[redacted]');
  });

  it('hides Bearer tokens', () => {
    expect(redactReportLine('Authorization: Bearer abc.def-ghi')).toBe('Authorization: Bearer [redacted]');
  });

  it('is applied to the email body', () => {
    const { text, html } = buildDeployReportEmail(parseDeployReport(input({
      problems: ['[WARN] mail to someone.else@example.org failed, SMTP_PASS=hunter2'],
    })));
    for (const part of [text, html]) {
      expect(part).not.toContain('someone.else@example.org');
      expect(part).not.toContain('hunter2');
    }
  });
});

describe('runDeployReportEmail', () => {
  const env = { ADMIN_EMAIL: 'admin@example.com' };
  const good = input({ report: ['[deploy:health] step=1 status=ok'] });

  it('skipped: no ADMIN_EMAIL', async () => {
    const send = vi.fn();
    const r = await runDeployReportEmail({ input: good, env: {}, isConfigured: () => true, send });
    expect(r).toEqual({ status: 'skipped', reason: 'no-admin-email' });
    expect(send).not.toHaveBeenCalled();
  });

  it('skipped: email not configured', async () => {
    const send = vi.fn();
    const r = await runDeployReportEmail({ input: good, env, isConfigured: () => false, send });
    expect(r).toEqual({ status: 'skipped', reason: 'email-not-configured' });
    expect(send).not.toHaveBeenCalled();
  });

  it('skipped: empty or malformed report on stdin', async () => {
    const send = vi.fn();
    const r = await runDeployReportEmail({ input: 'not a report', env, isConfigured: () => true, send });
    expect(r).toEqual({ status: 'skipped', reason: 'bad-report' });
    expect(send).not.toHaveBeenCalled();
  });

  it('ok: sends one email to ADMIN_EMAIL with the built subject', async () => {
    const send = vi.fn().mockResolvedValue();
    const r = await runDeployReportEmail({ input: good, env, isConfigured: () => true, send });
    expect(r).toEqual({ status: 'ok', reason: 'sent' });
    expect(send).toHaveBeenCalledTimes(1);
    const msg = send.mock.calls[0][0];
    expect(msg.to).toBe('admin@example.com');
    expect(msg.subject).toBe('✅ dev deploy COMPLETE — dev@1234abc');
    expect(msg.html).toContain('[deploy:health]');
    expect(msg.text).toContain('[deploy:health]');
  });

  it('failed: one-line reason, never the error object', async () => {
    const send = vi.fn().mockRejectedValue(new Error('invalid_grant:\n token expired'));
    const r = await runDeployReportEmail({ input: good, env, isConfigured: () => true, send });
    expect(r.status).toBe('failed');
    expect(r.reason).toBe('invalid_grant: token expired');
  });
});
