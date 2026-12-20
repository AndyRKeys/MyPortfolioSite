/**
 * - sendDeployTestEmail (#566 follow-up): the post-deploy mail check builds the
 *   message correctly and escapes branch names in HTML.
 * - Test isolation: real mail credentials are stripped and real fetch is
 *   blocked for every test file (tests/setup/isolate-external-services.js).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { sendMail } = vi.hoisted(() => ({ sendMail: vi.fn().mockResolvedValue({ messageId: 'id' }) }));
vi.mock('nodemailer', () => ({ default: { createTransport: vi.fn(() => ({ sendMail })) } }));

describe('test isolation (setup file)', () => {
  it('real Outlook/SMTP credentials are not visible to tests', () => {
    for (const key of Object.keys(process.env)) {
      expect(key).not.toMatch(/^(OUTLOOK_|SMTP_)/);
    }
    expect(process.env.ERROR_WEBHOOK_URL).toBeUndefined();
  });

  it('real network calls are blocked', async () => {
    await expect(fetch('https://login.microsoftonline.com/x')).rejects.toThrow(/real network call blocked/);
  });
});

describe('sendDeployTestEmail', () => {
  beforeEach(() => {
    sendMail.mockClear();
    process.env.SMTP_HOST = 'smtp.example.com';
    process.env.SMTP_USER = 'deploy@example.com';
    process.env.SMTP_PASS = 'pass';
  });

  it('sends to the given admin with env, branch and commit in the subject', async () => {
    const { sendDeployTestEmail } = await import('../../utils/email.js');

    await sendDeployTestEmail({ to: 'admin@example.com', env: 'prod', commit: 'abc1234', branch: 'main' });

    expect(sendMail).toHaveBeenCalledTimes(1);
    const msg = sendMail.mock.calls[0][0];
    expect(msg.to).toBe('admin@example.com');
    expect(msg.subject).toBe('✅ prod deploy OK — main@abc1234');
    expect(msg.text).toContain('Commit: abc1234');
  });

  it('escapes the branch name in the HTML body', async () => {
    const { sendDeployTestEmail } = await import('../../utils/email.js');

    await sendDeployTestEmail({ to: 'a@example.com', env: 'prod', commit: 'c', branch: '<img src=x onerror=alert(1)>' });

    const { html } = sendMail.mock.calls[0][0];
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
  });
});
