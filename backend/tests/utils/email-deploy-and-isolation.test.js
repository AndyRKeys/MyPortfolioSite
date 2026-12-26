/**
 * - sendDeployReportEmail (#689, replaced #566's prod-only deploy test email):
 *   sends the built report through the live transport to the given admin.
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

describe('sendDeployReportEmail', () => {
  beforeEach(() => {
    sendMail.mockClear();
    process.env.SMTP_HOST = 'smtp.example.com';
    process.env.SMTP_USER = 'deploy@example.com';
    process.env.SMTP_PASS = 'pass';
  });

  it('sends the given subject, text and HTML to the admin, from the SMTP user', async () => {
    const { sendDeployReportEmail } = await import('../../utils/email.js');

    await sendDeployReportEmail({ to: 'admin@example.com', subject: '✅ prod deploy COMPLETE — main@abc1234', text: 'T', html: '<p>H</p>' });

    expect(sendMail).toHaveBeenCalledTimes(1);
    const msg = sendMail.mock.calls[0][0];
    expect(msg.to).toBe('admin@example.com');
    expect(msg.from).toContain('deploy@example.com');
    expect(msg.subject).toBe('✅ prod deploy COMPLETE — main@abc1234');
    expect(msg.text).toBe('T');
    expect(msg.html).toBe('<p>H</p>');
  });

  it('passes a transport error up so the send script can report status=failed', async () => {
    const { sendDeployReportEmail } = await import('../../utils/email.js');
    sendMail.mockRejectedValueOnce(new Error('connection refused'));

    await expect(sendDeployReportEmail({ to: 'a@example.com', subject: 's', text: 't', html: 'h' })).rejects.toThrow('connection refused');
  });
});
