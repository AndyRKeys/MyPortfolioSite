// The trip pages' plan rules (#759): moments, the lead card, Later today and
// the rest of the trip, check-in, gaps, At a glance and the list's hero trip.
// No DOM, so Node can test it (scripts/tests/test-trips-plan.mjs); next-card.js,
// glance.js and list.js draw the results.
//
// Only confirmed bookings count. Every comparison with now uses a segment's
// start_utc / end_utc (an untimed side is 00:00 local on its date). now is a
// Date, zone an IANA zone, today a 'YYYY-MM-DD' date in the browser's zone.
import { addDays, bookingSpan, segmentRowTitle, shortDayLabel, stayPlace, typeInfo, zoneLabel } from './format.js';
import { bookingDayNumber, bookingLastDate, daysBetween, hasDayLines, nightsCovered } from './days.js';

// A timed moment takes the lead within this many minutes of its start
export const LEAD_WINDOW_MIN = 180;

const MIN_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MIN_MS;
const DEFAULT_CHECKIN_LEAD_MIN = 1440;
const CHECKIN_NOTE_DAYS = 7;
// Stay and car segments are a start and an end; every other kind is one span
const TWO_SIDED_KINDS = new Set(['stay', 'car']);

const confirmed = bookings => (bookings ?? []).filter(b => b.status === 'confirmed');
const byStartDate = (a, b) => ((a.start_date ?? '') < (b.start_date ?? '') ? -1 : (a.start_date ?? '') > (b.start_date ?? '') ? 1 : 0);

// ── Clock and zones

const formatters = new Map();
function formatter(zone, options) {
    const key = `${zone}|${JSON.stringify(options)}`;
    if (!formatters.has(key)) formatters.set(key, new Intl.DateTimeFormat('en-GB', { timeZone: zone, hourCycle: 'h23', ...options }));
    return formatters.get(key);
}
const partsOf = (zone, options, instant) =>
    Object.fromEntries(formatter(zone, options).formatToParts(instant).map(p => [p.type, p.value]));

const DATE_PARTS = { year: 'numeric', month: '2-digit', day: '2-digit' };
const CLOCK_PARTS = { ...DATE_PARTS, hour: '2-digit', minute: '2-digit', second: '2-digit' };

// The local date in a zone at an instant: 'YYYY-MM-DD'
export function todayIn(zone, now) {
    const p = partsOf(zone, DATE_PARTS, now);
    return `${p.year}-${p.month}-${p.day}`;
}

const clockIn = (zone, instant) => {
    const p = partsOf(zone, { hour: '2-digit', minute: '2-digit' }, instant);
    return `${p.hour}:${p.minute}`;
};
const weekdayIn = (zone, instant) => formatter(zone, { weekday: 'short' }).format(instant);

// How far the zone's clock is ahead of UTC at an instant, in ms
function zoneOffsetMs(zone, instant) {
    const p = partsOf(zone, CLOCK_PARTS, instant);
    const wall = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
    return wall - Math.floor(instant.getTime() / 1000) * 1000;
}

// A local 'YYYY-MM-DDTHH:MM' in a zone as an instant (the offset looked up
// through Intl, as zoneLabel does, and checked once more at the result)
function localToInstant(local, zone) {
    const wall = Date.parse(`${local}:00Z`);
    const first = wall - zoneOffsetMs(zone, new Date(wall));
    return new Date(wall - zoneOffsetMs(zone, new Date(first)));
}

// ── Moments

// A moment's identity, the same across lists built separately
export const momentKey = m => `${m.booking.id}|${m.segment.id}|${m.role}`;

// Under way: a timed span that has started and not ended
const isUnderWay = (m, now) => m.role === 'span' && m.timed && m.until && m.at <= now && now < m.until;
export const momentUnderWay = isUnderWay;

// When an under-way span ends, for its row: "18:00" today, else "Sat 14 Feb
// 18:00" (or the bare day with a date-only end)
export function untilText(m, today) {
    const { end_date: date, end_time: time } = m.segment;
    if (date === today) return time ?? 'end of today';
    return [shortDayLabel(date), time].filter(Boolean).join(' ');
}

// A span under way longer than this gives the lead to a timed moment within
// LEAD_WINDOW_MIN (Ruling 23: a 3-day festival never hides an imminent flight)
const LONG_SPAN_MS = DAY_MS;
const isLongSpan = m => m.until - m.at > LONG_SPAN_MS;

// Still to come: a timed moment after now, or under way; a date-only one until its date ends
const isAhead = (m, now) => (m.timed ? m.at > now || isUnderWay(m, now) : m.at.getTime() + DAY_MS > now.getTime());

function moment(booking, segment, role, side) {
    const timed = Boolean(segment[`${side}_time`]);
    let until = null;
    if (role === 'span' && segment.end_date) {
        const end = Date.parse(segment.end_utc);
        until = new Date(segment.end_time ? end : end + DAY_MS);
    }
    return {
        booking, segment, role, timed, until,
        date: segment[`${side}_date`],
        tz: side === 'end' ? segment.end_tz ?? segment.start_tz : segment.start_tz,
        at: new Date(segment[`${side}_utc`]),
        inTour: booking.type === 'tour',
    };
}

// The things that can be next: one span per flight, transport, activity or
// other segment; a start and (with an end date) an end per stay or car
// segment; nothing for a stay inside a tour. Sorted by instant, then booking
// and segment order.
export function buildMoments(bookings) {
    const out = [];
    confirmed(bookings).forEach((booking, b) => {
        (booking.segments ?? []).forEach((segment, s) => {
            const add = (role, side) => out.push({ m: moment(booking, segment, role, side), b, s });
            if (!TWO_SIDED_KINDS.has(segment.kind)) add('span', 'start');
            else if (!(segment.kind === 'stay' && booking.type === 'tour')) {
                add('start', 'start');
                if (segment.end_date) add('end', 'end');
            }
        });
    });
    out.sort((x, y) => x.m.at - y.m.at || x.b - y.b || x.s - y.s);
    return out.map(x => x.m);
}

// ── Tour days

// A booking with day lines on a date: its day N of M, the town and hotel of
// its latest-placed stay covering that night (null with none) and that day's lines
export function tourDayInfo(booking, date) {
    if (!booking) return null;
    const day = bookingDayNumber(booking, date);
    if (!day) return null;
    const stay = (booking.segments ?? [])
        .filter(s => s.kind === 'stay' && nightsCovered(s).includes(date))
        .sort((a, b) => Date.parse(a.start_utc) - Date.parse(b.start_utc))
        .at(-1) ?? null;
    const place = stay ? stayPlace(stay) : { town: null, hotel: null };
    const lines = (booking.days ?? []).find(d => d.offset === day - 1)?.lines ?? [];
    return { booking, day, of: bookingDayNumber(booking, bookingLastDate(booking)), town: place.town, hotel: place.hotel, stay, lines };
}

const staysOn = (booking, date) => (booking.segments ?? []).some(s => s.kind === 'stay' && nightsCovered(s).includes(date));

// The confirmed booking with day lines that the date falls in: with several,
// the one with a stay that night, then the earliest start
export function activeTour(bookings, date) {
    const tours = confirmed(bookings).filter(b => hasDayLines(b) && bookingDayNumber(b, date) !== null);
    return tours.sort((a, b) => Number(staysOn(b, date)) - Number(staysOn(a, date)) || byStartDate(a, b))[0] ?? null;
}

// ── The lead card

// The spec's five rules in order: under way (Now); a timed moment within
// LEAD_WINDOW_MIN; today's tour day; the next moment, timed or date-only; none.
// A span under way for more than 24 h comes after rule 2 (Ruling 23).
export function leadCard(bookings, now, today) {
    const moments = buildMoments(bookings);
    const nextTimed = moments.find(m => m.timed && m.at > now) ?? null;
    const tourInfo = tourDayInfo(activeTour(bookings, today), today);
    const underWay = moments.filter(m => isUnderWay(m, now));
    const shortUnderWay = underWay.find(m => !isLongSpan(m));

    let lead;
    if (shortUnderWay) lead = { kind: 'now', moment: shortUnderWay };
    else if (nextTimed && nextTimed.at - now <= LEAD_WINDOW_MIN * MIN_MS) lead = { kind: 'next', moment: nextTimed };
    else if (underWay.length) lead = { kind: 'now', moment: underWay[0] };
    else if (tourInfo) lead = { kind: 'tour', info: tourInfo };
    else {
        const next = moments.find(m => isAhead(m, now));
        lead = next ? { kind: 'next', moment: next } : { kind: 'none' };
    }
    const tourToday = lead.kind === 'now' || lead.kind === 'next' ? tourInfo : null;
    return { lead, tourToday, nextTimed };
}

// ── Countdown

// "in 40 min", "in 1 h 40 min" ("in 2 h" on the hour), "Tomorrow 10:03", "Fri 10:03", "in 23 days",
// in the zone given
export function countdownText(target, now, zone) {
    const minutes = Math.max(0, Math.round((target - now) / MIN_MS));
    if (minutes < 60) return `in ${minutes} min`;
    if (minutes < 24 * 60) return `in ${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
    const days = daysBetween(todayIn(zone, now), todayIn(zone, target));
    // A week on, less an hour, is today's weekday again: "in 7 days", never "Fri 10:03" on a Friday
    if (minutes < 7 * 24 * 60 && days < 7) return `${days === 1 ? 'Tomorrow' : weekdayIn(zone, target)} ${clockIn(zone, target)}`;
    return `in ${days} days`;
}

// A moment's when: the countdown when timed, else "Today", "Tomorrow" or "Fri 14 Mar"
export function whenText(m, now, zone) {
    if (m.timed) return countdownText(m.at, now, zone);
    const today = todayIn(zone, now);
    if (m.date === today) return 'Today';
    if (m.date === addDays(today, 1)) return 'Tomorrow';
    return shortDayLabel(m.date);
}

// ── Trip days

// Day N of M while today is within the trip; else days until it, or after
export function tripDay(trip, today) {
    if (today < trip.start_date) return { kind: 'before', days: daysBetween(today, trip.start_date) };
    if (today > trip.end_date) return { kind: 'after' };
    return { kind: 'during', n: daysBetween(trip.start_date, today) + 1, m: daysBetween(trip.start_date, trip.end_date) + 1 };
}

// The trip page header's "Day 5 of 11", "In 3 days" or "Ended"
export function tripDayText(trip, today) {
    const d = tripDay(trip, today);
    if (d.kind === 'during') return `Day ${d.n} of ${d.m}`;
    return d.kind === 'before' ? `In ${d.days} day${d.days === 1 ? '' : 's'}` : 'Ended';
}

// The header's summary (the dates are drawn beside it): wide "11 days · 9
// bookings · Tokyo GMT+9", phone "Day 5 of 11 · Times in Tokyo GMT+9". The zone
// is the one the owner is in now: the end zone (else the start zone) of the
// latest confirmed segment started by now; before any has started, the first
// one's start zone; left out with none.
export function tripSummary(trip, bookings, today, now) {
    const segments = confirmed(bookings).flatMap(b => b.segments ?? [])
        .sort((a, b) => Date.parse(a.start_utc) - Date.parse(b.start_utc));
    const started = segments.filter(s => Date.parse(s.start_utc) <= now.getTime()).at(-1);
    const tz = started ? started.end_tz ?? started.start_tz : segments[0]?.start_tz;
    const zone = tz ? zoneLabel(tz, now) : null;
    const days = daysBetween(trip.start_date, trip.end_date) + 1;
    const count = confirmed(bookings).length;
    const wide = [`${days} day${days === 1 ? '' : 's'}`, `${count} booking${count === 1 ? '' : 's'}`, zone].filter(Boolean);
    return { wide: wide.join(' · '), phone: [tripDayText(trip, today), zone && `Times in ${zone}`].filter(Boolean).join(' · ') };
}

export function tripStatus(trip, today) {
    if (today < trip.start_date) return 'upcoming';
    return today > trip.end_date ? 'ended' : 'in-progress';
}

// ── Words for the lead card and its rows

const sideOf = m => (m.role === 'end' ? 'end' : 'start');

// A moment's local clock time in its own zone, or null for a date-only one
export const momentTime = m => m.segment[`${sideOf(m)}_time`] ?? null;

// "Check-in: Hotel", "Drop-off: Car hire" for a stay or car's two moments;
// a span by its segment's row title
export function momentTitle(m) {
    const title = segmentRowTitle(m.booking, m.segment);
    if (m.role === 'span') return title;
    const info = typeInfo(m.segment.kind);
    return `${m.role === 'start' ? info.start : info.end}: ${title}`;
}

// The line over the lead card: "Now · until 12:18", "Next · in 1 h 10 min",
// "Today · Tour day 6 of 13"; null with nothing left. A timed moment's when is
// in its own zone (its clock), a date-only one's against today in `zone`.
export function leadLabel(lead, now, zone) {
    if (lead.kind === 'tour') return `Today · Tour day ${lead.info.day} of ${lead.info.of}`;
    if (lead.kind === 'none') return null;
    const m = lead.moment;
    if (lead.kind === 'now') return `Now · until ${m.segment.end_time ?? shortDayLabel(m.segment.end_date)}`;
    return `Next · ${whenText(m, now, m.timed ? m.tz : zone)}`;
}

// The check-in note (checkinNote) as a sentence, the clock in the departure zone
export function checkinText(note, now) {
    const title = segmentRowTitle(note.booking, note.segment);
    if (note.open) return `Check-in is open for ${title}.`;
    const zone = note.segment.start_tz;
    const label = zoneLabel(zone, note.opensAt);
    // "in 9 h 55 min" names the clock too; "Sun 06:55" already has it. Mid-sentence, "tomorrow"
    const when = countdownText(note.opensAt, now, zone).replace(/^Tomorrow/, 'tomorrow');
    return `Check-in for ${title} opens ${when}${when.startsWith('in ') ? `, at ${clockIn(zone, note.opensAt)}` : ''} ${label}.`;
}

// ── Later today and the rest

// Today's moments after the lead (after now for a tour lead), only while the
// trip is under way. A date-only moment dated today sorts at 00:00, before a
// timed lead, so it is kept whatever its place. A timed moment is today when its instant falls on today
// in the zone; a date-only one when its own date is today (it has no instant).
export function laterToday(trip, moments, lead, now, today, zone) {
    if (tripDay(trip, today).kind !== 'during') return [];
    let after;
    if (lead.kind === 'now' || lead.kind === 'next') {
        const key = momentKey(lead.moment);
        const i = moments.findIndex(m => momentKey(m) === key);
        // A span under way that doesn't lead (a long one giving way, Ruling 23)
        // started before the lead, so it is kept whatever its place
        after = moments.filter((m, j) => j > i || (j !== i && ((!m.timed && m.date === today) || isUnderWay(m, now))));
    } else if (lead.kind === 'tour') after = moments;
    else return [];
    const kept = after.filter(m => isAhead(m, now) && (isUnderWay(m, now) || (m.timed ? todayIn(zone, m.at) === today : m.date === today)));
    // Under way first ("Now · until …"), then the rest in time order
    return [...kept.filter(m => isUnderWay(m, now)), ...kept.filter(m => !isUnderWay(m, now))];
}

const tourDayRow = (booking, date) => {
    const info = tourDayInfo(booking, date);
    return { kind: 'tour-day', booking, day: info.day, date, town: info.town, hotel: info.hotel, firstLine: info.lines[0] ?? null, items: [] };
};

// The rest of the trip, after the lead and Later today. A tour still to come
// or under way (the one under way, else the next to start; any other tour's
// moments stay plain rows) shows as a row per remaining day, holding every
// moment on that date: the tour's own first, then other bookings', each in
// time order. During a tour (today inside it) the heading is "Rest of the
// tour", its days start tomorrow (today is the tour card or the compact
// block, so the tour's own items today are left out) and the moments after
// its last day are in `after`.
export function restRows(bookings, moments, lead, later, now, today) {
    const skip = new Set([lead.moment, ...later].filter(Boolean).map(momentKey));
    const active = activeTour(bookings, today);
    const remaining = moments.filter(m => isAhead(m, now) && !skip.has(momentKey(m))
        && !(active && m.booking === active && m.date <= today));
    const tour = active
        ?? confirmed(bookings).filter(b => hasDayLines(b) && (bookingLastDate(b) ?? '') >= today).sort(byStartDate)[0];
    const span = tour ? bookingSpan(tour) : null;

    const dayRows = new Map();
    if (span) {
        for (let date = tour === active ? addDays(today, 1) : span.first; date <= span.last; date = addDays(date, 1)) {
            dayRows.set(date, tourDayRow(tour, date));
        }
    }

    const pending = [...dayRows.keys()].sort();
    const rows = [];
    const after = [];
    const flush = (date, inclusive) => {
        while (pending.length && (pending[0] < date || (inclusive && pending[0] === date))) rows.push(dayRows.get(pending.shift()));
    };
    const activeLast = active ? bookingLastDate(active) : null;
    for (const m of remaining) {
        if (activeLast && m.date > activeLast) {
            after.push(m);
            continue;
        }
        const row = dayRows.get(m.date);
        flush(m.date, Boolean(row));
        if (row) row.items.push(m);
        else rows.push({ kind: 'moment', moment: m });
    }
    flush('9999-12-31', true);
    // The tour's own items first (a stable sort keeps time order in each group)
    for (const row of dayRows.values()) row.items.sort((a, b) => Number(a.booking !== row.booking) - Number(b.booking !== row.booking));
    return { heading: active ? 'Rest of the tour' : 'Rest of the trip', rows, after };
}

// ── The whole lead, and what its layout depends on

// Everything the lead area draws: the lead card, the compact tour block, the
// check-in note, Later today and the rest. zone is the browser's; leadMin the
// check-in lead time from Settings (undefined: 24 h).
export function leadPlan({ trip, bookings, now, today, zone, leadMin }) {
    const { lead, tourToday, nextTimed } = leadCard(bookings, now, today);
    const moments = buildMoments(bookings);
    const later = laterToday(trip, moments, lead, now, today, zone);
    const rest = restRows(bookings, moments, lead, later, now, today);
    return { lead, tourToday, nextTimed, moments, later, rest, note: checkinNote(bookings, now, leadMin) };
}

// What the lead area's layout depends on: which moment or tour day leads,
// the compact block, the Next timed line, the check-in note, the rows. While it
// stays the same, the clock only updates the label, countdown and check-in
// texts in place, so focus, a selection and Copied stay put.
export function leadShape(plan) {
    const { lead, tourToday, nextTimed, later, rest, note } = plan;
    const leadKey = lead.kind === 'tour' ? `${lead.info.booking.id}|${lead.info.day}` : lead.moment ? momentKey(lead.moment) : null;
    return JSON.stringify([
        lead.kind, leadKey,
        tourToday ? [tourToday.booking.id, tourToday.day] : null,
        lead.kind === 'tour' && nextTimed ? momentKey(nextTimed) : null,
        note ? [note.booking.id, note.segment.id] : null,
        later.map(momentKey),
        rest.heading,
        rest.rows.map(row => (row.kind === 'tour-day' ? [row.booking.id, row.date, row.items.map(momentKey)] : momentKey(row.moment))),
        rest.after.map(momentKey),
    ]);
}

// ── Check-in

const LOCAL_MINUTE = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/;
function realLocal(v) {
    if (typeof v !== 'string' || !LOCAL_MINUTE.test(v)) return false;
    const date = new Date(`${v}:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(v);   // 30 Feb rolls over, month 13 is invalid
}

// When a flight segment's check-in opens: details.checkin_opens (local time in
// the departure zone) when valid, else departure minus leadMin (default 24 h)
export function checkinOpensAt(segment, leadMin) {
    const local = segment.details?.checkin_opens;
    if (realLocal(local)) {
        try {
            return localToInstant(local, segment.start_tz);
        } catch {
            // a zone this runtime doesn't know: the lead time below
        }
    }
    return new Date(Date.parse(segment.start_utc) - (leadMin ?? DEFAULT_CHECKIN_LEAD_MIN) * MIN_MS);
}

// Timed flight segments of confirmed bookings not yet departed, soonest first
function flightsAhead(bookings, now) {
    return confirmed(bookings)
        .flatMap(booking => (booking.segments ?? []).filter(s => s.kind === 'flight' && s.start_time && new Date(s.start_utc) > now)
            .map(segment => ({ booking, segment })))
        .sort((a, b) => Date.parse(a.segment.start_utc) - Date.parse(b.segment.start_utc));
}

// The phone's check-in note: the next flight segment, while its check-in
// opens within 7 days (or is open)
export function checkinNote(bookings, now, leadMin) {
    const next = flightsAhead(bookings, now)[0];
    if (!next) return null;
    const opensAt = checkinOpensAt(next.segment, leadMin);
    if (opensAt - now > CHECKIN_NOTE_DAYS * DAY_MS) return null;
    return { segment: next.segment, booking: next.booking, opensAt, open: opensAt <= now };
}

// ── Gaps and nights

// The trip's nights (start date to the night before the end date) and which
// are covered: by a stay segment (tour stays too), or by a flight or
// transport segment under way over it (start date ≤ night < end date, each
// in its own zone, as stored)
function tripNights(trip, bookings) {
    const nights = [];
    for (let date = trip.start_date; date < trip.end_date; date = addDays(date, 1)) nights.push(date);
    const covered = new Set();
    for (const booking of confirmed(bookings)) {
        for (const s of booking.segments ?? []) {
            if (s.kind === 'stay') for (const night of nightsCovered(s)) covered.add(night);
            else if ((s.kind === 'flight' || s.kind === 'transport') && s.end_date) {
                for (let date = s.start_date; date < s.end_date; date = addDays(date, 1)) covered.add(date);
            }
        }
    }
    return { nights, covered };
}

export function nightsBooked(trip, bookings) {
    const { nights, covered } = tripNights(trip, bookings);
    return { booked: nights.filter(n => covered.has(n)).length, total: nights.length };
}

// The gap notices: nights from today on with no stay, then flights still to come with no
// seat (not a tour's). None once the trip has ended; one "empty" with no
// confirmed bookings.
export function findGaps(trip, bookings, now, today) {
    if (tripStatus(trip, today) === 'ended') return [];
    if (!confirmed(bookings).length) return [{ kind: 'empty' }];
    const { nights, covered } = tripNights(trip, bookings);
    // A night before today is past, never a gap (before the trip every night is ahead)
    const gaps = nights.filter(n => n >= today && !covered.has(n)).map(date => ({ kind: 'night', date }));
    for (const { booking, segment } of flightsAhead(bookings, now)) {
        if (booking.type !== 'tour' && !String(segment.details?.seat ?? '').trim()) gaps.push({ kind: 'seat', booking, segment });
    }
    return gaps;
}

// ── At a glance

export function glanceCounts(trip, bookings, now, leadMin, today) {
    const segments = confirmed(bookings).flatMap(b => b.segments ?? []);
    const count = kind => segments.filter(s => s.kind === kind).length;
    const checkinOpen = flightsAhead(bookings, now).filter(f => checkinOpensAt(f.segment, leadMin) <= now).length;

    let tour = null;
    const info = tourDayInfo(activeTour(bookings, today), today);
    if (info) tour = { booking: info.booking, day: info.day, of: info.of };
    else {
        const tours = confirmed(bookings).filter(hasDayLines).sort(byStartDate);
        const booking = tours.find(b => (bookingLastDate(b) ?? '') >= today) ?? tours[0];
        if (booking) tour = { booking };
    }
    return { flights: count('flight'), checkinOpen, nights: nightsBooked(trip, bookings), transport: count('transport'), tour };
}

// ── The trips list's hero

// A trip in progress (with several, the soonest next_segment, by its
// start_utc); else the earliest upcoming trip; else null
export function heroTrip(trips, today) {
    const nextAt = t => (t.next_segment?.start_utc ? Date.parse(t.next_segment.start_utc) : Infinity);
    const inProgress = (trips ?? []).filter(t => tripStatus(t, today) === 'in-progress');
    if (inProgress.length) return inProgress.sort((a, b) => nextAt(a) - nextAt(b) || byStartDate(a, b))[0];
    return (trips ?? []).filter(t => tripStatus(t, today) === 'upcoming').sort(byStartDate)[0] ?? null;
}

const STATUS_TEXT = { 'in-progress': 'In progress', upcoming: 'Upcoming', ended: 'Ended' };

// A trip card's status pill: "In progress", "Upcoming" or "Ended"
export const statusText = status => STATUS_TEXT[status] ?? STATUS_TEXT.ended;

// The trips list (#759): the hero (heroTrip, phone only), the other trips not
// over yet by start date (the phone's Coming up), every trip not over yet by
// start date, the hero included (the wide grid's cards), and ended trips
// newest first
export function listGroups(trips, today) {
    const hero = heroTrip(trips, today);
    const all = trips ?? [];
    const cards = all.filter(t => tripStatus(t, today) !== 'ended').sort(byStartDate);
    const coming = cards.filter(t => t !== hero);
    const past = all.filter(t => tripStatus(t, today) === 'ended')
        .sort((a, b) => (b.end_date ?? '').localeCompare(a.end_date ?? '') || (b.start_date ?? '').localeCompare(a.start_date ?? ''));
    return { hero, coming, cards, past };
}

const SPAN_KINDS = new Set(['flight', 'transport', 'activity', 'other']);

// Under way as the list's SQL has it: a flight, transport, activity or other
// segment between a timed start and a timed end
const listUnderWay = (next, now) => SPAN_KINDS.has(next.kind) && Boolean(next.start_time && next.end_time && next.end_utc)
    && Date.parse(next.start_utc) <= now.getTime() && now.getTime() < Date.parse(next.end_utc);

// A list card's next segment (the API's next_segment; no reference): its when
// ("Next · in 1 h 40 min" in its own zone, "Now · until 12:18" under way,
// "Next · Tomorrow" date-only against today in `zone`), its local time or
// "All day", title, place and kind. With none: { empty } saying why. Until the
// list is fetched again (listNeedsRefresh), a passed one reads "Started · 15:00"
// or "Ended · 12:18": a stay or car hire is never "Now" (anti-goal).
export function listNext(trip, now, zone) {
    const next = trip.next_segment;
    if (!next) return { empty: trip.booking_count > 0 ? 'Nothing else booked' : 'Nothing booked yet' };
    const timed = Boolean(next.start_time);
    const at = new Date(next.start_utc);
    let when;
    if (!timed || at > now) when = `Next · ${whenText({ timed, at, date: next.start_date }, now, timed ? next.start_tz : zone)}`;
    else if (listUnderWay(next, now)) when = `Now · until ${next.end_time}`;
    else if (SPAN_KINDS.has(next.kind) && next.end_time && next.end_utc && Date.parse(next.end_utc) <= now.getTime()) when = `Ended · ${next.end_time}`;
    else when = `Started · ${next.start_time}`;
    return { when, time: timed ? next.start_time : 'All day', title: next.booking_title, place: next.start_place_name ?? null, kind: next.kind };
}

// Why the list should be fetched again, or null: 'passed' when a shown next
// segment has passed (the server would now pick another: ask soon), else
// 'long-span' when a span under way for more than 24 h is shown (a timed
// segment coming within 3 h would now come first, Ruling 23: asking now and
// then is enough, it can only be late by the gap)
export function listNeedsRefresh(trips, now) {
    let reason = null;
    for (const { next_segment: next } of trips ?? []) {
        if (!next || Date.parse(next.start_utc) > now.getTime()) continue;
        if (!listUnderWay(next, now)) return 'passed';
        if (Date.parse(next.end_utc) - Date.parse(next.start_utc) > LONG_SPAN_MS) reason = 'long-span';
    }
    return reason;
}

// What the list's layout depends on (which trip is the hero, the cards with
// their status pills, the past trips): while it stays the same, the clock
// only updates text in place, so focus and the page stay put
export function listShape(groups, today) {
    return JSON.stringify([
        groups.hero?.id ?? null,
        groups.cards.map(t => [t.id, tripStatus(t, today)]),
        groups.past.map(t => t.id),
    ]);
}
