/**
 * The zone the owner is in (#731): clock-time pushes (the morning summary,
 * task reminders and, later, trip-upcoming) follow it instead of always UK
 * time. Decided from trips, in order:
 *   1. within a trip whose dates cover today: the zone of the latest confirmed
 *      booking that has started (its end zone once it has ended, so landing in
 *      Tokyo switches to Tokyo);
 *   2. that trip has no started booking yet: its first booking's start zone;
 *   3. otherwise Europe/London.
 * A trip "covers today" when today's date in the start zone of its first
 * confirmed booking is within start_date..end_date (a trip with no confirmed
 * booking can only give rule 3, so it is left out). Drafts never count. With
 * two covering trips, the one with the latest started booking wins.
 *
 * Never throws: on a database error or a zone this runtime doesn't know, it
 * logs and returns Europe/London. A change of zone is logged once at info:
 *   [trip-zone] changed — from=… zone=… rule=… trip=<id>
 * Never titles, places or references.
 */
import { pool } from '../db/pool.js';
import { logger } from './logger.js';
import { isValidZone } from './tripTime.js';

export const HOME_ZONE = 'Europe/London';
const LOG = '[trip-zone]';

// The zone the last call returned; the server starts out assuming home
let lastZone = HOME_ZONE;

/**
 * The decision with its reason: { zone, rule, tripId }, rule one of
 * booking-started | booking-ended | first-booking | default. Throws on a
 * database error (currentZone catches it).
 */
export async function findZone(now, { db = pool } = {}) {
  const { rows } = await db.query(
    `WITH first_booking AS (
       -- Only trips within a day of today (UTC; no zone is more than 14 h off),
       -- so an old bad row can't break the zone and the per-minute query
       -- doesn't grow with history
       SELECT DISTINCT ON (b.trip_id) b.trip_id, b.start_tz
       FROM trip_bookings b
       JOIN trips nt ON nt.id = b.trip_id
       WHERE b.status = 'confirmed'
         AND nt.end_date >= ($1::timestamptz AT TIME ZONE 'UTC')::date - 1
         AND nt.start_date <= ($1::timestamptz AT TIME ZONE 'UTC')::date + 1
       ORDER BY b.trip_id, b.start_local AT TIME ZONE b.start_tz, b.id
     )
     SELECT t.id AS trip_id,
            CASE WHEN s.started_at IS NULL THEN f.start_tz WHEN s.ended THEN s.end_tz ELSE s.start_tz END AS zone,
            CASE WHEN s.started_at IS NULL THEN 'first-booking' WHEN s.ended THEN 'booking-ended' ELSE 'booking-started' END AS rule
     FROM trips t
     JOIN first_booking f ON f.trip_id = t.id
     LEFT JOIN LATERAL (
       SELECT b.start_tz, b.end_tz, b.start_local AT TIME ZONE b.start_tz AS started_at,
              (b.end_local IS NOT NULL AND b.end_local AT TIME ZONE b.end_tz <= $1::timestamptz) AS ended
       FROM trip_bookings b
       WHERE b.trip_id = t.id AND b.status = 'confirmed' AND b.start_local AT TIME ZONE b.start_tz <= $1::timestamptz
       ORDER BY b.start_local AT TIME ZONE b.start_tz DESC, b.id DESC
       LIMIT 1
     ) s ON TRUE
     WHERE ($1::timestamptz AT TIME ZONE f.start_tz)::date BETWEEN t.start_date AND t.end_date
     ORDER BY s.started_at DESC NULLS LAST, t.start_date DESC, t.id
     LIMIT 1`,
    [now],
  );
  const row = rows[0];
  if (!row) return { zone: HOME_ZONE, rule: 'default', tripId: null };
  return { zone: row.zone, rule: row.rule, tripId: row.trip_id };
}

/** The IANA zone the owner is in at `now`. Never throws; Europe/London when unsure. */
export async function currentZone(now = new Date(), { db = pool } = {}) {
  let decision;
  try {
    decision = await findZone(now, { db });
  } catch (err) {
    logger.error({ err: err?.message }, `${LOG} failed — reason=error zone=${HOME_ZONE}`);
    return HOME_ZONE;
  }
  if (!isValidZone(decision.zone)) {
    logger.warn(`${LOG} failed — reason=bad-zone trip=${decision.tripId ?? 'none'} zone=${HOME_ZONE}`);
    return HOME_ZONE;
  }
  const line = `zone=${decision.zone} rule=${decision.rule} trip=${decision.tripId ?? 'none'}`;
  if (decision.zone !== lastZone) {
    logger.info(`${LOG} changed — from=${lastZone} ${line}`);
    lastZone = decision.zone;
  } else {
    logger.debug(`${LOG} same — ${line}`);
  }
  return decision.zone;
}
