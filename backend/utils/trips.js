/**
 * Trip queries (#731; segments #768), shared by routes/trips.js and the mail check.
 *
 * A booking (the purchase) holds one or more segments (a flight leg, a stay, a
 * tour stop). A segment's start and end are a local date, an optional local
 * time and an IANA zone; trip_segment_times gives the instants, an untimed side
 * counting from 00:00 local on its date. Dates and local times are returned as
 * text (to_char), so pg never turns them into JavaScript dates and shifts them.
 */
import { pool } from '../db/pool.js';
import { ukDate } from './ukDate.js';
import {
  BookingReviewFlagsSchema, SegmentReviewFlagsSchema, SegmentDetailsSchemas, BOOKING_REVIEW_FIELDS, BOOKING_TYPES, flagFitsKind,
} from '../middleware/validate.js';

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

const TRIP_COLUMNS = `
  t.id, t.name, to_char(t.start_date, 'YYYY-MM-DD') AS start_date, to_char(t.end_date, 'YYYY-MM-DD') AS end_date,
  t.note, t.created_at, t.updated_at,
  (SELECT count(*)::int FROM trip_bookings b WHERE b.trip_id = t.id AND b.status = 'confirmed') AS booking_count,
  (SELECT count(*)::int FROM trip_bookings b WHERE b.trip_id = t.id AND b.status = 'draft') AS draft_count`;
const SELECT_TRIP = `SELECT ${TRIP_COLUMNS} FROM trips t`;

// The list's extra fields (#759), confirmed bookings only:
// - type_counts: bookings by type (types with none are added by listTrips);
// - next_segment: the first segment still to start (a date-only start counts
//   from 00:00 local), or a flight, transport, activity or other segment under
//   way between a timed start and a timed end. Order: one under way for 24 h
//   or less; then a timed start within 3 hours; then by start, so a longer one
//   under way (a 3-day festival) comes next only when nothing timed is that
//   close (Ruling 23, as the trip page's lead card). Stays and cars under way
//   (check-out, drop-off) are left to the trip page. start_utc and end_utc
//   (null with no end) are its instants, so the page counts down without zone math.
//   Never the reference, notes or an address.
const SELECT_TRIP_LIST = `
  SELECT ${TRIP_COLUMNS},
         (SELECT json_object_agg(c.type, c.n) FROM (
            SELECT b.type, count(*)::int AS n FROM trip_bookings b
            WHERE b.trip_id = t.id AND b.status = 'confirmed' GROUP BY b.type) c) AS type_counts,
         ns.next_segment
  FROM trips t
  LEFT JOIN LATERAL (
    SELECT json_build_object(
             'booking_id', b.id, 'booking_type', b.type, 'booking_title', b.title, 'kind', s.kind,
             'start_date', to_char(s.start_date, 'YYYY-MM-DD'), 'start_time', to_char(s.start_time, 'HH24:MI'), 'start_tz', s.start_tz,
             'end_date', to_char(s.end_date, 'YYYY-MM-DD'), 'end_time', to_char(s.end_time, 'HH24:MI'), 'end_tz', s.end_tz,
             'start_place_name', s.start_place_name,
             'start_utc', to_char(st.start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'end_utc', to_char(st.end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS next_segment
    FROM trip_bookings b
    JOIN trip_segments s ON s.booking_id = b.id
    JOIN trip_segment_times st ON st.segment_id = s.id
    CROSS JOIN LATERAL (SELECT s.kind IN ('flight', 'transport', 'activity', 'other') AND st.start_timed AND st.end_timed
                               AND st.start_at <= now() AND st.end_at > now() AS under_way) u
    WHERE b.trip_id = t.id AND b.status = 'confirmed' AND (st.start_at > now() OR u.under_way)
    ORDER BY CASE WHEN u.under_way AND st.end_at - st.start_at <= interval '24 hours' THEN 0
                  WHEN st.start_timed AND st.start_at > now() AND st.start_at <= now() + interval '180 minutes' THEN 1
                  ELSE 2 END,
             st.start_at, b.created_at, s.position, b.id
    LIMIT 1
  ) ns ON true`;

const NO_TYPES = Object.fromEntries(BOOKING_TYPES.map((type) => [type, 0]));

// Current and upcoming trips (ending today or later) by start date, then past
// trips newest first, each with type_counts and next_segment. today:
// YYYY-MM-DD, the UK date by default.
export async function listTrips(db = pool, { today = ukDate() } = {}) {
  const { rows } = await db.query(
    `${SELECT_TRIP_LIST}
     ORDER BY t.end_date < $1::date,
              CASE WHEN t.end_date >= $1::date THEN t.start_date END ASC,
              t.start_date DESC, t.created_at, t.id`,
    [today],
  );
  return rows.map((row) => ({ ...row, type_counts: { ...NO_TYPES, ...row.type_counts }, next_segment: row.next_segment ?? null }));
}

export async function getTripRow(id, db = pool) {
  const { rows } = await db.query(`${SELECT_TRIP} WHERE t.id = $1`, [id]);
  return rows[0] ?? null;
}

// The trip and its bookings (confirmed and drafts, each with its segments) in
// real-time order of their first segments
export async function getTrip(id, db = pool) {
  const trip = await getTripRow(id, db);
  if (!trip) return null;
  const { rows } = await db.query(`${SELECT_BOOKING} WHERE b.trip_id = $1 ${BOOKING_ORDER}`, [id]);
  return { trip, bookings: await bookingsWithSegments(rows, db) };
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

// The trip whose dates cover a booking's first segment's start date (a local
// date, 'YYYY-MM-DD'); if several, the shortest, then the earliest created. A
// dev sample trip (is_sample) never matches: Remove samples would delete an
// emailed draft with it, so such a draft stays unfiled instead.
export async function matchTrip(db, startDate) {
  const { rows } = await db.query(
    `SELECT id FROM trips
     WHERE start_date <= $1::date AND end_date >= $1::date
       AND NOT is_sample
     ORDER BY end_date - start_date, created_at, id
     LIMIT 1`,
    [startDate],
  );
  return rows[0]?.id ?? null;
}

// ── Reads

// A booking's start is its first segment's (start_date, start_utc); end_utc
// is the latest segment end (null when no segment has one)
const SELECT_BOOKING = `
  SELECT b.id, b.trip_id, (SELECT t.name FROM trips t WHERE t.id = b.trip_id) AS trip_name,
         b.type, b.status, b.title, b.provider, b.reference, b.notes, b.days,
         COALESCE(b.review_flags, '[]'::jsonb) AS review_flags,
         b.source, b.source_message_id, b.created_at, b.updated_at,
         first.start_date, first.start_utc,
         (SELECT max(st.end_at) FROM trip_segment_times st WHERE st.booking_id = b.id) AS end_utc
  FROM trip_bookings b
  LEFT JOIN LATERAL (
    SELECT to_char(s.start_date, 'YYYY-MM-DD') AS start_date, st.start_at AS start_utc
    FROM trip_segments s JOIN trip_segment_times st ON st.segment_id = s.id
    WHERE s.booking_id = b.id ORDER BY s.position LIMIT 1
  ) first ON true`;
const BOOKING_ORDER = 'ORDER BY first.start_utc, b.created_at, b.id';

const PLACE_COLUMNS = ['place_name', 'address', 'city', 'country', 'lat', 'lng'];
const placeSelect = (side) => PLACE_COLUMNS.map((col) => `s.${side}_${col}`).join(', ');

// A segment's columns as the reads and lockBooking return them
const SEGMENT_COLUMNS = `
  s.id, s.booking_id, s.position, s.kind,
  to_char(s.start_date, 'YYYY-MM-DD') AS start_date, to_char(s.start_time, 'HH24:MI') AS start_time, s.start_tz,
  to_char(s.end_date, 'YYYY-MM-DD') AS end_date, to_char(s.end_time, 'HH24:MI') AS end_time, s.end_tz,
  ${placeSelect('start')}, ${placeSelect('end')}, s.details`;

const SELECT_SEGMENTS = `
  SELECT ${SEGMENT_COLUMNS}, st.start_at AS start_utc, st.end_at AS end_utc,
         COALESCE(s.review_flags, '[]'::jsonb) AS review_flags
  FROM trip_segments s JOIN trip_segment_times st ON st.segment_id = s.id
  WHERE s.booking_id = ANY($1::uuid[])
  ORDER BY s.booking_id, s.position`;

// Each booking row (with its id) gains its segments, in position order (one
// query for all); also the benchmark's answer key (scripts/trip-mail-bench.js)
export async function bookingsWithSegments(bookings, db) {
  if (!bookings.length) return bookings;
  const { rows } = await db.query(SELECT_SEGMENTS, [bookings.map((b) => b.id)]);
  const byBooking = new Map(bookings.map((b) => [b.id, []]));
  for (const segment of rows) byBooking.get(segment.booking_id).push(segment);
  return bookings.map((b) => ({ ...b, segments: byBooking.get(b.id) }));
}

export async function getBooking(id, db = pool) {
  const { rows } = await db.query(`${SELECT_BOOKING} WHERE b.id = $1`, [id]);
  return rows.length ? (await bookingsWithSegments(rows, db))[0] : null;
}

// Every draft, filed or not, in real-time order
export async function listDrafts(db = pool) {
  const { rows } = await db.query(`${SELECT_BOOKING} WHERE b.status = 'draft' ${BOOKING_ORDER}`);
  return bookingsWithSegments(rows, db);
}

// ── Request bodies as columns

// The booking columns a body sets: only the fields present, so an update keeps
// the rest
export function bookingColumns(body) {
  const out = {};
  for (const key of ['trip_id', 'type', 'title', 'provider', 'reference', 'notes', 'days']) {
    if (key in body) out[key] = body[key] ?? null;
  }
  return out;
}

// A place body ({ name, address, city, country, lat, lng }, or null) as one
// side's six columns
const PLACE_KEYS = { name: 'place_name', address: 'address', city: 'city', country: 'country', lat: 'lat', lng: 'lng' };
function placeColumns(side, place) {
  const out = {};
  for (const [key, column] of Object.entries(PLACE_KEYS)) out[`${side}_${column}`] = place?.[key] ?? null;
  return out;
}

// The segment columns a segment body sets: only the fields present. A sent
// place replaces that whole side.
export function segmentColumns(segment) {
  const out = {};
  for (const key of ['kind', 'start_date', 'start_time', 'start_tz', 'end_date', 'end_time', 'end_tz', 'details']) {
    if (key in segment) out[key] = segment[key] ?? null;
  }
  if ('start_place' in segment) Object.assign(out, placeColumns('start', segment.start_place));
  if ('end_place' in segment) Object.assign(out, placeColumns('end', segment.end_place));
  return out;
}

// A new segment's full column set
function newSegment(segment) {
  return { end_date: null, end_time: null, end_tz: null, start_time: null, details: {},
    ...placeColumns('start', null), ...placeColumns('end', null), ...segmentColumns(segment) };
}

// A stored segment with an update item's fields over it. With no end date the
// end time and zone go too; details not sent are re-parsed for the kind the
// segment ends up with, so stored details always fit the stored kind.
function mergedSegment(stored, item) {
  const c = { ...stored, ...segmentColumns(item) };
  if (c.end_date == null) Object.assign(c, { end_date: null, end_time: null, end_tz: null });
  if (!('details' in item) && c.kind !== stored.kind) {
    const parsed = SegmentDetailsSchemas[c.kind].safeParse(stored.details ?? {});
    if (!parsed.success) throw new TripRequestError(400, `details: ${parsed.error.issues[0].message}`);
    c.details = parsed.data;
  }
  return c;
}

const END_BEFORE_START = "The end can't be before the start";
const NO_SEGMENTS = 'A booking needs at least one segment';
const jsonOrNull = (list) => (list?.length ? JSON.stringify(list) : null);
const daysOrNull = (days) => (Array.isArray(days) && days.length ? JSON.stringify(days) : null);

// ── Review flags (migration 014; booking and segment flags since #768)

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
// Day lines in one key order ({ offset, lines }), none as null: stored JSONB
// reads back { lines, offset }, a request sends { offset, lines }
const normalDays = (days) => (Array.isArray(days) && days.length
  ? days.map((d) => ({ offset: d?.offset, lines: d?.lines })) : null);
const sameField = (field, a, b) => (field === 'days' ? same(normalDays(a), normalDays(b)) : same(a, b));

// Whether a flagged segment field's value differs between two full column
// sets: 'start_place' and 'end_place' by their six columns, 'details.<key>' by
// that key alone, anything else by its column
function segmentFieldChanged(field, before, after) {
  if (field === 'start_place' || field === 'end_place') {
    const side = field.slice(0, -'_place'.length);
    return PLACE_COLUMNS.some((col) => !same(before[`${side}_${col}`], after[`${side}_${col}`]));
  }
  if (field.startsWith('details.')) {
    const key = field.slice('details.'.length);
    return !same(before.details?.[key], after.details?.[key]);
  }
  return Object.hasOwn(after, field) && !same(before[field], after[field]);
}

// The booking flags left after an edit: a booking field whose value changed
// loses its flags, and so does each booking field named in clearFlags (['*']:
// every field; '<segment id>:<field>' items are the segments', ignored here).
// before and after are full column sets (lockBooking's row, merged with the changes).
export function flagsAfterEdit(flags, before, after, clearFlags = []) {
  if (clearFlags.includes('*')) return [];
  const cleared = new Set(clearFlags);
  return (Array.isArray(flags) ? flags : []).filter((f) => BOOKING_REVIEW_FIELDS.has(f.field) && !cleared.has(f.field)
    && !(Object.hasOwn(after, f.field) && !sameField(f.field, before[f.field], after[f.field])));
}

// One segment's flags left after an edit: a field whose value changed loses
// its flags, as does each field in clearFields (bare field names; ['*']: all),
// and each details flag the segment's kind has no box for
export function segmentFlagsAfterEdit(flags, before, after, clearFields = []) {
  if (clearFields.includes('*')) return [];
  const cleared = new Set(clearFields);
  const kind = after.kind ?? before.kind;
  return (Array.isArray(flags) ? flags : []).filter((f) =>
    !cleared.has(f.field) && !segmentFieldChanged(f.field, before, after) && flagFitsKind(f.field, kind));
}

// The bare field names clear_flags names for one segment: '*' for all, and
// the field of each '<segment id>:<field>' item for this segment's id
export function segmentClearFields(clearFlags = [], segmentId) {
  const id = segmentId.toLowerCase();
  const out = [];
  for (const item of clearFlags) {
    if (item === '*') out.push('*');
    const colon = item.indexOf(':');
    if (colon > 0 && item.slice(0, colon).toLowerCase() === id) out.push(item.slice(colon + 1));
  }
  return out;
}

// Validated flags as stored, from the mail check: null when there are none.
// Throws on an unknown field or reason, or a bad shape (a bug in the mail
// check, never a client's input). A segment details flag for a key its kind
// lacks is left out: the form couldn't show it, so it would be counted but never cleared.
function storedBookingFlags(flags) {
  return jsonOrNull(BookingReviewFlagsSchema.parse(flags ?? []));
}
function storedSegmentFlags(flags, kind) {
  return jsonOrNull(SegmentReviewFlagsSchema.parse(flags ?? []).filter((f) => flagFitsKind(f.field, kind)));
}

// ── Segment writes

// The values a segment write sends, with their types, in parameter order
const SEGMENT_WRITE = [
  ['kind', 'text'], ['start_date', 'date'], ['start_time', 'time'], ['start_tz', 'text'],
  ['end_date', 'date'], ['end_time', 'time'], ['end_tz', 'text'],
  ...['start', 'end'].flatMap((side) => PLACE_COLUMNS.map((col) =>
    [`${side}_${col}`, col === 'lat' || col === 'lng' ? 'float8' : 'text'])),
  ['details', 'jsonb'], ['review_flags', 'jsonb'],
];
const segmentParams = (c) => SEGMENT_WRITE.map(([col]) => {
  if (col === 'details') return JSON.stringify(c.details ?? {});
  if (col === 'review_flags') return c.review_flags ?? null;
  return c[col] ?? null;
});
// `SELECT $n::type AS col, …` from parameter `from` on, as the row v to check and write
const segmentValues = (from) => `SELECT ${SEGMENT_WRITE.map(([col, type], i) => `$${from + i}::${type} AS ${col}`).join(', ')}`;
const SEGMENT_WRITE_LIST = SEGMENT_WRITE.map(([col]) => col).join(', ');

// The end check on a row r (the values about to be written, or a stored
// segment): a timed end is not before the start in real time (an untimed
// start counts from 00:00 local); a date-only end compares by local date
// alone, whatever the zones, so a stay ending on the day it starts is allowed,
// and so are a 09:00 start with a date-only end that day and a date-only
// London → Paris train. Evaluating the start zone makes PostgreSQL check it.
const endNotBeforeStart = (r) => `
  ((${r}.start_date + COALESCE(${r}.start_time, '00:00')) AT TIME ZONE ${r}.start_tz) IS NOT NULL
  AND (${r}.end_date IS NULL OR CASE
    WHEN ${r}.end_time IS NOT NULL
      THEN ((${r}.end_date + ${r}.end_time) AT TIME ZONE ${r}.end_tz)
        >= ((${r}.start_date + COALESCE(${r}.start_time, '00:00')) AT TIME ZONE ${r}.start_tz)
    ELSE ${r}.end_date >= ${r}.start_date
  END)`;

// Inserts one segment at `position`; a segment ending before it starts is refused
async function insertSegment(client, bookingId, position, c) {
  const { rows } = await client.query(
    `INSERT INTO trip_segments (booking_id, position, ${SEGMENT_WRITE_LIST})
     SELECT $1::uuid, $2::int, ${SEGMENT_WRITE_LIST} FROM (${segmentValues(3)}) v
     WHERE ${endNotBeforeStart('v')}
     RETURNING id`,
    [bookingId, position, ...segmentParams(c)],
  );
  if (!rows.length) throw new TripRequestError(400, END_BEFORE_START);
  return rows[0].id;
}

// Writes every column of `c` (a full set) and `position` to the segment
async function updateSegment(client, id, position, c) {
  const { rows } = await client.query(
    `UPDATE trip_segments s
     SET position = $2::int, ${SEGMENT_WRITE.map(([col]) => `${col} = v.${col}`).join(', ')}, updated_at = now()
     FROM (${segmentValues(3)}) v
     WHERE s.id = $1::uuid AND ${endNotBeforeStart('v')}
     RETURNING s.id`,
    [id, position, ...segmentParams(c)],
  );
  if (!rows.length) throw new TripRequestError(400, END_BEFORE_START);
}

// ── Booking writes

// Inserts one booking and its segments inside the caller's transaction;
// returns its id. body is CreateBookingSchema's output; tripId null only for a
// draft. Each segment's position is its index; one ending before it starts in
// real time refuses the booking (the caller rolls back). reviewFlags
// ({ booking: [...], segments: [[...], ...] } aligned with body.segments, from
// the mail check) are kept only for an email booking, and must pass
// BookingReviewFlagsSchema / SegmentReviewFlagsSchema.
export async function insertBooking(client, tripId, body, {
  status = 'confirmed', source = 'manual', sourceMessageId = null, reviewFlags = { booking: [], segments: [] },
} = {}) {
  if (tripId === null && status !== 'draft') throw new TripRequestError(400, 'A confirmed booking must be on a trip');
  const segments = body.segments ?? [];
  if (!segments.length) throw new TripRequestError(400, NO_SEGMENTS);
  const fromEmail = source === 'email';
  const { rows } = await client.query(
    `INSERT INTO trip_bookings (trip_id, type, status, title, provider, reference, notes, days, source, source_message_id, review_flags)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11::jsonb)
     RETURNING id`,
    [tripId, body.type, status, body.title, body.provider ?? null, body.reference ?? null, body.notes ?? null,
      daysOrNull(body.days), source, sourceMessageId, fromEmail ? storedBookingFlags(reviewFlags?.booking) : null],
  );
  const bookingId = rows[0].id;
  for (const [i, segment] of segments.entries()) {
    const c = newSegment(segment);
    c.review_flags = fromEmail ? storedSegmentFlags(reviewFlags?.segments?.[i], c.kind) : null;
    await insertSegment(client, bookingId, i, c);
  }
  return bookingId;
}

// The stored booking as columns, with its segments (position order), all
// locked for an update in the caller's transaction; null when there's none
export async function lockBooking(client, id) {
  const { rows } = await client.query(
    `SELECT id, trip_id, type, status, title, provider, reference, notes, days, review_flags
     FROM trip_bookings WHERE id = $1 FOR UPDATE`,
    [id],
  );
  if (!rows.length) return null;
  const { rows: segments } = await client.query(
    `SELECT ${SEGMENT_COLUMNS}, s.review_flags FROM trip_segments s WHERE s.booking_id = $1 ORDER BY s.position FOR UPDATE`,
    [id],
  );
  return { ...rows[0], segments };
}

// Writes the booking columns of `c` (a full set: stored merged with changes,
// and review_flags: what flagsAfterEdit left). Segments are replaceSegments'.
export async function updateBooking(client, id, c) {
  await client.query(
    `UPDATE trip_bookings
     SET trip_id = $2::uuid, type = $3::text, title = $4::text, provider = $5::text, reference = $6::text,
         notes = $7::text, days = $8::jsonb, review_flags = $9::jsonb, updated_at = now()
     WHERE id = $1`,
    [id, c.trip_id, c.type, c.title, c.provider ?? null, c.reference ?? null, c.notes ?? null, daysOrNull(c.days),
      jsonOrNull(c.review_flags)],
  );
}

// Replaces the booking's segment list inside the caller's transaction. items
// are UpdateBookingSchema's segments: one with an id must be one of `stored`
// (lockBooking's segments) and updates it, one without is inserted; a stored
// segment not listed is deleted; the list order sets position. Flags: an
// updated segment keeps its flags except on fields that changed or that
// clearFlags (clear_flags: '*' or '<segment id>:<field>') names. A foreign id,
// an empty list or an end before a start throws before or while writing (the
// caller rolls back, so nothing changes).
export async function replaceSegments(client, bookingId, items, stored, { clearFlags = [] } = {}) {
  if (!items?.length) throw new TripRequestError(400, NO_SEGMENTS);
  const storedById = new Map(stored.map((s) => [s.id.toLowerCase(), s]));
  const listed = new Set();
  for (const item of items) {
    if (item.id === undefined) continue;
    const id = item.id.toLowerCase();
    if (!storedById.has(id)) throw new TripRequestError(400, 'Segment not found on this booking');
    listed.add(id);
  }
  const gone = stored.filter((s) => !listed.has(s.id.toLowerCase())).map((s) => s.id);
  let flagsCleared = 0;

  // Positions may swap: the unique (booking_id, position) is checked once all are written
  await client.query('SET CONSTRAINTS trip_segments_booking_position DEFERRED');
  if (gone.length) await client.query('DELETE FROM trip_segments WHERE id = ANY($1::uuid[])', [gone]);
  for (const [position, item] of items.entries()) {
    if (item.id === undefined) {
      await insertSegment(client, bookingId, position, { ...newSegment(item), review_flags: null });
      continue;
    }
    const before = storedById.get(item.id.toLowerCase());
    const after = mergedSegment(before, item);
    const flags = segmentFlagsAfterEdit(before.review_flags, before, after, segmentClearFields(clearFlags, before.id));
    flagsCleared += (before.review_flags?.length ?? 0) - flags.length;
    await updateSegment(client, before.id, position, { ...after, review_flags: jsonOrNull(flags) });
  }
  await client.query('SET CONSTRAINTS trip_segments_booking_position IMMEDIATE');
  return { inserted: items.length - listed.size, updated: listed.size, deleted: gone.length, flagsCleared };
}

// Clears the segment flags clear_flags names, for an edit that sends no
// segment list; returns how many flags went. stored: lockBooking's segments.
export async function clearSegmentFlags(client, stored, clearFlags = []) {
  let cleared = 0;
  for (const segment of stored) {
    const fields = segmentClearFields(clearFlags, segment.id);
    if (!fields.length || !segment.review_flags?.length) continue;
    const flags = segmentFlagsAfterEdit(segment.review_flags, segment, segment, fields);
    if (flags.length === segment.review_flags.length) continue;
    cleared += segment.review_flags.length - flags.length;
    await client.query('UPDATE trip_segments SET review_flags = $2::jsonb, updated_at = now() WHERE id = $1',
      [segment.id, jsonOrNull(flags)]);
  }
  return cleared;
}

// Shift dates, inside the caller's transaction: every segment's start and end
// date, and a valid details.checkin_opens, move by `days`; times and zones
// stay. Every segment's date-check flags go (the dates were what they
// questioned). false when there's no such booking. The end check runs again
// on the moved segments: a DST change between zones can't put an end before
// its start without a 400 (the caller rolls back).
export async function shiftBooking(client, id, days) {
  const { rows } = await client.query(
    'UPDATE trip_bookings SET updated_at = now() WHERE id = $1 RETURNING id', [id]);
  if (!rows.length) return false;
  await client.query(
    `UPDATE trip_segments
     SET start_date = start_date + $2::int,
         end_date = end_date + $2::int,
         details = CASE
           WHEN jsonb_typeof(details->'checkin_opens') = 'string'
                AND details->>'checkin_opens' ~ '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}$'
                AND pg_input_is_valid(details->>'checkin_opens', 'timestamp')
             THEN jsonb_set(details, '{checkin_opens}',
                    to_jsonb(to_char((details->>'checkin_opens')::timestamp + make_interval(days => $2::int), 'YYYY-MM-DD"T"HH24:MI')))
           ELSE details END,
         review_flags = CASE WHEN jsonb_typeof(review_flags) = 'array' THEN
           (SELECT jsonb_agg(f ORDER BY n) FROM jsonb_array_elements(review_flags) WITH ORDINALITY AS e(f, n)
             WHERE f->>'reason' IS DISTINCT FROM 'date-check')
         ELSE review_flags END,
         updated_at = now()
     WHERE booking_id = $1`,
    [id, days],
  );
  const { rows: bad } = await client.query(
    `SELECT 1 FROM trip_segments s WHERE s.booking_id = $1 AND NOT (${endNotBeforeStart('s')}) LIMIT 1`, [id]);
  if (bad.length) throw new TripRequestError(400, END_BEFORE_START);
  return true;
}
