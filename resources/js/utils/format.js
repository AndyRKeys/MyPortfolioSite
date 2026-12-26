// ── Number formatting shared by admin pages
// formatBytes(1.4e9) → "1.4 GB" — decimal units like df -H, one decimal place.
// Not a number → "—".
const UNITS = ['KB', 'MB', 'GB', 'TB', 'PB'];

export function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '—';
    if (bytes < 1000) return `${bytes} B`;
    let value = bytes;
    let unit = -1;
    // Step up while the value would round to 1000.0 in this unit
    do { value /= 1000; unit += 1; } while (value >= 999.95 && unit < UNITS.length - 1);
    return `${value.toFixed(1)} ${UNITS[unit]}`;
}

// ── Markdown to plain text, for short previews in lists (#682)
// Simple on purpose: drops heading lines, quote and list markers, rules and code
// fences, keeps the text of links, images and emphasis, and joins it all
// into one line. The result is text: show it with textContent, never innerHTML.
export function markdownToPlainText(md) {
    return String(md || '')
        .replace(/```[\s\S]*?(?:```|$)/g, ' ')            // code fences
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')          // images → alt text
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')           // links → their text
        .replace(/^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/gm, '') // rules
        .replace(/^\s{0,3}#{1,6}\s.*$/gm, '')              // heading lines (section names add nothing)
        .replace(/^\s{0,3}>\s?/gm, '')                     // quotes
        .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')         // list markers
        .replace(/(\*\*|__)(.+?)\1/g, '$2')                // bold
        .replace(/(^|[^\w*])[*_](\S(?:[^*_\n]*\S)?)[*_](?=$|[^\w*])/gm, '$1$2') // italics
        .replace(/`([^`]*)`/g, '$1')                       // inline code
        .replace(/\s+/g, ' ')
        .trim();
}
