/**
 * Migration 016 (#768): flat trip bookings become booking → segment.
 *
 * Builds a database at 015 (fixtures/schema-015.sql, dev's schema.sql before
 * 016) in its own PostgreSQL schema, fills it with made-up flat bookings of
 * every type, applies 016 twice and checks each booking became one segment
 * with the same id, its review flags split between the two, and that
 * re-applying today's schema.sql afterwards changes nothing.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFile } from 'fs/promises';
import pg from 'pg';
import { pool } from '../../db/pool.js';

const SCHEMA = 'migration_016';
const SCHEMA_SQL_ONLY = 'migration_016_schema_sql';
const sqlAt = (path) => readFile(new URL(path, import.meta.url), 'utf8');

let db;
let schemaDb;

// Flat bookings as 015 stored them, one per type (made up)
const BOOKINGS = [
  { id: '00000000-0000-4000-8000-000000000001', type: 'flight', title: 'Flight out', start: '2027-03-15T14:05', tz: 'Europe/London',
    end: '2027-03-15T17:20', endTz: 'Europe/Paris', startPlace: ['Airport A', '1 Runway Road', 51.5, -0.4], endPlace: ['Airport B', null, 49.0, 2.5],
    details: { flight_number: 'XX123', seat: '12A' },
    flags: [{ field: 'start_local', reason: 'zone-model' }, { field: 'start_tz', reason: 'zone-fallback' },
            { field: 'details.seat', reason: 'dropped' }, { field: 'title', reason: 'title-subject' }] },
  { id: '00000000-0000-4000-8000-000000000002', type: 'transport', title: 'Train', start: '2027-03-16T09:00', tz: 'Europe/Paris',
    end: null, endTz: null, startPlace: ['Station', null, null, null], endPlace: null, details: {},
    flags: [{ field: 'start_place', reason: 'dropped' }, { field: 'start_local', reason: 'time-assumed' }] },
  { id: '00000000-0000-4000-8000-000000000003', type: 'stay', title: 'Hotel', start: '2027-03-16T15:00', tz: 'Europe/Paris',
    end: '2027-03-18T11:00', endTz: 'Europe/Paris', startPlace: ['Hotel', '2 Main Street', 48.85, 2.35], endPlace: null,
    details: { room_type: 'Double' }, flags: [{ field: 'end_local', reason: 'time-assumed' }, { field: 'end_tz', reason: 'zone-country' }] },
  { id: '00000000-0000-4000-8000-000000000004', type: 'car', title: 'Car hire', start: '2027-03-18T12:00', tz: 'Europe/Paris',
    end: '2027-03-20T12:00', endTz: 'Europe/Paris', startPlace: null, endPlace: ['Depot', null, null, null], details: {},
    flags: [{ field: 'end_place', reason: 'dropped' }, { field: 'end_local', reason: 'date-check' }] },
  { id: '00000000-0000-4000-8000-000000000005', type: 'activity', title: 'Museum', start: '2027-03-19T00:00', tz: 'Europe/Paris',
    end: null, endTz: null, startPlace: null, endPlace: null, details: {}, flags: [] },
  { id: '00000000-0000-4000-8000-000000000006', type: 'other', title: 'Note', start: '2027-03-20T08:30', tz: 'Europe/Paris',
    end: null, endTz: null, startPlace: null, endPlace: null, details: { note: 'x' }, flags: null },
];
const byId = (rows) => Object.fromEntries(rows.map((r) => [r.id, r]));

async function insertFlat(db, b) {
  const [sName, sAddr, sLat, sLng] = b.startPlace ?? [];
  const [eName, eAddr, eLat, eLng] = b.endPlace ?? [];
  await db.query(
    `INSERT INTO trip_bookings (id, trip_id, type, title, start_local, start_tz, end_local, end_tz,
       start_place_name, start_address, start_lat, start_lng, end_place_name, end_address, end_lat, end_lng,
       details, review_flags, source)
     VALUES ($1, (SELECT id FROM trips), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, 'email')`,
    [b.id, b.type, b.title, b.start, b.tz, b.end, b.endTz, sName, sAddr, sLat, sLng, eName, eAddr, eLat, eLng,
     b.details, b.flags === null ? null : JSON.stringify(b.flags)],
  );
}

const segments = async (on = db) => byId((await on.query(
  `SELECT id, booking_id, position, kind, start_date::text, start_time::text, start_tz, end_date::text, end_time::text, end_tz,
          start_place_name, start_address, start_city, start_country, start_lat, start_lng,
          end_place_name, end_address, end_city, end_country, end_lat, end_lng, details, review_flags
   FROM trip_segments`)).rows);

const dump = async () => ({
  segments: (await db.query('SELECT * FROM trip_segments ORDER BY id')).rows,
  bookings: (await db.query('SELECT * FROM trip_bookings ORDER BY id')).rows,
});

// A database at 015 with the flat bookings, in its own PostgreSQL schema
async function databaseAt015(schema) {
  await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await pool.query(`CREATE SCHEMA ${schema}`);
  const at015 = new pg.Pool({
    host:     process.env.DB_HOST || 'localhost',
    port:     parseInt(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME || 'portfolio_db',
    user:     process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD,
    options:  `-c search_path=${schema}`,
    max:      1,
  });
  await at015.query(await sqlAt('./fixtures/schema-015.sql'));
  await at015.query(`INSERT INTO trips (name, start_date, end_date) VALUES ('Test trip', '2027-03-15', '2027-03-20')`);
  for (const b of BOOKINGS) await insertFlat(at015, b);
  return at015;
}

beforeAll(async () => {
  await pool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto SCHEMA public');
  db = await databaseAt015(SCHEMA);
  await db.query(`INSERT INTO trip_mail_log (message_id, outcome) VALUES ('m-1', 'imported')`);
  await db.query(`INSERT INTO notification_sends (kind, item_id, for_date, state)
                  VALUES ('trip-booking', $1, '2027-03-15', 'sent')`, [BOOKINGS[0].id]);
  const migration = await sqlAt('../../db/migrations/016_trip_segments.sql');
  await db.query(migration);
  await db.query(migration); // re-runnable
});

afterAll(async () => {
  await db?.end();
  await schemaDb?.end();
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA}, ${SCHEMA_SQL_ONLY} CASCADE`);
  await pool.end();
});

describe('migration 016', () => {
  it('copies each booking into one segment with the same id', async () => {
    const segs = await segments();
    expect(Object.keys(segs).sort()).toEqual(BOOKINGS.map((b) => b.id));
    for (const b of BOOKINGS) {
      expect(segs[b.id]).toMatchObject({ booking_id: b.id, position: 0, kind: b.type, start_tz: b.tz, end_tz: b.endTz, details: b.details });
    }
  });

  it('splits date and time, and keeps the places', async () => {
    const segs = await segments();
    expect(segs[BOOKINGS[0].id]).toMatchObject({
      start_date: '2027-03-15', start_time: '14:05:00', end_date: '2027-03-15', end_time: '17:20:00',
      start_place_name: 'Airport A', start_address: '1 Runway Road', start_lat: 51.5, start_lng: -0.4, start_city: null, start_country: null,
      end_place_name: 'Airport B', end_address: null, end_lat: 49.0, end_lng: 2.5, end_city: null, end_country: null,
    });
    expect(segs[BOOKINGS[3].id]).toMatchObject({ start_place_name: null, end_place_name: 'Depot' });
    // Midnight is a real time unless it was flagged as assumed
    expect(segs[BOOKINGS[4].id]).toMatchObject({ start_date: '2027-03-19', start_time: '00:00:00', end_date: null, end_time: null });
  });

  it('moves segment-field flags to the segment, renaming start_local and end_local', async () => {
    const segs = await segments();
    expect(segs[BOOKINGS[0].id].review_flags).toEqual([
      { field: 'start_date', reason: 'zone-model' }, { field: 'start_tz', reason: 'zone-fallback' },
      { field: 'details.seat', reason: 'dropped' },
    ]);
    expect(segs[BOOKINGS[3].id].review_flags).toEqual([{ field: 'end_place', reason: 'dropped' }, { field: 'end_date', reason: 'date-check' }]);
    expect(segs[BOOKINGS[4].id].review_flags).toBeNull();
    expect(segs[BOOKINGS[5].id].review_flags).toBeNull();
  });

  it('clears an assumed time and drops its flag', async () => {
    const segs = await segments();
    expect(segs[BOOKINGS[1].id]).toMatchObject({ start_date: '2027-03-16', start_time: null, review_flags: [{ field: 'start_place', reason: 'dropped' }] });
    expect(segs[BOOKINGS[2].id]).toMatchObject({ end_date: '2027-03-18', end_time: null, start_time: '15:00:00',
      review_flags: [{ field: 'end_tz', reason: 'zone-country' }] });
  });

  it('keeps booking-level flags on the booking', async () => {
    const bookings = byId((await db.query('SELECT id, title, review_flags FROM trip_bookings')).rows);
    expect(bookings[BOOKINGS[0].id]).toMatchObject({ title: 'Flight out', review_flags: [{ field: 'title', reason: 'title-subject' }] });
    expect(bookings[BOOKINGS[1].id].review_flags).toBeNull();
    expect(bookings[BOOKINGS[5].id].review_flags).toBeNull();
  });

  it('leaves existing reminder claims matching a segment id', async () => {
    const { rows } = await db.query(
      `SELECT s.id FROM notification_sends n JOIN trip_segments s ON s.id = n.item_id WHERE n.kind = 'trip-booking'`);
    expect(rows).toEqual([{ id: BOOKINGS[0].id }]);
  });

  it('drops the moved columns and adds days and booking_count', async () => {
    const cols = async (table) => (await db.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2`, [SCHEMA, table],
    )).rows.map((r) => r.column_name);
    const booking = await cols('trip_bookings');
    for (const gone of ['start_local', 'start_tz', 'end_local', 'end_tz', 'start_place_name', 'start_address', 'start_lat',
      'start_lng', 'end_place_name', 'end_address', 'end_lat', 'end_lng', 'details']) expect(booking).not.toContain(gone);
    expect(booking).toContain('days');
    expect(await cols('trip_mail_log')).toContain('booking_count');
    const { rows } = await db.query('SELECT booking_count FROM trip_mail_log');
    expect(rows).toEqual([{ booking_count: null }]);
  });

  it('gives each segment its instants in trip_segment_times', async () => {
    const { rows } = await db.query(
      `SELECT segment_id, booking_id, start_at, end_at, start_timed, end_timed FROM trip_segment_times WHERE segment_id = ANY($1) ORDER BY segment_id`,
      [[BOOKINGS[0].id, BOOKINGS[1].id]]);
    expect(rows).toEqual([
      { segment_id: BOOKINGS[0].id, booking_id: BOOKINGS[0].id, start_at: new Date('2027-03-15T14:05:00Z'),
        end_at: new Date('2027-03-15T16:20:00Z'), start_timed: true, end_timed: true },
      // Date only: the start of that local day
      { segment_id: BOOKINGS[1].id, booking_id: BOOKINGS[1].id, start_at: new Date('2027-03-15T23:00:00Z'),
        end_at: null, start_timed: false, end_timed: false },
    ]);
  });

  it('accepts a tour booking and enforces the segment checks', async () => {
    const { rows: [tour] } = await db.query(
      `INSERT INTO trip_bookings (type, title) VALUES ('tour', 'A tour') RETURNING id`);
    const seg = (cols, vals) => db.query(
      `INSERT INTO trip_segments (booking_id, position, kind, start_date, start_tz${cols}) VALUES ($1, $2, $3, '2027-04-01', 'UTC'${vals})`,
      [tour.id, 0, 'stay']);
    await expect(seg(', end_date', `, '2027-04-02'`)).rejects.toMatchObject({ code: '23514' });  // end_date without end_tz
    await expect(seg(', end_time', `, '10:00'`)).rejects.toMatchObject({ code: '23514' });       // end_time without end_date
    await expect(db.query(`INSERT INTO trip_segments (booking_id, position, kind, start_date, start_tz) VALUES ($1, -1, 'stay', '2027-04-01', 'UTC')`,
      [tour.id])).rejects.toMatchObject({ code: '23514' });
    await expect(db.query(`INSERT INTO trip_segments (booking_id, position, kind, start_date, start_tz) VALUES ($1, 0, 'tour', '2027-04-01', 'UTC')`,
      [tour.id])).rejects.toMatchObject({ code: '23514' });                                    // a tour stop is a stay
    await seg('', '');
    await expect(seg('', '')).rejects.toMatchObject({ code: '23505' });                        // one segment per position
    await db.query('DELETE FROM trip_bookings WHERE id = $1', [tour.id]);                       // its segments go with it
    const { rows } = await db.query('SELECT count(*)::int AS n FROM trip_segments WHERE booking_id = $1', [tour.id]);
    expect(rows[0].n).toBe(0);
  });

  it('is left unchanged by re-applying schema.sql', async () => {
    const before = await dump();
    await db.query(await sqlAt('../../db/schema.sql'));
    expect(await dump()).toEqual(before);
  });

  it('gives the same segments when schema.sql, not the migration, meets a 015 database', async () => {
    schemaDb = await databaseAt015(SCHEMA_SQL_ONLY);
    await schemaDb.query(await sqlAt('../../db/schema.sql'));
    expect(await segments(schemaDb)).toEqual(await segments());
  });
});
