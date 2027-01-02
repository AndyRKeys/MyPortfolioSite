// A trip's bookings as a day-by-day timeline, each time in its own zone (#731),
// drawn per segment (#768): under each day the stays covering that night (with
// a tour's day lines), then "All day" rows, then timed rows. The grouping is
// buildDays (days.js, no DOM, tested by scripts/tests/test-trips-format.mjs).
// Every text from a booking goes in through textContent, never as HTML.
import { el } from '../../utils/dom.js';
import { bookingDayNumber, bookingLastDate, buildDays } from './days.js';
import {
    dayLabel, directionsLinks, flagBadgeText, localDate, localTime, placePoint, segmentRowTitle, stayPlace, tourDayText, typeGroup,
    typeInfo, zoneLabel,
} from './format.js';

// ── Parts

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

// The kind's label on its colour (#759): blue travel, orange stays and tours, grey the rest
function typeBadge(kind) {
    return text('p', `trip-booking-type trip-type-badge is-${typeGroup(kind)}`, typeInfo(kind).label);
}

// "Airline · BA123 · Seat 12A …", "Coach 7 · Seat 12A": the segment's details, then the booking's provider and reference
function metaParts(booking, segment) {
    const d = segment.details || {};
    const parts = [];
    if (segment.kind === 'flight') {
        if (d.airline) parts.push(d.airline);
        if (d.flight_number) parts.push(d.flight_number);
        if (d.terminal) parts.push(`Terminal ${d.terminal}`);
        if (d.seat) parts.push(`Seat ${d.seat}`);
        if (d.checkin_opens) parts.push(`Check-in opens ${dayLabel(localDate(d.checkin_opens))} ${localTime(d.checkin_opens)}`);
    }
    if (segment.kind === 'transport') {
        if (d.coach) parts.push(`Coach ${d.coach}`);
        if (d.seat) parts.push(`Seat ${d.seat}`);
    }
    if (segment.kind === 'stay' && d.room_type) parts.push(d.room_type);
    if (booking.provider) parts.push(booking.provider);
    if (booking.reference) parts.push(`Ref ${booking.reference}`);
    return parts;
}

function buildPlace(segment, which, label) {
    const name = segment[`${which}_place_name`];
    const address = segment[`${which}_address`];
    const point = placePoint(segment, which);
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

// at: the segment id the editor opens at, or 'days' (a tour's day lines)
function editButton(booking, label, onEdit, at) {
    const edit = el('button', { type: 'button', className: 'btn-secondary trip-booking-edit', textContent: 'Edit' });
    edit.setAttribute('aria-label', `Edit ${label}`);
    edit.addEventListener('click', () => onEdit(booking, at));
    return edit;
}

// The end: "Arrives 01:10 Mon 15 Mar 2027 New York GMT-5", the time and day as
// known; null for a date-only end on the start day (nothing to add)
function buildEnd(segment, info) {
    if (!segment.end_time && segment.end_date === segment.start_date) return null;
    const when = el('p', { className: 'trip-booking-when' });
    when.append(`${info.end}`);
    if (segment.end_time) when.append(' ', text('span', 'trip-end-time', segment.end_time));
    if (segment.end_date !== segment.start_date) when.append(' ', text('span', 'trip-end-day', dayLabel(segment.end_date)));
    if (segment.end_time && segment.end_tz && segment.end_tz !== segment.start_tz) when.append(' ', zoneTag(segment.end_tz, segment.end_utc));
    return when;
}

function dayLinesList(lines) {
    const list = el('ul', { className: 'trip-day-lines' });
    for (const line of lines) list.append(text('li', '', line));
    return list;
}

// ── One segment row (timed or all day)

// prevZone: the zone the timeline was in before this row; the start time names
// its zone only when it changes, and the end time when it differs from the start
function buildSegmentRow(booking, segment, { prevZone, onEdit }) {
    const info = typeInfo(segment.kind);
    const title = segmentRowTitle(booking, segment);
    const row = el('li', { className: `trip-booking is-${segment.kind}` });
    const time = el('div', { className: 'trip-booking-time' });
    if (segment.start_time) {
        time.append(text('span', 'trip-start-time', segment.start_time));
        if (segment.start_tz !== prevZone) time.append(zoneTag(segment.start_tz, segment.start_utc));
    } else {
        time.append(text('span', 'trip-start-time trip-all-day', 'All day'));
    }

    const body = el('div', { className: 'trip-booking-body' });
    const heading = el('h4', { className: 'trip-booking-heading' });
    heading.append(el('span', { className: 'trip-type-icon', 'aria-hidden': 'true', textContent: info.icon }),
        text('span', 'trip-booking-title', title));
    body.append(heading, typeBadge(segment.kind));
    const badge = flagBadge(booking);
    if (badge) body.append(badge);
    const end = segment.end_date ? buildEnd(segment, info) : null;
    if (end) body.append(end);

    const meta = metaParts(booking, segment);
    if (meta.length) body.append(text('p', 'trip-booking-meta', meta.join(' · ')));
    for (const place of [buildPlace(segment, 'start', info.from), buildPlace(segment, 'end', info.to)]) {
        if (place) body.append(place);
    }
    if (segment.details?.pickup_instructions) body.append(text('p', 'trip-booking-notes', segment.details.pickup_instructions));
    if (booking.notes && segment.position === 0) body.append(text('p', 'trip-booking-notes', booking.notes));
    if (onEdit) body.append(editButton(booking, title, onEdit, segment.id));
    row.append(time, body);
    return row;
}

// ── Where you're staying that night

// One stay segment on one night: the tour's label and day, the town and the
// hotel, that day's lines. A date-only stay has no row of its own, so its
// first night also carries the booking's details, place and notes.
function buildStayBlock(booking, { segment, tourDay, lines, date }, { onEdit }) {
    const block = el('li', { className: 'trip-stay' });
    const title = segmentRowTitle(booking, segment);
    if (!tourDay) block.append(typeBadge('stay'));   // a tour day names its tour in words below
    if (tourDay) block.append(text('p', 'trip-stay-tour', tourDayText(booking, tourDay)));
    const { town, hotel } = stayPlace(segment);
    // Not a tour day: the booking's title names the block (beside a town, or as the stay itself)
    if (!tourDay && town && title !== hotel) block.append(text('p', 'trip-stay-title trip-booking-title', title));
    if (town) block.append(iconLine('trip-stay-town', '📍', town));
    if (hotel) block.append(iconLine('trip-stay-hotel', '🛏', hotel));
    if (!town && !tourDay) block.append(iconLine('trip-stay-hotel', '🛏', title));
    const badge = flagBadge(booking);
    if (badge) block.append(badge);
    if (lines.length) block.append(dayLinesList(lines));
    if (date === segment.start_date && !segment.start_time) {
        const end = segment.end_date ? buildEnd(segment, typeInfo('stay')) : null;
        if (end) block.append(end);
        const meta = metaParts(booking, segment);
        if (meta.length) block.append(text('p', 'trip-booking-meta', meta.join(' · ')));
        const place = buildPlace(segment, 'start', typeInfo('stay').from);
        if (place) block.append(place);
        if (booking.notes && segment.position === 0) block.append(text('p', 'trip-booking-notes', booking.notes));
    }
    if (onEdit) block.append(editButton(booking, title, onEdit, segment.id));
    return block;
}

function iconLine(className, icon, words) {
    const line = el('p', { className });
    line.append(el('span', { className: 'trip-type-icon', 'aria-hidden': 'true', textContent: `${icon} ` }), text('span', '', words));
    return line;
}

// A day of a booking's day lines with no stay night (an overnight train, the last day)
function buildTourLinesBlock(booking, { day, lines }, { onEdit }) {
    const block = el('li', { className: 'trip-stay is-tour-day' });
    const of = bookingDayNumber(booking, bookingLastDate(booking));
    block.append(text('p', 'trip-stay-tour', tourDayText(booking, { day, of })), dayLinesList(lines));
    if (onEdit) block.append(editButton(booking, booking.title, onEdit, 'days'));
    return block;
}

// ── One item of the timeline

// item: { part: 'stay' | 'tour-lines' | 'all-day' | 'timed', ... } as the
// timeline gives rowFor; with none, the booking's first segment as a row.
// onEdit(booking, at): at is the segment id the row shows, or 'days'.
export function buildBookingRow(booking, { prevZone, onEdit, item } = {}) {
    if (item?.part === 'stay') return buildStayBlock(booking, item, { onEdit });
    if (item?.part === 'tour-lines') return buildTourLinesBlock(booking, item, { onEdit });
    return buildSegmentRow(booking, item?.segment ?? booking.segments[0], { prevZone, onEdit });
}

// ── The timeline

// Headings and lists, one per day of buildDays. rowFor(booking, prevZone, item)
// may give the open editor in place of a booking's part: it is placed once, at
// the first part of that booking.
export function buildTimeline(bookings, rowFor) {
    const nodes = [];
    const placed = new Set();
    let zone = null;
    for (const day of buildDays(bookings)) {
        const list = el('ul', { className: 'trip-day' });
        const add = (booking, item) => {
            const row = rowFor(booking, zone, item);
            if (placed.has(row)) return;
            placed.add(row);
            list.append(row);
        };
        for (const stay of day.stays) add(stay.booking, { part: 'stay', date: day.date, ...stay });
        for (const tourDay of day.tourLines) add(tourDay.booking, { part: 'tour-lines', date: day.date, ...tourDay });
        for (const { booking, segment } of day.allDay) add(booking, { part: 'all-day', date: day.date, segment });
        for (const { booking, segment } of day.timed) {
            add(booking, { part: 'timed', date: day.date, segment });
            zone = segment.end_tz || segment.start_tz;
        }
        if (list.childElementCount) nodes.push(el('h3', { className: 'trip-day-heading', textContent: day.label }), list);
    }
    return nodes;
}

// ── Drafts

// A draft's one-line summary: type, title, when (its first segment), where
export function buildDraftSummary(booking) {
    const info = typeInfo(booking.type);
    const first = booking.segments?.[0];
    const box = el('div', { className: 'trip-draft-summary' });
    const title = el('p', { className: 'trip-booking-heading' });
    title.append(el('span', { className: 'trip-type-icon', 'aria-hidden': 'true', textContent: info.icon }),
        text('span', 'trip-booking-title', booking.title));
    const when = [info.label];
    if (first) when.push(first.start_time ? `${dayLabel(first.start_date)} ${first.start_time}` : dayLabel(first.start_date));
    if (first?.start_place_name) when.push(first.start_place_name);
    if (booking.segments?.length > 1) when.push(`${booking.segments.length} parts`);
    box.append(title, text('p', 'trip-booking-meta', when.join(' · ')));
    const badge = flagBadge(booking);
    if (badge) box.append(badge);
    return box;
}
