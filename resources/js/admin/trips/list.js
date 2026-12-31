// The Trips page (#731): drafts waiting to be checked, then the trips, and the
// form for a new trip. Also the dashboard card's counts.
import { el } from '../../utils/dom.js';
import { todayIso } from '../auth.js';
import { tripsApi, showError } from './api.js';
import { buildBookingEditor } from './booking-editor.js';
import { bookingLastDate } from './days.js';
import { bookingCountText, dateRangeText, isUpcoming, shiftedText, tripCountText } from './format.js';
import { buildDraftSummary } from './timeline.js';

const byId = id => document.getElementById(id);

export const tripUrl = id => `/admin/trip.html?id=${encodeURIComponent(id)}`;

function field(text, input, className = '') {
    const label = el('label', { className, textContent: text });
    label.append(input);
    return label;
}

// ── Trip fields, shared with the trip page's Edit form

export function buildTripFields(trip = {}) {
    const name = el('input', { type: 'text', maxlength: '200', autocomplete: 'off' });
    const start = el('input', { type: 'date', min: '2000-01-01', max: '2099-12-31' });
    const end = el('input', { type: 'date', min: '2000-01-01', max: '2099-12-31' });
    const note = el('textarea', { rows: '3', maxlength: '10000' });
    const root = el('div', { className: 'task-fields' });
    root.append(field('Name', name, 'full'), field('Starts', start), field('Ends', end), field('Note (optional)', note, 'full'));
    // The end follows the start until it is set by hand
    start.addEventListener('change', () => { if (!end.value || end.value < start.value) end.value = start.value; });

    const fill = (t) => {
        name.value = t.name || '';
        start.value = t.start_date || '';
        end.value = t.end_date || '';
        note.value = t.note || '';
    };
    fill(trip);
    const read = () => ({ name: name.value.trim(), start_date: start.value, end_date: end.value, note: note.value.trim() || null });
    return {
        root,
        fill,
        read,
        focus: () => name.focus(),
        // [input, message] for the first thing to fix, or null
        problem() {
            if (!name.value.trim()) return [name, 'Type a name for the trip.'];
            if (start.validity.badInput || !start.value) return [start, 'Choose the date the trip starts.'];
            if (end.validity.badInput || !end.value) return [end, 'Choose the date the trip ends.'];
            if (end.value < start.value) return [end, "The end date can't be before the start date."];
            return null;
        },
    };
}

// ── Dashboard card

// "2 upcoming · 1 to check"; the box keeps its description if the trips can't be loaded
export async function showTripCounts(box) {
    if (!box) return;
    try {
        const { trips, drafts } = await tripsApi('GET', '');
        box.textContent = tripCountText(trips, drafts, todayIso());
    } catch (err) {
        console.warn('[trips] Could not load counts:', err.message);
    }
}

// ── The page

// Returns { reload } so the Forwarded emails section can refresh the drafts after a check
export function initTripsList() {
    const alertBox = byId('trips-alert');
    const status = byId('trips-status');
    const list = byId('trip-list');
    const draftSection = byId('trip-drafts');
    const draftList = byId('draft-list');
    const newForm = byId('new-trip');
    const newMore = byId('new-trip-more');
    const newNote = byId('new-trip-for-draft');
    const newButton = newForm.querySelector('button[type=submit]');
    const fields = buildTripFields();
    byId('new-trip-fields').append(fields.root);

    let trips = [];
    let forDraft = null;   // "New trip from this": the draft that joins the new trip
    let drafts = [];
    let editor = null;     // Check: the one open form for an unfiled draft

    function clearMessages() {
        alertBox.textContent = '';
        status.textContent = '';
    }

    // ── Drafts

    function tripChooser(draft) {
        const select = el('select', { className: 'trip-chooser' });
        select.setAttribute('aria-label', `${draft.trip_id ? 'Move' : 'Add'} ${draft.title} to a trip`);
        select.append(el('option', { value: '', textContent: draft.trip_id ? 'Move to trip ▾' : 'Add to trip ▾' }));
        trips.filter(t => t.id !== draft.trip_id)
            .forEach(t => select.append(el('option', { value: t.id, textContent: `${t.name} (${dateRangeText(t.start_date, t.end_date)})` })));
        select.addEventListener('change', async () => {
            if (!select.value) return;
            clearMessages();
            select.disabled = true;
            try {
                await tripsApi('PATCH', `/bookings/${draft.id}`, { trip_id: select.value });
                status.textContent = `Added "${draft.title}" to the trip. Open it to check and accept.`;
                await load();
            } catch (err) {
                select.disabled = false;
                select.value = '';
                showError(alertBox, err, 'booking');
            }
        });
        return select;
    }

    async function startTripFrom(draft) {
        // A Check form with unsaved edits asks first, so they're never dropped silently
        await editor?.settled();
        const dirty = Boolean(editor?.isDirty());
        if (!mayCloseEditor()) return;
        if (dirty) { editor = null; render(); }   // the discarded edits go with their form
        clearMessages();
        forDraft = draft;
        // The new trip spans the draft's segments (#768)
        fields.fill({ name: draft.title, start_date: draft.start_date, end_date: bookingLastDate(draft) });
        newNote.textContent = `"${draft.title}" will be added to the new trip.`;
        newMore.open = true;
        newForm.scrollIntoView({ block: 'start' });
        fields.focus();
    }

    async function deleteDraft(draft, button) {
        if (!confirm(`Delete "${draft.title}"? This can't be undone.`)) return;
        clearMessages();
        button.disabled = true;
        try {
            await tripsApi('DELETE', `/bookings/${draft.id}`);
            status.textContent = `Deleted "${draft.title}".`;
            await load();
        } catch (err) {
            button.disabled = false;
            showError(alertBox, err, 'booking');
        }
    }

    // ── Check: an unfiled draft in the booking form, to see and fix what was
    // read from the email. Saved as a draft with no trip; accepting needs a
    // trip. Mode 'check' never looks an address up on the map by itself.

    function mayCloseEditor() {
        return !editor?.isDirty() || confirm('Discard your unsaved changes?');
    }

    async function finishCheck(text) {
        editor = null;
        await load();
        status.textContent = text;
    }

    // After Shift dates the Check form opens again on the fresh draft
    async function reopenShifted(saved, days) {
        editor = null;
        const fresh = (await load()) ? drafts.find(d => d.id === saved.id && !d.trip_id) : null;
        if (fresh) await openCheck(fresh);
        status.textContent = shiftedText(saved.title, days);
    }

    async function openCheck(draft) {
        await editor?.settled();
        if (!mayCloseEditor()) return;
        clearMessages();
        editor = buildBookingEditor(draft, {
            mode: 'check',
            onSaved: (saved, { shifted } = {}) => (shifted ? reopenShifted(saved, shifted)
                : finishCheck(`Saved "${saved.title}". Add it to a trip to accept it.`)),
            onDeleted: () => finishCheck(`Deleted "${draft.title}".`),
            onCancel: () => { editor = null; render(); },
        });
        render();
        editor.focus();
    }

    function buildDraftRow(draft) {
        if (editor?.bookingId === draft.id) return editor.root;
        const row = el('li', { className: 'trip-draft' });
        row.append(buildDraftSummary(draft));
        if (draft.trip_id) {
            const on = el('p', { className: 'trip-draft-on' });
            on.append('On ', el('a', { href: tripUrl(draft.trip_id), textContent: draft.trip_name || 'a trip' }), ': open the trip to check and accept it.');
            row.append(on);
        }
        const actions = el('div', { className: 'trip-draft-actions' });
        if (!draft.trip_id) {
            const check = el('button', { type: 'button', className: 'btn-primary trip-draft-check', textContent: 'Check' });
            check.setAttribute('aria-label', `Check ${draft.title}`);
            check.addEventListener('click', () => openCheck(draft));
            actions.append(check);
        }
        const fromThis = el('button', { type: 'button', className: 'btn-secondary', textContent: 'New trip from this' });
        const remove = el('button', { type: 'button', className: 'btn-danger', textContent: 'Delete' });
        fromThis.addEventListener('click', () => startTripFrom(draft));
        remove.addEventListener('click', () => deleteDraft(draft, remove));
        remove.setAttribute('aria-label', `Delete ${draft.title}`);
        actions.append(tripChooser(draft), fromThis, remove);
        row.append(actions);
        return row;
    }

    // ── Trips

    function buildTripRow(trip) {
        const row = el('li', { className: 'trip-row' });
        row.append(el('a', { className: 'trip-row-name', href: tripUrl(trip.id), textContent: trip.name }),
            el('span', { className: 'trip-row-meta', textContent: `${dateRangeText(trip.start_date, trip.end_date)} · ${bookingCountText(trip)}` }));
        return row;
    }

    function render() {
        // A form whose draft has gone (accepted or deleted elsewhere) is dropped
        if (editor && !drafts.some(d => d.id === editor.bookingId)) editor = null;
        draftSection.hidden = !drafts.length;
        draftList.replaceChildren(...drafts.map(buildDraftRow));
        const today = todayIso();
        const groups = [
            ['Now and upcoming', trips.filter(t => isUpcoming(t, today))],
            ['Past', trips.filter(t => !isUpcoming(t, today))],
        ].filter(([, shown]) => shown.length);
        const nodes = groups.flatMap(([heading, shown]) => {
            const ul = el('ul', { className: 'trip-list' });
            ul.append(...shown.map(buildTripRow));
            return [el('h3', { className: 'task-group', textContent: heading }), ul];
        });
        if (!nodes.length) nodes.push(el('p', { className: 'task-empty', textContent: 'No trips yet. Add your first one above.' }));
        list.replaceChildren(...nodes);
    }

    async function load() {
        try {
            const data = await tripsApi('GET', '');
            trips = data.trips;
            drafts = data.drafts;
            render();
            return true;
        } catch (err) {
            const box = el('div', { className: 'form-error', role: 'alert' });
            const reason = el('span');
            const again = el('button', { type: 'button', className: 'btn-secondary', textContent: 'Try again' });
            again.addEventListener('click', load);
            box.append("Couldn't load your trips. ", reason, again);
            list.replaceChildren(box);
            showError(reason, err, 'trip');
            return false;
        }
    }

    // ── New trip

    newForm.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (newButton.disabled) return;
        clearMessages();
        const found = fields.problem();
        if (found) { newMore.open = true; alertBox.textContent = found[1]; found[0].focus(); return; }
        newButton.disabled = true;
        let trip = null;
        try {
            trip = await tripsApi('POST', '', fields.read());
            if (forDraft) await tripsApi('PATCH', `/bookings/${forDraft.id}`, { trip_id: trip.id });
            location.assign(tripUrl(trip.id));
        } catch (err) {
            newButton.disabled = false;
            // The trip was made but the draft couldn't join it: say so, and show both
            if (trip) {
                forDraft = null;
                newNote.textContent = '';
                fields.fill({});
                alertBox.textContent = `The trip "${trip.name}" was added, but the booking couldn't be added to it. `;
                showError(alertBox.appendChild(el('span')), err, 'booking');
                load();
                return;
            }
            showError(alertBox, err, 'trip');
        }
    });
    newForm.addEventListener('reset', () => { forDraft = null; newNote.textContent = ''; fields.fill({}); });

    load();
    return { reload: load };
}
