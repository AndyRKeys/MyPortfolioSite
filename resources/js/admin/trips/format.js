// Text for the trip pages (#731). No DOM, so Node can test it:
// scripts/tests/test-trips-format.mjs

// Dates are YYYY-MM-DD calendar dates, so they are formatted in UTC: no zone
// can move them to another day
const DAY_MONTH = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short' });
const FULL_DAY = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });
const WEEKDAY = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'short' });

// icon, what it is called, and the words for its times and places
export const BOOKING_TYPES = {
    flight:    { label: 'Flight',    icon: '✈',  start: 'Departs',   end: 'Arrives',   from: 'From',     to: 'To' },
    transport: { label: 'Transport', icon: '🚆', start: 'Departs',   end: 'Arrives',   from: 'From',     to: 'To' },
    stay:      { label: 'Stay',      icon: '🏨', start: 'Check-in',  end: 'Check-out', from: 'Place',    to: 'Check-out place' },
    car:       { label: 'Car hire',  icon: '🚗', start: 'Pick-up',   end: 'Drop-off',  from: 'Pick-up',  to: 'Drop-off' },
    activity:  { label: 'Activity',  icon: '🎟', start: 'Starts',    end: 'Ends',      from: 'Place',    to: 'End place' },
    other:     { label: 'Other',     icon: '📌', start: 'Starts',    end: 'Ends',      from: 'Place',    to: 'End place' },
};

export const typeInfo = type => BOOKING_TYPES[type] || BOOKING_TYPES.other;

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const asDate = date => new Date(`${date}T00:00:00Z`);

// "Sun 14 Mar 2027"
export function dayLabel(date) {
    return `${WEEKDAY.format(asDate(date))} ${FULL_DAY.format(asDate(date))}`;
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

// ── Places

const isCoord = v => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));

// [lat, lng] of a booking's start or end place, or null
export function placePoint(booking, which) {
    const lat = booking[`${which}_lat`];
    const lng = booking[`${which}_lng`];
    return isCoord(lat) && isCoord(lng) ? [Number(lat), Number(lng)] : null;
}

// Phone directions (geo:) and OpenStreetMap directions to a point. Never Google (spec anti-goal).
export function directionsLinks([lat, lng]) {
    return [
        { label: 'Directions', href: `geo:${lat},${lng}?q=${lat},${lng}` },
        { label: 'OpenStreetMap', href: `https://www.openstreetmap.org/directions?route=%3B${lat}%2C${lng}` },
    ];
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

// The delete question names how many bookings go with the trip
export function deleteTripQuestion(trip) {
    const n = (trip.booking_count || 0) + (trip.draft_count || 0);
    return n
        ? `Delete "${trip.name}" and its ${plural(n, 'booking')}? This can't be undone.`
        : `Delete "${trip.name}"? It has no bookings. This can't be undone.`;
}
