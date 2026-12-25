// The form for adding or editing a snippet or bookmark, shown above the list
// (#551). Each page says which fields it has; everything typed is sent as
// typed and every value from the server is written with .value or textContent.
import { el } from '../../utils/dom.js';
import { api, showError } from './api.js';
import { buildTagInput } from './tag-input.js';
import { formatDay } from './task-format.js';

// field: { key, label, multiline?, rows?, maxlength, required?, code?, inputmode?, placeholder?, hint? }
function buildField(field, value) {
    const input = field.multiline
        ? el('textarea', { rows: String(field.rows || 4), spellcheck: field.code ? 'false' : 'true' })
        : el('input', { type: 'text', autocomplete: 'off' });
    input.setAttribute('maxlength', String(field.maxlength));
    input.dataset.field = field.key;
    if (field.placeholder) input.setAttribute('placeholder', field.placeholder);
    if (field.inputmode) input.setAttribute('inputmode', field.inputmode);
    if (field.code) input.classList.add('item-code-input');
    input.value = value ?? '';
    const label = el('label', { textContent: field.label });
    label.append(input);
    if (field.hint) label.append(el('span', { className: 'item-hint', textContent: field.hint }));
    return { label, input };
}

// item is null for a new one, which is created by its first save.
// config: { path: '/snippets', thing: 'snippet', fields: [...], check?(values) → { key, message } or null }
// onSaved(item) leaves the form open; onDeleted and onClose are called when
// it's finished with. onClose decides whether to discard changes.
export function buildItemEditor(item, config, { existingTags, onSaved, onDeleted, onClose }) {
    const { path, thing, fields, check } = config;
    let current = item;

    const root = el('div', { className: 'item-editor' });
    const form = el('form', { novalidate: '' });
    const inputs = {};
    const labels = fields.map(field => {
        const { label, input } = buildField(field, item?.[field.key]);
        inputs[field.key] = input;
        return label;
    });
    const tags = buildTagInput((item?.tags || []).map(t => t.name));
    tags.setExisting(existingTags);

    const dates = el('p', { className: 'task-dates' });
    const message = el('p', { className: 'form-error', role: 'alert' });
    const save = el('button', { type: 'submit', className: 'btn-primary', textContent: 'Save' });
    const close = el('button', { type: 'button', className: 'btn-secondary', textContent: 'Close' });
    const remove = el('button', { type: 'button', className: 'btn-danger btn-delete', textContent: 'Delete' });
    const actions = el('div', { className: 'task-actions' });
    actions.append(save, close, remove);
    form.append(...labels, tags.root, dates, message, actions);
    root.append(form);

    // Titles and links lose their outer spaces, as the server does; code keeps every character
    const read = () => ({
        ...Object.fromEntries(fields.map(f => [f.key, f.code ? inputs[f.key].value : inputs[f.key].value.trim()])),
        tags: tags.read(),
    });
    let before = read();
    // Only what changed, so an edit made in another tab isn't undone
    const changes = () => Object.fromEntries(Object.entries(read())
        .filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(before[key])));

    function showSaved() {
        form.setAttribute('aria-label', current ? `Edit ${current.title}` : `New ${thing}`);
        remove.hidden = !current;
        dates.hidden = !current;
        if (current) dates.textContent = `Added ${formatDay(current.created_at)}, last changed ${formatDay(current.updated_at)}`;
    }
    showSaved();

    // ── Saving and deleting

    let sending = null;

    function setBusy(busy) {
        form.inert = save.disabled = close.disabled = remove.disabled = busy;
    }

    // Returns the answer, or null after showing why it failed. The text stays as typed.
    async function send(request) {
        const focused = document.activeElement;
        message.textContent = '';
        setBusy(true);
        try {
            return await request();
        } catch (err) {
            showError(message, err, thing);
            return null;
        } finally {
            setBusy(false);
            if (document.activeElement === document.body) focused.focus();
        }
    }

    // The first required field left blank, if any
    const missing = values => fields.find(f => f.required && !values[f.key].trim());

    form.addEventListener('submit', event => {
        event.preventDefault();
        if (save.disabled) return;
        const sent = read();
        const blank = missing(sent);
        const problem = blank ? { key: blank.key, message: `Type the ${blank.label.toLowerCase()} first.` } : check?.(sent);
        if (problem) {
            message.textContent = problem.message;
            inputs[problem.key].focus();
            return;
        }
        const update = changes();
        if (current && !Object.keys(update).length) { onSaved(current); return; }
        sending = (async () => {
            const saved = await send(() => (current
                ? api('PATCH', `${path}/${current.id}`, update)
                : api('POST', path, sent)));
            if (!saved) return;
            current = saved;
            before = sent;
            showSaved();
            onSaved(saved);
        })();
    });

    remove.addEventListener('click', () => {
        if (remove.disabled || !confirm(`Delete "${current.title}"? This can't be undone.`)) return;
        sending = (async () => {
            if (await send(() => api('DELETE', `${path}/${current.id}`))) onDeleted();
        })();
    });

    close.addEventListener('click', onClose);

    return {
        root,
        get itemId() { return current?.id ?? null; },
        isDirty: () => Object.keys(changes()).length > 0,
        isBusy: () => save.disabled,
        settled: () => sending,   // resolves once a save or delete has finished, or failed
        focus: () => inputs[fields[0].key].focus(),
    };
}
