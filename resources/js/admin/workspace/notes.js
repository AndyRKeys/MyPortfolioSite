// The Notes page (#550)
import { el } from '../../utils/dom.js';
import { api, showError } from './api.js';
import { buildNoteEditor } from './note-editor.js';
import { formatDay } from './task-format.js';

const byId = id => document.getElementById(id);

const SEARCH_DELAY_MS = 300;
const SNIPPET_LENGTH = 120;

// Plenty for a snippet, and the clean-up below never runs over a whole long note
const SNIPPET_SOURCE_LENGTH = 2000;

// The start of a note as plain text, without the commonest Markdown marks
function snippet(md) {
    const text = (md || '').slice(0, SNIPPET_SOURCE_LENGTH)
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')            // links and images keep their text
        .replace(/^[ \t]*(#{1,6}|>|[-*+]|\d+\.)[ \t]+/gm, '')  // headings, quotes and list markers, one line at a time
        .replace(/\*\*|__|[*`~]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    return text.length > SNIPPET_LENGTH ? `${text.slice(0, SNIPPET_LENGTH).trimEnd()}…` : text;
}

export function initWorkspaceNotes() {
    const list = byId('note-list');
    const area = byId('note-editor-area');
    const status = byId('note-status');
    const alertBox = byId('note-alert');
    const search = byId('note-search');
    const tagFilter = byId('note-tag-filter');
    const newButton = byId('new-note');

    let notes = [];
    let shown = [];   // notes in the order their rows are on the page
    let existingTags = [];
    let filter = { q: '', tag: '' };
    let editor = null;
    let latestLoad = 0;
    let searchTimer = 0;

    function clearMessages() {
        status.textContent = '';
        alertBox.textContent = '';
    }

    // ── Showing the list

    function buildRow(note) {
        const row = el('li', { className: 'note-row' });
        if (editor?.noteId === note.id) row.setAttribute('aria-current', 'true');
        const title = el('button', { type: 'button', className: 'note-title', textContent: note.title });
        title.addEventListener('click', () => open(note));
        row.append(title);
        const text = snippet(note.body_md);
        if (text) row.append(el('p', { className: 'note-snippet', textContent: text }));
        const meta = el('div', { className: 'task-meta' });
        note.tags.forEach(tag => meta.append(el('span', { className: 'tag-chip', textContent: tag.name })));
        meta.append(el('span', { textContent: `Edited ${formatDay(note.updated_at)}` }));
        row.append(meta);
        return row;
    }

    // The API sends pinned notes first
    function render() {
        const pinned = notes.filter(n => n.pinned);
        const others = notes.filter(n => !n.pinned);
        shown = [...pinned, ...others];
        const nodes = [];
        function group(heading, groupNotes) {
            if (!groupNotes.length) return;
            if (heading) nodes.push(el('h3', { className: 'task-group', textContent: heading }));
            const items = el('ul', { className: 'task-list' });
            items.append(...groupNotes.map(buildRow));
            nodes.push(items);
        }
        group('Pinned', pinned);
        group(pinned.length ? 'Other notes' : '', others);
        if (!nodes.length) {
            nodes.push(el('p', {
                className: 'task-empty',
                textContent: filter.q || filter.tag ? 'No notes match.' : 'No notes yet. Write your first one.',
            }));
        }
        list.replaceChildren(...nodes);
    }

    function showLoadError(err) {
        const box = el('div', { className: 'form-error', role: 'alert' });
        const reason = el('span');
        const again = el('button', { type: 'button', className: 'btn-secondary', textContent: 'Try again' });
        again.addEventListener('click', load);
        box.append("Couldn't load your notes. ", reason, again);
        notes = shown = [];
        list.replaceChildren(box);
        showError(reason, err, 'note');
    }

    function showFilters() {
        tagFilter.replaceChildren(
            el('option', { value: '', textContent: 'All tags' }),
            ...existingTags.map(tag => el('option', { value: tag.id, textContent: tag.name })),
        );
        tagFilter.value = filter.tag;
    }

    // Returns true once the list is up to date. An answer to an older search is ignored.
    async function load() {
        const thisLoad = ++latestLoad;
        try {
            const tags = await api('GET', '/tags');
            const tag = tags.some(t => t.id === filter.tag) ? filter.tag : '';   // it may have been deleted
            const query = new URLSearchParams({ ...(filter.q && { q: filter.q }), ...(tag && { tag }) });
            const loaded = await api('GET', `/notes${query.toString() ? `?${query}` : ''}`);
            if (thisLoad !== latestLoad) return false;
            existingTags = tags;
            filter.tag = tag;
            notes = loaded;
            showFilters();
            render();
            return true;
        } catch (err) {
            if (thisLoad === latestLoad) showLoadError(err);
            return false;
        }
    }

    // ── Opening a note

    function setAddress(id) {
        history.replaceState(null, '', id ? `?note=${id}` : location.pathname);
    }

    function mayLeave() {
        return !editor?.isDirty() || confirm('Discard your unsaved changes?');
    }

    // Returns the id of the note that was open
    function closeEditor() {
        const id = editor?.noteId;
        editor = null;
        area.replaceChildren();
        setAddress(null);
        render();
        return id;
    }

    function focusNote(id) {
        const index = shown.findIndex(n => n.id === id);
        (index < 0 ? newButton : list.querySelectorAll('.note-title')[index]).focus();
    }

    // note is null for a new one
    async function open(note) {
        if (note && editor?.noteId === note.id) { editor.focus(); return; }
        await editor?.settled();   // a save that fails must stay on screen
        if (!mayLeave()) return;
        clearMessages();
        editor = buildNoteEditor(note, {
            existingTags,
            onSaved(saved) {
                setAddress(saved.id);
                status.textContent = 'Saved.';
                load();
            },
            onPinned(saved) {
                status.textContent = saved.pinned ? 'Pinned.' : 'Unpinned.';
                load();
            },
            async onDeleted() {
                closeEditor();
                status.textContent = 'Deleted.';
                await load();
                newButton.focus();
            },
            onClose() {
                if (!mayLeave()) return;
                clearMessages();
                focusNote(closeEditor());
            },
        });
        area.replaceChildren(editor.root);
        setAddress(note?.id);
        render();
        editor.focus();
    }

    // Opens the note named in the page's address, if there is one
    async function openLinked() {
        const id = new URLSearchParams(location.search).get('note');
        if (!id) { load(); return; }
        try {
            const note = await api('GET', `/notes/${encodeURIComponent(id)}`);
            if (await load()) open(note);
        } catch (err) {
            if (err.status === 400) err.status = 404;   // a malformed id can't exist either
            setAddress(null);
            await load();
            showError(alertBox, err, 'note');
        }
    }

    // ── Events

    // The open note stays open: changing the list doesn't touch it
    search.addEventListener('input', () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
            filter.q = search.value.trim();
            clearMessages();
            load();
        }, SEARCH_DELAY_MS);
    });
    tagFilter.addEventListener('change', () => {
        filter.tag = tagFilter.value;
        clearMessages();
        load();
    });
    newButton.addEventListener('click', () => open(null));

    window.addEventListener('beforeunload', event => {
        if (editor?.isDirty() || editor?.isBusy()) event.preventDefault();
    });

    openLinked();
}
