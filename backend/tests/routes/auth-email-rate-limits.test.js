/**
 * Magic-link rate limits (#581).
 *
 * /email/send and /email/verify used to share one 5/hour budget, so link
 * clicks and post-deploy regression probes of /email/verify locked the admin
 * out of requesting a new link. They now have separate keyTypes:
 *   email        → /email/send            (EMAIL_RATE_LIMIT, 5/h)
 *   email-verify → GET + POST /email/verify (EMAIL_VERIFY_RATE_LIMIT, 20/h)
 *
 * The pg pool is mocked; INSERT INTO rate_limits is emulated with an in-memory
 * counter keyed by (ip, key_type), mirroring PostgresStore's upsert.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';

const { mockQuery, counters, warn } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  counters:  new Map(),
  warn:      vi.fn(),
}));

vi.mock('../../db/pool.js', () => ({ pool: { query: mockQuery } }));
vi.mock('nodemailer', () => ({ default: { createTransport: vi.fn(() => ({ sendMail: vi.fn() })) } }));

process.env.JWT_SECRET   = 'test-secret-test-secret-test-secret-32';
process.env.FRONTEND_URL = 'https://example.com';
process.env.ADMIN_EMAIL  = 'admin@example.com';

const { logger } = await import('../../utils/logger.js');
const { EMAIL_RATE_LIMIT, EMAIL_VERIFY_RATE_LIMIT } = await import('../../utils/constants.js');
const { createApp } = await import('../../app.js');
const app = createApp();

// Fake rate_limits table: count per (ip, key_type).
function rateLimitRow(params) {
  const [ip, keyType, now] = params;
  const k = `${ip}|${keyType}`;
  const count = (counters.get(k) || 0) + 1;
  counters.set(k, count);
  return { rows: [{ count, window_start: now }] };
}

beforeEach(() => {
  counters.clear();
  mockQuery.mockReset();
  mockQuery.mockImplementation(async (sql, params) =>
    /INSERT INTO rate_limits/.test(sql) ? rateLimitRow(params) : { rows: [] });
  warn.mockClear();
  vi.spyOn(logger, 'warn').mockImplementation(warn);
});

// A non-admin address: the gate returns {sent:true} without DB/mail work,
// so the only thing that can produce a 429 is the limiter.
const send   = () => request(app).post('/auth/email/send').send({ email: 'someone@example.org' });
const verify = () => request(app).post('/auth/email/verify').send({ token: 'not-a-real-token' });

describe('magic-link rate limits are split (#581)', () => {
  it('using up the verify budget does not block requesting a link', async () => {
    for (let i = 0; i < EMAIL_VERIFY_RATE_LIMIT + 3; i++) await verify();
    expect((await verify()).status).toBe(429);

    const res = await send();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ sent: true });
  });

  it('GET /email/verify (retired, 410) does not count against /email/send', async () => {
    for (let i = 0; i < EMAIL_RATE_LIMIT + 2; i++) {
      expect((await request(app).get('/auth/email/verify?token=x')).status).toBe(410);
    }
    expect((await send()).status).toBe(200);
  });

  it('/email/send still allows only EMAIL_RATE_LIMIT requests per window', async () => {
    for (let i = 0; i < EMAIL_RATE_LIMIT; i++) expect((await send()).status).toBe(200);
    const res = await send();
    expect(res.status).toBe(429);
    expect(res.body).toEqual({ error: 'Too many login attempts. Please try again later.' });
  });

  it('/email/verify has its own EMAIL_VERIFY_RATE_LIMIT budget', async () => {
    for (let i = 0; i < EMAIL_VERIFY_RATE_LIMIT; i++) expect((await verify()).status).not.toBe(429);
    expect((await verify()).status).toBe(429);
    expect(EMAIL_VERIFY_RATE_LIMIT).toBeGreaterThan(EMAIL_RATE_LIMIT);
  });

  it('counts the two routes under different key types', async () => {
    await send();
    await verify();
    const keyTypes = mockQuery.mock.calls
      .filter(([sql]) => /INSERT INTO rate_limits/.test(sql))
      .map(([, params]) => params[1]);
    expect(keyTypes).toEqual(['email', 'email-verify']);
  });

  it('logs which limiter blocked the request, without the IP', async () => {
    for (let i = 0; i <= EMAIL_RATE_LIMIT; i++) await send();
    const blocked = warn.mock.calls.find(([, msg]) => /\[rateLimit\] Blocked/.test(msg ?? ''));
    expect(blocked).toBeDefined();
    const [ctx, msg] = blocked;
    expect(msg).toContain('email limit');
    expect(ctx).toMatchObject({ keyType: 'email', limit: EMAIL_RATE_LIMIT, path: '/auth/email/send' });
    expect(JSON.stringify(ctx)).not.toMatch(/\d+\.\d+\.\d+\.\d+|::/);
  });
});
