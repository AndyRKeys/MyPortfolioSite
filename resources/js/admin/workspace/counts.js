// Counts for the dashboard and Workspace page, e.g. "5 open tasks, 1 overdue" and "3 notes"
import { api } from './api.js';
import { countText } from './task-format.js';

const noteText = ({ total }) => (total ? `${total} note${total === 1 ? '' : 's'}` : 'No notes yet');

// boxes: { tasks, notes }, either left out if not shown. A box keeps the
// description it already has if the counts can't be loaded.
export async function showCounts(boxes) {
    try {
        const summary = await api('GET', '/summary');
        if (boxes.tasks) boxes.tasks.textContent = countText(summary.tasks);
        if (boxes.notes) boxes.notes.textContent = noteText(summary.notes);
    } catch (err) {
        console.warn('[workspace] Could not load counts:', err.message);
    }
}

export function showTaskCounts(box) {
    return showCounts({ tasks: box });
}
