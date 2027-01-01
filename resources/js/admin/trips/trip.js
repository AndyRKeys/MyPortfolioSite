// One trip (#731): its dates and note, the timeline of confirmed bookings, the
// map, and its drafts to check and accept. ?id=<trip id>
import { el } from '../../utils/dom.js';
import { tripsApi, showError } from './api.js';
import { buildBookingEditor } from './booking-editor.js';
import { dateRangeText, deleteTripQuestion, shiftedText } from './format.js';
import { buildTripFields } from './list.js';
import { createTripMap } from './map.js';
import { buildBookingRow, buildDraftSummary, buildTimeline } from './timeline.js';

const byId = id => document.getElementById(id);
const TRIPS_URL = '/admin/trips.html';

export function initTrip() {
    const id = new URLSearchParams(location.search).get('id');
    const alertBox = byId('trip-alert');
    const status = byId('trip-status');
    const nameBox = byId('trip-name');
    const datesBox = byId('trip-dates');
    const noteBox = byId('trip-note');
    const editButton = byId('trip-edit');
    const editArea = byId('trip-edit-area');
    const addButton = byId('add-booking');
    const newArea = byId('new-booking-area');
    const timeline = byId('trip-timeline');
    const draftSection = byId('trip-draft-section');
    const draftList = byId('trip-draft-list');
    const map = createTripMap(byId('trip-map'));

    let trip = null;
    let bookings = [];
    let editor = null;   // the one open booking form: { root, bookingId, isDirty, settled, focus }

    function clearMessages() {
        alertBox.textContent = '';
        status.textContent = '';
    }

    if (!id) {
        nameBox.textContent = 'No trip chosen';
        addButton.hidden = editButton.hidden = true;
        timeline.replaceChildren(el('p', { className: 'task-empty' }));
        timeline.firstChild.append('Choose one on the ', el('a', { href: TRIPS_URL, textContent: 'Trips page' }), '.');
        return;
    }

    // ── Showing the trip

    const confirmed = () => bookings.filter(b => b.status === 'confirmed');
    const drafts = () => bookings.filter(b => b.status === 'draft');

    // item: the part of the booking the timeline is drawing (a stay night, a segment row)
    function rowFor(booking, prevZone, item) {
        if (editor?.bookingId === booking.id) return editor.root;
        return buildBookingRow(booking, { prevZone, onEdit: (b, at) => open(b, 'edit', at), item });
    }

    function buildDraftRow(draft) {
        if (editor?.bookingId === draft.id) return editor.root;
        const row = el('li', { className: 'trip-draft' });
        const actions = el('div', { className: 'trip-draft-actions' });
        const check = el('button', { type: 'button', className: 'btn-primary', textContent: 'Check and accept' });
        const remove = el('button', { type: 'button', className: 'btn-danger', textContent: 'Delete' });
        check.setAttribute('aria-label', `Check and accept ${draft.title}`);
        remove.setAttribute('aria-label', `Delete ${draft.title}`);
        check.addEventListener('click', () => open(draft, 'accept'));
        remove.addEventListener('click', () => deleteDraft(draft, remove));
        actions.append(check, remove);
        row.append(buildDraftSummary(draft), actions);
        return row;
    }

    function render() {
        document.title = `${trip.name} | Trips | Admin | AK Portfolio`;
        nameBox.textContent = trip.name;
        datesBox.textContent = dateRangeText(trip.start_date, trip.end_date);
        noteBox.textContent = trip.note || '';
        noteBox.hidden = !trip.note;

        const shown = confirmed();
        const nodes = buildTimeline(shown, rowFor);
        // An open form stays open even if its booking has gone from the timeline
        if (editor?.bookingId && !bookings.some(b => b.id === editor.bookingId)) {
            const kept = el('ul', { className: 'trip-day' });
            kept.append(editor.root);
            nodes.unshift(kept);
        }
        if (!shown.length) nodes.push(el('p', { className: 'task-empty', textContent: 'No bookings yet. Add the first one above.' }));
        timeline.replaceChildren(...nodes);
        map.show(shown);

        draftSection.hidden = !drafts().length;
        draftList.replaceChildren(...drafts().map(buildDraftRow));
    }

    function showLoadError(err) {
        const box = el('div', { className: 'form-error', role: 'alert' });
        const reason = el('span');
        const again = el('button', { type: 'button', className: 'btn-secondary', textContent: 'Try again' });
        again.addEventListener('click', load);
        box.append("Couldn't load this trip. ", reason, again);
        timeline.replaceChildren(box);
        showError(reason, err, 'trip');
        if (err.status === 404) {
            nameBox.textContent = 'Trip not found';
            addButton.hidden = editButton.hidden = true;
        }
    }

    async function load() {
        try {
            ({ trip, bookings } = await tripsApi('GET', `/${encodeURIComponent(id)}`));
            render();
            return true;
        } catch (err) {
            showLoadError(err);
            return false;
        }
    }

    // ── Booking forms

    function mayClose() {
        return !editor?.isDirty() || confirm('Discard your unsaved changes?');
    }

    function close() {
        editor = null;
        newArea.replaceChildren();
        addButton.hidden = false;
    }

    async function finish(text) {
        close();
        await load();
        status.textContent = text;
    }

    // at: the segment id (or 'days') the form opens at
    async function open(booking, mode, at = null) {
        await editor?.settled();
        if (!mayClose()) return;
        clearMessages();
        close();
        editor = buildBookingEditor(booking, {
            tripId: trip.id,
            mode,
            at,
            onSaved: (saved, { shifted } = {}) => (shifted ? reopenShifted(saved, mode, shifted)
                : finish(mode === 'accept' ? `Accepted "${saved.title}".` : `Saved "${saved.title}".`)),
            onDeleted: () => finish(`Deleted "${booking.title}".`),
            onCancel: () => { close(); render(); },
        });
        render();
        editor.focus();
    }

    // After Shift dates the form opens again on the fresh booking, in the same
    // mode, so a draft can still be checked and accepted straight away
    async function reopenShifted(saved, mode, days) {
        close();
        if (await load()) {
            const fresh = bookings.find(b => b.id === saved.id);
            if (fresh) await open(fresh, mode);
        }
        status.textContent = shiftedText(saved.title, days);
    }

    addButton.addEventListener('click', async () => {
        if (!trip) return;   // still loading
        await editor?.settled();
        if (!mayClose()) return;
        clearMessages();
        close();
        editor = buildBookingEditor(null, {
            tripId: trip.id,
            onSaved: saved => finish(`Added "${saved.title}".`),
            onCancel: () => { close(); render(); },
        });
        newArea.append(editor.root);
        addButton.hidden = true;
        render();
        editor.focus();
    });

    async function deleteDraft(draft, button) {
        if (!confirm(`Delete "${draft.title}"? This can't be undone.`)) return;
        clearMessages();
        button.disabled = true;
        try {
            await tripsApi('DELETE', `/bookings/${draft.id}`);
            await finish(`Deleted "${draft.title}".`);
        } catch (err) {
            button.disabled = false;
            showError(alertBox, err, 'booking');
        }
    }

    // ── Editing and deleting the trip

    editButton.addEventListener('click', () => {
        if (!trip || !editArea.hidden) return;
        clearMessages();
        const fields = buildTripFields(trip);
        const form = el('form', { className: 'trip-edit-form', novalidate: '' });
        form.setAttribute('aria-label', `Edit ${trip.name}`);
        const message = el('p', { className: 'form-error', role: 'alert' });
        const save = el('button', { type: 'submit', className: 'btn-primary', textContent: 'Save trip' });
        const cancel = el('button', { type: 'button', className: 'btn-secondary', textContent: 'Cancel' });
        const remove = el('button', { type: 'button', className: 'btn-danger btn-delete', textContent: 'Delete trip' });
        const actions = el('div', { className: 'task-actions' });
        actions.append(save, cancel, remove);
        form.append(fields.root, message, actions);
        editArea.replaceChildren(form);
        editArea.hidden = false;
        editButton.hidden = true;
        fields.focus();

        const closeEdit = () => {
            editArea.hidden = true;
            editArea.replaceChildren();
            editButton.hidden = false;
        };
        const setBusy = busy => { form.inert = save.disabled = cancel.disabled = remove.disabled = busy; };

        form.addEventListener('submit', async (event) => {
            event.preventDefault();
            if (save.disabled) return;
            const found = fields.problem();
            if (found) { message.textContent = found[1]; found[0].focus(); return; }
            message.textContent = '';
            setBusy(true);
            try {
                await tripsApi('PATCH', `/${trip.id}`, fields.read());
                closeEdit();
                await load();
                status.textContent = 'Trip saved.';
            } catch (err) {
                setBusy(false);
                showError(message, err, 'trip');
            }
        });
        cancel.addEventListener('click', closeEdit);
        remove.addEventListener('click', async () => {
            if (!confirm(deleteTripQuestion(trip))) return;
            message.textContent = '';
            setBusy(true);
            try {
                await tripsApi('DELETE', `/${trip.id}`);
                location.assign(TRIPS_URL);
            } catch (err) {
                setBusy(false);
                showError(message, err, 'trip');
            }
        });
    });

    load();
}
