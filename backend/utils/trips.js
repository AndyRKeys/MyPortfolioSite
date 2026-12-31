/**
 * Trip queries (#731), shared by routes/trips.js and the mail check.
 *
 * A booking's times are local wall-clock time plus an IANA zone; the instant is
 * start_local AT TIME ZONE start_tz. Dates and local times are returned as
 * text (to_char), so pg never turns them into JavaScript dates and shifts them.
 */
import { pool } from '../db/pool.js';
import { ukDate } from './ukDate.js';
import { BookingReviewFlagsSchema, flagFitsKind } from '../middleware/validate.js';

// ── Errors

// A request the database refused for a reason the client can fix: the route
// answers `status` with `{ error: message }` instead of a 500
export class TripRequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ── Trips

const SELECT_TRIP = `
  SELECT t.id, t.name, to_char(t.start_date, 'YYYY-MM-DD') AS start_date, to_char(t.end_date, 'YYYY-MM-DD') AS end_date,
         t.note, t.created_at, t.updated_at,
         (SELECT count(*)::int FROM trip_bookings b WHERE b.trip_id = t.id AND b.status = 'confirmed') AS booking_count,
         (SELECT count(*)::int FROM trip_bookings b WHERE b.trip_id = t.id AND b.status = 'draft') AS draft_count
  FROM trips t`;

// Current and upcoming trips (ending today or later) by start date, then past
// trips newest first. today: YYYY-MM-DD, the UK date by default.
export async function listTrips(db = pool, { today = ukDate() } = {}) {
  const { rows } = await db.query(
    `${SELECT_TRIP}
     ORDER BY t.end_date < $1::date,
              CASE WHEN t.end_date >= $1::date THEN t.start_date END ASC,
              t.start_date DESC, t.created_at, t.id`,
    [today],
  );
  return rows;
}

export async function getTripRow(id, db = pool) {
  const { rows } = await db.query(`${SELECT_TRIP} WHERE t.id = $1`, [id]);
  return rows[0] ?? null;
}

// The trip and its bookings (confirmed and drafts) in real-time order
export async function getTrip(id, db = pool) {
  const trip = await getTripRow(id, db);
  if (!trip) return null;
  const { rows } = await db.query(
    `${SELECT_BOOKING} WHERE b.trip_id = $1 ORDER BY start_utc, b.created_at, b.id`,
    [id],
  );
  return { trip, bookings: rows };
}

// Inserts one trip inside the caller's transaction; returns its id. body is
// CreateTripSchema's output. isSample is set only by the dev seed (#616),
// never from a request.
export async function insertTrip(client, { name, start_date, end_date, note }, { isSample = false } = {}) {
  const { rows } = await client.query(
    'INSERT INTO trips (name, start_date, end_date, note, is_sample) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [name, start_date, end_date, note || null, isSample],
  );
  return rows[0].id;
}

// The trip whose dates cover the booking's local start date; if several, the
// shortest, then the earliest created. The local date is the date in the
// booking's own zone, so startTz isn't needed to find it; it is part of the
// signature so the mail check passes the booking as it has it. A dev sample
// trip (is_sample) never matches: Remove samples would delete an emailed
// draft with it, so such a draft stays unfiled instead.
export async function matchTrip(db, startLocal, startTz) {
  const { rows } = await db.query(
    `SELECT id FROM trips
     WHERE start_date <= $1::timestamp::date AND end_date >= $1::timestamp::date
       AND NOT is_sample
     ORDER BY end_date - start_date, created_at, id
     LIMIT 1`,
    [startLocal],
  );
  return rows[0]?.id ?? null;
}

// ── Bookings

const SELECT_BOOKING = `
  SELECT b.id, b.trip_id, b.type, b.status, b.title, b.provider, b.reference,
         to_char(b.start_local, 'YYYY-MM-DD"T"HH24:MI') AS start_local, b.start_tz,
         to_char(b.end_local, 'YYYY-MM-DD"T"HH24:MI') AS end_local, b.end_tz,
         (b.start_local AT TIME ZONE b.start_tz) AS start_utc,
         (b.end_local AT TIME ZONE b.end_tz) AS end_utc,
         b.start_place_name, b.start_address, b.start_lat, b.start_lng,
         b.end_place_name, b.end_address, b.end_lat, b.end_lng,
         b.notes, b.details, COALESCE(b.review_flags, '[]'::jsonb) AS review_flags,
         b.source, b.source_message_id, b.created_at, b.updated_at,
         (SELECT t.name FROM trips t WHERE t.id = b.trip_id) AS trip_name
  FROM trip_bookings b`;

export async function getBooking(id, db = pool) {
  const { rows } = await db.query(`${SELECT_BOOKING} WHERE b.id = $1`, [id]);
  return rows[0] ?? null;
}

// Every draft, filed or not, in real-time order
export async function listDrafts(db = pool) {
  const { rows } = await db.query(
    `${SELECT_BOOKING} WHERE b.status = 'draft' ORDER BY start_utc, b.created_at, b.id`,
  );
  return rows;
}

// A place body ({ name, address, lat, lng }, or null) as its four columns
const PLACE_KEYS = { name: 'place_name', address: 'address', lat: 'lat', lng: 'lng' };
function placeColumns(prefix, place) {
  const out = {};
  for (const [key, column] of Object.entries(PLACE_KEYS)) out[`${prefix}_${column}`] = place?.[key] ?? null;
  return out;
}

// The columns a booking body sets: only the fields present, so an update keeps
// the rest. A sent place replaces the whole place.
export function bookingColumns(body) {
  const out = {};
  for (const key of ['trip_id', 'type', 'title', 'provider', 'reference', 'start_local', 'start_tz',
    'end_local', 'end_tz', 'notes', 'details']) {
    if (key in body) out[key] = body[key] ?? null;
  }
  if ('start_place' in body) Object.assign(out, placeColumns('start', body.start_place));
  if ('end_place' in body) Object.assign(out, placeColumns('end', body.end_place));
  return out;
}

const END_BEFORE_START = "The end can't be before the start";

// ── Review flags (migration 014)

// Validated flags as stored: null when there are none. Throws on an unknown
// field or reason, or a bad shape (a bug in the mail check, never a client's
// input). A details flag for a key the booking's type lacks is left out: the
// form couldn't show it, so it would be counted but never cleared.
function storedFlags(flags, type) {
  const parsed = BookingReviewFlagsSchema.parse(flags ?? []).filter((f) => flagFitsKind(f.field, type));
  return parsed.length ? JSON.stringify(parsed) : null;
}

const PLACE_FIELDS = ['place_name', 'address', 'lat', 'lng'];
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// Whether a flagged field's value differs between two full column sets:
// 'start_place' and 'end_place' by their four columns, 'details.<key>' by
// that key alone, anything else by its column
function fieldChanged(field, before, after) {
  if (field === 'start_place' || field === 'end_place') {
    const prefix = field.slice(0, -'_place'.length);
    return PLACE_FIELDS.some((col) => !same(before[`${prefix}_${col}`], after[`${prefix}_${col}`]));
  }
  if (field.startsWith('details.')) {
    const key = field.slice('details.'.length);
    return !same(before.details?.[key], after.details?.[key]);
  }
  return Object.hasOwn(after, field) && !same(before[field], after[field]);
}

// The flags left after an edit: a field whose value changed loses its flags,
// and so does each field named in clearFlags (['*']: every field), and each
// details flag the new type has no box for. before and after are full column
// sets (lockBooking's row, merged with the changes).
export function flagsAfterEdit(flags, before, after, clearFlags = []) {
  if (clearFlags.includes('*')) return [];
  const cleared = new Set(clearFlags);
  const type = after.type ?? before.type;
  return (Array.isArray(flags) ? flags : []).filter((f) =>
    !cleared.has(f.field) && !fieldChanged(f.field, before, after) && flagFitsKind(f.field, type));
}

// Inserts one booking inside the caller's transaction; returns its id. body is
// CreateBookingSchema's output; tripId null only for a draft. The statement refuses an end before the start
// in real time, and evaluates the start zone so PostgreSQL checks it.
// reviewFlags ([{ field, reason }], from the mail check) are kept only for an
// email booking, and must pass BookingReviewFlagsSchema.
export async function insertBooking(client, tripId, body, {
  status = 'confirmed', source = 'manual', sourceMessageId = null, reviewFlags = null,
} = {}) {
  if (tripId === null && status !== 'draft') throw new TripRequestError(400, 'A confirmed booking must be on a trip');
  const c = { ...placeColumns('start', null), ...placeColumns('end', null), ...bookingColumns(body) };
  const flags = source === 'email' ? storedFlags(reviewFlags, c.type) : null;
  const { rows } = await client.query(
    `INSERT INTO trip_bookings (trip_id, type, status, title, provider, reference, start_local, start_tz, end_local, end_tz,
       start_place_name, start_address, start_lat, start_lng, end_place_name, end_address, end_lat, end_lng,
       notes, details, source, source_message_id, review_flags)
     SELECT $1::uuid, $2::text, $3::text, $4::text, $5::text, $6::text, $7::timestamp, $8::text, $9::timestamp, $10::text,
            $11::text, $12::text, $13::float8, $14::float8, $15::text, $16::text, $17::float8, $18::float8,
            $19::text, $20::jsonb, $21::text, $22::text, $23::jsonb
     WHERE ($7::timestamp AT TIME ZONE $8::text) IS NOT NULL
       AND ($9::timestamp IS NULL OR ($9::timestamp AT TIME ZONE $10::text) >= ($7::timestamp AT TIME ZONE $8::text))
     RETURNING id`,
    [tripId, c.type, status, c.title, c.provider ?? null, c.reference ?? null, c.start_local, c.start_tz,
      c.end_local ?? null, c.end_tz ?? null,
      c.start_place_name, c.start_address, c.start_lat, c.start_lng, c.end_place_name, c.end_address, c.end_lat, c.end_lng,
      c.notes ?? null, JSON.stringify(c.details ?? {}), source, sourceMessageId, flags],
  );
  if (!rows.length) throw new TripRequestError(400, END_BEFORE_START);
  return rows[0].id;
}

// The stored row as columns, locked for an update in the caller's transaction
export async function lockBooking(client, id) {
  const { rows } = await client.query(
    `SELECT id, trip_id, type, status, title, provider, reference,
            to_char(start_local, 'YYYY-MM-DD"T"HH24:MI') AS start_local, start_tz,
            to_char(end_local, 'YYYY-MM-DD"T"HH24:MI') AS end_local, end_tz,
            start_place_name, start_address, start_lat, start_lng,
            end_place_name, end_address, end_lat, end_lng, notes, details, review_flags
     FROM trip_bookings WHERE id = $1 FOR UPDATE`,
    [id],
  );
  return rows[0] ?? null;
}

// Writes every column of `c` (a full set, stored merged with changes, and
// review_flags: what flagsAfterEdit left) to the booking. Same real-time end check as insertBooking; the row is locked, so
// no row back means the end is before the start.
export async function updateBooking(client, id, c) {
  const { rows } = await client.query(
    `UPDATE trip_bookings
     SET trip_id = $2::uuid, type = $3::text, title = $4::text, provider = $5::text, reference = $6::text,
         start_local = $7::timestamp, start_tz = $8::text, end_local = $9::timestamp, end_tz = $10::text,
         start_place_name = $11::text, start_address = $12::text, start_lat = $13::float8, start_lng = $14::float8,
         end_place_name = $15::text, end_address = $16::text, end_lat = $17::float8, end_lng = $18::float8,
         notes = $19::text, details = $20::jsonb, review_flags = $21::jsonb, updated_at = now()
     WHERE id = $1
       AND ($7::timestamp AT TIME ZONE $8::text) IS NOT NULL
       AND ($9::timestamp IS NULL OR ($9::timestamp AT TIME ZONE $10::text) >= ($7::timestamp AT TIME ZONE $8::text))
     RETURNING id`,
    [id, c.trip_id, c.type, c.title, c.provider, c.reference, c.start_local, c.start_tz, c.end_local, c.end_tz,
      c.start_place_name, c.start_address, c.start_lat, c.start_lng, c.end_place_name, c.end_address, c.end_lat, c.end_lng,
      c.notes, JSON.stringify(c.details ?? {}), c.review_flags?.length ? JSON.stringify(c.review_flags) : null],
  );
  if (!rows.length) throw new TripRequestError(400, END_BEFORE_START);
}
