/**
 * Booking emails read wholly or partly in code, from their known layouts
 * (#731, PR #764 round 7), before or beside the local model
 * (utils/tripMailExtract.js runs them and validates what they give):
 *
 *   aurignyLegs   Aurigny's confirmation, read whole: one flight per leg.
 *                 Recognised by "Aurigny" in the forwarded sender's name or
 *                 the subject, plus "Booking Reference:". Each leg is four
 *                 lines: 'GR0123 05 Mar 27', '<origin> <destination> [T]',
 *                 '07:10 08:05', '<FARE> <baggage>' (the fare line optional).
 *                 Places are Aurigny's network by name (AURIGNY_PLACES,
 *                 longest first); a letter after a name is a terminal (S
 *                 South, N North), kept for the departure only. An arrival
 *                 earlier than the departure is the next day; a leg over 6
 *                 hours (swapped times) is a miss. A line that starts like a
 *                 leg header ('GR0456 19…') but isn't one, or a header without
 *                 its route and times lines, is a miss too: a leg is never
 *                 skipped. Any leg that doesn't read gives no result at all:
 *                 { miss: <reason> }.
 *   bookingComStay  Booking.com's stay confirmation, read in part: the
 *                 fields it gives win over the model's. Recognised by a
 *                 Booking.com sender, or 'Confirmation:' plus Check-in and
 *                 Check-out lines.
 *   tourActivity  a tour operator's email the model couldn't read: a trip
 *                 name, a printed date range and destination, which the
 *                 reader makes a `tour` booking with one date-only stay.
 *
 * Pure functions, no logging: the caller logs method and miss markers only,
 * never a value.
 */
import { emailReference } from './tripMailFields.js';
import { isBookingSite } from './tripMailTitle.js';
import { parseHumanDate } from './tripMailDates.js';

const pad = (n) => String(n).padStart(2, '0');
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// A real date as 'YYYY-MM-DD', or null (31 Apr, 29 Feb 2027)
function isoDate(y, m, d) {
  const at = new Date(Date.UTC(y, m - 1, d));
  if (at.getUTCFullYear() !== y || at.getUTCMonth() !== m - 1 || at.getUTCDate() !== d) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

function nextDay(date) {
  const at = new Date(`${date}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() + 1);
  return at.toISOString().slice(0, 10);
}

const lines = (text) => String(text ?? '').split('\n').map((l) => l.trim());

// ── Aurigny

export const AURIGNY_NAME = 'Aurigny';

// Aurigny's network as its emails name it → IATA code
const AURIGNY_PLACES = [
  ['Guernsey', 'GCI'], ['Alderney', 'ACI'], ['Jersey', 'JER'], ['London Gatwick', 'LGW'], ['London City', 'LCY'],
  ['London Stansted', 'STN'], ['Southampton', 'SOU'], ['Bristol', 'BRS'], ['Birmingham', 'BHX'], ['East Midlands', 'EMA'],
  ['Exeter', 'EXT'], ['Manchester', 'MAN'], ['Leeds Bradford', 'LBA'], ['Norwich', 'NWI'], ['Dinard', 'DNR'],
  ['Paris Charles de Gaulle', 'CDG'], ['Paris CDG', 'CDG'], ['Grenoble', 'GNB'], ['Geneva', 'GVA'], ['Dublin', 'DUB'],
  ['Edinburgh', 'EDI'],
].sort((a, b) => b[0].length - a[0].length);

const TERMINALS = { S: 'South', N: 'North' };
const LEG_RE = /^(GR\s?\d{3,4})\s+(\d{1,2})\s+([A-Za-z]{3})\s+(\d{2})$/;
// anything that starts like a leg header: one that isn't LEG_RE is a miss, never skipped
const LEG_LIKE_RE = /^GR\s?\d{3,4}\s+\d/;
const MAX_LEG_MINUTES = 6 * 60;   // Aurigny's longest sectors are about 2 hours
const TIMES_RE = /^(\d{1,2}):(\d{2})\s+(\d{1,2}):(\d{2})$/;
const FARE_RE = /^([A-Z]{3,20})(?![A-Za-z])/;

/** Whether this email is Aurigny's confirmation (by sender or subject, and its reference label). */
export function isAurigny({ subject, text, sender }) {
  const named = /aurigny/i.test(String(sender ?? '')) || /aurigny/i.test(String(subject ?? ''));
  return named && /Booking Reference:/i.test(String(text ?? ''));
}

// A place name at the start of rest, as [code, the rest after it], or null
function placeAt(rest) {
  const lower = rest.toLowerCase();
  for (const [name, code] of AURIGNY_PLACES) {
    const n = name.toLowerCase();
    if (lower.startsWith(n) && (rest.length === n.length || rest[n.length] === ' ')) return [code, rest.slice(n.length).trim()];
  }
  return null;
}

// '<origin> [T] <destination> [T]' → { from, to, terminal } (the departure
// terminal's name, or null), or null when a name isn't Aurigny's or more is left
function route(line) {
  let rest = line;
  const codes = [];
  let terminal = null;
  for (const end of ['from', 'to']) {
    const hit = placeAt(rest);
    if (!hit) return null;
    codes.push(hit[0]);
    rest = hit[1];
    const t = /^([A-Z])(?:\s+|$)/.exec(rest);
    if (t) {
      if (end === 'from') terminal = TERMINALS[t[1]] ?? t[1];
      rest = rest.slice(t[0].length);
    }
  }
  if (rest || codes[0] === codes[1]) return null;
  return { from: codes[0], to: codes[1], terminal };
}

/**
 * Aurigny's legs, each a flat flight (one booking's fields with one leg's
 * times; no zones or places: the caller takes them from the airport table
 * and joins the legs into one booking), or { miss: reason } when any leg
 * doesn't read: no-legs, date, route, times.
 * @returns {{ legs: object[] } | { miss: string }}
 */
export function aurignyLegs(text) {
  const all = lines(text);
  const reference = emailReference(String(text ?? '')) ?? undefined;
  const legs = [];
  for (let i = 0; i < all.length; i += 1) {
    if (!LEG_LIKE_RE.test(all[i])) continue;
    const head = LEG_RE.exec(all[i]);
    // a header that doesn't read, or with no route and times lines after it
    const followedBy = [all[i + 1], all[i + 2]];
    if (!head || followedBy.some((l) => l === undefined || LEG_LIKE_RE.test(l))) return { miss: 'date' };
    const [, flightNumber, day, mon, yy] = head;
    const month = MONTHS.indexOf(mon.toLowerCase()) + 1;
    const date = month ? isoDate(2000 + Number(yy), month, Number(day)) : null;
    if (!date) return { miss: 'date' };
    const where = route(all[i + 1] ?? '');
    if (!where) return { miss: 'route' };
    const t = TIMES_RE.exec(all[i + 2] ?? '');
    if (!t || Number(t[1]) > 23 || Number(t[3]) > 23 || Number(t[2]) > 59 || Number(t[4]) > 59) return { miss: 'times' };
    const [dep, arr] = [`${pad(t[1])}:${t[2]}`, `${pad(t[3])}:${t[4]}`];
    // an arrival before the departure is the next day; longer than 6 hours is a misread (swapped times)
    const minutes = (Number(t[3]) * 60 + Number(t[4]) - Number(t[1]) * 60 - Number(t[2]) + 1440) % 1440;
    if (minutes === 0 || minutes > MAX_LEG_MINUTES) return { miss: 'times' };
    const fareLine = all[i + 3] ?? '';
    const fare = LEG_RE.test(fareLine) ? null : FARE_RE.exec(fareLine)?.[1] ?? null;
    legs.push({
      type: 'flight',
      provider: AURIGNY_NAME,
      ...(reference && { reference }),
      start_local: `${date}T${dep}`,
      end_local: `${arr < dep ? nextDay(date) : date}T${arr}`,
      details: {
        airline: AURIGNY_NAME,
        flight_number: flightNumber.replace(/\s+/g, ''),
        departure_airport: where.from,
        arrival_airport: where.to,
        ...(fare && { fare }),
        ...(where.terminal && { terminal: where.terminal }),
      },
    });
    i += 2;
  }
  return legs.length ? { legs } : { miss: 'no-legs' };
}

// ── Booking.com

const CONFIRMATION_RE = /\bConfirmation(?:\s+number)?:\s*([0-9][0-9.]{4,20}[0-9])/i;
const CHECK_RE = (word) => new RegExp(String.raw`^\s*${word}\s*:?\s+(.+?)\s*(?:\(([^)]*)\))?\s*$`, 'im');
const TIME_IN_WINDOW_RE = /(\d{1,2})(?:[:.](\d{2}))?\s*([ap]\.?m\.?)?/gi;
const OFFSET_RE = /\[\s*(?:UTC|GMT)?\s*([+-])(\d{1,2})(?::?(\d{2}))?\s*\]/i;

/** Whether this email is Booking.com's stay confirmation. */
export function isBookingCom({ text, sender }) {
  if (sender && isBookingSite(sender) && /booking/i.test(sender)) return true;
  const t = String(text ?? '');
  return CONFIRMATION_RE.test(t) && CHECK_RE('Check-in').test(t) && CHECK_RE('Check-out').test(t);
}

// Every time in a window '(14:00 - 23:00)', '(2:00 PM - 11:00 PM)', as 'HH:MM'
function windowTimes(window) {
  const out = [];
  for (const [, h, m, ampm] of String(window ?? '').matchAll(TIME_IN_WINDOW_RE)) {
    if (m === undefined && !ampm) continue;
    let hour = Number(h);
    const minute = m === undefined ? 0 : Number(m);
    if (minute > 59) continue;
    if (ampm) {
      if (hour < 1 || hour > 12) continue;
      hour = hour % 12 + (/^p/i.test(ampm) ? 12 : 0);
    } else if (hour > 23) continue;
    out.push(`${pad(hour)}:${pad(minute)}`);
  }
  return out;
}

// The check-in or check-out line as a human date and time the model's
// reader understands ('Wednesday, 10 March 2027 14:00'), or the bare date
// when no window is printed (read as date-only: no time is assumed, #768);
// null when the date doesn't read
function checkTime(text, word, pick, receivedAt) {
  const m = CHECK_RE(word).exec(text);
  if (!m) return null;
  const date = m[1].replace(/\s*,?\s*(?:from|until|after|before)\b.*$/i, '').trim();
  if (!parseHumanDate(date, receivedAt)) return null;
  const times = windowTimes(m[2]);
  const time = pick === 'first' ? times[0] : times.at(-1);
  return time ? `${date} ${time}` : date;
}

// A printed offset '[+07]', '[+05:30]', '[UTC-3]' as '+07:00' (property local time), or null
function printedOffset(text) {
  const m = OFFSET_RE.exec(text);
  if (!m) return null;
  return `${m[1]}${pad(m[2])}:${m[3] ?? '00'}`;
}

/**
 * The fields Booking.com's confirmation prints, as a partial model-shaped
 * booking (start_local and end_local in a form the model's reader parses),
 * plus the printed offset for when the place gives no zone. null when the
 * check-in date doesn't read.
 * @returns {{ fields: object, offset: string|null } | null}
 */
export function bookingComStay({ subject, text, receivedAt }) {
  const t = String(text ?? '');
  const start = checkTime(t, 'Check-in', 'first', receivedAt);
  if (!start) return null;
  const end = checkTime(t, 'Check-out', 'last', receivedAt);
  const reference = CONFIRMATION_RE.exec(t)?.[1];
  const hotel = /\bconfirmed at\s+(.+?)\s*(?:[|(–-]\s.*)?$/im.exec(String(subject ?? ''))?.[1]
    ?? /^(.+?)\s+is expecting you\b/im.exec(t)?.[1];
  const city = /\bYour booking in\s+(.+?)\s+is confirmed\b/i.exec(t)?.[1];
  const address = /^\s*Location\s*:?\s+(.+?)\s*$/im.exec(t)?.[1];
  const country = address?.split(',').at(-1).trim() || undefined;
  const room = /\bYour reservation\s+\d+\s+nights?\s*,\s*(.+?)\s*$/im.exec(t)?.[1];
  const place = { ...(hotel && { name: hotel.trim() }), ...(address && { address }), ...(city && { city }), ...(country && { country }) };
  return {
    fields: {
      type: 'stay',
      // recognised by its layout alone, another hotel's email keeps the model's provider
      ...(/booking\.com/i.test(`${subject ?? ''}\n${t}`) && { provider: 'Booking.com' }),
      ...(hotel && { title: hotel.trim() }),
      ...(reference && { reference }),
      start_local: start,
      ...(end && { end_local: end }),
      ...(Object.keys(place).length && { start_place: place }),
      ...(room && { details: { room_type: room } }),
    },
    offset: printedOffset(t),
  };
}

// ── A tour fallback

const MONTH_WORD = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?`;
const DASH = String.raw`\s*(?:-|–|—|to)\s*`;
// '30 Jan 2027 - 11 Feb 2027', '30 Jan - 11 Feb 2027', '3 - 11 Feb 2027'
const DMY_RANGE_RE = new RegExp(String.raw`\b(\d{1,2})(?:\s+(${MONTH_WORD}))?(?:\s+(20\d{2}))?${DASH}(\d{1,2})\s+(${MONTH_WORD})\s+(20\d{2})\b`, 'i');
// 'Jan 15 - 27, 2027', 'Mar 3 - Apr 2, 2027'
const MDY_RANGE_RE = new RegExp(String.raw`\b(${MONTH_WORD})\s+(\d{1,2})(?:,?\s+(20\d{2}))?${DASH}(?:(${MONTH_WORD})\s+)?(\d{1,2}),?\s+(20\d{2})\b`, 'i');
// Labels may share a line, as on a receipt ('Participant: … Trip Name: … Destination: … Trip Date: …'):
// a value then ends at the next known label and colon, or the line's end
const RECEIPT_LABELS = '(?:trip[ \\t]+name|trip[ \\t]+dates?|trip[ \\t]+price|trip|destination|participants?|travell?ers?|receipt[ \\t]+number|booking[ \\t]+(?:number|reference)|dates?|travel[ \\t]+dates?|departure|price|total|amount)';
const NEXT_LABEL = String.raw`(?=[ \t]+${RECEIPT_LABELS}[ \t]?:|[ \t]*$)`;
const TRIP_NAME_RE = new RegExp(String.raw`(?:^|[ \t])Trip(?:[ \t]+Name)?[ \t]*:[ \t]*(\S.{1,149}?)${NEXT_LABEL}`, 'im');
const DESTINATION_RE = new RegExp(String.raw`(?:^|[ \t])Destination[ \t]*:[ \t]*(\S.{1,149}?)${NEXT_LABEL}`, 'im');

const isoOf = (day, month, year) => {
  const p = parseHumanDate(`${day} ${month} ${year}`);
  return p && !p.yearInferred ? p.date : null;
};

const monthNo = (word) => MONTHS.indexOf(word.toLowerCase().slice(0, 3)) + 1;

// The start's year when only the end's is printed: the year before when the
// start month is after the end month (28 Dec - 3 Jan 2028 starts in 2027)
function startYear(m1, m2, y1, y2) {
  if (y1) return y1;
  return m1 && m2 && monthNo(m1) > monthNo(m2) ? String(Number(y2) - 1) : y2;
}

// The first trip date range in text as { start, end } 'YYYY-MM-DD', or null
function rangeIn(text) {
  const d = DMY_RANGE_RE.exec(text);
  if (d) {
    const [, d1, m1, y1, d2, m2, y2] = d;
    const start = isoOf(d1, m1 ?? m2, startYear(m1, m2, y1, y2));
    const end = isoOf(d2, m2, y2);
    if (start && end && start <= end) return { start, end };
  }
  const m = MDY_RANGE_RE.exec(text);
  if (m) {
    const [, m1, d1, y1, m2, d2, y2] = m;
    const start = isoOf(d1, m1, startYear(m1, m2, y1, y2));
    const end = isoOf(d2, m2 ?? m1, y2);
    if (start && end && start <= end) return { start, end };
  }
  return null;
}

// A range on a labelled line (Dates:, Trip Date(s):, Travel dates:,
// Departure:) first; anywhere else only when no labelled line has one
const RANGE_LINE_RE = /(?:^|[ \t])(?:dates?|trip[ \t]+dates?|travel[ \t]+dates?|departure)[ \t]*:[ \t]*(.+)$/gim;
function dateRange(text) {
  for (const [, line] of text.matchAll(RANGE_LINE_RE)) {
    const found = rangeIn(line);
    if (found) return found;
  }
  return rangeIn(text);
}

/** The trip's printed date range as { start, end } ('YYYY-MM-DD'), whether or not a trip name is printed, else null. */
export function tourRange(text) {
  return dateRange(String(text ?? ''));
}

/**
 * A tour the model couldn't read, from its trip name and printed date range:
 * { name, start, end, destination } (dates 'YYYY-MM-DD', destination the
 * printed text or null), or null when either is missing.
 */
export function tourActivity(text) {
  const t = String(text ?? '');
  const name = TRIP_NAME_RE.exec(t)?.[1];
  const range = name ? dateRange(t) : null;
  if (!name || !range) return null;
  return { name, ...range, destination: DESTINATION_RE.exec(t)?.[1] ?? null };
}
