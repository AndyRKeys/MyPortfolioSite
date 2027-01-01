/**
 * The benchmark's answer key on real PostgreSQL (#760): loadKey in
 * scripts/trip-mail-bench.js (KEY_SQL in utils/tripMailBench.js, segments via
 * bookingsWithSegments in utils/trips.js). Only confirmed email bookings whose
 * email is in trip_mail_log; drafts and hand-entered bookings never. Made-up data.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { pool, resetWorkspace } from './helpers.js';
import { loadKey } from '../../scripts/trip-mail-bench.js';

async function addTrip() {
  const { rows } = await pool.query(
    "INSERT INTO trips (name, start_date, end_date) VALUES ('Bench', '2027-05-01', '2027-05-09') RETURNING id");
  return rows[0].id;
}

async function addLog(messageId) {
  const { rows } = await pool.query(
    "INSERT INTO trip_mail_log (message_id, outcome) VALUES ($1, 'imported') RETURNING id", [messageId]);
  return rows[0].id;
}

async function addBooking({ tripId, status = 'confirmed', source = 'email', messageId = null, reference = null, startDate = '2027-05-02' }) {
  const { rows } = await pool.query(
    `INSERT INTO trip_bookings (trip_id, type, status, title, reference, source, source_message_id)
     VALUES ($1, 'flight', $2, 'Booking', $3, $4, $5) RETURNING id`,
    [status === 'draft' ? null : tripId, status, reference, source, messageId]);
  for (const [i, date] of [startDate, '2027-05-08'].entries()) {
    await pool.query(
      `INSERT INTO trip_segments (booking_id, position, kind, start_date, start_time, start_tz, start_city)
       VALUES ($1, $2, 'flight', $3, '09:05', 'Europe/London', 'Sampleton')`,
      [rows[0].id, i, date]);
  }
  return rows[0].id;
}

beforeEach(async () => {
  await resetWorkspace();
  await pool.query('DELETE FROM trip_mail_log');
});

describe('loadKey', () => {
  it('returns a confirmed email booking with its segments, grouped by email, without the drafts or hand-entered bookings', async () => {
    const tripId = await addTrip();
    const logA = await addLog('<key-a@mail.example.test>');
    await addLog('<drafts-only@mail.example.test>');
    const kept = await addBooking({ tripId, messageId: '<key-a@mail.example.test>', reference: 'ZX0001' });
    await addBooking({ tripId, status: 'draft', messageId: '<key-a@mail.example.test>' });
    await addBooking({ tripId, status: 'draft', messageId: '<drafts-only@mail.example.test>' });
    await addBooking({ tripId, source: 'manual' });

    const key = await loadKey(pool);
    expect(key).toHaveLength(1);
    expect(key[0].logId).toBe(logA);
    expect(key[0].messageId).toBe('<key-a@mail.example.test>');
    expect(key[0].bookings.map((b) => b.id)).toEqual([kept]);
    const [booking] = key[0].bookings;
    expect(booking).toMatchObject({ type: 'flight', reference: 'ZX0001' });
    expect(booking.segments.map((s) => [s.position, s.start_date, s.start_time, s.start_city]))
      .toEqual([[0, '2027-05-02', '09:05', 'Sampleton'], [1, '2027-05-08', '09:05', 'Sampleton']]);
  });

  it('returns nothing for an email with only drafts, and one email by its log id', async () => {
    const tripId = await addTrip();
    const drafts = await addLog('<drafts-only@mail.example.test>');
    await addBooking({ tripId, status: 'draft', messageId: '<drafts-only@mail.example.test>' });
    expect(await loadKey(pool)).toEqual([]);
    expect(await loadKey(pool, { logId: drafts })).toEqual([]);

    const logB = await addLog('<key-b@mail.example.test>');
    const logC = await addLog('<key-c@mail.example.test>');
    await addBooking({ tripId, messageId: '<key-b@mail.example.test>' });
    await addBooking({ tripId, messageId: '<key-c@mail.example.test>' });
    expect((await loadKey(pool)).map((e) => e.logId)).toEqual([logB, logC]);
    expect((await loadKey(pool, { logId: logC })).map((e) => e.logId)).toEqual([logC]);
  });
});
