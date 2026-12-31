/**
 * currentZone on real PostgreSQL (#731, per segment since #768): the zone the
 * owner is in decides when clock-time pushes go. The rules, in order:
 *   1. within a trip whose dates cover today: the zone of the latest started
 *      segment of a confirmed booking (its end zone once it has ended);
 *   2. that trip has no started segment yet: its first segment's start zone;
 *   3. otherwise Europe/London.
 * "Covers today": today's date in the zone of the trip's first segment (of a
 * confirmed booking) is within start_date..end_date. Drafts never count. A
 * date-only start or end counts as 00:00 local on its date.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { pool, resetWorkspace } from './helpers.js';
import { currentZone, findZone } from '../../utils/tripZone.js';
import { logger } from '../../utils/logger.js';

async function addTrip(start, end) {
  const { rows } = await pool.query(
    `INSERT INTO trips (name, start_date, end_date) VALUES ('Trip', $1, $2) RETURNING id`, [start, end]);
  return rows[0].id;
}

// A time is '2027-06-01 19:00' (timed) or '2027-06-01' (date only, 00:00 local for the zone)
const dateOf = (local) => local.slice(0, 10);
const timeOf = (local) => (local.length > 10 ? local.slice(11, 16) : null);

// A booking with its segments, each { kind, startLocal, startTz, endLocal, endTz }
async function addSegments(tripId, { type, status = 'confirmed', segments }) {
  const { rows } = await pool.query(
    `INSERT INTO trip_bookings (trip_id, type, status, title) VALUES ($1, $2, $3, 'Booking') RETURNING id`, [tripId, type, status]);
  for (const [i, s] of segments.entries()) {
    await pool.query(
      `INSERT INTO trip_segments (booking_id, position, kind, start_date, start_time, start_tz, end_date, end_time, end_tz)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [rows[0].id, i, s.kind, dateOf(s.startLocal), timeOf(s.startLocal), s.startTz,
        s.endLocal ? dateOf(s.endLocal) : null, s.endLocal ? timeOf(s.endLocal) : null, s.endLocal ? s.endTz : null]);
  }
  return rows[0].id;
}

// A one-segment booking, its kind the booking type
const addBooking = (tripId, { type = 'flight', status = 'confirmed', startLocal, startTz, endLocal = null, endTz = null }) =>
  addSegments(tripId, { type, status, segments: [{ kind: type, startLocal, startTz, endLocal, endTz }] });

const at = (iso) => new Date(iso);
const zoneAt = (iso) => currentZone(at(iso), { db: pool });

beforeEach(async () => {
  await resetWorkspace();
  await pool.query('TRUNCATE trips, trip_bookings, trip_segments CASCADE');
});

afterAll(() => pool.end());

describe('currentZone', () => {
  it('no trips → Europe/London', async () => {
    expect(await zoneAt('2027-06-02T07:00:00Z')).toBe('Europe/London');
    expect(await findZone(at('2027-06-02T07:00:00Z'), { db: pool })).toEqual({ zone: 'Europe/London', rule: 'default', tripId: null });
  });

  describe('London → Tokyo and back', () => {
    // Flight LHR→NRT 1 June 19:00 London (18:00Z), lands 2 June 15:00 Tokyo (06:00Z);
    // hotel 2 June 16:00 → 8 June 11:00 Tokyo; flight home 8 June 13:00 Tokyo → 17:00 London.
    let trip;
    beforeEach(async () => {
      trip = await addTrip('2027-06-01', '2027-06-08');
      await addBooking(trip, { startLocal: '2027-06-01 19:00', startTz: 'Europe/London', endLocal: '2027-06-02 15:00', endTz: 'Asia/Tokyo' });
      await addBooking(trip, { type: 'stay', startLocal: '2027-06-02 16:00', startTz: 'Asia/Tokyo', endLocal: '2027-06-08 11:00', endTz: 'Asia/Tokyo' });
      await addBooking(trip, { startLocal: '2027-06-08 13:00', startTz: 'Asia/Tokyo', endLocal: '2027-06-08 17:00', endTz: 'Europe/London' });
    });

    it('on the first day, before the flight: the first booking\'s start zone (rule 2)', async () => {
      expect(await findZone(at('2027-06-01T10:00:00Z'), { db: pool })).toEqual({ zone: 'Europe/London', rule: 'first-booking', tripId: trip });
    });

    it('the flight has started, not landed: its start zone (rule 1)', async () => {
      expect(await findZone(at('2027-06-01T20:00:00Z'), { db: pool })).toEqual({ zone: 'Europe/London', rule: 'booking-started', tripId: trip });
    });

    it('the flight has landed: its end zone, Tokyo', async () => {
      expect(await findZone(at('2027-06-02T06:00:00Z'), { db: pool })).toEqual({ zone: 'Asia/Tokyo', rule: 'booking-ended', tripId: trip });
    });

    it('in the hotel: the stay\'s zone', async () => {
      expect(await findZone(at('2027-06-04T03:00:00Z'), { db: pool })).toEqual({ zone: 'Asia/Tokyo', rule: 'booking-started', tripId: trip });
    });

    it('flying home (started, not landed): Tokyo; landed: London; the day after the trip: London (rule 3)', async () => {
      expect(await zoneAt('2027-06-08T05:00:00Z')).toBe('Asia/Tokyo');
      expect(await findZone(at('2027-06-08T16:30:00Z'), { db: pool })).toMatchObject({ zone: 'Europe/London', rule: 'booking-ended' });
      expect(await findZone(at('2027-06-09T10:00:00Z'), { db: pool })).toEqual({ zone: 'Europe/London', rule: 'default', tripId: null });
    });

    it('a draft booking that has started (and ended) is ignored', async () => {
      // Draft NRT→ICN 3 June 10:00 Tokyo → 12:30 Seoul: never moves the owner to Seoul
      await addBooking(trip, { status: 'draft', startLocal: '2027-06-03 10:00', startTz: 'Asia/Tokyo', endLocal: '2027-06-03 12:30', endTz: 'Asia/Seoul' });
      expect(await zoneAt('2027-06-03T06:00:00Z')).toBe('Asia/Tokyo');
    });
  });

  describe('a trip "covers today" in its first booking\'s zone', () => {
    // Trip 2–5 June, first booking a Tokyo train 2 June 10:00 (01:00Z)
    let trip;
    beforeEach(async () => {
      trip = await addTrip('2027-06-02', '2027-06-05');
      await addBooking(trip, { type: 'transport', startLocal: '2027-06-02 10:00', startTz: 'Asia/Tokyo' });
    });

    it('16:00Z on 1 June is already 2 June in Tokyo (still 1 June in London): covered → Asia/Tokyo', async () => {
      expect(await findZone(at('2027-06-01T16:00:00Z'), { db: pool })).toEqual({ zone: 'Asia/Tokyo', rule: 'first-booking', tripId: trip });
    });

    it('14:00Z on 1 June is still 1 June in Tokyo: not covered → Europe/London', async () => {
      expect(await zoneAt('2027-06-01T14:00:00Z')).toBe('Europe/London');
    });

    it('a booking with no end stays in its start zone once started', async () => {
      expect(await findZone(at('2027-06-03T00:00:00Z'), { db: pool })).toMatchObject({ zone: 'Asia/Tokyo', rule: 'booking-started' });
    });
  });

  describe('date-only segments (#768)', () => {
    it('a flight landing 23:30 Tokyo, then a date-only Tokyo stay the next day: Tokyo from landing on', async () => {
      // Flight 2 June 01:00 London (00:00Z) → 2 June 23:30 Tokyo (14:30Z); stay from 3 June, no times (00:00 Tokyo = 15:00Z on the 2nd)
      const trip = await addTrip('2027-06-02', '2027-06-08');
      await addBooking(trip, { startLocal: '2027-06-02 01:00', startTz: 'Europe/London', endLocal: '2027-06-02 23:30', endTz: 'Asia/Tokyo' });
      await addBooking(trip, { type: 'stay', startLocal: '2027-06-03', startTz: 'Asia/Tokyo', endLocal: '2027-06-08', endTz: 'Asia/Tokyo' });
      expect(await findZone(at('2027-06-02T14:29:00Z'), { db: pool })).toMatchObject({ zone: 'Europe/London', rule: 'booking-started' });
      expect(await findZone(at('2027-06-02T14:30:00Z'), { db: pool })).toEqual({ zone: 'Asia/Tokyo', rule: 'booking-ended', tripId: trip });
      expect(await findZone(at('2027-06-02T15:00:00Z'), { db: pool })).toEqual({ zone: 'Asia/Tokyo', rule: 'booking-started', tripId: trip });
      expect(await zoneAt('2027-06-05T03:00:00Z')).toBe('Asia/Tokyo');
    });

    it('an overnight eastbound flight and a date-only Tokyo stay on the landing day: no flip-flop', async () => {
      // Flight 1 June 19:00 London (18:00Z) → 2 June 15:00 Tokyo (06:00Z). The stay's 00:00 Tokyo
      // (15:00Z on 1 June) is before departure: it counts as started only when the flight lands.
      const trip = await addTrip('2027-06-01', '2027-06-08');
      await addBooking(trip, { startLocal: '2027-06-01 19:00', startTz: 'Europe/London', endLocal: '2027-06-02 15:00', endTz: 'Asia/Tokyo' });
      await addBooking(trip, { type: 'stay', startLocal: '2027-06-02', startTz: 'Asia/Tokyo', endLocal: '2027-06-08', endTz: 'Asia/Tokyo' });
      expect(await findZone(at('2027-06-01T16:00:00Z'), { db: pool })).toEqual({ zone: 'Europe/London', rule: 'first-booking', tripId: trip });
      expect(await findZone(at('2027-06-01T20:00:00Z'), { db: pool })).toMatchObject({ zone: 'Europe/London', rule: 'booking-started' });
      expect(await findZone(at('2027-06-02T05:59:00Z'), { db: pool })).toMatchObject({ zone: 'Europe/London', rule: 'booking-started' });
      expect(await findZone(at('2027-06-02T06:00:00Z'), { db: pool })).toMatchObject({ zone: 'Asia/Tokyo' });
      expect(await findZone(at('2027-06-03T03:00:00Z'), { db: pool })).toEqual({ zone: 'Asia/Tokyo', rule: 'booking-started', tripId: trip });

      // Tick by tick through the day: one change, London → Tokyo, at landing
      await zoneAt('2027-06-01T14:00:00Z');   // London: settles the last zone seen
      const info = vi.spyOn(logger, 'info');
      try {
        for (const t of ['2027-06-01T14:59:00Z', '2027-06-01T15:00:00Z', '2027-06-01T16:00:00Z', '2027-06-01T18:00:00Z',
          '2027-06-01T23:00:00Z', '2027-06-02T05:59:00Z', '2027-06-02T06:00:00Z', '2027-06-02T12:00:00Z']) {
          await zoneAt(t);
        }
        const changes = info.mock.calls.map((c) => c.find((a) => typeof a === 'string')).filter((l) => l?.startsWith('[trip-zone] changed'));
        // At landing the flight ends and the stay starts at the same instant: either rule names Tokyo
        expect(changes).toEqual([expect.stringMatching(
          new RegExp(`^\\[trip-zone\\] changed — from=Europe/London zone=Asia/Tokyo rule=booking-(started|ended) trip=${trip}$`))]);
      } finally {
        info.mockRestore();
      }
    });

    it('a date-only end counts as ended at 00:00 local on its end date', async () => {
      // A coach from London 1 June 10:00, arriving Paris on 3 June, no time: ended at 00:00 Paris (CEST) = 22:00Z on the 2nd
      const trip = await addTrip('2027-06-01', '2027-06-05');
      await addBooking(trip, { type: 'transport', startLocal: '2027-06-01 10:00', startTz: 'Europe/London', endLocal: '2027-06-03', endTz: 'Europe/Paris' });
      expect(await findZone(at('2027-06-02T21:59:00Z'), { db: pool })).toEqual({ zone: 'Europe/London', rule: 'booking-started', tripId: trip });
      expect(await findZone(at('2027-06-02T22:00:00Z'), { db: pool })).toEqual({ zone: 'Europe/Paris', rule: 'booking-ended', tripId: trip });
    });

    it('a tour crossing a zone line on day 4 switches at 00:00 local of day 4', async () => {
      // Stays (date only) Oslo 1–4 June, then Helsinki 4–7 June: 00:00 on 4 June in Helsinki (EEST) is 21:00Z on the 3rd
      const trip = await addTrip('2027-06-01', '2027-06-07');
      await addSegments(trip, {
        type: 'tour',
        segments: [
          { kind: 'stay', startLocal: '2027-06-01', startTz: 'Europe/Oslo', endLocal: '2027-06-04', endTz: 'Europe/Oslo' },
          { kind: 'stay', startLocal: '2027-06-04', startTz: 'Europe/Helsinki', endLocal: '2027-06-07', endTz: 'Europe/Helsinki' },
        ],
      });
      expect(await findZone(at('2027-06-01T10:00:00Z'), { db: pool })).toEqual({ zone: 'Europe/Oslo', rule: 'booking-started', tripId: trip });
      expect(await zoneAt('2027-06-03T20:59:00Z')).toBe('Europe/Oslo');
      expect(await zoneAt('2027-06-03T21:00:00Z')).toBe('Europe/Helsinki');
    });

  });

  it('a trip with only drafts covers nothing → Europe/London', async () => {
    const trip = await addTrip('2027-06-01', '2027-06-08');
    await addBooking(trip, { status: 'draft', startLocal: '2027-06-01 09:00', startTz: 'Asia/Tokyo' });
    expect(await zoneAt('2027-06-03T00:00:00Z')).toBe('Europe/London');
  });

  it('unfiled drafts (no trip) never count', async () => {
    await addBooking(null, { status: 'draft', startLocal: '2027-06-01 09:00', startTz: 'Asia/Tokyo' });
    expect(await zoneAt('2027-06-03T00:00:00Z')).toBe('Europe/London');
  });

  it('two trips cover today: the one with the latest started booking wins', async () => {
    const tokyo = await addTrip('2027-06-01', '2027-06-08');
    await addBooking(tokyo, { type: 'stay', startLocal: '2027-06-01 15:00', startTz: 'Asia/Tokyo' });
    const seoul = await addTrip('2027-06-02', '2027-06-04');
    await addBooking(seoul, { startLocal: '2027-06-04 10:00', startTz: 'Asia/Seoul' });
    expect(await findZone(at('2027-06-03T00:00:00Z'), { db: pool })).toEqual({ zone: 'Asia/Tokyo', rule: 'booking-started', tripId: tokyo });
  });

  it('an old trip with a hand-inserted bad zone never affects a current trip', async () => {
    const old = await addTrip('2025-03-01', '2025-03-05');
    await addBooking(old, { startLocal: '2025-03-01 09:00', startTz: 'Not/AZone' });
    const tokyo = await addTrip('2027-06-01', '2027-06-08');
    await addBooking(tokyo, { type: 'stay', startLocal: '2027-06-01 15:00', startTz: 'Asia/Tokyo' });
    expect(await findZone(at('2027-06-03T00:00:00Z'), { db: pool })).toEqual({ zone: 'Asia/Tokyo', rule: 'booking-started', tripId: tokyo });
  });

  it('a zone PostgreSQL does not know never throws: Europe/London', async () => {
    const trip = await addTrip('2027-06-01', '2027-06-08');
    await addBooking(trip, { startLocal: '2027-06-01 09:00', startTz: 'Not/AZone' });
    expect(await zoneAt('2027-06-03T00:00:00Z')).toBe('Europe/London');
  });
});
