// The form fields for a task, and the form that opens in place of its row
import { el } from '../../utils/dom.js';
import { api, showError } from './api.js';
import { buildTagInput } from './tag-input.js';
import { extractLinks, formatDay } from './task-format.js';

const PRIORITIES = [['normal', 'Normal'], ['high', 'High'], ['low', 'Low']];

function field(text, input, className = '') {
    const label = el('label', { className, textContent: text });
    label.append(input);
    return label;
}

// Due, reminder time, priority, tags and details: shared by "Add task" and the open form
export function buildTaskFields(task = {}) {
    const due = el('input', { type: 'date', min: '2000-01-01', max: '2099-12-31' });
    // A push reminder on the due date (#549); an empty box clears it
    const reminder = el('input', { type: 'time' });
    const priority = el('select');
    PRIORITIES.forEach(([value, textContent]) => priority.append(el('option', { value, textContent })));
    const tags = buildTagInput((task.tags || []).map(t => t.name));
    const details = el('textarea', { rows: '4', maxlength: '10000' });
    due.value = task.due_date || '';
    reminder.value = task.reminder_time || '';
    priority.value = task.priority || 'normal';
    details.value = task.details || '';

    const root = el('div', { className: 'task-fields' });
    const reminderField = field('Reminder time', reminder);
    reminderField.append(el('span', { className: 'item-hint', textContent: 'Sent on the due date.' }));
    root.append(field('Due', due), reminderField, field('Priority', priority), tags.root, field('Details', details, 'full'));
    const read = () => ({
        due_date: due.value || null, reminder_time: reminder.value ? reminder.value.slice(0, 5) : null,
        priority: priority.value, tags: tags.read(), details: details.value.trim() || null,
    });
    const before = JSON.stringify(read());
    return {
        root,
        details,
        setExistingTags: tags.setExisting,
        read,
        isDirty: () => due.validity.badInput || JSON.stringify(read()) !== before,
        // A half-typed or impossible date reads as no date at all, so it must never be sent
        rejectBadDate(message) {
            if (!due.validity.badInput) return false;
            message.textContent = "That date isn't complete or doesn't exist.";
            const more = due.closest('details');
            if (more) more.open = true;
            due.focus();
            return true;
        },
    };
}

function buildLinks(details) {
    const box = el('div', { className: 'task-links' });
    function update() {
        const links = extractLinks(details.value);
        box.hidden = !links.length;
        box.replaceChildren(el('span', { textContent: 'Links in the details' }), ...links.map(url =>
            el('a', { href: url, target: '_blank', rel: 'noopener noreferrer', textContent: url })));
    }
    details.addEventListener('input', update);
    update();
    return box;
}

// onSaved, onDeleted or onCancel is called once the form is finished with
export function buildTaskEditor(task, { existingTags, onSaved, onDeleted, onCancel }) {
    const root = el('li', { className: 'task-editor' });
    const form = el('form', { 'aria-label': `Edit ${task.title}`, novalidate: '' });
    const title = el('input', { type: 'text', maxlength: '200', autocomplete: 'off' });
    title.value = task.title;
    const fields = buildTaskFields(task);
    fields.setExistingTags(existingTags);
    const dates = el('p', { className: 'task-dates', textContent: `Added ${formatDay(task.created_at)}, last changed ${formatDay(task.updated_at)}` });
    const message = el('p', { className: 'form-error', role: 'alert' });
    const save = el('button', { type: 'submit', className: 'btn-primary', textContent: 'Save changes' });
    const cancel = el('button', { type: 'button', className: 'btn-secondary', textContent: 'Cancel' });
    const remove = el('button', { type: 'button', className: 'btn-danger btn-delete', textContent: 'Delete' });
    const actions = el('div', { className: 'task-actions' });
    actions.append(save, cancel, remove);
    form.append(field('Title', title), fields.root, buildLinks(fields.details), dates, message, actions);
    root.append(form);

    const read = () => ({ title: title.value.trim(), ...fields.read() });
    const before = read();
    // Only what changed, so an edit made on another device isn't undone
    const changes = () => Object.fromEntries(Object.entries(read())
        .filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(before[key])));

    let sending = null;

    // Nothing can be typed while sending: it would be neither saved nor kept
    function setBusy(busy) {
        form.inert = save.disabled = remove.disabled = cancel.disabled = busy;
    }

    async function send(request, onDone) {
        const focused = document.activeElement;
        message.textContent = '';
        setBusy(true);
        try {
            await request();
        } catch (err) {
            setBusy(false);
            if (document.activeElement === document.body) focused.focus();
            showError(message, err);
            return;
        }
        onDone();
    }

    form.addEventListener('submit', event => {
        event.preventDefault();
        if (save.disabled) return;
        if (!title.value.trim()) {
            message.textContent = 'Type a title first.';
            title.focus();
            return;
        }
        if (fields.rejectBadDate(message)) return;
        const body = changes();
        if (!Object.keys(body).length) { onCancel(); return; }
        sending = send(() => api('PATCH', `/tasks/${task.id}`, body), onSaved);
    });
    cancel.addEventListener('click', onCancel);
    remove.addEventListener('click', () => {
        if (confirm(`Delete "${task.title}"? This can't be undone.`)) sending = send(() => api('DELETE', `/tasks/${task.id}`), onDeleted);
    });

    return {
        root,
        taskId: task.id,
        isDirty: () => fields.isDirty() || Object.keys(changes()).length > 0,
        settled: () => sending,   // resolves once a save or delete has finished, or failed
        focus: () => title.focus(),
    };
}
