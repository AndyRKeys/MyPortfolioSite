/**
 * Human-style dates in a model's reply (#731, PR #764 round 3). Small local
 * models often copy the email's own date style ("Sun 30 Jan 18:00",
 * "30 Jan 27T18:00") instead of the ISO form they were asked for. Before such
 * a time is given up as invalid, utils/tripMailExtract.js reads it here.
 *
 * English only: month names full or 3-letter, any case; an optional weekday
 * first; an optional ",", "at" or "T" between date and time; an optional year
 * of 2 (20YY) or 4 (20YY) digits. Numeric dates (30/01/2027, 30-01-2027,
 * 30.01.2027, 2027/01/30) are day-first, month-first only when the first
 * number can't be a month. Times are 24-hour (18:00, 18.00) or 12-hour with
 * am/pm (12 am = 00:00, 12 pm = 12:00). Anything else (trailing zone names,
 * words, impossible dates) is refused: null.
 *
 * With no year, the date is the first on or after the received date minus 2
 * days (bookings are for the future; the margin allows for time zones),
 * looking at that year and the next only (29 Feb with neither: null). A date
 * is never moved to fit anything: dateCheck is set, for the owner to check,
 * when a printed weekday doesn't match, when an inferred date is 330 days or
 * more after receipt, or when a printed date is more than 2 days before it.
 * No logging here: the caller logs markers only, never values.
 *
 * Also (#768): printedDates, every full date a text prints (to check a
 * date the model gives for a time-only leg), and
 * parseClockTime, a bare clock time with no date.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const RECEIVED_MARGIN_DAYS = 2;
const FAR_DAYS = 330;   // an inferred date this far after receipt may be a wrong year guess

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH = String.raw`(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?`;
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const WEEKDAY = String.raw`(sun(?:day)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?)\.?,?\s+`;
const WEEKDAY_RE = new RegExp(`^${WEEKDAY}`);
const DAY = String.raw`(\d{1,2})(?:st|nd|rd|th)?`;
// A year not followed by a time's digits or am/pm (so "30 Jan 18:00" and "30 Jan 10 pm" have no year)
const YEAR = String.raw`(20\d{2}|\d{2})(?![\d:.]|\s*[ap]\.?m\b)`;

// Each date form, anchored at the start: [regex, (match) => { y, m, d }]
const DATE_FORMS = [
  [new RegExp(`^${DAY}[\\s-]+${MONTH}(?:[\\s-]+${YEAR})?`), (x) => ({ d: x[1], m: monthOf(x[2]), y: x[3] })],
  [new RegExp(`^${MONTH}\\s+${DAY}(?:,?\\s+${YEAR})?`), (x) => ({ m: monthOf(x[1]), d: x[2], y: x[3] })],
  [/^(20\d{2})([/.-])(\d{1,2})\2(\d{1,2})(?!\d)/, (x) => ({ y: x[1], m: x[3], d: x[4] })],
  // a dotted or dashed date needs its year, so a time like 10.30 is never a date
  [/^(\d{1,2})([/.-])(\d{1,2})\2(20\d{2}|\d{2})(?![\d:.])/, (x) => dayFirst(x[1], x[3], x[4])],
  [/^(\d{1,2})\/(\d{1,2})(?![\d/])/, (x) => dayFirst(x[1], x[2], undefined)],
];

// What may follow the date: a separator, then the time
const TIME_RE = /^(?:\s*,\s*|\s+|t)(?:at\s+)?(\d{1,2})(?:[:.h](\d{2}))?(?::\d{2})?\s*(am|pm|a\.m\.|p\.m\.)?$/;

const monthOf = (name) => MONTHS.indexOf(name.slice(0, 3)) + 1;

// Day-first; month-first only when the first number can't be a month
function dayFirst(a, b, y) {
  return Number(b) > 12 && Number(a) <= 12 ? { m: a, d: b, y } : { d: a, m: b, y };
}

const pad = (n) => String(n).padStart(2, '0');

// A real calendar date as a UTC Date, or null (31 Feb, month 13)
function realDate(y, m, d) {
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const at = new Date(Date.UTC(y, m - 1, d));
  return at.getUTCFullYear() === y && at.getUTCMonth() === m - 1 && at.getUTCDate() === d ? at : null;
}

// 'HH:MM' from the time's parts, or null when it isn't a time
function timeOf(h, min, ampm) {
  let hour = Number(h);
  const minute = min === undefined ? 0 : Number(min);
  if (min === undefined && !ampm) return null;   // a bare number is not a time
  if (minute > 59) return null;
  if (ampm) {
    if (hour < 1 || hour > 12) return null;
    const pm = ampm.startsWith('p');
    hour = hour % 12 + (pm ? 12 : 0);
  } else if (hour > 23) {
    return null;
  }
  return `${pad(hour)}:${pad(minute)}`;
}

// The received day (UTC midnight) and the earliest day a booking is expected
// on (the received day minus 2 days), from receivedAt (now if missing or bad)
function receivedDays(receivedAt) {
  const received = new Date(receivedAt ?? Date.now());
  const base = Number.isNaN(received.getTime()) ? new Date() : received;
  const day = Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate());
  return { day, floor: day - RECEIVED_MARGIN_DAYS * DAY_MS };
}

// The day and month in the floor's year, else the next year, whichever is on
// or after the floor; null when neither has it (29 Feb). Never further out.
function inferDate(m, d, floor) {
  const year = new Date(floor).getUTCFullYear();
  for (const y of [year, year + 1]) {
    const at = realDate(y, m, d);
    if (at && at.getTime() >= floor) return at;
  }
  return null;
}

/**
 * A human-style date-time as { date: 'YYYY-MM-DD', time: 'HH:MM'|null,
 * yearInferred, dateCheck }, or null when it can't be read.
 */
export function parseHumanDate(value, receivedAt) {
  if (typeof value !== 'string') return null;
  let v = value.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!v || v.length > 60) return null;
  let weekday = null;
  const wd = WEEKDAY_RE.exec(v);
  if (wd) {
    weekday = WEEKDAYS.indexOf(wd[1].slice(0, 3));
    v = v.slice(wd[0].length);
  }
  for (const [re, parts] of DATE_FORMS) {
    const x = re.exec(v);
    if (!x) continue;
    const rest = v.slice(x[0].length);
    let time = null;
    if (rest) {
      const t = TIME_RE.exec(rest);
      if (!t) continue;
      time = timeOf(t[1], t[2], t[3]);
      if (!time) return null;
    }
    const { y, m, d } = parts(x);
    const month = Number(m);
    const day = Number(d);
    const received = receivedDays(receivedAt);
    const yearInferred = y === undefined;
    const at = yearInferred ? inferDate(month, day, received.floor)
      : realDate(y.length === 2 ? 2000 + Number(y) : Number(y), month, day);
    if (!at) return null;
    // A date is never moved to fit: what looks wrong is flagged for the owner.
    // A weekday that doesn't match; an inferred year 330 days or more away; a
    // printed date before the received day minus 2 days.
    const dateCheck = (weekday !== null && at.getUTCDay() !== weekday)
      || (yearInferred && at.getTime() - received.day >= FAR_DAYS * DAY_MS)
      || (!yearInferred && at.getTime() < received.floor);
    const date = `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`;
    return { date, time, yearInferred, dateCheck };
  }
  return null;
}

// A date anywhere in running text: worded ("Tue 12 Jan", "12 January 2027",
// "Jan 12, 2027") or numeric with a year ("2027-01-12", "12/01/2027",
// "12.01.27"; a bare "12/01" may be a fraction or a score, so never), not
// inside a word or number and not followed by a time's digits.
// Each match is read by parseHumanDate, so numeric dates are day-first as there.
const SCAN_RE = new RegExp([
  String.raw`(?<![\p{L}\p{N}])(?:${WEEKDAY})?(?:${DAY}[\s-]+${MONTH}(?:[\s-]+${YEAR})?|${MONTH}\s+${DAY}(?:,?\s+${YEAR})?)(?![\p{L}\p{N}]|[:.]\d)`,
  String.raw`(?<![\p{L}\p{N}/.\-])(?:20\d{2}(?<isoSep>[/.-])\d{1,2}\k<isoSep>\d{1,2}|\d{1,2}(?<sep>[/.-])\d{1,2}\k<sep>(?:20\d{2}|\d{2}))(?![\p{L}\p{N}/]|[.:\-]\d)`,
].join('|'), 'giu');

/**
 * Every date the text prints, as a Set of full 'YYYY-MM-DD' values: the
 * printed year, else the year parseHumanDate infers from receivedAt. Used to
 * check a date the model gives for a time-only leg (#768): one that isn't
 * exactly one of these is refused, so a guessed year never passes.
 */
export function printedDates(text, receivedAt) {
  const found = new Set();
  if (typeof text !== 'string') return found;
  for (const m of text.matchAll(SCAN_RE)) {
    const h = parseHumanDate(m[0], receivedAt);
    if (h) found.add(h.date);
  }
  return found;
}

const CLOCK_RE = /^(\d{1,2})(?:[:.h](\d{2}))?(?::\d{2})?\s*(am|pm|a\.m\.|p\.m\.)?$/;

/** A bare clock time with no date ('08:40', '8.40 pm', '08:40:00') as 'HH:MM', else null. */
export function parseClockTime(value) {
  if (typeof value !== 'string') return null;
  const m = CLOCK_RE.exec(value.trim().toLowerCase());
  return m ? timeOf(m[1], m[2], m[3]) : null;
}
