// One segment of a booking in the booking form (#768): its kind, start and
// end (a date, an optional time and a zone each), places and, folded, its
// kind's details, with the review flags that belong to it. Also the form
// parts the booking form shares: labelled fields, text boxes and the review
// flag marks. Places are looked up with OpenStreetMap's Nominatim search from
// the browser, only when asked (a button) or when a draft is accepted.
// Every text goes in through textContent or a value, never as HTML.
import { el } from '../../utils/dom.js';
import { NOMINATIM_URL } from '../../config.js';
import {
    SEGMENT_KINDS, browserZone, endBeforeStart, flagSummaryText, flagText, flagsByField, placeColumns, placeFromSegment, segmentLabel, typeInfo, zoneKey,
} from './format.js';

const ZONE_LIST_ID = 'trip-zones';
const SEARCH_RESULTS = 5;

// Kind-specific fields, saved in details: [key, label, kind]. The airport
// codes are only saved here: typing one looks nothing up (#766). Fare: the
// fare type or cabin, often read from a forwarded email (PR #764).
const DETAIL_FIELDS = {
    flight: [['airline', 'Airline'], ['flight_number', 'Flight number'], ['terminal', 'Terminal'], ['seat', 'Seat'], ['fare', 'Fare', 'fare'],
        ['departure_airport', 'Departure airport code (like LHR)', 'code'], ['arrival_airport', 'Arrival airport code', 'code'],
        ['checkin_opens', 'Check-in opens (departure time zone)', 'datetime']],
    transport: [['coach', 'Coach'], ['seat', 'Seat']],   // a train or coach ticket (#759)
    stay: [['room_type', 'Room type']],
    car: [['pickup_instructions', 'Pick-up instructions', 'textarea']],
};

// ── Form parts

export function field(text, input, className = '') {
    const label = el('label', { className, textContent: text });
    label.append(input);
    return label;
}

// name: the API field it fills, so tests (and form autofill) can find it
export function textInput(value, maxlength, name) {
    const input = el('input', { type: 'text', name, maxlength: String(maxlength), autocomplete: 'off' });
    input.value = value || '';
    return input;
}

function dateTimeInput(value, name) {
    const input = el('input', { type: 'datetime-local', name, min: '2000-01-01T00:00', max: '2099-12-31T23:59' });
    input.value = value || '';
    return input;
}

function dateInput(value, name) {
    const input = el('input', { type: 'date', name, min: '2000-01-01', max: '2099-12-31' });
    input.value = value || '';
    return input;
}

function timeInput(value, name) {
    const input = el('input', { type: 'time', name });
    input.value = value || '';
    return input;
}

export const trimmed = input => input.value.trim() || null;

// ── Time zones

// One <datalist> of every zone this browser knows, shared by every zone box
function zoneList() {
    if (!document.getElementById(ZONE_LIST_ID)) {
        let zones = [];
        try { zones = Intl.supportedValuesOf('timeZone'); } catch { /* an old browser: typing still works */ }
        const list = el('datalist', { id: ZONE_LIST_ID });
        list.append(...zones.map(zone => el('option', { value: zone })));
        document.body.append(list);
    }
    return ZONE_LIST_ID;
}

function zoneInput(value, name) {
    const input = el('input', { type: 'text', name, list: zoneList(), maxlength: '64', autocomplete: 'off', spellcheck: 'false' });
    input.value = value || '';
    return input;
}

// ── Place search

// Up to `limit` matches as [{ name, address, city, country, lat, lng }].
// Throws if Nominatim can't be reached.
export async function searchPlaces(query, limit = SEARCH_RESULTS) {
    const url = `${NOMINATIM_URL}/search?format=json&addressdetails=1&limit=${limit}&q=${encodeURIComponent(query)}`;
    const res = await fetch(url, { headers: { 'Accept-Language': 'en' } });
    if (!res.ok) throw new Error(`Nominatim answered HTTP ${res.status}`);
    const results = await res.json();
    return (Array.isArray(results) ? results : [])
        .map((r) => {
            const parts = r.address && typeof r.address === 'object' ? r.address : {};
            const city = parts.city || parts.town || parts.village || '';
            return { name: String(r.display_name || '').split(',')[0], address: String(r.display_name || ''),
                city: String(city), country: String(parts.country || ''), lat: Number(r.lat), lng: Number(r.lon) };
        })
        .filter(r => Number.isFinite(r.lat) && Number.isFinite(r.lng));
}

// A place's name, address, town, country and map point, with a search for
// the point. place: { name, address, city, country, lat, lng } or null.
function buildPlaceField(place, which) {
    const root = el('fieldset', { className: 'trip-place-field full', 'data-place': which });
    const legend = el('legend');
    const name = textInput(place?.name, 200, `${which}_place_name`);
    const address = textInput(place?.address, 500, `${which}_address`);
    const city = textInput(place?.city, 100, `${which}_city`);
    const country = textInput(place?.country, 100, `${which}_country`);
    const find = el('button', { type: 'button', className: 'btn-secondary trip-place-find', textContent: 'Find on map' });
    const clear = el('button', { type: 'button', className: 'btn-secondary trip-place-clear', textContent: 'Remove map point' });
    const pointText = el('p', { className: 'trip-point' });
    const results = el('ul', { className: 'trip-place-results' });
    const message = el('p', { className: 'form-error', role: 'alert' });
    const actions = el('div', { className: 'trip-place-actions' });
    const town = el('div', { className: 'trip-place-town' });
    town.append(field('Town or city', city), field('Country', country));
    actions.append(find, clear, pointText);
    root.append(legend, field('Name', name), field('Address', address), town, actions, results, message);

    let point = place?.lat != null && place?.lng != null ? [place.lat, place.lng] : null;

    function showPoint() {
        pointText.textContent = point ? `On the map at ${point[0].toFixed(5)}, ${point[1].toFixed(5)}` : 'Not on the map';
        clear.hidden = !point;
    }

    // A new or removed point is an edit too (a flagged place loses its mark)
    const pointChanged = () => root.dispatchEvent(new Event('input', { bubbles: true }));

    function choose(result) {
        point = [result.lat, result.lng];
        for (const [input, value] of [[name, result.name], [address, result.address], [city, result.city], [country, result.country]]) {
            if (!input.value.trim()) input.value = value;
        }
        results.replaceChildren();
        showPoint();
        pointChanged();
    }

    find.addEventListener('click', async () => {
        const query = address.value.trim() || name.value.trim();
        message.textContent = '';
        if (!query) { message.textContent = 'Type a name or address to look up.'; name.focus(); return; }
        find.disabled = true;
        try {
            const found = await searchPlaces(query);
            if (!found.length) message.textContent = 'Nothing found. Try a fuller address.';
            results.replaceChildren(...found.map((result) => {
                const pick = el('button', { type: 'button', className: 'trip-place-result', textContent: result.address });
                pick.addEventListener('click', () => choose(result));
                const item = el('li');
                item.append(pick);
                return item;
            }));
        } catch (err) {
            console.warn(`[trips] Place search failed — ${err.message}`);
            message.textContent = "Couldn't reach the map search. Check your connection and try again.";
        } finally {
            find.disabled = false;
        }
    });
    clear.addEventListener('click', () => { point = null; showPoint(); pointChanged(); });
    showPoint();

    return {
        root,
        inputs: [name, address, city, country],
        setLegend: text => { legend.textContent = text; },
        // The request's place, or null when nothing is filled in
        read() {
            const out = { name: trimmed(name), address: trimmed(address), city: trimmed(city), country: trimmed(country),
                lat: point?.[0] ?? null, lng: point?.[1] ?? null };
            return Object.values(out).some(v => v !== null) ? out : null;
        },
        // A draft's address with no point is looked up when it is accepted.
        // Returns the match shown, or null.
        async findMissingPoint() {
            const query = address.value.trim();
            if (point || !query) return null;
            const [match] = await searchPlaces(query, 1);
            if (!match) return null;
            point = [match.lat, match.lng];
            showPoint();
            pointChanged();
            return match;
        },
    };
}

// ── Kind-specific details

function buildDetails(details) {
    const root = el('div', { className: 'trip-details' });
    let inputs = {};
    let labels = {};
    // Values typed for one kind are kept if the kind is switched back
    const kept = { ...(details || {}) };

    function show(kind) {
        Object.entries(inputs).forEach(([key, input]) => { kept[key] = input.value; });
        inputs = {};
        labels = {};
        const fields = (DETAIL_FIELDS[kind] || []).map(([key, label, type]) => {
            let input;
            if (type === 'textarea') {
                input = el('textarea', { rows: '3', maxlength: '2000', name: `detail_${key}` });
                input.value = kept[key] || '';
            } else if (type === 'datetime') {
                input = dateTimeInput(kept[key], `detail_${key}`);
            } else if (type === 'code') {
                input = textInput(kept[key], 3, `detail_${key}`);
                input.setAttribute('autocapitalize', 'characters');
                input.spellcheck = false;
            } else if (type === 'fare') {
                input = textInput(kept[key], 60, `detail_${key}`);   // the fare type or cabin: 60 at most (validate.js)
            } else {
                input = textInput(kept[key], 200, `detail_${key}`);
            }
            inputs[key] = input;
            labels[key] = field(label, input, type === 'textarea' ? 'full' : '');
            return labels[key];
        });
        root.replaceChildren(...fields);
        return fields.length;
    }

    return {
        root,
        show,
        // The shown fields as [key, label, input], for review flags
        shown: () => Object.keys(inputs).map(key => [key, labels[key], inputs[key]]),
        // A datetime-local box may add seconds; the API takes minutes
        read: () => Object.fromEntries(Object.entries(inputs)
            .map(([key, input]) => [key, input.type === 'datetime-local' ? input.value.slice(0, 16) : input.value.trim()])
            .map(([key, value]) => [key, key.endsWith('_airport') ? value.toUpperCase() : value])
            .filter(([, value]) => value)),
    };
}

// ── Review flags (#731, migration 014; per booking and per segment since #768)
//
// An emailed draft's suspect values, each on its field: an amber outline, the
// reason under it and a Looks right button that clears the flag on the server
// (clear_flags). Editing the field hides its mark straight away (the server
// clears the flag when the change is saved); putting the value back shows it
// again. The booking form shows one summary ("3 things to check", a live
// region) over the booking's marks and every segment's: buildFlagSummary.

let flagIds = 0;

// Adds or takes away one id in each input's aria-describedby, keeping the others
function describe(inputs, id, on) {
    for (const input of inputs) {
        const ids = (input.getAttribute('aria-describedby') || '').split(' ').filter(x => x && x !== id);
        if (on) ids.push(id);
        if (ids.length) input.setAttribute('aria-describedby', ids.join(' '));
        else input.removeAttribute('aria-describedby');
    }
}

// flags: one set of review_flags (the booking's, or one segment's).
// onLooksRight(field) clears one field's flags on the server; it resolves
// once done, or throws. onChange() is called when the number open changes.
export function buildFlagMarks(flags, onLooksRight, onChange = () => {}) {
    const byField = flagsByField(flags);
    const marks = new Map();   // field → { box, note, inputs, edited }

    function show(mark, on) {
        mark.box.classList.toggle('field-flagged', on);
        mark.note.hidden = !on;
        describe(mark.inputs, mark.note.id, on);
    }

    function unmark(fieldKey) {
        const mark = marks.get(fieldKey);
        if (!mark) return;
        show(mark, false);
        mark.note.remove();
        marks.delete(fieldKey);
    }

    // box: the label (wrapped so the note stays out of its name) or a
    // fieldset; name: the field's name for the button; value(): its value now
    function mark(fieldKey, { box, inputs, name, value }) {
        unmark(fieldKey);
        const reasons = byField.get(fieldKey);
        if (!reasons) return;
        const note = el('p', { className: 'field-flag', id: `field-flag-${++flagIds}` });
        const ok = el('button', { type: 'button', className: 'field-flag-ok', textContent: 'Looks right' });
        ok.setAttribute('aria-label', `Looks right: ${name}`);
        note.append(el('span', { className: 'field-flag-text', textContent: reasons.map(flagText).join('. ') }), ok);
        let holder = box;
        if (box.tagName === 'LABEL') {
            holder = el('div', { className: `field-flag-wrap ${box.className}`.trim() });
            box.replaceWith(holder);
            holder.append(box);
        }
        holder.append(note);
        const initial = value();
        const entry = { box: holder, note, inputs, edited: false };
        marks.set(fieldKey, entry);
        show(entry, true);
        const edited = () => {
            if (!marks.has(fieldKey)) return;
            entry.edited = value() !== initial;
            show(entry, !entry.edited);
            onChange();
        };
        holder.addEventListener('input', edited);
        holder.addEventListener('change', edited);
        ok.addEventListener('click', async () => {
            ok.disabled = true;
            try {
                await onLooksRight(fieldKey);
            } catch {
                ok.disabled = false;
                return;
            }
            byField.delete(fieldKey);
            unmark(fieldKey);
            onChange();
            inputs[0]?.focus();
        });
        onChange();
    }

    // Before the details are shown for another kind: their old marks go
    function unmarkDetails() {
        [...marks.keys()].filter(key => key.startsWith('details.')).forEach(unmark);
        onChange();
    }

    return {
        mark,
        unmarkDetails,
        has: fieldKey => byField.has(fieldKey),
        // The marks shown now (not edited away, not cleared)
        open: () => [...marks.values()].filter(m => !m.edited).length,
    };
}

// The one summary over several sets of marks: { element, update(sets) }
export function buildFlagSummary() {
    const element = el('p', { className: 'field-flag-summary', role: 'status' });
    return {
        element,
        update(sets) {
            element.textContent = flagSummaryText(sets.reduce((sum, set) => sum + set.open(), 0));
            element.hidden = !element.textContent;
        },
    };
}

// ── One segment card

let cardIds = 0;

// segment: a stored segment as the API reads it, or null for a new one.
// kind: the kind a new segment starts with. flags: the segment's review flags
// (flagsForSegment). onLooksRight(field) clears one of them on the server;
// onFlagsChange() when the marks open change; onRemove() and onMove(-1 | 1)
// when the card's buttons are pressed (the booking form moves and drops it).
// Returns { element, read(), ... }: read() is the SegmentUpdateSchema item,
// with the id when the segment is stored.
export function buildSegmentCard(segment, { kind = 'other', flags = [], onLooksRight, onFlagsChange = () => {}, onRemove, onMove } = {}) {
    const element = el('li', { className: 'trip-segment' });
    const id = segment?.id ?? null;
    if (id) element.setAttribute('data-segment-id', id);
    const headingId = `trip-segment-${++cardIds}`;
    element.setAttribute('aria-labelledby', headingId);

    const head = el('div', { className: 'trip-segment-head' });
    const heading = el('h4', { className: 'trip-segment-title', id: headingId });
    const up = el('button', { type: 'button', className: 'btn-small trip-segment-up', textContent: 'Move up' });
    const down = el('button', { type: 'button', className: 'btn-small trip-segment-down', textContent: 'Move down' });
    const remove = el('button', { type: 'button', className: 'btn-small btn-danger trip-segment-remove', textContent: 'Delete segment' });
    const buttons = el('div', { className: 'trip-segment-actions' });
    buttons.append(up, down, remove);
    head.append(heading, buttons);

    const kindSelect = el('select', { name: 'kind' });
    SEGMENT_KINDS.forEach(value => kindSelect.append(el('option', { value, textContent: typeInfo(value).label })));
    kindSelect.value = SEGMENT_KINDS.includes(segment?.kind) ? segment.kind : SEGMENT_KINDS.includes(kind) ? kind : 'other';
    let kindChosen = Boolean(segment?.id);   // a new card (even a seeded one) follows the booking type until its kind is picked

    const zone = browserZone();
    const startDate = dateInput(segment?.start_date, 'start_date');
    const startTime = timeInput(segment?.start_time, 'start_time');
    const startTz = zoneInput(segment?.start_tz || zone, 'start_tz');
    const endDate = dateInput(segment?.end_date, 'end_date');
    const endTime = timeInput(segment?.end_time, 'end_time');
    const endTz = zoneInput(segment?.end_tz || segment?.start_tz || zone, 'end_tz');
    const startPlace = buildPlaceField(segment ? placeFromSegment(segment, 'start') : null, 'start');
    const endPlace = buildPlaceField(segment ? placeFromSegment(segment, 'end') : null, 'end');
    const details = buildDetails(segment?.details);
    const fold = el('details', { className: 'trip-segment-details full' });
    const foldSummary = el('summary', { textContent: 'Details' });
    fold.append(foldSummary, details.root);

    // "No time: no reminder" under an empty time box (outside its label, so
    // it isn't read as part of the box's name)
    const hint = (input) => {
        const note = el('p', { className: 'item-hint trip-time-hint', id: `${headingId}-${input.name}-hint`, textContent: 'No time: no reminder' });
        const sync = () => {
            note.hidden = Boolean(input.value);
            describe([input], note.id, !note.hidden);
        };
        input.addEventListener('input', sync);
        input.addEventListener('change', sync);
        sync();
        return note;
    };

    // The labels change with the kind ("Departs", "Check-in" …)
    const captions = Object.fromEntries(['startDate', 'startTime', 'startTz', 'endDate', 'endTime', 'endTz'].map(key => [key, el('span')]));
    const captioned = (caption, input) => {
        const label = el('label');
        label.append(caption, input);
        return label;
    };
    const labels = {
        kind: field('Kind', kindSelect, 'trip-segment-kind'),
        startDate: captioned(captions.startDate, startDate), startTime: captioned(captions.startTime, startTime),
        startTz: captioned(captions.startTz, startTz),
        endDate: captioned(captions.endDate, endDate), endTime: captioned(captions.endTime, endTime),
        endTz: captioned(captions.endTz, endTz),
    };
    // A time box and its hint; a flag mark wraps the label inside it
    const timeBox = (label, input) => {
        const box = el('div', { className: 'trip-time-field' });
        box.append(label, hint(input));
        return box;
    };

    const fields = el('div', { className: 'task-fields trip-segment-fields' });
    fields.append(labels.kind,
        labels.startDate, timeBox(labels.startTime, startTime), labels.startTz,
        labels.endDate, timeBox(labels.endTime, endTime), labels.endTz,
        startPlace.root, endPlace.root, fold);
    // A server answer about this segment (a 400 naming segments.<i>.<field>)
    const error = el('p', { className: 'form-error trip-segment-error' });   // the form's own alert says it too
    element.append(head, fields, error);

    // Review flags: on a stored segment that has them
    const marks = flags.length && id ? buildFlagMarks(flags, onLooksRight, onFlagsChange) : null;
    const markDetails = () => {
        if (!marks) return;
        marks.unmarkDetails();
        for (const [key, label, input] of details.shown()) {
            const fieldKey = `details.${key}`;
            if (marks.has(fieldKey)) {
                marks.mark(fieldKey, { box: label, inputs: [input], name: label.firstChild.textContent, value: () => input.value.trim() });
                fold.open = true;   // a flagged detail is never hidden in the fold
            }
        }
    };

    let position = { index: 0, count: 1 };
    function showHeading() {
        const item = read();
        const label = segmentLabel({ ...item, ...placeColumns('start', item.start_place), position: position.index });
        heading.textContent = `Segment ${position.index + 1}${label.startsWith('part ') ? '' : ` · ${label}`}`;
    }

    function showKind() {
        const info = typeInfo(kindSelect.value);
        captions.startDate.textContent = `${info.start} date`;
        captions.startTime.textContent = `${info.start} time (local, optional)`;
        captions.startTz.textContent = `${info.start} time zone`;
        captions.endDate.textContent = `${info.end} date (optional)`;
        captions.endTime.textContent = `${info.end} time (local, optional)`;
        captions.endTz.textContent = `${info.end} time zone`;
        startPlace.setLegend(info.from);
        endPlace.setLegend(`${info.to} (optional)`);
        fold.hidden = !details.show(kindSelect.value);
        markDetails();
    }
    kindSelect.addEventListener('change', () => { kindChosen = true; showKind(); showHeading(); });
    showKind();

    if (marks) {
        const text = input => () => input.value.trim();
        // a zone retyped in another case or spelling is the same zone: no edit, mark stays
        const zoneValue = input => () => zoneKey(input.value);
        const fieldMarks = {
            start_date: [labels.startDate, startDate, captions.startDate], start_time: [labels.startTime, startTime, captions.startTime],
            start_tz: [labels.startTz, startTz, captions.startTz], end_date: [labels.endDate, endDate, captions.endDate],
            end_time: [labels.endTime, endTime, captions.endTime], end_tz: [labels.endTz, endTz, captions.endTz],
        };
        for (const [fieldKey, [box, input, caption]] of Object.entries(fieldMarks)) {
            marks.mark(fieldKey, { box, inputs: [input], name: caption.textContent, value: fieldKey.endsWith('_tz') ? zoneValue(input) : text(input) });
        }
        for (const [fieldKey, place] of [['start_place', startPlace], ['end_place', endPlace]]) {
            marks.mark(fieldKey, { box: place.root, inputs: place.inputs, name: place.root.querySelector('legend').textContent,
                value: () => JSON.stringify(place.read()) });
        }
    }

    // The SegmentUpdateSchema item. An empty time box is date only (null); with
    // no end date there is no end time or zone.
    function read() {
        const end = endDate.value || null;
        const item = {
            kind: kindSelect.value,
            start_date: startDate.value || null, start_time: startTime.value ? startTime.value.slice(0, 5) : null, start_tz: startTz.value.trim(),
            end_date: end, end_time: end && endTime.value ? endTime.value.slice(0, 5) : null, end_tz: end ? endTz.value.trim() : null,
            start_place: startPlace.read(), end_place: endPlace.read(), details: details.read(),
        };
        return id ? { id, ...item } : item;
    }

    // [input, message] for the first thing to fix, or null
    function problem() {
        const name = `segment ${position.index + 1}`;
        if (startDate.validity.badInput || !startDate.value) return [startDate, `Choose the date ${name} starts.`];
        if (startTime.validity.badInput) return [startTime, `The start time of ${name} isn't complete.`];
        if (!startTz.value.trim()) return [startTz, `Choose the time zone ${name} starts in, like Europe/London.`];
        if (endDate.validity.badInput) return [endDate, `The end date of ${name} isn't complete.`];
        if (endTime.validity.badInput) return [endTime, `The end time of ${name} isn't complete.`];
        if (endTime.value && !endDate.value) return [endDate, `An end time needs an end date (${name}).`];
        if (endDate.value && !endTz.value.trim()) return [endTz, `Choose the time zone ${name} ends in.`];
        if (endDate.value && endDate.value < startDate.value) return [endDate, `${name[0].toUpperCase()}${name.slice(1)} can't end before it starts.`];
        if (endBeforeStart(read())) return [endTime, `${name[0].toUpperCase()}${name.slice(1)} can't end before it starts.`];
        return null;
    }

    up.addEventListener('click', () => onMove?.(-1));
    down.addEventListener('click', () => onMove?.(1));
    remove.addEventListener('click', () => onRemove?.());
    element.addEventListener('input', showHeading);
    element.addEventListener('change', showHeading);

    return {
        element,
        read,
        problem,
        id,
        flagMarks: marks,
        // index and count: where the card is now; the first can't move up, the
        // last down, and the only one can't be deleted
        setPosition(index, count) {
            position = { index, count };
            up.disabled = index === 0;
            down.disabled = index === count - 1;
            remove.disabled = count === 1;
            up.setAttribute('aria-label', `Move segment ${index + 1} up`);
            down.setAttribute('aria-label', `Move segment ${index + 1} down`);
            remove.setAttribute('aria-label', `Delete segment ${index + 1}`);
            showHeading();
        },
        // A new card follows the booking type (a tour's parts start as stays)
        followKind(next) {
            if (kindChosen || !SEGMENT_KINDS.includes(next) || kindSelect.value === next) return;
            kindSelect.value = next;
            showKind();
            showHeading();
        },
        findMissingPoints: async () => {
            const found = [];
            for (const place of [startPlace, endPlace]) {
                const match = await place.findMissingPoint();
                if (match) found.push(match.address);
            }
            return found;
        },
        // Shows a server message on the card and focuses the field it names
        // (a path from segmentError: 'end_time', 'details.seat', 'start_place.city')
        showError(fieldPath, text) {
            error.textContent = text;
            const [side, part] = fieldPath.split('.');
            let name = fieldPath;
            if (side === 'details') { name = `detail_${part}`; fold.open = true; }
            if (side === 'start_place' || side === 'end_place') {
                const which = side.slice(0, -'_place'.length);
                name = { address: `${which}_address`, city: `${which}_city`, country: `${which}_country` }[part] ?? `${which}_place_name`;
            }
            const input = element.querySelector(`[name="${name}"]`);
            (input && !input.closest('[hidden]') ? input : kindSelect).focus();
        },
        clearError: () => { error.textContent = ''; },
        focus: () => kindSelect.focus(),
        scrollIntoView: () => element.scrollIntoView({ block: 'nearest' }),
    };
}
