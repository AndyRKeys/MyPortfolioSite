/**
 * Trips and their bookings (#731), each booking with its segments (#768).
 * Admin only.
 *
 * Logs and audit rows carry ids, the booking type and counts only: never
 * titles, references, places, notes or day lines.
 */
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { pool } from '../db/pool.js';
import { withTransaction } from '../db/transaction.js';
import { rateLimiterOptions } from '../middleware/rateLimiter.js';
import { resolveUser } from '../middleware/resolveUser.js';
import { authenticate } from '../middleware/authenticate.js';
import { noStore } from '../middleware/cacheHeaders.js';
import {
  validate, CreateTripSchema, UpdateTripSchema, CreateBookingSchema, UpdateBookingSchema, ShiftBookingSchema,
} from '../middleware/validate.js';
import { logAudit } from '../utils/audit.js';
import { logger } from '../utils/logger.js';
import { requireUuid } from '../utils/uuid.js';
import {
  TripRequestError, listTrips, getTrip, getTripRow, listDrafts, getBooking, insertTrip, insertBooking, lockBooking,
  updateBooking, bookingColumns, flagsAfterEdit, replaceSegments, clearSegmentFlags, shiftBooking,
} from '../utils/trips.js';
import { TRIPS_RATE_WINDOW_MS, TRIPS_RATE_LIMIT } from '../utils/constants.js';

const router = Router();

const tripsRateLimit = rateLimit(rateLimiterOptions({
  windowMs: TRIPS_RATE_WINDOW_MS,
  limit:    TRIPS_RATE_LIMIT,
  keyType:  'trips',
}));

// ── Errors

// A refusal the client can fix, as { status, error }, or null for a real failure.
// 22023: a zone Node's ICU knows but PostgreSQL's tzdata doesn't.
// 23503: trip_id names no trip.
function clientError(err) {
  if (err instanceof TripRequestError) return { status: err.status, error: err.message };
  if (err?.code === '22023' && /time zone/i.test(err.message)) return { status: 400, error: 'Unknown time zone' };
  if (err?.code === '23503') return { status: 400, error: 'Trip not found' };
  return null;
}

function fail(res, next, err, operation, ids) {
  const refused = clientError(err);
  if (refused) {
    logger.warn({ ...ids, operation, status: refused.status, reason: refused.error }, `[trips] Refused — ${operation}: ${refused.error}`);
    return res.status(refused.status).json({ error: refused.error });
  }
  // A pg error's detail ("Failing row contains (...)") is the whole row: log and
  // pass on only its message, code and constraint, never the error object.
  const safe = { message: err?.message, code: err?.code, constraint: err?.constraint };
  logger.error({ err: safe, operation, ...ids }, '[trips] Request failed');
  next(Object.assign(new Error(err?.message), { code: err?.code, constraint: err?.constraint, status: err?.status }));
}

// ── Trips

router.get('/', tripsRateLimit, resolveUser, authenticate, noStore, async (req, res, next) => {
  try {
    res.json({ trips: await listTrips(), drafts: await listDrafts() });
  } catch (err) {
    fail(res, next, err, 'list');
  }
});

router.post('/', tripsRateLimit, resolveUser, authenticate, validate(CreateTripSchema), async (req, res, next) => {
  try {
    const trip = await withTransaction(async (client) => getTripRow(await insertTrip(client, req.body), client));
    logger.info({ tripId: trip.id }, `[trips] created — trip=${trip.id}`);
    await logAudit(req, 'trips.trip.create', 'trip', trip.id, null);
    res.status(201).json(trip);
  } catch (err) {
    fail(res, next, err, 'create-trip');
  }
});

router.get('/:id', tripsRateLimit, resolveUser, authenticate, noStore, requireUuid(), async (req, res, next) => {
  try {
    const result = await getTrip(req.params.id);
    if (!result) return res.status(404).json({ error: 'Trip not found' });
    res.json(result);
  } catch (err) {
    fail(res, next, err, 'get-trip', { tripId: req.params.id });
  }
});

router.patch('/:id', tripsRateLimit, resolveUser, authenticate, requireUuid(), validate(UpdateTripSchema), async (req, res, next) => {
  const { id } = req.params;
  try {
    const trip = await withTransaction(async (client) => {
      const { rows } = await client.query(
        `SELECT name, to_char(start_date, 'YYYY-MM-DD') AS start_date, to_char(end_date, 'YYYY-MM-DD') AS end_date, note
         FROM trips WHERE id = $1 FOR UPDATE`,
        [id],
      );
      if (!rows.length) return null;
      const after = { ...rows[0], ...req.body };
      if (after.end_date < after.start_date) throw new TripRequestError(400, "The end date can't be before the start date");
      await client.query(
        'UPDATE trips SET name = $2, start_date = $3, end_date = $4, note = $5, updated_at = now() WHERE id = $1',
        [id, after.name, after.start_date, after.end_date, after.note || null],
      );
      return getTripRow(id, client);
    });
    if (!trip) return res.status(404).json({ error: 'Trip not found' });
    logger.info({ tripId: id }, `[trips] updated — trip=${id}`);
    await logAudit(req, 'trips.trip.update', 'trip', id, null);
    res.json(trip);
  } catch (err) {
    fail(res, next, err, 'update-trip', { tripId: id });
  }
});

// Its bookings go with it (ON DELETE CASCADE); the count is taken before the delete
router.delete('/:id', tripsRateLimit, resolveUser, authenticate, requireUuid(), async (req, res, next) => {
  const { id } = req.params;
  try {
    const deleted = await withTransaction(async (client) => {
      const { rows } = await client.query(
        `WITH counted AS (SELECT count(*)::int AS n FROM trip_bookings WHERE trip_id = $1)
         DELETE FROM trips WHERE id = $1 RETURNING (SELECT n FROM counted) AS bookings`,
        [id],
      );
      return rows[0];
    });
    if (!deleted) return res.status(404).json({ error: 'Trip not found' });
    logger.info({ tripId: id, bookings: deleted.bookings }, `[trips] deleted — trip=${id} bookings=${deleted.bookings}`);
    await logAudit(req, 'trips.trip.delete', 'trip', id, null);
    res.json({ deleted: true, bookings: deleted.bookings });
  } catch (err) {
    fail(res, next, err, 'delete-trip', { tripId: id });
  }
});

// ── Bookings

// By hand: always confirmed and manual (drafts come from the mail check). The
// booking and its segments are written in one transaction: a segment ending
// before it starts refuses the whole booking.
router.post('/:id/bookings', tripsRateLimit, resolveUser, authenticate, requireUuid(), validate(CreateBookingSchema), async (req, res, next) => {
  const { id: tripId } = req.params;
  try {
    const booking = await withTransaction(async (client) => {
      const { rows } = await client.query('SELECT id FROM trips WHERE id = $1 FOR KEY SHARE', [tripId]);
      if (!rows.length) return null;
      return getBooking(await insertBooking(client, tripId, req.body), client);
    });
    if (!booking) return res.status(404).json({ error: 'Trip not found' });
    const segments = booking.segments.length;
    logger.info({ tripId, bookingId: booking.id, type: booking.type, segments },
      `[trips] created — trip=${tripId} booking=${booking.id} type=${booking.type} segments=${segments}`);
    await logAudit(req, 'trips.booking.create', 'trip_booking', booking.id, { type: booking.type, segments });
    res.status(201).json(booking);
  } catch (err) {
    fail(res, next, err, 'create-booking', { tripId });
  }
});

// May move the booking to another trip, or to no trip if it is a draft.
// segments, when sent, replaces the list (replaceSegments: an item with an id
// updates that segment, one without is inserted, an unlisted one is deleted,
// the order sets position); a foreign segment id or an end before its start is
// a 400 and the transaction rolls back, so nothing changes. Review flags: a
// field whose value changes loses its flags, and clear_flags (booking fields,
// '<segment id>:<field>', or ["*"]) clears fields without changing them.
// Flags are never set here.
router.patch('/bookings/:bookingId', tripsRateLimit, resolveUser, authenticate, requireUuid('bookingId'), validate(UpdateBookingSchema), async (req, res, next) => {
  const { bookingId } = req.params;
  const { segments: items, clear_flags: clearFlags } = req.body;
  let flagsCleared = 0;
  try {
    const booking = await withTransaction(async (client) => {
      const stored = await lockBooking(client, bookingId);
      if (!stored) return null;
      if (req.body.trip_id === null && stored.status !== 'draft') {
        throw new TripRequestError(400, 'A confirmed booking must stay on a trip');
      }
      const after = { ...stored, ...bookingColumns(req.body) };
      after.review_flags = flagsAfterEdit(stored.review_flags, stored, after, clearFlags);
      flagsCleared = (stored.review_flags?.length ?? 0) - after.review_flags.length;
      await updateBooking(client, bookingId, after);
      if (items) {
        flagsCleared += (await replaceSegments(client, bookingId, items, stored.segments, { clearFlags })).flagsCleared;
      } else if (clearFlags) {
        flagsCleared += await clearSegmentFlags(client, stored.segments, clearFlags);
      }
      return getBooking(bookingId, client);
    });
    if (!booking) return res.status(404).json({ error: 'Booking not found' });
    const segments = booking.segments.length;
    // flags_cleared: how many review flags this edit or clear_flags removed (a count, never their content)
    logger.info({ tripId: booking.trip_id, bookingId, type: booking.type, segments, flagsCleared },
      `[trips] updated — trip=${booking.trip_id} booking=${bookingId} type=${booking.type} segments=${segments}${flagsCleared ? ` flags_cleared=${flagsCleared}` : ''}`);
    await logAudit(req, 'trips.booking.update', 'trip_booking', bookingId, { type: booking.type, segments });
    res.json(booking);
  } catch (err) {
    fail(res, next, err, 'update-booking', { bookingId });
  }
});

// Shift dates: every segment's dates (and a valid checkin_opens) move by
// `days`, times and zones kept, date-check flags cleared (shiftBooking). An
// end landing before its start is a 400, rolled back.
router.post('/bookings/:bookingId/shift', tripsRateLimit, resolveUser, authenticate, requireUuid('bookingId'), validate(ShiftBookingSchema), async (req, res, next) => {
  const { bookingId } = req.params;
  const { days } = req.body;
  try {
    const booking = await withTransaction(async (client) =>
      ((await shiftBooking(client, bookingId, days)) ? getBooking(bookingId, client) : null));
    if (!booking) return res.status(404).json({ error: 'Booking not found' });
    logger.info({ tripId: booking.trip_id, bookingId, days }, `[trips] shifted — booking=${bookingId} days=${days}`);
    await logAudit(req, 'trips.booking.shift', 'trip_booking', bookingId, { days });
    res.json(booking);
  } catch (err) {
    fail(res, next, err, 'shift-booking', { bookingId, days });
  }
});

router.delete('/bookings/:bookingId', tripsRateLimit, resolveUser, authenticate, requireUuid('bookingId'), async (req, res, next) => {
  const { bookingId } = req.params;
  try {
    const { rows } = await pool.query('DELETE FROM trip_bookings WHERE id = $1 RETURNING trip_id, type', [bookingId]);
    if (!rows.length) return res.status(404).json({ error: 'Booking not found' });
    const { trip_id: tripId, type } = rows[0];
    logger.info({ tripId, bookingId, type }, `[trips] deleted — trip=${tripId} booking=${bookingId} type=${type}`);
    await logAudit(req, 'trips.booking.delete', 'trip_booking', bookingId, { type });
    res.json({ deleted: true });
  } catch (err) {
    fail(res, next, err, 'delete-booking', { bookingId });
  }
});

// A draft becomes confirmed, once, only on a trip and only with no date
// flagged date-missing (#768: 409 "Set the missing dates first"); its review flags and
// every segment's go
router.post('/bookings/:bookingId/accept', tripsRateLimit, resolveUser, authenticate, requireUuid('bookingId'), async (req, res, next) => {
  const { bookingId } = req.params;
  try {
    const booking = await withTransaction(async (client) => {
      const { rows } = await client.query(
        'SELECT status, trip_id, type FROM trip_bookings WHERE id = $1 FOR UPDATE', [bookingId]);
      if (!rows.length) return null;
      if (rows[0].status === 'confirmed') throw new TripRequestError(409, 'Already confirmed');
      if (rows[0].trip_id === null) throw new TripRequestError(409, 'Add it to a trip first');
      // a stand-in date from the mail check (#768) must be set, or its flag
      // cleared with Looks right, before the booking is confirmed
      const { rows: unset } = await client.query(
        `SELECT 1 FROM trip_segments s, jsonb_array_elements(CASE WHEN jsonb_typeof(s.review_flags) = 'array' THEN s.review_flags END) f
         WHERE s.booking_id = $1 AND f->>'reason' = 'date-missing' AND f->>'field' IN ('start_date', 'end_date') LIMIT 1`, [bookingId]);
      if (unset.length) throw new TripRequestError(409, 'Set the missing dates first');
      await client.query(
        "UPDATE trip_bookings SET status = 'confirmed', review_flags = NULL, updated_at = now() WHERE id = $1", [bookingId]);
      await client.query(
        'UPDATE trip_segments SET review_flags = NULL, updated_at = now() WHERE booking_id = $1 AND review_flags IS NOT NULL',
        [bookingId]);
      return getBooking(bookingId, client);
    });
    if (!booking) return res.status(404).json({ error: 'Booking not found' });
    logger.info({ tripId: booking.trip_id, bookingId, type: booking.type },
      `[trips] accepted — trip=${booking.trip_id} booking=${bookingId} type=${booking.type}`);
    await logAudit(req, 'trips.booking.accept', 'trip_booking', bookingId, { type: booking.type });
    res.json(booking);
  } catch (err) {
    fail(res, next, err, 'accept-booking', { bookingId });
  }
});

export default router;
