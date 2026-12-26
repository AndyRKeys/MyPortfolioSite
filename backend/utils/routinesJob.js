/**
 * Workspace routines daily job (#552).
 *
 * Once a day (WORKSPACE_ROUTINE_SCHEDULE, default 00:05 UK time) every active
 * routine whose next due date, less its lead days, has come gets its task
 * (utils/workspaceRoutines.js). It also runs once at boot, so a day the server
 * was down is caught up. Running twice is harmless: the database refuses a
 * second task for the same routine and due date.
 *
 * Registered from scheduler.js (startRoutinesJob), separate from the AI drafts
 * job. Each run's result is kept in app_settings (workspace_routines_last_run)
 * for the Stats page's Scheduled jobs panel (utils/jobStatus.js).
 *
 * Each task it makes is queued as a "routine added a task" event (#549), held
 * in notification_sends until the morning summary time (utils/reminders.js).
 * Run now (routes/workspace/routines.js) queues none: the owner pressed it.
 *
 * Log prefix: [scheduler/routines]
 */
import cron from 'node-cron';
import { pool } from '../db/pool.js';
import { logger } from './logger.js';
import { logAudit } from './audit.js';
import { ukDate } from './ukDate.js';
import { makeDueTasks } from './workspaceRoutines.js';
import { queueEvent, NOTIFY_KINDS } from './notificationSends.js';
import { routineSchedule, ROUTINES_TIMEZONE } from './routineSchedule.js';

export const ROUTINES_LAST_RUN_KEY = 'workspace_routines_last_run';
// Audit rows for tasks the job makes: no request, so the job is the actor
const JOB_ACTOR = { headers: {}, socket: {}, user: { sub: 'routines-job' } };
const ERROR_MAX = 200;

let routinesTask = null;
let running = false;

async function recordRun(entry, db) {
  try {
    await db.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [ROUTINES_LAST_RUN_KEY, JSON.stringify(entry)],
    );
  } catch (err) {
    logger.warn({ err: err.message, result: entry.result }, '[scheduler/routines] could not record the run result');
  }
}

/**
 * One run. trigger: 'schedule' | 'boot'. Never throws.
 * Returns { result: 'ok' | 'failed' | 'overlap', checked?, due?, created? }.
 */
export async function runRoutinesJob({ now = new Date(), trigger = 'schedule', db = pool } = {}) {
  if (running) {
    logger.warn({ trigger }, '[scheduler/routines] run skipped — the previous run is still going');
    return { result: 'overlap' };
  }
  running = true;
  const today = ukDate(now);
  try {
    logger.info({ trigger, today }, '[scheduler/routines] run started');
    const { checked, due, created } = await makeDueTasks(today, db);
    for (const task of created) {
      logger.info({ routineId: task.routine_id, taskId: task.id, due: task.due_date }, '[scheduler/routines] task created');
      await logAudit(JOB_ACTOR, 'workspace.routine.task', 'task', task.id, { title: task.title, routine: task.routine_id });
      // #549: held until the summary time; a failure here never fails the run
      try {
        await queueEvent(db, { kind: NOTIFY_KINDS.routineTask, itemId: task.id, forDate: today });
      } catch (err) {
        logger.warn({ err: err.message, taskId: task.id }, `[scheduler/routines] could not queue the routine event — taskId=${task.id}`);
      }
    }
    logger.info({ trigger, today, checked, due, created: created.length, alreadyThere: due - created.length },
      `[scheduler/routines] run finished — ${checked} active routine(s) checked, ${created.length} task(s) created`);
    const summary = { result: 'ok', checked, due, created: created.length };
    await recordRun({ ...summary, trigger, at: now.toISOString() }, db);
    return summary;
  } catch (err) {
    logger.error({ err: err.message, trigger, today }, '[scheduler/routines] run failed — no tasks were created by this run');
    await recordRun({ result: 'failed', trigger, at: now.toISOString(), error: String(err.message).slice(0, ERROR_MAX) }, db);
    return { result: 'failed' };
  } finally {
    running = false;
  }
}

/**
 * Registers the daily job and starts a catch-up run (not awaited). Never
 * throws. Returns the cron task, or null if switched off or it couldn't be
 * registered.
 */
export function startRoutinesJob({ env = process.env } = {}) {
  const schedule = routineSchedule(env.WORKSPACE_ROUTINE_SCHEDULE);
  if (schedule.source === 'invalid') {
    logger.warn({ value: String(env.WORKSPACE_ROUTINE_SCHEDULE).slice(0, 40), time: schedule.time },
      '[scheduler/routines] WORKSPACE_ROUTINE_SCHEDULE is not a once-a-day "M H * * *" cron or "off" — using the default time');
  }
  if (!schedule.enabled) {
    logger.warn('[scheduler/routines] daily job switched off (WORKSPACE_ROUTINE_SCHEDULE=off) — routines make tasks only with Run now');
    return null;
  }
  routinesTask?.stop();
  routinesTask?.destroy?.();
  try {
    routinesTask = cron.schedule(schedule.cron, () => runRoutinesJob({ trigger: 'schedule' }), {
      timezone: ROUTINES_TIMEZONE, name: 'workspace-routines', noOverlap: true,
    });
  } catch (err) {
    routinesTask = null;
    logger.error({ err: err.message }, '[scheduler/routines] could not register the job — routines will not make tasks on their own');
    return null;
  }
  const nextRunAt = routinesTask.getNextRun?.()?.toISOString?.() ?? null;
  logger.info({ time: schedule.time, source: schedule.source, timezone: ROUTINES_TIMEZONE, nextRunAt }, '[scheduler/routines] job scheduled');
  runRoutinesJob({ trigger: 'boot' });
  return routinesTask;
}

/**
 * For the Stats page: { schedule, lastRun } (lastRun null if none recorded).
 * Throws on a database error.
 */
export async function readRoutinesJobStatus({ env = process.env, db = pool } = {}) {
  const schedule = routineSchedule(env.WORKSPACE_ROUTINE_SCHEDULE);
  const { rows } = await db.query('SELECT value FROM app_settings WHERE key = $1', [ROUTINES_LAST_RUN_KEY]);
  let lastRun = null;
  try {
    const v = rows[0] ? JSON.parse(rows[0].value) : null;
    if (v && typeof v === 'object' && typeof v.result === 'string') lastRun = v;
  } catch { /* unreadable: treated as none */ }
  return { schedule, lastRun };
}
