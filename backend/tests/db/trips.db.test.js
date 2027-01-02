/**
 * Trip tables on real PostgreSQL (#731, migration 011).
 *
 * - trips, trip_bookings and trip_mail_log: CHECKs, the mail log's unique message id,
 *   ON DELETE CASCADE from a trip and ON DELETE SET NULL from a booking.
 * - Migration 013 (Read again): source_message_id no longer unique (indexed),
 *   `requeued` allowed, on a clean database and on one at migration 012.
 * - Migration 014 (field review flags): trip_bookings.review_flags, on a
 *   clean database and on one at migration 013, then schema.sql re-applied;
 *   stored only for email drafts, cleared by an edit, clear_flags or accept.
 * - notification_sends.kind widened with the five trip kinds, both on a
 *   database built from schema.sql and on one upgraded from migration 010.
 * - The local-time-plus-zone to UTC conversion the reminder code relies on.
 * - The /trips API (Task 3): trip order, deleting a trip with its bookings,
 *   accepting a draft, PATCH on a trip.
 * - The trips list's type_counts and next_segment (#759), from now().
 * - Trip segments (#768, migration 016): the queries in utils/trips.js read
 *   and write bookings with their segments (insert, read back in order, the
 *   real-time end check, the segment-list replace, Shift dates, matchTrip on
 *   the first segment, review flags per booking and per segment).
 */
import { describe, it, expect, beforeEach, beforeAll, afterAll } from 'vitest';
import { readFile, readdir } from 'fs/promises';
import pg from 'pg';
import { api, pool, resetWorkspace, auditRows } from './helpers.js';
import { withTransaction } from '../../db/transaction.js';
import { CreateBookingSchema } from '../../middleware/validate.js';
import {
  matchTrip, listTrips, insertBooking, getTrip, getBooking, listDrafts, lockBooking, updateBooking,
  replaceSegments, shiftBooking, flagsAfterEdit, segmentFlagsAfterEdit,
} from '../../utils/trips.js';

const sqlFile = (path) => readFile(new URL(`../../db/${path}`, import.meta.url), 'utf8');
const TRIP_KINDS = ['trip-booking', 'trip-checkin', 'trip-upcoming', 'trip-mail', 'trip-summary'];
const UPGRADE = 'trips_upgrade';

async function addTrip(name = 'Lisbon', start = '2027-05-01', end = '2027-05-07') {
  const { rows } = await pool.query(
    'INSERT INTO trips (name, start_date, end_date) VALUES ($1, $2, $3) RETURNING id', [name, start, end]);
  return rows[0].id;
}

// A booking row and one segment, straight into the tables
async function addBooking({ tripId = null, type = 'flight', kind = type === 'tour' ? 'stay' : type, status = 'confirmed',
  source = 'manual', messageId = null, startDate = '2027-05-01', startTime = '09:30', startTz = 'Europe/London',
  endDate = null, endTime = null, endTz = null, title = 'Booking' } = {}) {
  const { rows } = await pool.query(
    `INSERT INTO trip_bookings (trip_id, type, status, title, source, source_message_id)
     VALUES ($1, $2, $3, $6, $4, $5) RETURNING id`,
    [tripId, type, status, source, messageId, title]);
  await pool.query(
    `INSERT INTO trip_segments (booking_id, position, kind, start_date, start_time, start_tz, end_date, end_time, end_tz)
     VALUES ($1, 0, $2, $3, $4, $5, $6, $7, $8)`,
    [rows[0].id, kind, startDate, startTime, startTz, endDate, endTime, endTz]);
  return rows[0].id;
}

const kindChecks = async (client) => (await client.query(
  `SELECT conname FROM pg_constraint
   WHERE conrelid = 'notification_sends'::regclass AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%kind%'
   ORDER BY conname`)).rows.map((r) => r.conname);

// What migration 013 leaves: no unique on source_message_id (a plain index
// instead) and one outcome CHECK that allows requeued
const mailShape = async (client) => {
  const { rows: cons } = await client.query(
    `SELECT conrelid::regclass::text AS tbl, conname, contype, pg_get_constraintdef(oid) AS def FROM pg_constraint
     WHERE conrelid IN ('trip_bookings'::regclass, 'trip_mail_log'::regclass)
       AND (contype = 'u' OR (contype = 'c' AND pg_get_constraintdef(oid) LIKE '%outcome%'))
     ORDER BY 1, 2`);
  const { rows: idx } = await client.query(
    `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'trip_bookings'
       AND indexdef LIKE '%(source_message_id)%'`);
  return {
    constraints: cons.map((c) => `${c.tbl}.${c.conname}:${c.contype}${c.contype === 'c' ? (c.def.includes("'requeued'") ? '+requeued' : '-requeued') : ''}`),
    indexes: idx.map((i) => i.indexname),
  };
};
const MAIL_SHAPE_013 = {
  constraints: ['trip_mail_log.trip_mail_log_message_id_key:u', 'trip_mail_log.trip_mail_log_outcome_check:c+requeued'],
  indexes: ['trip_bookings_source_message_id'],
};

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
    await expect(addBooking({ kind: 'tour' })).rejects.toMatchObject({ code: '23514' });
    for (const type of ['flight', 'transport', 'stay', 'car', 'activity', 'tour', 'other']) {
      await expect(addBooking({ type })).resolves.toBeTruthy();
    }
    await expect(addBooking({ status: 'draft', source: 'email' })).resolves.toBeTruthy();
  });

  it('defaults status to confirmed, source to manual and a segment\'s details to {}', async () => {
    const id = await addBooking();
    await pool.query(`UPDATE trip_bookings SET status = DEFAULT, source = DEFAULT WHERE id = $1`, [id]);
    const { rows } = await pool.query(
      'SELECT b.status, b.source, s.details FROM trip_bookings b JOIN trip_segments s ON s.booking_id = b.id WHERE b.id = $1', [id]);
    expect(rows[0]).toEqual({ status: 'confirmed', source: 'manual', details: {} });
  });

  it('needs an end zone exactly when there is an end date, and an end date for an end time', async () => {
    await expect(addBooking({ endDate: '2027-05-01' })).rejects.toMatchObject({ code: '23514' });
    await expect(addBooking({ endTz: 'Europe/Lisbon' })).rejects.toMatchObject({ code: '23514' });
    await expect(addBooking({ endTime: '12:00', endTz: 'Europe/Lisbon' })).rejects.toMatchObject({ code: '23514' });
    await expect(addBooking({ endDate: '2027-05-01', endTz: 'Europe/Lisbon' })).resolves.toBeTruthy();
    await expect(addBooking({ endDate: '2027-05-01', endTime: '12:00', endTz: 'Europe/Lisbon' })).resolves.toBeTruthy();
  });

  it('deletes a trip\'s bookings, and their segments, with the trip', async () => {
    const tripId = await addTrip();
    await addBooking({ tripId });
    await addBooking({ tripId });
    const unfiled = await addBooking();
    await pool.query('DELETE FROM trips WHERE id = $1', [tripId]);
    const { rows } = await pool.query('SELECT id FROM trip_bookings');
    expect(rows.map((r) => r.id)).toEqual([unfiled]);
    expect((await pool.query('SELECT booking_id FROM trip_segments')).rows).toEqual([{ booking_id: unfiled }]);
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
    for (const [i, outcome] of ['imported', 'rejected', 'unreadable', 'duplicate', 'requeued'].entries()) {
      await pool.query('INSERT INTO trip_mail_log (message_id, outcome) VALUES ($1, $2)', [`<o${i}@mail.test>`, outcome]);
    }
    await expect(pool.query(`INSERT INTO trip_mail_log (message_id, outcome) VALUES ('<o0@mail.test>', 'duplicate')`))
      .rejects.toMatchObject({ code: '23505' });
  });

  it('lets two bookings come from the same email (Read again, migration 013), looked up by an index', async () => {
    await addBooking({ source: 'email', status: 'draft', messageId: '<same@mail.test>' });
    await addBooking({ source: 'email', status: 'draft', messageId: '<same@mail.test>' });
    expect(await mailShape(pool)).toEqual(MAIL_SHAPE_013);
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

  it('turns local time plus zone into UTC in trip_segment_times (BST and GMT; date-only at local 00:00)', async () => {
    await addBooking({ startDate: '2027-07-01', startTime: '12:00', startTz: 'Europe/London' });
    await addBooking({ startDate: '2027-01-15', startTime: '12:00', startTz: 'Europe/London' });
    await addBooking({ startDate: '2027-07-02', startTime: null, startTz: 'Europe/London' });
    const { rows } = await pool.query('SELECT start_at, start_timed FROM trip_segment_times ORDER BY start_at');
    expect(rows.map((r) => [r.start_at.toISOString(), r.start_timed])).toEqual([
      ['2027-01-15T12:00:00.000Z', true], ['2027-07-01T11:00:00.000Z', true], ['2027-07-01T23:00:00.000Z', false]]);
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

// ── An existing database: migrations up to 012, then 013 (twice), then schema.sql as a deploy re-applies it
describe('migration 013 on a database at migration 012', () => {
  const SCHEMA = 'trips_upgrade_013';
  let upgradePool;

  beforeAll(async () => {
    await pool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto SCHEMA public');
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.query(`CREATE SCHEMA ${SCHEMA}`);
    upgradePool = new pg.Pool({
      host:     process.env.DB_HOST || 'localhost',
      port:     parseInt(process.env.DB_PORT || '5432'),
      database: process.env.DB_NAME || 'portfolio_db',
      user:     process.env.DB_USER || 'postgres',
      password: process.env.DB_PASSWORD,
      options:  `-c search_path=${SCHEMA}`,
    });
    const files = (await readdir(new URL('../../db/migrations/', import.meta.url)))
      .filter((f) => f.endsWith('.sql') && f < '013').sort();
    for (const f of files) await upgradePool.query(await sqlFile(`migrations/${f}`));
  });

  afterAll(async () => {
    await upgradePool?.end();
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  });

  it('drops the auto-named unique, adds the index and widens the outcome CHECK, keeping the rows, re-runnably', async () => {
    // Migration 011's inline UNIQUE and CHECK: PostgreSQL named them <table>_<column>_key / _check
    expect(await mailShape(upgradePool)).toEqual({
      constraints: ['trip_bookings.trip_bookings_source_message_id_key:u', 'trip_mail_log.trip_mail_log_message_id_key:u',
        'trip_mail_log.trip_mail_log_outcome_check:c-requeued'],
      indexes: ['trip_bookings_source_message_id_key'],
    });
    const { rows: [b] } = await upgradePool.query(
      `INSERT INTO trip_bookings (type, status, title, start_local, start_tz, source, source_message_id)
       VALUES ('flight', 'draft', 'Held', '2027-05-01 09:30', 'Europe/London', 'email', '<held@mail.test>') RETURNING id`);
    await upgradePool.query(`INSERT INTO trip_mail_log (message_id, outcome, booking_id) VALUES ('<held@mail.test>', 'imported', $1)`, [b.id]);
    await expect(upgradePool.query(`UPDATE trip_mail_log SET outcome = 'requeued'`)).rejects.toMatchObject({ code: '23514' });

    const migration = await sqlFile('migrations/013_trips_mail_reread.sql');
    await upgradePool.query(migration);
    await upgradePool.query(migration);
    expect(await mailShape(upgradePool)).toEqual(MAIL_SHAPE_013);

    // A deploy then re-applies schema.sql: the same shape, the rows kept
    await upgradePool.query(await sqlFile('schema.sql'));
    expect(await mailShape(upgradePool)).toEqual(MAIL_SHAPE_013);
    expect((await upgradePool.query('SELECT outcome, booking_id FROM trip_mail_log')).rows).toEqual([{ outcome: 'imported', booking_id: b.id }]);

    await upgradePool.query(`UPDATE trip_mail_log SET outcome = 'requeued', booking_id = NULL`);
    // schema.sql carries migration 016 too: the booking's times are on its segment now
    await upgradePool.query(
      `INSERT INTO trip_bookings (type, status, title, source, source_message_id)
       VALUES ('flight', 'draft', 'Again', 'email', '<held@mail.test>')`);
    await expect(upgradePool.query(`UPDATE trip_mail_log SET outcome = 'bounced'`)).rejects.toMatchObject({ code: '23514' });
    expect((await upgradePool.query('SELECT count(*)::int AS n FROM trip_bookings')).rows[0].n).toBe(2);
  });
});

// ── An existing database: migrations up to 013, then 014 (twice), then schema.sql as a deploy re-applies it
describe('migration 014 on a database at migration 013', () => {
  const SCHEMA = 'trips_upgrade_014';
  let upgradePool;
  const flagColumn = async (client) => (await client.query(
    `SELECT data_type, is_nullable, column_default FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'trip_bookings' AND column_name = 'review_flags'`)).rows;

  beforeAll(async () => {
    await pool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto SCHEMA public');
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.query(`CREATE SCHEMA ${SCHEMA}`);
    upgradePool = new pg.Pool({
      host:     process.env.DB_HOST || 'localhost',
      port:     parseInt(process.env.DB_PORT || '5432'),
      database: process.env.DB_NAME || 'portfolio_db',
      user:     process.env.DB_USER || 'postgres',
      password: process.env.DB_PASSWORD,
      options:  `-c search_path=${SCHEMA}`,
    });
    const files = (await readdir(new URL('../../db/migrations/', import.meta.url)))
      .filter((f) => f.endsWith('.sql') && f < '014').sort();
    for (const f of files) await upgradePool.query(await sqlFile(`migrations/${f}`));
  });

  afterAll(async () => {
    await upgradePool?.end();
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  });

  it('adds a nullable review_flags JSONB, keeping the rows, re-runnably', async () => {
    expect(await flagColumn(upgradePool)).toEqual([]);
    await upgradePool.query(
      `INSERT INTO trip_bookings (type, status, title, start_local, start_tz, source)
       VALUES ('flight', 'draft', 'Held', '2027-05-01 09:30', 'Europe/London', 'email')`);
    const migration = await sqlFile('migrations/014_trips_review_flags.sql');
    await upgradePool.query(migration);
    await upgradePool.query(migration);
    const expected = [{ data_type: 'jsonb', is_nullable: 'YES', column_default: null }];
    expect(await flagColumn(upgradePool)).toEqual(expected);
    await upgradePool.query(await sqlFile('schema.sql'));
    expect(await flagColumn(upgradePool)).toEqual(expected);
    expect((await upgradePool.query('SELECT title, review_flags FROM trip_bookings')).rows).toEqual([{ title: 'Held', review_flags: null }]);
  });

  it('a clean database from schema.sql has the same column', async () => {
    expect(await flagColumn(pool)).toEqual([{ data_type: 'jsonb', is_nullable: 'YES', column_default: null }]);
  });
});

// ── The /trips API (trip routes; the booking routes' cases are #768 Task 4's)
describe('/trips API', () => {
  beforeEach(async () => {
    await resetWorkspace();
    await pool.query('TRUNCATE trips, trip_bookings, trip_mail_log CASCADE');
  });

  const createTrip = async (body) => (await api('post', '/trips').send(body).expect(201)).body;
  const NYC = { name: 'New York', start_date: '2027-06-01', end_date: '2027-06-10' };

  it('creates a trip', async () => {
    const trip = await createTrip({ ...NYC, note: 'first visit' });
    expect(trip).toMatchObject({ ...NYC, note: 'first visit', booking_count: 0, draft_count: 0 });
    expect(await auditRows()).toEqual([
      // actor: the test token has no user id, so audit.js records its sub (no title, reference or place)
      { action: 'trips.trip.create', entity_type: 'trip', entity_id: trip.id, detail: { actor: 'db-test' } },
    ]);
  });

  it('lists current and upcoming trips first by start date, then past trips newest first', async () => {
    const today = '2027-06-15';
    for (const [name, start_date, end_date] of [
      ['Old', '2027-01-01', '2027-01-05'], ['Current', '2027-06-10', '2027-06-20'], ['Later', '2027-09-01', '2027-09-05'],
      ['Recent', '2027-05-01', '2027-05-05'], ['Soon', '2027-07-01', '2027-07-02'], ['Ends today', '2027-06-14', '2027-06-15'],
    ]) await createTrip({ name, start_date, end_date });
    expect((await listTrips(pool, { today })).map((t) => t.name))
      .toEqual(['Current', 'Ends today', 'Soon', 'Later', 'Recent', 'Old']);
  });

  it('deleting a trip with 3 bookings returns bookings: 3 and removes them and their segments', async () => {
    const trip = await createTrip(NYC);
    for (let i = 0; i < 3; i++) await addBooking({ tripId: trip.id, type: 'other' });
    expect((await api('delete', `/trips/${trip.id}`).expect(200)).body).toEqual({ deleted: true, bookings: 3 });
    expect((await pool.query('SELECT count(*)::int AS n FROM trip_bookings')).rows[0].n).toBe(0);
    expect((await pool.query('SELECT count(*)::int AS n FROM trip_segments')).rows[0].n).toBe(0);
    await api('get', `/trips/${trip.id}`).expect(404);
  });

  it('accepts a draft once, and lists drafts with their trip name', async () => {
    const trip = await createTrip(NYC);
    const draftId = await addBooking({ tripId: trip.id, type: 'stay', status: 'draft', source: 'email', messageId: '<d1@mail.test>' });
    const unfiled = await addBooking({ status: 'draft', source: 'email', messageId: '<d2@mail.test>', startDate: '2027-05-02' });
    const list = (await api('get', '/trips').expect(200)).body;
    expect(list.trips[0]).toMatchObject({ name: 'New York', booking_count: 0, draft_count: 1 });
    expect(list.drafts.map((d) => [d.id, d.trip_name])).toEqual([[draftId, 'New York'], [unfiled, null]]);

    const accepted = (await api('post', `/trips/bookings/${draftId}/accept`).expect(200)).body;
    expect(accepted).toMatchObject({ id: draftId, status: 'confirmed' });
    expect((await api('post', `/trips/bookings/${draftId}/accept`)).status).toBe(409);
    expect((await api('post', `/trips/bookings/${unfiled}/accept`)).body).toEqual({ error: 'Add it to a trip first' });
    expect((await auditRows()).filter((r) => r.action === 'trips.booking.accept'))
      .toEqual([{ action: 'trips.booking.accept', entity_type: 'trip_booking', entity_id: draftId, detail: { actor: 'db-test', type: 'stay' } }]);
  });

  it('accept is refused while a segment\'s date is flagged date-missing, and allowed once it is set (#768 I2)', async () => {
    const trip = await createTrip(NYC);
    const id = await addBooking({ tripId: trip.id, type: 'activity', status: 'draft', source: 'email', messageId: '<dm@mail.test>', startTime: null });
    await pool.query(`UPDATE trip_segments SET review_flags = '[{"field":"start_date","reason":"date-missing"}]' WHERE booking_id = $1`, [id]);
    expect((await api('post', `/trips/bookings/${id}/accept`).expect(409)).body).toEqual({ error: 'Set the missing dates first' });
    expect((await pool.query('SELECT status FROM trip_bookings WHERE id = $1', [id])).rows[0].status).toBe('draft');
    expect((await pool.query('SELECT review_flags FROM trip_segments WHERE booking_id = $1', [id])).rows[0].review_flags).toEqual([{ field: 'start_date', reason: 'date-missing' }]);
    await pool.query(`UPDATE trip_segments SET review_flags = '[{"field":"end_date","reason":"date-missing"}]' WHERE booking_id = $1`, [id]);
    await api('post', `/trips/bookings/${id}/accept`).expect(409);
    await pool.query(`UPDATE trip_segments SET review_flags = '[{"field":"start_tz","reason":"zone-model"}]' WHERE booking_id = $1`, [id]);
    expect((await api('post', `/trips/bookings/${id}/accept`).expect(200)).body).toMatchObject({ status: 'confirmed' });
  });

  it('PATCH trip refuses an end date before the stored start date', async () => {
    const trip = await createTrip(NYC);
    expect((await api('patch', `/trips/${trip.id}`).send({ end_date: '2027-05-01' })).status).toBe(400);
    expect((await api('patch', `/trips/${trip.id}`).send({ end_date: '2027-06-03' }).expect(200)).body)
      .toMatchObject({ start_date: '2027-06-01', end_date: '2027-06-03' });
  });
});

// ── Bookings with segments (#768): the queries in utils/trips.js
describe('trip booking queries', () => {
  beforeEach(async () => {
    await resetWorkspace();
    await pool.query('TRUNCATE trips, trip_bookings, trip_mail_log CASCADE');
  });

  const seg = (over = {}) => ({ kind: 'other', start_date: '2027-06-02', start_time: '10:00', start_tz: 'Europe/London', ...over });
  // As the route passes it: CreateBookingSchema's output
  const body = (over = {}) => CreateBookingSchema.parse({ type: 'other', title: 'x', segments: [seg()], ...over });
  const insert = (tripId, b, opts) => withTransaction((client) => insertBooking(client, tripId, b, opts));
  const segmentRows = async (bookingId) => (await pool.query(
    `SELECT id, position, kind, to_char(start_date, 'YYYY-MM-DD') AS start_date, to_char(start_time, 'HH24:MI') AS start_time,
            details, review_flags
     FROM trip_segments WHERE booking_id = $1 ORDER BY position`, [bookingId])).rows;
  const segmentCount = async () => (await pool.query('SELECT count(*)::int AS n FROM trip_segments')).rows[0].n;
  // The stored segments as update items (the editor sends the whole list back)
  const asItems = (segments) => segments.map((s) => ({ id: s.id, kind: s.kind, start_date: s.start_date, start_time: s.start_time,
    start_tz: s.start_tz, end_date: s.end_date, end_time: s.end_time, end_tz: s.end_tz }));
  const replace = (id, items, opts) => withTransaction(async (client) => {
    const stored = await lockBooking(client, id);
    return replaceSegments(client, id, items, stored.segments, opts);
  });
  const shift = (id, days) => withTransaction((client) => shiftBooking(client, id, days));
  const NYC = ['New York', '2027-06-01', '2027-06-10'];

  it('inserts a three-segment booking and reads it back through getTrip: order, positions, untimed sides', async () => {
    const tripId = await addTrip(...NYC);
    const id = await insert(tripId, body({
      type: 'tour', title: 'Northern tour', provider: 'Example Tours', days: [{ offset: 1, lines: ['Morning: walk'] }],
      segments: [
        seg({ kind: 'stay', start_date: '2027-06-03', start_time: null, end_date: '2027-06-05', end_tz: 'Europe/London',
          start_place: { name: 'Hotel Example', address: '1 Sample Street', city: 'Riverton', country: 'United Kingdom', lat: 51.5, lng: -0.1 } }),
        seg({ kind: 'transport', start_date: '2027-06-05', start_time: '08:15', end_date: '2027-06-05', end_time: '11:40', end_tz: 'Europe/London',
          end_place: { name: 'Sample Station' } }),
        seg({ kind: 'stay', start_date: '2027-06-05', start_time: null, end_date: '2027-06-07', end_tz: 'Europe/London' }),
      ],
    }));
    const { trip, bookings } = await getTrip(tripId);
    expect(trip).toMatchObject({ booking_count: 1 });
    expect(bookings).toHaveLength(1);
    const b = bookings[0];
    expect(b).toMatchObject({ id, trip_id: tripId, trip_name: 'New York', type: 'tour', status: 'confirmed', title: 'Northern tour',
      provider: 'Example Tours', reference: null, notes: null, days: [{ offset: 1, lines: ['Morning: walk'] }], review_flags: [],
      source: 'manual', source_message_id: null, start_date: '2027-06-03' });
    // the first segment is date-only: its instant is local 00:00 (BST); the latest end is the last stay's check-out day
    expect(b.start_utc.toISOString()).toBe('2027-06-02T23:00:00.000Z');
    expect(b.end_utc.toISOString()).toBe('2027-06-06T23:00:00.000Z');
    expect(b.segments.map((s) => [s.position, s.kind, s.start_date, s.start_time])).toEqual([
      [0, 'stay', '2027-06-03', null], [1, 'transport', '2027-06-05', '08:15'], [2, 'stay', '2027-06-05', null]]);
    expect(b.segments[0]).toMatchObject({ booking_id: id, start_tz: 'Europe/London', end_date: '2027-06-05', end_time: null,
      end_tz: 'Europe/London', start_place_name: 'Hotel Example', start_address: '1 Sample Street', start_city: 'Riverton',
      start_country: 'United Kingdom', start_lat: 51.5, start_lng: -0.1, end_place_name: null, details: {}, review_flags: [] });
    expect(b.segments[1]).toMatchObject({ end_time: '11:40', end_place_name: 'Sample Station', end_city: null, start_place_name: null });
    expect(b.segments[1].start_utc.toISOString()).toBe('2027-06-05T07:15:00.000Z');
    expect(b.segments[1].end_utc.toISOString()).toBe('2027-06-05T10:40:00.000Z');
    expect((await getBooking(id)).segments.map((s) => s.position)).toEqual([0, 1, 2]);
  });

  it('orders bookings by their first segment in real time, across zones', async () => {
    const tripId = await addTrip(...NYC);
    await insert(tripId, body({ title: 'London breakfast', segments: [seg({ start_time: '08:00' })] }));
    await insert(tripId, body({ type: 'flight', title: 'LHR to JFK', segments: [seg({ kind: 'flight', start_date: '2027-06-01',
      start_time: '22:00', end_date: '2027-06-02', end_time: '01:10', end_tz: 'America/New_York' })] }));
    await insert(tripId, body({ title: 'Paris dinner', segments: [seg({ start_date: '2027-06-01', start_time: '21:30', start_tz: 'Europe/Paris' })] }));
    // date-only on 2 June in New York: 04:00 UTC, between the flight and breakfast in London
    await insert(tripId, body({ title: 'NY day', segments: [seg({ start_time: null, start_tz: 'America/New_York' })] }));
    expect((await getTrip(tripId)).bookings.map((b) => b.title)).toEqual(['Paris dinner', 'LHR to JFK', 'NY day', 'London breakfast']);
  });

  it('refuses a segment ending before it starts in real time, and allows one that only looks backwards', async () => {
    const tripId = await addTrip(...NYC);
    const flight = (endDate) => body({ type: 'flight', segments: [seg({ kind: 'flight', start_date: '2027-06-01', start_time: '22:00',
      end_date: endDate, end_time: '21:00', end_tz: 'America/New_York' })] });
    // 21:00 New York on the same date is 02:00 London the next day: after a 22:00 London start, though 21:00 < 22:00
    await insert(tripId, flight('2027-06-01'));
    // 21:00 New York the day before is before the start: refused, nothing written
    await expect(insert(tripId, flight('2027-05-31'))).rejects.toMatchObject({ status: 400, message: "The end can't be before the start" });
    // one bad segment among good ones refuses the whole booking
    await expect(insert(tripId, body({ segments: [seg(), seg({ start_date: '2027-06-05', end_date: '2027-06-04', end_tz: 'Europe/London' })] })))
      .rejects.toMatchObject({ status: 400 });
    expect((await pool.query('SELECT count(*)::int AS n FROM trip_bookings')).rows[0].n).toBe(1);
    expect(await segmentCount()).toBe(1);
  });

  it('allows a date-only end on the day the segment starts, even after a start time (a migrated assumed time)', async () => {
    const tripId = await addTrip(...NYC);
    // a stay ending on its start day, and a 09:00 start whose cleared end time left the end date-only on the same day
    const id = await insert(tripId, body({ type: 'stay', segments: [
      seg({ kind: 'stay', start_time: null, end_date: '2027-06-02', end_tz: 'Europe/London' }),
      seg({ start_time: '09:00', end_date: '2027-06-02', end_time: null, end_tz: 'Europe/London' }),
    ] }));
    expect((await getBooking(id)).segments.map((s) => [s.start_time, s.end_date, s.end_time]))
      .toEqual([[null, '2027-06-02', null], ['09:00', '2027-06-02', null]]);
    // and stays editable: a new start time on the second keeps its date-only end
    const stored = (await getBooking(id)).segments;
    await replace(id, asItems(stored).map((item, i) => (i === 1 ? { ...item, start_time: '09:30' } : item)));
    expect((await getBooking(id)).segments[1]).toMatchObject({ start_time: '09:30', end_date: '2027-06-02', end_time: null });
    // a date-only end the day before is still refused
    await expect(insert(tripId, body({ segments: [seg({ start_time: null, end_date: '2027-06-01', end_tz: 'Europe/London' })] })))
      .rejects.toMatchObject({ status: 400 });
    // across zones a date-only end compares by local date only: a London → Paris train on the same date is
    // allowed though Paris midnight comes first; the day before is refused
    const train = (endDate) => body({ type: 'transport', segments: [seg({ kind: 'transport', start_date: '2027-05-01',
      start_time: null, end_date: endDate, end_tz: 'Europe/Paris' })] });
    expect((await getBooking(await insert(tripId, train('2027-05-01')))).segments[0])
      .toMatchObject({ start_date: '2027-05-01', start_tz: 'Europe/London', end_date: '2027-05-01', end_tz: 'Europe/Paris' });
    await expect(insert(tripId, train('2027-04-30'))).rejects.toMatchObject({ status: 400 });
  });

  it('insertBooking files a draft with no trip, refuses a confirmed booking with no trip, and one with no segments', async () => {
    const id = await insert(null, body(), { status: 'draft', source: 'email', sourceMessageId: '<i1@mail.test>' });
    expect((await pool.query('SELECT trip_id, status, source, days FROM trip_bookings WHERE id = $1', [id])).rows[0])
      .toEqual({ trip_id: null, status: 'draft', source: 'email', days: null });
    await expect(insert(null, body())).rejects.toMatchObject({ status: 400 });
    const tripId = await addTrip(...NYC);
    await expect(insert(tripId, { ...body(), segments: [] })).rejects.toMatchObject({ status: 400 });
    // days: [] is stored as NULL
    const noDays = await insert(tripId, body({ days: [] }));
    expect((await getBooking(noDays)).days).toBeNull();
  });

  it('replaceSegments reorders, updates by id, deletes and inserts in one list', async () => {
    const tripId = await addTrip(...NYC);
    const id = await insert(tripId, body({ segments: [
      seg({ start_place: { name: 'A' } }), seg({ start_date: '2027-06-03', start_place: { name: 'B' } }),
      seg({ start_date: '2027-06-04', start_place: { name: 'C' } })] }));
    const [a, b, c] = (await getBooking(id)).segments;
    // swap A and B (positions 0 and 1 trade without a unique error), move B's date, drop C, add D
    const result = await replace(id, [
      { ...asItems([b])[0], start_date: '2027-06-05' },
      { ...asItems([a])[0], id: a.id.toUpperCase() },
      seg({ start_date: '2027-06-06', start_place: { name: 'D' } }),
    ]);
    expect(result).toMatchObject({ inserted: 1, updated: 2, deleted: 1 });
    const after = (await getBooking(id)).segments;
    expect(after.map((s) => [s.position, s.start_place_name, s.start_date])).toEqual([
      [0, 'B', '2027-06-05'], [1, 'A', '2027-06-02'], [2, 'D', '2027-06-06']]);
    expect(after.slice(0, 2).map((s) => s.id)).toEqual([b.id, a.id]);
    expect(after.map((s) => s.id)).not.toContain(c.id);
    // a sent place replaces the whole side; an unsent one is kept
    await replace(id, [{ ...asItems([after[0]])[0], start_place: { name: 'B2' } }, ...asItems(after.slice(1))]);
    expect((await getBooking(id)).segments.map((s) => s.start_place_name)).toEqual(['B2', 'A', 'D']);
  });

  it('replaceSegments refuses a foreign or stale id, and an end before the start, changing nothing', async () => {
    const tripId = await addTrip(...NYC);
    const id = await insert(tripId, body({ segments: [seg(), seg({ start_date: '2027-06-03' })] }));
    const other = await insert(tripId, body());
    const foreign = (await getBooking(other)).segments[0].id;
    const before = await segmentRows(id);
    const items = asItems((await getBooking(id)).segments);
    await expect(replace(id, [items[1], { ...items[0], id: foreign }]))
      .rejects.toMatchObject({ status: 400, message: 'Segment not found on this booking' });
    await expect(replace(id, [items[0], { ...items[1], id: '99999999-9999-4999-8999-999999999999' }]))
      .rejects.toMatchObject({ status: 400 });
    await expect(replace(id, [items[1], { ...items[0], end_date: '2027-06-01', end_tz: 'Europe/London' }]))
      .rejects.toMatchObject({ status: 400, message: "The end can't be before the start" });
    await expect(replace(id, [])).rejects.toMatchObject({ status: 400 });
    expect(await segmentRows(id)).toEqual(before);
    expect((await getBooking(other)).segments).toHaveLength(1);
  });

  it('replaceSegments clears a segment field\'s flags when its value changes or clear_flags names it', async () => {
    const reviewFlags = { booking: [{ field: 'title', reason: 'title-subject' }], segments: [
      [{ field: 'start_date', reason: 'date-check' }, { field: 'start_tz', reason: 'zone-fallback' }, { field: 'details.seat', reason: 'dropped' }],
      [{ field: 'start_place', reason: 'zone-country' }]] };
    const id = await insert(null, body({ type: 'flight', segments: [
      seg({ kind: 'flight', details: { flight_number: 'XX1' } }), seg({ start_date: '2027-06-03', start_place: { name: 'P' } })] }),
    { status: 'draft', source: 'email', reviewFlags });
    let [s0, s1] = (await getBooking(id)).segments;
    expect(s0.review_flags.map((f) => f.field)).toEqual(['start_date', 'start_tz', 'details.seat']);
    // the same values: nothing cleared; a new date clears start_date's flag only; clear_flags names start_tz on s0
    const result = await replace(id, [{ ...asItems([s0])[0], start_date: '2027-06-01' }, asItems([s1])[0]],
      { clearFlags: [`${s0.id.toUpperCase()}:start_tz`, `${s1.id}:end_date`] });
    expect(result.flagsCleared).toBe(2);
    [s0, s1] = (await getBooking(id)).segments;
    expect(s0.review_flags).toEqual([{ field: 'details.seat', reason: 'dropped' }]);
    expect(s1.review_flags).toEqual([{ field: 'start_place', reason: 'zone-country' }]);
    // a seat clears its flag (details compare key by key); a new place name clears the place's
    await replace(id, [{ ...asItems([s0])[0], details: { flight_number: 'XX1', seat: '1A' } }, { ...asItems([s1])[0], start_place: { name: 'Q' } }]);
    [s0, s1] = (await getBooking(id)).segments;
    expect([s0.review_flags, s1.review_flags]).toEqual([[], []]);
    expect((await segmentRows(id)).map((s) => s.review_flags)).toEqual([null, null]);
    expect((await getBooking(id)).review_flags).toEqual([{ field: 'title', reason: 'title-subject' }]);
  });

  it('shiftBooking moves dates across a DST change and onto 29 February, keeping times and zones', async () => {
    const tripId = await addTrip('Spring', '2027-03-01', '2028-03-31');
    const flags = { booking: [], segments: [[{ field: 'start_date', reason: 'date-check' }, { field: 'start_tz', reason: 'zone-model' }], []] };
    // the last Sunday of March 2027 is the 28th: a Saturday 01:30 London → 23:30 Paris flight moves onto it
    const id = await insert(tripId, body({ type: 'flight', segments: [
      seg({ kind: 'flight', start_date: '2027-03-27', start_time: '01:30', end_date: '2027-03-27', end_time: '23:30', end_tz: 'Europe/Paris',
        details: { flight_number: 'XX1', checkin_opens: '2027-03-26T01:30' } }),
      seg({ kind: 'stay', start_date: '2027-03-27', start_time: null, end_date: '2027-03-29', end_tz: 'Europe/Paris' }),
    ] }), { status: 'draft', source: 'email', reviewFlags: flags });
    expect(await shift(id, 1)).toBe(true);
    let [flight, stay] = (await getBooking(id)).segments;
    expect(flight).toMatchObject({ start_date: '2027-03-28', start_time: '01:30', start_tz: 'Europe/London', end_date: '2027-03-28',
      end_time: '23:30', end_tz: 'Europe/Paris', details: { flight_number: 'XX1', checkin_opens: '2027-03-27T01:30' },
      review_flags: [{ field: 'start_tz', reason: 'zone-model' }] });
    // 01:30 doesn't exist that night in London (01:00 → 02:00): PostgreSQL reads it at the offset before the change
    // (GMT); 23:30 in Paris is CEST by then
    expect(flight.start_utc.toISOString()).toBe('2027-03-28T01:30:00.000Z');
    expect(flight.end_utc.toISOString()).toBe('2027-03-28T21:30:00.000Z');
    expect(stay).toMatchObject({ start_date: '2027-03-28', start_time: null, end_date: '2027-03-30', review_flags: [] });

    // 2028 is a leap year: 28 February + 1 is the 29th
    const leap = await insert(tripId, body({ type: 'flight', segments: [seg({ kind: 'flight', start_date: '2028-02-28',
      start_time: '07:00', end_date: '2028-02-28', end_time: '09:00', end_tz: 'Europe/London', details: { checkin_opens: '2028-02-27T07:00' } })] }));
    expect(await shift(leap, 1)).toBe(true);
    [flight] = (await getBooking(leap)).segments;
    expect(flight).toMatchObject({ start_date: '2028-02-29', start_time: '07:00', end_date: '2028-02-29', end_time: '09:00',
      details: { checkin_opens: '2028-02-28T07:00' } });
    // and back
    expect(await shift(leap, -1)).toBe(true);
    expect((await getBooking(leap)).segments[0]).toMatchObject({ start_date: '2028-02-28', details: { checkin_opens: '2028-02-27T07:00' } });
    expect(await shift('99999999-9999-4999-8999-999999999999', 1)).toBe(false);
  });

  it('matchTrip picks the shorter of two overlapping trips by the first segment\'s date, never a sample trip', async () => {
    const long = await addTrip('Summer', '2027-06-01', '2027-06-30');
    const short = await addTrip('Weekend', '2027-06-12', '2027-06-14');
    expect(await matchTrip(pool, '2027-06-13')).toBe(short);
    expect(await matchTrip(pool, '2027-06-14')).toBe(short);
    expect(await matchTrip(pool, '2027-06-20')).toBe(long);
    expect(await matchTrip(pool, '2027-07-01')).toBeNull();
    expect(await matchTrip(pool, '2027-05-31')).toBeNull();
    await pool.query('UPDATE trips SET is_sample = true WHERE id = $1', [short]);
    expect(await matchTrip(pool, '2027-06-13')).toBe(long);
  });

  it('deleting a booking deletes its segments', async () => {
    const tripId = await addTrip(...NYC);
    const id = await insert(tripId, body({ segments: [seg(), seg()] }));
    const kept = await insert(tripId, body());
    await pool.query('DELETE FROM trip_bookings WHERE id = $1', [id]);
    expect((await pool.query('SELECT booking_id FROM trip_segments')).rows).toEqual([{ booking_id: kept }]);
  });

  it('listDrafts reads every draft with its segments, in real-time order', async () => {
    const tripId = await addTrip(...NYC);
    const later = await insert(tripId, body({ segments: [seg({ start_date: '2027-06-05' })] }), { status: 'draft', source: 'email' });
    const sooner = await insert(null, body({ segments: [seg({ start_date: '2027-06-03' }), seg({ start_date: '2027-06-04' })] }),
      { status: 'draft', source: 'email' });
    await insert(tripId, body());
    const drafts = await listDrafts();
    expect(drafts.map((d) => [d.id, d.trip_name, d.segments.length])).toEqual([[sooner, null, 2], [later, 'New York', 1]]);
  });

  // ── Review flags (migration 014; split into booking and segment by #768)

  it('insertBooking stores review flags only for an email booking, per booking and per segment', async () => {
    const tripId = await addTrip(...NYC);
    const flags = { booking: [{ field: 'title', reason: 'title-subject' }],
      segments: [[{ field: 'start_tz', reason: 'zone-fallback' }, { field: 'details.seat', reason: 'dropped' }]] };
    const draft = await insert(null, body({ type: 'flight', segments: [seg({ kind: 'flight' })] }), { status: 'draft', source: 'email', reviewFlags: flags });
    const read = await getBooking(draft);
    expect(read.review_flags).toEqual(flags.booking);
    expect(read.segments[0].review_flags).toEqual(flags.segments[0]);
    const manual = await insert(tripId, body({ type: 'flight', segments: [seg({ kind: 'flight' })] }), { reviewFlags: flags });
    expect((await getBooking(manual)).review_flags).toEqual([]);
    expect((await segmentRows(manual))[0].review_flags).toBeNull();
    // none: NULL; a details flag for a key the segment's kind doesn't have is left out
    const stay = await insert(null, body({ segments: [seg({ kind: 'stay' })] }), { status: 'draft', source: 'email',
      reviewFlags: { booking: [], segments: [[{ field: 'details.seat', reason: 'dropped' }]] } });
    expect((await pool.query('SELECT review_flags FROM trip_bookings WHERE id = $1', [stay])).rows[0].review_flags).toBeNull();
    expect((await segmentRows(stay))[0].review_flags).toBeNull();
    // an unknown reason, or a segment field on the booking, is a bug: refused
    await expect(insert(null, body(), { status: 'draft', source: 'email', reviewFlags: { booking: [{ field: 'title', reason: 'made-up' }] } }))
      .rejects.toThrow();
    await expect(insert(null, body(), { status: 'draft', source: 'email', reviewFlags: { booking: [{ field: 'start_tz', reason: 'zone-model' }] } }))
      .rejects.toThrow();
  });

  it('flagsAfterEdit keeps a booking field\'s flags unless its value changed or clear_flags names it', () => {
    const flags = [{ field: 'title', reason: 'title-subject' }, { field: 'reference', reason: 'dropped' }, { field: 'notes', reason: 'dropped' }];
    const before = { title: 'Fwd: flight', reference: 'ABC123', notes: null, days: null };
    expect(flagsAfterEdit(flags, before, { ...before })).toEqual(flags);
    expect(flagsAfterEdit(flags, before, { ...before, title: 'Flight' }).map((f) => f.field)).toEqual(['reference', 'notes']);
    expect(flagsAfterEdit(flags, before, { ...before }, ['reference', 'abc:start_tz']).map((f) => f.field)).toEqual(['title', 'notes']);
    expect(flagsAfterEdit(flags, before, { ...before }, ['*'])).toEqual([]);
    expect(flagsAfterEdit(null, before, before)).toEqual([]);
  });

  it('flagsAfterEdit: a guessed type keeps its flag until the type changes or Looks right clears it (#768)', () => {
    const flags = [{ field: 'type', reason: 'type-guessed' }, { field: 'notes', reason: 'model-unchecked' }];
    const before = { type: 'other', title: 'Fwd: trip', notes: 'EX 31 LGW→BCN 10:05', days: null };
    expect(flagsAfterEdit(flags, before, { ...before })).toEqual(flags);
    expect(flagsAfterEdit(flags, before, { ...before, type: 'flight' }).map((f) => f.field)).toEqual(['notes']);
    expect(flagsAfterEdit(flags, before, { ...before }, ['type']).map((f) => f.field)).toEqual(['notes']);
  });

  it('flagsAfterEdit compares days by value, not key order (stored JSONB reads back {lines, offset})', () => {
    const flags = [{ field: 'days', reason: 'dropped' }];
    const before = { days: [{ lines: ['Walk the old town'], offset: 0 }] };
    expect(flagsAfterEdit(flags, before, { days: [{ offset: 0, lines: ['Walk the old town'] }] })).toEqual(flags);
    expect(flagsAfterEdit(flags, before, { days: [{ offset: 1, lines: ['Walk the old town'] }] })).toEqual([]);
  });

  it('segmentFlagsAfterEdit compares places by their six columns, details by key, and drops details the kind lacks', () => {
    const flags = [{ field: 'start_place', reason: 'zone-country' }, { field: 'details.seat', reason: 'dropped' },
      { field: 'end_time', reason: 'time-assumed' }];
    const before = { kind: 'flight', start_place_name: 'P', start_city: 'Riverton', end_time: '10:00', details: { seat: '1A', airline: 'X' } };
    expect(segmentFlagsAfterEdit(flags, before, { ...before, details: { seat: '1A', airline: 'Y' } })).toEqual(flags);
    expect(segmentFlagsAfterEdit(flags, before, { ...before, start_city: 'Elsewhere' }).map((f) => f.field)).toEqual(['details.seat', 'end_time']);
    expect(segmentFlagsAfterEdit(flags, before, { ...before, end_time: null }).map((f) => f.field)).toEqual(['start_place', 'details.seat']);
    expect(segmentFlagsAfterEdit(flags, before, { ...before, kind: 'stay', details: {} }).map((f) => f.field)).toEqual(['start_place', 'end_time']);
    expect(segmentFlagsAfterEdit(flags, before, before, ['end_time'])).toHaveLength(2);
    expect(segmentFlagsAfterEdit(flags, before, before, ['*'])).toEqual([]);
  });

  it('updateBooking writes the booking columns, days [] and no flags as NULL', async () => {
    const tripId = await addTrip(...NYC);
    const id = await insert(null, body(), { status: 'draft', source: 'email', reviewFlags: { booking: [{ field: 'title', reason: 'title-subject' }] } });
    await withTransaction(async (client) => {
      const stored = await lockBooking(client, id);
      expect(stored).toMatchObject({ id, trip_id: null, type: 'other', title: 'x', review_flags: [{ field: 'title', reason: 'title-subject' }] });
      expect(stored.segments).toHaveLength(1);
      const after = { ...stored, trip_id: tripId, type: 'tour', title: 'Tour', provider: 'P', reference: 'R', notes: 'N', days: [] };
      await updateBooking(client, id, { ...after, review_flags: flagsAfterEdit(stored.review_flags, stored, after) });
    });
    const b = await getBooking(id);
    expect(b).toMatchObject({ trip_id: tripId, trip_name: 'New York', type: 'tour', title: 'Tour', provider: 'P', reference: 'R', notes: 'N',
      days: null, review_flags: [] });
    expect((await pool.query('SELECT review_flags FROM trip_bookings WHERE id = $1', [id])).rows[0].review_flags).toBeNull();
    expect(await withTransaction((client) => lockBooking(client, '99999999-9999-4999-8999-999999999999'))).toBeNull();
  });
});

// ── The booking routes with segments (#768): POST, PATCH, shift and accept end to end
describe('/trips booking routes', () => {
  beforeEach(async () => {
    await resetWorkspace();
    await pool.query('TRUNCATE trips, trip_bookings, trip_mail_log, notification_sends CASCADE');
  });

  const seg = (over = {}) => ({ kind: 'flight', start_date: '2027-06-02', start_time: '10:00', start_tz: 'Europe/London', ...over });
  const outbound = seg({ end_date: '2027-06-02', end_time: '13:00', end_tz: 'America/New_York' });
  const back = seg({ start_date: '2027-06-09', start_tz: 'America/New_York', end_date: '2027-06-09', end_time: '22:00', end_tz: 'Europe/London' });
  const create = async (tripId, over = {}) =>
    (await api('post', `/trips/${tripId}/bookings`).send({ type: 'flight', title: 'Return flight', segments: [outbound, back], ...over }).expect(201)).body;
  // The stored segments as update items (the editor sends the whole list back)
  const asItems = (segments) => segments.map((s) => ({ id: s.id, kind: s.kind, start_date: s.start_date, start_time: s.start_time,
    start_tz: s.start_tz, end_date: s.end_date, end_time: s.end_time, end_tz: s.end_tz }));
  const segmentRows = async (bookingId) => (await pool.query(
    `SELECT id, position, to_char(start_date, 'YYYY-MM-DD') AS start_date, review_flags, updated_at
     FROM trip_segments WHERE booking_id = $1 ORDER BY position`, [bookingId])).rows;
  // An email draft with flags on the booking and on both segments, straight through insertBooking
  const flaggedDraft = (tripId) => withTransaction((client) => insertBooking(client, tripId,
    CreateBookingSchema.parse({ type: 'flight', title: 'Fwd: flights', segments: [outbound, back] }),
    { status: 'draft', source: 'email', reviewFlags: { booking: [{ field: 'title', reason: 'title-subject' }], segments: [
      [{ field: 'start_date', reason: 'date-check' }, { field: 'start_tz', reason: 'zone-fallback' }],
      [{ field: 'start_date', reason: 'date-check' }, { field: 'start_tz', reason: 'zone-country' }]] } }));

  it('POST creates a booking with two segments, audited with the type and count', async () => {
    const tripId = await addTrip('New York', '2027-06-01', '2027-06-10');
    const booking = await create(tripId);
    expect(booking).toMatchObject({ trip_id: tripId, type: 'flight', status: 'confirmed', source: 'manual', start_date: '2027-06-02' });
    expect(booking.segments).toHaveLength(2);
    expect(booking.segments.map((s) => [s.position, s.start_tz, s.end_time])).toEqual([[0, 'Europe/London', '13:00'], [1, 'America/New_York', '22:00']]);
    expect(await auditRows()).toEqual([{ action: 'trips.booking.create', entity_type: 'trip_booking', entity_id: booking.id,
      detail: { actor: 'db-test', type: 'flight', segments: 2 } }]);
    // a segment ending before it starts refuses the booking: nothing written
    const res = await api('post', `/trips/${tripId}/bookings`).send({ type: 'flight', title: 'x',
      segments: [outbound, seg({ end_date: '2027-06-01', end_time: '09:00', end_tz: 'Europe/London' })] });
    expect(res.status).toBe(400);
    expect((await pool.query('SELECT count(*)::int AS n FROM trip_bookings')).rows[0].n).toBe(1);
  });

  it('PATCH with a foreign segment id is a 400 and changes nothing, booking fields included', async () => {
    const tripId = await addTrip('New York', '2027-06-01', '2027-06-10');
    const booking = await create(tripId);
    const other = await create(tripId, { segments: [outbound] });
    const before = { booking: await getBooking(booking.id), segments: await segmentRows(booking.id) };
    const res = await api('patch', `/trips/bookings/${booking.id}`)
      .send({ title: 'Changed', segments: [asItems(booking.segments)[0], { ...asItems(booking.segments)[1], id: other.segments[0].id }] });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Segment not found on this booking' });
    expect(await getBooking(booking.id)).toEqual(before.booking);
    expect(await segmentRows(booking.id)).toEqual(before.segments);
    expect((await getBooking(other.id)).segments).toHaveLength(1);
    expect((await auditRows()).some((r) => r.action === 'trips.booking.update')).toBe(false);
  });

  it('PATCH removing a segment whose reminder was claimed leaves the claim alone; the kept one still matches', async () => {
    const tripId = await addTrip('New York', '2027-06-01', '2027-06-10');
    const booking = await create(tripId);
    const [kept, removed] = booking.segments;
    for (const s of [kept, removed]) {
      await pool.query("INSERT INTO notification_sends (kind, item_id, for_date, state) VALUES ('trip-booking', $1, '2027-06-02', 'sent')", [s.id]);
    }
    const claims = (await pool.query('SELECT * FROM notification_sends ORDER BY created_at, id')).rows;
    const res = await api('patch', `/trips/bookings/${booking.id}`).send({ segments: [{ ...asItems([kept])[0], start_time: '10:30' }] });
    expect(res.status).toBe(200);
    expect(res.body.segments.map((s) => [s.id, s.start_time])).toEqual([[kept.id, '10:30']]);
    // nothing deleted, re-queued or re-dated: the kept segment's id still names its claim, so it isn't sent again
    expect((await pool.query('SELECT * FROM notification_sends ORDER BY created_at, id')).rows).toEqual(claims);
    expect((await pool.query(
      `SELECT n.state FROM notification_sends n JOIN trip_segments s ON s.id = n.item_id WHERE n.kind = 'trip-booking'`)).rows)
      .toEqual([{ state: 'sent' }]);
    expect((await auditRows()).find((r) => r.action === 'trips.booking.update'))
      .toMatchObject({ entity_id: booking.id, detail: { actor: 'db-test', type: 'flight', segments: 1 } });
  });

  it('PATCH editing segments[0].start_date clears only that segment\'s start_date flags', async () => {
    const tripId = await addTrip('New York', '2027-06-01', '2027-06-10');
    const id = await flaggedDraft(tripId);
    const items = asItems((await getBooking(id)).segments);
    const res = await api('patch', `/trips/bookings/${id}`).send({ segments: [{ ...items[0], start_date: '2027-06-01' }, items[1]] });
    expect(res.status).toBe(200);
    expect(res.body.review_flags).toEqual([{ field: 'title', reason: 'title-subject' }]);
    expect(res.body.segments.map((s) => s.review_flags)).toEqual([
      [{ field: 'start_tz', reason: 'zone-fallback' }],
      [{ field: 'start_date', reason: 'date-check' }, { field: 'start_tz', reason: 'zone-country' }]]);
  });

  it('PATCH with clear_flags [\'<id>:start_tz\'] clears that one flag, with or without a segment list', async () => {
    const tripId = await addTrip('New York', '2027-06-01', '2027-06-10');
    const id = await flaggedDraft(tripId);
    const [s0, s1] = (await getBooking(id)).segments;
    const before = await segmentRows(id);
    const res = await api('patch', `/trips/bookings/${id}`).send({ clear_flags: [`${s1.id.toUpperCase()}:start_tz`] });
    expect(res.status).toBe(200);
    expect(res.body.review_flags).toHaveLength(1);
    expect(res.body.segments.map((s) => s.review_flags.map((f) => f.field))).toEqual([['start_date', 'start_tz'], ['start_date']]);
    // the untouched segment isn't written
    expect((await segmentRows(id))[0]).toEqual(before[0]);
    // the same through a segment list, for the other segment, and a booking field with it
    const again = await api('patch', `/trips/bookings/${id}`).send({ segments: asItems([s0, s1]), clear_flags: [`${s0.id}:start_tz`, 'title'] });
    expect(again.status).toBe(200);
    expect(again.body.review_flags).toEqual([]);
    expect(again.body.segments.map((s) => s.review_flags.map((f) => f.field))).toEqual([['start_date'], ['start_date']]);
  });

  it('accept clears the booking\'s flags and every segment\'s', async () => {
    const tripId = await addTrip('New York', '2027-06-01', '2027-06-10');
    const id = await flaggedDraft(tripId);
    const res = await api('post', `/trips/bookings/${id}/accept`).expect(200);
    expect(res.body).toMatchObject({ status: 'confirmed', review_flags: [] });
    expect(res.body.segments.map((s) => s.review_flags)).toEqual([[], []]);
    expect((await pool.query('SELECT review_flags FROM trip_bookings WHERE id = $1', [id])).rows[0].review_flags).toBeNull();
    expect((await segmentRows(id)).map((s) => s.review_flags)).toEqual([null, null]);
  });

  it('shift moves every segment by the days sent, answers the booking and audits the count', async () => {
    const tripId = await addTrip('New York', '2027-06-01', '2027-06-10');
    const id = await flaggedDraft(tripId);
    const res = await api('post', `/trips/bookings/${id}/shift`).send({ days: 3 });
    expect(res.status).toBe(200);
    expect(res.body.segments.map((s) => [s.start_date, s.start_time, s.end_date, s.end_time])).toEqual([
      ['2027-06-05', '10:00', '2027-06-05', '13:00'], ['2027-06-12', '10:00', '2027-06-12', '22:00']]);
    // date-check flags go; the others stay
    expect(res.body.segments.map((s) => s.review_flags.map((f) => f.reason))).toEqual([['zone-fallback'], ['zone-country']]);
    expect((await auditRows()).filter((r) => r.action === 'trips.booking.shift'))
      .toEqual([{ action: 'trips.booking.shift', entity_type: 'trip_booking', entity_id: id, detail: { actor: 'db-test', days: 3 } }]);
    expect((await api('post', '/trips/bookings/99999999-9999-4999-8999-999999999999/shift').send({ days: 1 })).status).toBe(404);
  });
});

// ── The trips list's type counts and next segment (#759)
describe('listTrips: type_counts and next_segment', () => {
  beforeEach(resetWorkspace);

  const HOUR = 60 * 60 * 1000;
  // The local date and HH:MM in a zone, `ms` from now (seconds dropped)
  const localAt = (ms, tz) => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(Date.now() + ms)).map((p) => [p.type, p.value]));
    return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
  };
  const listed = async (tripId) => (await listTrips(pool)).find((t) => t.id === tripId);

  it('type_counts counts confirmed bookings by type, tour included; a draft adds nothing', async () => {
    const tripId = await addTrip('Counts');
    for (const type of ['flight', 'flight', 'stay', 'tour', 'car']) await addBooking({ tripId, type });
    await addBooking({ tripId, type: 'flight', status: 'draft' });
    expect((await listed(tripId)).type_counts).toEqual({ flight: 2, transport: 0, stay: 1, car: 1, activity: 0, tour: 1, other: 0 });
  });

  it('type_counts is all zeros for a trip with no bookings', async () => {
    const tripId = await addTrip('Empty');
    expect((await listed(tripId)).type_counts).toEqual({ flight: 0, transport: 0, stay: 0, car: 0, activity: 0, tour: 0, other: 0 });
    expect((await listed(tripId)).next_segment).toBeNull();
  });

  it('an under-way flight comes before a stay check-in in 2 h', async () => {
    const tripId = await addTrip('Under way');
    const tz = 'Europe/London';
    const [off, land, checkin] = [localAt(-HOUR, tz), localAt(HOUR, tz), localAt(2 * HOUR, tz)];
    await addBooking({ tripId, type: 'stay', startDate: checkin.date, startTime: checkin.time, startTz: tz });
    const flightId = await addBooking({ tripId, type: 'flight', title: 'Out', startDate: off.date, startTime: off.time, startTz: tz,
      endDate: land.date, endTime: land.time, endTz: tz });
    await pool.query("UPDATE trip_segments SET start_place_name = 'Gatwick' WHERE booking_id = $1", [flightId]);
    const times = (await pool.query('SELECT start_at, end_at FROM trip_segment_times WHERE booking_id = $1', [flightId])).rows[0];
    expect((await listed(tripId)).next_segment).toEqual({
      booking_id: flightId, booking_type: 'flight', booking_title: 'Out', kind: 'flight',
      start_date: off.date, start_time: off.time, start_tz: tz, end_date: land.date, end_time: land.time, end_tz: tz,
      start_place_name: 'Gatwick', start_utc: times.start_at.toISOString(), end_utc: times.end_at.toISOString(),
    });
  });

  // A long span (Ruling 23): a 4-day activity started 2 days ago, so it always
  // starts before the others and only the ordering rule can put them first
  const addFestival = (tripId, tz) => {
    const [from, to] = [localAt(-48 * HOUR, tz), localAt(48 * HOUR, tz)];
    return addBooking({ tripId, type: 'activity', title: 'Festival', startDate: from.date, startTime: from.time, startTz: tz,
      endDate: to.date, endTime: to.time, endTz: tz });
  };
  const addFlight = (tripId, tz, fromMs, toMs) => {
    const [off, land] = [localAt(fromMs, tz), localAt(toMs, tz)];
    return addBooking({ tripId, type: 'flight', startDate: off.date, startTime: off.time, startTz: tz,
      endDate: land.date, endTime: land.time, endTz: tz });
  };

  it('an under-way flight (24 h or less) comes before a longer span under way that started earlier', async () => {
    const tripId = await addTrip('Two under way');
    const tz = 'Europe/London';
    await addFestival(tripId, tz);
    const flightId = await addFlight(tripId, tz, -HOUR, HOUR);
    expect((await listed(tripId)).next_segment).toMatchObject({ booking_id: flightId, kind: 'flight' });
  });

  it('a span under way for more than 24 h gives way to a timed start within 3 h (Ruling 23)', async () => {
    const tripId = await addTrip('Festival and flight');
    const tz = 'Europe/London';
    await addFestival(tripId, tz);
    const flightId = await addFlight(tripId, tz, HOUR, 3 * HOUR);
    expect((await listed(tripId)).next_segment).toMatchObject({ booking_id: flightId, kind: 'flight' });
  });

  it('a span under way for more than 24 h is next when nothing timed starts within 3 h, with its end_utc', async () => {
    const tripId = await addTrip('Festival first');
    const tz = 'Europe/London';
    const festivalId = await addFestival(tripId, tz);
    await addFlight(tripId, tz, 4 * HOUR, 6 * HOUR);
    const next = (await listed(tripId)).next_segment;
    const times = (await pool.query('SELECT end_at FROM trip_segment_times WHERE booking_id = $1', [festivalId])).rows[0];
    expect(next).toMatchObject({ booking_id: festivalId, kind: 'activity', end_utc: times.end_at.toISOString() });
  });

  // The edges (Ruling 23): the 24 h cap is on the span's own length, so it is
  // exact; the 3 h window moves with now() and times have minute precision, so
  // it is checked a minute inside and a minute outside
  it('a span of exactly 24 h under way is still short and beats a flight in 1 h; 24 h 1 min gives way', async () => {
    const tz = 'Europe/London';
    const span = async (name, lengthMin) => {
      const tripId = await addTrip(name);
      const from = localAt(-HOUR, 'UTC');
      const startMs = Date.parse(`${from.date}T${from.time}:00Z`);
      const end = new Date(startMs + lengthMin * 60 * 1000).toISOString();
      const spanId = await addBooking({ tripId, type: 'activity', startDate: from.date, startTime: from.time, startTz: 'UTC',
        endDate: end.slice(0, 10), endTime: end.slice(11, 16), endTz: 'UTC' });
      const flightId = await addFlight(tripId, tz, HOUR, 2 * HOUR);
      return { next: (await listed(tripId)).next_segment, spanId, flightId };
    };
    const exact = await span('Exactly a day', 24 * 60);
    expect(exact.next.booking_id).toBe(exact.spanId);
    const over = await span('A day and a minute', 24 * 60 + 1);
    expect(over.next.booking_id).toBe(over.flightId);
  });

  it('a timed start 179 min away is inside the 3 h window; 182 min away is not', async () => {
    const tz = 'Europe/London';
    const inside = await addTrip('Inside the window');
    await addFestival(inside, tz);
    const soon = await addFlight(inside, tz, 179 * 60 * 1000, 240 * 60 * 1000);
    expect((await listed(inside)).next_segment.booking_id).toBe(soon);
    const outside = await addTrip('Outside the window');
    const festivalId = await addFestival(outside, tz);
    await addFlight(outside, tz, 182 * 60 * 1000, 240 * 60 * 1000);
    expect((await listed(outside)).next_segment.booking_id).toBe(festivalId);
  });

  it('across zones: Tokyo 09:00 local (00:00Z) is next ahead of London 08:00 local (08:00Z) the same date', async () => {
    const tripId = await addTrip('Zones');
    const date = localAt(30 * 24 * HOUR, 'UTC').date;   // a winter or summer date: Tokyo is always ahead of London
    const london = await addBooking({ tripId, type: 'activity', startDate: date, startTime: '08:00', startTz: 'Europe/London' });
    const tokyo = await addBooking({ tripId, type: 'activity', startDate: date, startTime: '09:00', startTz: 'Asia/Tokyo' });
    const next = (await listed(tripId)).next_segment;
    expect(next).toMatchObject({ booking_id: tokyo, start_time: '09:00', start_tz: 'Asia/Tokyo' });
    expect(next.booking_id).not.toBe(london);
  });

  it('a date-only stay starting tomorrow is next when nothing timed is sooner, with start_time null', async () => {
    const tripId = await addTrip('Date only');
    const tz = 'Asia/Tokyo';
    const tomorrow = localAt(24 * HOUR, tz).date;
    const later = localAt(72 * HOUR, tz);
    await addBooking({ tripId, type: 'activity', startDate: later.date, startTime: later.time, startTz: tz });
    const stay = await addBooking({ tripId, type: 'stay', startDate: tomorrow, startTime: null, startTz: tz,
      endDate: later.date, endTz: tz });
    expect((await listed(tripId)).next_segment).toMatchObject({ booking_id: stay, start_date: tomorrow, start_time: null, kind: 'stay' });
    const noEnd = await addTrip('No end');
    await addBooking({ tripId: noEnd, type: 'activity', startDate: tomorrow, startTime: '10:00', startTz: tz });
    expect((await listed(noEnd)).next_segment.end_utc).toBeNull();
  });

  it('a stay under way over several nights is never next, not even its check-out', async () => {
    const tripId = await addTrip('Stay under way');
    const tz = 'Europe/Paris';
    const [checkin, checkout] = [localAt(-48 * HOUR, tz), localAt(24 * HOUR, tz)];
    await addBooking({ tripId, type: 'stay', startDate: checkin.date, startTime: checkin.time, startTz: tz,
      endDate: checkout.date, endTime: checkout.time, endTz: tz });
    expect((await listed(tripId)).next_segment).toBeNull();
  });

  it('is null when every segment has ended', async () => {
    const tripId = await addTrip('Over');
    const tz = 'Europe/London';
    const [start, end] = [localAt(-3 * HOUR, tz), localAt(-HOUR, tz)];
    await addBooking({ tripId, type: 'flight', startDate: start.date, startTime: start.time, startTz: tz,
      endDate: end.date, endTime: end.time, endTz: tz });
    expect((await listed(tripId)).next_segment).toBeNull();
  });

  it('is null when only drafts are ahead', async () => {
    const tripId = await addTrip('Drafts');
    const soon = localAt(2 * HOUR, 'Europe/London');
    await addBooking({ tripId, type: 'flight', status: 'draft', startDate: soon.date, startTime: soon.time });
    expect((await listed(tripId)).next_segment).toBeNull();
  });

  it('no trip row carries a reference, notes or an address', async () => {
    const tripId = await addTrip('Private');
    const soon = localAt(2 * HOUR, 'Europe/London');
    const id = await addBooking({ tripId, type: 'activity', startDate: soon.date, startTime: soon.time });
    await pool.query("UPDATE trip_bookings SET reference = 'REF123', notes = 'private' WHERE id = $1", [id]);
    await pool.query("UPDATE trip_segments SET start_address = '1 Made-up St', end_address = '2 Made-up St' WHERE booking_id = $1", [id]);
    const text = JSON.stringify(await listTrips(pool));
    for (const key of ['reference', 'notes', 'start_address', 'end_address']) expect(text).not.toContain(`"${key}"`);
    expect(text).not.toContain('REF123');
  });
});
