/**
 * Magic-link verification (#566).
 *
 * - POST /auth/email/verify takes the token in the JSON body; GET is retired (410).
 * - The token is found AND consumed by a single UPDATE … RETURNING statement,
 *   so two concurrent requests with the same token can't both get a JWT.
 * - Magic-link emails carry the token in the URL fragment (/login/#token=…),
 *   which browsers never send to the server (keeps it out of access logs).
 *
 * The pg pool is mocked and routed by SQL text; the concurrency test models
 * Postgres's row-lock re-check (the second UPDATE finds used = TRUE → no row).
 * Real atomicity comes from the SQL itself, asserted on below.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';

const { mockQuery, sendMail } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  sendMail:  vi.fn().mockResolvedValue({ messageId: 'test-id' }),
}));

vi.mock('../../db/pool.js', () => ({ pool: { query: mockQuery } }));
vi.mock('nodemailer', () => ({ default: { createTransport: vi.fn(() => ({ sendMail })) } }));

process.env.JWT_SECRET   = 'test-secret-test-secret-test-secret-32';
process.env.FRONTEND_URL = 'https://example.com';
process.env.ADMIN_EMAIL  = 'admin@example.com';
process.env.SMTP_HOST    = 'smtp.example.com';
process.env.SMTP_USER    = 'user@example.com';
process.env.SMTP_PASS    = 'pass';

const { createApp } = await import('../../app.js');
const app = createApp();

const TOKEN = '6f1c1a8e-3b0a-4c1e-9d55-0d4a3c2b1e0f';
const USER  = { id: 'u-1', email: 'admin@example.com', username: 'admin' };
const DIAG  = { rows: [{ total: '1', legacy_plaintext: '0', used: '1', expired: '0', valid_candidates: '0' }] };

const isClaim = (sql) => /UPDATE email_tokens/.test(sql) && /RETURNING/.test(sql);
const isDiag  = (sql) => /legacy_plaintext/.test(sql);

beforeEach(() => {
  mockQuery.mockReset();
  sendMail.mockClear();
  mockQuery.mockResolvedValue({ rows: [] });
});

describe('POST /auth/email/verify (#566)', () => {
  it('returns a JWT when the single claim statement returns the row', async () => {
    mockQuery.mockImplementation(async (sql) => (isClaim(sql) ? { rows: [{ id: 't-1', user_id: USER.id, email: USER.email, username: USER.username }] } : { rows: [] }));

    const res = await request(app).post('/auth/email/verify').send({ token: TOKEN });

    expect(res.status).toBe(200);
    expect(res.body.token).toEqual(expect.any(String));
    expect(res.body.user).toEqual(USER);
  });

  it('finds and consumes the token in ONE statement guarded by used = FALSE', async () => {
    mockQuery.mockImplementation(async (sql) => (isClaim(sql) ? { rows: [{ id: 't-1', user_id: USER.id, email: USER.email, username: USER.username }] } : { rows: [] }));

    await request(app).post('/auth/email/verify').send({ token: TOKEN });

    const tokenQueries = mockQuery.mock.calls.filter(([sql]) => /email_tokens/.test(sql));
    expect(tokenQueries).toHaveLength(1);                     // no separate SELECT-then-UPDATE
    const [sql, params] = tokenQueries[0];
    expect(sql).toMatch(/UPDATE email_tokens et\s+SET used = TRUE/);
    expect(sql).toMatch(/AND et\.used = FALSE/);              // re-checked after a concurrent commit
    expect(sql).toMatch(/AND et\.expires_at > NOW\(\)/);
    expect(sql).toMatch(/crypt\(\$1, c\.token\)/);
    expect(sql).toMatch(/RETURNING et\.id, et\.user_id/);
    expect(params).toEqual([TOKEN]);
  });

  it('two concurrent requests with the same token → exactly one JWT', async () => {
    let consumed = false;
    mockQuery.mockImplementation(async (sql) => {
      if (isClaim(sql)) {
        // First UPDATE to commit wins; the other re-checks used = FALSE and gets no row.
        if (consumed) return { rows: [] };
        consumed = true;
        return { rows: [{ id: 't-1', user_id: USER.id, email: USER.email, username: USER.username }] };
      }
      if (isDiag(sql)) return DIAG;
      return { rows: [] };
    });

    const [a, b] = await Promise.all([
      request(app).post('/auth/email/verify').send({ token: TOKEN }),
      request(app).post('/auth/email/verify').send({ token: TOKEN }),
    ]);

    expect([a.status, b.status].sort()).toEqual([200, 400]);
    expect([a, b].filter(r => r.body.token)).toHaveLength(1);
  });

  it('rejects an already-used / unknown token with 400', async () => {
    mockQuery.mockImplementation(async (sql) => (isDiag(sql) ? DIAG : { rows: [] }));

    const res = await request(app).post('/auth/email/verify').send({ token: TOKEN });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/invalid or expired/i);
    expect(res.body.token).toBeUndefined();
  });

  it('rejects a missing token with 400 without touching email_tokens', async () => {
    const res = await request(app).post('/auth/email/verify').send({});

    expect(res.status).toBe(400);
    expect(mockQuery.mock.calls.some(([sql]) => /email_tokens/.test(sql))).toBe(false);
  });
});

describe('GET /auth/email/verify — retired (#566)', () => {
  it('returns 410 and never looks the token up', async () => {
    const res = await request(app).get(`/auth/email/verify?token=${TOKEN}`);

    expect(res.status).toBe(410);
    expect(res.body.token).toBeUndefined();
    expect(mockQuery.mock.calls.some(([sql]) => /email_tokens/.test(sql))).toBe(false);
  });
});

describe('magic-link email (#566)', () => {
  it('puts the token in the URL fragment, never the query string', async () => {
    const { sendMagicLink } = await import('../../utils/email.js');

    await sendMagicLink('admin@example.com', TOKEN);

    expect(sendMail).toHaveBeenCalledTimes(1);
    const { text, html } = sendMail.mock.calls[0][0];
    expect(text).toContain(`https://example.com/login/#token=${TOKEN}`);
    expect(`${text}${html}`).not.toContain('?token=');
  });
});
