/**
 * Shared parts of the push reminders (#549 part 3) and trip reminders (#731):
 * the local clock, title lists, the guarded send and the outcome log lines.
 * utils/reminders.js and utils/tripReminders.js both use them (reminders.js
 * re-exports localClock and listTitles for its existing callers).
 */
import { logger } from './logger.js';
import { SUMMARY_TITLES_MAX } from './constants.js';

export const DAY_MS = 24 * 60 * 60 * 1000;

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

/** The local date and time of an instant in an IANA zone: { date: 'YYYY-MM-DD', time: 'HH:MM' }. */
export function localClock(now, zone) {
  const part = Object.fromEntries(clockFormat(zone).formatToParts(now).map((p) => [p.type, p.value]));
  return { date: `${part.year}-${part.month}-${part.day}`, time: `${part.hour}:${part.minute}` };
}

/** 'A, B, C and 2 more' */
export function listTitles(titles, max = SUMMARY_TITLES_MAX) {
  const shown = titles.slice(0, max).join(', ');
  return titles.length > max ? `${shown} and ${titles.length - max} more` : shown;
}

/** '1 task', '2 tasks' */
export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** send(message, { env, ttl }), a throw turned into a failed result (logged under `log`). */
export async function trySend(send, message, env, ttl, log) {
  try {
    return await send(message, { env, ttl });
  } catch (err) {
    logger.error({ err: err?.message }, `${log} failed — kind=${message.kind} reason=send-threw`);
    return { status: 'failed', reason: 'error' };
  }
}

/** The sent / failed / skipped lines for one kind's { sent, failed, skipped }. */
export function logOutcome(log, kind, out, zone) {
  if (out.sent) logger.info(`${log} sent — kind=${kind} count=${out.sent} zone=${zone}`);
  if (out.failed) logger.warn(`${log} failed — kind=${kind} count=${out.failed} zone=${zone} reason=no-device-took-it`);
  if (out.skipped) logger.info(`${log} skipped — kind=${kind} count=${out.skipped} zone=${zone} reason=nowhere-to-send`);
}
