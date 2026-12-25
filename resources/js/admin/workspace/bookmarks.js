// The Bookmarks page (#551): saved links, grouped by tag. A link is only made
// clickable if it is http or https (checked again here, after the server),
// and opens in a new tab with rel="noopener noreferrer". Nothing is fetched
// from the link: no previews or icons.
import { el } from '../../utils/dom.js';
import { initItemPage } from './item-page.js';
import { safeHttpUrl, linkHost, groupByTag } from './item-format.js';

const FIELDS = [
    { key: 'title', label: 'Title', maxlength: 200, required: true },
    { key: 'url', label: 'Link', inputmode: 'url', maxlength: 2000, required: true, placeholder: 'https://' },
    { key: 'description', label: 'Description', multiline: true, rows: 2, maxlength: 2000 },
];

// The server says the same; checking here saves a round trip
function checkLink({ url }) {
    return safeHttpUrl(url) ? null : { key: 'url', message: 'Use a full http:// or https:// link.' };
}

function buildLink(bookmark) {
    const href = safeHttpUrl(bookmark.url);
    if (!href) {
        // Never expected (the API refuses such links), but never clickable either
        console.warn('[workspace/bookmarks] Not showing a link that isn\'t http or https');
        return el('span', { className: 'bookmark-link is-blocked', textContent: `${bookmark.title} (link hidden: not http or https)` });
    }
    return el('a', {
        className: 'bookmark-link', href, target: '_blank', rel: 'noopener noreferrer', textContent: bookmark.title,
    });
}

export function initWorkspaceBookmarks() {
    function buildRow(bookmark, { open, isOpen }) {
        const row = el('li', { className: 'note-row bookmark-row' });
        if (isOpen(bookmark.id)) row.setAttribute('aria-current', 'true');
        const head = el('div', { className: 'snippet-head' });
        const edit = el('button', {
            type: 'button', className: 'btn-secondary bookmark-edit', textContent: 'Edit', 'aria-label': `Edit ${bookmark.title}`,
        });
        edit.addEventListener('click', () => open(bookmark));
        head.append(buildLink(bookmark), edit);
        row.append(head);
        if (bookmark.description) row.append(el('p', { className: 'note-snippet', textContent: bookmark.description }));
        const meta = el('div', { className: 'task-meta' });
        const host = linkHost(bookmark.url);
        if (host) meta.append(el('span', { className: 'bookmark-host', textContent: host }));
        bookmark.tags.forEach(tag => meta.append(el('span', { className: 'tag-chip', textContent: tag.name })));
        row.append(meta);
        return row;
    }

    initItemPage({
        thing: 'bookmark',
        things: 'bookmarks',
        path: '/bookmarks',
        ids: {
            list: 'bookmark-list', area: 'bookmark-editor-area', status: 'bookmark-status', alert: 'bookmark-alert',
            search: 'bookmark-search', tagFilter: 'bookmark-tag-filter', newButton: 'new-bookmark',
        },
        editor: { fields: FIELDS, check: checkLink },
        // A bookmark with two tags is under both
        render(items, ctx) {
            return groupByTag(items).flatMap(({ heading, items: groupItems }) => {
                const rows = el('ul', { className: 'task-list' });
                rows.append(...groupItems.map(bookmark => buildRow(bookmark, ctx)));
                return [el('h3', { className: 'task-group', textContent: heading }), rows];
            });
        },
    });
}
