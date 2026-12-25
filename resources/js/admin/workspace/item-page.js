// What the Snippets and Bookmarks pages share (#551): loading the list with
// search and tag filter, and opening the editor above it. Built on the Notes
// page (#550); each page supplies its fields and how a row looks.
import { el } from '../../utils/dom.js';
import { api, showError } from './api.js';
import { buildItemEditor } from './item-editor.js';

const SEARCH_DELAY_MS = 300;

// page: {
//   thing: 'snippet', things: 'snippets', path: '/snippets',
//   ids: { list, area, status, alert, search, tagFilter, newButton },
//   editor: { fields, check? }                       (see item-editor.js)
//   render(items, { open, isOpen }) → nodes          the list, without empty states
//   localFilter?(items) → items                      filters the server doesn't do
//   isFiltered?() → bool                             one of those is in use
//   onLoaded?(items)                                 every load, before render
// }
// Returns { reload, render } for the page's own controls.
export function initItemPage(page) {
    const byId = id => document.getElementById(id);
    const list = byId(page.ids.list);
    const area = byId(page.ids.area);
    const status = byId(page.ids.status);
    const alertBox = byId(page.ids.alert);
    const search = byId(page.ids.search);
    const tagFilter = byId(page.ids.tagFilter);
    const newButton = byId(page.ids.newButton);
    const editorConfig = { path: page.path, thing: page.thing, ...page.editor };

    let items = [];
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

    function render() {
        const shown = page.localFilter ? page.localFilter(items) : items;
        const nodes = shown.length ? page.render(shown, { open, isOpen: id => editor?.itemId === id }) : [];
        if (!nodes.length) {
            const filtered = filter.q || filter.tag || page.isFiltered?.();
            nodes.push(el('p', {
                className: 'task-empty',
                textContent: filtered ? `No ${page.things} match.` : `No ${page.things} yet. Add your first one.`,
            }));
        }
        list.replaceChildren(...nodes);
    }

    function showLoadError(err) {
        const box = el('div', { className: 'form-error', role: 'alert' });
        const reason = el('span');
        const again = el('button', { type: 'button', className: 'btn-secondary', textContent: 'Try again' });
        again.addEventListener('click', load);
        box.append(`Couldn't load your ${page.things}. `, reason, again);
        items = [];
        list.replaceChildren(box);
        showError(reason, err, page.thing);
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
            const loaded = await api('GET', `${page.path}${query.toString() ? `?${query}` : ''}`);
            if (thisLoad !== latestLoad) return false;
            existingTags = tags;
            filter.tag = tag;
            items = loaded;
            showFilters();
            page.onLoaded?.(items);
            render();
            return true;
        } catch (err) {
            if (thisLoad === latestLoad) showLoadError(err);
            return false;
        }
    }

    // ── Opening an item

    function setAddress(id) {
        history.replaceState(null, '', id ? `?${page.thing}=${id}` : location.pathname);
    }

    function mayLeave() {
        return !editor?.isDirty() || confirm('Discard your unsaved changes?');
    }

    // Returns the id of the item that was open
    function closeEditor() {
        const id = editor?.itemId;
        editor = null;
        area.replaceChildren();
        setAddress(null);
        render();
        return id;
    }

    // item is null for a new one
    async function open(item) {
        if (item && editor?.itemId === item.id) { editor.focus(); return; }
        await editor?.settled();   // a save that fails must stay on screen
        if (!mayLeave()) return;
        clearMessages();
        editor = buildItemEditor(item, editorConfig, {
            existingTags,
            onSaved(saved) {
                setAddress(saved.id);
                status.textContent = 'Saved.';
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
                closeEditor();
                newButton.focus();
            },
        });
        area.replaceChildren(editor.root);
        setAddress(item?.id);
        render();
        editor.focus();
    }

    // Opens the item named in the page's address, if there is one
    async function openLinked() {
        const id = new URLSearchParams(location.search).get(page.thing);
        if (!id) { load(); return; }
        try {
            const item = await api('GET', `${page.path}/${encodeURIComponent(id)}`);
            if (await load()) open(item);
        } catch (err) {
            if (err.status === 400) err.status = 404;   // a malformed id can't exist either
            setAddress(null);
            await load();
            showError(alertBox, err, page.thing);
        }
    }

    // ── Events

    // The open item stays open: changing the list doesn't touch it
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
    return { reload: load, render };
}
