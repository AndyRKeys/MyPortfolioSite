// A trip's bookings as a day-by-day timeline, each time in its own zone (#731).
// groupByLocalDay has no DOM, so Node can test it (scripts/tests/test-trips-format.mjs).
// Every text from a booking goes in through textContent, never as HTML.
import { el } from '../../utils/dom.js';
import { dayLabel, directionsLinks, flagBadgeText, localDate, localTime, placePoint, typeInfo, zoneLabel } from './format.js';

// ── Grouping

// bookings arrive sorted by start_utc. A booking's day is its own start_local
// date, so a heading repeats if real-time order goes back a local day (flying
// west past midnight): that is the order things happen in.
export function groupByLocalDay(bookings) {
    const groups = [];
    for (const booking of bookings) {
        const date = localDate(booking.start_local);
        const last = groups[groups.length - 1];
        if (last?.date === date) last.bookings.push(booking);
        else groups.push({ date, label: dayLabel(date), bookings: [booking] });
    }
    return groups;
}

// ── One booking

function text(tag, className, content) {
    return el(tag, { className, textContent: content });
}

function zoneTag(zone, instant) {
    return text('span', 'trip-zone', zoneLabel(zone, instant));
}

// "⚠ 3 to check" on a booking with review flags (#731), or null
function flagBadge(booking) {
    const words = flagBadgeText(booking);
    if (!words) return null;
    const badge = el('span', { className: 'trip-flag-badge' });
    badge.append(el('span', { 'aria-hidden': 'true', textContent: '⚠ ' }), words);
    return badge;
}

// "Airline · BA123 · Seat 12A …": the type's details, then provider and reference
function metaParts(booking) {
    const d = booking.details || {};
    const parts = [];
    if (booking.type === 'flight') {
        if (d.airline) parts.push(d.airline);
        if (d.flight_number) parts.push(d.flight_number);
        if (d.terminal) parts.push(`Terminal ${d.terminal}`);
        if (d.seat) parts.push(`Seat ${d.seat}`);
        if (d.checkin_opens) parts.push(`Check-in opens ${dayLabel(localDate(d.checkin_opens))} ${localTime(d.checkin_opens)}`);
    }
    if (booking.type === 'stay' && d.room_type) parts.push(d.room_type);
    if (booking.provider) parts.push(booking.provider);
    if (booking.reference) parts.push(`Ref ${booking.reference}`);
    return parts;
}

function buildPlace(booking, which, label) {
    const name = booking[`${which}_place_name`];
    const address = booking[`${which}_address`];
    const point = placePoint(booking, which);
    if (!name && !address && !point) return null;
    const box = el('div', { className: 'trip-place' });
    box.append(text('span', 'trip-place-label', `${label}: `));
    if (name) box.append(text('span', 'trip-place-name', name));
    if (address && address !== name) box.append(text('span', 'trip-place-address', address));
    if (point) {
        const links = el('span', { className: 'trip-place-links' });
        directionsLinks(point).forEach(({ label: linkText, href }) => {
            links.append(el('a', { href, target: '_blank', rel: 'noopener noreferrer', textContent: linkText }));
        });
        box.append(links);
    }
    return box;
}

// prevZone: the zone the timeline was in before this booking; the start time
// names its zone only when it changes, and the end time when it differs from the start
export function buildBookingRow(booking, { prevZone, onEdit } = {}) {
    const info = typeInfo(booking.type);
    const row = el('li', { className: `trip-booking is-${booking.type}` });
    const time = el('div', { className: 'trip-booking-time' });
    time.append(text('span', 'trip-start-time', localTime(booking.start_local)));
    if (booking.start_tz !== prevZone) time.append(zoneTag(booking.start_tz, booking.start_utc));

    const body = el('div', { className: 'trip-booking-body' });
    const title = el('h4', { className: 'trip-booking-heading' });
    title.append(el('span', { className: 'trip-type-icon', 'aria-hidden': 'true', textContent: info.icon }),
        text('span', 'trip-booking-title', booking.title));
    body.append(title);
    body.append(text('p', 'trip-booking-type', info.label));
    const badge = flagBadge(booking);
    if (badge) body.append(badge);

    if (booking.end_local) {
        const when = el('p', { className: 'trip-booking-when' });
        when.append(`${info.end} `, text('span', 'trip-end-time', localTime(booking.end_local)));
        if (localDate(booking.end_local) !== localDate(booking.start_local)) {
            when.append(' ', text('span', 'trip-end-day', dayLabel(localDate(booking.end_local))));
        }
        if (booking.end_tz && booking.end_tz !== booking.start_tz) when.append(' ', zoneTag(booking.end_tz, booking.end_utc));
        body.append(when);
    }

    const meta = metaParts(booking);
    if (meta.length) body.append(text('p', 'trip-booking-meta', meta.join(' · ')));
    for (const place of [buildPlace(booking, 'start', info.from), buildPlace(booking, 'end', info.to)]) {
        if (place) body.append(place);
    }
    if (booking.details?.pickup_instructions) body.append(text('p', 'trip-booking-notes', booking.details.pickup_instructions));
    if (booking.notes) body.append(text('p', 'trip-booking-notes', booking.notes));

    if (onEdit) {
        const edit = el('button', { type: 'button', className: 'btn-secondary trip-booking-edit', textContent: 'Edit' });
        edit.setAttribute('aria-label', `Edit ${booking.title}`);
        edit.addEventListener('click', () => onEdit(booking));
        body.append(edit);
    }
    row.append(time, body);
    return row;
}

// ── The timeline

// Headings and lists, one per local day. rowFor(booking, prevZone) may give the
// open editor in place of a booking's row.
export function buildTimeline(bookings, rowFor) {
    const nodes = [];
    let zone = null;
    for (const group of groupByLocalDay(bookings)) {
        const list = el('ul', { className: 'trip-day' });
        for (const booking of group.bookings) {
            list.append(rowFor(booking, zone));
            zone = booking.end_tz || booking.start_tz;
        }
        nodes.push(el('h3', { className: 'trip-day-heading', textContent: group.label }), list);
    }
    return nodes;
}

// ── Drafts

// A draft's one-line summary: type, title, when, where
export function buildDraftSummary(booking) {
    const info = typeInfo(booking.type);
    const box = el('div', { className: 'trip-draft-summary' });
    const title = el('p', { className: 'trip-booking-heading' });
    title.append(el('span', { className: 'trip-type-icon', 'aria-hidden': 'true', textContent: info.icon }),
        text('span', 'trip-booking-title', booking.title));
    const when = [info.label, `${dayLabel(localDate(booking.start_local))} ${localTime(booking.start_local)}`];
    if (booking.start_place_name) when.push(booking.start_place_name);
    box.append(title, text('p', 'trip-booking-meta', when.join(' · ')));
    const badge = flagBadge(booking);
    if (badge) box.append(badge);
    return box;
}
