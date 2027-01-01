/**
 * The zone the owner is in (#731, per segment since #768): clock-time pushes
 * (the morning summary, task reminders and, later, trip-upcoming) follow it
 * instead of always UK time. Decided from the segments of confirmed bookings
 * on trips, in order:
 *   1. within a trip whose dates cover today: the zone of the latest segment
 *      that has started (its end zone once it has ended, so landing in Tokyo
 *      switches to Tokyo);
 *   2. that trip has no started segment yet: its first segment's start zone;
 *   3. otherwise Europe/London.
 * A date-only start or end counts as 00:00 local on its date (trip_segment_times),
 * so a tour's date-only stay in a new zone switches at midnight there, with one
 * exception: a date-only start counts as started only from the later of its
 * 00:00 local and the end of every timed segment of the same trip that starts
 * before its start day ends and hasn't ended by that 00:00. So a date-only
 * Tokyo stay on the landing day of an overnight eastbound flight (its 00:00 is
 * before the flight leaves London) starts when the flight lands, and the zone
 * never goes London → Tokyo → London → Tokyo. "First" and "latest started"
 * use these times. A trip "covers today" when today's date in the start zone
 * of its first segment is within start_date..end_date (a trip with no
 * confirmed booking can only give rule 3, so it is left out). Drafts never count. With two covering trips, the
 * one with the latest started segment wins. The rule names keep their #731
 * spelling (booking-started, booking-ended, first-booking) for the log lines.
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
    `WITH segments AS (
       -- Segments of confirmed bookings on trips within a day of today (UTC;
       -- no zone is more than 14 h off), so an old bad row can't break the
       -- zone and the per-minute query doesn't grow with history
       SELECT b.trip_id, s.id, s.start_tz, s.end_tz, s.start_date, st.start_at, st.end_at, st.start_timed
       FROM trip_segments s
       JOIN trip_bookings b ON b.id = s.booking_id
       JOIN trips nt ON nt.id = b.trip_id
       JOIN trip_segment_times st ON st.segment_id = s.id
       WHERE b.status = 'confirmed'
         AND nt.end_date >= ($1::timestamptz AT TIME ZONE 'UTC')::date - 1
         AND nt.start_date <= ($1::timestamptz AT TIME ZONE 'UTC')::date + 1
     ),
     effective AS (
       -- When each segment counts as started. Timed: its start. Untimed: its
       -- 00:00 local, or later, once every timed segment of the trip that
       -- starts before its start day ends and is still going at that 00:00
       -- has ended (a date-only Tokyo stay on the landing day waits for the
       -- overnight flight instead of flipping the zone before departure)
       SELECT u.trip_id, u.id, u.start_tz, u.end_tz, u.end_at,
              CASE WHEN u.start_timed THEN u.start_at ELSE GREATEST(u.start_at, (
                SELECT max(x.end_at) FROM segments x
                WHERE x.trip_id = u.trip_id AND x.start_timed
                  AND x.start_at < (u.start_date + 1)::timestamp AT TIME ZONE u.start_tz
                  AND x.end_at > u.start_at)) END AS started_at
       FROM segments u
     ),
     first_segment AS (
       SELECT DISTINCT ON (trip_id) trip_id, start_tz FROM effective ORDER BY trip_id, started_at, id
     )
     SELECT t.id AS trip_id,
            CASE WHEN g.started_at IS NULL THEN f.start_tz WHEN g.ended THEN g.end_tz ELSE g.start_tz END AS zone,
            CASE WHEN g.started_at IS NULL THEN 'first-booking' WHEN g.ended THEN 'booking-ended' ELSE 'booking-started' END AS rule
     FROM trips t
     JOIN first_segment f ON f.trip_id = t.id
     LEFT JOIN LATERAL (
       SELECT sg.start_tz, sg.end_tz, sg.started_at, (sg.end_at IS NOT NULL AND sg.end_at <= $1::timestamptz) AS ended
       FROM effective sg
       WHERE sg.trip_id = t.id AND sg.started_at <= $1::timestamptz
       ORDER BY sg.started_at DESC, sg.id DESC
       LIMIT 1
     ) g ON TRUE
     WHERE ($1::timestamptz AT TIME ZONE f.start_tz)::date BETWEEN t.start_date AND t.end_date
     ORDER BY g.started_at DESC NULLS LAST, t.start_date DESC, t.id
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
