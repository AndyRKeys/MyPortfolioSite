// Text for the trip pages (#731). No DOM, so Node can test it:
// scripts/tests/test-trips-format.mjs

// Dates are YYYY-MM-DD calendar dates, so they are formatted in UTC: no zone
// can move them to another day
const DAY_MONTH = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short' });
const FULL_DAY = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });
const WEEKDAY = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'short' });

// icon, what it is called, and the words for its times and places: booking
// types and segment kinds (#768: a segment's kind is one of these but tour)
export const BOOKING_TYPES = {
    flight:    { label: 'Flight',    icon: '✈',  start: 'Departs',   end: 'Arrives',   from: 'From',     to: 'To' },
    transport: { label: 'Transport', icon: '🚆', start: 'Departs',   end: 'Arrives',   from: 'From',     to: 'To' },
    stay:      { label: 'Stay',      icon: '🏨', start: 'Check-in',  end: 'Check-out', from: 'Place',    to: 'Check-out place' },
    car:       { label: 'Car hire',  icon: '🚗', start: 'Pick-up',   end: 'Drop-off',  from: 'Pick-up',  to: 'Drop-off' },
    activity:  { label: 'Activity',  icon: '🎟', start: 'Starts',    end: 'Ends',      from: 'Place',    to: 'End place' },
    tour:      { label: 'Tour',      icon: '🧭', start: 'Starts',    end: 'Ends',      from: 'Place',    to: 'End place' },
    other:     { label: 'Other',     icon: '📌', start: 'Starts',    end: 'Ends',      from: 'Place',    to: 'End place' },
};

export const typeInfo = type => BOOKING_TYPES[type] || BOOKING_TYPES.other;

// A type's badge colour (#759): blue for travel, orange for stays and tours,
// grey for the rest (--trip-travel, --trip-stay, --trip-other in styles.css)
const TYPE_GROUPS = { flight: 'travel', transport: 'travel', stay: 'stay', tour: 'stay' };
export const typeGroup = type => TYPE_GROUPS[type] || 'other';

// A segment's kinds: every booking type but tour (a tour stop is a stay), as
// SEGMENT_KINDS in backend/middleware/validate.js
export const SEGMENT_KINDS = Object.keys(BOOKING_TYPES).filter(type => type !== 'tour');

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const asDate = date => new Date(`${date}T00:00:00Z`);
const DAY_MS = 24 * 60 * 60 * 1000;

// A YYYY-MM-DD date moved by whole days, counted in UTC so no zone or DST change gets in the way
export function addDays(date, days) {
    return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

// "Sun 14 Mar 2027"
export function dayLabel(date) {
    return `${WEEKDAY.format(asDate(date))} ${FULL_DAY.format(asDate(date))}`;
}

// "Sun 14 Mar", for dates near enough that the year goes without saying
export function shortDayLabel(date) {
    return `${WEEKDAY.format(asDate(date))} ${DAY_MONTH.format(asDate(date))}`;
}

// "14 Mar 2027", "14–20 Mar 2027", "28 Mar – 3 Apr 2027", "30 Dec 2027 – 2 Jan 2028"
export function dateRangeText(start, end) {
    if (!end || start === end) return FULL_DAY.format(asDate(start));
    const [sy, sm] = start.split('-');
    const [ey, em] = end.split('-');
    if (sy !== ey) return `${FULL_DAY.format(asDate(start))} – ${FULL_DAY.format(asDate(end))}`;
    if (sm !== em) return `${DAY_MONTH.format(asDate(start))} – ${FULL_DAY.format(asDate(end))}`;
    return `${Number(start.slice(8))}–${FULL_DAY.format(asDate(end))}`;
}

// A local date-time 'YYYY-MM-DDTHH:MM' as its parts
export const localDate = local => (local ? local.slice(0, 10) : '');
export const localTime = local => (local ? local.slice(11, 16) : '');

// The zone's city and its abbreviation at that instant: "New York GMT-5", "London GMT", "UTC"
export function zoneLabel(zone, instant) {
    const city = zone.split('/').pop().replace(/_/g, ' ');
    let abbr = '';
    try {
        abbr = new Intl.DateTimeFormat('en-GB', { timeZone: zone, timeZoneName: 'short' })
            .formatToParts(instant ? new Date(instant) : new Date())
            .find(p => p.type === 'timeZoneName')?.value || '';
    } catch {
        return city;   // a zone this browser doesn't know: the name alone
    }
    return abbr && abbr !== city ? `${city} ${abbr}` : city;
}

// The browser's own zone, the default for a new booking
export function browserZone() {
    try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/London';
    } catch {
        return 'Europe/London';
    }
}

// A zone as one key whatever its spelling ('europe/london', 'Asia/Saigon'),
// like the server's canonicalZone (tripTime.js), so retyping the same zone is
// not an edit. Not a zone: the trimmed text, so any change still counts.
export function zoneKey(zone) {
    const text = String(zone ?? '').trim();
    if (!text) return '';
    try {
        return new Intl.DateTimeFormat('en-GB', { timeZone: text }).resolvedOptions().timeZone;
    } catch {
        return text;
    }
}

// ── A booking's span (#768)

// Its first day (the first segment's start date) and last day (the latest
// segment end date, or start date for a segment with no end), or null with no segments
export function bookingSpan(booking) {
    const segments = booking?.segments ?? [];
    const first = booking?.start_date ?? segments[0]?.start_date ?? null;
    if (!first) return null;
    const last = segments.reduce((max, s) => {
        const end = s.end_date ?? s.start_date;
        return end > max ? end : max;
    }, first);
    return { first, last };
}

// Shift dates: the booking's first and last day once moved by `days` (every
// segment moves by the same amount, as POST /bookings/:id/shift does)
export function shiftPreview(booking, days) {
    const span = bookingSpan(booking);
    return span ? { first: addDays(span.first, days), last: addDays(span.last, days) } : null;
}

// The status line after Shift dates: 'Moved "X" 3 days later.'
export function shiftedText(title, days) {
    return `Moved "${title}" ${plural(Math.abs(days), 'day')} ${days > 0 ? 'later' : 'earlier'}.`;
}

// ── Places

const isCoord = v => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));

// [lat, lng] of a booking's start or end place, or null
export function placePoint(booking, which) {
    const lat = booking[`${which}_lat`];
    const lng = booking[`${which}_lng`];
    return isCoord(lat) && isCoord(lng) ? [Number(lat), Number(lng)] : null;
}

// A segment's flat place columns (start_place_name, start_address, start_city,
// start_country, start_lat, start_lng) as the place a request sends ({ name,
// address, city, country, lat, lng }), or null when none is set; placeColumns
// is the way back. A point needs both coordinates.
const PLACE_KEYS = { name: 'place_name', address: 'address', city: 'city', country: 'country' };

export function placeFromSegment(segment, which) {
    const place = {};
    for (const [key, column] of Object.entries(PLACE_KEYS)) place[key] = segment[`${which}_${column}`] ?? null;
    const point = placePoint(segment, which);
    place.lat = point?.[0] ?? null;
    place.lng = point?.[1] ?? null;
    return Object.values(place).some(v => v !== null) ? place : null;
}

export function placeColumns(which, place) {
    const out = {};
    for (const [key, column] of Object.entries(PLACE_KEYS)) out[`${which}_${column}`] = place?.[key] ?? null;
    out[`${which}_lat`] = place?.lat ?? null;
    out[`${which}_lng`] = place?.lng ?? null;
    return out;
}

// The map's route lines: one [start, end] pair of [lat, lng] per segment
// with both points placed (and not the same point); separate segments are never joined
export function routeLines(bookings) {
    const lines = [];
    for (const booking of bookings ?? []) {
        for (const segment of booking.segments ?? []) {
            const start = placePoint(segment, 'start');
            const end = placePoint(segment, 'end');
            if (start && end && (start[0] !== end[0] || start[1] !== end[1])) lines.push([start, end]);
        }
    }
    return lines;
}

// Phone directions (geo:) and OpenStreetMap directions to a point. Never Google (spec anti-goal).
export function directionsLinks([lat, lng]) {
    return [
        { label: 'Directions', href: `geo:${lat},${lng}?q=${lat},${lng}` },
        { label: 'OpenStreetMap', href: `https://www.openstreetmap.org/directions?route=%3B${lat}%2C${lng}` },
    ];
}

// ── Stays, tour days and segment rows (#768)

// Where a stay is: the town (place city, else place name) and the hotel (the
// place name, when the city is set and the name is not just the town). The same
// rule as the morning summary's tour day (tourDayFor, backend/utils/tripReminders.js).
export function stayPlace(segment) {
    const city = segment.start_city?.trim() || null;
    const place = segment.start_place_name?.trim() || null;
    return { town: city ?? place, hotel: city && place !== city ? place : null };
}

// "Tour · Northern Highlights, day 6 of 13"; "<title>, day 2 of 3" for a booking that isn't a tour
export function tourDayText(booking, { day, of }) {
    return `${booking.type === 'tour' ? 'Tour · ' : ''}${booking.title}, day ${day} of ${of}`;
}

// A segment's own label: the airports of a flight with both, else the start
// place name, else "part N". The twin of segmentLabel in backend/utils/tripSegments.js.
export function segmentLabel(segment) {
    const from = segment.details?.departure_airport;
    const to = segment.details?.arrival_airport;
    if (segment.kind === 'flight' && from && to) return `${from} → ${to}`;
    if (segment.start_place_name) return segment.start_place_name;
    return `part ${segment.position + 1}`;
}

// A segment row's title: the booking title, with the segment label after it
// when the booking has several segments (segmentTitle on the server, uncut)
export function segmentRowTitle(booking, segment) {
    return (booking.segments?.length ?? 1) > 1 ? `${booking.title} · ${segmentLabel(segment)}` : booking.title;
}

// ── Gaps and At a glance (#759; the rules are plan.js)

// One gap notice (findGaps) as a sentence. A booking with several flight
// segments names the leg with no seat.
export function gapText(gap) {
    if (gap.kind === 'night') return `No stay booked for the night of ${shortDayLabel(gap.date)}`;
    if (gap.kind === 'seat') {
        const flights = (gap.booking.segments ?? []).filter(s => s.kind === 'flight').length;
        return `${gap.booking.title}${flights > 1 ? ` · ${segmentLabel(gap.segment)}` : ''} has no seat yet`;
    }
    return 'Nothing booked yet';
}

// A reminder lead time: "45 min", "1 h 30 min", "1 day" (whole days only)
export function leadTimeText(minutes) {
    if (minutes < 60) return `${minutes} min`;
    if (minutes % 1440 === 0) return plural(minutes / 1440, 'day');
    return `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
}

// The At a glance box as { label, value } lines, from glanceCounts (plan.js)
// and the push settings (null when they couldn't be read: no reminders line)
export function glanceLines(counts, settings) {
    const lines = [];
    if (counts.flights) {
        lines.push({ label: 'Flights', value: `${counts.flights}${counts.checkinOpen ? ` · check-in open for ${counts.checkinOpen}` : ''}` });
    }
    if (counts.nights.total) lines.push({ label: 'Nights booked', value: `${counts.nights.booked} of ${counts.nights.total}` });
    if (counts.transport) lines.push({ label: 'Transport', value: String(counts.transport) });
    const tour = counts.tour;
    if (tour?.day) lines.push({ label: 'Tour', value: `${tour.booking.title} · day ${tour.day} of ${tour.of}` });
    else if (tour) {
        const span = bookingSpan(tour.booking);
        if (span) lines.push({ label: 'Tour', value: dateRangeText(span.first, span.last) });
    }
    if (settings) {
        lines.push({
            label: 'Reminders',
            value: `${leadTimeText(settings.tripFlightLeadMin)} before flights · ${leadTimeText(settings.tripOtherLeadMin)} before others`
                + ` · check-in ${leadTimeText(settings.tripCheckinLeadMin)} before`,
        });
    }
    return lines;
}

// ── Counts

// Trips not over yet: ending today or later. today: YYYY-MM-DD
export const isUpcoming = (trip, today) => trip.end_date >= today;

// The dashboard card: "2 upcoming · 1 to check"
export function tripCountText(trips, drafts, today) {
    return `${trips.filter(t => isUpcoming(t, today)).length} upcoming · ${drafts.length} to check`;
}

// A trip's row: "3 bookings · 1 to check", "No bookings yet"
export function bookingCountText({ booking_count: confirmed = 0, draft_count: drafts = 0 }) {
    const parts = [confirmed ? plural(confirmed, 'booking') : 'No bookings yet'];
    if (drafts) parts.push(`${drafts} to check`);
    return parts.join(' · ');
}

// A trip card's confirmed counts by booking type (#759), in the editor's order,
// zeros left out: [{ type, n, text: '2 Flight' }]
export function typeCountParts(counts) {
    return Object.keys(BOOKING_TYPES)
        .filter(type => Number(counts?.[type]) > 0)
        .map(type => ({ type, n: Number(counts[type]), text: `${Number(counts[type])} ${BOOKING_TYPES[type].label}` }));
}

// "2 Flight · 1 Tour"; '' with none
export const typeCountText = counts => typeCountParts(counts).map(p => p.text).join(' · ');

// The delete question names how many bookings go with the trip
export function deleteTripQuestion(trip) {
    const n = (trip.booking_count || 0) + (trip.draft_count || 0);
    return n
        ? `Delete "${trip.name}" and its ${plural(n, 'booking')}? This can't be undone.`
        : `Delete "${trip.name}"? It has no bookings. This can't be undone.`;
}

// ── The booking editor (#768)

// A day's box as its lines: one per line, trimmed, blank ones left out
export const linesFromText = text => String(text ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);

// The Days boxes ([offset, text] pairs) as the request's days, in day order;
// null when no day has a line
export function daysFromTexts(entries) {
    const days = entries.map(([offset, text]) => ({ offset, lines: linesFromText(text) }))
        .filter(day => day.lines.length)
        .sort((a, b) => a.offset - b.offset);
    return days.length ? days : null;
}

const BOOKING_EDIT_FIELDS = ['type', 'title', 'provider', 'reference', 'notes', 'days'];

// Whether two request values are the same (null and undefined count as one)
export const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// The update body for an edit: each booking field that changed, and the
// whole segment list (the server replaces it) when any segment changed, moved,
// came or went. before and now: { type, title, provider, reference, notes, days, segments }.
export function bookingChanges(before, now) {
    const out = {};
    for (const key of BOOKING_EDIT_FIELDS) if (!same(before[key], now[key])) out[key] = now[key] ?? null;
    if (!same(before.segments, now.segments)) out.segments = now.segments;
    return out;
}

// A segment item whose timed end is before its timed start in the same zone
// (both times set, zoneKey equal). Other zones, and date-only sides, are the
// server's check (the end check in backend/utils/trips.js).
export function endBeforeStart(item) {
    if (!item.start_time || !item.end_time || !item.end_date || zoneKey(item.start_tz) !== zoneKey(item.end_tz)) return false;
    return `${item.end_date}T${item.end_time}` < `${item.start_date}T${item.start_time}`;
}

// A 400 from the booking routes that names a segment ("segments.1.end_time:
// Must be a time, as HH:MM", 0-based, the first of several "; "-joined
// issues): { index, field, text }, or null when no issue names a segment.
// field is the rest of the path: 'end_time', 'details.seat', 'start_place.name'.
export function segmentError(message) {
    for (const issue of String(message ?? '').split('; ')) {
        const match = /^segments\.(\d+)\.([a-z_][\w.]*): (.+)$/s.exec(issue);
        if (match) return { index: Number(match[1]), field: match[2], text: match[3] };
    }
    return null;
}

// ── Forwarded emails (Check now, the mail log, Read again)

const MAIL_OUTCOMES = {
    imported:   { label: 'Imported',   tone: 'success' },
    unreadable: { label: 'Unreadable', tone: 'warn' },
    duplicate:  { label: 'Duplicate',  tone: 'info' },
    rejected:   { label: 'Rejected',   tone: 'danger' },
    requeued:   { label: 'Queued',     tone: 'info' },
};

// A log outcome's label and its activity-badge tone
export const mailOutcome = outcome => MAIL_OUTCOMES[outcome] || { label: String(outcome), tone: 'info' };

const MAIL_REASONS = {
    'not-owner': 'not an allowed sender',
    'auth-failed': "didn't pass Outlook's sender check",
};
export const mailReasonText = reason => (reason ? MAIL_REASONS[reason] || reason : '');

// "3 bookings" when one email's latest read saved more than one; '' otherwise
// (null for rows read before migration 016, shown as one)
export const mailBookingsText = n => (n > 1 ? plural(n, 'booking') : '');

// "Checked 2: 1 imported, 1 unreadable", "Checked: no new emails", "Mail isn't set up yet"
// The status line while Check now or Read again waits: PDFs and tours are read
// with several model questions, so a reply can take minutes (#776)
export const MAIL_WAIT_TEXT = 'Checking… this can take a few minutes for PDFs and tours';

export function mailCheckText(r) {
    if (r.result === 'not-configured') return "Mail isn't set up yet";
    const parts = ['imported', 'unreadable', 'duplicate', 'rejected'].filter(k => r[k]).map(k => `${r[k]} ${k}`);
    const found = r.checked ? `Checked ${r.checked}: ${parts.join(', ') || 'nothing new'}` : 'Checked: no new emails';
    if (r.result === 'failed') return `${r.checked ? `${found}. ` : ''}The check failed. Try again in a few minutes`;
    return found;
}

// "1 Jul 2027, 10:05" in the browser's zone (or the one given)
export function mailReceivedText(iso, timeZone) {
    if (!iso) return '';
    return new Intl.DateTimeFormat('en-GB', { timeZone, day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
        .format(new Date(iso));
}

// ── The link to a forwarded email (#767 pulled into #764)

// Outlook on the web's hosts: the same allow-list as the server's
// (backend/utils/tripMailLink.js; test-trips-format.mjs checks they match)
export const OUTLOOK_HOSTS = ['outlook.live.com', 'outlook.office.com', 'outlook.office365.com', 'outlook.office365.us'];

// The email's Outlook link when it is Outlook's own (https, an allowed host,
// no user or port, at most 2,048 characters), else null. The server already
// checked it; the page checks again before it makes a link.
export function outlookLink(value) {
    if (typeof value !== 'string' || !value || value.length > 2048) return null;
    let url;
    try {
        url = new URL(value);
    } catch {
        return null;
    }
    if (url.protocol !== 'https:' || !OUTLOOK_HOSTS.includes(url.hostname) || url.username || url.password || url.port) return null;
    return url.href.length > 2048 ? null : url.href;
}

// ── Review flags (#731, migration 014)

// What each reason asks the owner to check, under the flagged field
const FLAG_TEXT = {
    'zone-fallback':  'Time zone not found: check the times',
    'zone-country':   'Time zone taken from the country: check it',
    'zone-model':     'Time zone guessed: check it',
    'zone-offset':    'Time zone from the UTC offset: check it',
    'time-assumed':   'Assumed: the email gave a date only',
    'time-unknown':   'No time found: this is when the email arrived',
    'date-check':     'Check the date: the weekday or year may be wrong',
    'title-subject':  'Taken from the email subject',
    'title-default':  'No title found',
    'code-unprinted': 'Airport code not printed in the email: not used',
    'code-mismatch':  'The model read a different airport: check it',
    'code-from-city': 'Airport guessed from the city: check it',
    'flightno-email': 'Flight number read from the email: check it',
    'dropped':        "Couldn't read this: please fill it in",
    'date-missing':   'Date missing: set it',
    'type-guessed':   'Type guessed from the segments: check it',
    'model-unchecked': 'Read by the model but not checked: check it',
    'layout-read':    "Read from the ticket's layout: check it",
};
export const flagText = reason => FLAG_TEXT[reason] || 'Check this';

// The flagged fields as Map<field, reasons[]>, in the order they came
export function flagsByField(flags) {
    const byField = new Map();
    for (const { field, reason } of Array.isArray(flags) ? flags : []) {
        if (!byField.has(field)) byField.set(field, []);
        if (!byField.get(field).includes(reason)) byField.get(field).push(reason);
    }
    return byField;
}

// "1 thing to check", "3 things to check"; '' for none
export const flagSummaryText = n => (n ? `${plural(n, 'thing')} to check` : '');

// One segment's review flags ([] for none or no such segment)
export function flagsForSegment(booking, segmentId) {
    const flags = (booking?.segments ?? []).find(s => s.id === segmentId)?.review_flags;
    return Array.isArray(flags) ? flags : [];
}

// How many fields are flagged (fields, not reasons), the booking's own and
// its segments' (#768)
export function flagCount(booking) {
    return flagsByField(booking?.review_flags).size
        + (booking?.segments ?? []).reduce((sum, s) => sum + flagsByField(s.review_flags).size, 0);
}

// "3 to check" for a booking's badge; '' for none
export function flagBadgeText(booking) {
    const n = flagCount(booking);
    return n ? `${n} to check` : '';
}
