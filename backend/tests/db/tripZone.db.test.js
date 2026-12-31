/**
 * currentZone on real PostgreSQL (#731): the zone the owner is in decides when
 * clock-time pushes go. The rules, in order:
 *   1. within a trip whose dates cover today: the zone of the latest confirmed
 *      booking that has started (its end zone once it has ended);
 *   2. that trip has no started booking yet: its first booking's start zone;
 *   3. otherwise Europe/London.
 * "Covers today": today's date in the zone of the trip's first confirmed
 * booking is within start_date..end_date. Drafts never count.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { pool, resetWorkspace } from './helpers.js';
import { currentZone, findZone } from '../../utils/tripZone.js';

async function addTrip(start, end) {
  const { rows } = await pool.query(
    `INSERT INTO trips (name, start_date, end_date) VALUES ('Trip', $1, $2) RETURNING id`, [start, end]);
  return rows[0].id;
}

async function addBooking(tripId, { type = 'flight', status = 'confirmed', startLocal, startTz, endLocal = null, endTz = null }) {
  const { rows } = await pool.query(
    `INSERT INTO trip_bookings (trip_id, type, status, title, start_local, start_tz, end_local, end_tz)
     VALUES ($1, $2, $3, 'Booking', $4, $5, $6, $7) RETURNING id`,
    [tripId, type, status, startLocal, startTz, endLocal, endTz]);
  return rows[0].id;
}

const at = (iso) => new Date(iso);
const zoneAt = (iso) => currentZone(at(iso), { db: pool });

beforeEach(async () => {
  await resetWorkspace();
  await pool.query('TRUNCATE trips, trip_bookings CASCADE');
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
