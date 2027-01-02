// The trip page's gap notices and At a glance box (#759). The rules are
// plan.js (findGaps, glanceCounts) and the words format.js (gapText,
// glanceLines), both tested with node --test; this file only draws them.
import { el } from '../../utils/dom.js';
import { gapText, glanceLines } from './format.js';
import { glanceCounts } from './plan.js';

// gaps: findGaps's list. The container is a list, hidden with no gaps.
export function renderGaps(container, gaps) {
    container.hidden = !gaps.length;
    container.replaceChildren(...gaps.map(gap => el('li', { className: `trip-gap is-${gap.kind}`, textContent: gapText(gap) })));
}

// settings: GET /api/push/settings, or null when it couldn't be read (the
// reminders line is then left out). Hidden with nothing to show.
export function renderGlance(container, { trip, bookings, now, today, settings }) {
    const lines = glanceLines(glanceCounts(trip, bookings, now, settings?.tripCheckinLeadMin, today), settings);
    container.hidden = !lines.length;
    const grid = el('dl', { className: 'trip-glance-grid' });
    for (const { label, value } of lines) {
        const item = el('div', { className: 'trip-glance-item' });
        const term = el('dt', { className: 'trip-glance-label', textContent: label });
        // Read as "Nights booked: 9 of 10"; the colon is for the text, not the eye
        term.append(el('span', { className: 'trip-glance-colon', textContent: ': ' }));
        item.append(term, el('dd', { className: 'trip-glance-value', textContent: value }));
        grid.append(item);
    }
    container.replaceChildren(el('h3', { className: 'trip-glance-heading', textContent: 'At a glance' }), grid);
}
