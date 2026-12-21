// "Due now" on the admin dashboard: overdue tasks, then today's (#548)
import { api, showError } from './api.js';
import { showTaskCounts } from './counts.js';
import { buildTaskRow } from './task-row.js';
import { formatDay } from './task-format.js';

const MAX_SHOWN = 5;

export function initDueNow() {
    const section = document.getElementById('due-now');
    const list = document.getElementById('due-now-list');
    const link = document.getElementById('due-now-all');
    const alertBox = document.getElementById('due-now-alert');
    const counts = document.getElementById('workspace-counts');
    let loadedOn = '';

    async function toggle(task, done) {
        alertBox.textContent = '';
        try {
            await api('PATCH', `/tasks/${task.id}`, { done });
        } catch (err) {
            showError(alertBox, err);
            return false;
        }
        showTaskCounts(counts);
        return true;
    }

    async function load() {
        loadedOn = formatDay(new Date());
        showTaskCounts(counts);
        alertBox.textContent = '';
        try {
            const due = await api('GET', '/tasks?due=now');
            list.replaceChildren(...due.slice(0, MAX_SHOWN).map(task => buildTaskRow(task, { onToggle: toggle })));
            link.textContent = due.length > MAX_SHOWN ? `All tasks (${due.length} due)` : 'All tasks';
            section.hidden = !due.length;
        } catch (err) {
            // Show the section, so a failure never looks like nothing being due
            section.hidden = false;
            const reason = document.createElement('span');
            showError(reason, err);
            alertBox.replaceChildren("Couldn't load your tasks. ", reason);
        }
    }

    // Tomorrow's tasks are due once it's tomorrow
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && loadedOn !== formatDay(new Date())) load();
    });

    load();
}
