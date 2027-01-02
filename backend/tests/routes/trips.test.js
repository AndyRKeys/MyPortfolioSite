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

const SEG_ID = '33333333-4444-4555-8666-777777777777';
const SEG2_ID = '44444444-5555-4666-8777-888888888888';
const FLIGHT_SEGMENT = {
  kind: 'flight', start_date: '2027-06-01', start_time: '22:00', start_tz: 'Europe/London',
  end_date: '2027-06-02', end_time: '01:10', end_tz: 'America/New_York',
};
const BOOKING = { type: 'flight', title: 'LHR to JFK', reference: 'ABC123', notes: 'window seat', segments: [FLIGHT_SEGMENT] };
const TRIP = { name: 'New York', start_date: '2027-06-01', end_date: '2027-06-10' };

// A stored segment row, as lockBooking and the reads return it
const storedSegment = (over = {}) => ({
  id: SEG_ID, booking_id: ID, position: 0, ...FLIGHT_SEGMENT,
  start_place_name: null, start_address: null, start_city: null, start_country: null, start_lat: null, start_lng: null,
  end_place_name: null, end_address: null, end_city: null, end_country: null, end_lat: null, end_lng: null,
  details: {}, review_flags: null, ...over,
});

// A stored booking row with its segments, as lockBooking and the reads return it
const storedBooking = (over = {}) => ({
  id: ID, trip_id: TRIP_ID, type: 'flight', status: 'confirmed', title: 'LHR to JFK', provider: null, reference: 'ABC123',
  notes: 'window seat', days: null, review_flags: null, source: 'manual', source_message_id: null,
  segments: [storedSegment()], ...over,
});

// The transaction client answers each statement by its text
function clientAnswers(answer) {
  mockClientQuery.mockImplementation(async (sql) => answer(String(sql)) ?? { rows: [] });
}

// Answers the booking routes' statements for `booking`; `first` may answer one first
function bookingAnswers(booking = storedBooking(), first = () => null) {
  clientAnswers((sql) => {
    const own = first(sql);
    if (own) return own;
    if (sql.includes('INSERT INTO trip_bookings')) return { rows: [{ id: ID }] };
    if (sql.includes('INSERT INTO trip_segments')) return { rows: [{ id: SEG_ID }] };
    if (/^\s*UPDATE trip_segments s/.test(sql)) return { rows: [{ id: SEG_ID }] };
    if (/^\s*UPDATE trip_bookings/.test(sql)) return { rows: [{ id: ID }] };
    // the reads' segment query, then lockBooking's
    if (sql.includes('ANY($1::uuid[])')) return { rows: booking.segments };
    if (/FROM trip_segments s WHERE s\.booking_id = \$1 ORDER BY/.test(sql)) return { rows: booking.segments };
    if (sql.includes('FROM trip_bookings')) return { rows: [booking] };
    if (sql.includes('FROM trips')) return { rows: [{ id: TRIP_ID }] };
    return null;
  });
}
const updates = (table) => mockClientQuery.mock.calls.filter(([sql]) => new RegExp(`^\\s*UPDATE ${table}`).test(sql));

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
    ['post', `/trips/bookings/${ID}/shift`],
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
    ["a segment's 'GMT+1' zone", { ...BOOKING, segments: [{ ...FLIGHT_SEGMENT, start_tz: 'GMT+1' }] }],
    ['a segment end without zone', { ...BOOKING, segments: [{ ...FLIGHT_SEGMENT, end_tz: undefined }] }],
    ['201-character title', { ...BOOKING, title: 'a'.repeat(201) }],
    ["type 'boat'", { ...BOOKING, type: 'boat' }],
    ["kind 'tour' on a segment", { ...BOOKING, segments: [{ ...FLIGHT_SEGMENT, kind: 'tour' }] }],
    ['no segments', { ...BOOKING, segments: undefined }],
    ['an empty segment list', { ...BOOKING, segments: [] }],
    ['61 segments', { ...BOOKING, segments: Array(61).fill(FLIGHT_SEGMENT) }],
  ])('POST /trips/:id/bookings rejects %s with 400 and saves nothing', async (_name, body) => {
    const res = await call('post', `/trips/${TRIP_ID}/bookings`).send(body);
    expect(res.status).toBe(400);
    expect(mockConnect).not.toHaveBeenCalled();
  });

  it.each([
    ["a segment's 'GMT+1' zone", { segments: [{ ...FLIGHT_SEGMENT, start_tz: 'GMT+1' }] }],
    ['a segment end without zone', { segments: [{ ...FLIGHT_SEGMENT, end_tz: undefined }] }],
    ['an empty segment list', { segments: [] }],
    ['a segment id twice', { segments: [{ ...FLIGHT_SEGMENT, id: SEG_ID }, { ...FLIGHT_SEGMENT, id: SEG_ID }] }],
    ['a bad segment id', { segments: [{ ...FLIGHT_SEGMENT, id: 'nope' }] }],
    ['a clear_flags item for no field', { clear_flags: [`${SEG_ID}:colour`] }],
    ["type 'boat'", { type: 'boat' }],
    ['a bad trip id', { trip_id: 'nope' }],
  ])('PATCH /trips/bookings/:id rejects %s with 400', async (_name, body) => {
    expect((await call('patch', `/trips/bookings/${ID}`).send(body)).status).toBe(400);
    expect(mockConnect).not.toHaveBeenCalled();
  });

  it('PATCH moving a confirmed booking to no trip is a 400, and nothing is updated', async () => {
    bookingAnswers();
    const res = await call('patch', `/trips/bookings/${ID}`).send({ trip_id: null });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/trip/i);
    expect(mockClientQuery.mock.calls.some(([sql]) => /^\s*UPDATE/.test(sql))).toBe(false);
    expect(mockLogAudit).not.toHaveBeenCalled();
  });

  it('a zone PostgreSQL does not know answers 400 Unknown time zone, not 500', async () => {
    bookingAnswers(storedBooking(), (sql) => {
      if (sql.includes('INSERT INTO trip_segments')) {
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
      bookingAnswers(storedBooking(), (sql) => {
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
    ['post', '/trips/bookings/not-an-id/shift'],
  ])('%s %s returns 400 Invalid id', async (method, path) => {
    const body = path.endsWith('bookings') ? BOOKING : path.endsWith('shift') ? { days: 1 } : { name: 'x' };
    const res = await call(method, path).send(body);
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
    ['post', `/trips/bookings/${ID}/shift`, { days: 1 }, 'Booking not found'],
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

  // #759: the list's two added fields reach the page as the query gives them
  it('GET /trips passes type_counts and next_segment through unchanged', async () => {
    const typeCounts = { flight: 2, transport: 1, stay: 1, car: 0, activity: 0, tour: 0, other: 0 };
    const nextSegment = {
      booking_id: ID, booking_type: 'flight', booking_title: 'LHR to JFK', kind: 'flight',
      start_date: '2027-06-01', start_time: '22:00', start_tz: 'Europe/London',
      end_date: '2027-06-02', end_time: '01:10', end_tz: 'America/New_York',
      start_place_name: 'Heathrow', start_utc: '2027-06-01T21:00:00Z',
    };
    const row = { id: TRIP_ID, ...TRIP, note: null, booking_count: 4, draft_count: 0, type_counts: typeCounts, next_segment: nextSegment };
    mockQuery.mockImplementation(async (sql) => (String(sql).includes('FROM trips t') ? { rows: [row] } : { rows: [] }));
    const res = await call('get', '/trips');
    expect(res.status).toBe(200);
    expect(res.body.trips).toEqual([row]);
  });

  it('GET /trips/:id', async () => {
    const res = await call('get', `/trips/${ID}`);
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

describe('shift dates', () => {
  it.each([
    ['days: 0', { days: 0 }],
    ['days: 367', { days: 367 }],
    ['days: 1.5', { days: 1.5 }],
    ['no days', {}],
  ])('rejects %s with 400 and changes nothing', async (_name, body) => {
    const res = await call('post', `/trips/bookings/${ID}/shift`).send(body);
    expect(res.status).toBe(400);
    expect(mockConnect).not.toHaveBeenCalled();
  });

  // tripsRateLimit runs before authenticate, so requests without a login count
  it('answers 429 over the limit before the login is checked', async () => {
    mockQuery.mockImplementation(async (sql) => (/rate_limits/.test(String(sql))
      ? { rows: [{ count: 301, window_start: new Date() }] } : { rows: [] }));
    const res = await request(app).post(`/trips/bookings/${ID}/shift`).send({ days: 1 });
    expect(res.status).toBe(429);
    expect(mockConnect).not.toHaveBeenCalled();
  });

  it('a refused shift (an end before its start) is a 400 and nothing is audited', async () => {
    bookingAnswers(storedBooking(), (sql) => (/NOT \(/.test(sql) && sql.includes('SELECT 1 FROM trip_segments') ? { rows: [{ '?column?': 1 }] } : null));
    const res = await call('post', `/trips/bookings/${ID}/shift`).send({ days: 1 });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "The end can't be before the start" });
    expect(mockLogAudit).not.toHaveBeenCalled();
  });
});

describe('audit', () => {
  const tripRow = { id: TRIP_ID, name: 'New York', start_date: '2027-06-01', end_date: '2027-06-10', note: null };

  // Each audit call: the right action and entity, and details with at most the booking type and counts
  function expectAudit(action, entityType, entityId, details) {
    expect(mockLogAudit).toHaveBeenCalledWith(expect.anything(), action, entityType, entityId, details);
    for (const call of mockLogAudit.mock.calls) {
      const detail = call[4] ?? {};
      for (const key of ['title', 'name', 'reference', 'notes', 'note', 'address']) expect(detail).not.toHaveProperty(key);
      expect(Object.keys(detail).every((k) => ['type', 'segments', 'days'].includes(k))).toBe(true);
    }
  }
  const infoLine = (info, prefix) => info.mock.calls.map((c) => c[1]).find((m) => String(m).startsWith(prefix));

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

  it('trips.booking.create: the type and segment count, logged with ids only', async () => {
    const twoLegs = storedBooking({ segments: [storedSegment(), storedSegment({ id: SEG2_ID, position: 1 })] });
    bookingAnswers(twoLegs);
    const info = vi.spyOn(logger, 'info');
    const res = await call('post', `/trips/${TRIP_ID}/bookings`).send({ ...BOOKING, segments: [FLIGHT_SEGMENT, FLIGHT_SEGMENT] });
    expect(res.status).toBe(201);
    expect(res.body.segments).toHaveLength(2);
    expect(mockClientQuery.mock.calls.filter(([sql]) => sql.includes('INSERT INTO trip_segments'))).toHaveLength(2);
    expectAudit('trips.booking.create', 'trip_booking', ID, { type: 'flight', segments: 2 });
    expect(infoLine(info, '[trips] created — trip=' + TRIP_ID))
      .toBe(`[trips] created — trip=${TRIP_ID} booking=${ID} type=flight segments=2`);
    expect(loggedText([info])).not.toMatch(/LHR to JFK|ABC123|window seat/);
    info.mockRestore();
  });

  it('trips.booking.update', async () => {
    bookingAnswers();
    const res = await call('patch', `/trips/bookings/${ID}`).send({ title: 'BA 117', notes: 'aisle' });
    expect(res.status).toBe(200);
    expectAudit('trips.booking.update', 'trip_booking', ID, { type: 'flight', segments: 1 });
    // no segment list: the segments are left alone
    expect(updates('trip_segments')).toHaveLength(0);
    expect(mockClientQuery.mock.calls.some(([sql]) => /INSERT INTO trip_segments|DELETE FROM trip_segments/.test(sql))).toBe(false);
  });

  it('trips.booking.update with a segment list replaces it: the kept one updated, a new one inserted', async () => {
    bookingAnswers();
    const res = await call('patch', `/trips/bookings/${ID}`)
      .send({ segments: [{ ...FLIGHT_SEGMENT, id: SEG_ID.toUpperCase(), start_time: '21:00' }, FLIGHT_SEGMENT] });
    expect(res.status).toBe(200);
    expect(updates('trip_segments s')).toHaveLength(1);
    expect(mockClientQuery.mock.calls.filter(([sql]) => sql.includes('INSERT INTO trip_segments'))).toHaveLength(1);
  });

  it('trips.booking.update with a foreign segment id is a 400, rolled back, not audited', async () => {
    bookingAnswers();
    const res = await call('patch', `/trips/bookings/${ID}`).send({ title: 'x', segments: [{ ...FLIGHT_SEGMENT, id: SEG2_ID }] });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Segment not found on this booking' });
    expect(mockClientQuery.mock.calls.map(([sql]) => sql)).toContain('ROLLBACK');
    expect(mockLogAudit).not.toHaveBeenCalled();
  });

  it('trips.booking.update after Looks right: the usual audit, and only a count of cleared flags logged', async () => {
    const draft = storedBooking({
      status: 'draft', source: 'email',
      review_flags: [{ field: 'title', reason: 'title-subject' }, { field: 'reference', reason: 'dropped' }],
      segments: [storedSegment({ review_flags: [{ field: 'start_tz', reason: 'zone-fallback' }, { field: 'start_date', reason: 'date-check' }] })],
    });
    bookingAnswers(draft);
    const info = vi.spyOn(logger, 'info');
    const res = await call('patch', `/trips/bookings/${ID}`).send({ clear_flags: ['title', `${SEG_ID.toUpperCase()}:start_tz`] });
    expect(res.status).toBe(200);
    expectAudit('trips.booking.update', 'trip_booking', ID, { type: 'flight', segments: 1 });
    const [booking] = updates('trip_bookings');
    expect(JSON.parse(booking[1][8])).toEqual([{ field: 'reference', reason: 'dropped' }]);
    const [segment] = updates('trip_segments');
    expect(segment[1]).toEqual([SEG_ID, JSON.stringify([{ field: 'start_date', reason: 'date-check' }])]);
    expect(infoLine(info, '[trips] updated'))
      .toBe(`[trips] updated — trip=${TRIP_ID} booking=${ID} type=flight segments=1 flags_cleared=2`);
    expect(loggedText([info])).not.toMatch(/zone-fallback|title-subject|date-check/);
    info.mockRestore();
  });

  it('trips.booking.shift: the day count, logged with the id only', async () => {
    bookingAnswers();
    const info = vi.spyOn(logger, 'info');
    const res = await call('post', `/trips/bookings/${ID}/shift`).send({ days: 3 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: ID, segments: [{ id: SEG_ID }] });
    expect(updates('trip_segments')[0][1]).toEqual([ID, 3]);
    expectAudit('trips.booking.shift', 'trip_booking', ID, { days: 3 });
    expect(infoLine(info, '[trips] shifted')).toBe(`[trips] shifted — booking=${ID} days=3`);
    info.mockRestore();
  });

  it('trips.booking.delete', async () => {
    mockQuery.mockResolvedValue({ rows: [{ type: 'stay' }] });
    const res = await call('delete', `/trips/bookings/${ID}`);
    expect(res.body).toEqual({ deleted: true });
    expectAudit('trips.booking.delete', 'trip_booking', ID, { type: 'stay' });
  });

  it('trips.booking.accept clears the booking\'s flags and every segment\'s', async () => {
    clientAnswers((sql) => {
      if (sql.includes('FOR UPDATE')) return { rows: [{ status: 'draft', trip_id: TRIP_ID, type: 'stay' }] };
      if (sql.includes('ANY($1::uuid[])')) return { rows: [storedSegment({ kind: 'stay' })] };
      if (sql.includes('FROM trip_bookings')) return { rows: [storedBooking({ type: 'stay' })] };
      return null;
    });
    const res = await call('post', `/trips/bookings/${ID}/accept`);
    expect(res.status).toBe(200);
    expect(updates('trip_bookings')[0][0]).toMatch(/review_flags = NULL/);
    expect(updates('trip_segments')).toHaveLength(1);
    expect(updates('trip_segments')[0][0]).toMatch(/review_flags = NULL[\s\S]*WHERE booking_id = \$1/);
    expect(updates('trip_segments')[0][1]).toEqual([ID]);
    expectAudit('trips.booking.accept', 'trip_booking', ID, { type: 'stay' });
  });
});
