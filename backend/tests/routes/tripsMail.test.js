/**
 * Forwarded trip emails (#731; #763 pulled into #764): Check now, the mail log
 * and Read again. Login, the run limit, 409s, no-store, audit with ids only,
 * and no title, subject or reference in any log line. What a re-read does to
 * drafts and log rows is tested on real PostgreSQL in tests/db/tripMail.db.test.js
 * and tests/db/tripsMail.db.test.js.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const { mockQuery, mockConnect, mockClientQuery, mockLogAudit, mockRun, mockRunning } = vi.hoisted(() => ({
  mockQuery: vi.fn(), mockConnect: vi.fn(), mockClientQuery: vi.fn(), mockLogAudit: vi.fn(),
  mockRun: vi.fn(), mockRunning: vi.fn(),
}));
vi.mock('../../db/pool.js', () => ({ pool: { query: mockQuery, connect: mockConnect } }));
vi.mock('../../utils/audit.js', () => ({ logAudit: mockLogAudit }));
vi.mock('../../utils/tripMailJob.js', async (importOriginal) => ({
  ...(await importOriginal()),
  runTripMailCheck: mockRun,
  isTripMailCheckRunning: mockRunning,
}));

import { createApp } from '../../app.js';
import { logger } from '../../utils/logger.js';
import { loggedText } from '../helpers/loggedText.js';
import { graphMailSource } from '../../utils/tripMailGraph.js';

const app = createApp();
const ID = '11111111-2222-4333-8444-555555555555';
const BOOKING_ID = '22222222-3333-4444-8555-666666666666';
const token = jwt.sign({ userId: 'test-user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const call = (method, path) => request(app)[method](path).set('Authorization', `Bearer ${token}`);
const COUNTS = { checked: 2, imported: 1, rejected: 0, unreadable: 1, duplicate: 0 };
const SECRET_TITLE = 'Flight to Secretville ABC123';

let runHits;     // what the Check now limiter's store says this request is
let rereadHits;  // and the Read again limiter's
let spies;
// The pool answers the rate-limit store and the log queries by their text
function answer(handler) {
  mockQuery.mockImplementation(async (sql, params) => {
    const text = String(sql);
    if (/rate_limits/.test(text)) {
      const count = { 'trips-mail-run': runHits, 'trips-mail-reread': rereadHits }[params?.[1]] ?? 1;
      return { rows: [{ count, window_start: new Date() }] };
    }
    return handler(text, params) ?? { rows: [] };
  });
}
function clientAnswers(handler) {
  mockClientQuery.mockImplementation(async (sql, params) => handler(String(sql), params) ?? { rows: [] });
}

beforeEach(() => {
  runHits = 1;
  rereadHits = 1;
  answer(() => null);
  mockClientQuery.mockReset().mockResolvedValue({ rows: [] });
  mockConnect.mockReset().mockResolvedValue({ query: mockClientQuery, release: vi.fn() });
  mockLogAudit.mockReset().mockResolvedValue(undefined);
  mockRun.mockReset().mockResolvedValue({ result: 'ok', ...COUNTS });
  mockRunning.mockReset().mockReturnValue(false);
  spies = ['debug', 'info', 'warn', 'error'].map((l) => vi.spyOn(logger, l));
});

describe('login required', () => {
  it.each([
    ['post', '/trips/mail/check-now'],
    ['get', '/trips/mail/log'],
    ['post', `/trips/mail/log/${ID}/reread`],
  ])('%s %s returns 401 without a token', async (method, path) => {
    const res = await request(app)[method](path);
    expect(res.status).toBe(401);
    expect(mockRun).not.toHaveBeenCalled();
    expect(mockConnect).not.toHaveBeenCalled();
  });
});

describe('POST /trips/mail/check-now', () => {
  it('runs the real check, clearing a not-configured latch, and answers the counts; audited', async () => {
    const res = await call('post', '/trips/mail/check-now');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ result: 'ok', ...COUNTS });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(mockRun).toHaveBeenCalledTimes(1);
    expect(mockRun.mock.calls[0][0]).toMatchObject({ clearNotConfigured: true });
    // The real Graph source: the job's default, never a test source from the request
    expect(mockRun.mock.calls[0][0].source ?? graphMailSource).toBe(graphMailSource);
    expect(mockLogAudit).toHaveBeenCalledWith(expect.anything(), 'trips.mail.check_now', 'trip_mail', null, { result: 'ok' });
    expect(loggedText(spies)).toMatch(/\[trips\/mail\] check now finished — result=ok checked=2 imported=1 rejected=0 unreadable=1 duplicate=0/);
  });

  it('answers 409 while a check is going, without starting another', async () => {
    mockRunning.mockReturnValue(true);
    const res = await call('post', '/trips/mail/check-now');
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'A check is already running' });
    expect(mockRun).not.toHaveBeenCalled();
    expect(mockLogAudit).not.toHaveBeenCalled();
  });

  it('answers 409 when the run itself found one going (busy)', async () => {
    mockRun.mockResolvedValue({ result: 'failed', busy: true, ...COUNTS, checked: 0, imported: 0, unreadable: 0 });
    const res = await call('post', '/trips/mail/check-now');
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'A check is already running' });
  });

  it('still not configured after trying again → 200 { result: not-configured }', async () => {
    mockRun.mockResolvedValue({ result: 'not-configured', checked: 0, imported: 0, rejected: 0, unreadable: 0, duplicate: 0 });
    const res = await call('post', '/trips/mail/check-now');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ result: 'not-configured', checked: 0 });
  });

  it('has its own tighter limit that applies to the admin JWT: the 7th in a minute is 429', async () => {
    runHits = 6;
    expect((await call('post', '/trips/mail/check-now')).status).toBe(200);
    runHits = 7;
    const res = await call('post', '/trips/mail/check-now');
    expect(res.status).toBe(429);
    expect(mockRun).toHaveBeenCalledTimes(1);
  });
});

describe('GET /trips/mail/log', () => {
  const row = (over = {}) => ({
    id: ID, received_at: '2027-02-28T09:00:00.000Z', created_at: '2027-02-28T09:05:00.000Z', outcome: 'imported',
    reason: null, sender_masked: null, booking_id: BOOKING_ID, booking_title: SECRET_TITLE, booking_type: 'flight',
    booking_status: 'draft', booking_trip_id: null, web_link: LINK, booking_count: 3, ...over,
  });
  const LINK = 'https://outlook.live.com/owa/?ItemID=AAMk%2Bsample&exvsurl=1&viewmodel=ReadMessageItem';

  it('lists the last 30 days, newest first, at most 200, with the booking or null and the booking count; no-store', async () => {
    answer((sql) => (/FROM trip_mail_log/.test(sql)
      ? { rows: [row(), row({ id: BOOKING_ID, outcome: 'rejected', reason: 'not-owner', sender_masked: 'st***@example.org', booking_id: null, booking_title: null, booking_type: null, booking_status: null, web_link: null, booking_count: null })] }
      : null));
    const res = await call('get', '/trips/mail/log');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      lookback_days: 30,
      log: [
        { id: ID, received_at: '2027-02-28T09:00:00.000Z', created_at: '2027-02-28T09:05:00.000Z', outcome: 'imported', reason: null,
          sender_masked: null, web_link: LINK, booking_count: 3, booking: { id: BOOKING_ID, title: SECRET_TITLE, type: 'flight', status: 'draft', trip_id: null } },
        { id: BOOKING_ID, received_at: '2027-02-28T09:00:00.000Z', created_at: '2027-02-28T09:05:00.000Z', outcome: 'rejected', reason: 'not-owner',
          sender_masked: 'st***@example.org', web_link: null, booking_count: null, booking: null },
      ],
    });
    const [sql, params] = mockQuery.mock.calls.find(([s]) => /FROM trip_mail_log/.test(String(s)));
    expect(sql).toMatch(/LEFT JOIN trip_bookings/);
    expect(sql).toMatch(/l\.web_link/);
    expect(sql).toMatch(/l\.booking_count/);
    expect(sql).toMatch(/COALESCE\(l\.received_at, l\.created_at\) >= now\(\) - make_interval\(days => \$1\)/);
    expect(sql).toMatch(/ORDER BY COALESCE\(l\.received_at, l\.created_at\) DESC/);
    expect(sql).toMatch(/LIMIT \$2/);
    expect(params).toEqual([30, 200]);
    // The owner's own page shows the title; no log line carries it
    expect(loggedText(spies)).not.toContain(SECRET_TITLE);
    expect(loggedText(spies)).not.toContain('outlook.live.com');   // the link goes to the page only
  });
});

describe('POST /trips/mail/log/:id/reread', () => {
  // The locked log row, as SELECT ... FOR UPDATE returns it
  const locked = (over = {}) => ({ id: ID, outcome: 'imported', too_old: false, ...over });
  const withRow = (r) => clientAnswers((sql) => {
    if (/SELECT .* FROM trip_mail_log .* FOR UPDATE/s.test(sql)) return { rows: r ? [r] : [] };
    if (/UPDATE trip_mail_log/.test(sql)) return { rows: [{ id: ID }], rowCount: 1 };
    return null;
  });
  const updates = () => mockClientQuery.mock.calls.filter(([s]) => /UPDATE trip_mail_log/.test(String(s)));

  it('refuses a bad id with 400', async () => {
    expect((await call('post', '/trips/mail/log/not-a-uuid/reread')).status).toBe(400);
    expect(mockConnect).not.toHaveBeenCalled();
  });

  it('404 for an unknown row', async () => {
    withRow(null);
    const res = await call('post', `/trips/mail/log/${ID}/reread`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Email not found' });
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('409 when the email is older than the 30 days the check reads', async () => {
    withRow(locked({ too_old: true }));
    const res = await call('post', `/trips/mail/log/${ID}/reread`);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/older than 30 days/);
    expect(updates()).toEqual([]);
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('409 when it is already queued', async () => {
    withRow(locked({ outcome: 'requeued' }));
    const res = await call('post', `/trips/mail/log/${ID}/reread`);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'Already queued to be read again' });
    expect(updates()).toEqual([]);
  });

  it('queues it (requeued, booking_id cleared), audits the id only, runs the check and answers the counts', async () => {
    withRow(locked());
    const res = await call('post', `/trips/mail/log/${ID}/reread`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ queued: true, result: 'ok', ...COUNTS });
    const [[sql, params]] = updates();
    expect(sql).toMatch(/SET outcome = 'requeued', booking_id = NULL/);
    expect(params).toEqual([ID]);
    expect(mockLogAudit).toHaveBeenCalledWith(expect.anything(), 'trips.mail.reread', 'trip_mail_log', ID, null);
    expect(mockRun).toHaveBeenCalledTimes(1);
    expect(loggedText(spies)).toContain(`[trips/mail] requeued — log=${ID}`);
  });

  it('with a check already going: queued, 202, no second run (that run or the next reads it)', async () => {
    withRow(locked({ outcome: 'rejected' }));
    mockRunning.mockReturnValue(true);
    const res = await call('post', `/trips/mail/log/${ID}/reread`);
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ queued: true });
    expect(updates()).toHaveLength(1);
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('a run that finds one going (busy) is 202 too', async () => {
    withRow(locked());
    mockRun.mockResolvedValue({ result: 'failed', busy: true, ...COUNTS });
    const res = await call('post', `/trips/mail/log/${ID}/reread`);
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ queued: true });
  });

  it('has its own looser limit (60 a minute, admin JWT included), not Check now\'s 6', async () => {
    withRow(locked());
    runHits = 7;
    rereadHits = 7;
    expect((await call('post', `/trips/mail/log/${ID}/reread`)).status).toBe(200);
    rereadHits = 60;
    expect((await call('post', `/trips/mail/log/${ID}/reread`)).status).toBe(200);
    mockConnect.mockClear();
    rereadHits = 61;
    const res = await call('post', `/trips/mail/log/${ID}/reread`);
    expect(res.status).toBe(429);
    expect(mockConnect).not.toHaveBeenCalled();
    expect(loggedText(spies)).toMatch(/\[rateLimit\] Blocked — trips-mail-reread limit \(60\/1 min\)/);
  });

  it('a Read again never counts against Check now\'s budget', async () => {
    withRow(locked());
    await call('post', `/trips/mail/log/${ID}/reread`);
    const keys = mockQuery.mock.calls.filter(([sql]) => /rate_limits/.test(String(sql))).map(([, p]) => p?.[1]);
    expect(keys).toContain('trips-mail-reread');
    expect(keys).not.toContain('trips-mail-run');
  });
});
