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
 * - The /trips API (Task 3): booking order by real time, matchTrip, trip
 *   order, deleting a trip with its bookings, accepting a draft, unfiling.
 */
import { describe, it, expect, beforeEach, beforeAll, afterAll } from 'vitest';
import { readFile, readdir } from 'fs/promises';
import pg from 'pg';
import { api, pool, resetWorkspace, auditRows } from './helpers.js';
import { matchTrip, listTrips, insertBooking } from '../../utils/trips.js';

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
    await upgradePool.query(
      `INSERT INTO trip_bookings (type, status, title, start_local, start_tz, source, source_message_id)
       VALUES ('flight', 'draft', 'Again', '2027-05-01 09:30', 'Europe/London', 'email', '<held@mail.test>')`);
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

// ── The /trips API
describe('/trips API', () => {
  beforeEach(async () => {
    await resetWorkspace();
    await pool.query('TRUNCATE trips, trip_bookings, trip_mail_log CASCADE');
  });

  const createTrip = async (body) => (await api('post', '/trips').send(body).expect(201)).body;
  const createBooking = async (tripId, body) => {
    const res = await api('post', `/trips/${tripId}/bookings`).send(body);
    if (res.status !== 201) throw new Error(`create failed: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body;
  };
  const NYC = { name: 'New York', start_date: '2027-06-01', end_date: '2027-06-10' };

  it('creates a trip and a booking, mapping places to columns and keeping local times as text', async () => {
    const trip = await createTrip({ ...NYC, note: 'first visit' });
    expect(trip).toMatchObject({ ...NYC, note: 'first visit', booking_count: 0, draft_count: 0 });
    const b = await createBooking(trip.id, {
      type: 'flight', title: 'LHR to JFK', start_local: '2027-06-01T22:00', start_tz: 'Europe/London',
      end_local: '2027-06-02T01:10', end_tz: 'America/New_York',
      start_place: { name: 'Heathrow', address: 'Hounslow', lat: 51.47, lng: -0.45 },
      details: { flight_number: 'BA117', colour: 'red' },
    });
    expect(b).toMatchObject({
      trip_id: trip.id, status: 'confirmed', source: 'manual', start_local: '2027-06-01T22:00', end_local: '2027-06-02T01:10',
      start_place_name: 'Heathrow', start_address: 'Hounslow', start_lat: 51.47, start_lng: -0.45, end_place_name: null,
      details: { flight_number: 'BA117' },
    });
    expect(new Date(b.start_utc).toISOString()).toBe('2027-06-01T21:00:00.000Z');
    expect(new Date(b.end_utc).toISOString()).toBe('2027-06-02T05:10:00.000Z');
    expect(await auditRows()).toEqual([
      // actor: the test token has no user id, so audit.js records its sub (no title, reference or place)
      { action: 'trips.trip.create', entity_type: 'trip', entity_id: trip.id, detail: { actor: 'db-test' } },
      { action: 'trips.booking.create', entity_type: 'trip_booking', entity_id: b.id, detail: { actor: 'db-test', type: 'flight' } },
    ]);
  });

  it('orders a trip\'s bookings by real time, across zones', async () => {
    const trip = await createTrip(NYC);
    await createBooking(trip.id, { type: 'other', title: 'London breakfast', start_local: '2027-06-02T08:00', start_tz: 'Europe/London' });
    await createBooking(trip.id, {
      type: 'flight', title: 'LHR to JFK', start_local: '2027-06-01T22:00', start_tz: 'Europe/London',
      end_local: '2027-06-02T01:10', end_tz: 'America/New_York' });
    await createBooking(trip.id, { type: 'other', title: 'Paris dinner', start_local: '2027-06-01T21:30', start_tz: 'Europe/Paris' });
    const { body } = await api('get', `/trips/${trip.id}`).expect(200);
    expect(body.trip).toMatchObject({ ...NYC, booking_count: 3 });
    expect(body.bookings.map((b) => b.title)).toEqual(['Paris dinner', 'LHR to JFK', 'London breakfast']);
  });

  it('refuses a booking that ends before it starts in real time, and allows one that only looks backwards', async () => {
    const trip = await createTrip(NYC);
    // Lands at 01:10 New York, 06:10 London: after a 22:00 London start, though 01:10 < 22:00
    await createBooking(trip.id, { type: 'flight', title: 'ok', start_local: '2027-06-01T22:00', start_tz: 'Europe/London',
      end_local: '2027-06-02T01:10', end_tz: 'America/New_York' });
    // 16:30 New York is 21:30 London: before a 22:00 London start
    const res = await api('post', `/trips/${trip.id}/bookings`).send({ type: 'flight', title: 'bad',
      start_local: '2027-06-01T22:00', start_tz: 'Europe/London', end_local: '2027-06-01T16:30', end_tz: 'America/New_York' });
    expect(res.status).toBe(400);
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM trip_bookings');
    expect(rows[0].n).toBe(1);
  });

  it('matchTrip picks the shorter of two overlapping trips and returns null outside both', async () => {
    const long = await createTrip({ name: 'Summer', start_date: '2027-06-01', end_date: '2027-06-30' });
    const short = await createTrip({ name: 'Weekend', start_date: '2027-06-12', end_date: '2027-06-14' });
    expect(await matchTrip(pool, '2027-06-13T09:00', 'Europe/London')).toBe(short.id);
    expect(await matchTrip(pool, '2027-06-14T23:30', 'Europe/London')).toBe(short.id);
    expect(await matchTrip(pool, '2027-06-20T09:00', 'Europe/London')).toBe(long.id);
    expect(await matchTrip(pool, '2027-07-01T09:00', 'Europe/London')).toBeNull();
    expect(await matchTrip(pool, '2027-05-31T23:59', 'Europe/London')).toBeNull();
  });

  it('insertBooking files a draft with no trip, and refuses a confirmed booking with no trip', async () => {
    const body = { type: 'other', title: 'x', start_local: '2027-06-02T10:00', start_tz: 'Europe/London' };
    const client = await pool.connect();
    try {
      const id = await insertBooking(client, null, body, { status: 'draft', source: 'email', sourceMessageId: '<i1@mail.test>' });
      expect((await pool.query('SELECT trip_id, status, source FROM trip_bookings WHERE id = $1', [id])).rows[0])
        .toEqual({ trip_id: null, status: 'draft', source: 'email' });
      await expect(insertBooking(client, null, body)).rejects.toMatchObject({ status: 400 });
    } finally {
      client.release();
    }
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

  it('deleting a trip with 3 bookings returns bookings: 3 and removes them', async () => {
    const trip = await createTrip(NYC);
    for (const title of ['a', 'b', 'c']) {
      await createBooking(trip.id, { type: 'other', title, start_local: '2027-06-02T10:00', start_tz: 'Europe/London' });
    }
    expect((await api('delete', `/trips/${trip.id}`).expect(200)).body).toEqual({ deleted: true, bookings: 3 });
    expect((await pool.query('SELECT count(*)::int AS n FROM trip_bookings')).rows[0].n).toBe(0);
    await api('get', `/trips/${trip.id}`).expect(404);
  });

  it('accepts a draft once, and lists drafts with their trip name', async () => {
    const trip = await createTrip(NYC);
    const draftId = await addBooking({ tripId: trip.id, type: 'stay', status: 'draft', source: 'email', messageId: '<d1@mail.test>' });
    const unfiled = await addBooking({ status: 'draft', source: 'email', messageId: '<d2@mail.test>' });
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

  it('only a draft may be moved to no trip; a draft may be filed on a trip', async () => {
    const trip = await createTrip(NYC);
    const confirmed = await createBooking(trip.id, { type: 'other', title: 'x', start_local: '2027-06-02T10:00', start_tz: 'Europe/London' });
    expect((await api('patch', `/trips/bookings/${confirmed.id}`).send({ trip_id: null })).status).toBe(400);
    expect((await pool.query('SELECT trip_id FROM trip_bookings WHERE id = $1', [confirmed.id])).rows[0].trip_id).toBe(trip.id);

    const draft = await addBooking({ tripId: trip.id, status: 'draft', source: 'email', messageId: '<d3@mail.test>' });
    expect((await api('patch', `/trips/bookings/${draft}`).send({ trip_id: null }).expect(200)).body.trip_id).toBeNull();
    expect((await api('patch', `/trips/bookings/${draft}`).send({ trip_id: trip.id }).expect(200)).body.trip_id).toBe(trip.id);
    const missing = '99999999-9999-4999-8999-999999999999';
    expect((await api('patch', `/trips/bookings/${draft}`).send({ trip_id: missing })).status).toBe(400);
  });

  it('PATCH re-parses details for the type: changing type drops keys the new type lacks', async () => {
    const trip = await createTrip(NYC);
    const b = await createBooking(trip.id, { type: 'flight', title: 'x', start_local: '2027-06-02T10:00', start_tz: 'Europe/London',
      details: { flight_number: 'BA117', seat: '12A' } });
    // details sent without type: only the stored type's keys are kept
    const kept = (await api('patch', `/trips/bookings/${b.id}`).send({ details: { seat: '14C', room_type: 'double' } }).expect(200)).body;
    expect(kept.details).toEqual({ seat: '14C' });
    const stay = (await api('patch', `/trips/bookings/${b.id}`).send({ type: 'stay' }).expect(200)).body;
    expect(stay).toMatchObject({ type: 'stay', details: {} });
    // a partial update leaves other fields alone; a sent place replaces the whole place
    const placed = (await api('patch', `/trips/bookings/${b.id}`).send({ start_place: { name: 'Hotel' } }).expect(200)).body;
    expect(placed).toMatchObject({ title: 'x', start_local: '2027-06-02T10:00', start_place_name: 'Hotel', start_lat: null });
  });

  it('PATCH refuses an end before the start, using the stored start', async () => {
    const trip = await createTrip(NYC);
    const b = await createBooking(trip.id, { type: 'other', title: 'x', start_local: '2027-06-02T10:00', start_tz: 'Europe/London' });
    const res = await api('patch', `/trips/bookings/${b.id}`).send({ end_local: '2027-06-02T09:00', end_tz: 'Europe/London' });
    expect(res.status).toBe(400);
    expect((await api('get', `/trips/${trip.id}`)).body.bookings[0].end_local).toBeNull();
  });

  it('PATCH trip refuses an end date before the stored start date', async () => {
    const trip = await createTrip(NYC);
    expect((await api('patch', `/trips/${trip.id}`).send({ end_date: '2027-05-01' })).status).toBe(400);
    expect((await api('patch', `/trips/${trip.id}`).send({ end_date: '2027-06-03' }).expect(200)).body)
      .toMatchObject({ start_date: '2027-06-01', end_date: '2027-06-03' });
  });
  // ── Review flags (migration 014)

  const FLAGS = [
    { field: 'title', reason: 'title-subject' },
    { field: 'start_tz', reason: 'zone-fallback' },
    { field: 'end_local', reason: 'time-assumed' },
    { field: 'details.seat', reason: 'dropped' },
  ];
  const DRAFT = { type: 'flight', title: 'Fwd: your flight', start_local: '2027-06-02T10:00', start_tz: 'Europe/London',
    end_local: '2027-06-02T18:00', end_tz: 'Europe/London', details: { flight_number: 'XX1' } };
  async function addFlaggedDraft(tripId = null, flags = FLAGS) {
    return insertBooking(pool, tripId, DRAFT, { status: 'draft', source: 'email', sourceMessageId: `<f${Math.random()}@mail.test>`, reviewFlags: flags });
  }
  const storedFlags = async (id) => (await pool.query('SELECT review_flags FROM trip_bookings WHERE id = $1', [id])).rows[0].review_flags;

  it('insertBooking stores review flags only for an email draft, and refuses unknown reasons', async () => {
    const trip = await createTrip(NYC);
    const draft = await addFlaggedDraft();
    expect(await storedFlags(draft)).toEqual(FLAGS);
    const manual = await insertBooking(pool, trip.id, DRAFT, { reviewFlags: FLAGS });
    expect(await storedFlags(manual)).toBeNull();
    await expect(insertBooking(pool, null, DRAFT, { status: 'draft', source: 'email', reviewFlags: [{ field: 'title', reason: 'made-up' }] }))
      .rejects.toThrow();
    const none = await addFlaggedDraft(null, []);
    expect(await storedFlags(none)).toBeNull();
    // a details flag for a key the booking's type doesn't have is never stored: the page couldn't show it
    const stay = await insertBooking(pool, null, { ...DRAFT, type: 'stay', details: {} },
      { status: 'draft', source: 'email', reviewFlags: [{ field: 'details.seat', reason: 'dropped' }, { field: 'title', reason: 'title-subject' }] });
    expect(await storedFlags(stay)).toEqual([{ field: 'title', reason: 'title-subject' }]);
  });

  it('reads include review_flags: the drafts list, the trip and one booking ([] when none)', async () => {
    const trip = await createTrip(NYC);
    const draft = await addFlaggedDraft(trip.id);
    const plain = await createBooking(trip.id, { type: 'other', title: 'x', start_local: '2027-06-03T10:00', start_tz: 'Europe/London' });
    const list = (await api('get', '/trips').expect(200)).body;
    expect(list.drafts[0]).toMatchObject({ id: draft, review_flags: FLAGS });
    const { bookings } = (await api('get', `/trips/${trip.id}`).expect(200)).body;
    expect(bookings.map((b) => [b.id, b.review_flags])).toEqual([[draft, FLAGS], [plain.id, []]]);
    expect(plain.review_flags).toEqual([]);
  });

  it('PATCH clears the flags of the fields whose value it changes, and keeps the rest', async () => {
    const draft = await addFlaggedDraft();
    // the same value is not a change: its flag stays
    let b = (await api('patch', `/trips/bookings/${draft}`).send({ title: DRAFT.title, start_tz: 'Europe/London' }).expect(200)).body;
    expect(b.review_flags).toEqual(FLAGS);
    b = (await api('patch', `/trips/bookings/${draft}`).send({ title: 'Flight XX1' }).expect(200)).body;
    expect(b.review_flags).toEqual(FLAGS.slice(1));
    // details compare key by key: a new flight number leaves the seat's flag; a seat clears it
    b = (await api('patch', `/trips/bookings/${draft}`).send({ details: { flight_number: 'XX2' } }).expect(200)).body;
    expect(b.review_flags.map((f) => f.field)).toEqual(['start_tz', 'end_local', 'details.seat']);
    b = (await api('patch', `/trips/bookings/${draft}`).send({ details: { flight_number: 'XX2', seat: '1A' } }).expect(200)).body;
    expect(b.review_flags.map((f) => f.field)).toEqual(['start_tz', 'end_local']);
    b = (await api('patch', `/trips/bookings/${draft}`).send({ end_local: '2027-06-02T19:00', end_tz: 'Europe/London' }).expect(200)).body;
    expect(b.review_flags).toEqual([{ field: 'start_tz', reason: 'zone-fallback' }]);
    b = (await api('patch', `/trips/bookings/${draft}`).send({ start_tz: 'Europe/Paris' }).expect(200)).body;
    expect(b.review_flags).toEqual([]);
    expect(await storedFlags(draft)).toBeNull();
  });

  it('a new type drops the details flags it has no box for, so the badge never counts what the form can\'t show', async () => {
    const draft = await addFlaggedDraft(null, [{ field: 'details.seat', reason: 'dropped' }, { field: 'start_tz', reason: 'zone-fallback' }]);
    const b = (await api('patch', `/trips/bookings/${draft}`).send({ type: 'stay' }).expect(200)).body;
    expect(b.review_flags).toEqual([{ field: 'start_tz', reason: 'zone-fallback' }]);
  });

  it('clear_flags clears one field\'s flags, or all with *, without changing a value', async () => {
    const draft = await addFlaggedDraft(null, [...FLAGS, { field: 'start_tz', reason: 'zone-country' }]);
    let b = (await api('patch', `/trips/bookings/${draft}`).send({ clear_flags: ['start_tz'] }).expect(200)).body;
    expect(b.review_flags.map((f) => f.field)).toEqual(['title', 'end_local', 'details.seat']);
    expect(b).toMatchObject({ title: DRAFT.title, start_tz: 'Europe/London' });
    b = (await api('patch', `/trips/bookings/${draft}`).send({ clear_flags: ['*'] }).expect(200)).body;
    expect(b.review_flags).toEqual([]);
    expect(await storedFlags(draft)).toBeNull();
    expect((await auditRows()).filter((r) => r.action === 'trips.booking.update').map((r) => r.detail))
      .toEqual([{ actor: 'db-test', type: 'flight' }, { actor: 'db-test', type: 'flight' }]);
  });

  it('a client cannot add flags, and clear_flags takes field names only', async () => {
    const trip = await createTrip(NYC);
    const made = await createBooking(trip.id, { ...DRAFT, review_flags: FLAGS });
    expect(made.review_flags).toEqual([]);
    const draft = await addFlaggedDraft(null, FLAGS.slice(0, 1));
    const b = (await api('patch', `/trips/bookings/${draft}`).send({ review_flags: FLAGS, notes: 'x' }).expect(200)).body;
    expect(b.review_flags).toEqual(FLAGS.slice(0, 1));
    for (const bad of [['x'.repeat(65)], 'title', [{ field: 'title' }], Array(41).fill('title'), []]) {
      expect((await api('patch', `/trips/bookings/${draft}`).send({ clear_flags: bad })).status).toBe(400);
    }
  });

  it('accepting a draft clears all its flags', async () => {
    const trip = await createTrip(NYC);
    const draft = await addFlaggedDraft(trip.id);
    const accepted = (await api('post', `/trips/bookings/${draft}/accept`).expect(200)).body;
    expect(accepted).toMatchObject({ status: 'confirmed', review_flags: [] });
    expect(await storedFlags(draft)).toBeNull();
  });
});
