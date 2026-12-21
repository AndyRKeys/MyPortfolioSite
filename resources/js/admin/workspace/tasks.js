// The Tasks page (#548)
import { el } from '../../utils/dom.js';
import { api, showError } from './api.js';
import { buildTaskEditor, buildTaskFields } from './task-editor.js';
import { buildTaskRow } from './task-row.js';
import { formatDay, groupKey, groupTasks } from './task-format.js';

const byId = id => document.getElementById(id);

// Replaces the children of parent. If keep is already one of them it isn't
// moved, because moving it would take the focus from whoever is typing in it.
function fill(parent, nodes, keep) {
    if (keep?.parentElement !== parent) { parent.replaceChildren(...nodes); return; }
    const at = nodes.indexOf(keep);
    [...parent.children].forEach(child => { if (child !== keep) child.remove(); });
    keep.before(...nodes.slice(0, at));
    keep.after(...nodes.slice(at + 1));
}

export function initTasks() {
    const list = byId('task-list');
    const status = byId('task-status');
    const alertBox = byId('task-alert');
    const addForm = byId('new-task');
    const addTitle = byId('new-task-title');
    const addButton = addForm.querySelector('button[type=submit]');
    const tagFilter = byId('task-tag-filter');
    const statusButtons = [...document.querySelectorAll('[data-task-status]')];

    let tasks = [];
    let existingTags = [];
    let filter = { status: 'open', tag: '' };
    let editor = null;
    let loadedOn = '';
    let latestLoad = 0;
    let newFields = null;
    let renders = 0;
    const ticks = new Map();   // task id -> { done, saving, lastLoad }

    function clearMessages() {
        status.textContent = '';
        alertBox.textContent = '';
    }

    // ── Showing the list

    // The <ul> holding the open form: the one it's already in, if any
    function editorList(rows) {
        const items = editor.root.parentElement || el('ul', { className: 'task-list' });
        fill(items, rows, editor.root);
        return items;
    }

    function render() {
        renders += 1;
        const nodes = [];
        let kept = null;
        // An open form stays open even if its task is no longer in the list
        if (editor && !tasks.some(t => t.id === editor.taskId)) nodes.push(kept = editorList([editor.root]));
        groupTasks(tasks).forEach(group => {
            const rows = group.tasks.map(task => (
                editor?.taskId === task.id ? editor.root : buildTaskRow(task, { onToggle: toggle, onOpen: open })
            ));
            let items;
            if (editor && rows.includes(editor.root)) {
                items = kept = editorList(rows);
            } else {
                items = el('ul', { className: 'task-list' });
                items.append(...rows);
            }
            nodes.push(el('h3', { className: `task-group is-${group.key}`, textContent: group.heading }), items);
        });
        if (!nodes.length) {
            const filtered = filter.status !== 'open' || filter.tag;
            nodes.push(el('p', {
                className: 'task-empty',
                textContent: filtered ? 'No tasks match these filters.' : 'Nothing to do. Add your first task above.',
            }));
        }
        fill(list, nodes, kept);
    }

    function showLoadError(err) {
        const box = el('div', { className: 'form-error', role: 'alert' });
        const reason = el('span');
        const again = el('button', { type: 'button', className: 'btn-secondary', textContent: 'Try again' });
        again.addEventListener('click', load);
        box.append("Couldn't load your tasks. ", reason, again);
        tasks = [];
        const kept = editor && editorList([editor.root]);
        fill(list, kept ? [kept, box] : [box], kept);
        showError(reason, err);
    }

    function showFilters() {
        statusButtons.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.taskStatus === filter.status)));
        tagFilter.replaceChildren(
            el('option', { value: '', textContent: 'All tags' }),
            ...existingTags.map(tag => el('option', { value: tag.id, textContent: tag.name })),
        );
        tagFilter.value = filter.tag;
    }

    // Returns true once the list is up to date
    async function load() {
        const thisLoad = ++latestLoad;
        try {
            const tags = await api('GET', '/tags');
            const tag = tags.some(t => t.id === filter.tag) ? filter.tag : '';   // it may have been deleted
            const query = new URLSearchParams({ status: filter.status, ...(tag && { tag }) });
            const loaded = await api('GET', `/tasks?${query}`);
            if (thisLoad !== latestLoad) return false;   // a later filter change is loading
            existingTags = tags;
            filter.tag = tag;
            tasks = loaded;
            applyTicks(thisLoad);
            loadedOn = formatDay(new Date());
            newFields.setExistingTags(existingTags);
            showFilters();
            render();
            return true;
        } catch (err) {
            if (thisLoad === latestLoad) showLoadError(err);
            return false;
        }
    }

    // ── Ticking off

    // The row stays in its group until the list reloads
    function showTick(task, done) {
        task.group = groupKey(task);
        task.done = done;
    }

    // A list requested before a tick was saved may not include it
    function applyTicks(thisLoad) {
        tasks.forEach(task => {
            const tick = ticks.get(task.id);
            if (tick && (tick.saving || thisLoad <= tick.lastLoad)) showTick(task, tick.done);
        });
    }

    // The list can be redrawn or reloaded while a tick is being saved
    async function toggle(task, done) {
        if (ticks.get(task.id)?.saving) return false;
        clearMessages();
        const tick = { done, saving: true, lastLoad: 0 };
        ticks.set(task.id, tick);
        showTick(task, done);
        const drawn = renders;
        const current = () => tasks.find(t => t.id === task.id);
        try {
            const saved = await api('PATCH', `/tasks/${task.id}`, { done });
            Object.assign(tick, { saving: false, lastLoad: latestLoad });
            const shown = current();
            if (shown) Object.assign(shown, saved, { group: shown.group });
            return true;
        } catch (err) {
            ticks.delete(task.id);
            const shown = current();
            if (shown) shown.done = !done;
            if (renders !== drawn) render();
            showError(alertBox, err);
            return false;
        }
    }

    // ── Opening a task in place

    function setAddress(id) {
        history.replaceState(null, '', id ? `?task=${id}` : location.pathname);
    }

    function mayClose() {
        return !editor?.isDirty() || confirm('Discard your unsaved changes?');
    }

    function close() {
        editor = null;
        setAddress(null);
    }

    // Titles are in the same order as the grouped tasks
    function focusTask(id) {
        const index = groupTasks(tasks).flatMap(g => g.tasks).findIndex(t => t.id === id);
        (list.querySelectorAll('.task-title')[index] || addTitle).focus();
    }

    async function finish(text, id) {
        close();
        if (!await load() || editor) return;   // another task may be open by now
        status.textContent = text;
        focusTask(id);
    }

    async function open(task) {
        await editor?.settled();   // a save that fails must stay on screen
        if (!mayClose()) return;
        clearMessages();
        editor = buildTaskEditor(task, {
            existingTags,
            onSaved: () => finish('Saved.', task.id),
            onDeleted: () => finish('Deleted.', null),
            onCancel: () => {
                close();
                render();
                focusTask(task.id);
            },
        });
        setAddress(task.id);
        render();
        editor.focus();
    }

    // Opens the task named in the page's address, if there is one
    async function openLinked() {
        const id = new URLSearchParams(location.search).get('task');
        if (!id) { load(); return; }
        try {
            const task = await api('GET', `/tasks/${encodeURIComponent(id)}`);
            if (task.done) filter.status = 'all';
            if (await load()) open(task);
        } catch (err) {
            if (err.status === 400) err.status = 404;   // a malformed id can't exist either
            setAddress(null);
            await load();
            showError(alertBox, err);
        }
    }

    // ── Adding

    function setAddForm(fields, title = '') {
        const old = newFields ? newFields.root : byId('new-task-fields');
        const hadFocus = old.contains(document.activeElement);
        fields.setExistingTags(existingTags);
        old.replaceWith(fields.root);
        newFields = fields;
        addTitle.value = title;
        if (hadFocus) addTitle.focus();
    }

    const isAddFormBlank = () => !addTitle.value.trim() && !newFields.isDirty();

    function added(title) {
        status.textContent = `Added "${title}".`;
        load();
    }

    // For a failed add when the form already holds the next task
    function showUnsent(task, err) {
        const box = el('p', { className: 'form-error task-unsent', role: 'alert' });
        const reason = el('span');
        const again = el('button', { type: 'button', className: 'btn-secondary', textContent: 'Try again' });
        again.addEventListener('click', async () => {
            again.disabled = true;
            addTitle.focus();
            try {
                await api('POST', '/tasks', task);
            } catch (e) {
                again.disabled = false;
                showError(reason, e);
                return;
            }
            box.remove();
            added(task.title);
        });
        box.append(`"${task.title}" wasn't added. `, reason, again);
        showError(reason, err);
        addForm.after(box);
    }

    async function add(event) {
        event.preventDefault();
        if (addButton.disabled) return;
        clearMessages();
        const title = addTitle.value.trim();
        if (!title) {
            alertBox.textContent = 'Type a title first.';
            addTitle.focus();
            return;
        }
        if (newFields.rejectBadDate(alertBox)) return;
        const fields = newFields;
        const task = { title, ...fields.read() };
        addButton.disabled = true;
        setAddForm(buildTaskFields());   // ready for the next task straight away
        try {
            await api('POST', '/tasks', task);
        } catch (err) {
            if (isAddFormBlank()) {
                setAddForm(fields, title);
                showError(alertBox, err);
            } else {
                showUnsent(task, err);
            }
            return;
        } finally {
            addButton.disabled = false;
        }
        added(title);
    }

    // ── Events

    async function changeFilter(change) {
        await editor?.settled();
        if (!mayClose()) { showFilters(); return; }
        if (editor) close();
        clearMessages();
        filter = { ...filter, ...change };
        showFilters();
        load();
    }

    statusButtons.forEach(b => b.addEventListener('click', () => changeFilter({ status: b.dataset.taskStatus })));
    tagFilter.addEventListener('change', () => changeFilter({ tag: tagFilter.value }));
    addForm.addEventListener('submit', add);

    // Yesterday's "Today" is overdue now
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && !editor && loadedOn && loadedOn !== formatDay(new Date())) load();
    });

    window.addEventListener('beforeunload', event => {
        const unsent = addButton.disabled || document.querySelector('.task-unsent');
        if (editor?.isDirty() || unsent || !isAddFormBlank()) event.preventDefault();
    });

    setAddForm(buildTaskFields());
    openLinked();
}
