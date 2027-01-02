// The Trips page (#731): drafts waiting to be checked, then the trips (#759:
// the current or next trip as a hero, the rest to come as cards, past trips
// folded), and the form for a new trip. Also the dashboard card's counts.
import { el } from '../../utils/dom.js';
import { todayIso } from '../auth.js';
import { tripsApi, showError } from './api.js';
import { buildBookingEditor } from './booking-editor.js';
import { bookingLastDate } from './days.js';
import {
    bookingCountText, browserZone, dateRangeText, shiftedText, tripCountText, typeCountParts, typeGroup, typeInfo,
} from './format.js';
import { listGroups, listNeedsRefresh, listNext, listShape, statusText, todayIn, tripDay, tripDayText, tripStatus } from './plan.js';
import { buildDraftSummary } from './timeline.js';

const byId = id => document.getElementById(id);
const text = (tag, className, value) => el(tag, { className, textContent: value });

// The countdowns are redrawn this often, and when the page is shown again
const REFRESH_MS = 60 * 1000;
// The list is fetched again at most this often (a shown next segment passed)
const REFETCH_GAP_MS = 50 * 1000;
// While only a long span under way is shown, the list is asked again this often
const LONG_SPAN_REFETCH_GAP_MS = 15 * 60 * 1000;
// Shown again after this long hidden, the list is fetched afresh
const REFETCH_AFTER_HIDDEN_MS = 5 * 60 * 1000;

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

// ── Trip cards (#759). Every trip's text goes in by textContent.

// The trip's name, the card's one link; CSS stretches it over the card
const tripLink = (trip, className) => el('a', { className, href: tripUrl(trip.id), textContent: trip.name });

// The next segment box: its when, type label, time (or All day), title and
// place; or "Nothing booked yet" / "Nothing else booked". Never a reference.
// `updaters` collects what the clock changes in place: the when text
function buildNextBox(trip, now, zone, className, updaters) {
    const next = listNext(trip, now, zone);
    const box = el('div', { className });
    if (next.empty) {
        box.append(text('p', 'trips-next-empty', next.empty));
        return box;
    }
    const head = el('p', { className: 'trips-next-head' });
    const when = text('span', 'trips-next-when', next.when);
    head.append(text('span', `trip-type-badge is-${typeGroup(next.kind)}`, typeInfo(next.kind).label), when);
    updaters.push((at, zoneNow) => { when.textContent = listNext(trip, at, zoneNow).when; });
    const line = el('p', { className: 'trips-next-line' });
    line.append(text('span', 'trips-next-time', next.time), ' ', text('span', 'trips-next-title', next.title));
    box.append(head, line);
    if (next.place) box.append(text('p', 'trips-next-place', next.place));
    return box;
}

// The hero: name, Day N of M (or In N days) with a progress bar while under
// way, the next segment, and "Open trip →"
function fillHero(hero, trip, now, zone, today, updaters) {
    const day = tripDay(trip, today);
    const top = el('div', { className: 'trips-hero-top' });
    const dayText = text('span', 'trips-hero-day', tripDayText(trip, today));
    top.append(tripLink(trip, 'trips-hero-name'), dayText);
    const parts = [top];
    let bar = null;
    if (day.kind === 'during') {
        bar = el('progress', { className: 'trips-hero-progress', max: String(day.m), value: String(day.n) });
        bar.setAttribute('aria-label', `Day ${day.n} of ${day.m}`);
        parts.push(bar);
    }
    // While the shape holds, the trip stays under way (or still to come): only N moves
    updaters.push((at, zoneNow, todayNow) => {
        dayText.textContent = tripDayText(trip, todayNow);
        const d = tripDay(trip, todayNow);
        if (bar && d.kind === 'during') {
            bar.value = d.n;
            bar.setAttribute('aria-label', `Day ${d.n} of ${d.m}`);
        }
    });
    const more = text('span', 'trips-hero-open', 'Open trip →');
    more.setAttribute('aria-hidden', 'true');   // the name is the link
    parts.push(buildNextBox(trip, now, zone, 'trips-hero-next', updaters), more);
    hero.replaceChildren(...parts);
}

// A card: name and status pill, dates, counts by type, drafts to check, the next segment
function buildTripCard(trip, now, zone, today, updaters) {
    const status = tripStatus(trip, today);
    const card = el('li', { className: `trip-card is-${status}` });
    const top = el('div', { className: 'trip-card-top' });
    top.append(tripLink(trip, 'trip-card-name'), text('span', `trip-status is-${status}`, statusText(status)));
    card.append(top, text('p', 'trip-card-dates', dateRangeText(trip.start_date, trip.end_date)));
    const counts = typeCountParts(trip.type_counts);
    if (counts.length) {
        const list = el('ul', { className: 'trip-card-counts' });
        list.setAttribute('aria-label', 'Bookings by type');
        list.append(...counts.map(({ type, text: words }) => {
            const item = el('li');
            item.append(el('span', { className: `trip-dot is-${typeGroup(type)}`, 'aria-hidden': 'true' }), words);
            return item;
        }));
        card.append(list);
    }
    if (trip.draft_count) card.append(text('p', 'trip-card-drafts', `${trip.draft_count} to check`));
    card.append(buildNextBox(trip, now, zone, 'trip-card-next', updaters));
    return card;
}

// A past trip: its name and "14–18 Oct 2026 · 5 bookings"
function buildPastRow(trip) {
    const row = el('li', { className: 'trips-past-row' });
    row.append(tripLink(trip, 'trips-past-name'),
        text('span', 'trips-past-meta', `${dateRangeText(trip.start_date, trip.end_date)} · ${bookingCountText(trip)}`));
    return row;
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
    const message = byId('trips-message');
    const nowSection = byId('trips-now');
    const nowHeading = byId('trips-now-heading');
    const hero = byId('trips-hero');
    const comingSection = byId('trips-coming');
    const grid = byId('trips-grid');
    const past = byId('trips-past');
    const pastSummary = byId('trips-past-summary');
    const pastList = byId('trips-past-list');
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

    let shape = null;      // listShape of what is drawn
    let updaters = [];     // what the clock updates in place

    // The clock: while the layout is the same, only the countdowns and the
    // hero's day move, in place, so focus stays put; else a full redraw. Once a
    // shown next segment has passed, the list is fetched again (the server
    // would now pick another); a long span under way, every 15 min. Never
    // while the tab is hidden: coming back after 5 min fetches anyway.
    function tickTrips() {
        if (!trips.length) return;
        const now = new Date();
        const reason = document.visibilityState === 'hidden' ? null : listNeedsRefresh(trips, now);
        if (reason) refetchTrips(reason === 'passed' ? REFETCH_GAP_MS : LONG_SPAN_REFETCH_GAP_MS);
        const zone = browserZone();
        const today = todayIn(zone, now);
        if (listShape(listGroups(trips, today), today) !== shape) { redrawKeepingFocus(); return; }
        updaters.forEach(update => update(now, zone, today));
    }

    // A full redraw on the clock (a trip started or ended) puts focus back on
    // the same trip's link of the same kind, if it is still there
    function redrawKeepingFocus() {
        const active = document.activeElement;
        const was = active?.tagName === 'A' && byId('trip-list').contains(active)
            ? { href: active.getAttribute('href'), className: active.className } : null;
        renderTrips();
        if (!was) return;
        const again = [...byId('trip-list').querySelectorAll('a')]
            .find(a => a.getAttribute('href') === was.href && a.className === was.className);
        again?.focus({ preventScroll: true });
    }

    function renderTrips() {
        shape = null;
        updaters = [];
        if (!trips.length) {
            message.replaceChildren(text('p', 'task-empty', 'No trips yet. Add your first one above.'));
            nowSection.hidden = comingSection.hidden = past.hidden = true;
            return;
        }
        const now = new Date();
        const zone = browserZone();
        const today = todayIn(zone, now);
        const groups = listGroups(trips, today);
        shape = listShape(groups, today);
        message.replaceChildren(...(groups.hero || groups.coming.length ? []
            : [text('p', 'task-empty', 'No trips coming up. Add one above.')]));
        nowSection.hidden = !groups.hero;
        if (groups.hero) {
            nowHeading.textContent = tripStatus(groups.hero, today) === 'in-progress' ? 'Now' : 'Next trip';
            fillHero(hero, groups.hero, now, zone, today, updaters);
        }
        // One set of cards for both widths: the hero's card is marked, and CSS
        // hides it below 700px (the hero stands in) and the hero at 700px up
        comingSection.hidden = !groups.cards.length;
        comingSection.classList.toggle('has-only-hero', !groups.coming.length);
        grid.replaceChildren(...groups.cards.map((t) => {
            const card = buildTripCard(t, now, zone, today, updaters);
            card.classList.toggle('is-hero', t === groups.hero);
            return card;
        }));
        past.hidden = !groups.past.length;
        pastSummary.textContent = `Past trips (${groups.past.length})`;
        pastList.replaceChildren(...groups.past.map(buildPastRow));
    }

    // Fetch the list again in the background. A failure keeps the cards on
    // show (no error box over good ones); the drafts are redrawn only with no
    // Check form open and nothing in them focused.
    let lastRefetch = 0;
    async function refetchTrips(gapMs = REFETCH_GAP_MS) {
        if (Date.now() - lastRefetch < gapMs) return;
        lastRefetch = Date.now();
        try {
            const data = await tripsApi('GET', '');
            trips = data.trips;
            if (!editor && !draftList.contains(document.activeElement)) {
                drafts = data.drafts;
                draftSection.hidden = !drafts.length;
                draftList.replaceChildren(...drafts.map(buildDraftRow));
            }
            redrawKeepingFocus();
        } catch (err) {
            console.warn(`[trips] trips-list-refresh — couldn't fetch the trips again (status ${err.status ?? 'unknown'})`);
        }
    }

    function render() {
        // A form whose draft has gone (accepted or deleted elsewhere) is dropped
        if (editor && !drafts.some(d => d.id === editor.bookingId)) editor = null;
        draftSection.hidden = !drafts.length;
        draftList.replaceChildren(...drafts.map(buildDraftRow));
        renderTrips();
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
            // Nothing stale stays on show, and the clock doesn't redraw it
            trips = [];
            nowSection.hidden = comingSection.hidden = past.hidden = true;
            message.replaceChildren(box);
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

    setInterval(tickTrips, REFRESH_MS);
    let hiddenAt = null;
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
        const away = hiddenAt === null ? 0 : Date.now() - hiddenAt;
        hiddenAt = null;
        if (away > REFETCH_AFTER_HIDDEN_MS && trips.length) refetchTrips();
        tickTrips();
    });

    load();
    return { reload: load };
}
