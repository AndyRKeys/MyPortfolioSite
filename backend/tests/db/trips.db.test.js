/**
 * Trip tables on real PostgreSQL (#731, migration 011).
 *
 * - trips, trip_bookings and trip_mail_log: CHECKs, the unique message id,
 *   ON DELETE CASCADE from a trip and ON DELETE SET NULL from a booking.
 * - notification_sends.kind widened with the five trip kinds, both on a
 *   database built from schema.sql and on one upgraded from migration 010.
 * - The local-time-plus-zone to UTC conversion the reminder code relies on.
 */
import { describe, it, expect, beforeEach, beforeAll, afterAll } from 'vitest';
import { readFile, readdir } from 'fs/promises';
import pg from 'pg';
import { pool, resetWorkspace } from './helpers.js';

const sqlFile = (path) => readFile(new URL(`../../db/${path}`, import.meta.url), 'utf8');
const TRIP_KINDS = ['trip-booking', 'trip-checkin', 'trip-upcoming', 'trip-mail', 'trip-summary'];
const UPGRADE = 'trips_upgrade';

async function addTrip(name = 'Lisbon', start = '2027-05-01', end = '2027-05-07') {
  const { rows } = await pool.query(
    'INSERT INTO trips (name, start_date, end_date) VALUES ($1, $2, $3) RETURNING id', [name, start, end]);
  return rows[0].id;
}

async function addBooking({ tripId = null, type = 'flight', status = 'confirmed', source = 'manual', messageId = null,
  startLocal = '2027-05-01 09:30', startTz = 'Europe/London', endLocal = null, endTz = null } = {}) {
  const { rows } = await pool.query(
    `INSERT INTO trip_bookings (trip_id, type, status, title, start_local, start_tz, end_local, end_tz, source, source_message_id)
     VALUES ($1, $2, $3, 'Booking', $4, $5, $6, $7, $8, $9) RETURNING id`,
    [tripId, type, status, startLocal, startTz, endLocal, endTz, source, messageId]);
  return rows[0].id;
}

const kindChecks = async (client) => (await client.query(
  `SELECT conname FROM pg_constraint
   WHERE conrelid = 'notification_sends'::regclass AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%kind%'
   ORDER BY conname`)).rows.map((r) => r.conname);

afterAll(() => pool.end());

describe('trip tables', () => {
  beforeEach(async () => {
    await resetWorkspace();
    await pool.query('TRUNCATE trips, trip_bookings, trip_mail_log, notification_sends CASCADE');
  });

  it('rejects a trip that ends before it starts', async () => {
    await expect(addTrip('Backwards', '2027-05-07', '2027-05-01')).rejects.toMatchObject({ code: '23514' });
    await expect(addTrip('Day trip', '2027-05-07', '2027-05-07')).resolves.toBeTruthy();
  });

  it('checks booking type, status and source', async () => {
    await expect(addBooking({ type: 'boat' })).rejects.toMatchObject({ code: '23514' });
    await expect(addBooking({ status: 'pending' })).rejects.toMatchObject({ code: '23514' });
    await expect(addBooking({ source: 'fax' })).rejects.toMatchObject({ code: '23514' });
    for (const type of ['flight', 'transport', 'stay', 'car', 'activity', 'other']) {
      await expect(addBooking({ type })).resolves.toBeTruthy();
    }
    await expect(addBooking({ status: 'draft', source: 'email' })).resolves.toBeTruthy();
  });

  it('defaults status to confirmed, source to manual and details to {}', async () => {
    const id = await addBooking();
    await pool.query(`UPDATE trip_bookings SET status = DEFAULT, source = DEFAULT WHERE id = $1`, [id]);
    const { rows } = await pool.query('SELECT status, source, details FROM trip_bookings WHERE id = $1', [id]);
    expect(rows[0]).toEqual({ status: 'confirmed', source: 'manual', details: {} });
  });

  it('needs an end zone exactly when there is an end time', async () => {
    await expect(addBooking({ endLocal: '2027-05-01 12:00' })).rejects.toMatchObject({ code: '23514' });
    await expect(addBooking({ endTz: 'Europe/Lisbon' })).rejects.toMatchObject({ code: '23514' });
    await expect(addBooking({ endLocal: '2027-05-01 12:00', endTz: 'Europe/Lisbon' })).resolves.toBeTruthy();
  });

  it('allows one booking per non-null source message id, and any number without one', async () => {
    await addBooking({ source: 'email', messageId: '<abc@mail.test>' });
    await expect(addBooking({ source: 'email', messageId: '<abc@mail.test>' })).rejects.toMatchObject({ code: '23505' });
    await addBooking();
    await expect(addBooking()).resolves.toBeTruthy();
  });

  it('deletes a trip\'s bookings with the trip', async () => {
    const tripId = await addTrip();
    await addBooking({ tripId });
    await addBooking({ tripId });
    const unfiled = await addBooking();
    await pool.query('DELETE FROM trips WHERE id = $1', [tripId]);
    const { rows } = await pool.query('SELECT id FROM trip_bookings');
    expect(rows.map((r) => r.id)).toEqual([unfiled]);
  });

  it('keeps the mail log row but clears booking_id when its booking is deleted', async () => {
    const bookingId = await addBooking({ source: 'email', status: 'draft', messageId: '<m1@mail.test>' });
    await pool.query(
      `INSERT INTO trip_mail_log (message_id, outcome, booking_id) VALUES ('<m1@mail.test>', 'imported', $1)`, [bookingId]);
    await pool.query('DELETE FROM trip_bookings WHERE id = $1', [bookingId]);
    const { rows } = await pool.query('SELECT outcome, booking_id FROM trip_mail_log');
    expect(rows).toEqual([{ outcome: 'imported', booking_id: null }]);
  });

  it('checks the mail log outcome and keeps message ids unique', async () => {
    await expect(pool.query(`INSERT INTO trip_mail_log (message_id, outcome) VALUES ('<x@mail.test>', 'bounced')`))
      .rejects.toMatchObject({ code: '23514' });
    for (const [i, outcome] of ['imported', 'rejected', 'unreadable', 'duplicate'].entries()) {
      await pool.query('INSERT INTO trip_mail_log (message_id, outcome) VALUES ($1, $2)', [`<o${i}@mail.test>`, outcome]);
    }
    await expect(pool.query(`INSERT INTO trip_mail_log (message_id, outcome) VALUES ('<o0@mail.test>', 'duplicate')`))
      .rejects.toMatchObject({ code: '23505' });
  });

  it('accepts the five trip notification kinds, and not trip-other', async () => {
    for (const kind of TRIP_KINDS) {
      await expect(pool.query(
        `INSERT INTO notification_sends (kind, for_date, state) VALUES ($1, CURRENT_DATE, 'queued')`, [kind])).resolves.toBeTruthy();
    }
    await expect(pool.query(
      `INSERT INTO notification_sends (kind, for_date, state) VALUES ('trip-other', CURRENT_DATE, 'queued')`))
      .rejects.toMatchObject({ code: '23514' });
    await expect(pool.query(
      `INSERT INTO notification_sends (kind, for_date, state) VALUES ('task-reminder', CURRENT_DATE, 'queued')`)).resolves.toBeTruthy();
  });

  it('has one kind CHECK on notification_sends, named notification_sends_kind_check', async () => {
    expect(await kindChecks(pool)).toEqual(['notification_sends_kind_check']);
  });

  it('turns local time plus zone into UTC with AT TIME ZONE (BST and GMT)', async () => {
    await addBooking({ startLocal: '2027-07-01 12:00', startTz: 'Europe/London' });
    await addBooking({ startLocal: '2027-01-15 12:00', startTz: 'Europe/London' });
    const { rows } = await pool.query(
      'SELECT (start_local AT TIME ZONE start_tz) AS at FROM trip_bookings ORDER BY start_local');
    expect(rows.map((r) => r.at.toISOString())).toEqual(['2027-01-15T12:00:00.000Z', '2027-07-01T11:00:00.000Z']);
  });
});

// ── An existing database: migrations 001–010, then 011 (twice)
describe('migration 011 on a database at migration 010', () => {
  let upgradePool;

  beforeAll(async () => {
    await pool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto SCHEMA public');
    await pool.query(`DROP SCHEMA IF EXISTS ${UPGRADE} CASCADE`);
    await pool.query(`CREATE SCHEMA ${UPGRADE}`);
    upgradePool = new pg.Pool({
      host:     process.env.DB_HOST || 'localhost',
      port:     parseInt(process.env.DB_PORT || '5432'),
      database: process.env.DB_NAME || 'portfolio_db',
      user:     process.env.DB_USER || 'postgres',
      password: process.env.DB_PASSWORD,
      options:  `-c search_path=${UPGRADE}`,
    });
    const files = (await readdir(new URL('../../db/migrations/', import.meta.url)))
      .filter((f) => f.endsWith('.sql') && f < '011').sort();
    for (const f of files) await upgradePool.query(await sqlFile(`migrations/${f}`));
  });

  afterAll(async () => {
    await upgradePool?.end();
    await pool.query(`DROP SCHEMA IF EXISTS ${UPGRADE} CASCADE`);
  });

  it('replaces the auto-named kind CHECK, re-runnably', async () => {
    // Migration 010's inline CHECK: PostgreSQL names it <table>_<column>_check
    expect(await kindChecks(upgradePool)).toEqual(['notification_sends_kind_check']);
    await expect(upgradePool.query(
      `INSERT INTO notification_sends (kind, for_date, state) VALUES ('trip-booking', CURRENT_DATE, 'queued')`))
      .rejects.toMatchObject({ code: '23514' });

    const migration = await sqlFile('migrations/011_trips.sql');
    await upgradePool.query(migration);
    await upgradePool.query(migration);

    expect(await kindChecks(upgradePool)).toEqual(['notification_sends_kind_check']);
    for (const kind of TRIP_KINDS) {
      await upgradePool.query(`INSERT INTO notification_sends (kind, for_date, state) VALUES ($1, CURRENT_DATE, 'queued')`, [kind]);
    }
    const { rows } = await upgradePool.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = $1 AND table_name LIKE 'trip%' ORDER BY 1`, [UPGRADE]);
    expect(rows.map((r) => r.table_name)).toEqual(['trip_bookings', 'trip_mail_log', 'trips']);
  });
});
