// The Workspace page: counts for each app, and the tags they share (#548)
import { el } from '../../utils/dom.js';
import { api, showError } from './api.js';
import { showCounts } from './counts.js';

const items = n => `${n} item${n === 1 ? '' : 's'}`;

export function initHub() {
    const list = document.getElementById('tag-list');
    const alertBox = document.getElementById('tag-alert');

    function button(text, tag, className = 'btn-secondary') {
        return el('button', { type: 'button', className, textContent: text, 'aria-label': `${text} ${tag.name}` });
    }

    function buildRow(tag) {
        const row = el('li', { className: 'tag-row' });
        const text = el('div', { className: 'tag-row-text' });
        text.append(
            el('span', { className: 'tag-name', textContent: tag.name }),
            el('span', { className: 'tag-count', textContent: tag.item_count ? `Used by ${items(tag.item_count)}` : 'Not used' }),
        );
        const rename = button('Rename', tag);
        const remove = button('Delete', tag, 'btn-danger');
        rename.addEventListener('click', () => {
            const form = buildRenameForm(tag, updated => {
                const next = buildRow(updated);
                form.replaceWith(next);
                next.querySelector('button').focus();
            });
            row.replaceWith(form);
            form.querySelector('input').select();
        });
        remove.addEventListener('click', () => deleteTag(tag, row));
        row.append(text, rename, remove);
        return row;
    }

    // onDone gets the tag as it is now, renamed or not
    function buildRenameForm(tag, onDone) {
        const row = el('li', { className: 'tag-row' });
        const form = el('form', { novalidate: '' });
        const input = el('input', { type: 'text', maxlength: '40', autocomplete: 'off', 'aria-label': `New name for ${tag.name}` });
        input.value = tag.name;
        const save = el('button', { type: 'submit', className: 'btn-primary', textContent: 'Save' });
        const cancel = el('button', { type: 'button', className: 'btn-secondary', textContent: 'Cancel' });
        const message = el('p', { className: 'form-error', role: 'alert' });
        form.append(input, save, cancel, message);
        row.append(form);

        cancel.addEventListener('click', () => onDone(tag));
        form.addEventListener('submit', async event => {
            event.preventDefault();
            if (save.disabled) return;
            const name = input.value.trim();
            if (!name) { message.textContent = 'Type a name first.'; return; }
            if (name === tag.name) { onDone(tag); return; }
            message.textContent = '';
            save.disabled = true;
            try {
                onDone(await api('PATCH', `/tags/${tag.id}`, { name }));
            } catch (err) {
                save.disabled = false;
                showError(message, err, 'tag');
            }
        });
        return row;
    }

    async function deleteTag(tag, row) {
        const effect = tag.item_count ? ` It will be removed from ${items(tag.item_count)}. The items stay.` : '';
        if (!confirm(`Delete "${tag.name}"?${effect}`)) return;
        alertBox.textContent = '';
        try {
            await api('DELETE', `/tags/${tag.id}`);
        } catch (err) {
            showError(alertBox, err, 'tag');
            if (err.status !== 404) return;
        }
        // Only this row: reloading would discard a new name being typed in another
        row.remove();
        showEmpty();
    }

    function showEmpty() {
        document.getElementById('tag-empty').hidden = list.children.length > 0;
    }

    async function load() {
        try {
            const tags = await api('GET', '/tags');
            list.replaceChildren(...tags.map(buildRow));
            showEmpty();
        } catch (err) {
            const reason = el('span');
            showError(reason, err, 'tag');
            alertBox.replaceChildren("Couldn't load your tags. ", reason);
        }
    }

    showCounts({
        tasks: document.getElementById('workspace-counts'),
        notes: document.getElementById('workspace-note-counts'),
        snippets: document.getElementById('workspace-snippet-counts'),
        bookmarks: document.getElementById('workspace-bookmark-counts'),
        routines: document.getElementById('workspace-routine-counts'),
    });
    load();
}
