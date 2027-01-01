/**
 * Pure trip segment helpers (#768): no database, no clock.
 *
 * Dates are 'YYYY-MM-DD' local dates, as the trip reads return them. The twin
 * of nightsCovered and bookingDayNumber for the admin page lives in
 * resources/js/admin/trips/days.js, and of segmentLabel in format.js (the
 * backend image doesn't ship resources/ and there is no build step, so the two
 * are kept in step by hand).
 */

const DAY_MS = 24 * 60 * 60 * 1000;
export const SEGMENT_TITLE_MAX = 120;

// ── Local dates

// Whole days from date a to date b (both 'YYYY-MM-DD'), counted in UTC so no
// zone or DST change gets in the way
function daysBetween(a, b) {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
}

function addDays(date, days) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

// ── Nights and days

// The nights a stay covers: its start date up to the night before its end
// date (Mon → Wed is Mon and Tue nights); with no end date, its start night only
export function nightsCovered(segment) {
  if (!segment.end_date) return [segment.start_date];
  const nights = [];
  for (let i = 0; i < daysBetween(segment.start_date, segment.end_date); i++) nights.push(addDays(segment.start_date, i));
  return nights;
}

// The booking's day number (1-based) on a local date: day 1 is its first
// segment's start date, its last day the latest segment end date (or start
// date, for a segment with no end). Null outside those days.
export function bookingDayNumber(booking, date) {
  const segments = booking.segments ?? [];
  const first = booking.start_date ?? segments[0]?.start_date;
  if (!first) return null;
  const last = segments.reduce((max, s) => {
    const end = s.end_date ?? s.start_date;
    return end > max ? end : max;
  }, first);
  if (date < first || date > last) return null;
  return daysBetween(first, date) + 1;
}

// ── Titles

// A segment's own label: the airports of a flight with both, else the start
// place name, else "part N". Twin: segmentLabel in resources/js/admin/trips/format.js
function segmentLabel(segment) {
  const from = segment.details?.departure_airport;
  const to = segment.details?.arrival_airport;
  if (segment.kind === 'flight' && from && to) return `${from} → ${to}`;
  if (segment.start_place_name) return segment.start_place_name;
  return `part ${segment.position + 1}`;
}

// The title of one segment, for pushes and timeline rows: the booking title
// when it has one segment, else "<title> · <label>"; cut to 120 characters
export function segmentTitle(booking, segment) {
  const title = (booking.segments?.length ?? 1) > 1 ? `${booking.title} · ${segmentLabel(segment)}` : booking.title;
  return title.length > SEGMENT_TITLE_MAX ? `${title.slice(0, SEGMENT_TITLE_MAX - 1)}…` : title;
}
