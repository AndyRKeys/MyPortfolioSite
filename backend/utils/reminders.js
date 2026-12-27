/**
 * Push reminders (#549 part 3): plain functions, "send what's due at time T".
 * The once-a-minute tick (utils/remindersJob.js) calls them; an outside
 * scheduler could call the same functions.
 *
 *   sendDueReminders(now, { zone })         each open task due today whose
 *                                 reminder time has come, once (any later tick
 *                                 the same local day catches up; never the next day)
 *   sendMorningSummaryIfDue(now, { zone })  at the summary time (catching up for
 *                                 up to SUMMARY_CATCH_UP_MS, same local day): the summary,
 *                                 with the held events, the trips line and
 *                                 trip-upcoming (#731) folded in; with the summary
 *                                 off, one push per switched-on kind
 *
 * Exactly once through notification_sends (utils/notificationSends.js). Times
 * are local to `zone`, the zone the owner is in (#731, utils/tripZone.js;
 * Europe/London when not given), so clock changes are handled. for_date is the
 * local date in that zone: crossing zones can make a summary come early, late
 * or not at all that day, but never twice for one local date. Never throws.
 *
 * Titles go in the (end-to-end encrypted) push payload, never in a log line:
 *   [reminders] sent|skipped|failed — kind=… count=… zone=… reason=…
 */
import { pool } from '../db/pool.js';
import { logger } from './logger.js';
import { sendToAllDevices } from './push.js';
import { readPushSettings } from './pushSettings.js';
import { NOTIFY_KINDS, claimSend, claimQueued, finishSends, stateFor } from './notificationSends.js';
import { tripsSummaryLine, claimUpcomingTrips, upcomingSummaryLine, buildUpcomingMessage, buildTripsSummaryMessage } from './tripReminders.js';
import {
  REMINDER_MAX_ATTEMPTS, REMINDERS_PER_TICK, SUMMARY_CATCH_UP_MS, SUMMARY_TITLES_MAX, REMINDER_TTL_S, SUMMARY_TTL_S,
} from './constants.js';

const LOG = '[reminders]';
const TASKS_URL = '/admin/workspace/tasks.html';
const DAY_MS = 24 * 60 * 60 * 1000;

const HOME_ZONE = 'Europe/London';

// One formatter per zone (building one is slow; a tick runs every minute)
const clockFormats = new Map();
function clockFormat(zone) {
  let f = clockFormats.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    clockFormats.set(zone, f);
  }
  return f;
}

// ── Pure parts

/** The local date and time of an instant in an IANA zone: { date: 'YYYY-MM-DD', time: 'HH:MM' }. */
export function localClock(now, zone) {
  const part = Object.fromEntries(clockFormat(zone).formatToParts(now).map((p) => [p.type, p.value]));
  return { date: `${part.year}-${part.month}-${part.day}`, time: `${part.hour}:${part.minute}` };
}

/** The UK date and time of an instant. */
export const ukClock = (now) => localClock(now, HOME_ZONE);

const minutesOf = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** Whether the summary is due: from its time until SUMMARY_CATCH_UP_MS later, the same local day only. */
export function summaryDue(summaryTime, now, zone = HOME_ZONE) {
  const nowMin = minutesOf(localClock(now, zone).time);
  const start = minutesOf(summaryTime);
  if (nowMin < start) return 'not-yet';
  return nowMin < start + SUMMARY_CATCH_UP_MS / 60000 ? 'due' : 'too-late';
}

/** 'A, B, C and 2 more' */
export function listTitles(titles, max = SUMMARY_TITLES_MAX) {
  const shown = titles.slice(0, max).join(', ');
  return titles.length > max ? `${shown} and ${titles.length - max} more` : shown;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function buildReminderMessage({ id, title, details }) {
  return {
    title, body: String(details ?? '').trim() || 'Due today', url: TASKS_URL, tag: `task-${id}`, kind: NOTIFY_KINDS.taskReminder,
  };
}

/** The summary, or null when there is nothing to say. */
export function buildSummaryMessage({
  todayCount, overdueCount, titles, routineTitles = [], overdueTitles = [], tripsLine = null, upcomingLine = null,
}) {
  if (!todayCount && !overdueCount && !routineTitles.length && !overdueTitles.length && !tripsLine && !upcomingLine) return null;
  const counts = [todayCount ? `${plural(todayCount, 'task')} today` : '', overdueCount ? `${overdueCount} overdue` : '']
    .filter(Boolean).join(', ');
  const lines = [counts || 'Nothing due today'];
  if (titles.length) lines.push(listTitles(titles));
  if (tripsLine) lines.push(tripsLine);
  if (upcomingLine) lines.push(upcomingLine);
  if (routineTitles.length) lines.push(`New from routines: ${listTitles(routineTitles)}`);
  if (overdueTitles.length) lines.push(`Overdue: ${listTitles(overdueTitles)}`);
  return { title: 'Morning summary', body: lines.join('\n'), url: TASKS_URL, tag: NOTIFY_KINDS.summary, kind: NOTIFY_KINDS.summary };
}

const EVENT_TITLES = { [NOTIFY_KINDS.routineTask]: 'New from routines', [NOTIFY_KINDS.taskOverdue]: 'Now overdue' };

export function buildEventMessage(kind, titles) {
  return { title: EVENT_TITLES[kind], body: listTitles(titles), url: TASKS_URL, tag: kind, kind };
}

// ── Sending

const zero = { due: 0, sent: 0, failed: 0, skipped: 0 };

async function trySend(send, message, env, ttl) {
  try {
    return await send(message, { env, ttl });
  } catch (err) {
    logger.error({ err: err?.message }, `${LOG} failed — kind=${message.kind} reason=send-threw`);
    return { status: 'failed', reason: 'error' };
  }
}

/** Task reminders due at `now`. Returns { due, sent, failed, skipped }. Never throws. */
export async function sendDueReminders(now, {
  zone = HOME_ZONE, db = pool, env = process.env, send = sendToAllDevices, readSettings = readPushSettings,
} = {}) {
  const kind = NOTIFY_KINDS.taskReminder;
  try {
    const settings = await readSettings({ env, db });
    if (!settings.taskReminders) return { ...zero };
    const { date, time } = localClock(now, zone);
    const { rows: tasks } = await db.query(
      `SELECT t.id, t.title, t.details FROM workspace_tasks t
       WHERE NOT t.done AND t.due_date = $1::date AND t.reminder_time IS NOT NULL AND t.reminder_time <= $2::time
         AND NOT EXISTS (SELECT 1 FROM notification_sends n
                         WHERE n.kind = $3 AND n.item_id = t.id AND n.for_date = $1::date
                           AND (n.state <> 'failed' OR n.attempts >= $4))
       ORDER BY t.reminder_time, t.id
       LIMIT $5`,
      [date, time, kind, REMINDER_MAX_ATTEMPTS, REMINDERS_PER_TICK],
    );
    const out = { ...zero, due: tasks.length };
    for (const task of tasks) {
      const id = await claimSend(db, { kind, itemId: task.id, forDate: date });
      if (!id) continue;   // another tick has it
      const state = stateFor(await trySend(send, buildReminderMessage(task), env, REMINDER_TTL_S));
      await finishSends(db, [id], state);
      out[state] += 1;
    }
    if (out.sent) logger.info(`${LOG} sent — kind=${kind} count=${out.sent} zone=${zone}`);
    if (out.failed) logger.warn(`${LOG} failed — kind=${kind} count=${out.failed} zone=${zone} reason=no-device-took-it`);
    if (out.skipped) logger.info(`${LOG} skipped — kind=${kind} count=${out.skipped} zone=${zone} reason=nowhere-to-send`);
    return out;
  } catch (err) {
    logger.error({ err: err?.message }, `${LOG} failed — kind=${kind} count=0 zone=${zone} reason=error`);
    return { ...zero, error: true };
  }
}

// Open tasks, routine still active (or none): the events worth telling about (R6)
async function liveTitles(db, ids) {
  if (!ids.length) return new Map();
  const { rows } = await db.query(
    `SELECT t.id, t.title FROM workspace_tasks t
     WHERE t.id = ANY($1::uuid[]) AND NOT t.done
       AND (t.routine_id IS NULL OR EXISTS (SELECT 1 FROM workspace_routines r WHERE r.id = t.routine_id AND r.active))
     ORDER BY t.due_date NULLS LAST, t.created_at, t.id`,
    [ids],
  );
  return new Map(rows.map((r) => [r.id, r.title]));
}

/** The events of one kind, claimed: { live: [{ rowId, title }], dropped: [rowId] } */
async function takeEvents(db, kind, claimed, enabled) {
  if (!enabled) return { live: [], dropped: claimed.map((c) => c.id) };
  const titles = await liveTitles(db, claimed.map((c) => c.itemId));
  const live = [];
  const dropped = [];
  for (const c of claimed) {
    if (titles.has(c.itemId)) live.push({ rowId: c.id, title: titles.get(c.itemId) });
    else dropped.push(c.id);
  }
  return { live, dropped };
}

async function summaryCounts(db, date) {
  const { rows } = await db.query(
    `SELECT title, due_date < $1::date AS overdue FROM workspace_tasks
     WHERE NOT done AND due_date <= $1::date
     ORDER BY due_date < $1::date DESC, array_position(ARRAY['high', 'normal', 'low'], priority), due_date, created_at, id`,
    [date],
  );
  return {
    todayCount: rows.filter((r) => !r.overdue).length,
    overdueCount: rows.filter((r) => r.overdue).length,
    titles: rows.map((r) => r.title),
  };
}

/**
 * The morning summary and the held events, if due at `now`. Returns { result }:
 * not-yet | too-late | already | empty | sent | failed | skipped | error. Never throws.
 */
export async function sendMorningSummaryIfDue(now, {
  zone = HOME_ZONE, db = pool, env = process.env, send = sendToAllDevices, readSettings = readPushSettings,
} = {}) {
  const kind = NOTIFY_KINDS.summary;
  try {
    const settings = await readSettings({ env, db });
    const due = summaryDue(settings.summaryTime, now, zone);
    if (due !== 'due') {
      logger.debug(`${LOG} tick — kind=${kind} result=${due} zone=${zone}`);
      return { result: due };
    }
    // Once per local date in this zone (a zone change can reach a date already done)
    const { date } = localClock(now, zone);
    const summaryId = await claimSend(db, { kind, forDate: date });
    if (!summaryId) return { result: 'already' };

    // Held events (D10): drained every summary time, sent only if switched on
    const routine = await takeEvents(db, NOTIFY_KINDS.routineTask, await claimQueued(db, NOTIFY_KINDS.routineTask), settings.routineEvents);
    let overdue = { live: [], dropped: [] };
    if (settings.overdueEvents) {
      const yesterday = new Date(Date.parse(`${date}T12:00:00Z`) - DAY_MS).toISOString().slice(0, 10);
      const { rows } = await db.query(
        'SELECT id, title FROM workspace_tasks WHERE NOT done AND due_date = $1::date ORDER BY created_at, id', [yesterday]);
      for (const t of rows) {
        const rowId = await claimSend(db, { kind: NOTIFY_KINDS.taskOverdue, itemId: t.id, forDate: date });
        if (rowId) overdue.live.push({ rowId, title: t.title });
      }
    }
    const dropped = [...routine.dropped, ...overdue.dropped];
    await finishSends(db, dropped, 'skipped');

    // Trips (#731): the line for bookings in the next 24 h, and trips starting
    // in tripUpcomingDays (claimed once per local date)
    const tripsLine = settings.tripSummary ? await tripsSummaryLine(db, now, zone) : null;
    const upcoming = settings.tripUpcoming ? await claimUpcomingTrips(db, now, zone, settings.tripUpcomingDays) : [];
    const upcomingRows = upcoming.map((t) => t.rowId);

    // What goes out: [{ message, rows }]; extra rows are finished with their message
    const batches = [];
    if (settings.morningSummary) {
      const message = buildSummaryMessage({
        ...(await summaryCounts(db, date)),
        routineTitles: routine.live.map((e) => e.title),
        overdueTitles: overdue.live.map((e) => e.title),
        tripsLine,
        upcomingLine: upcomingSummaryLine(upcoming, settings.tripUpcomingDays),
      });
      if (message) batches.push({ message, rows: [summaryId, ...routine.live.map((e) => e.rowId), ...overdue.live.map((e) => e.rowId), ...upcomingRows] });
    } else {
      for (const [k, ev] of [[NOTIFY_KINDS.routineTask, routine], [NOTIFY_KINDS.taskOverdue, overdue]]) {
        if (ev.live.length) batches.push({ message: buildEventMessage(k, ev.live.map((e) => e.title)), rows: ev.live.map((e) => e.rowId) });
      }
      if (tripsLine) {
        const rowId = await claimSend(db, { kind: NOTIFY_KINDS.tripSummary, forDate: date });
        if (rowId) batches.push({ message: buildTripsSummaryMessage(tripsLine), rows: [rowId] });
      }
      if (upcoming.length) batches.push({ message: buildUpcomingMessage(upcoming, settings.tripUpcomingDays), rows: upcomingRows });
    }
    if (!batches.length) {
      await finishSends(db, [summaryId], 'skipped');
      logger.info(`${LOG} skipped — kind=${kind} count=0 zone=${zone} reason=empty dropped=${dropped.length}`);
      return { result: 'empty' };
    }

    const states = [];
    for (const { message, rows } of batches) {
      const state = stateFor(await trySend(send, message, env, SUMMARY_TTL_S));
      await finishSends(db, rows, state);
      states.push(state);
      const line = `${LOG} ${state} — kind=${message.kind} count=${rows.length} zone=${zone}`;
      if (state === 'failed') logger.warn(line); else logger.info(line);
    }
    // Summary off: its row only marks the day done, unless a send failed (then retried)
    if (!settings.morningSummary) await finishSends(db, [summaryId], states.includes('failed') ? 'failed' : 'skipped');
    const result = states.includes('sent') ? 'sent' : (states.includes('failed') ? 'failed' : 'skipped');
    return { result };
  } catch (err) {
    logger.error({ err: err?.message }, `${LOG} failed — kind=${kind} count=0 zone=${zone} reason=error`);
    return { result: 'error' };
  }
}
