// Task counts, e.g. "5 open tasks, 1 overdue", for the dashboard and Workspace page
import { api } from './api.js';
import { countText } from './task-format.js';

// box keeps the description it already has if the counts can't be loaded
export async function showTaskCounts(box) {
    try {
        box.textContent = countText((await api('GET', '/summary')).tasks);
    } catch (err) {
        console.warn('[workspace] Could not load task counts:', err.message);
    }
}
