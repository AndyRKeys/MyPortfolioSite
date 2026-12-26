/**
 * Login security alerts (#684).
 *
 * Covers the decisions (what is alerted and with what), flood control (a burst
 * gives one alert now and one summary later, with an hourly cap), masking, the
 * webhook → email fallback and the Stats Security row. The "seen before"
 * lookup over audit_log runs on real PostgreSQL in tests/db/securityAlerts.db.test.js.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../db/pool.js', () => ({ pool: { query: vi.fn().mockResolvedValue({ rows: [] }) } }));

const {
  maskEmail, shortUserAgent, checkWebhookUrl, formatAlert, createSecurityAlerter, deliverAlert, alertChannels,
} = await import('../../utils/securityAlerts.js');
const { readJobStatuses } = await import('../../utils/jobStatus.js');
const { logger } = await import('../../utils/logger.js');

const MIN = 60 * 1000;
const T0 = Date.parse('2026-12-26T14:03:00Z');
const failure = (over = {}) => ({
  kind: 'failure', event: 'auth.login_failed', method: 'passkey', reason: 'unknown_credential',
  ip: '203.0.113.7', browser: 'Chrome on Windows', at: new Date(), ...over,
});

// ── Masking and shortening

describe('maskEmail', () => {
  it('keeps the first letter of the name and the domain, and the last domain part', () => {
    expect(maskEmail('john.smith@gmail.com')).toBe('j***@g***.com');
    expect(maskEmail('Attacker@Evil.co.uk')).toBe('a***@e***.uk');
  });

  it('never returns the full address, even for one-letter parts', () => {
    expect(maskEmail('a@b.io')).toBe('a***@b***.io');
    expect(maskEmail('a@b.io')).not.toContain('a@b');
  });

  it('says invalid for anything that is not an address', () => {
    expect(maskEmail('')).toBe('[invalid]');
    expect(maskEmail('no-at-sign')).toBe('[invalid]');
    expect(maskEmail(null)).toBe('[invalid]');
  });
});

describe('shortUserAgent', () => {
  it('reduces a browser user agent to browser and OS, without versions', () => {
    expect(shortUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'))
      .toBe('Chrome on Windows');
    expect(shortUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'))
      .toBe('Safari on iOS');
    expect(shortUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0'))
      .toBe('Edge on Windows');
    expect(shortUserAgent('Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0')).toBe('Firefox on Linux');
    expect(shortUserAgent('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'))
      .toBe('Chrome on Android');
  });

  it('names scripts by their tool and keeps anything else short', () => {
    expect(shortUserAgent('curl/8.5.0')).toBe('curl');
    expect(shortUserAgent('python-requests/2.31.0')).toBe('python-requests');
    expect(shortUserAgent(`Weird${'x'.repeat(200)}`).length).toBeLessThanOrEqual(40);
    expect(shortUserAgent(undefined)).toBe('unknown');
  });
});

// ── Webhook URL rule

describe('checkWebhookUrl', () => {
  it('accepts https anywhere', () => {
    expect(checkWebhookUrl('https://ha.example.com/api/webhook/abc')).toMatchObject({ ok: true });
  });

  it('accepts http only for a LAN or local host', () => {
    for (const u of ['http://192.168.1.20:8123/api/webhook/abc', 'http://10.0.0.5/api/webhook/x', 'http://172.20.0.1/x',
      'http://homeassistant.local:8123/api/webhook/x', 'http://homeassistant:8123/api/webhook/x', 'http://127.0.0.1/x']) {
      expect(checkWebhookUrl(u), u).toMatchObject({ ok: true });
    }
    for (const u of ['http://ha.example.com/api/webhook/abc', 'http://8.8.8.8/x', 'http://172.32.0.1/x']) {
      expect(checkWebhookUrl(u), u).toMatchObject({ ok: false, reason: 'not-https' });
    }
  });

  it('refuses anything else', () => {
    expect(checkWebhookUrl('not a url')).toMatchObject({ ok: false, reason: 'not-a-url' });
    expect(checkWebhookUrl('ftp://192.168.1.2/x')).toMatchObject({ ok: false, reason: 'not-https' });
    expect(checkWebhookUrl('https://user:pw@ha.example.com/x')).toMatchObject({ ok: false, reason: 'credentials' });
    expect(checkWebhookUrl('')).toMatchObject({ ok: false, reason: 'unset' });
  });
});

// ── Alert content

describe('formatAlert', () => {
  const env = { SITE_HOST: 'dev.andykeys.me', FRONTEND_URL: 'https://dev.andykeys.me:3001' };

  it('a failure: UK time, event, method, reason, IP, browser and the Activity link', () => {
    const at = new Date('2026-07-01T13:05:00Z'); // BST: 14:05 in the UK
    const f = formatAlert(failure({ at }), { env });
    expect(f.title).toBe('Failed login on dev.andykeys.me');
    expect(f.message).toContain('passkey');
    expect(f.message).toContain('unknown_credential');
    expect(f.message).toContain('203.0.113.7');
    expect(f.message).toContain('Chrome on Windows');
    expect(f.message).toContain('01/07/2026, 14:05 UK');
    expect(f.payload.link).toBe('https://dev.andykeys.me:3001/admin/activity.html');
    expect(f.payload).toMatchObject({ event: 'auth.login_failed', method: 'passkey', reason: 'unknown_credential', ip: '203.0.113.7' });
  });

  it('a blocked magic-link request shows only the masked email', () => {
    const f = formatAlert(failure({ event: 'auth.login_blocked', method: 'email_magic_link', reason: 'not_admin_email', email: 'j***@g***.com' }), { env });
    expect(f.title).toMatch(/Blocked login link request/);
    expect(f.message).toContain('j***@g***.com');
  });

  it('a summary: count, methods, reasons and distinct IPs', () => {
    const f = formatAlert({
      kind: 'summary', count: 19, events: { 'auth.login_failed': 15, 'auth.rate_limited': 4 },
      methods: ['passkey', 'email_magic_link'], reasons: ['unknown_credential', 'invalid_token'],
      ips: ['203.0.113.7', '198.51.100.2'], firstAt: new Date(T0), lastAt: new Date(T0 + MIN),
    }, { env });
    expect(f.title).toBe('19 more failed login attempts on dev.andykeys.me');
    expect(f.message).toMatch(/passkey, email_magic_link/);
    expect(f.message).toMatch(/unknown_credential, invalid_token/);
    expect(f.message).toMatch(/2 IPs: 203\.0\.113\.7, 198\.51\.100\.2/);
    expect(f.payload.count).toBe(19);
  });

  it('a new-source login says what was new', () => {
    const f = formatAlert({ kind: 'login', method: 'passkey', ip: '203.0.113.9', browser: 'Safari on iOS', newIp: true, newBrowser: false, at: new Date(T0) }, { env });
    expect(f.title).toBe('New login on dev.andykeys.me');
    expect(f.message).toMatch(/new IP address/);
    expect(f.message).not.toMatch(/browser and/);
  });

  it('never carries anything shaped like a secret', () => {
    const f = formatAlert(failure({ token: 'eyJhbGciOiJIUzI1NiJ9.x.y', credential: 'cred-secret-xyz', fullEmail: 'john.smith@gmail.com' }), { env });
    expect(JSON.stringify(f)).not.toMatch(/eyJ|cred-secret|john\.smith/);
  });
});

// ── Flood control

describe('createSecurityAlerter — flood control', () => {
  let send;
  let alerter;

  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
    send = vi.fn().mockResolvedValue({ result: 'sent', channel: 'webhook' });
    alerter = createSecurityAlerter({ send });
  });

  afterEach(() => {
    alerter.stop();
    vi.useRealTimers();
  });

  it('20 failures in a minute → one alert straight away and one summary of the other 19', async () => {
    for (let i = 0; i < 20; i++) {
      alerter.failure(failure({ ip: `203.0.113.${i % 3}`, method: i % 2 ? 'passkey' : 'email_magic_link' }));
      vi.advanceTimersByTime(3000);
    }
    await alerter.idle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ kind: 'failure' });

    vi.advanceTimersByTime(15 * MIN);
    await alerter.idle();
    expect(send).toHaveBeenCalledTimes(2);
    const summary = send.mock.calls[1][0];
    expect(summary).toMatchObject({ kind: 'summary', count: 19 });
    expect(summary.ips.sort()).toEqual(['203.0.113.0', '203.0.113.1', '203.0.113.2']);
    expect(summary.methods.sort()).toEqual(['email_magic_link', 'passkey']);
    expect(summary.reasons).toEqual(['unknown_credential']);
    expect(alerter.pendingCount()).toBe(0);
  });

  it('after a quiet 15 minutes the next failure alerts straight away again', async () => {
    alerter.failure(failure());
    vi.advanceTimersByTime(16 * MIN);
    alerter.failure(failure());
    await alerter.idle();
    expect(send.mock.calls.map(([a]) => a.kind)).toEqual(['failure', 'failure']);
    expect(vi.getTimerCount()).toBe(0); // nothing waiting, no timer left behind
  });

  it('a summary is only sent when something was held back, and leaves no timer when quiet', async () => {
    alerter.failure(failure());
    await alerter.idle();
    vi.advanceTimersByTime(60 * MIN);
    expect(send).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('an attack that keeps going gets one summary per 15 minutes', async () => {
    for (let m = 0; m < 45; m++) { alerter.failure(failure()); vi.advanceTimersByTime(MIN); }
    vi.advanceTimersByTime(15 * MIN);
    await alerter.idle();
    expect(send.mock.calls.map(([a]) => a.kind)).toEqual(['failure', 'summary', 'summary', 'summary']);
    expect(send.mock.calls.slice(1).reduce((n, [a]) => n + a.count, 0)).toBe(44); // none lost
  });

  it('the hourly cap holds a summary back without losing its count', async () => {
    alerter.stop();
    alerter = createSecurityAlerter({ send, hourlyCap: 2 });
    for (let m = 0; m < 50; m++) { alerter.failure(failure()); vi.advanceTimersByTime(MIN); }
    vi.advanceTimersByTime(15 * MIN);
    await alerter.idle();
    // sends at 0 and 15 min fill the cap; 30 and 45 are held; 60 is allowed again
    expect(send.mock.calls.map(([a]) => a.kind)).toEqual(['failure', 'summary', 'summary']);
    expect(send.mock.calls[1][0].count).toBe(14); // minutes 1–14
    expect(send.mock.calls[2][0].count).toBe(35); // minutes 15–49 rolled together, none lost
  });

  it('a successful login is never held back, even mid-burst or over the cap', async () => {
    alerter.stop();
    alerter = createSecurityAlerter({ send, hourlyCap: 1 });
    alerter.failure(failure());
    alerter.failure(failure());
    alerter.login({ kind: 'login', method: 'passkey', ip: '203.0.113.9', browser: 'Safari on iOS', newIp: true, newBrowser: true, at: new Date() });
    await alerter.idle();
    expect(send.mock.calls.map(([a]) => a.kind)).toEqual(['failure', 'login']);
  });

  it('a send that throws is logged, never thrown at the caller', async () => {
    const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
    send.mockRejectedValueOnce(new Error('boom'));
    expect(() => alerter.failure(failure())).not.toThrow();
    await alerter.idle();
    expect(error.mock.calls.some(([, msg]) => /\[security-alert\] failed/.test(msg))).toBe(true);
    error.mockRestore();
  });

  it('logs summarised for a held-back failure, with no IP or email', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    alerter.failure(failure());
    alerter.failure(failure({ event: 'auth.login_blocked', email: 'j***@g***.com' }));
    const line = info.mock.calls.map((c) => JSON.stringify(c)).find((c) => /summarised/.test(c));
    expect(line).toMatch(/\[security-alert\] summarised — event=auth\.login_blocked/);
    expect(line).not.toMatch(/203\.0\.113|j\*\*\*/);
    info.mockRestore();
  });
});

// ── Delivery: webhook first, email as the fallback

describe('deliverAlert — webhook then email', () => {
  const formatted = { title: 'Failed login on x', message: 'm', payload: { event: 'auth.login_failed' } };
  const WEBHOOK = 'https://ha.example.com/api/webhook/secret-id-123';
  let record;
  let sendEmail;
  let warn;
  let errorLog;

  beforeEach(() => {
    record = vi.fn().mockResolvedValue(undefined);
    sendEmail = vi.fn().mockResolvedValue(undefined);
    warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    errorLog = vi.spyOn(logger, 'error').mockImplementation(() => {});
  });
  afterEach(() => { warn.mockRestore(); errorLog.mockRestore(); });

  const emailEnv = { ADMIN_EMAIL: 'admin@example.com', SMTP_HOST: 'h', SMTP_USER: 'u', SMTP_PASS: 'p' };
  const allLogs = () => JSON.stringify([...warn.mock.calls, ...errorLog.mock.calls]);

  it('posts JSON to the webhook with a timeout and stops there when it answers 2xx', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const out = await deliverAlert(formatted, { env: { ...emailEnv, SECURITY_WEBHOOK_URL: WEBHOOK }, fetchImpl, sendEmail, record, event: 'auth.login_failed' });
    expect(out).toMatchObject({ result: 'sent', channel: 'webhook' });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(WEBHOOK);
    expect(init.method).toBe('POST');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(init.body)).toMatchObject({ title: 'Failed login on x', message: 'm', event: 'auth.login_failed' });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ result: 'sent', channel: 'webhook' }));
  });

  it('webhook down → email, and logs why without the URL', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 500 });
    const out = await deliverAlert(formatted, { env: { ...emailEnv, SECURITY_WEBHOOK_URL: WEBHOOK }, fetchImpl, sendEmail, record, event: 'auth.login_failed' });
    expect(out).toMatchObject({ result: 'sent', channel: 'email', webhookError: 'http-500' });
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ subject: expect.stringContaining('Failed login on x') }));
    expect(allLogs()).toMatch(/\[security-alert\] failed — event=auth\.login_failed channel=webhook reason=http-500/);
    expect(allLogs()).not.toContain('secret-id-123');
  });

  it('a webhook that hangs is cut off by the timeout and falls back to email', async () => {
    const fetchImpl = vi.fn((url, { signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' })));
    }));
    const out = await deliverAlert(formatted, { env: { ...emailEnv, SECURITY_WEBHOOK_URL: WEBHOOK }, fetchImpl, sendEmail, record, timeoutMs: 20, event: 'auth.login_failed' });
    expect(out).toMatchObject({ result: 'sent', channel: 'email', webhookError: 'timeout' });
  });

  it('no webhook set → email only', async () => {
    const fetchImpl = vi.fn();
    const out = await deliverAlert(formatted, { env: emailEnv, fetchImpl, sendEmail, record, event: 'auth.login_failed' });
    expect(out).toMatchObject({ result: 'sent', channel: 'email' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('an invalid webhook URL is never called; email is used', async () => {
    const fetchImpl = vi.fn();
    const out = await deliverAlert(formatted, { env: { ...emailEnv, SECURITY_WEBHOOK_URL: 'http://ha.example.com/x' }, fetchImpl, sendEmail, record, event: 'auth.login_failed' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(out).toMatchObject({ result: 'sent', channel: 'email', webhookError: 'invalid-url' });
  });

  it('both down → failed, recorded for the Stats row', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));
    sendEmail.mockRejectedValue(new Error('Graph API error 401'));
    const out = await deliverAlert(formatted, { env: { ...emailEnv, SECURITY_WEBHOOK_URL: WEBHOOK }, fetchImpl, sendEmail, record, event: 'auth.login_failed' });
    expect(out).toMatchObject({ result: 'failed', webhookError: 'ECONNREFUSED' });
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ result: 'failed' }));
    expect(allLogs()).toMatch(/\[security-alert\] failed — event=auth\.login_failed channel=email/);
  });

  it('nothing configured → suppressed, recorded as not sent', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const out = await deliverAlert(formatted, { env: {}, fetchImpl: vi.fn(), sendEmail, record, event: 'auth.login_failed' });
    expect(out).toMatchObject({ result: 'failed', channel: null, reason: 'no-channel' });
    expect(JSON.stringify([...info.mock.calls, ...warn.mock.calls])).toMatch(/\[security-alert\] suppressed — event=auth\.login_failed channel=none reason=no-channel/);
    info.mockRestore();
  });

  it('alertChannels reports which channels can send', () => {
    expect(alertChannels({})).toEqual({ webhook: 'unset', email: false });
    expect(alertChannels({ ...emailEnv, SECURITY_WEBHOOK_URL: WEBHOOK })).toEqual({ webhook: 'ok', email: true });
    expect(alertChannels({ SECURITY_WEBHOOK_URL: 'nope' })).toEqual({ webhook: 'invalid', email: false });
  });
});

// ── Stats page Security row

describe('Stats Security row', () => {
  const base = {
    now: T0, logsDir: '/nonexistent', queueDir: '/nonexistent', aiLabDir: '/nonexistent',
    certProbe: async () => ({ validTo: 'x', daysLeft: 60 }),
    aiDrafts: async () => ({ enabled: false, time: null, source: 'db', lastRun: null }),
    routines: async () => ({ schedule: { enabled: false, time: null, source: 'off' }, lastRun: null }),
  };
  const counts = { failed: 3, blocked: 1, rateLimited: 0 };
  const last = { action: 'auth.login_failed', reason: 'invalid_token', method: 'email_magic_link', at: '2026-12-26T13:00:00.000Z' };
  const emailEnv = { ADMIN_EMAIL: 'a@example.com', SMTP_HOST: 'h', SMTP_USER: 'u', SMTP_PASS: 'p' };
  const row = async (status, env = emailEnv) => (await readJobStatuses({ ...base, env, security: async () => status })).jobs.find((j) => j.id === 'security');

  it('ok: counts for 24 hours, the last attempt and which channel', async () => {
    const r = await row({ counts, last, lastSend: { result: 'sent', channel: 'email', at: '2026-12-26T13:00:01.000Z' } });
    expect(r).toMatchObject({ state: 'ok', reason: 'ok', label: 'Security (login alerts)', lastRunAt: last.at });
    expect(r.details).toMatchObject({ failed24h: 3, blocked24h: 1, rateLimited24h: 0, lastReason: 'invalid_token', lastAction: 'auth.login_failed', channel: 'email' });
  });

  it('both channels down → red', async () => {
    const r = await row({ counts, last, lastSend: { result: 'failed', channel: null, at: '2026-12-26T13:00:01.000Z' } });
    expect(r).toMatchObject({ state: 'fail', reason: 'alert-failed' });
  });

  it('webhook failed but email got through → red, so the webhook gets fixed', async () => {
    const r = await row({ counts, last, lastSend: { result: 'sent', channel: 'email', webhookError: 'http-404', at: 'x' } },
      { ...emailEnv, SECURITY_WEBHOOK_URL: 'https://ha.example.com/api/webhook/x' });
    expect(r).toMatchObject({ state: 'fail', reason: 'webhook-failed' });
    expect(r.details.webhookError).toBe('http-404');
  });

  it('no way to send → red; an invalid webhook URL → red', async () => {
    expect(await row({ counts, last: null, lastSend: null }, {})).toMatchObject({ state: 'fail', reason: 'no-channel' });
    expect(await row({ counts, last: null, lastSend: null }, { ...emailEnv, SECURITY_WEBHOOK_URL: 'http://ha.example.com/x' }))
      .toMatchObject({ state: 'fail', reason: 'webhook-invalid' });
  });

  it('an unreadable audit log → No information, never OK', async () => {
    const r = (await readJobStatuses({ ...base, env: emailEnv, security: async () => { throw new Error('ECONNREFUSED'); } })).jobs.find((j) => j.id === 'security');
    expect(r).toMatchObject({ state: 'unknown', reason: 'audit-unreadable' });
  });
});
