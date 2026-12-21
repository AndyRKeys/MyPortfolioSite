// "Due now" on the admin dashboard: overdue tasks, then today's (#548)
import { el } from '../../utils/dom.js';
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
        const today = formatDay(new Date());
        loadedOn = '';
        showTaskCounts(counts);
        alertBox.textContent = '';
        try {
            const due = await api('GET', '/tasks?due=now');
            list.replaceChildren(...due.slice(0, MAX_SHOWN).map(task => buildTaskRow(task, { onToggle: toggle })));
            link.textContent = due.length > MAX_SHOWN ? `All tasks (${due.length} due)` : 'All tasks';
            section.hidden = !due.length;
            loadedOn = today;
        } catch (err) {
            // Show the section, so a failure never looks like nothing being due
            section.hidden = false;
            list.replaceChildren();   // the old rows may say "Due today" about yesterday
            const reason = el('span');
            const again = el('button', { type: 'button', className: 'btn-secondary', textContent: 'Try again' });
            again.addEventListener('click', load);
            showError(reason, err);
            alertBox.replaceChildren("Couldn't load your tasks. ", reason, again);
        }
    }

    // Tomorrow's tasks are due once it's tomorrow. After a failed load, try again.
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && loadedOn !== formatDay(new Date())) load();
    });

    load();
}
