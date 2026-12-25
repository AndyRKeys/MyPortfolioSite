// Text and grouping for the Snippets and Bookmarks pages (#551). No DOM, so
// scripts/tests/test-workspace-format.mjs can test it under Node.

// The link if it is http or https, else null. The API only saves those
// (backend/middleware/validate.js); this checks again before a link is shown,
// so a javascript: or data: link can never reach an href.
export function safeHttpUrl(url) {
    if (typeof url !== 'string') return null;
    try {
        const parsed = new URL(url);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null;
    } catch {
        return null;
    }
}

// "github.com" for https://github.com/AndyRKeys, or '' if the link isn't safe
export function linkHost(url) {
    const safe = safeHttpUrl(url);
    return safe ? new URL(safe).host : '';
}

// [{ heading, items }]: an item is listed under each of its tags, groups in
// tag-name order (ignoring case), and items without a tag last under "No tag".
// Items keep the order they came in.
export function groupByTag(items) {
    const groups = new Map();
    const untagged = [];
    for (const item of items) {
        if (!item.tags.length) untagged.push(item);
        for (const tag of item.tags) {
            if (!groups.has(tag.id)) groups.set(tag.id, { heading: tag.name, items: [] });
            groups.get(tag.id).items.push(item);
        }
    }
    const sorted = [...groups.values()].sort((a, b) => a.heading.toLowerCase().localeCompare(b.heading.toLowerCase()));
    return untagged.length ? [...sorted, { heading: 'No tag', items: untagged }] : sorted;
}

// Each language the snippets use, once, sorted
export const languagesOf = items => [...new Set(items.map(i => i.language).filter(Boolean))].sort();

// The snippets in language, or all of them when language is ''
export const byLanguage = (items, language) => (language ? items.filter(i => i.language === language) : items);
