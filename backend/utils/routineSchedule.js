/**
 * Workspace routines (#552): date arithmetic and the daily job's time.
 * No database and no clock, so it is unit-tested on its own
 * (tests/utils/routineSchedule.test.js).
 */

export const ROUTINE_UNITS = Object.freeze(['day', 'week', 'month']);
export const ROUTINES_TIMEZONE = 'Europe/London';
export const DEFAULT_ROUTINES_TIME = '00:05';

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ENV_DAILY_RE = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/;
const pad = (n) => String(n).padStart(2, '0');

// YYYY-MM-DD → a UTC Date at midnight, or throws. Dates are calendar days,
// so UTC is used throughout: no clock change can move one.
function parseDay(date) {
  const m = DATE_RE.exec(String(date));
  if (!m) throw new Error(`Invalid date: ${date}`);
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (d.getUTCFullYear() !== Number(m[1]) || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) {
    throw new Error(`Invalid date: ${date}`);
  }
  return d;
}

const formatDay = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

/**
 * The due date `count` units after `date` (YYYY-MM-DD). Months keep the day
 * of the month, clamped to the month's last day: 31 Jan + 1 month is 28 Feb
 * (29 in a leap year). Routines always count from the due date, not from
 * when the task was done, so the schedule doesn't drift.
 */
export function addInterval(date, unit, count) {
  if (!ROUTINE_UNITS.includes(unit)) throw new Error(`Invalid interval unit: ${unit}`);
  if (!Number.isInteger(count) || count < 1) throw new Error(`Invalid interval count: ${count}`);
  const d = parseDay(date);
  if (unit === 'day' || unit === 'week') {
    d.setUTCDate(d.getUTCDate() + count * (unit === 'week' ? 7 : 1));
    return formatDay(d);
  }
  const months = d.getUTCMonth() + count;
  const year = d.getUTCFullYear() + Math.floor(months / 12);
  const month = months % 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return formatDay(new Date(Date.UTC(year, month, Math.min(d.getUTCDate(), lastDay))));
}

// Enough for a daily routine missed for years; a guard, never expected to be hit
const MAX_STEPS = 5000;

/**
 * The next due date once the task due on `due` is done on `today` (both
 * YYYY-MM-DD): one interval on from `due`, then on again past any due dates
 * that have already gone by, so a chore done late doesn't leave a string of
 * overdue tasks behind it. Every date is still a whole number of intervals
 * from the old one, so the schedule never drifts to the day it was done.
 */
export function nextDueAfter(due, unit, count, today) {
  parseDay(today);
  let next = addInterval(due, unit, count);
  for (let steps = 1; next <= today; steps++) {
    if (steps >= MAX_STEPS) throw new Error(`Too many intervals between ${due} and ${today}`);
    next = addInterval(next, unit, count);
  }
  return next;
}

/**
 * When the daily routines job runs, from WORKSPACE_ROUTINE_SCHEDULE (UK time).
 *   unset or empty   → on, at 00:05                   source 'default'
 *   'M H * * *'      → on, at H:M                      source 'env'
 *   'off'            → the daily job is not registered source 'off'
 *   anything else    → on, at 00:05                    source 'invalid' (logged as a warning)
 * Only once a day is understood, so the Stats page can tell when a run is late.
 */
export function routineSchedule(raw) {
  const value = String(raw ?? '').trim();
  const fallback = (source) => ({ enabled: true, time: DEFAULT_ROUTINES_TIME, cron: '5 0 * * *', source });
  if (!value) return fallback('default');
  if (value.toLowerCase() === 'off') return { enabled: false, time: null, cron: null, source: 'off' };
  const match = ENV_DAILY_RE.exec(value);
  if (match) {
    const m = Number(match[1]);
    const h = Number(match[2]);
    if (m < 60 && h < 24) return { enabled: true, time: `${pad(h)}:${pad(m)}`, cron: `${m} ${h} * * *`, source: 'env' };
  }
  return fallback('invalid');
}
