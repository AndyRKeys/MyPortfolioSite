// The Tasks page (#548)
import { el } from '../../utils/dom.js';
import { api, showError } from './api.js';
import { buildTaskEditor, buildTaskFields } from './task-editor.js';
import { buildTaskRow } from './task-row.js';
import { formatDay, groupKey, groupTasks } from './task-format.js';

const byId = id => document.getElementById(id);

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

    function clearMessages() {
        status.textContent = '';
        alertBox.textContent = '';
    }

    // ── Showing the list

    function render() {
        const nodes = [];
        // An open form stays open even if its task is no longer in the list
        if (editor && !tasks.some(t => t.id === editor.taskId)) {
            const alone = el('ul', { className: 'task-list' });
            alone.append(editor.root);
            nodes.push(alone);
        }
        groupTasks(tasks).forEach(group => {
            const items = el('ul', { className: 'task-list' });
            items.append(...group.tasks.map(task => (
                editor?.taskId === task.id ? editor.root : buildTaskRow(task, { onToggle: toggle, onOpen: open })
            )));
            nodes.push(el('h3', { className: `task-group is-${group.key}`, textContent: group.heading }), items);
        });
        if (!nodes.length) {
            const filtered = filter.status !== 'open' || filter.tag;
            nodes.push(el('p', {
                className: 'task-empty',
                textContent: filtered ? 'No tasks match these filters.' : 'Nothing to do. Add your first task above.',
            }));
        }
        list.replaceChildren(...nodes);
    }

    function showLoadError(err) {
        const box = el('div', { className: 'form-error', role: 'alert' });
        const reason = el('span');
        const again = el('button', { type: 'button', className: 'btn-secondary', textContent: 'Try again' });
        again.addEventListener('click', load);
        box.append("Couldn't load your tasks. ", reason, again);
        tasks = [];
        list.replaceChildren(...(editor ? [editor.root] : []), box);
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

    async function toggle(task, done) {
        clearMessages();
        try {
            const group = groupKey(task);   // the row stays put until the list reloads
            Object.assign(task, await api('PATCH', `/tasks/${task.id}`, { done }), { group });
            return true;
        } catch (err) {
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
        if (!await load()) return;
        status.textContent = text;
        focusTask(id);
    }

    function open(task) {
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

    function resetAddForm() {
        const fields = buildTaskFields();
        fields.setExistingTags(existingTags);
        (newFields ? newFields.root : byId('new-task-fields')).replaceWith(fields.root);
        newFields = fields;
        addTitle.value = '';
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
        addButton.disabled = true;
        try {
            await api('POST', '/tasks', { title, ...newFields.read() });
            resetAddForm();
            if (await load()) status.textContent = `Added "${title}".`;
        } catch (err) {
            showError(alertBox, err);
        } finally {
            addButton.disabled = false;
        }
    }

    // ── Events

    function changeFilter(change) {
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
        if (editor?.isDirty() || addTitle.value.trim()) event.preventDefault();
    });

    resetAddForm();
    openLinked();
}
