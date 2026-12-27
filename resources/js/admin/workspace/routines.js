// The Routines page (#552): recurring chores that create a task when they
// come due. The daily job on the server makes the tasks; Run now makes one
// straight away; ticking the task on the Tasks page moves the routine on.
// Built on the shared item page and editor (#551).
import { el } from '../../utils/dom.js';
import { api, showError } from './api.js';
import { initItemPage } from './item-page.js';
import { intervalText, nextDueText, leadText, routineReminderText } from './routine-format.js';

const ukToday = () => new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date());

const FIELDS = [
    { key: 'title', label: 'Title', maxlength: 200, required: true },
    { key: 'interval_count', label: 'Every', type: 'number', min: 1, max: 365, default: 1 },   // checkRoutine says what's wrong
    { key: 'interval_unit', label: 'Unit', type: 'select', default: 'month',
        options: [{ value: 'day', label: 'Days' }, { value: 'week', label: 'Weeks' }, { value: 'month', label: 'Months' }] },
    { key: 'next_due', label: 'Next due date', type: 'date', required: true, default: ukToday,
        hint: 'Later dates count from this one. Months ending on the 31st move to the month\'s last day.' },
    { key: 'lead_days', label: 'Make the task this many days early', type: 'number', min: 0, max: 90, default: 0, blank: 0 },
    { key: 'reminder_time', label: 'Reminder time', type: 'time', hint: 'Copied into each task. Sent on the due date.' },
    { key: 'details', label: 'Details', multiline: true, rows: 3, maxlength: 10000,
        hint: 'Copied into each task.' },
];

const isWhole = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;

// The server says the same; checking here saves a round trip
function checkRoutine({ interval_count: count, lead_days: lead }) {
    if (!isWhole(count, 1, 365)) return { key: 'interval_count', message: 'Every: use a whole number from 1 to 365.' };
    if (!isWhole(lead, 0, 90)) return { key: 'lead_days', message: 'Days early: use a whole number from 0 to 90.' };
    return null;
}

export function initWorkspaceRoutines() {
    const status = document.getElementById('routine-status');
    const alertBox = document.getElementById('routine-alert');
    let page = null;

    // Run now, Pause and Resume: one request, then the list is reloaded
    async function act(request, done, button) {
        status.textContent = '';
        alertBox.textContent = '';
        button.disabled = true;
        try {
            const result = await request();
            status.textContent = done(result);
            await page.reload();
        } catch (err) {
            button.disabled = false;
            showError(alertBox, err, 'routine');
        }
    }

    function runNow(routine, button) {
        act(() => api('POST', `/routines/${routine.id}/run-now`),
            r => (r.created ? `Task added for "${routine.title}".` : `"${routine.title}" already has a task for that date.`), button);
    }

    function setActive(routine, active, button) {
        act(() => api('PATCH', `/routines/${routine.id}`, { active }),
            () => `${active ? 'Resumed' : 'Paused'} "${routine.title}".`, button);
    }

    function buildRow(routine, { open, isOpen }) {
        const row = el('li', { className: `note-row routine-row${routine.active ? '' : ' is-paused'}` });
        if (isOpen(routine.id)) row.setAttribute('aria-current', 'true');

        const head = el('div', { className: 'snippet-head' });
        const title = el('button', { type: 'button', className: 'note-title routine-title', textContent: routine.title });
        title.addEventListener('click', () => open(routine));
        head.append(title);
        if (!routine.active) head.append(el('span', { className: 'routine-paused', textContent: 'Paused' }));
        row.append(head);

        const schedule = el('div', { className: 'task-meta routine-schedule' });
        schedule.append(
            el('span', { className: 'routine-interval', textContent: intervalText(routine) }),
            el('span', { className: 'routine-next', textContent: nextDueText(routine) }),
        );
        const lead = leadText(routine);
        if (lead) schedule.append(el('span', { textContent: lead }));
        const reminder = routineReminderText(routine);
        if (reminder) schedule.append(el('span', { className: 'routine-reminder', textContent: reminder }));
        routine.tags.forEach(tag => schedule.append(el('span', { className: 'tag-chip', textContent: tag.name })));
        row.append(schedule);

        const actions = el('div', { className: 'routine-actions' });
        if (routine.open_task_id) {
            actions.append(el('a', {
                className: 'routine-task-link', href: `/admin/workspace/tasks.html?task=${encodeURIComponent(routine.open_task_id)}`,
                textContent: 'Open task',
            }));
        } else {
            const run = el('button', {
                type: 'button', className: 'btn-secondary routine-run', textContent: 'Run now', 'aria-label': `Run ${routine.title} now`,
            });
            run.addEventListener('click', () => runNow(routine, run));
            actions.append(run);
        }
        const toggle = el('button', {
            type: 'button', className: 'btn-secondary routine-toggle', textContent: routine.active ? 'Pause' : 'Resume',
            'aria-label': `${routine.active ? 'Pause' : 'Resume'} ${routine.title}`,
        });
        toggle.addEventListener('click', () => setActive(routine, !routine.active, toggle));
        actions.append(toggle);
        row.append(actions);
        return row;
    }

    page = initItemPage({
        thing: 'routine',
        things: 'routines',
        path: '/routines',
        ids: {
            list: 'routine-list', area: 'routine-editor-area', status: 'routine-status', alert: 'routine-alert',
            search: 'routine-search', tagFilter: 'routine-tag-filter', newButton: 'new-routine',
        },
        editor: { fields: FIELDS, check: checkRoutine },
        render(items, ctx) {
            const rows = el('ul', { className: 'task-list' });
            rows.append(...items.map(routine => buildRow(routine, ctx)));
            return [rows];
        },
    });
}
