/**
 * Login alerts from the auth routes (#684), end to end through the real alert
 * code: request → audit row → flood control → webhook POST. Only the edges are
 * stubbed: the pg pool (routed by SQL text, with an in-memory rate_limits
 * counter like auth-email-rate-limits.test.js) and fetch, which records what
 * the Home Assistant webhook would receive.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { loggedText } from '../helpers/loggedText.js';

const { mockQuery, counters, sendMail } = vi.hoisted(() => ({ mockQuery: vi.fn(), counters: new Map(), sendMail: vi.fn() }));

vi.mock('../../db/pool.js', () => ({ pool: { query: mockQuery } }));
vi.mock('nodemailer', () => ({ default: { createTransport: vi.fn(() => ({ sendMail })) } }));

process.env.JWT_SECRET   = 'test-secret-test-secret-test-secret-32';
process.env.FRONTEND_URL = 'https://dev.example.com:3001';
process.env.SITE_HOST    = 'dev.example.com';
process.env.ADMIN_EMAIL  = 'admin@example.com';

const { createApp } = await import('../../app.js');
const { resetSecurityAlertsForTests } = await import('../../utils/securityAlerts.js');
const { PASSKEY_RATE_LIMIT } = await import('../../utils/constants.js');
const { logger } = await import('../../utils/logger.js');
const { generateVAPIDKeys } = await import('web-push');
const { newTestSubscription, decryptPayload } = await import('../helpers/fakePushService.js');
const app = createApp();

const WEBHOOK = 'https://ha.example.com/api/webhook/test-hook-id';
const TOKEN = '6f1c1a8e-3b0a-4c1e-9d55-0d4a3c2b1e0f';
const USER = { id: '11111111-1111-1111-1111-111111111111', email: 'admin@example.com', username: 'admin' };
const IP = '203.0.113.7';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

let posts;     // bodies the webhook received
let seen;      // what the "seen before" lookup answers
let auditRows; // [action, detail]

function rateLimitRow([ip, keyType, now]) {
  const k = `${ip}|${keyType}`;
  const count = (counters.get(k) || 0) + 1;
  counters.set(k, count);
  return { rows: [{ count, window_start: now }] };
}

const routes = {
  claim: null, // rows for the email_tokens claim
};

beforeEach(() => {
  resetSecurityAlertsForTests();
  counters.clear();
  posts = [];
  auditRows = [];
  seen = { ip_seen: false, browser_seen: false };
  routes.claim = { rows: [] };
  process.env.SECURITY_WEBHOOK_URL = WEBHOOK;
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    if (url === WEBHOOK) { posts.push(JSON.parse(init.body)); return { ok: true, status: 200 }; }
    throw new Error(`unexpected fetch ${url}`);
  }));
  mockQuery.mockReset();
  mockQuery.mockImplementation(async (sql, params) => {
    if (/INSERT INTO rate_limits/.test(sql)) return rateLimitRow(params);
    if (/INSERT INTO audit_log/.test(sql)) {
      auditRows.push([params[1], params[4] ? JSON.parse(params[4]) : null]);
      return { rows: [{ id: '22222222-2222-2222-2222-222222222222' }] };
    }
    if (/UPDATE email_tokens/.test(sql)) return routes.claim;
    if (/legacy_plaintext/.test(sql)) return { rows: [{ total: '0', legacy_plaintext: '0', used: '0', expired: '0', valid_candidates: '0' }] };
    if (/FROM webauthn_challenges/.test(sql)) return { rows: [{ challenge: 'c' }] };
    if (/bool_or/.test(sql)) return { rows: [seen] };
    return { rows: [] };
  });
});

afterEach(() => {
  resetSecurityAlertsForTests();
  vi.unstubAllGlobals();
  delete process.env.SECURITY_WEBHOOK_URL;
});

// Fire-and-forget: give the alert a moment to reach the stubbed webhook
const settle = () => new Promise((r) => setTimeout(r, 20));
const from = (r) => r.set('X-Forwarded-For', IP).set('User-Agent', UA);

describe('failed and blocked logins alert (#684)', () => {
  it('an invalid magic link → one webhook alert with method, reason, IP and browser — never the token', async () => {
    const res = await from(request(app).post('/auth/email/verify')).send({ token: TOKEN });
    expect(res.status).toBe(400);
    await settle();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({
      kind: 'failure', event: 'auth.login_failed', method: 'email_magic_link', reason: 'invalid_token',
      ip: IP, browser: 'Chrome on Windows', link: 'https://dev.example.com:3001/admin/activity.html',
    });
    expect(posts[0].title).toBe('Failed login on dev.example.com');
    expect(posts[0].time).toMatch(/ UK$/);
    expect(JSON.stringify(posts)).not.toContain(TOKEN);
  });

  // Owner decision (#549): the audit row keeps the full address for review
  // (detail.email_full); logs and every alert channel stay masked.
  it('a magic-link request for another email → audited with the full address for review, alerted masked', async () => {
    const logs = ['info', 'warn', 'error', 'debug'].map((l) => vi.spyOn(logger, l));
    const res = await from(request(app).post('/auth/email/send')).send({ email: 'John.Smith@gmail.com' });
    expect(res.body).toEqual({ sent: true });
    await settle();
    expect(auditRows).toContainEqual(['auth.login_blocked', {
      method: 'email_magic_link', reason: 'not_admin_email', email: 'j***@g***.com', email_full: 'john.smith@gmail.com',
    }]);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ event: 'auth.login_blocked', email: 'j***@g***.com' });
    expect(JSON.stringify(posts)).not.toContain('john.smith');
    expect(loggedText(logs).toLowerCase()).not.toContain('john.smith');
    for (const l of logs) l.mockRestore();
  });

  it('a blocked request: the push and the email alert carry the masked address only (#549)', async () => {
    const keys = generateVAPIDKeys();
    Object.assign(process.env, { VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: 'https://andykeys.me' });
    Object.assign(process.env, { SMTP_HOST: 'smtp.example.com', SMTP_USER: 'u@example.com', SMTP_PASS: 'p' });
    delete process.env.SECURITY_WEBHOOK_URL;
    const device = newTestSubscription('https://push.invalid', 'ok');
    const pushed = [];
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (String(url).startsWith('https://push.invalid/')) { pushed.push(init.body); return { ok: false, status: 500, arrayBuffer: async () => new ArrayBuffer(0) }; }
      throw new Error(`unexpected fetch ${url}`);
    }));
    const base = mockQuery.getMockImplementation();
    mockQuery.mockImplementation(async (sql, params) => {
      // The switch is saved on: its default is off on dev (DEPLOY_ENV=dev), and
      // the deploy runs this suite inside the dev container
      if (/FROM app_settings/.test(sql) && /SELECT/.test(sql)) {
        return { rows: [{ key: 'push_login_alerts', value: 'true' }] };
      }
      if (/FROM push_subscriptions/.test(sql) && /SELECT/.test(sql)) {
        return { rows: [{ id: '33333333-3333-3333-3333-333333333333', endpoint: device.endpoint, p256dh: device.keys.p256dh, auth: device.keys.auth, label: 'Chrome on Android' }] };
      }
      return base(sql, params);
    });
    sendMail.mockClear();
    try {
      await from(request(app).post('/auth/email/send')).send({ email: 'john.smith@gmail.com' });
      await new Promise((r) => setTimeout(r, 100));
      expect(pushed).toHaveLength(1);
      const payload = decryptPayload(Buffer.from(pushed[0]), device);
      expect(payload.body).toContain('j***@g***.com');
      expect(JSON.stringify(payload)).not.toContain('john.smith');
      // push failed (500) and there is no webhook → the email goes, masked
      expect(sendMail).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(sendMail.mock.calls[0][0])).toContain('j***@g***.com');
      expect(JSON.stringify(sendMail.mock.calls[0][0])).not.toContain('john.smith');
    } finally {
      for (const k of ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT', 'SMTP_HOST', 'SMTP_USER', 'SMTP_PASS']) delete process.env[k];
    }
  });

  it('an unknown passkey → one alert', async () => {
    const res = await from(request(app).post('/auth/passkey/login/finish'))
      .send({ session_key: '33333333-3333-3333-3333-333333333333', response: { id: 'AQID', rawId: 'AQID', type: 'public-key', response: {} } });
    expect(res.status).toBe(400);
    await settle();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ event: 'auth.login_failed', method: 'passkey', reason: 'unknown_credential' });
  });

  it('a burst of failures → one alert now, the rest held for the summary', async () => {
    for (let i = 0; i < 5; i++) await from(request(app).post('/auth/email/verify')).send({ token: TOKEN });
    await settle();
    expect(posts).toHaveLength(1);
    expect(auditRows.filter(([a]) => a === 'auth.login_failed')).toHaveLength(5); // every one still audited
  });

  it('a webhook that never answers does not slow the login route', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
    const started = Date.now();
    const res = await from(request(app).post('/auth/email/verify')).send({ token: TOKEN });
    expect(res.status).toBe(400);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('auth rate-limit hits alert once per window (#684)', () => {
  it('the first blocked request is audited and alerted; later ones in the window are not', async () => {
    const start = () => from(request(app).post('/auth/passkey/login/start')).send({});
    for (let i = 0; i < PASSKEY_RATE_LIMIT; i++) expect((await start()).status).not.toBe(429);
    for (let i = 0; i < 3; i++) expect((await start()).status).toBe(429);
    await settle();
    const limited = auditRows.filter(([a]) => a === 'auth.rate_limited');
    expect(limited).toEqual([['auth.rate_limited', { limiter: 'passkey', method: 'POST', path: '/auth/passkey/login/start' }]]);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ event: 'auth.rate_limited', limiter: 'passkey', ip: IP });
  });
});

describe('successful logins alert only from a new IP or browser (#684)', () => {
  const login = () => from(request(app).post('/auth/email/verify')).send({ token: TOKEN });
  beforeEach(() => {
    routes.claim = { rows: [{ id: 't-1', user_id: USER.id, email: USER.email, username: USER.username }] };
  });

  it('records the short browser on the auth.login row', async () => {
    expect((await login()).status).toBe(200);
    expect(auditRows).toContainEqual(['auth.login', { method: 'email_magic_link', browser: 'Chrome on Windows' }]);
  });

  it('a new IP and browser → a login alert', async () => {
    await login();
    await settle();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ kind: 'login', method: 'email_magic_link', newIp: true, newBrowser: true, ip: IP });
    expect(posts[0].title).toBe('New login on dev.example.com');
    expect(JSON.stringify(posts)).not.toMatch(/eyJ/); // no JWT
  });

  it('a known IP and browser → no alert', async () => {
    seen = { ip_seen: true, browser_seen: true };
    await login();
    await settle();
    expect(posts).toHaveLength(0);
  });

  it('the lookup leaves out the login being checked and covers 90 days', async () => {
    await login();
    await settle();
    const [sql, params] = mockQuery.mock.calls.find(([s]) => /bool_or/.test(s));
    expect(sql).toMatch(/action = 'auth\.login'/);
    expect(params).toEqual([USER.id, IP, 'Chrome on Windows', '22222222-2222-2222-2222-222222222222', 90]);
  });

  it('a login alert is sent even in the middle of a failure burst', async () => {
    routes.claim = { rows: [] };
    for (let i = 0; i < 3; i++) await from(request(app).post('/auth/email/verify')).send({ token: TOKEN });
    routes.claim = { rows: [{ id: 't-1', user_id: USER.id, email: USER.email, username: USER.username }] };
    await login();
    await settle();
    expect(posts.map((p) => p.kind)).toEqual(['failure', 'login']);
  });
});
