/**
 * Login alerts on real PostgreSQL (#684).
 *
 * - loginSourceSeen: "has this user logged in from this IP / browser in the
 *   last 90 days?" over audit_log, leaving out the login being checked.
 * - readSecurityStatus + recordLastSend: the Stats Security row's counts, last
 *   attempt and last alert send, including both channels down → red.
 * - The audit route's Security filter returns only the login security events.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { pool, resetWorkspace, api } from './helpers.js';
import { loginSourceSeen, readSecurityStatus, deliverAlert, recordLastSend, LAST_SEND_KEY } from '../../utils/securityAlerts.js';
import { readJobStatuses } from '../../utils/jobStatus.js';

const EMAIL = 'security-db-test@example.test';
let userId;
let otherUserId;

async function login({ user = userId, ip = '203.0.113.7', browser = 'Chrome on Windows', daysAgo = 0 } = {}) {
  const { rows } = await pool.query(
    `INSERT INTO audit_log (user_id, action, entity_type, entity_id, detail, ip, created_at)
     VALUES ($1::uuid, 'auth.login', 'user', $1::text, $2, $3, NOW() - make_interval(days => $4::int)) RETURNING id`,
    [user, JSON.stringify({ method: 'passkey', browser }), ip, daysAgo],
  );
  return rows[0].id;
}

async function event(action, detail, hoursAgo = 0) {
  await pool.query(
    `INSERT INTO audit_log (action, detail, ip, created_at) VALUES ($1, $2, '198.51.100.2', NOW() - make_interval(hours => $3::int))`,
    [action, JSON.stringify(detail), hoursAgo],
  );
}

beforeEach(async () => {
  await resetWorkspace();
  await pool.query('DELETE FROM app_settings WHERE key = $1', [LAST_SEND_KEY]);
  await pool.query('DELETE FROM users WHERE email IN ($1, $2)', [EMAIL, `other-${EMAIL}`]);
  userId = (await pool.query(`INSERT INTO users (email, username) VALUES ($1, 'sec') RETURNING id`, [EMAIL])).rows[0].id;
  otherUserId = (await pool.query(`INSERT INTO users (email, username) VALUES ($1, 'sec2') RETURNING id`, [`other-${EMAIL}`])).rows[0].id;
});
afterAll(async () => {
  await pool.query('DELETE FROM users WHERE email IN ($1, $2)', [EMAIL, `other-${EMAIL}`]);
  await pool.end();
});

describe('loginSourceSeen — the "seen before" lookup over audit_log', () => {
  it('the first ever login: neither seen (the current row is left out)', async () => {
    const current = await login();
    expect(await loginSourceSeen({ userId, ip: '203.0.113.7', browser: 'Chrome on Windows', excludeId: current }))
      .toEqual({ ipSeen: false, browserSeen: false });
  });

  it('a repeat login from the same IP and browser: both seen', async () => {
    await login({ daysAgo: 10 });
    const current = await login();
    expect(await loginSourceSeen({ userId, ip: '203.0.113.7', browser: 'Chrome on Windows', excludeId: current }))
      .toEqual({ ipSeen: true, browserSeen: true });
  });

  it('a new IP with a known browser, and a known IP with a new browser', async () => {
    await login({ daysAgo: 3 });
    expect(await loginSourceSeen({ userId, ip: '192.0.2.50', browser: 'Chrome on Windows' })).toEqual({ ipSeen: false, browserSeen: true });
    expect(await loginSourceSeen({ userId, ip: '203.0.113.7', browser: 'Safari on iOS' })).toEqual({ ipSeen: true, browserSeen: false });
  });

  it('only the last 90 days count', async () => {
    await login({ daysAgo: 91 });
    expect(await loginSourceSeen({ userId, ip: '203.0.113.7', browser: 'Chrome on Windows' })).toEqual({ ipSeen: false, browserSeen: false });
    await login({ daysAgo: 89 });
    expect(await loginSourceSeen({ userId, ip: '203.0.113.7', browser: 'Chrome on Windows' })).toEqual({ ipSeen: true, browserSeen: true });
  });

  it("only this user's logins count, and only successful ones", async () => {
    await login({ user: otherUserId });
    await event('auth.login_failed', { method: 'passkey', reason: 'unknown_credential' });
    await pool.query(`UPDATE audit_log SET ip = '203.0.113.7' WHERE action = 'auth.login_failed'`);
    expect(await loginSourceSeen({ userId, ip: '203.0.113.7', browser: 'Chrome on Windows' })).toEqual({ ipSeen: false, browserSeen: false });
  });

  it('a login row from before #684 (no browser) counts for the IP only', async () => {
    await pool.query(
      `INSERT INTO audit_log (user_id, action, entity_type, entity_id, detail, ip) VALUES ($1::uuid, 'auth.login', 'user', $1::text, '{"method":"passkey"}', '203.0.113.7')`,
      [userId],
    );
    expect(await loginSourceSeen({ userId, ip: '203.0.113.7', browser: 'Chrome on Windows' })).toEqual({ ipSeen: true, browserSeen: false });
  });
});

describe('Stats Security row from real audit rows', () => {
  const emailEnv = { ADMIN_EMAIL: 'a@example.com', SMTP_HOST: 'h', SMTP_USER: 'u', SMTP_PASS: 'p', DEPLOY_ENV: 'prod' };
  const securityRow = async (env) => (await readJobStatuses({
    env, logsDir: '/nonexistent', queueDir: '/nonexistent', aiLabDir: '/nonexistent',
    certProbe: async () => ({ validTo: 'x', daysLeft: 60 }),
    aiDrafts: async () => ({ enabled: false, time: null, source: 'db', lastRun: null }),
    routines: async () => ({ schedule: { enabled: false, time: null, source: 'off' }, lastRun: null }),
  })).jobs.find((j) => j.id === 'security');

  it('counts the last 24 hours and names the most recent attempt', async () => {
    await event('auth.login_failed', { method: 'passkey', reason: 'unknown_credential' }, 30); // too old to count
    await event('auth.login_failed', { method: 'email_magic_link', reason: 'invalid_token' }, 2);
    await event('auth.login_blocked', { method: 'email_magic_link', reason: 'not_admin_email', email: 'j***@g***.com' }, 1);
    await event('auth.rate_limited', { limiter: 'email-verify' }, 0);
    await login();
    const s = await readSecurityStatus();
    expect(s.counts).toEqual({ failed: 1, blocked: 1, rateLimited: 1 });
    expect(s.last).toMatchObject({ action: 'auth.rate_limited' });
    expect(s.lastSend).toBeNull();
  });

  it('both channels down → the send is recorded as failed and the row is red', async () => {
    await event('auth.login_failed', { method: 'email_magic_link', reason: 'invalid_token' });
    const out = await deliverAlert({ title: 't', message: 'm', payload: { event: 'auth.login_failed' } }, {
      env: { ...emailEnv, SECURITY_WEBHOOK_URL: 'https://ha.example.com/api/webhook/x' },
      fetchImpl: async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); },
      sendEmail: async () => { throw new Error('Graph API error 401'); },
      event: 'auth.login_failed',
    });
    expect(out.result).toBe('failed');
    const row = await securityRow({ ...emailEnv, SECURITY_WEBHOOK_URL: 'https://ha.example.com/api/webhook/x' });
    expect(row).toMatchObject({ state: 'fail', reason: 'alert-failed' });
    expect(row.details).toMatchObject({ failed24h: 1, lastReason: 'invalid_token', webhookError: 'ECONNREFUSED' });
  });

  it('a later good send turns it green again', async () => {
    await recordLastSend({ result: 'failed', channel: null, at: new Date().toISOString() });
    await recordLastSend({ result: 'sent', channel: 'email', at: new Date().toISOString() });
    expect(await securityRow(emailEnv)).toMatchObject({ state: 'ok', reason: 'ok' });
  });

  // #549: per-channel results survive the round trip, and a push that reached no device is red
  it('a push that reached no device is recorded and turns the row red, even though the webhook delivered', async () => {
    const { generateVAPIDKeys } = await import('web-push');
    const k = generateVAPIDKeys();
    const vapidEnv = { ...emailEnv, VAPID_PUBLIC_KEY: k.publicKey, VAPID_PRIVATE_KEY: k.privateKey, VAPID_SUBJECT: 'https://andykeys.me' };
    const entry = {
      result: 'sent', channel: 'webhook', delivered: ['webhook'], event: 'auth.login_failed', at: new Date().toISOString(),
      push: { status: 'failed', reason: 'all-failed', sent: 0, failed: 1, removed: 0 }, pushError: 'all-failed',
    };
    await recordLastSend(entry);
    expect((await readSecurityStatus()).lastSend).toEqual(entry);
    const row = await securityRow(vapidEnv);
    expect(row).toMatchObject({ state: 'fail', reason: 'push-failed' });
    expect(row.details).toMatchObject({ pushError: 'all-failed', lastSendDelivered: ['webhook'] });
  });
});

describe('GET /audit?type=security', () => {
  it('returns failed, blocked and rate-limited logins only', async () => {
    await event('auth.login_failed', { method: 'passkey', reason: 'unknown_credential' });
    await event('auth.login_blocked', { method: 'email_magic_link', reason: 'not_admin_email', email: 'j***@g***.com' });
    await event('auth.rate_limited', { limiter: 'passkey' });
    await login();
    await event('post.create', { title: 'x' });
    const res = await api('get', '/audit?type=security');
    expect(res.status).toBe(200);
    expect(res.body.map((r) => r.action).sort()).toEqual(['auth.login_blocked', 'auth.login_failed', 'auth.rate_limited']);
  });
});
