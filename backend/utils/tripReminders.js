/**
 * Trip reminders (#731), on the #549 part 3 reminder system: plain functions,
 * "send what's due at time T", called by the every-minute tick
 * (utils/remindersJob.js) and, for the summary parts, by
 * sendMorningSummaryIfDue in utils/reminders.js.
 *
 *   sendDueTripReminders(now, { zone })  trip-booking: lead time before each
 *                       confirmed booking on a trip (tripFlightLeadMin for
 *                       flights, tripOtherLeadMin otherwise); trip-checkin: when
 *                       a flight's check-in opens (details.checkin_opens in the
 *                       departure zone, else tripCheckinLeadMin before it)
 *   tripsSummaryLine    'Trips: Flight BA123 14:05, Hotel X check-in 15:00' for
 *                       the morning summary (bookings in the next 24 h)
 *   claimUpcomingTrips  trips starting tripUpcomingDays after today, claimed as
 *                       trip-upcoming once per local date
 *
 * Due means now >= the reminder moment and now < the booking's start (UTC; each
 * booking has its own zone), so a missed tick sends late but never after the
 * start. Drafts and unfiled bookings never get reminders. Exactly once through
 * notification_sends (claimed before the push); for_date is the UTC date of the
 * moment the reminder is for, so a booking moved to another day is reminded
 * again. Never throws.
 *
 * A push shows on the lock screen: title, local time and place name only, never
 * the reference, address or notes. Never a title in a log line:
 *   [trip-reminders] sent|skipped|failed — kind=… count=… zone=… reason=…
 */
import { pool } from '../db/pool.js';
import { logger } from './logger.js';
import { sendToAllDevices } from './push.js';
import { readPushSettings } from './pushSettings.js';
import { NOTIFY_KINDS, claimSend, finishSends, stateFor } from './notificationSends.js';
import { formatLocal } from './tripTime.js';
import { DAY_MS, localClock, listTitles, plural, trySend, logOutcome } from './reminderCommon.js';
import { REMINDER_MAX_ATTEMPTS, REMINDERS_PER_TICK, REMINDER_TTL_S } from './constants.js';

const LOG = '[trip-reminders]';
const TRIPS_URL = '/admin/trips.html';

const tripUrl = (tripId) => `/admin/trip.html?id=${tripId}`;

// ── Pure parts

const dayFormat = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' });

// 'today' | 'tomorrow' | 'Fri 12 Mar': the booking's local date against today in its zone
function dayWord(localIso, zone, now) {
  const date = String(localIso).slice(0, 10);
  const today = localClock(now, zone).date;
  if (date === today) return 'today';
  const tomorrow = new Date(Date.parse(`${today}T12:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
  if (date === tomorrow) return 'tomorrow';
  return dayFormat.format(new Date(`${date}T12:00:00Z`)).replace(',', '');
}

/**
 * The push for one booking: trip-booking ('Flight BA123' / 'Gatwick 14:05') or
 * trip-checkin ('Check-in open' / 'BA123 · tomorrow 14:05'). Reads only the
 * title, place name, flight number and start time, so nothing else can leak.
 */
export function buildTripMessage(kind, booking, { currentZone, now = new Date() } = {}) {
  const time = formatLocal(booking.start_local, booking.start_tz, { currentZone });
  const base = { url: tripUrl(booking.trip_id), tag: `${kind}-${booking.id}`, kind };
  if (kind === NOTIFY_KINDS.tripCheckin) {
    const flight = String(booking.details?.flight_number ?? '').trim() || booking.title;
    return { title: 'Check-in open', body: `${flight} · ${dayWord(booking.start_local, booking.start_tz, now)} ${time}`, ...base };
  }
  const place = String(booking.start_place_name ?? '').trim();
  return { title: booking.title, body: place ? `${place} ${time}` : time, ...base };
}

/** One booking in the summary line: 'Flight BA123 14:05', 'Hotel X check-in 15:00'. */
export function summaryItem(booking, currentZone) {
  const time = formatLocal(booking.start_local, booking.start_tz, { currentZone });
  return booking.type === 'stay' ? `${booking.title} check-in ${time}` : `${booking.title} ${time}`;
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

// The columns a message needs; start_local as 'YYYY-MM-DDTHH:MI' for formatLocal
const BOOKING_COLS = `b.id, b.trip_id, b.type, b.title, b.start_place_name, b.start_tz, b.details,
  to_char(b.start_local, 'YYYY-MM-DD"T"HH24:MI') AS start_local`;

async function dueBookings(db, now, { flightLead, otherLead }) {
  const { rows } = await db.query(
    `SELECT ${BOOKING_COLS}, to_char(s.start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS for_date
     FROM trip_bookings b
     CROSS JOIN LATERAL (SELECT b.start_local AT TIME ZONE b.start_tz AS start_at) s
     WHERE b.status = 'confirmed' AND b.trip_id IS NOT NULL
       AND s.start_at > $1::timestamptz
       AND s.start_at - make_interval(mins => CASE WHEN b.type = 'flight' THEN $2::int ELSE $3::int END) <= $1::timestamptz
       AND NOT EXISTS (SELECT 1 FROM notification_sends n
                       WHERE n.kind = 'trip-booking' AND n.item_id = b.id AND n.for_date = (s.start_at AT TIME ZONE 'UTC')::date
                         AND (n.state <> 'failed' OR n.attempts >= $4))
     ORDER BY s.start_at, b.id
     LIMIT $5`,
    [now, flightLead, otherLead, REMINDER_MAX_ATTEMPTS, REMINDERS_PER_TICK],
  );
  return rows;
}

// checkin_opens is validated as a real YYYY-MM-DDTHH:MM on the way in. A
// hand-edited row that isn't (the wrong shape, or 2027-02-30) never reaches the
// ::timestamp cast, which would stop every flight's check-in reminder: it falls
// back to the lead time like a flight with none, and is logged by id when due.
async function dueCheckins(db, now, { checkinLead }) {
  const { rows } = await db.query(
    `SELECT ${BOOKING_COLS}, to_char(c.checkin_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS for_date,
            (b.details ? 'checkin_opens' AND NOT o.ok) AS bad_checkin_opens
     FROM trip_bookings b
     CROSS JOIN LATERAL (SELECT b.start_local AT TIME ZONE b.start_tz AS start_at) s
     CROSS JOIN LATERAL (SELECT COALESCE(b.details->>'checkin_opens' ~ '^\\d{4}-\\d{2}-\\d{2}T([01]\\d|2[0-3]):[0-5]\\d$'
                                     AND pg_input_is_valid(b.details->>'checkin_opens', 'timestamp'), false) AS ok) o
     CROSS JOIN LATERAL (SELECT CASE
         WHEN o.ok THEN (b.details->>'checkin_opens')::timestamp AT TIME ZONE b.start_tz
         ELSE s.start_at - make_interval(mins => $2::int) END AS checkin_at) c
     WHERE b.type = 'flight' AND b.status = 'confirmed' AND b.trip_id IS NOT NULL
       AND s.start_at > $1::timestamptz
       AND c.checkin_at <= $1::timestamptz
       AND NOT EXISTS (SELECT 1 FROM notification_sends n
                       WHERE n.kind = 'trip-checkin' AND n.item_id = b.id AND n.for_date = (c.checkin_at AT TIME ZONE 'UTC')::date
                         AND (n.state <> 'failed' OR n.attempts >= $3))
     ORDER BY s.start_at, b.id
     LIMIT $4`,
    [now, checkinLead, REMINDER_MAX_ATTEMPTS, REMINDERS_PER_TICK],
  );
  for (const b of rows) {
    if (b.bad_checkin_opens) logger.warn(`${LOG} bad checkin_opens — kind=trip-checkin booking=${b.id} using=lead-time`);
  }
  return rows;
}

/** 'Trips: Flight BA123 14:05, Hotel X check-in 15:00' for confirmed bookings starting in [now, now + 24 h), or null. */
export async function tripsSummaryLine(db, now, zone) {
  const { rows } = await db.query(
    `SELECT ${BOOKING_COLS}
     FROM trip_bookings b
     CROSS JOIN LATERAL (SELECT b.start_local AT TIME ZONE b.start_tz AS start_at) s
     WHERE b.status = 'confirmed' AND b.trip_id IS NOT NULL
       AND s.start_at >= $1::timestamptz AND s.start_at < $1::timestamptz + interval '24 hours'
     ORDER BY s.start_at, b.id
     LIMIT 50`,
    [now],
  );
  const items = [];
  for (const b of rows) {
    try {
      items.push(summaryItem(b, zone));
    } catch (err) {
      logger.warn({ err: err?.message }, `${LOG} skipped — kind=trip-summary booking=${b.id} reason=bad-booking`);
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

async function sendKind(db, kind, bookings, { now, zone, env, send }) {
  const out = { ...zero(), due: bookings.length };
  for (const booking of bookings) {
    const id = await claimSend(db, { kind, itemId: booking.id, forDate: booking.for_date });
    if (!id) continue;   // another tick has it
    let state;
    try {
      state = stateFor(await trySend(send, buildTripMessage(kind, booking, { currentZone: zone, now }), env, REMINDER_TTL_S, LOG));
    } catch (err) {
      // A message that can't be built (a zone this runtime doesn't know): final, not retried
      logger.error({ err: err?.message }, `${LOG} failed — kind=${kind} booking=${booking.id} reason=bad-booking`);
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
      add(await sendKind(db, kind, await dueBookings(db, now, {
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
