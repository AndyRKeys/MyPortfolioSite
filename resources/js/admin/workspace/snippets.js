// The Snippets page (#551): commands and code with a Copy button. A snippet
// is shown as text in a <pre> (textContent), never run or rendered as HTML.
import { el } from '../../utils/dom.js';
import { initItemPage } from './item-page.js';
import { languagesOf, byLanguage } from './item-format.js';
import { formatDay } from './task-format.js';

const COPIED_FOR_MS = 2000;

const FIELDS = [
    { key: 'title', label: 'Title', maxlength: 200, required: true },
    { key: 'body', label: 'Snippet', multiline: true, rows: 8, maxlength: 20000, required: true, code: true,
        hint: 'Saved exactly as typed, spaces and all.' },
    { key: 'language', label: 'Language', maxlength: 30, placeholder: 'bash, powershell, sql, js' },
    { key: 'description', label: 'Description', multiline: true, rows: 2, maxlength: 2000 },
];

export function initWorkspaceSnippets() {
    const status = document.getElementById('snippet-status');
    const alertBox = document.getElementById('snippet-alert');
    const languageFilter = document.getElementById('snippet-language-filter');

    // Puts the exact text on the clipboard; the button says "Copied" for a moment
    async function copy(snippet, button) {
        status.textContent = '';
        alertBox.textContent = '';
        try {
            if (!navigator.clipboard) throw new Error('no clipboard');
            await navigator.clipboard.writeText(snippet.body);
        } catch (err) {
            console.warn('[workspace/snippets] Copy failed:', err.message);
            alertBox.textContent = "Couldn't copy: the browser blocked the clipboard. Select the text and copy it instead.";
            return;
        }
        button.textContent = 'Copied';
        status.textContent = `Copied "${snippet.title}".`;
        setTimeout(() => { button.textContent = 'Copy'; }, COPIED_FOR_MS);
    }

    function buildRow(snippet, { open, isOpen }) {
        const row = el('li', { className: 'note-row snippet-row' });
        if (isOpen(snippet.id)) row.setAttribute('aria-current', 'true');
        const head = el('div', { className: 'snippet-head' });
        const title = el('button', { type: 'button', className: 'note-title snippet-title', textContent: snippet.title });
        title.addEventListener('click', () => open(snippet));
        head.append(title);
        if (snippet.language) head.append(el('span', { className: 'language-badge', textContent: snippet.language }));
        const copyButton = el('button', {
            type: 'button', className: 'btn-secondary snippet-copy', textContent: 'Copy', 'aria-label': `Copy ${snippet.title}`,
        });
        copyButton.addEventListener('click', () => copy(snippet, copyButton));
        head.append(copyButton);
        row.append(head);
        if (snippet.description) row.append(el('p', { className: 'note-snippet', textContent: snippet.description }));
        const pre = el('pre', { className: 'snippet-body', tabindex: '0', 'aria-label': `${snippet.title} text` });
        pre.append(el('code', { textContent: snippet.body }));
        row.append(pre);
        const meta = el('div', { className: 'task-meta' });
        snippet.tags.forEach(tag => meta.append(el('span', { className: 'tag-chip', textContent: tag.name })));
        meta.append(el('span', { textContent: `Edited ${formatDay(snippet.updated_at)}` }));
        row.append(meta);
        return row;
    }

    // The languages of the snippets loaded; a chosen one stays until changed
    function showLanguages(items) {
        const chosen = languageFilter.value;
        const languages = languagesOf(items);
        if (chosen && !languages.includes(chosen)) languages.push(chosen);
        languageFilter.replaceChildren(
            el('option', { value: '', textContent: 'All languages' }),
            ...languages.map(language => el('option', { value: language, textContent: language })),
        );
        languageFilter.value = chosen;
    }

    const page = initItemPage({
        thing: 'snippet',
        things: 'snippets',
        path: '/snippets',
        ids: {
            list: 'snippet-list', area: 'snippet-editor-area', status: 'snippet-status', alert: 'snippet-alert',
            search: 'snippet-search', tagFilter: 'snippet-tag-filter', newButton: 'new-snippet',
        },
        editor: { fields: FIELDS },
        render(items, ctx) {
            const rows = el('ul', { className: 'task-list' });
            rows.append(...items.map(snippet => buildRow(snippet, ctx)));
            return [rows];
        },
        localFilter: items => byLanguage(items, languageFilter.value),
        isFiltered: () => Boolean(languageFilter.value),
        onLoaded: showLanguages,
    });

    languageFilter.addEventListener('change', () => page.render());
}
