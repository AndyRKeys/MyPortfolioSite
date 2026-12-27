// Text and grouping for tasks. No DOM, so Node can test it:
// scripts/tests/test-workspace-format.mjs

const DAY = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', day: 'numeric', month: 'short', year: 'numeric' });
const WEEKDAY = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'short' });

const GROUPS = [
    { key: 'overdue', heading: 'Overdue' },
    { key: 'today',   heading: 'Today' },
    { key: 'later',   heading: 'Later' },
    { key: 'none',    heading: 'No date' },
    { key: 'done',    heading: 'Done' },
];

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// The UK date of a timestamp, e.g. "2 Jul 2026"
export function formatDay(timestamp) {
    return DAY.format(new Date(timestamp));
}

// A YYYY-MM-DD date with its weekday, e.g. "Fri 8 Jan 2027"
export function dayText(date) {
    return `${WEEKDAY.format(new Date(date))} ${formatDay(date)}`;
}

export function dueText(task) {
    if (task.due_state === 'overdue') return `${plural(task.days_overdue, 'day')} overdue`;
    if (task.due_state === 'today') return 'Due today';
    if (!task.due_date) return '';
    return dayText(task.due_date);
}

// A push reminder time (#549): only shown when there's a due date to send it on
export function reminderText({ reminder_time: time, due_date: date }) {
    return time && date ? `Reminder ${time}` : '';
}

// task.group is set to keep a task where it is after it's ticked
export function groupKey(task) {
    return task.group || (task.done ? 'done' : task.due_state);
}

// Keeps the order the API returned within each group
export function groupTasks(tasks) {
    return GROUPS
        .map(group => ({ ...group, tasks: tasks.filter(t => groupKey(t) === group.key) }))
        .filter(group => group.tasks.length);
}

// "Server, server ,," gives ["Server"]
export function parseTags(text) {
    const byName = new Map();
    text.split(',').map(name => name.trim()).filter(Boolean).forEach(name => {
        if (!byName.has(name.toLowerCase())) byName.set(name.toLowerCase(), name);
    });
    return [...byName.values()];
}

// Web addresses in the text, without the punctuation that follows them.
// A closing bracket is kept if the address has an opening one, as Wikipedia's do.
export function extractLinks(text) {
    const links = (text || '').match(/https?:\/\/[^\s<>"]+/gi) || [];
    const tidy = links.map(link => link.replace(link.includes('(') ? /[.,;:!?'\]]+$/ : /[).,;:!?'\]]+$/, ''));
    return [...new Set(tidy)].filter(url => URL.canParse(url));
}

export function countText({ open, overdue }) {
    if (!open) return 'No open tasks';
    return `${plural(open, 'open task')}${overdue ? `, ${overdue} overdue` : ''}`;
}
