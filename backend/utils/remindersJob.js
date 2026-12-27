/**
 * The push reminders tick (#549 part 3): one node-cron job, every minute, UK
 * time (Europe/London). It works out the zone the owner is in once per tick
 * (#731, utils/tripZone.js) and passes it to the plain functions in
 * utils/reminders.js (task reminders, then the morning summary and held
 * events), which read their clock times in it; exactly-once is
 * theirs (notification_sends), so a double tick or a restart is harmless. There
 * is no boot run: the first tick comes within a minute and catches up.
 *
 * Registered at boot by server.js through scheduler.js (startRemindersJob).
 *
 * Log prefixes: [reminders/job] (registration, overlap, failure); a quiet tick
 * logs `[reminders] tick — zone=<IANA> …` at debug only.
 */
import cron from 'node-cron';
import { logger } from './logger.js';
import { sendDueReminders, sendMorningSummaryIfDue } from './reminders.js';
import { currentZone } from './tripZone.js';

export const REMINDERS_CRON = '* * * * *';
export const REMINDERS_TIMEZONE = 'Europe/London';

let remindersTask = null;
let running = false;

/**
 * One tick. Returns { result: 'ok', reminders, summary } | { result: 'overlap' }
 * | { result: 'failed' }. Never throws. The senders and findZone can be injected (tests).
 */
export async function runRemindersTick({
  now = new Date(), findZone = currentZone, sendReminders = sendDueReminders, sendSummary = sendMorningSummaryIfDue, ...deps
} = {}) {
  if (running) {
    logger.warn('[reminders/job] tick skipped — the previous tick is still going');
    return { result: 'overlap' };
  }
  running = true;
  try {
    // Once per tick, so every sender reads the same clock (never throws)
    const zone = await findZone(now, deps);
    const reminders = await sendReminders(now, { ...deps, zone });
    const summary = await sendSummary(now, { ...deps, zone });
    // Trip reminders (#731 Task 7) slot in here, with the same { ...deps, zone }
    logger.debug(`[reminders] tick — zone=${zone} due=${reminders?.due ?? 0} sent=${reminders?.sent ?? 0} summary=${summary?.result ?? 'none'}`);
    return { result: 'ok', reminders, summary };
  } catch (err) {
    logger.error({ err: err?.message }, '[reminders/job] tick failed');
    return { result: 'failed' };
  } finally {
    running = false;
  }
}

/** Registers the every-minute job (replacing any earlier one). Never throws; null if it couldn't. */
export function startRemindersJob() {
  remindersTask?.stop();
  remindersTask?.destroy?.();
  try {
    remindersTask = cron.schedule(REMINDERS_CRON, () => runRemindersTick(), {
      timezone: REMINDERS_TIMEZONE, name: 'push-reminders', noOverlap: true,
    });
  } catch (err) {
    remindersTask = null;
    logger.error({ err: err?.message }, '[reminders/job] could not register — no push reminders will be sent');
    return null;
  }
  logger.info(`[reminders/job] scheduled — every minute, ${REMINDERS_TIMEZONE}`);
  return remindersTask;
}
