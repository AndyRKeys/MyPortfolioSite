/**
 * Priority 2 — contact route integration tests.
 * The pg pool is mocked so no real DB is required.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { loggedText } from '../helpers/loggedText.js';
import jwt from 'jsonwebtoken';
import { createApp } from '../../app.js';

process.env.JWT_SECRET = 'test-secret-test-secret-test-secret-32';

// Mock pool directly — contact route uses it for rate-limit checks
vi.mock('../../db/pool.js', () => ({
  pool: { query: vi.fn().mockResolvedValue({ rows: [] }) },
}));

// Mock nodemailer so no real SMTP is needed
vi.mock('nodemailer', () => ({
  default: {
    createTransport: vi.fn(() => ({
      sendMail: vi.fn().mockResolvedValue({ messageId: 'test-id' }),
    })),
  },
}));

const app = createApp();

// #522 M18 — the dev fallback (email unconfigured) must not log raw PII.
// Email vars are unset under vitest, so the fallback path always fires here.
describe('POST /contact — dev fallback PII redaction', () => {
  it('does not log the raw email address or message body', async () => {
    const { logger } = await import('../../utils/logger.js');
    const infoSpy = vi.spyOn(logger, 'info');

    const res = await request(app)
      .post('/contact')
      .send({ name: 'Alice Smith', email: 'alice@example.com', message: 'A very private message body' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const logged = loggedText(infoSpy);
    expect(logged).toContain('[contact]');                       // fallback line was logged
    expect(logged).not.toContain('alice@example.com');           // email redacted
    expect(logged).not.toContain('A very private message body'); // message not logged raw
    infoSpy.mockRestore();
  });
});

describe('POST /contact', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    // Default: no existing rate-limit record
    const { pool } = vi.mocked(await import('../../db/pool.js'));
    pool.query.mockResolvedValue({ rows: [] });
  });

  it('returns 400 with error message when name is missing', async () => {
    const res = await request(app)
      .post('/contact')
      .send({ email: 'alice@example.com', message: 'Hi' });
    expect(res.status).toBe(400);
    expect(res.body).toHaveProperty('error');
    expect(res.body.error).toMatch(/name/i);
  });

  it('returns 400 with error message when email is invalid', async () => {
    const res = await request(app)
      .post('/contact')
      .send({ name: 'Alice', email: 'bad-email', message: 'Hi' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/email/i);
  });

  it('returns 400 when message is missing', async () => {
    const res = await request(app)
      .post('/contact')
      .send({ name: 'Alice', email: 'alice@example.com' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/message/i);
  });
});

describe('POST /contact — SERVICE_KEY service account exemption', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    // Simulate rate limit exceeded so exemption behaviour is observable.
    // PostgresStore expects { count, window_start } from the INSERT...RETURNING.
    const { pool } = vi.mocked(await import('../../db/pool.js'));
    pool.query.mockResolvedValue({ rows: [{ count: 4, window_start: new Date() }] });
  });

  afterEach(() => {
    delete process.env.SERVICE_KEY;
  });

  it('returns 429 when rate limit exceeded and no service key sent', async () => {
    process.env.SERVICE_KEY = 'test-secret';
    const res = await request(app)
      .post('/contact')
      .send({ name: 'Alice', email: 'alice@example.com', message: 'Hi' });
    expect(res.status).toBe(429);
  });

  it('returns 429 when rate limit exceeded and wrong service key sent', async () => {
    process.env.SERVICE_KEY = 'test-secret';
    const res = await request(app)
      .post('/contact')
      .set('X-Service-Key', 'wrong-key')
      .send({ name: 'Alice', email: 'alice@example.com', message: 'Hi' });
    expect(res.status).toBe(429);
  });

  it('exempts service account and reaches validation when correct service key sent', async () => {
    process.env.SERVICE_KEY = 'test-secret';
    const res = await request(app)
      .post('/contact')
      .set('X-Service-Key', 'test-secret')
      .send({ name: 'Alice', email: 'not-an-email', message: 'Hi' });
    // Service account exempted — validation fires and rejects the bad email with 400, not 429
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/email/i);
  });

  it('does not exempt when SERVICE_KEY env var is unset', async () => {
    // SERVICE_KEY deliberately not set
    const res = await request(app)
      .post('/contact')
      .set('X-Service-Key', 'any-value')
      .send({ name: 'Alice', email: 'alice@example.com', message: 'Hi' });
    expect(res.status).toBe(429);
  });
});

describe('POST /contact — JWT authenticated session exemption', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    // Simulate rate limit exceeded so exemption behaviour is observable.
    // PostgresStore expects { count, window_start } from the INSERT...RETURNING.
    const { pool } = vi.mocked(await import('../../db/pool.js'));
    pool.query.mockResolvedValue({ rows: [{ count: 4, window_start: new Date() }] });
  });

  it('returns 429 when rate limit exceeded and no JWT sent', async () => {
    const res = await request(app)
      .post('/contact')
      .send({ name: 'Alice', email: 'alice@example.com', message: 'Hi' });
    expect(res.status).toBe(429);
  });

  it('exempts authenticated session and reaches validation when valid JWT sent', async () => {
    const token = jwt.sign({ userId: 1 }, process.env.JWT_SECRET);
    const res = await request(app)
      .post('/contact')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Alice', email: 'not-an-email', message: 'Hi' });
    // Exempted — validation fires and rejects the bad email with 400, not 429
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/email/i);
  });

  it('still rate limits when JWT is invalid', async () => {
    const res = await request(app)
      .post('/contact')
      .set('Authorization', 'Bearer not.a.valid.jwt')
      .send({ name: 'Alice', email: 'alice@example.com', message: 'Hi' });
    expect(res.status).toBe(429);
  });
});
