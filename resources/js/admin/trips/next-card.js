// The trip page's lead (#759): what's next (or under way), or today's tour
// day, then the compact tour block, the check-in note, Later today and the
// rest of the trip. The rules are plan.js (no DOM, tested by
// scripts/tests/test-trips-plan.mjs); this file only draws them.
// Every text from a booking goes in through textContent, never as HTML.
import { el } from '../../utils/dom.js';
import { directionsLinks, placePoint, segmentRowTitle, shortDayLabel, typeGroup, typeInfo, zoneLabel } from './format.js';
import { checkinText, countdownText, leadLabel, leadPlan, leadShape, momentKey, momentTime, momentTitle, momentUnderWay, untilText } from './plan.js';

const COPIED_FOR_MS = 2000;
// When Copy was last pressed: the clock leaves the lead alone while Copied or
// Selected shows
let copiedAt = -Infinity;
// A selection or Copied holds back a changed lead for at most this long: a
// selection left behind after a hand copy must not freeze a departed flight
const HOLD_MAX_MS = 60 * 1000;
let heldSince = null;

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
function referenceBox(reference, label, bookingId) {
    const box = el('div', { className: 'trip-ref' });
    const words = el('div', { className: 'trip-ref-words' });
    const value = text('span', 'trip-copy-ref', reference);
    words.append(text('span', 'trip-ref-label', label), value);
    const copy = el('button', { type: 'button', className: 'trip-copy', textContent: 'Copy' });
    copy.setAttribute('aria-label', `Copy the ${label.toLowerCase()}`);
    copy.dataset.key = `copy|${bookingId}`;
    // The aria-label hides the button's own words, so a polite status says them
    const said = el('span', { className: 'trip-copy-status', role: 'status', 'aria-live': 'polite' });
    let timer = null;
    const flash = state => {
        clearTimeout(timer);
        copiedAt = Date.now();
        copy.textContent = state;
        said.textContent = state === 'Copied' ? `${label} copied` : `${label} selected, ready to copy`;
        timer = setTimeout(() => { copy.textContent = 'Copy'; said.textContent = ''; }, COPIED_FOR_MS);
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
    box.append(words, copy, said);
    return box;
}

// The filled button (a geo: link, the phone's map app), shown only with a
// map point, and the outlined Details button
function cardActions(point, goText, onDetails, key) {
    const actions = el('div', { className: 'trip-lead-actions' });
    if (point) actions.append(el('a', { className: 'trip-lead-go', href: directionsLinks(point)[0].href, textContent: goText, 'data-key': `go|${key}` }));
    const details = el('button', { type: 'button', className: 'trip-lead-details', textContent: 'Details', 'data-key': `details|${key}` });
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
    if (booking.reference) card.append(referenceBox(booking.reference, m.inTour ? 'Tour reference' : 'Reference', booking.id));
    // A check-out or drop-off points to where the stay or car hire started (the hotel, the desk)
    card.append(cardActions(placePoint(segment, 'start'), 'Directions', () => onDetails(booking, segment.id), momentKey(m)));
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
    if (booking.reference) card.append(referenceBox(booking.reference, booking.type === 'tour' ? 'Tour reference' : 'Reference', booking.id));
    card.append(cardActions(info.stay ? placePoint(info.stay, 'start') : null, 'To the hotel', () => onDetails(booking, 'days'),
        `tour|${booking.id}`));
    return card;
}

// updaters: the countdown is updated in place on the clock ("in 2 days" only; a weekday form is hidden)
function nextTimedLine(m, now, onDetails, updaters) {
    const line = el('button', { type: 'button', className: 'trip-next-timed', 'data-key': `next-timed|${momentKey(m)}` });
    const words = el('span', { className: 'trip-row-words' });
    words.append(text('span', 'trip-next-timed-label', `Next timed · ${shortDayLabel(m.date)} ${momentTime(m)}`),
        text('span', 'trip-row-title', momentTitle(m)));
    const countdown = text('span', 'trip-next-timed-in', '');
    const setCountdown = (at) => {
        const when = countdownText(m.at, at, m.tz);
        countdown.textContent = when.startsWith('in ') ? when : '';
        countdown.hidden = !countdown.textContent;
    };
    setCountdown(now);
    updaters.push((plan, { now: at }) => setCountdown(at));
    line.append(dot(m.segment.kind), words, countdown);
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

function checkinBox(note, now, updaters) {
    const box = el('div', { className: 'trip-checkin', role: 'note' });
    const words = text('p', '', checkinText(note, now));
    updaters.push((plan, { now: at }) => { if (plan.note) words.textContent = checkinText(plan.note, at); });
    box.append(el('span', { className: 'trip-checkin-icon', 'aria-hidden': 'true', textContent: '⏰' }), words);
    return box;
}

function noneCard(onAdd) {
    const card = el('div', { className: 'trip-lead-card is-none' });
    const add = el('button', { type: 'button', className: 'btn-primary', textContent: 'Add booking', 'data-key': 'add' });
    add.addEventListener('click', onAdd);
    card.append(text('p', 'trip-lead-none', 'Nothing else booked on this trip'), add);
    return card;
}

// ── Rows: each a button that opens the editor (the timeline is hidden on the phone)

// when: [first line, second line] beside the dot; key: what focus comes back to after a redraw
function rowButton(when, kind, title, sub, onClick, key) {
    const row = el('button', { type: 'button', className: 'trip-row-button', 'data-key': key });
    const whenBox = el('span', { className: 'trip-row-when' });
    for (const part of when.filter(Boolean)) whenBox.append(text('span', '', part));
    const words = el('span', { className: 'trip-row-words' });
    words.append(text('span', 'trip-row-title', title));
    if (sub) words.append(text('span', 'trip-row-sub', sub));
    row.append(whenBox, dot(kind), words);
    row.addEventListener('click', onClick);
    return row;
}

// A moment's row. A span under way (one giving the lead way, Ruling 23) reads
// "Now" and when it ends, not its start day and time.
function momentRow(m, { withDay, onDetails, now, today }) {
    const time = momentTime(m) ?? 'All day';
    const sub = [placesText(m), !withDay && m.booking.reference ? `ref ${m.booking.reference}` : ''].filter(Boolean).join(' · ');
    const when = momentUnderWay(m, now) ? ['Now', `until ${untilText(m, today)}`] : withDay ? [shortDayLabel(m.date), time] : [time];
    return rowButton(when, m.segment.kind, momentTitle(m), sub,
        () => onDetails(m.booking, m.segment.id), `row|${momentKey(m)}`);
}

// A tour day: the day itself (opens Days), then that day's moments, each its own button
function tourDayItem(row, onDetails) {
    const item = el('li', { className: 'trip-rest-day' });
    item.append(rowButton([`Day ${row.day}`, shortDayLabel(row.date)], row.booking.type, row.town ?? row.booking.title,
        row.hotel ?? row.firstLine, () => onDetails(row.booking, 'days'), `day|${row.booking.id}|${row.date}`));
    if (row.items.length) {
        const list = el('ul', { className: 'trip-rest-items' });
        for (const m of row.items) {
            const li = el('li');
            li.append(rowButton([momentTime(m) ?? 'All day'], m.segment.kind, momentTitle(m), '', () => onDetails(m.booking, m.segment.id),
                `row|${momentKey(m)}`));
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

// A selection (a hand copy under way) inside the lead, or Copied / Selected
// still showing: the clock waits rather than rebuild under the owner's hands
function holdsOwnerState(container) {
    const selection = getSelection();
    const selecting = selection && !selection.isCollapsed && selection.rangeCount > 0
        && container.contains(selection.getRangeAt(0).commonAncestorContainer);
    if (!selecting && Date.now() - copiedAt >= COPIED_FOR_MS) {
        heldSince = null;
        return false;
    }
    heldSince ??= Date.now();
    return Date.now() - heldSince < HOLD_MAX_MS;
}

function build(plan, ctx) {
    const { now, zone, today, onDetails, onAdd } = ctx;
    const { lead, tourToday, nextTimed, later, rest, note } = plan;
    const updaters = [];
    const nodes = [];
    if (lead.kind !== 'none') {
        const label = sectionLabel(leadLabel(lead, now, zone));
        updaters.push((p, c) => { label.textContent = leadLabel(p.lead, c.now, c.zone); });
        nodes.push(label);
    }
    if (lead.kind === 'tour') {
        nodes.push(tourCard(lead.info, onDetails));
        if (nextTimed) nodes.push(nextTimedLine(nextTimed, now, onDetails, updaters));
    } else if (lead.kind === 'none') {
        nodes.push(noneCard(onAdd));
    } else {
        nodes.push(nextCard(lead.moment, onDetails));
    }
    if (tourToday) nodes.push(compactTour(tourToday));
    if (note) nodes.push(checkinBox(note, now, updaters));
    if (later.length) nodes.push(sectionLabel('Later today'), rowList(later.map(m => momentRow(m, { withDay: false, onDetails, now, today }))));

    if (rest.rows.length || rest.after.length) {
        const section = el('section', { className: 'trip-rest' });
        if (rest.rows.length) {
            section.append(sectionLabel(rest.heading), rowList(rest.rows.map(row => (row.kind === 'tour-day'
                ? tourDayItem(row, onDetails)
                : momentRow(row.moment, { withDay: true, onDetails, now, today })))));
        }
        if (rest.after.length) {
            section.append(sectionLabel('After the tour'), rowList(rest.after.map(m => momentRow(m, { withDay: true, onDetails, now, today }))));
        }
        nodes.push(section);
    }
    return { nodes, updaters };
}

// ctx: trip (its dates: Later today only while it is under way); bookings;
// now, a Date; today, 'YYYY-MM-DD' in `zone`, the browser's; leadMin, the
// check-in lead time from Settings (undefined: 24 h); onDetails(booking, at)
// opens the editor at a segment id or 'days'; onAdd starts a new booking.
// view: what the last call returned, or null to draw afresh (fresh data).
// While leadShape is the same, only the label, the Next timed countdown and
// the check-in note change, in place; else the lead is rebuilt, with focus put
// back on the same control if it is still there, but never while the owner is
// selecting in it or Copied / Selected shows (the next tick tries again), for
// at most a minute: then the changed lead is drawn anyway.
// Returns the view for the next call.
export function renderLead(container, ctx, view = null) {
    const plan = leadPlan(ctx);
    const shape = leadShape(plan);
    if (view && view.shape === shape) {
        view.updaters.forEach(update => update(plan, ctx));
        return view;
    }
    if (view && holdsOwnerState(container)) return view;
    const active = document.activeElement;
    const focusKey = active && container.contains(active) ? active.dataset?.key ?? null : null;
    const { nodes, updaters } = build(plan, ctx);
    container.replaceChildren(...nodes);
    heldSince = null;
    if (focusKey) [...container.querySelectorAll('[data-key]')].find(node => node.dataset.key === focusKey)?.focus({ preventScroll: true });
    return { shape, updaters };
}
