// Text for the Routines page (#552). No DOM, so
// scripts/tests/test-workspace-format.mjs can test it under Node.
import { dayText } from './task-format.js';

const UNIT = { day: 'day', week: 'week', month: 'month' };

// "Every day", "Every 2 weeks", "Every 3 months"
export function intervalText({ interval_unit: unit, interval_count: count }) {
    const word = UNIT[unit] || unit;
    return count === 1 ? `Every ${word}` : `Every ${count} ${word}s`;
}

// "Next due Fri 8 Jan 2027"
export function nextDueText(routine) {
    return `Next due ${dayText(routine.next_due)}`;
}

// When the task appears, if that isn't the due date itself: "Task made 7 days early"
export function leadText({ lead_days: days }) {
    if (!days) return '';
    return `Task made ${days} day${days === 1 ? '' : 's'} early`;
}

// Its push reminder time, copied into each task (#549): "Reminder 07:00"
export function routineReminderText({ reminder_time: time }) {
    return time ? `Reminder ${time}` : '';
}

// The hub's count: "3 routines, 1 paused", "1 routine", "No routines yet"
export function routineCountText({ active = 0, paused = 0 }) {
    const total = active + paused;
    if (!total) return 'No routines yet';
    return `${total} routine${total === 1 ? '' : 's'}${paused ? `, ${paused} paused` : ''}`;
}
