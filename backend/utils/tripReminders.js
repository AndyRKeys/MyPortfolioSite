/**
 * Trip reminders (#731, per segment since #768), on the #549 part 3 reminder
 * system: plain functions, "send what's due at time T", called by the
 * every-minute tick (utils/remindersJob.js) and, for the summary parts, by
 * sendMorningSummaryIfDue in utils/reminders.js.
 *
 *   sendDueTripReminders(now, { zone })  trip-booking: lead time before each
 *                       timed segment of a confirmed booking on a trip
 *                       (tripFlightLeadMin for flight segments,
 *                       tripOtherLeadMin otherwise), never a tour's stays;
 *                       trip-checkin: when a timed flight segment's check-in
 *                       opens (details.checkin_opens in the departure zone,
 *                       else tripCheckinLeadMin before it)
 *   tripsSummaryLine    'Trips: Day 6 · Riverton · Hotel Example · 3 planned,
 *                       Flight BA123 14:05, Hotel X check-in' for the morning
 *                       summary: tour days, timed segments in the next 24 h,
 *                       date-only segments starting today
 *   claimUpcomingTrips  trips starting tripUpcomingDays after today, claimed as
 *                       trip-upcoming once per local date
 *
 * Due means now >= the reminder moment and now < the segment's start (UTC;
 * each segment has its own zone), so a missed tick sends late but never after
 * the start. A date-only segment never pushes. Drafts and unfiled bookings
 * never get reminders. Exactly once through notification_sends (claimed before
 * the push, item = the segment); for_date is the UTC date of the moment the
 * reminder is for, so a segment moved to another day is reminded again. Never
 * throws.
 *
 * A push shows on the lock screen: title, local time and place name only, never
 * the reference, address, notes or a tour's day lines (only their count). Never
 * a title or place in a log line:
 *   [trip-reminders] sent|skipped|failed — kind=… count=… zone=… reason=…
 */
import { pool } from '../db/pool.js';
import { logger } from './logger.js';
import { sendToAllDevices } from './push.js';
import { readPushSettings } from './pushSettings.js';
import { NOTIFY_KINDS, claimSend, finishSends, stateFor } from './notificationSends.js';
import { formatLocal } from './tripTime.js';
import { segmentTitle, nightsCovered, bookingDayNumber } from './tripSegments.js';
import { DAY_MS, localClock, listTitles, plural, trySend, logOutcome } from './reminderCommon.js';
import { REMINDER_MAX_ATTEMPTS, REMINDERS_PER_TICK, REMINDER_TTL_S } from './constants.js';

const LOG = '[trip-reminders]';
const TRIPS_URL = '/admin/trips.html';

const tripUrl = (tripId) => `/admin/trip.html?id=${tripId}`;

// ── Pure parts

const dayFormat = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' });

// 'today' | 'tomorrow' | 'Fri 12 Mar': the segment's local date against today in its zone
function dayWord(localIso, zone, now) {
  const date = String(localIso).slice(0, 10);
  const today = localClock(now, zone).date;
  if (date === today) return 'today';
  const tomorrow = new Date(Date.parse(`${today}T12:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
  if (date === tomorrow) return 'tomorrow';
  return dayFormat.format(new Date(`${date}T12:00:00Z`)).replace(',', '');
}

// 'YYYY-MM-DDTHH:MM' for formatLocal, from a row's start_date and start_time
const startLocal = (row) => `${row.start_date}T${row.start_time}`;

/**
 * A segment row as the queries read it ({ booking_title, segment_count,
 * position, … }) → the row a message is built from: { id (the segment),
 * trip_id, kind, title, start_place_name, start_date, start_time, start_tz,
 * details, for_date }. The title is segmentTitle's: the booking title for a
 * one-segment booking, else '<booking title> · <segment label>'.
 */
export function segmentRow(r) {
  // segmentTitle only counts the booking's segments, so a stand-in list will do
  const title = segmentTitle({ title: r.booking_title, segments: { length: r.segment_count } }, r);
  return {
    id: r.id, trip_id: r.trip_id, kind: r.kind, title, start_place_name: r.start_place_name,
    start_date: r.start_date, start_time: r.start_time, start_tz: r.start_tz, details: r.details, for_date: r.for_date,
  };
}

/**
 * The push for one timed segment: trip-booking ('Flight BA123' / 'Gatwick
 * 14:05') or trip-checkin ('Check-in open' / 'BA123 · tomorrow 14:05'). Reads
 * only the title, place name, flight number and start time, so nothing else
 * can leak.
 */
export function buildTripMessage(kind, row, { currentZone, now = new Date() } = {}) {
  const local = startLocal(row);
  const time = formatLocal(local, row.start_tz, { currentZone });
  const base = { url: tripUrl(row.trip_id), tag: `${kind}-${row.id}`, kind };
  if (kind === NOTIFY_KINDS.tripCheckin) {
    const flight = String(row.details?.flight_number ?? '').trim() || row.title;
    return { title: 'Check-in open', body: `${flight} · ${dayWord(local, row.start_tz, now)} ${time}`, ...base };
  }
  const place = String(row.start_place_name ?? '').trim();
  return { title: row.title, body: place ? `${place} ${time}` : time, ...base };
}

/**
 * One segment in the summary line: 'Flight BA123 14:05', 'Hotel X check-in
 * 15:00'; date only, no time: 'Hotel X check-in', 'Transfer'.
 */
export function summaryItem(row, currentZone) {
  const label = row.kind === 'stay' ? `${row.title} check-in` : row.title;
  return row.start_time ? `${label} ${formatLocal(startLocal(row), row.start_tz, { currentZone })}` : label;
}

/** A tour day in the summary line: 'Day 6 · Riverton · Hotel Example · 3 planned'; null and 0 parts left out. */
export function tourDayItem({ day, town, hotel, planned }) {
  return [`Day ${day}`, town, hotel, planned ? `${planned} planned` : null].filter(Boolean).join(' · ');
}

/**
 * The tour-day item for one tour booking on `date` ({ days, segments } with
 * segments in position order), or null when the tour doesn't cover the date.
 * Town and hotel from the tour's stay covering that night (the latest-placed
 * one on a changeover, which is the stay starting that night): the town is
 * its city, else its place name; the hotel its place name when a city is set
 * and differs. Planned counts that day's lines (never the lines themselves).
 */
function tourDayFor(tour, date) {
  const day = bookingDayNumber(tour, date);
  if (day === null) return null;
  const stay = tour.segments.filter((s) => s.kind === 'stay' && nightsCovered(s).includes(date)).at(-1);
  const city = stay?.start_city?.trim() || null;
  const place = stay?.start_place_name?.trim() || null;
  const lines = (tour.days ?? []).find((d) => d.offset === day - 1)?.lines ?? [];
  return tourDayItem({ day, town: city ?? place, hotel: city && place !== city ? place : null, planned: lines.length });
}

/** The trips line on its own (morning summary off). */
export function buildTripsSummaryMessage(line) {
  const kind = NOTIFY_KINDS.tripSummary;
  return { title: 'Trips', body: line.replace(/^Trips: /, ''), url: TRIPS_URL, tag: kind, kind };
}

/** trip-upcoming on its own: 'Lisbon in 3 days' / '2 bookings', or several trips listed. */
export function buildUpcomingMessage(trips, days) {
  const kind = NOTIFY_KINDS.tripUpcoming;
  const when = `in ${plural(days, 'day')}`;
  if (trips.length === 1) {
    const [t] = trips;
    return { title: `${t.title} ${when}`, body: t.bookings ? plural(t.bookings, 'booking') : 'No bookings yet', url: tripUrl(t.tripId), tag: kind, kind };
  }
  return { title: `Trips ${when}`, body: listTitles(trips.map((t) => t.title)), url: TRIPS_URL, tag: kind, kind };
}

/** trip-upcoming folded into the summary: 'Lisbon in 3 days', 'In 3 days: Lisbon, Rome'. */
export function upcomingSummaryLine(trips, days) {
  if (!trips.length) return null;
  const when = plural(days, 'day');
  return trips.length === 1 ? `${trips[0].title} in ${when}` : `In ${when}: ${listTitles(trips.map((t) => t.title))}`;
}

// ── Queries

// The segment columns a message needs (dates as 'YYYY-MM-DD', times 'HH:MI'),
// with the booking's title and segment count for segmentTitle. Every query
// below joins s (trip_segments), b (its booking) and t (trip_segment_times).
const SEGMENT_COLS = `s.id, b.trip_id, s.kind, s.position, b.title AS booking_title,
  (SELECT count(*)::int FROM trip_segments c WHERE c.booking_id = b.id) AS segment_count,
  s.start_place_name, s.start_tz, s.details,
  to_char(s.start_date, 'YYYY-MM-DD') AS start_date, to_char(s.start_time, 'HH24:MI') AS start_time`;
const SEGMENT_FROM = `trip_segments s
     JOIN trip_bookings b ON b.id = s.booking_id
     JOIN trip_segment_times t ON t.segment_id = s.id`;
// Segments that can remind or be listed: a confirmed booking on a trip, never a tour's stays
const REMINDABLE = `b.status = 'confirmed' AND b.trip_id IS NOT NULL AND NOT (s.kind = 'stay' AND b.type = 'tour')`;

export async function dueSegments(db, now, { flightLead, otherLead }) {
  const { rows } = await db.query(
    `SELECT ${SEGMENT_COLS}, to_char(t.start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS for_date
     FROM ${SEGMENT_FROM}
     WHERE ${REMINDABLE} AND t.start_timed
       AND t.start_at > $1::timestamptz
       AND t.start_at - make_interval(mins => CASE WHEN s.kind = 'flight' THEN $2::int ELSE $3::int END) <= $1::timestamptz
       AND NOT EXISTS (SELECT 1 FROM notification_sends n
                       WHERE n.kind = 'trip-booking' AND n.item_id = s.id AND n.for_date = (t.start_at AT TIME ZONE 'UTC')::date
                         AND (n.state <> 'failed' OR n.attempts >= $4))
     ORDER BY t.start_at, s.id
     LIMIT $5`,
    [now, flightLead, otherLead, REMINDER_MAX_ATTEMPTS, REMINDERS_PER_TICK],
  );
  return rows.map(segmentRow);
}

// checkin_opens is validated as a real YYYY-MM-DDTHH:MM on the way in. A
// hand-edited row that isn't (the wrong shape, or 2027-02-30) never reaches the
// ::timestamp cast, which would stop every flight's check-in reminder: it falls
// back to the lead time like a flight with none, and is logged by id when due.
export async function dueCheckins(db, now, { checkinLead }) {
  const { rows } = await db.query(
    `SELECT ${SEGMENT_COLS}, to_char(c.checkin_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS for_date,
            (s.details ? 'checkin_opens' AND NOT o.ok) AS bad_checkin_opens
     FROM ${SEGMENT_FROM}
     CROSS JOIN LATERAL (SELECT COALESCE(s.details->>'checkin_opens' ~ '^\\d{4}-\\d{2}-\\d{2}T([01]\\d|2[0-3]):[0-5]\\d$'
                                     AND pg_input_is_valid(s.details->>'checkin_opens', 'timestamp'), false) AS ok) o
     CROSS JOIN LATERAL (SELECT CASE
         WHEN o.ok THEN (s.details->>'checkin_opens')::timestamp AT TIME ZONE s.start_tz
         ELSE t.start_at - make_interval(mins => $2::int) END AS checkin_at) c
     WHERE s.kind = 'flight' AND ${REMINDABLE} AND t.start_timed
       AND t.start_at > $1::timestamptz
       AND c.checkin_at <= $1::timestamptz
       AND NOT EXISTS (SELECT 1 FROM notification_sends n
                       WHERE n.kind = 'trip-checkin' AND n.item_id = s.id AND n.for_date = (c.checkin_at AT TIME ZONE 'UTC')::date
                         AND (n.state <> 'failed' OR n.attempts >= $3))
     ORDER BY t.start_at, s.id
     LIMIT $4`,
    [now, checkinLead, REMINDER_MAX_ATTEMPTS, REMINDERS_PER_TICK],
  );
  for (const r of rows) {
    if (r.bad_checkin_opens) logger.warn(`${LOG} bad checkin_opens — kind=trip-checkin segment=${r.id} using=lead-time`);
  }
  return rows.map(segmentRow);
}

// Confirmed tour bookings on a trip whose dates may cover `date`, each with
// its segments in position order (tourDayFor decides)
async function toursOn(db, date) {
  const { rows } = await db.query(
    `SELECT b.id, b.days,
            json_agg(json_build_object(
              'kind', s.kind, 'position', s.position,
              'start_date', to_char(s.start_date, 'YYYY-MM-DD'), 'end_date', to_char(s.end_date, 'YYYY-MM-DD'),
              'start_place_name', s.start_place_name, 'start_city', s.start_city) ORDER BY s.position) AS segments
     FROM trip_bookings b
     JOIN trip_segments s ON s.booking_id = b.id
     WHERE b.type = 'tour' AND b.status = 'confirmed' AND b.trip_id IS NOT NULL
     GROUP BY b.id
     HAVING min(s.start_date) <= $1::date AND max(COALESCE(s.end_date, s.start_date)) >= $1::date
     ORDER BY min(s.start_date), b.id
     LIMIT 50`,
    [date],
  );
  return rows;
}

/**
 * The morning summary's trips line, or null: 'Trips: Day 6 · Riverton · Hotel
 * Example · 3 planned, Flight BA123 14:05, Hotel X check-in'. In that order:
 * one item per tour covering today (today in `zone`, the zone you're in), the
 * timed segments starting in [now, now + 24 h) in real-time order, then the
 * date-only segments whose start date is today in their own zone. A tour's own
 * stays are only in its tour-day item.
 */
export async function tripsSummaryLine(db, now, zone) {
  const { rows } = await db.query(
    `SELECT ${SEGMENT_COLS}
     FROM ${SEGMENT_FROM}
     WHERE ${REMINDABLE}
       AND CASE WHEN t.start_timed
                THEN t.start_at >= $1::timestamptz AND t.start_at < $1::timestamptz + interval '24 hours'
                ELSE s.start_date = ($1::timestamptz AT TIME ZONE s.start_tz)::date END
     ORDER BY t.start_timed DESC, t.start_at, s.id
     LIMIT 50`,
    [now],
  );
  const today = localClock(now, zone).date;
  const items = [];
  for (const tour of await toursOn(db, today)) {
    try {
      const item = tourDayFor(tour, today);
      if (item) items.push(item);
    } catch (err) {
      logger.warn({ err: err?.message }, `${LOG} skipped — kind=trip-summary booking=${tour.id} reason=bad-tour-day`);
    }
  }
  for (const r of rows) {
    try {
      items.push(summaryItem(segmentRow(r), zone));
    } catch (err) {
      logger.warn({ err: err?.message }, `${LOG} skipped — kind=trip-summary segment=${r.id} reason=bad-booking`);
    }
  }
  return items.length ? `Trips: ${listTitles(items)}` : null;
}

/**
 * Trips starting exactly `days` days after today's local date in `zone`,
 * claimed as trip-upcoming (item = trip, for_date = today's local date):
 * [{ rowId, tripId, title, bookings }]. A trip already claimed today is left out.
 */
export async function claimUpcomingTrips(db, now, zone, days) {
  const { date } = localClock(now, zone);
  const { rows } = await db.query(
    `SELECT t.id, t.name,
            (SELECT count(*)::int FROM trip_bookings b WHERE b.trip_id = t.id AND b.status = 'confirmed') AS bookings
     FROM trips t
     WHERE t.start_date = $1::date + $2::int
     ORDER BY t.name, t.id`,
    [date, days],
  );
  const claimed = [];
  for (const t of rows) {
    const rowId = await claimSend(db, { kind: NOTIFY_KINDS.tripUpcoming, itemId: t.id, forDate: date });
    if (rowId) claimed.push({ rowId, tripId: t.id, title: t.name, bookings: t.bookings });
  }
  return claimed;
}

// ── Sending

const zero = () => ({ due: 0, sent: 0, failed: 0, skipped: 0 });

async function sendKind(db, kind, segments, { now, zone, env, send }) {
  const out = { ...zero(), due: segments.length };
  for (const segment of segments) {
    const id = await claimSend(db, { kind, itemId: segment.id, forDate: segment.for_date });
    if (!id) continue;   // another tick has it
    let state;
    try {
      state = stateFor(await trySend(send, buildTripMessage(kind, segment, { currentZone: zone, now }), env, REMINDER_TTL_S, LOG));
    } catch (err) {
      // A message that can't be built (a zone this runtime doesn't know): final, not retried
      logger.error({ err: err?.message }, `${LOG} failed — kind=${kind} segment=${segment.id} reason=bad-booking`);
      state = 'skipped';
    }
    await finishSends(db, [id], state);
    out[state] += 1;
  }
  logOutcome(LOG, kind, out, zone);
  return out;
}

/**
 * trip-booking and trip-checkin reminders due at `now`. Returns
 * { due, sent, failed, skipped } over both kinds. A switched-off kind is not
 * looked at (nothing claimed, so switching it back on before the start still
 * reminds). Never throws.
 */
export async function sendDueTripReminders(now, {
  db = pool, env = process.env, send = sendToAllDevices, readSettings = readPushSettings, zone = 'Europe/London',
} = {}) {
  const total = zero();
  const add = (r) => { for (const k of Object.keys(total)) total[k] += r[k]; };
  let kind = NOTIFY_KINDS.tripBooking;
  try {
    const settings = await readSettings({ env, db });
    const ctx = { now, zone, env, send };
    if (settings.tripBookings) {
      add(await sendKind(db, kind, await dueSegments(db, now, {
        flightLead: settings.tripFlightLeadMin, otherLead: settings.tripOtherLeadMin,
      }), ctx));
    }
    kind = NOTIFY_KINDS.tripCheckin;
    if (settings.tripCheckin) {
      add(await sendKind(db, kind, await dueCheckins(db, now, { checkinLead: settings.tripCheckinLeadMin }), ctx));
    }
    return total;
  } catch (err) {
    logger.error({ err: err?.message }, `${LOG} failed — kind=${kind} count=0 zone=${zone} reason=error`);
    return { ...total, error: true };
  }
}
