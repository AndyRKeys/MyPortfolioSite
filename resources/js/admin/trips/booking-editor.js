// The form for adding, editing and accepting a booking (#731). Places are
// looked up with OpenStreetMap's Nominatim search from the browser, only when
// asked (a button) or when a draft is accepted: nothing about a draft leaves
// the site before the owner has opened it.
import { el } from '../../utils/dom.js';
import { NOMINATIM_URL } from '../../config.js';
import { tripsApi, showError } from './api.js';
import { BOOKING_TYPES, browserZone, flagSummaryText, flagText, flagsByField, placePoint, typeInfo, zoneKey } from './format.js';

const ZONE_LIST_ID = 'trip-zones';
const SEARCH_RESULTS = 5;

// Type-specific fields, saved in details: [key, label, kind]. The airport
// codes are only saved here: typing one looks nothing up (#766). Fare: the
// fare type or cabin, often read from a forwarded email (PR #764).
const DETAIL_FIELDS = {
    flight: [['airline', 'Airline'], ['flight_number', 'Flight number'], ['terminal', 'Terminal'], ['seat', 'Seat'], ['fare', 'Fare', 'fare'],
        ['departure_airport', 'Departure airport code (like LHR)', 'code'], ['arrival_airport', 'Arrival airport code', 'code'],
        ['checkin_opens', 'Check-in opens (departure time zone)', 'datetime']],
    stay: [['room_type', 'Room type']],
    car: [['pickup_instructions', 'Pick-up instructions', 'textarea']],
};

function field(text, input, className = '') {
    const label = el('label', { className, textContent: text });
    label.append(input);
    return label;
}

// name: the API field it fills, so tests (and form autofill) can find it
function textInput(value, maxlength, name) {
    const input = el('input', { type: 'text', name, maxlength: String(maxlength), autocomplete: 'off' });
    input.value = value || '';
    return input;
}

function dateTimeInput(value, name) {
    const input = el('input', { type: 'datetime-local', name, min: '2000-01-01T00:00', max: '2099-12-31T23:59' });
    input.value = value || '';
    return input;
}

const trimmed = input => input.value.trim() || null;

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

// Up to `limit` matches as [{ name, address, lat, lng }]. Throws if Nominatim can't be reached.
export async function searchPlaces(query, limit = SEARCH_RESULTS) {
    const url = `${NOMINATIM_URL}/search?format=json&limit=${limit}&q=${encodeURIComponent(query)}`;
    const res = await fetch(url, { headers: { 'Accept-Language': 'en' } });
    if (!res.ok) throw new Error(`Nominatim answered HTTP ${res.status}`);
    const results = await res.json();
    return (Array.isArray(results) ? results : [])
        .map(r => ({ name: String(r.display_name || '').split(',')[0], address: String(r.display_name || ''),
            lat: Number(r.lat), lng: Number(r.lon) }))
        .filter(r => Number.isFinite(r.lat) && Number.isFinite(r.lng));
}

// A place's name, address and map point, with a search for the point
function buildPlaceField(booking, which) {
    const root = el('fieldset', { className: 'trip-place-field full', 'data-place': which });
    const legend = el('legend');
    const name = textInput(booking?.[`${which}_place_name`], 200, `${which}_place_name`);
    const address = textInput(booking?.[`${which}_address`], 500, `${which}_address`);
    const find = el('button', { type: 'button', className: 'btn-secondary trip-place-find', textContent: 'Find on map' });
    const clear = el('button', { type: 'button', className: 'btn-secondary trip-place-clear', textContent: 'Remove map point' });
    const pointText = el('p', { className: 'trip-point' });
    const results = el('ul', { className: 'trip-place-results' });
    const message = el('p', { className: 'form-error', role: 'alert' });
    const actions = el('div', { className: 'trip-place-actions' });
    actions.append(find, clear, pointText);
    root.append(legend, field('Name', name), field('Address', address), actions, results, message);

    let point = booking ? placePoint(booking, which) : null;

    function showPoint() {
        pointText.textContent = point ? `On the map at ${point[0].toFixed(5)}, ${point[1].toFixed(5)}` : 'Not on the map';
        clear.hidden = !point;
    }

    // A new or removed point is an edit too (a flagged place loses its mark)
    const pointChanged = () => root.dispatchEvent(new Event('input', { bubbles: true }));

    function choose(result) {
        point = [result.lat, result.lng];
        if (!name.value.trim()) name.value = result.name;
        if (!address.value.trim()) address.value = result.address;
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
        inputs: [name, address],
        setLegend: text => { legend.textContent = text; },
        // null when nothing is filled in
        read() {
            const place = { name: trimmed(name), address: trimmed(address), lat: point?.[0] ?? null, lng: point?.[1] ?? null };
            return Object.values(place).some(v => v !== null) ? place : null;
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

// ── Type-specific details

function buildDetails(booking) {
    const root = el('div', { className: 'trip-details full' });
    let inputs = {};
    let labels = {};
    // Values typed for one type are kept if the type is switched back
    const kept = { ...(booking?.details || {}) };

    function show(type) {
        Object.entries(inputs).forEach(([key, input]) => { kept[key] = input.value; });
        inputs = {};
        labels = {};
        const fields = (DETAIL_FIELDS[type] || []).map(([key, label, kind]) => {
            let input;
            if (kind === 'textarea') {
                input = el('textarea', { rows: '3', maxlength: '2000', name: `detail_${key}` });
                input.value = kept[key] || '';
            } else if (kind === 'datetime') {
                input = dateTimeInput(kept[key], `detail_${key}`);
            } else if (kind === 'code') {
                input = textInput(kept[key], 3, `detail_${key}`);
                input.setAttribute('autocapitalize', 'characters');
                input.spellcheck = false;
            } else if (kind === 'fare') {
                input = textInput(kept[key], 60, `detail_${key}`);   // the fare type or cabin: 60 at most (validate.js)
            } else {
                input = textInput(kept[key], 200, `detail_${key}`);
            }
            inputs[key] = input;
            labels[key] = field(label, input, kind === 'textarea' ? 'full' : '');
            return labels[key];
        });
        root.replaceChildren(...fields);
        root.hidden = !fields.length;
    }

    return {
        root,
        show,
        // The shown fields as [key, label, input], for review flags
        shown: () => Object.keys(inputs).map(key => [key, labels[key], inputs[key]]),
        // A datetime-local box may add seconds; the API takes minutes, as for start and end
        read: () => Object.fromEntries(Object.entries(inputs)
            .map(([key, input]) => [key, input.type === 'datetime-local' ? input.value.slice(0, 16) : input.value.trim()])
            .map(([key, value]) => [key, key.endsWith('_airport') ? value.toUpperCase() : value])
            .filter(([, value]) => value)),
    };
}

// ── Review flags (#731, migration 014)
//
// An emailed draft's suspect values, each on its field: an amber outline, the
// reason under it and a Looks right button that clears the flag on the server
// (clear_flags). Editing the field hides its mark straight away (the server
// clears the flag when the change is saved); putting the value back shows it
// again. The summary ("3 things to check") is a live region.

let flagIds = 0;

// flags: the booking's review_flags. onLooksRight(field) clears one field's
// flags on the server; it resolves once done, or throws.
function buildFlagMarks(flags, onLooksRight) {
    const byField = flagsByField(flags);
    const summary = el('p', { className: 'field-flag-summary', role: 'status' });
    const marks = new Map();   // field → { box, note, inputs, edited }

    function count() {
        summary.textContent = flagSummaryText([...marks.values()].filter(m => !m.edited).length);
        summary.hidden = !summary.textContent;
    }

    function describe(inputs, id, on) {
        for (const input of inputs) {
            const ids = (input.getAttribute('aria-describedby') || '').split(' ').filter(x => x && x !== id);
            if (on) ids.push(id);
            if (ids.length) input.setAttribute('aria-describedby', ids.join(' '));
            else input.removeAttribute('aria-describedby');
        }
    }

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
            count();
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
            count();
            inputs[0]?.focus();
        });
        count();
    }

    // Before the details are shown for another type: their old marks go
    function unmarkDetails() {
        [...marks.keys()].filter(key => key.startsWith('details.')).forEach(unmark);
        count();
    }

    count();
    return { summary, mark, unmarkDetails, has: fieldKey => byField.has(fieldKey) };
}

// ── The form

// booking: null for a new one. mode: 'add' | 'edit' | 'accept' | 'check'.
// 'check' is an unfiled draft opened from the Trips page: saved like 'edit',
// never accepted (that needs a trip) and never looked up on the map unless
// Find on map is pressed. onSaved, onDeleted or onCancel is called once the
// form is finished with.
export function buildBookingEditor(booking, { tripId, mode = booking ? 'edit' : 'add', onSaved, onDeleted, onCancel }) {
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
    const zone = browserZone();
    const start = dateTimeInput(booking?.start_local, 'start_local');
    const startTz = zoneInput(booking?.start_tz || zone, 'start_tz');
    const end = dateTimeInput(booking?.end_local, 'end_local');
    const endTz = zoneInput(booking?.end_tz || booking?.start_tz || zone, 'end_tz');
    const startPlace = buildPlaceField(booking, 'start');
    const endPlace = buildPlaceField(booking, 'end');
    const details = buildDetails(booking);
    const notes = el('textarea', { rows: '3', maxlength: '10000', name: 'notes' });
    notes.value = booking?.notes || '';

    // The time labels change with the type ("Departs", "Check-in" …)
    const captions = { start: el('span'), startTz: el('span'), end: el('span'), endTz: el('span') };
    const captioned = (caption, input) => {
        const label = el('label');
        label.append(caption, input);
        return label;
    };
    const labels = {
        title: field('Title', title), provider: field('Provider', provider), reference: field('Booking reference', reference),
        start: captioned(captions.start, start), startTz: captioned(captions.startTz, startTz),
        end: captioned(captions.end, end), endTz: captioned(captions.endTz, endTz), notes: field('Notes', notes, 'full'),
    };

    // Review flags: only on a booking that has them (an emailed draft)
    let flags = null;
    const markDetails = () => {
        if (!flags) return;
        flags.unmarkDetails();
        for (const [key, label, input] of details.shown()) {
            const fieldKey = `details.${key}`;
            if (flags.has(fieldKey)) {
                flags.mark(fieldKey, { box: label, inputs: [input], name: label.firstChild.textContent, value: () => input.value.trim() });
            }
        }
    };

    function showType() {
        const info = typeInfo(type.value);
        captions.start.textContent = `${info.start} (local time)`;
        captions.startTz.textContent = `${info.start} time zone`;
        captions.end.textContent = `${info.end} (local time, optional)`;
        captions.endTz.textContent = `${info.end} time zone`;
        startPlace.setLegend(info.from);
        endPlace.setLegend(`${info.to} (optional)`);
        details.show(type.value);
        markDetails();
    }
    type.addEventListener('change', showType);
    showType();

    const status = el('p', { className: 'form-status', role: 'status' });
    const message = el('p', { className: 'form-error', role: 'alert' });
    const save = el('button', { type: 'submit', className: 'btn-primary', textContent: mode === 'accept' ? 'Save and accept' : mode === 'add' ? 'Add booking' : 'Save changes' });
    const cancel = el('button', { type: 'button', className: 'btn-secondary', textContent: 'Cancel' });
    const remove = el('button', { type: 'button', className: 'btn-danger btn-delete', textContent: 'Delete' });
    const actions = el('div', { className: 'task-actions' });
    actions.append(save, cancel);
    if (booking) actions.append(remove);

    const fields = el('div', { className: 'task-fields' });
    fields.append(field('Type', type), labels.title, labels.provider, labels.reference, labels.start, labels.startTz,
        labels.end, labels.endTz, details.root, startPlace.root, endPlace.root, labels.notes);
    if (booking?.review_flags?.length && mode !== 'add') {
        flags = buildFlagMarks(booking.review_flags, looksRight);
        form.append(flags.summary);
        const text = input => () => input.value.trim();
        // a zone retyped in another case or spelling is the same zone: no edit, mark stays
        const zone = input => () => zoneKey(input.value);
        const marks = {
            title: [labels.title, title, 'Title'], provider: [labels.provider, provider, 'Provider'],
            reference: [labels.reference, reference, 'Booking reference'], notes: [labels.notes, notes, 'Notes'],
            start_local: [labels.start, start, () => captions.start.textContent], start_tz: [labels.startTz, startTz, () => captions.startTz.textContent],
            end_local: [labels.end, end, () => captions.end.textContent], end_tz: [labels.endTz, endTz, () => captions.endTz.textContent],
        };
        for (const [fieldKey, [box, input, name]] of Object.entries(marks)) {
            const value = fieldKey.endsWith('_tz') ? zone(input) : text(input);
            flags.mark(fieldKey, { box, inputs: [input], name: typeof name === 'function' ? name() : name, value });
        }
        for (const [fieldKey, place] of [['start_place', startPlace], ['end_place', endPlace]]) {
            flags.mark(fieldKey, { box: place.root, inputs: place.inputs, name: place.root.querySelector('legend').textContent,
                value: () => JSON.stringify(place.read()) });
        }
        markDetails();
    }
    form.append(fields);
    if (mode === 'check') form.append(el('p', { className: 'item-hint trip-editor-hint', textContent: 'Add it to a trip to accept it.' }));
    form.append(status, message, actions);
    root.append(form);

    // The datetime-local box may add seconds; the API takes minutes
    const minutes = input => (input.value ? input.value.slice(0, 16) : null);
    const read = () => {
        const endLocal = minutes(end);
        return {
            type: type.value, title: title.value.trim(), provider: trimmed(provider), reference: trimmed(reference),
            start_local: minutes(start), start_tz: startTz.value.trim(),
            end_local: endLocal, end_tz: endLocal ? endTz.value.trim() : null,
            start_place: startPlace.read(), end_place: endPlace.read(), notes: notes.value.trim() || null,
            details: details.read(),
        };
    };
    const before = read();
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

    // Only what changed, so an edit made elsewhere isn't undone. The end time
    // and its zone go together; details go with a type change.
    function changes() {
        const now = read();
        const out = Object.fromEntries(Object.entries(now).filter(([key, value]) => !same(value, before[key])));
        if ('end_local' in out || 'end_tz' in out) Object.assign(out, { end_local: now.end_local, end_tz: now.end_tz });
        if ('type' in out) out.details = now.details;
        return out;
    }

    function problem() {
        if (!title.value.trim()) return [title, 'Type a title first.'];
        if (start.validity.badInput || !start.value) return [start, 'Choose when it starts.'];
        if (!startTz.value.trim()) return [startTz, 'Choose the time zone it starts in, like Europe/London.'];
        if (end.validity.badInput) return [end, "That end time isn't complete."];
        if (end.value && !endTz.value.trim()) return [endTz, 'Choose the time zone it ends in.'];
        return null;
    }

    let sending = null;
    function setBusy(busy) {
        form.inert = save.disabled = remove.disabled = cancel.disabled = busy;
    }

    async function send(request, onDone) {
        const focused = document.activeElement;
        message.textContent = '';
        setBusy(true);
        let result;
        try {
            result = await request();
        } catch (err) {
            setBusy(false);
            if (document.activeElement === document.body) focused?.focus();
            showError(message, err, 'booking');
            return;
        }
        onDone(result);
    }

    // Looks right: clears one field's flags without changing its value; the
    // booking the page holds is updated too, so a re-render doesn't bring it back
    async function looksRight(fieldKey) {
        message.textContent = '';
        try {
            const saved = await tripsApi('PATCH', `/bookings/${booking.id}`, { clear_flags: [fieldKey] });
            booking.review_flags = saved.review_flags;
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
        sending = send(submit, onSaved);
    });
    cancel.addEventListener('click', onCancel);
    remove.addEventListener('click', () => {
        if (confirm(`Delete "${booking.title}"? This can't be undone.`)) {
            sending = send(() => tripsApi('DELETE', `/bookings/${booking.id}`), onDeleted);
        }
    });

    // Accepting a draft: look up its addresses that have no map point first,
    // and show what was found so it can be checked before saving
    async function findMissingPoints() {
        setBusy(true);
        status.textContent = 'Looking up addresses on the map…';
        const found = [];
        try {
            for (const place of [startPlace, endPlace]) {
                const match = await place.findMissingPoint();
                if (match) found.push(match.address);
            }
            status.textContent = found.length
                ? `Found on the map: ${found.join('; ')}. Check the points, then save.`
                : '';
        } catch (err) {
            console.warn(`[trips] Draft address lookup failed — ${err.message}`);
            status.textContent = "Couldn't look up the addresses on the map. You can still accept it, or try Find on map.";
        } finally {
            setBusy(false);
        }
    }
    if (mode === 'accept') sending = findMissingPoints();

    return {
        root,
        bookingId: booking?.id ?? null,
        isDirty: () => (mode === 'add' ? !same(read(), before) : Object.keys(changes()).length > 0),
        settled: () => sending,
        focus: () => (booking ? title : type).focus(),
    };
}
