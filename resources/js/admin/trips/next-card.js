// The trip page's lead (#759): what's next (or under way), or today's tour
// day, then the compact tour block, the check-in note, Later today and the
// rest of the trip. The rules are plan.js (no DOM, tested by
// scripts/tests/test-trips-plan.mjs); this file only draws them.
// Every text from a booking goes in through textContent, never as HTML.
import { el } from '../../utils/dom.js';
import { directionsLinks, placePoint, segmentRowTitle, shortDayLabel, typeGroup, typeInfo, zoneLabel } from './format.js';
import {
    buildMoments, checkinNote, checkinText, countdownText, laterToday, leadCard, leadLabel, momentTime, momentTitle, restRows,
} from './plan.js';

const COPIED_FOR_MS = 2000;

// ── Parts

function text(tag, className, content) {
    return el(tag, { className, textContent: content });
}

const sectionLabel = words => text('p', 'trip-lead-label', words);

// A dot in the type's colour; the row's words always say what it is too
const dot = kind => el('span', { className: `trip-dot is-${typeGroup(kind)}`, 'aria-hidden': 'true' });

function cardHead(icon, kindText, title) {
    const head = el('div', { className: 'trip-lead-head' });
    const words = el('div', { className: 'trip-lead-words' });
    words.append(text('span', 'trip-lead-kind', kindText), text('span', 'trip-lead-title', title));
    head.append(el('span', { className: 'trip-lead-icon', 'aria-hidden': 'true', textContent: icon }), words);
    return head;
}

// The reference with Copy. A refused clipboard selects the text so it can be
// copied by hand; the report carries the kind only, never the reference.
function referenceBox(reference, label) {
    const box = el('div', { className: 'trip-ref' });
    const words = el('div', { className: 'trip-ref-words' });
    const value = text('span', 'trip-copy-ref', reference);
    words.append(text('span', 'trip-ref-label', label), value);
    const copy = el('button', { type: 'button', className: 'trip-copy', textContent: 'Copy' });
    copy.setAttribute('aria-label', `Copy the ${label.toLowerCase()}`);
    const flash = words => {
        copy.textContent = words;
        setTimeout(() => { copy.textContent = 'Copy'; }, COPIED_FOR_MS);
    };
    copy.addEventListener('click', async () => {
        try {
            if (!navigator.clipboard?.writeText) throw new Error('no clipboard');
            await navigator.clipboard.writeText(reference);
            flash('Copied');
        } catch {
            getSelection()?.selectAllChildren(value);
            console.warn('[trips] trips-copy-refused — the clipboard was refused; the reference is selected to copy by hand');
            flash('Selected');
        }
    });
    box.append(words, copy);
    return box;
}

// The filled button (a geo: link, the phone's map app), shown only with a
// map point, and the outlined Details button
function cardActions(point, goText, onDetails) {
    const actions = el('div', { className: 'trip-lead-actions' });
    if (point) actions.append(el('a', { className: 'trip-lead-go', href: directionsLinks(point)[0].href, textContent: goText }));
    const details = el('button', { type: 'button', className: 'trip-lead-details', textContent: 'Details' });
    details.addEventListener('click', onDetails);
    actions.append(details);
    return actions;
}

function linesList(lines, className) {
    const list = el('ul', { className: `trip-day-lines ${className}` });
    for (const line of lines) list.append(text('li', '', line));
    return list;
}

// "Flight number, Seat 12A, Terminal 5" for a flight; "Coach 7, Seat 12A" for transport
function chipTexts(segment) {
    const d = segment.details || {};
    if (segment.kind === 'flight') return [d.flight_number, d.seat && `Seat ${d.seat}`, d.terminal && `Terminal ${d.terminal}`].filter(Boolean);
    if (segment.kind === 'transport') return [d.coach && `Coach ${d.coach}`, d.seat && `Seat ${d.seat}`].filter(Boolean);
    return [];
}

// ── The next (or now) card

function buildTimes(m) {
    const { segment } = m;
    const times = el('div', { className: 'trip-lead-times' });
    const time = momentTime(m);
    times.append(text('span', time ? 'trip-lead-time' : 'trip-lead-time trip-all-day', time ?? 'All day'));
    if (m.role === 'span' && time && segment.end_time) {
        times.append(el('span', { className: 'trip-lead-arrow', 'aria-hidden': 'true', textContent: '→' }));
        times.append(text('span', 'trip-lead-end', segment.end_time));
    }
    if (m.role === 'span' && segment.end_date && segment.end_date !== segment.start_date) {
        times.append(text('span', 'trip-lead-endday', `arrives ${shortDayLabel(segment.end_date)}`));
    }
    if (time) times.append(text('span', 'trip-zone', zoneLabel(m.tz, m.at)));
    return times;
}

function placesText(m) {
    const { segment } = m;
    if (m.role === 'end') return segment.end_place_name || segment.start_place_name || '';
    if (m.role === 'start') return segment.start_place_name || '';
    return [segment.start_place_name, segment.end_place_name].filter(Boolean).join(' → ');
}

function nextCard(m, onDetails) {
    const { booking, segment } = m;
    const info = typeInfo(segment.kind);
    const card = el('div', { className: `trip-lead-card is-${typeGroup(segment.kind)}` });
    let kindText = info.label;
    if (m.role !== 'span') kindText += ` · ${m.role === 'start' ? info.start : info.end}`;
    if (m.inTour) kindText += ' · part of your tour';
    card.append(cardHead(info.icon, kindText, segmentRowTitle(booking, segment)), buildTimes(m));
    const places = placesText(m);
    if (places) card.append(text('p', 'trip-lead-places', places));
    const chips = chipTexts(segment);
    if (chips.length) {
        const list = el('ul', { className: 'trip-chips' });
        for (const chip of chips) list.append(text('li', 'trip-chip', chip));
        card.append(list);
    }
    if (booking.reference) card.append(referenceBox(booking.reference, m.inTour ? 'Tour reference' : 'Reference'));
    // A check-out or drop-off points to where the stay or car hire started (the hotel, the desk)
    card.append(cardActions(placePoint(segment, 'start'), 'Directions', () => onDetails(booking, segment.id)));
    return card;
}

// ── The tour day card, its Next timed line and the compact block

function tourCard(info, onDetails) {
    const { booking } = info;
    const type = typeInfo(booking.type);
    const card = el('div', { className: `trip-lead-card is-${typeGroup(booking.type)}` });
    card.append(cardHead(type.icon, type.label, booking.title));
    if (info.town) card.append(text('p', 'trip-lead-town', info.town));
    if (info.hotel) card.append(text('p', 'trip-lead-tonight', `Tonight: ${info.hotel}`));
    if (info.lines.length) card.append(linesList(info.lines, 'trip-lead-lines'));
    if (booking.reference) card.append(referenceBox(booking.reference, booking.type === 'tour' ? 'Tour reference' : 'Reference'));
    card.append(cardActions(info.stay ? placePoint(info.stay, 'start') : null, 'To the hotel', () => onDetails(booking, 'days')));
    return card;
}

function nextTimedLine(m, now, onDetails) {
    const line = el('button', { type: 'button', className: 'trip-next-timed' });
    const words = el('span', { className: 'trip-row-words' });
    words.append(text('span', 'trip-next-timed-label', `Next timed · ${shortDayLabel(m.date)} ${momentTime(m)}`),
        text('span', 'trip-row-title', momentTitle(m)));
    line.append(dot(m.segment.kind), words);
    const countdown = countdownText(m.at, now, m.tz);
    if (countdown.startsWith('in ')) line.append(text('span', 'trip-next-timed-in', countdown));
    line.addEventListener('click', () => onDetails(m.booking, m.segment.id));
    return line;
}

function compactTour(info) {
    const box = el('section', { className: 'trip-tour-today' });
    box.append(sectionLabel(`Today on the tour · Day ${info.day} of ${info.of}`));
    const block = el('div', { className: 'trip-tour-today-block' });
    if (info.town) block.append(text('p', 'trip-tour-today-town', info.town));
    if (info.hotel) block.append(text('p', 'trip-lead-tonight', `Tonight: ${info.hotel}`));
    if (info.lines.length) block.append(linesList(info.lines, 'trip-tour-today-lines'));
    box.append(block);
    return box;
}

function checkinBox(note, now) {
    const box = el('div', { className: 'trip-checkin', role: 'note' });
    box.append(el('span', { className: 'trip-checkin-icon', 'aria-hidden': 'true', textContent: '⏰' }),
        text('p', '', checkinText(note, now)));
    return box;
}

function noneCard(onAdd) {
    const card = el('div', { className: 'trip-lead-card is-none' });
    const add = el('button', { type: 'button', className: 'btn-primary', textContent: 'Add booking' });
    add.addEventListener('click', onAdd);
    card.append(text('p', 'trip-lead-none', 'Nothing else booked on this trip'), add);
    return card;
}

// ── Rows: each a button that opens the editor (the timeline is hidden on the phone)

// when: [first line, second line] beside the dot
function rowButton(when, kind, title, sub, onClick) {
    const row = el('button', { type: 'button', className: 'trip-row-button' });
    const whenBox = el('span', { className: 'trip-row-when' });
    for (const part of when.filter(Boolean)) whenBox.append(text('span', '', part));
    const words = el('span', { className: 'trip-row-words' });
    words.append(text('span', 'trip-row-title', title));
    if (sub) words.append(text('span', 'trip-row-sub', sub));
    row.append(whenBox, dot(kind), words);
    row.addEventListener('click', onClick);
    return row;
}

function momentRow(m, { withDay, onDetails }) {
    const time = momentTime(m) ?? 'All day';
    const sub = [placesText(m), !withDay && m.booking.reference ? `ref ${m.booking.reference}` : ''].filter(Boolean).join(' · ');
    return rowButton(withDay ? [shortDayLabel(m.date), time] : [time], m.segment.kind, momentTitle(m), sub,
        () => onDetails(m.booking, m.segment.id));
}

// A tour day: the day itself (opens Days), then that day's moments, each its own button
function tourDayItem(row, onDetails) {
    const item = el('li', { className: 'trip-rest-day' });
    item.append(rowButton([`Day ${row.day}`, shortDayLabel(row.date)], row.booking.type, row.town ?? row.booking.title,
        row.hotel ?? row.firstLine, () => onDetails(row.booking, 'days')));
    if (row.items.length) {
        const list = el('ul', { className: 'trip-rest-items' });
        for (const m of row.items) {
            const li = el('li');
            li.append(rowButton([momentTime(m) ?? 'All day'], m.segment.kind, momentTitle(m), '', () => onDetails(m.booking, m.segment.id)));
            list.append(li);
        }
        item.append(list);
    }
    return item;
}

function rowList(items) {
    const list = el('ul', { className: 'trip-rows' });
    for (const item of items) {
        if (item.tagName === 'LI') list.append(item);
        else {
            const li = el('li');
            li.append(item);
            list.append(li);
        }
    }
    return list;
}

// ── The lead, drawn

// trip: its dates (Later today only while it is under way); now: a Date;
// today: 'YYYY-MM-DD' in `zone`, the browser's; leadMin: the check-in lead
// time from Settings (undefined: 24 h). onDetails(booking, at) opens the
// editor at a segment id or 'days'; onAdd starts a new booking.
export function renderLead(container, { trip, bookings, now, today, zone, leadMin, onDetails, onAdd }) {
    const { lead, tourToday, nextTimed } = leadCard(bookings, now, today);
    const moments = buildMoments(bookings);
    const later = laterToday(trip, moments, lead, now, today, zone);
    const rest = restRows(bookings, moments, lead, later, now, today);
    const note = checkinNote(bookings, now, leadMin);

    const nodes = [];
    const label = leadLabel(lead, now, zone);
    if (label) nodes.push(sectionLabel(label));
    if (lead.kind === 'tour') {
        nodes.push(tourCard(lead.info, onDetails));
        if (nextTimed) nodes.push(nextTimedLine(nextTimed, now, onDetails));
    } else if (lead.kind === 'none') {
        nodes.push(noneCard(onAdd));
    } else {
        nodes.push(nextCard(lead.moment, onDetails));
    }
    if (tourToday) nodes.push(compactTour(tourToday));
    if (note) nodes.push(checkinBox(note, now));
    if (later.length) nodes.push(sectionLabel('Later today'), rowList(later.map(m => momentRow(m, { withDay: false, onDetails }))));

    if (rest.rows.length || rest.after.length) {
        const section = el('section', { className: 'trip-rest' });
        if (rest.rows.length) {
            section.append(sectionLabel(rest.heading), rowList(rest.rows.map(row => (row.kind === 'tour-day'
                ? tourDayItem(row, onDetails)
                : momentRow(row.moment, { withDay: true, onDetails })))));
        }
        if (rest.after.length) {
            section.append(sectionLabel('After the tour'), rowList(rest.after.map(m => momentRow(m, { withDay: true, onDetails }))));
        }
        nodes.push(section);
    }
    container.replaceChildren(...nodes);
}
