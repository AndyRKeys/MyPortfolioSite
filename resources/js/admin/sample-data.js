import { authFetch } from './auth.js';
import { createMessenger } from '../utils/messenger.js';

// ── Sample data on the dev Deploy page (#616) ────────────────────────────────
// Add / Remove the dev sample data (backend/scripts/seed-data.js) through
// /api/dev/seed. The section stays hidden unless GET /dev/seed answers: the
// routes are 404 everywhere but dev. Every count and title from the server is
// written with textContent, never as HTML.

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// "18 posts, 8 travel memories, 14 tasks, 6 notes, 6 snippets, 6 bookmarks, 4 routines
// and 2 trips with 11 bookings" (zero counts left out)
function describeCounts(c) {
    const parts = [
        c.blog        && plural(c.blog, 'post'),
        c.travel      && plural(c.travel, 'travel memory', 'travel memories'),
        c.other_posts && plural(c.other_posts, 'other post'),
        c.tasks       && plural(c.tasks, 'task'),
        c.notes       && plural(c.notes, 'note'),
        c.snippets    && plural(c.snippets, 'snippet'),
        c.bookmarks   && plural(c.bookmarks, 'bookmark'),
        c.routines    && plural(c.routines, 'routine'),
        c.trips       && `${plural(c.trips, 'trip')}${c.trip_bookings ? ` with ${plural(c.trip_bookings, 'booking')}` : ''}`,
    ].filter(Boolean);
    if (!parts.length) return 'nothing';
    return parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
}

const TYPE_LABEL = { blog: 'Post', travel: 'Travel memory', task: 'Task', note: 'Note', snippet: 'Snippet', bookmark: 'Bookmark', routine: 'Routine', trip: 'Trip' };

async function readJson(res) {
    return res.json().catch(() => ({}));
}

export function initSampleData() {
    const section   = document.getElementById('sample-data-section');
    const countsEl  = document.getElementById('sample-data-counts');
    const addBtn    = document.getElementById('sample-add-btn');
    const removeBtn = document.getElementById('sample-remove-btn');
    const olderBox  = document.getElementById('sample-older');
    const olderText = document.getElementById('sample-older-text');
    const olderShow = document.getElementById('sample-older-show-btn');
    const olderList = document.getElementById('sample-older-list');
    const olderDel  = document.getElementById('sample-older-remove-btn');
    if (!section) return;

    const setMessage = createMessenger('sample-data-message');
    let sampleCounts = null;
    let olderItems   = [];

    function setBusy(busy) {
        [addBtn, olderShow, olderDel].forEach(btn => { btn.disabled = busy; });
        removeBtn.disabled = busy || !sampleCounts?.total;
        section.setAttribute('aria-busy', String(busy));
    }

    function hideOlderList() {
        olderItems = [];
        olderList.replaceChildren();
        olderList.classList.add('hidden');
        olderDel.classList.add('hidden');
        olderShow.classList.remove('hidden');
    }

    function render({ sample, older_copies: older }) {
        sampleCounts = sample;
        countsEl.textContent = sample.total
            ? `Sample data here now: ${describeCounts(sample)}.`
            : 'No sample data here now.';
        removeBtn.disabled = !sample.total;
        const n = older?.total || 0;
        olderBox.classList.toggle('hidden', n === 0);
        olderText.textContent = n
            ? `${plural(n, 'older copy', 'older copies')} with sample titles, from seeding before sample data was marked. Remove can't tell them from your own items, so check the list before removing them.`
            : '';
        if (!n) hideOlderList();
    }

    // Returns false if the section isn't available here (prod: 404)
    async function load() {
        try {
            const res = await authFetch('/dev/seed');
            if (res.status === 404) {
                await res.text().catch(() => '');   // read it, so the request finishes
                return false;
            }
            if (!res.ok) throw new Error((await readJson(res)).error || `HTTP ${res.status}`);
            render(await res.json());
            return true;
        } catch (e) {
            countsEl.textContent = '';
            setMessage(`Could not load the sample data counts: ${e.message}`, true);
            return true;
        }
    }

    addBtn.addEventListener('click', async () => {
        setBusy(true);
        setMessage('Adding sample data…', false, true);
        try {
            const res  = await authFetch('/dev/seed', { method: 'POST' });
            const data = await readJson(res);
            if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
            const what = `Added ${data.added}, ${data.skipped} already there`;
            if (data.check === 'ok') {
                setMessage(`${what}.`);
            } else {
                const first = data.problems?.[0] ? ` First problem: ${data.problems[0]}` : '';
                setMessage(`${what}, but ${plural((data.problems || []).length, 'problem')} — see the backend log ([dev-seed]).${first}`, true);
            }
        } catch (e) {
            setMessage(`Could not add sample data: ${e.message}`, true);
        }
        setBusy(false);
        await load();
    });

    removeBtn.addEventListener('click', async () => {
        if (!sampleCounts?.total) return;
        if (!confirm(`Remove ${describeCounts(sampleCounts)}?\n\nOnly sample data is removed; your own items stay.`)) return;
        setBusy(true);
        setMessage('Removing sample data…', false, true);
        try {
            const res  = await authFetch('/dev/seed', { method: 'DELETE' });
            const data = await readJson(res);
            if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
            const tags = data.removed.tags ? ` and ${plural(data.removed.tags, 'unused sample tag')}` : '';
            setMessage(`Removed ${describeCounts(data.removed)}${tags}.`);
        } catch (e) {
            setMessage(`Could not remove sample data: ${e.message}`, true);
        }
        setBusy(false);
        await load();
    });

    olderShow.addEventListener('click', async () => {
        setBusy(true);
        try {
            const res  = await authFetch('/dev/seed/older-copies');
            const data = await readJson(res);
            if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
            olderItems = data.items || [];
            olderList.replaceChildren(...olderItems.map(item => {
                const li = document.createElement('li');
                li.textContent = `${TYPE_LABEL[item.type] || item.type}: ${item.title}${item.slug ? ` (${item.slug})` : ''}`;
                return li;
            }));
            olderList.classList.toggle('hidden', olderItems.length === 0);
            olderDel.textContent = `Remove these ${plural(olderItems.length, 'older copy', 'older copies')}`;
            olderDel.classList.toggle('hidden', olderItems.length === 0);
            olderShow.classList.add('hidden');
            if (olderItems.length) olderDel.focus();
            else setMessage('No older copies left.', false, true);
        } catch (e) {
            setMessage(`Could not list the older copies: ${e.message}`, true);
        }
        setBusy(false);
    });

    olderDel.addEventListener('click', async () => {
        if (!olderItems.length) return;
        if (!confirm(`Remove the ${plural(olderItems.length, 'older copy', 'older copies')} listed?\n\nOnly the items in the list are removed, and only if they still have a sample title.`)) return;
        setBusy(true);
        try {
            const items = olderItems.map(({ type, id }) => ({ type, id }));
            const res   = await authFetch('/dev/seed/older-copies', { method: 'DELETE', body: JSON.stringify({ items }) });
            const data  = await readJson(res);
            if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
            const kept = data.ignored ? ` ${plural(data.ignored, 'item')} had changed and ${data.ignored === 1 ? 'was' : 'were'} kept.` : '';
            setMessage(`Removed ${plural(data.removed.total, 'older copy', 'older copies')}.${kept}`);
            hideOlderList();
        } catch (e) {
            setMessage(`Could not remove the older copies: ${e.message}`, true);
        }
        setBusy(false);
        await load();
    });

    load().then(available => {
        if (available) section.classList.remove('hidden');
    });
}
