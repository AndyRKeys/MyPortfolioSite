// One task in a list. Used by the Tasks page and the dashboard's Due now list.
import { el } from '../../utils/dom.js';
import { dueText, reminderText } from './task-format.js';

const STATE_CLASS = { overdue: 'is-overdue', today: 'is-today' };

function buildMeta(task) {
    const box = el('div', { className: 'task-meta' });
    const due = dueText(task);
    if (due) box.append(el('span', { className: 'task-due', textContent: due }));
    const reminder = reminderText(task);
    if (reminder) box.append(el('span', { className: 'task-reminder', textContent: reminder }));
    if (task.priority === 'high') box.append(el('span', { className: 'task-high', textContent: 'High priority' }));
    // Made by a routine (#552): ticking it moves the routine on to its next due date
    if (task.routine_id) {
        box.append(el('a', {
            className: 'routine-badge', href: `/admin/workspace/routines.html?routine=${encodeURIComponent(task.routine_id)}`,
            textContent: '↻ Routine', title: task.routine_title ? `From the routine "${task.routine_title}"` : 'From a routine',
        }));
    }
    task.tags.forEach(tag => box.append(el('span', { className: 'tag-chip', textContent: tag.name })));
    return box;
}

// onToggle(task, done) saves the tick and returns true, or false if it failed.
// Without onOpen, the title links to the task on the Tasks page.
export function buildTaskRow(task, { onToggle, onOpen }) {
    const row = el('li', { className: `task ${STATE_CLASS[task.due_state] || ''}` });

    const tick = el('label', { className: 'task-check' });
    const box = el('input', { type: 'checkbox', 'aria-label': `Done: ${task.title}` });
    let saving = false;
    function show(done) {
        box.checked = done;
        row.classList.toggle('is-done', done);
    }
    show(task.done);
    box.addEventListener('change', async () => {
        const done = box.checked;
        if (saving) { show(!done); return; }
        saving = true;
        show(done);
        if (!await onToggle(task, done)) show(!done);
        saving = false;
    });
    tick.append(box);

    const title = onOpen
        ? el('button', { type: 'button', className: 'task-title', textContent: task.title })
        : el('a', { href: `/admin/workspace/tasks.html?task=${task.id}`, className: 'task-title', textContent: task.title });
    if (onOpen) title.addEventListener('click', () => onOpen(task));

    const body = el('div', { className: 'task-body' });
    body.append(title, buildMeta(task));
    row.append(tick, body);
    return row;
}
