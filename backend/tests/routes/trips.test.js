/**
 * Trip routes: login, validation, unknown ids, no-store and audit (#731).
 * Ordering, matching and saving are tested on real PostgreSQL in
 * tests/db/trips.db.test.js.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const { mockQuery, mockConnect, mockClientQuery, mockLogAudit } = vi.hoisted(() => ({
  mockQuery: vi.fn(), mockConnect: vi.fn(), mockClientQuery: vi.fn(), mockLogAudit: vi.fn(),
}));
vi.mock('../../db/pool.js', () => ({ pool: { query: mockQuery, connect: mockConnect } }));
vi.mock('../../utils/audit.js', () => ({ logAudit: mockLogAudit }));

import { createApp } from '../../app.js';
import { logger } from '../../utils/logger.js';
import { loggedText } from '../helpers/loggedText.js';

const app = createApp();
const ID = '11111111-2222-4333-8444-555555555555';
const TRIP_ID = '22222222-3333-4444-8555-666666666666';
const token = jwt.sign({ userId: 'test-user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const call = (method, path) => request(app)[method](path).set('Authorization', `Bearer ${token}`);

const BOOKING = {
  type: 'flight', title: 'LHR to JFK', reference: 'ABC123', notes: 'window seat',
  start_local: '2027-06-01T22:00', start_tz: 'Europe/London',
  end_local: '2027-06-02T01:10', end_tz: 'America/New_York',
};
const TRIP = { name: 'New York', start_date: '2027-06-01', end_date: '2027-06-10' };

// A stored booking row, as the routes' SELECT ... FOR UPDATE and read queries return it
const storedBooking = (over = {}) => ({
  id: ID, trip_id: TRIP_ID, type: 'flight', status: 'confirmed', title: 'LHR to JFK', provider: null, reference: 'ABC123',
  start_local: '2027-06-01T22:00', start_tz: 'Europe/London', end_local: null, end_tz: null,
  start_place_name: null, start_address: null, start_lat: null, start_lng: null,
  end_place_name: null, end_address: null, end_lat: null, end_lng: null,
  notes: 'window seat', details: {}, source: 'manual', source_message_id: null, ...over,
});

// The transaction client answers each statement by its text
function clientAnswers(answer) {
  mockClientQuery.mockImplementation(async (sql) => answer(String(sql)) ?? { rows: [] });
}

beforeEach(() => {
  mockQuery.mockReset().mockResolvedValue({ rows: [] });
  mockClientQuery.mockReset().mockResolvedValue({ rows: [] });
  mockConnect.mockReset().mockResolvedValue({ query: mockClientQuery, release: vi.fn() });
  mockLogAudit.mockReset().mockResolvedValue(undefined);
});

describe('login required', () => {
  it.each([
    ['get', '/trips'],
    ['post', '/trips'],
    ['get', `/trips/${ID}`],
    ['patch', `/trips/${ID}`],
    ['delete', `/trips/${ID}`],
    ['post', `/trips/${ID}/bookings`],
    ['patch', `/trips/bookings/${ID}`],
    ['delete', `/trips/bookings/${ID}`],
    ['post', `/trips/bookings/${ID}/accept`],
  ])('%s %s returns 401 without a token', async (method, path) => {
    const res = await request(app)[method](path).send(method === 'get' ? undefined : { name: 'x' });
    expect(res.status).toBe(401);
    expect(mockConnect).not.toHaveBeenCalled();
  });
});

describe('validation', () => {
  it.each([
    ['201-character name', { ...TRIP, name: 'a'.repeat(201) }],
    ['end before start', { ...TRIP, end_date: '2027-05-30' }],
    ['no name', { start_date: '2027-06-01', end_date: '2027-06-02' }],
  ])('POST /trips rejects a %s with 400 and saves nothing', async (_name, body) => {
    const res = await call('post', '/trips').send(body);
    expect(res.status).toBe(400);
    expect(mockConnect).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it.each([
    ["'GMT+1' zone", { ...BOOKING, start_tz: 'GMT+1' }],
    ['end without zone', { ...BOOKING, end_tz: undefined }],
    ['201-character title', { ...BOOKING, title: 'a'.repeat(201) }],
    ["type 'boat'", { ...BOOKING, type: 'boat' }],
  ])('POST /trips/:id/bookings rejects %s with 400 and saves nothing', async (_name, body) => {
    const res = await call('post', `/trips/${TRIP_ID}/bookings`).send(body);
    expect(res.status).toBe(400);
    expect(mockConnect).not.toHaveBeenCalled();
  });

  it.each([
    ["'GMT+1' zone", { start_tz: 'GMT+1' }],
    ['end without zone', { end_local: '2027-06-02T01:10' }],
    ["type 'boat'", { type: 'boat' }],
    ['a bad trip id', { trip_id: 'nope' }],
  ])('PATCH /trips/bookings/:id rejects %s with 400', async (_name, body) => {
    expect((await call('patch', `/trips/bookings/${ID}`).send(body)).status).toBe(400);
    expect(mockConnect).not.toHaveBeenCalled();
  });

  it('PATCH moving a confirmed booking to no trip is a 400, and nothing is updated', async () => {
    clientAnswers((sql) => (sql.includes('FOR UPDATE') ? { rows: [storedBooking()] } : null));
    const res = await call('patch', `/trips/bookings/${ID}`).send({ trip_id: null });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/trip/i);
    expect(mockClientQuery.mock.calls.some(([sql]) => /^\s*UPDATE/.test(sql))).toBe(false);
    expect(mockLogAudit).not.toHaveBeenCalled();
  });

  it('a zone PostgreSQL does not know answers 400 Unknown time zone, not 500', async () => {
    clientAnswers((sql) => {
      if (sql.includes('FROM trips')) return { rows: [{ id: TRIP_ID }] };
      if (sql.includes('INSERT INTO trip_bookings')) {
        throw Object.assign(new Error('time zone "Europe/Nowhere" not recognized'), { code: '22023' });
      }
      return null;
    });
    const res = await call('post', `/trips/${TRIP_ID}/bookings`).send(BOOKING);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Unknown time zone' });
  });
});

describe('failures never log trip data', () => {
  // A pg error's detail holds the whole failing row: title, reference, notes
  const pgError = () => Object.assign(
    new Error('new row for relation "trip_bookings" violates check constraint "trip_bookings_type_check"'),
    { code: '23514', constraint: 'trip_bookings_type_check', detail: 'Failing row contains (secret-title, SECRET-REF, secret notes)' },
  );

  it('neither the [trips] line nor the errorHandler line carries the pg detail', async () => {
    vi.stubEnv('NODE_ENV', 'production'); // errorHandler is silent under test
    const spies = ['error', 'warn', 'info'].map((level) => vi.spyOn(logger, level));
    try {
      clientAnswers((sql) => {
        if (sql.includes('FROM trips')) return { rows: [{ id: TRIP_ID }] };
        if (sql.includes('INSERT INTO trip_bookings')) throw pgError();
        return null;
      });
      const res = await call('post', `/trips/${TRIP_ID}/bookings`).send(BOOKING);
      expect(res.status).toBe(500);
      const text = loggedText(spies);
      expect(text).toContain('[trips] Request failed');
      expect(text).toContain('[errorHandler]');
      expect(text).toContain('23514');
      expect(text).toContain('trip_bookings_type_check');
      expect(text).not.toMatch(/secret|SECRET-REF|Failing row/);
    } finally {
      spies.forEach((spy) => spy.mockRestore());
      vi.unstubAllEnvs();
    }
  });
});

describe('ids', () => {
  it.each([
    ['get', '/trips/not-an-id'],
    ['patch', '/trips/not-an-id'],
    ['delete', '/trips/not-an-id'],
    ['post', '/trips/not-an-id/bookings'],
    ['patch', '/trips/bookings/not-an-id'],
    ['delete', '/trips/bookings/not-an-id'],
    ['post', '/trips/bookings/not-an-id/accept'],
  ])('%s %s returns 400 Invalid id', async (method, path) => {
    const res = await call(method, path).send(method === 'post' && path.endsWith('bookings') ? BOOKING : { name: 'x' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Invalid id' });
  });

  it.each([
    ['get', `/trips/${ID}`, undefined, 'Trip not found'],
    ['patch', `/trips/${ID}`, { name: 'x' }, 'Trip not found'],
    ['delete', `/trips/${ID}`, undefined, 'Trip not found'],
    ['post', `/trips/${ID}/bookings`, BOOKING, 'Trip not found'],
    ['patch', `/trips/bookings/${ID}`, { title: 'x' }, 'Booking not found'],
    ['delete', `/trips/bookings/${ID}`, undefined, 'Booking not found'],
    ['post', `/trips/bookings/${ID}/accept`, undefined, 'Booking not found'],
  ])('%s %s returns 404 for an unknown id', async (method, path, body, error) => {
    const res = await call(method, path).send(body);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error });
  });
});

describe('accepting', () => {
  it('409 when the booking is already confirmed', async () => {
    clientAnswers((sql) => (sql.includes('FOR UPDATE') ? { rows: [{ status: 'confirmed', trip_id: TRIP_ID, type: 'stay' }] } : null));
    const res = await call('post', `/trips/bookings/${ID}/accept`);
    expect(res.status).toBe(409);
  });

  it('409 Add it to a trip first when the draft has no trip', async () => {
    clientAnswers((sql) => (sql.includes('FOR UPDATE') ? { rows: [{ status: 'draft', trip_id: null, type: 'stay' }] } : null));
    const res = await call('post', `/trips/bookings/${ID}/accept`);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'Add it to a trip first' });
  });
});

describe('reads are never cached', () => {
  it('GET /trips', async () => {
    const res = await call('get', '/trips');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ trips: [], drafts: [] });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('GET /trips/:id', async () => {
    const res = await call('get', `/trips/${ID}`);
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

describe('audit', () => {
  const tripRow = { id: TRIP_ID, name: 'New York', start_date: '2027-06-01', end_date: '2027-06-10', note: null };

  // Each audit call: the right action and entity, and details with at most the booking type
  function expectAudit(action, entityType, entityId, details) {
    expect(mockLogAudit).toHaveBeenCalledWith(expect.anything(), action, entityType, entityId, details);
    for (const call of mockLogAudit.mock.calls) {
      const detail = call[4] ?? {};
      for (const key of ['title', 'name', 'reference', 'notes', 'note', 'address']) expect(detail).not.toHaveProperty(key);
      expect(Object.keys(detail).every((k) => k === 'type')).toBe(true);
    }
  }

  it('trips.trip.create', async () => {
    clientAnswers((sql) => {
      if (sql.includes('INSERT INTO trips')) return { rows: [{ id: TRIP_ID }] };
      if (sql.includes('FROM trips')) return { rows: [tripRow] };
      return null;
    });
    const res = await call('post', '/trips').send(TRIP);
    expect(res.status).toBe(201);
    expectAudit('trips.trip.create', 'trip', TRIP_ID, null);
  });

  it('trips.trip.update', async () => {
    clientAnswers((sql) => (sql.includes('FROM trips') ? { rows: [tripRow] } : null));
    const res = await call('patch', `/trips/${TRIP_ID}`).send({ name: 'NYC' });
    expect(res.status).toBe(200);
    expectAudit('trips.trip.update', 'trip', TRIP_ID, null);
  });

  it('trips.trip.delete', async () => {
    clientAnswers((sql) => (sql.includes('DELETE FROM trips') ? { rows: [{ bookings: 2 }] } : null));
    const res = await call('delete', `/trips/${TRIP_ID}`);
    expect(res.body).toEqual({ deleted: true, bookings: 2 });
    expectAudit('trips.trip.delete', 'trip', TRIP_ID, null);
  });

  it('trips.booking.create', async () => {
    clientAnswers((sql) => {
      if (sql.includes('INSERT INTO trip_bookings')) return { rows: [{ id: ID }] };
      if (sql.includes('FROM trip_bookings')) return { rows: [storedBooking()] };
      if (sql.includes('FROM trips')) return { rows: [{ id: TRIP_ID }] };
      return null;
    });
    const res = await call('post', `/trips/${TRIP_ID}/bookings`).send(BOOKING);
    expect(res.status).toBe(201);
    expectAudit('trips.booking.create', 'trip_booking', ID, { type: 'flight' });
  });

  it('trips.booking.update', async () => {
    clientAnswers((sql) => {
      if (/^\s*UPDATE trip_bookings/.test(sql)) return { rows: [{ id: ID }] };
      if (sql.includes('FROM trip_bookings')) return { rows: [storedBooking()] };
      return null;
    });
    const res = await call('patch', `/trips/bookings/${ID}`).send({ title: 'BA 117', notes: 'aisle' });
    expect(res.status).toBe(200);
    expectAudit('trips.booking.update', 'trip_booking', ID, { type: 'flight' });
  });

  it('trips.booking.update after Looks right: the usual audit, and only a count of cleared flags logged', async () => {
    const flags = [{ field: 'start_tz', reason: 'zone-fallback' }, { field: 'title', reason: 'title-subject' }];
    clientAnswers((sql) => {
      if (/^\s*UPDATE trip_bookings/.test(sql)) return { rows: [{ id: ID }] };
      if (sql.includes('FROM trip_bookings')) return { rows: [storedBooking({ status: 'draft', source: 'email', review_flags: flags })] };
      return null;
    });
    const info = vi.spyOn(logger, 'info');
    const res = await call('patch', `/trips/bookings/${ID}`).send({ clear_flags: ['start_tz'] });
    expect(res.status).toBe(200);
    expectAudit('trips.booking.update', 'trip_booking', ID, { type: 'flight' });
    const update = mockClientQuery.mock.calls.find(([sql]) => /^\s*UPDATE trip_bookings/.test(sql));
    expect(JSON.parse(update[1][20])).toEqual([{ field: 'title', reason: 'title-subject' }]);
    const line = info.mock.calls.map((c) => c[1]).find((m) => String(m).startsWith('[trips] updated'));
    expect(line).toBe(`[trips] updated — trip=${TRIP_ID} booking=${ID} type=flight flags_cleared=1`);
    expect(loggedText([info])).not.toMatch(/zone-fallback|title-subject/);
    info.mockRestore();
  });

  it('trips.booking.delete', async () => {
    mockQuery.mockResolvedValue({ rows: [{ type: 'stay' }] });
    const res = await call('delete', `/trips/bookings/${ID}`);
    expect(res.body).toEqual({ deleted: true });
    expectAudit('trips.booking.delete', 'trip_booking', ID, { type: 'stay' });
  });

  it('trips.booking.accept', async () => {
    clientAnswers((sql) => {
      if (sql.includes('FOR UPDATE')) return { rows: [{ status: 'draft', trip_id: TRIP_ID, type: 'stay' }] };
      if (sql.includes('FROM trip_bookings')) return { rows: [storedBooking({ type: 'stay' })] };
      return null;
    });
    const res = await call('post', `/trips/bookings/${ID}/accept`);
    expect(res.status).toBe(200);
    expectAudit('trips.booking.accept', 'trip_booking', ID, { type: 'stay' });
  });
});
