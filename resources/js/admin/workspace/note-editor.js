// The form for writing a note, shown above the list on the Notes page (#550)
import { el } from '../../utils/dom.js';
import { api, showError } from './api.js';
import { buildTagInput } from './tag-input.js';
import { renderMarkdown } from './markdown.js';
import { formatDay } from './task-format.js';

function field(text, input) {
    const label = el('label', { textContent: text });
    label.append(input);
    return label;
}

// note is null for a new note, which is created by its first save.
// onSaved(note) and onPinned(note) leave the form open; onDeleted and onClose
// are called when it's finished with. onClose decides whether to discard changes.
export function buildNoteEditor(note, { existingTags, onSaved, onPinned, onDeleted, onClose }) {
    let current = note;
    let pinned = note?.pinned ?? false;

    const root = el('div', { className: 'note-editor' });
    const form = el('form', { novalidate: '' });
    const title = el('input', { type: 'text', className: 'note-title-input', maxlength: '200', autocomplete: 'off' });
    title.value = note?.title || '';
    const tags = buildTagInput((note?.tags || []).map(t => t.name));
    tags.setExisting(existingTags);

    const editTab = el('button', { type: 'button', textContent: 'Edit', 'aria-pressed': 'true' });
    const previewTab = el('button', { type: 'button', textContent: 'Preview', 'aria-pressed': 'false' });
    const modes = el('div', { className: 'note-mode', role: 'group', 'aria-label': 'Show' });
    modes.append(editTab, previewTab);
    const body = el('textarea', { rows: '14', maxlength: '50000', spellcheck: 'true' });
    body.value = note?.body_md || '';
    const bodyField = field('Note (Markdown)', body);
    const preview = el('div', { className: 'note-preview post-markdown', hidden: '' });

    const dates = el('p', { className: 'task-dates' });
    const message = el('p', { className: 'form-error', role: 'alert' });
    const save = el('button', { type: 'submit', className: 'btn-primary', textContent: 'Save' });
    const pin = el('button', { type: 'button', className: 'btn-secondary' });
    const close = el('button', { type: 'button', className: 'btn-secondary', textContent: 'Close' });
    const remove = el('button', { type: 'button', className: 'btn-danger btn-delete', textContent: 'Delete' });
    const actions = el('div', { className: 'task-actions' });
    actions.append(save, pin, close, remove);
    form.append(field('Title', title), tags.root, modes, bodyField, preview, dates, message, actions);
    root.append(form);

    const read = () => ({ title: title.value.trim(), body_md: body.value, tags: tags.read() });
    let before = read();
    // Only what changed, so an edit made in another tab isn't undone
    const changes = () => Object.fromEntries(Object.entries(read())
        .filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(before[key])));

    // The parts that change once the note has been saved or pinned
    function showSaved() {
        form.setAttribute('aria-label', current ? `Edit ${current.title}` : 'New note');
        pin.textContent = pinned ? 'Unpin' : 'Pin';
        remove.hidden = !current;
        dates.hidden = !current;
        if (current) dates.textContent = `Added ${formatDay(current.created_at)}, last changed ${formatDay(current.updated_at)}`;
    }
    showSaved();

    // ── Edit and Preview

    function showMode(previewing) {
        editTab.setAttribute('aria-pressed', String(!previewing));
        previewTab.setAttribute('aria-pressed', String(previewing));
        bodyField.hidden = previewing;
        preview.hidden = !previewing;
        if (!previewing) return;
        const html = renderMarkdown(body.value);
        if (html.trim()) preview.innerHTML = html;   // sanitised by renderMarkdown
        else preview.replaceChildren(el('p', { className: 'note-preview-empty', textContent: 'Nothing to preview yet.' }));
    }
    editTab.addEventListener('click', () => showMode(false));
    previewTab.addEventListener('click', () => showMode(true));

    // ── Saving, pinning and deleting

    let sending = null;

    // Nothing can be typed while sending: it would be neither saved nor kept
    function setBusy(busy) {
        form.inert = save.disabled = pin.disabled = close.disabled = remove.disabled = busy;
    }

    // Returns the answer, or null after showing why it failed. The text stays as typed.
    async function send(request) {
        const focused = document.activeElement;
        message.textContent = '';
        setBusy(true);
        try {
            return await request();
        } catch (err) {
            showError(message, err, 'note');
            return null;
        } finally {
            setBusy(false);
            if (document.activeElement === document.body) focused.focus();
        }
    }

    form.addEventListener('submit', event => {
        event.preventDefault();
        if (save.disabled) return;
        if (!title.value.trim()) {
            message.textContent = 'Type a title first.';
            title.focus();
            return;
        }
        const sent = read();
        const update = changes();
        if (current && !Object.keys(update).length) { onSaved(current); return; }
        sending = (async () => {
            const saved = await send(() => (current
                ? api('PATCH', `/notes/${current.id}`, update)
                : api('POST', '/notes', { ...sent, pinned })));
            if (!saved) return;
            current = saved;
            pinned = saved.pinned;
            before = sent;
            showSaved();
            onSaved(saved);
        })();
    });

    // A new note is pinned when it's first saved; a saved one straight away
    pin.addEventListener('click', () => {
        if (pin.disabled) return;
        if (!current) {
            pinned = !pinned;
            showSaved();
            return;
        }
        sending = (async () => {
            const saved = await send(() => api('PATCH', `/notes/${current.id}`, { pinned: !pinned }));
            if (!saved) return;
            pinned = saved.pinned;
            current = { ...current, pinned };
            showSaved();
            onPinned(saved);
        })();
    });

    remove.addEventListener('click', () => {
        if (remove.disabled || !confirm(`Delete "${current.title}"? This can't be undone.`)) return;
        sending = (async () => {
            if (await send(() => api('DELETE', `/notes/${current.id}`))) onDeleted();
        })();
    });

    close.addEventListener('click', onClose);

    return {
        root,
        get noteId() { return current?.id ?? null; },
        isDirty: () => Object.keys(changes()).length > 0,
        isBusy: () => save.disabled,
        settled: () => sending,   // resolves once a save, pin or delete has finished, or failed
        focus: () => title.focus(),
    };
}
