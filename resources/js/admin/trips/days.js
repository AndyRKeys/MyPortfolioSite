// A trip's bookings as days (#768): which stays cover each night, a tour's day
// lines, date-only items and timed items. No DOM, so Node can test it
// (scripts/tests/test-trips-format.mjs); timeline.js draws the result.
//
// Dates are 'YYYY-MM-DD' local dates, as the trip reads return them.
// nightsCovered and bookingDayNumber are the twins of the same functions in
// backend/utils/tripSegments.js (the backend image doesn't ship resources/ and
// there is no build step, so the two are kept in step by hand).
import { addDays, bookingSpan, dayLabel } from './format.js';

const DAY_MS = 24 * 60 * 60 * 1000;

// ── Local dates

// Whole days from date a to date b, counted in UTC so no zone or DST change gets in the way
export function daysBetween(a, b) {
    return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
}

// ── Nights and days (twins of backend/utils/tripSegments.js)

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
    const last = bookingLastDate(booking);
    if (date < first || date > last) return null;
    return daysBetween(first, date) + 1;
}

// The booking's last day: the latest segment end date (or start date)
export const bookingLastDate = booking => bookingSpan(booking)?.last ?? null;

// The booking editor's Days boxes: one per day from day 1 to the span's last
// day, and on to any saved day past it (so no saved line is hidden).
// span: { first, last } or null; days: the saved [{ offset, lines }] or null.
// Each: { offset, date, day }.
export function dayBoxes(span, days) {
    if (!span) return [];
    const saved = (days ?? []).filter(d => d.lines?.length).map(d => d.offset);
    const count = Math.max(daysBetween(span.first, span.last) + 1, ...saved.map(offset => offset + 1));
    return Array.from({ length: count }, (_, offset) => ({ offset, date: addDays(span.first, offset), day: offset + 1 }));
}

// ── Days

// A booking's day lines are shown when it is a tour or has lines at all
export const hasDayLines = booking => booking.type === 'tour' || (booking.days ?? []).some(d => d.lines?.length);

const byStart = (a, b) => (a.segment.start_utc < b.segment.start_utc ? -1 : a.segment.start_utc > b.segment.start_utc ? 1 : 0);

const emptyDay = date => ({ date, label: dayLabel(date), stays: [], tourLines: [], allDay: [], timed: [] });

// bookings: confirmed bookings with their segments. Returns one entry per day,
// in date order (but for the repeat below): { date, label, stays, tourLines, allDay, timed }.
// - stays: each stay segment covering that night: { booking, segment, tourDay, lines }.
//   tourDay is { day, of } for a booking with day lines, else null; that day's
//   lines go on the booking's last stay covering the night.
// - tourLines: a day with lines but no stay night of that booking: { booking, day, lines }.
// - allDay: date-only segments starting that day (and a date-only stay with no night).
// - timed: segments with a start time, on their local start date, in real-time
//   order; a date repeats when that order goes back a local day (flying west
//   past midnight). The blocks above go on the first entry for a date.
export function buildDays(bookings) {
    const blocks = new Map();   // date → the day its stays, lines and all-day items go on
    const dayFor = date => {
        if (!blocks.has(date)) blocks.set(date, emptyDay(date));
        return blocks.get(date);
    };
    const timed = [];

    for (const booking of bookings) {
        const segments = booking.segments ?? [];
        const withLines = hasDayLines(booking);
        const of = withLines ? bookingDayNumber(booking, bookingLastDate(booking)) : null;

        for (const segment of segments) {
            if (segment.start_time) timed.push({ booking, segment });
            if (segment.kind === 'stay') {
                const nights = nightsCovered(segment);
                if (!nights.length && !segment.start_time) dayFor(segment.start_date).allDay.push({ booking, segment });
                for (const night of nights) {
                    const day = withLines ? bookingDayNumber(booking, night) : null;
                    dayFor(night).stays.push({ booking, segment, tourDay: day ? { day, of } : null, lines: [] });
                }
            } else if (!segment.start_time) {
                dayFor(segment.start_date).allDay.push({ booking, segment });
            }
        }

        if (!withLines) continue;
        // Each day's lines: on the last stay of this booking covering that night, else on their own
        for (const { offset, lines } of booking.days ?? []) {
            if (!lines?.length || offset < 0 || offset >= of) continue;
            const day = offset + 1;
            const date = addDays(booking.start_date ?? segments[0].start_date, offset);
            const stay = dayFor(date).stays.filter(s => s.booking === booking).at(-1);
            if (stay) stay.lines = lines;
            else dayFor(date).tourLines.push({ booking, day, lines });
        }
    }

    for (const day of blocks.values()) day.stays.sort(byStart);
    timed.sort(byStart);

    // Runs of timed items on one local date, in real-time order
    const runs = [];
    for (const item of timed) {
        const date = item.segment.start_date;
        const last = runs[runs.length - 1];
        if (last?.date === date) last.timed.push(item);
        else runs.push({ ...emptyDay(date), timed: [item] });
    }

    // Each date's blocks go on its first run; dates with no timed item slot in by date
    const pending = [...blocks.keys()].filter(date => !runs.some(r => r.date === date)).sort();
    const days = [];
    const seen = new Set();
    for (const run of runs) {
        while (pending.length && pending[0] < run.date) days.push(blocks.get(pending.shift()));
        if (!seen.has(run.date) && blocks.has(run.date)) Object.assign(run, { ...blocks.get(run.date), timed: run.timed });
        seen.add(run.date);
        days.push(run);
    }
    days.push(...pending.map(date => blocks.get(date)));
    return days;
}
