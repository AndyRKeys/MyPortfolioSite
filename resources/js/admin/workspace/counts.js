// Counts for the dashboard and Workspace page, e.g. "5 open tasks, 1 overdue" and "3 notes"
import { api } from './api.js';
import { countText } from './task-format.js';
import { routineCountText } from './routine-format.js';

// "3 notes", "1 snippet", "No bookmarks yet"
const totalText = (word) => ({ total }) => (total ? `${total} ${word}${total === 1 ? '' : 's'}` : `No ${word}s yet`);
const TOTALS = {
    notes: totalText('note'), snippets: totalText('snippet'), bookmarks: totalText('bookmark'), routines: routineCountText,
};

// boxes: { tasks, notes, snippets, bookmarks, routines }, any left out if not shown. A box keeps the
// description it already has if the counts can't be loaded.
export async function showCounts(boxes) {
    try {
        const summary = await api('GET', '/summary');
        if (boxes.tasks) boxes.tasks.textContent = countText(summary.tasks);
        for (const [app, text] of Object.entries(TOTALS)) {
            if (boxes[app] && summary[app]) boxes[app].textContent = text(summary[app]);
        }
    } catch (err) {
        console.warn('[workspace] Could not load counts:', err.message);
    }
}

export function showTaskCounts(box) {
    return showCounts({ tasks: box });
}
