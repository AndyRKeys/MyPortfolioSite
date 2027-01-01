/**
 * Trip reminders on real PostgreSQL (#731, per segment since #768), with a fake
 * sender (no push leaves the machine) and every "now" passed in.
 *
 *   trip-booking  lead time before each timed segment of a confirmed booking on
 *                 a trip (flights tripFlightLeadMin, others tripOtherLeadMin);
 *                 never after start, never a date-only segment or a tour's stay
 *   trip-checkin  per timed flight segment, when check-in opens:
 *                 details.checkin_opens in the departure zone, else
 *                 tripCheckinLeadMin before departure
 *   trips line    in the morning summary, or its own trip-summary push when the
 *                 summary is off
 *   trip-upcoming at the summary time, tripUpcomingDays before a trip starts
 *
 * item_id is the segment id; for_date is the UTC date of the moment the
 * reminder is for, so a segment moved to another day is reminded again. Switches are saved explicitly
 * (Vitest runs with DEPLOY_ENV=dev, where they default off).
 */
import { describe, it, expect, beforeEach, vi, afterAll } from 'vitest';
import { pool, resetWorkspace, createTask } from './helpers.js';
import { savePushSettings, PUSH_SETTINGS_KEYS } from '../../utils/pushSettings.js';
import { sendDueTripReminders, tripsSummaryLine, claimUpcomingTrips } from '../../utils/tripReminders.js';
import { sendMorningSummaryIfDue } from '../../utils/reminders.js';

const ENV = { DEPLOY_ENV: 'prod' };
const TRIPS_ON = {
  tripBookings: true, tripCheckin: false, tripUpcoming: false, tripSummary: false,
  tripFlightLeadMin: 180, tripOtherLeadMin: 60, tripCheckinLeadMin: 1440, tripUpcomingDays: 3,
  morningSummary: true, summaryTime: '07:30', taskReminders: false, routineEvents: false, overdueEvents: false,
};

let send;
const utc = (iso) => new Date(iso);
const minus = (iso, min) => new Date(Date.parse(iso) - min * 60000);
const tick = (now, extra = {}) => sendDueTripReminders(now, { db: pool, env: ENV, send, zone: 'Europe/London', ...extra });
const summary = (now, zone = 'Europe/London') => sendMorningSummaryIfDue(now, { db: pool, env: ENV, send, zone });
const pushed = () => send.mock.calls.map((c) => c[0]);
const sends = async () => (await pool.query(
  `SELECT kind, item_id, to_char(for_date, 'YYYY-MM-DD') AS for_date, state FROM notification_sends ORDER BY created_at, kind`)).rows;

async function addTrip({ name = 'Lisbon', start = '2027-06-09', end = '2027-06-20' } = {}) {
  const { rows } = await pool.query(
    'INSERT INTO trips (name, start_date, end_date) VALUES ($1, $2, $3) RETURNING id', [name, start, end]);
  return rows[0].id;
}

// A segment's start: '2027-06-10 14:05' (timed) or '2027-06-10' (date only)
const dateOf = (local) => local.slice(0, 10);
const timeOf = (local) => (local.length > 10 ? local.slice(11, 16) : null);

/**
 * A booking with its segments: { bookingId, segmentIds }. Each segment
 * { kind, start, tz, end, endTz, place, city, details }.
 */
async function addSegments(tripId, { type, status = 'confirmed', title, days = null, segments }) {
  const { rows } = await pool.query(
    `INSERT INTO trip_bookings (trip_id, type, status, title, reference, notes, days)
     VALUES ($1, $2, $3, $4, 'REF999', 'Door code 4321', $5::jsonb) RETURNING id`,
    [tripId, type, status, title, days && JSON.stringify(days)]);
  const bookingId = rows[0].id;
  const segmentIds = [];
  for (const [i, s] of segments.entries()) {
    const { rows: [seg] } = await pool.query(
      `INSERT INTO trip_segments (booking_id, position, kind, start_date, start_time, start_tz, end_date, end_time, end_tz,
                                  start_place_name, start_city, start_address, details)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, '1 Secret Road', $12) RETURNING id`,
      [bookingId, i, s.kind, dateOf(s.start), timeOf(s.start), s.tz ?? 'Europe/London',
        s.end ? dateOf(s.end) : null, s.end ? timeOf(s.end) : null, s.end ? (s.endTz ?? s.tz ?? 'Europe/London') : null,
        s.place ?? null, s.city ?? null, JSON.stringify(s.details ?? {})]);
    segmentIds.push(seg.id);
  }
  return { bookingId, segmentIds };
}

// A one-segment booking (its kind the booking type); returns the segment id
async function addBooking(tripId, {
  type = 'flight', status = 'confirmed', title = 'Flight BA123', startLocal, startTz = 'Europe/London', place = 'Gatwick', details = {},
} = {}) {
  const { segmentIds } = await addSegments(tripId, {
    type, status, title, segments: [{ kind: type, start: startLocal, tz: startTz, place, details }],
  });
  return segmentIds[0];
}

const bookingOf = async (segmentId) => (await pool.query('SELECT booking_id FROM trip_segments WHERE id = $1', [segmentId])).rows[0].booking_id;
const setStatus = async (segmentId, status) => pool.query(
  'UPDATE trip_bookings SET status = $2 WHERE id = $1', [await bookingOf(segmentId), status]);

beforeEach(async () => {
  await resetWorkspace();
  await pool.query('TRUNCATE trips, trip_bookings, trip_segments, notification_sends CASCADE');
  await pool.query('DELETE FROM app_settings WHERE key = ANY($1)', [Object.values(PUSH_SETTINGS_KEYS)]);
  await savePushSettings(TRIPS_ON);
  send = vi.fn(async () => ({ status: 'sent' }));
});

afterAll(() => pool.end());

// June: London is BST (UTC+1). 10 June 14:05 London = 13:05Z.
const T = '2027-06-10T13:05:00Z';

describe('trip-booking', () => {
  it('a flight: one push at T−180 min, nothing at T−181, nothing at T+1', async () => {
    const trip = await addTrip();
    const id = await addBooking(trip, { startLocal: '2027-06-10 14:05', details: { flight_number: 'BA123' } });
    expect(await tick(minus(T, 181))).toMatchObject({ due: 0, sent: 0 });
    expect(await tick(minus(T, 180))).toMatchObject({ due: 1, sent: 1, failed: 0, skipped: 0 });
    expect(pushed()).toEqual([{
      title: 'Flight BA123', body: 'Gatwick 14:05', url: `/admin/trip.html?id=${trip}`, tag: `trip-booking-${id}`, kind: 'trip-booking',
    }]);
    expect(await sends()).toEqual([{ kind: 'trip-booking', item_id: id, for_date: '2027-06-10', state: 'sent' }]);
    await tick(minus(T, 179));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('never after start: a booking first seen after it started is not sent', async () => {
    const trip = await addTrip();
    await addBooking(trip, { startLocal: '2027-06-10 14:05' });
    expect(await tick(minus(T, -1))).toMatchObject({ due: 0, sent: 0 });
    expect(await tick(utc(T))).toMatchObject({ due: 0, sent: 0 });
    expect(send).not.toHaveBeenCalled();
  });

  it('a custom flight lead time: tripFlightLeadMin = 120 sends at T−120', async () => {
    await savePushSettings({ tripFlightLeadMin: 120 });
    const trip = await addTrip();
    await addBooking(trip, { startLocal: '2027-06-10 14:05' });
    expect(await tick(minus(T, 180))).toMatchObject({ sent: 0 });
    expect(await tick(minus(T, 121))).toMatchObject({ sent: 0 });
    expect(await tick(minus(T, 120))).toMatchObject({ sent: 1 });
  });

  it('a train uses the other lead time (60)', async () => {
    const trip = await addTrip();
    await addBooking(trip, { type: 'transport', title: 'Train to Porto', place: 'Santa Apolónia', startLocal: '2027-06-10 14:05' });
    expect(await tick(minus(T, 61))).toMatchObject({ sent: 0 });
    expect(await tick(minus(T, 60))).toMatchObject({ sent: 1 });
    expect(pushed()[0]).toMatchObject({ title: 'Train to Porto', body: 'Santa Apolónia 14:05' });
  });

  it('a draft, or a booking not on a trip, never sends', async () => {
    const trip = await addTrip();
    await addBooking(trip, { status: 'draft', startLocal: '2027-06-10 14:05' });
    await addBooking(null, { status: 'draft', startLocal: '2027-06-10 14:05' });
    await addBooking(null, { startLocal: '2027-06-10 14:05' });
    expect(await tick(minus(T, 60))).toMatchObject({ due: 0, sent: 0 });
    expect(send).not.toHaveBeenCalled();
    expect(await sends()).toEqual([]);
  });

  it('two ticks at the same minute send once', async () => {
    const trip = await addTrip();
    await addBooking(trip, { startLocal: '2027-06-10 14:05' });
    await Promise.all([tick(minus(T, 180)), tick(minus(T, 180))]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a missed tick: T−180 never ran, T−30 sends late', async () => {
    const trip = await addTrip();
    await addBooking(trip, { startLocal: '2027-06-10 14:05' });
    expect(await tick(minus(T, 30))).toMatchObject({ sent: 1 });
  });

  it('moved to the next day after sending: reminded again', async () => {
    const trip = await addTrip();
    const id = await addBooking(trip, { startLocal: '2027-06-10 14:05' });
    await tick(minus(T, 180));
    await pool.query(`UPDATE trip_segments SET start_date = '2027-06-11' WHERE id = $1`, [id]);
    expect(await tick(minus('2027-06-11T13:05:00Z', 180))).toMatchObject({ sent: 1 });
    expect((await sends()).map((r) => r.for_date)).toEqual(['2027-06-10', '2027-06-11']);
  });

  it('across the clock change: 28 March 2027 09:00 London (BST) fires at 05:00Z with the 3 h lead', async () => {
    const trip = await addTrip({ start: '2027-03-28', end: '2027-04-02' });
    await addBooking(trip, { startLocal: '2027-03-28 09:00' });
    expect(await tick(utc('2027-03-28T04:59:00Z'))).toMatchObject({ sent: 0 });
    expect(await tick(utc('2027-03-28T05:00:00Z'))).toMatchObject({ sent: 1 });
  });

  it('switch off: nothing claimed, nothing sent', async () => {
    await savePushSettings({ tripBookings: false });
    const trip = await addTrip();
    await addBooking(trip, { startLocal: '2027-06-10 14:05' });
    expect(await tick(minus(T, 60))).toMatchObject({ due: 0, sent: 0, failed: 0, skipped: 0 });
    expect(send).not.toHaveBeenCalled();
    expect(await sends()).toEqual([]);
  });

  it('a sender that throws is a failure, retried next tick; never a throw', async () => {
    const trip = await addTrip();
    await addBooking(trip, { startLocal: '2027-06-10 14:05' });
    send.mockRejectedValueOnce(new Error('boom'));
    expect(await tick(minus(T, 180))).toMatchObject({ failed: 1 });
    expect(await tick(minus(T, 179))).toMatchObject({ sent: 1 });
  });

  it('nowhere to send: skipped, never retried', async () => {
    const trip = await addTrip();
    await addBooking(trip, { startLocal: '2027-06-10 14:05' });
    send.mockResolvedValue({ status: 'skipped', reason: 'no-devices' });
    expect(await tick(minus(T, 180))).toMatchObject({ skipped: 1 });
    expect(await tick(minus(T, 179))).toMatchObject({ due: 0 });
  });

  // ── Edits after a claim (review focus 2)

  it('deleted while its push is going out: the send finishes, nothing more, never a throw', async () => {
    const trip = await addTrip();
    const id = await addBooking(trip, { startLocal: '2027-06-10 14:05' });
    const booking = await bookingOf(id);
    send.mockImplementationOnce(async () => {
      await pool.query('DELETE FROM trip_bookings WHERE id = $1', [booking]);
      return { status: 'sent' };
    });
    expect(await tick(minus(T, 180))).toMatchObject({ due: 1, sent: 1 });
    expect(await tick(minus(T, 179))).toMatchObject({ due: 0, sent: 0, failed: 0 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('deleted after its reminder went: later ticks send nothing and never throw', async () => {
    const trip = await addTrip();
    const id = await addBooking(trip, { startLocal: '2027-06-10 14:05' });
    await tick(minus(T, 180));
    await pool.query('DELETE FROM trip_bookings WHERE id = $1', [await bookingOf(id)]);
    const out = await tick(minus(T, 60));
    expect(out).toMatchObject({ due: 0, sent: 0, failed: 0 });
    expect(out.error).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('changed to draft after a failed claim: the retry never goes', async () => {
    const trip = await addTrip();
    const id = await addBooking(trip, { startLocal: '2027-06-10 14:05' });
    send.mockRejectedValueOnce(new Error('boom'));
    expect(await tick(minus(T, 180))).toMatchObject({ failed: 1 });
    await setStatus(id, 'draft');
    expect(await tick(minus(T, 179))).toMatchObject({ due: 0, sent: 0 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('changed to draft after sending, then moved a day: no further send', async () => {
    const trip = await addTrip();
    const id = await addBooking(trip, { startLocal: '2027-06-10 14:05' });
    await tick(minus(T, 180));
    await setStatus(id, 'draft');
    await pool.query(`UPDATE trip_segments SET start_date = '2027-06-11' WHERE id = $1`, [id]);
    expect(await tick(minus('2027-06-11T13:05:00Z', 180))).toMatchObject({ due: 0, sent: 0 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('edited to a later time the same UTC day after sending: not sent again', async () => {
    const trip = await addTrip();
    const id = await addBooking(trip, { startLocal: '2027-06-10 14:05' });
    await tick(minus(T, 180));
    await pool.query(`UPDATE trip_segments SET start_time = '18:30' WHERE id = $1`, [id]);
    await pool.query(`UPDATE trip_bookings SET title = 'Flight BA125' WHERE id = $1`, [await bookingOf(id)]);
    expect(await tick(minus('2027-06-10T17:30:00Z', 180))).toMatchObject({ due: 0, sent: 0 });
    expect(await tick(minus('2027-06-10T17:30:00Z', 10))).toMatchObject({ due: 0, sent: 0 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('moved earlier into the lead window: exactly one push straight away, not two', async () => {
    const trip = await addTrip();
    const id = await addBooking(trip, { startLocal: '2027-06-10 20:00' });   // 19:00Z: not due at 12:00Z
    expect(await tick(utc('2027-06-10T12:00:00Z'))).toMatchObject({ due: 0 });
    await pool.query(`UPDATE trip_segments SET start_time = '14:05' WHERE id = $1`, [id]);
    expect(await tick(utc('2027-06-10T12:01:00Z'))).toMatchObject({ due: 1, sent: 1 });
    expect(await tick(utc('2027-06-10T12:02:00Z'))).toMatchObject({ due: 0 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(await sends()).toEqual([{ kind: 'trip-booking', item_id: id, for_date: '2027-06-10', state: 'sent' }]);
  });

  it('the payload never carries the reference, address or notes', async () => {
    const trip = await addTrip();
    await addBooking(trip, { startLocal: '2027-06-10 14:05' });
    await tick(minus(T, 180));
    const text = JSON.stringify(pushed());
    for (const s of ['REF999', 'Secret Road', '4321']) expect(text).not.toContain(s);
  });
});

// ── Segments (#768)

describe('trip-booking per segment', () => {
  it('a return flight: each timed segment reminds once at its lead, claimed on the segment id', async () => {
    const trip = await addTrip();
    const { bookingId, segmentIds: [out, back] } = await addSegments(trip, {
      type: 'flight', title: 'Flight to Lisbon',
      segments: [
        { kind: 'flight', start: '2027-06-10 14:05', place: 'Gatwick', details: { departure_airport: 'LGW', arrival_airport: 'LIS' } },
        { kind: 'flight', start: '2027-06-17 19:00', tz: 'Europe/Lisbon', place: 'Lisbon', details: { departure_airport: 'LIS', arrival_airport: 'LGW' } },
      ],
    });
    expect(await tick(minus(T, 180))).toMatchObject({ due: 1, sent: 1 });
    await tick(minus(T, 179));
    // 17 June 19:00 Lisbon (WEST) = 18:00Z
    expect(await tick(minus('2027-06-17T18:00:00Z', 181))).toMatchObject({ due: 0 });
    expect(await tick(minus('2027-06-17T18:00:00Z', 180))).toMatchObject({ due: 1, sent: 1 });
    expect(pushed()).toEqual([
      { title: 'Flight to Lisbon · LGW → LIS', body: 'Gatwick 14:05', url: `/admin/trip.html?id=${trip}`, tag: `trip-booking-${out}`, kind: 'trip-booking' },
      { title: 'Flight to Lisbon · LIS → LGW', body: expect.stringMatching(/^Lisbon 19:00 \S+$/), url: `/admin/trip.html?id=${trip}`, tag: `trip-booking-${back}`, kind: 'trip-booking' },
    ]);
    const claims = await sends();
    expect(claims.map((r) => r.item_id)).toEqual([out, back]);
    expect(claims.map((r) => r.item_id)).not.toContain(bookingId);
  });

  it('a date-only stay never reminds', async () => {
    const trip = await addTrip();
    await addBooking(trip, { type: 'stay', title: 'Hotel X', startLocal: '2027-06-10', place: 'Hotel X' });
    // Its day starts 00:00 BST = 23:00Z on the 9th
    for (const now of ['2027-06-09T22:00:00Z', '2027-06-09T22:59:00Z', '2027-06-10T13:00:00Z', '2027-06-10T14:00:00Z']) {
      expect(await tick(utc(now))).toMatchObject({ due: 0, sent: 0 });
    }
    expect(send).not.toHaveBeenCalled();
    expect(await sends()).toEqual([]);
  });

  it('inside a tour: a timed stay never reminds; the timed joining meeting does', async () => {
    const trip = await addTrip();
    const { segmentIds: [meeting] } = await addSegments(trip, {
      type: 'tour', title: 'Northern tour',
      segments: [
        { kind: 'activity', start: '2027-06-10 14:05', place: 'Meeting point' },
        { kind: 'stay', start: '2027-06-10 14:05', end: '2027-06-12', place: 'Hotel Example', city: 'Riverton' },
      ],
    });
    expect(await tick(minus(T, 60))).toMatchObject({ due: 1, sent: 1 });
    expect(await tick(minus(T, 10))).toMatchObject({ due: 0 });
    expect(pushed()).toEqual([{
      title: 'Northern tour · Meeting point', body: 'Meeting point 14:05', url: `/admin/trip.html?id=${trip}`,
      tag: `trip-booking-${meeting}`, kind: 'trip-booking',
    }]);
  });
});

describe('trip-checkin', () => {
  beforeEach(async () => { await savePushSettings({ tripBookings: false, tripCheckin: true }); });

  it('24 h before departure by default, once; for_date the UTC date it opened', async () => {
    const trip = await addTrip();
    const id = await addBooking(trip, { startLocal: '2027-06-10 14:05', details: { flight_number: 'BA123' } });
    expect(await tick(minus(T, 1441))).toMatchObject({ sent: 0 });
    expect(await tick(minus(T, 1440))).toMatchObject({ sent: 1 });
    await tick(minus(T, 1439));
    expect(pushed()).toEqual([{
      title: 'Check-in open', body: 'BA123 · tomorrow 14:05', url: `/admin/trip.html?id=${trip}`, tag: `trip-checkin-${id}`, kind: 'trip-checkin',
    }]);
    expect(await sends()).toEqual([{ kind: 'trip-checkin', item_id: id, for_date: '2027-06-09', state: 'sent' }]);
  });

  it('the flight\'s own checkin_opens (departure zone) wins over 24 h', async () => {
    const trip = await addTrip();
    await addBooking(trip, { startLocal: '2027-06-10 14:05', details: { flight_number: 'BA123', checkin_opens: '2027-06-09T20:00' } });
    expect(await tick(minus(T, 1440))).toMatchObject({ sent: 0 });
    expect(await tick(utc('2027-06-09T18:59:00Z'))).toMatchObject({ sent: 0 });
    expect(await tick(utc('2027-06-09T19:00:00Z'))).toMatchObject({ sent: 1 });
  });

  it('an impossible checkin_opens (2027-02-30, hand-edited) falls back to the lead time and never stops other flights', async () => {
    const trip = await addTrip();
    const bad = await addBooking(trip, { startLocal: '2027-06-10 14:05', details: { flight_number: 'BA1' } });
    await pool.query(`UPDATE trip_segments SET details = '{"flight_number":"BA1","checkin_opens":"2027-02-30T10:00"}' WHERE id = $1`, [bad]);
    const good = await addBooking(trip, {
      startLocal: '2027-06-10 15:05', details: { flight_number: 'BA2', checkin_opens: '2027-06-09T09:00' },
    });
    const out = await tick(utc('2027-06-09T13:05:00Z'));   // the bad one's 24 h point; the good one opened at 08:00Z
    expect(out.error).toBeUndefined();
    expect(out).toMatchObject({ due: 2, sent: 2 });
    expect(pushed().map((p) => p.tag).sort()).toEqual([`trip-checkin-${bad}`, `trip-checkin-${good}`].sort());
  });

  it('only flights; never after departure; a custom lead time', async () => {
    await savePushSettings({ tripCheckinLeadMin: 120 });
    const trip = await addTrip();
    await addBooking(trip, { type: 'transport', startLocal: '2027-06-10 14:05' });
    await addBooking(trip, { startLocal: '2027-06-10 14:05' });
    expect(await tick(minus(T, 121))).toMatchObject({ sent: 0 });
    expect(await tick(minus(T, 120))).toMatchObject({ sent: 1 });
    expect(await tick(minus(T, -5))).toMatchObject({ due: 0 });
  });

  it('two flight segments of one booking each get a check-in push', async () => {
    const trip = await addTrip();
    const { segmentIds: [out, back] } = await addSegments(trip, {
      type: 'flight', title: 'Flight to Lisbon',
      segments: [
        { kind: 'flight', start: '2027-06-10 14:05', place: 'Gatwick', details: { flight_number: 'BA500' } },
        { kind: 'flight', start: '2027-06-17 19:00', tz: 'Europe/Lisbon', place: 'Lisbon', details: { flight_number: 'BA501' } },
      ],
    });
    expect(await tick(minus(T, 1440))).toMatchObject({ sent: 1 });
    expect(await tick(minus('2027-06-17T18:00:00Z', 1440))).toMatchObject({ sent: 1 });
    expect(await tick(minus('2027-06-17T18:00:00Z', 1439))).toMatchObject({ due: 0 });
    expect(pushed().map((p) => [p.tag, p.body])).toEqual([
      [`trip-checkin-${out}`, 'BA500 · tomorrow 14:05'],
      [`trip-checkin-${back}`, expect.stringMatching(/^BA501 · tomorrow 19:00 \S+$/)],
    ]);
  });

  it('a date-only flight segment gets no check-in push', async () => {
    const trip = await addTrip();
    await addBooking(trip, { startLocal: '2027-06-10', details: { flight_number: 'BA123' } });
    expect(await tick(utc('2027-06-09T22:30:00Z'))).toMatchObject({ due: 0 });
    expect(send).not.toHaveBeenCalled();
  });

  it('switch off: nothing', async () => {
    await savePushSettings({ tripCheckin: false });
    const trip = await addTrip();
    await addBooking(trip, { startLocal: '2027-06-10 14:05' });
    expect(await tick(minus(T, 60))).toMatchObject({ sent: 0 });
    expect(await sends()).toEqual([]);
  });
});

// ── Morning summary (January: London = UTC)

describe('trips summary line', () => {
  it('confirmed bookings starting in the next 24 h, in time order', async () => {
    const trip = await addTrip({ start: '2027-01-04', end: '2027-01-10' });
    await addBooking(trip, { type: 'stay', title: 'Hotel X', startLocal: '2027-01-04 15:00' });
    await addBooking(trip, { title: 'Flight BA123', startLocal: '2027-01-04 14:05' });
    await addBooking(trip, { type: 'activity', title: 'Museum', startLocal: '2027-01-05 08:00', startTz: 'Europe/Paris' });   // 07:00Z: in
    await addBooking(trip, { title: 'Too late', startLocal: '2027-01-05 07:30' });   // exactly now + 24 h: out
    await addBooking(trip, { title: 'Earlier', startLocal: '2027-01-04 06:00' });    // already started: out
    await addBooking(trip, { status: 'draft', title: 'Draft', startLocal: '2027-01-04 12:00' });
    expect(await tripsSummaryLine(pool, utc('2027-01-04T07:30:00Z'), 'Europe/London'))
      .toBe('Trips: Flight BA123 14:05, Hotel X check-in 15:00, Museum 08:00 CET');
  });

  it('nothing coming: null', async () => {
    expect(await tripsSummaryLine(pool, utc('2027-01-04T07:30:00Z'), 'Europe/London')).toBeNull();
  });

  it('folded into the summary when it is on', async () => {
    await savePushSettings({ tripSummary: true });
    const trip = await addTrip({ start: '2027-01-04', end: '2027-01-10' });
    await addBooking(trip, { startLocal: '2027-01-04 14:05' });
    await createTask({ title: 'Pack', due_date: '2027-01-04' });
    expect(await summary(utc('2027-01-04T07:30:00Z'))).toMatchObject({ result: 'sent' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(pushed()[0]).toMatchObject({ kind: 'morning-summary' });
    expect(pushed()[0].body).toContain('Trips: Flight BA123 14:05');
    expect((await sends()).map((r) => r.kind)).toEqual(['morning-summary']);
  });

  it('a summary with no tasks but a trip line still goes', async () => {
    await savePushSettings({ tripSummary: true });
    const trip = await addTrip({ start: '2027-01-04', end: '2027-01-10' });
    await addBooking(trip, { startLocal: '2027-01-04 14:05' });
    expect(await summary(utc('2027-01-04T07:30:00Z'))).toMatchObject({ result: 'sent' });
    expect(pushed()[0].body).toContain('Trips: Flight BA123 14:05');
  });

  it('its own trip-summary push when the summary is off (item null, for_date the local date)', async () => {
    await savePushSettings({ tripSummary: true, morningSummary: false });
    const trip = await addTrip({ start: '2027-01-04', end: '2027-01-10' });
    await addBooking(trip, { startLocal: '2027-01-04 14:05' });
    expect(await summary(utc('2027-01-04T07:30:00Z'))).toMatchObject({ result: 'sent' });
    expect(pushed()).toEqual([{ title: 'Trips', body: 'Flight BA123 14:05', url: '/admin/trips.html', tag: 'trip-summary', kind: 'trip-summary' }]);
    expect(await sends()).toContainEqual({ kind: 'trip-summary', item_id: null, for_date: '2027-01-04', state: 'sent' });
    expect(await summary(utc('2027-01-04T07:31:00Z'))).toMatchObject({ result: 'already' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a booking with a zone PostgreSQL doesn\'t know never costs the task summary', async () => {
    await savePushSettings({ tripSummary: true, tripUpcoming: true });
    const trip = await addTrip({ start: '2027-01-07', end: '2027-01-10' });
    await addBooking(trip, { startLocal: '2027-01-04 14:05', startTz: 'Mars/Olympus_Mons' });
    await createTask({ title: 'Pack', due_date: '2027-01-04' });
    expect(await summary(utc('2027-01-04T07:30:00Z'))).toMatchObject({ result: 'sent' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(pushed()[0]).toMatchObject({ kind: 'morning-summary' });
    expect(pushed()[0].body).toContain('Pack');
    expect(pushed()[0].body).not.toContain('Trips:');
    expect((await sends()).find((r) => r.kind === 'morning-summary').state).toBe('sent');
  });

  // ── Date-only segments and tour days (#768)

  // A tour from Mon 4 January: the joining meeting (timed), a stay in Riverton
  // 4–6 (a check-in time, still never listed), a stay in Lakeside 6–8 (date only)
  const addTour = (trip) => addSegments(trip, {
    type: 'tour', title: 'Northern tour',
    days: [{ offset: 0, lines: ['Welcome dinner', 'Briefing'] }, { offset: 3, lines: ['Boat trip'] }],
    segments: [
      { kind: 'activity', start: '2027-01-04 18:00', place: 'Meeting point' },
      { kind: 'stay', start: '2027-01-04 15:00', end: '2027-01-06', place: 'Hotel Example', city: 'Riverton' },
      { kind: 'stay', start: '2027-01-06', end: '2027-01-08', place: 'Lakeside' },
    ],
  });

  it('date-only segments starting today: listed after the timed ones, without a time', async () => {
    const trip = await addTrip({ start: '2027-01-04', end: '2027-01-10' });
    await addBooking(trip, { title: 'Flight BA123', startLocal: '2027-01-04 14:05' });
    await addBooking(trip, { type: 'stay', title: 'Hotel X', startLocal: '2027-01-04' });
    await addBooking(trip, { type: 'stay', title: 'Hotel Y', startLocal: '2027-01-05' });   // tomorrow: out
    expect(await tripsSummaryLine(pool, utc('2027-01-04T07:30:00Z'), 'Europe/London')).toBe('Trips: Flight BA123 14:05, Hotel X check-in');
  });

  it('a date-only segment is today in its own zone', async () => {
    const trip = await addTrip({ start: '2027-01-04', end: '2027-01-10' });
    await addBooking(trip, { type: 'stay', title: 'Tokyo hotel', startLocal: '2027-01-05', startTz: 'Asia/Tokyo' });
    // 22:30Z on the 4th is already 5 January in Tokyo
    expect(await tripsSummaryLine(pool, utc('2027-01-04T22:30:00Z'), 'Asia/Tokyo')).toBe('Trips: Tokyo hotel check-in');
    expect(await tripsSummaryLine(pool, utc('2027-01-04T07:30:00Z'), 'Europe/London')).toBeNull();
  });

  it('a tour day: one tour-day item, no check-in for the tour\'s stay, a separately booked hotel still listed', async () => {
    const trip = await addTrip({ start: '2027-01-04', end: '2027-01-10' });
    await addTour(trip);
    await addBooking(trip, { type: 'stay', title: 'Harbour Hotel', startLocal: '2027-01-04' });
    expect(await tripsSummaryLine(pool, utc('2027-01-04T07:30:00Z'), 'Europe/London'))
      .toBe('Trips: Day 1 · Riverton · Hotel Example · 2 planned, Northern tour · Meeting point 18:00, Harbour Hotel check-in');
  });

  it('a changeover day: the item names the stay starting that night', async () => {
    const trip = await addTrip({ start: '2027-01-04', end: '2027-01-10' });
    await addTour(trip);
    expect(await tripsSummaryLine(pool, utc('2027-01-06T07:30:00Z'), 'Europe/London')).toBe('Trips: Day 3 · Lakeside');
    expect(await tripsSummaryLine(pool, utc('2027-01-07T07:30:00Z'), 'Europe/London')).toBe('Trips: Day 4 · Lakeside · 1 planned');
  });

  it('the tour\'s last day (no stay that night) and the day after it', async () => {
    const trip = await addTrip({ start: '2027-01-04', end: '2027-01-10' });
    await addTour(trip);
    expect(await tripsSummaryLine(pool, utc('2027-01-08T07:30:00Z'), 'Europe/London')).toBe('Trips: Day 5');
    expect(await tripsSummaryLine(pool, utc('2027-01-09T07:30:00Z'), 'Europe/London')).toBeNull();
  });

  it('a draft tour gives no tour-day item', async () => {
    const trip = await addTrip({ start: '2027-01-04', end: '2027-01-10' });
    const { segmentIds: [first] } = await addTour(trip);
    await setStatus(first, 'draft');
    expect(await tripsSummaryLine(pool, utc('2027-01-05T07:30:00Z'), 'Europe/London')).toBeNull();
  });

  it('tour days follow the zone you are in', async () => {
    const trip = await addTrip({ start: '2027-01-04', end: '2027-01-10' });
    await addTour(trip);
    // 23:30Z on the 5th: still day 2 in London, already day 3 (the 6th) in Tokyo
    expect(await tripsSummaryLine(pool, utc('2027-01-05T23:30:00Z'), 'Europe/London')).toBe('Trips: Day 2 · Riverton · Hotel Example');
    expect(await tripsSummaryLine(pool, utc('2027-01-05T23:30:00Z'), 'Asia/Tokyo')).toBe('Trips: Day 3 · Lakeside');
  });

  it('tripSummary off: no trips line', async () => {
    const trip = await addTrip({ start: '2027-01-04', end: '2027-01-10' });
    await addBooking(trip, { startLocal: '2027-01-04 14:05' });
    await createTask({ title: 'Pack', due_date: '2027-01-04' });
    await summary(utc('2027-01-04T07:30:00Z'));
    expect(pushed()[0].body).not.toContain('Trips:');
  });
});

describe('trip-upcoming', () => {
  // Today (London) 4 January; a trip starting 7 January is 3 days away
  it('claims a trip starting in exactly N local days, once per day', async () => {
    const lisbon = await addTrip({ name: 'Lisbon', start: '2027-01-07', end: '2027-01-12' });
    await addTrip({ name: 'Rome', start: '2027-01-08', end: '2027-01-12' });
    await addBooking(lisbon, { startLocal: '2027-01-07 10:00' });
    await addBooking(lisbon, { type: 'stay', title: 'Hotel', startLocal: '2027-01-07 15:00' });
    await addBooking(lisbon, { status: 'draft', title: 'Draft', startLocal: '2027-01-08 15:00' });
    const got = await claimUpcomingTrips(pool, utc('2027-01-04T07:30:00Z'), 'Europe/London', 3);
    expect(got).toEqual([{ rowId: expect.any(String), tripId: lisbon, title: 'Lisbon', bookings: 2 }]);
    expect(await claimUpcomingTrips(pool, utc('2027-01-04T09:30:00Z'), 'Europe/London', 3)).toEqual([]);
    expect(await sends()).toEqual([{ kind: 'trip-upcoming', item_id: lisbon, for_date: '2027-01-04', state: 'claimed' }]);
  });

  it('folded into the summary when it is on', async () => {
    await savePushSettings({ tripUpcoming: true });
    const lisbon = await addTrip({ name: 'Lisbon', start: '2027-01-07', end: '2027-01-12' });
    await addBooking(lisbon, { startLocal: '2027-01-07 10:00' });
    expect(await summary(utc('2027-01-04T07:30:00Z'))).toMatchObject({ result: 'sent' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(pushed()[0]).toMatchObject({ kind: 'morning-summary' });
    expect(pushed()[0].body).toContain('Lisbon in 3 days');
    expect((await sends()).find((r) => r.kind === 'trip-upcoming')).toMatchObject({ item_id: lisbon, state: 'sent' });
  });

  it('its own push when the summary is off', async () => {
    await savePushSettings({ tripUpcoming: true, morningSummary: false });
    const lisbon = await addTrip({ name: 'Lisbon', start: '2027-01-07', end: '2027-01-12' });
    await addBooking(lisbon, { startLocal: '2027-01-07 10:00' });
    await addBooking(lisbon, { type: 'stay', title: 'Hotel', startLocal: '2027-01-07 15:00' });
    expect(await summary(utc('2027-01-04T07:30:00Z'))).toMatchObject({ result: 'sent' });
    expect(pushed()).toEqual([{
      title: 'Lisbon in 3 days', body: '2 bookings', url: `/admin/trip.html?id=${lisbon}`, tag: 'trip-upcoming', kind: 'trip-upcoming',
    }]);
    expect(await summary(utc('2027-01-04T07:31:00Z'))).toMatchObject({ result: 'already' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('switched off: not claimed, not sent', async () => {
    await savePushSettings({ morningSummary: false });
    await addTrip({ name: 'Lisbon', start: '2027-01-07', end: '2027-01-12' });
    expect(await summary(utc('2027-01-04T07:30:00Z'))).toMatchObject({ result: 'empty' });
    expect((await sends()).filter((r) => r.kind === 'trip-upcoming')).toEqual([]);
  });

  it('days follow the zone you are in: Tokyo is already 5 January at 22:30Z on the 4th', async () => {
    await addTrip({ name: 'Lisbon', start: '2027-01-08', end: '2027-01-12' });
    const got = await claimUpcomingTrips(pool, utc('2027-01-04T22:30:00Z'), 'Asia/Tokyo', 3);
    expect(got.map((t) => t.title)).toEqual(['Lisbon']);
    expect((await sends())[0].for_date).toBe('2027-01-05');
  });
});
