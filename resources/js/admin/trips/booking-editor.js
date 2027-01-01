// The form for adding, editing and accepting a booking (#731), with its
// segments (#768): the booking's own fields at the top, then one card per
// segment in order (segment-editor.js), the Days section for a tour or a
// booking with day lines, and Shift dates… for a stored booking. Saving sends
// the whole segment list (the server replaces it). Places are looked up with
// OpenStreetMap's Nominatim search from the browser, only when asked (a
// button) or when a draft is accepted: nothing about a draft leaves the site
// before the owner has opened it.
import { el } from '../../utils/dom.js';
import { tripsApi, showError } from './api.js';
import { dayBoxes } from './days.js';
import {
    BOOKING_TYPES, SEGMENT_KINDS, bookingChanges, bookingSpan, dateRangeText, dayLabel, daysFromTexts, flagsForSegment, linesFromText,
    same, segmentError, shiftPreview,
} from './format.js';
import { buildFlagMarks, buildFlagSummary, buildSegmentCard, field, textInput, trimmed } from './segment-editor.js';

// The API's limits, kept in step by hand (no build step to share them)
const SEGMENTS_MAX = 60;   // twin of validate.js SEGMENTS_MAX
const LINES_MAX = 20;      // twin of validate.js DaysSchema lines .max(20)
const LINE_MAX = 300;      // twin of validate.js dayLine .max(300)
const SHIFT_MAX = 366;     // twin of validate.js ShiftBookingSchema days ±366

// The kind a new segment starts with: the booking type's, a tour's stops are stays
const kindFor = type => (type === 'tour' ? 'stay' : SEGMENT_KINDS.includes(type) ? type : 'other');

// ── Days

// One text box per day of the booking, one line per item. span() gives the
// segments' { first, last } now; refresh() redraws the boxes when it changes,
// keeping what was typed. Boxes for saved days past the last one stay, so no
// saved line is hidden.
function buildDaysSection(booking, span) {
    const root = el('fieldset', { className: 'trip-days full' });
    root.append(el('legend', { textContent: 'Days' }),
        el('p', { className: 'item-hint', textContent: 'One line per item. Day 1 is the first segment\'s start date.' }));
    const list = el('div', { className: 'trip-day-boxes' });
    root.append(list);
    const texts = new Map((booking?.days ?? []).map(d => [d.offset, (d.lines ?? []).join('\n')]));
    let boxes = new Map();   // offset → textarea
    let shownKey = null;

    const keep = () => boxes.forEach((box, offset) => texts.set(offset, box.value));

    function refresh() {
        keep();
        const wanted = dayBoxes(span(), daysFromTexts([...texts]));
        const key = JSON.stringify(wanted);
        if (key === shownKey) return;
        shownKey = key;
        boxes = new Map();
        list.replaceChildren(...wanted.map(({ offset, date, day }) => {
            const box = el('textarea', { rows: '3', name: `day_${offset}`, maxlength: String(LINES_MAX * (LINE_MAX + 1)) });
            box.value = texts.get(offset) ?? '';
            boxes.set(offset, box);
            return field(`${dayLabel(date)} · Day ${day}`, box, 'trip-day-box');
        }));
        if (!wanted.length) list.append(el('p', { className: 'item-hint', textContent: 'Choose the first segment\'s start date to see the days.' }));
    }

    return {
        root,
        refresh,
        // The days as the request sends them: only the boxes shown now
        read() {
            keep();
            return daysFromTexts([...boxes.keys()].map(offset => [offset, texts.get(offset)]));
        },
        problem() {
            for (const [offset, box] of boxes) {
                const lines = linesFromText(box.value);
                if (lines.length > LINES_MAX) return [box, `Day ${offset + 1} has ${lines.length} lines: ${LINES_MAX} at most.`];
                if (lines.some(line => line.length > LINE_MAX)) return [box, `A line on day ${offset + 1} is over ${LINE_MAX} characters.`];
            }
            return null;
        },
        focus: () => boxes.values().next().value?.focus(),
    };
}

// ── Shift dates

// A whole number of days, not 0, within a year either way, or null
function shiftDays(text) {
    const value = String(text).trim();
    if (!/^[-+]?\d+$/.test(value)) return null;
    const days = Number(value);
    return days !== 0 && Math.abs(days) <= SHIFT_MAX ? days : null;
}

// ── The form

// booking: null for a new one. mode: 'add' | 'edit' | 'accept' | 'check'.
// 'check' is an unfiled draft opened from the Trips page: saved like 'edit',
// never accepted (that needs a trip) and never looked up on the map unless
// Find on map is pressed. at: a segment id to open the form at, or 'days'.
// onSaved(saved, { shifted }) (shifted: the day count, after Shift dates; the
// page then opens the form again on the fresh booking in the same mode),
// onDeleted or onCancel is called once the form is finished with.
export function buildBookingEditor(booking, { tripId, mode = booking ? 'edit' : 'add', at = null, onSaved, onDeleted, onCancel }) {
    const root = el(booking ? 'li' : 'div', { className: 'trip-editor' });
    const form = el('form', { novalidate: '' });
    const editing = mode === 'edit' || mode === 'check';
    form.setAttribute('aria-label', booking ? `${mode === 'edit' ? 'Edit' : 'Check'} ${booking.title}` : 'New booking');

    const type = el('select', { name: 'type' });
    Object.entries(BOOKING_TYPES).forEach(([value, info]) => type.append(el('option', { value, textContent: info.label })));
    type.value = booking?.type || 'flight';
    const title = textInput(booking?.title, 200, 'title');
    const provider = textInput(booking?.provider, 200, 'provider');
    const reference = textInput(booking?.reference, 200, 'reference');
    const notes = el('textarea', { rows: '3', maxlength: '10000', name: 'notes' });
    notes.value = booking?.notes || '';
    const labels = {
        type: field('Type', type), title: field('Title', title), provider: field('Provider', provider),
        reference: field('Booking reference', reference), notes: field('Notes', notes, 'full'),
    };

    // Review flags: on a booking that has them (an emailed draft); one summary over the booking's and every card's
    const summary = buildFlagSummary();
    let bookingMarks = null;
    const cards = [];
    const updateSummary = () => summary.update([bookingMarks, ...cards.map(c => c.flagMarks)].filter(Boolean));

    // ── Segments

    const segmentList = el('ol', { className: 'trip-segment-list full' });
    const addSegment = el('button', { type: 'button', className: 'btn-small trip-segment-add', textContent: 'Add segment' });
    const segmentsBox = el('div', { className: 'trip-segments full' });
    segmentsBox.append(el('h4', { className: 'trip-segments-heading', textContent: 'Segments' }), segmentList, addSegment);

    const days = buildDaysSection(booking, () => bookingSpan({ segments: cards.map(c => c.read()).filter(s => s.start_date) }));

    function placeCards() {
        segmentList.replaceChildren(...cards.map(c => c.element));
        cards.forEach((c, i) => c.setPosition(i, cards.length));
        addSegment.disabled = cards.length >= SEGMENTS_MAX;
        days.refresh();
        updateSummary();
    }

    function makeCard(segment, kind) {
        const card = buildSegmentCard(segment, {
            kind,
            flags: segment?.id ? flagsForSegment(booking, segment.id) : [],
            onLooksRight: fieldKey => looksRight(`${segment.id}:${fieldKey}`),
            onFlagsChange: updateSummary,
            onRemove: () => {
                const i = cards.indexOf(card);
                if (cards.length === 1 || i < 0) return;
                cards.splice(i, 1);
                placeCards();
                (cards[i] ?? cards[i - 1]).focus();
            },
            onMove: (step) => {
                const i = cards.indexOf(card);
                const j = i + step;
                if (i < 0 || j < 0 || j >= cards.length) return;
                [cards[i], cards[j]] = [cards[j], cards[i]];
                placeCards();
                // The same button again, else (now at the top or bottom) the other one, else the card
                const pressed = card.element.querySelector(step < 0 ? '.trip-segment-up' : '.trip-segment-down');
                const other = card.element.querySelector(step < 0 ? '.trip-segment-down' : '.trip-segment-up');
                const target = [pressed, other].find(button => button && !button.disabled);
                if (target) target.focus();
                else card.focus();
            },
        });
        return card;
    }

    for (const segment of booking?.segments?.length ? booking.segments : [null]) cards.push(makeCard(segment, kindFor(type.value)));

    // A new segment starts where the last one ends, in its zone
    addSegment.addEventListener('click', () => {
        if (cards.length >= SEGMENTS_MAX) return;
        const last = cards.at(-1)?.read();
        const seed = last ? { start_date: last.end_date || last.start_date, start_tz: last.end_tz || last.start_tz } : null;
        const card = makeCard(seed, kindFor(type.value));
        cards.push(card);
        placeCards();
        card.focus();
    });
    // A date moved in a card can change the booking's days
    segmentList.addEventListener('change', () => days.refresh());

    function showType() {
        cards.forEach(c => c.followKind(kindFor(type.value)));
        days.root.hidden = !(type.value === 'tour' || booking?.days?.length);
    }
    type.addEventListener('change', showType);

    const status = el('p', { className: 'form-status', role: 'status' });
    const message = el('p', { className: 'form-error', role: 'alert' });
    const save = el('button', { type: 'submit', className: 'btn-primary', textContent: mode === 'accept' ? 'Save and accept' : mode === 'add' ? 'Add booking' : 'Save changes' });
    const cancel = el('button', { type: 'button', className: 'btn-secondary', textContent: 'Cancel' });
    const remove = el('button', { type: 'button', className: 'btn-danger btn-delete', textContent: 'Delete' });
    const actions = el('div', { className: 'task-actions' });
    actions.append(save, cancel);
    if (booking) actions.append(remove);

    // Shift dates… on a stored booking: every segment moves on the server
    const shift = booking ? buildShiftPanel() : null;
    const fields = el('div', { className: 'task-fields' });
    fields.append(labels.type, labels.title, labels.provider, labels.reference, labels.notes);
    if (shift) fields.append(shift.root);
    fields.append(segmentsBox, days.root);
    form.append(summary.element);

    placeCards();
    showType();
    if (booking?.review_flags?.length) {
        bookingMarks = buildFlagMarks(booking.review_flags, looksRight, updateSummary);
        const text = input => () => input.value.trim();
        for (const [fieldKey, box, input, name] of [['type', labels.type, type, 'Type'], ['title', labels.title, title, 'Title'], ['provider', labels.provider, provider, 'Provider'],
            ['reference', labels.reference, reference, 'Booking reference'], ['notes', labels.notes, notes, 'Notes']]) {
            bookingMarks.mark(fieldKey, { box, inputs: [input], name, value: text(input) });
        }
        if (!days.root.hidden) bookingMarks.mark('days', { box: days.root, inputs: [...days.root.querySelectorAll('textarea')], name: 'Days',
            value: () => JSON.stringify(days.read()) });
    }
    form.append(fields);
    if (mode === 'check') form.append(el('p', { className: 'item-hint trip-editor-hint', textContent: 'Add it to a trip to accept it.' }));
    form.append(status, message, actions);
    root.append(form);

    const read = () => ({
        type: type.value, title: title.value.trim(), provider: trimmed(provider), reference: trimmed(reference),
        notes: notes.value.trim() || null, days: days.root.hidden ? (booking?.days ?? null) : days.read(),
        segments: cards.map(c => c.read()),
    });
    const before = read();
    // Only what changed, so an edit made elsewhere isn't undone; the segments go whole
    const changes = () => bookingChanges(before, read());
    // What Shift dates compares with: points the accept-mode map lookup found
    // are not "other changes" (they still save with the next save)
    let shiftBase = before;

    function problem() {
        if (!title.value.trim()) return [title, 'Type a title first.'];
        for (const card of cards) {
            const found = card.problem();
            if (found) return found;
        }
        return days.root.hidden ? null : days.problem();
    }

    let sending = null;
    function setBusy(busy) {
        form.inert = save.disabled = remove.disabled = cancel.disabled = busy;
    }

    async function send(request, onDone) {
        const focused = document.activeElement;
        message.textContent = '';
        cards.forEach(c => c.clearError());
        setBusy(true);
        let result;
        try {
            result = await request();
        } catch (err) {
            setBusy(false);
            if (document.activeElement === document.body) focused?.focus();
            showSendError(err);
            return;
        }
        onDone(result);
    }

    // A 400 naming one segment ("segments.1.end_time: …", 0-based) goes on
    // that card, with its field focused; anything else under the form
    function showSendError(err) {
        const found = err.status === 400 ? segmentError(err.message) : null;
        const card = found ? cards[found.index] : null;
        if (!card) { showError(message, err, 'booking'); return; }
        const text = `Segment ${found.index + 1}: ${found.text}`;
        message.textContent = `${text} Fix it, then save again.`;
        card.showError(found.field, text);
    }

    // Looks right: clears one field's flags without changing its value
    // ('title', or '<segment id>:<field>'); the booking the page holds is
    // updated too, so a re-render doesn't bring them back
    async function looksRight(fieldKey) {
        message.textContent = '';
        try {
            const saved = await tripsApi('PATCH', `/bookings/${booking.id}`, { clear_flags: [fieldKey] });
            booking.review_flags = saved.review_flags;
            for (const segment of booking.segments ?? []) {
                segment.review_flags = saved.segments?.find(s => s.id === segment.id)?.review_flags ?? segment.review_flags;
            }
        } catch (err) {
            showError(message, err, 'booking');
            throw err;
        }
    }

    async function submit() {
        if (mode === 'add') return tripsApi('POST', `/${tripId}/bookings`, read());
        const body = changes();
        if (mode === 'accept' && booking.trip_id !== tripId) body.trip_id = tripId;
        let saved = booking;
        if (Object.keys(body).length) saved = await tripsApi('PATCH', `/bookings/${booking.id}`, body);
        if (mode === 'accept') saved = await tripsApi('POST', `/bookings/${booking.id}/accept`);
        return saved;
    }

    form.addEventListener('submit', (event) => {
        event.preventDefault();
        if (save.disabled) return;
        const found = problem();
        if (found) { message.textContent = found[1]; found[0].focus(); return; }
        if (editing && !Object.keys(changes()).length) { onCancel(); return; }
        sending = send(submit, saved => onSaved(saved, {}));
    });
    cancel.addEventListener('click', onCancel);
    remove.addEventListener('click', () => {
        if (confirm(`Delete "${booking.title}"? This can't be undone.`)) {
            sending = send(() => tripsApi('DELETE', `/bookings/${booking.id}`), onDeleted);
        }
    });

    // Shift dates…: a day count with the new first and last dates, sent on
    // its own (POST /bookings/:id/shift), so other edits are saved first
    function buildShiftPanel() {
        const box = el('div', { className: 'trip-shift full' });
        const open = el('button', { type: 'button', className: 'btn-small trip-shift-open', textContent: 'Shift dates…' });
        open.setAttribute('aria-expanded', 'false');
        const panel = el('fieldset', { className: 'trip-shift-panel' });
        panel.hidden = true;
        const count = el('input', { type: 'number', name: 'shift_days', step: '1', min: String(-SHIFT_MAX), max: String(SHIFT_MAX), inputmode: 'numeric' });
        const preview = el('p', { className: 'trip-shift-preview', role: 'status' });
        const go = el('button', { type: 'button', className: 'btn-small trip-shift-go', textContent: 'Shift' });
        const close = el('button', { type: 'button', className: 'btn-small trip-shift-cancel', textContent: 'Cancel' });
        const buttons = el('div', { className: 'trip-shift-actions' });
        buttons.append(go, close);
        panel.append(el('legend', { textContent: 'Shift dates' }),
            field('Move every date by this many days (minus for earlier)', count), preview, buttons);
        box.append(open, panel);

        const now = bookingSpan(booking);
        function showPreview() {
            const n = shiftDays(count.value);
            const moved = n ? shiftPreview(booking, n) : null;
            go.disabled = !moved;
            preview.textContent = moved
                ? `New dates: ${dateRangeText(moved.first, moved.last)} (now ${dateRangeText(now.first, now.last)})`
                : `Type a whole number of days, like 3 or -2, up to ${SHIFT_MAX} either way.`;
        }
        const toggle = (on) => {
            panel.hidden = !on;
            open.setAttribute('aria-expanded', String(on));
            if (on) { count.value = ''; showPreview(); count.focus(); } else open.focus();
        };
        open.addEventListener('click', () => toggle(panel.hidden));
        close.addEventListener('click', () => toggle(false));
        count.addEventListener('input', showPreview);
        // Enter in the day count shifts, it doesn't save the form
        count.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') { event.preventDefault(); if (!go.disabled) go.click(); }
        });
        go.addEventListener('click', () => {
            const n = shiftDays(count.value);
            if (!n || save.disabled) return;
            if (Object.keys(bookingChanges(shiftBase, read())).length) {
                message.textContent = 'Save or cancel your other changes before shifting the dates.';
                return;
            }
            sending = send(() => tripsApi('POST', `/bookings/${booking.id}/shift`, { days: n }), saved => onSaved(saved, { shifted: n }));
        });
        return { root: box };
    }

    // Accepting a draft: look up its addresses that have no map point first,
    // and show what was found so it can be checked before saving
    async function findMissingPoints() {
        setBusy(true);
        status.textContent = 'Looking up addresses on the map…';
        const found = [];
        try {
            for (const card of cards) found.push(...await card.findMissingPoints());
            status.textContent = found.length
                ? `Found on the map: ${found.join('; ')}. Check the points, then save.`
                : '';
        } catch (err) {
            console.warn(`[trips] Draft address lookup failed — ${err.message}`);
            status.textContent = "Couldn't look up the addresses on the map. You can still accept it, or try Find on map.";
        } finally {
            setBusy(false);
            shiftBase = read();   // the form was inert: only the lookup changed it
        }
    }
    if (mode === 'accept') sending = findMissingPoints();

    return {
        root,
        bookingId: booking?.id ?? null,
        isDirty: () => (mode === 'add' ? !same(read(), before) : Object.keys(changes()).length > 0),
        settled: () => sending,
        // Opens at the segment (or the Days) the owner tapped, else the title
        focus() {
            const card = at && cards.find(c => c.id === at);
            if (card) { card.scrollIntoView(); card.focus(); return; }
            if (at === 'days' && !days.root.hidden) { days.focus(); return; }
            (booking ? title : type).focus();
        },
    };
}
