/**
 * Exactly-once bookkeeping for push reminders (#549 part 3), on the
 * notification_sends table (migration 010).
 *
 * A send is claimed BEFORE the push, in one statement: the row is inserted, or a
 * failed row (still under its attempt cap) is taken back. Only the caller that
 * gets a row back sends. A double tick, a restart or a second instance finds the
 * row already claimed or sent and does nothing. A row left 'claimed' by a crash
 * is never retried: a lost reminder beats a duplicate.
 *
 *   queued   an event waiting for the summary time ("routine added a task")
 *   claimed  being sent now
 *   sent     at least one device took it
 *   failed   no device took it: claimable again until attempts = the cap
 *   skipped  switched off, empty, or nowhere to send (no devices, no VAPID): final
 */
import { REMINDER_MAX_ATTEMPTS } from './constants.js';

export const NOTIFY_KINDS = Object.freeze({
  taskReminder: 'task-reminder',
  summary:      'morning-summary',
  routineTask:  'routine-task',
  taskOverdue:  'task-overdue',
  // Trips (#731): utils/tripReminders.js; trip-mail is sent by the mail check
  tripBooking:  'trip-booking',
  tripCheckin:  'trip-checkin',
  tripUpcoming: 'trip-upcoming',
  tripMail:     'trip-mail',
  tripSummary:  'trip-summary',
});

/** The row id when this caller now owns the send, else null. */
export async function claimSend(db, { kind, itemId = null, forDate, maxAttempts = REMINDER_MAX_ATTEMPTS }) {
  const { rows } = await db.query(
    `INSERT INTO notification_sends (kind, item_id, for_date, state, attempts) VALUES ($1, $2, $3, 'claimed', 1)
     ON CONFLICT ON CONSTRAINT notification_sends_once DO UPDATE
       SET state = 'claimed', attempts = notification_sends.attempts + 1, updated_at = NOW()
       WHERE notification_sends.state IN ('failed', 'queued') AND notification_sends.attempts < $4
     RETURNING id`,
    [kind, itemId, forDate, maxAttempts],
  );
  return rows[0]?.id ?? null;
}

/** Queues an event for the next summary time. True if it is new. */
export async function queueEvent(db, { kind, itemId, forDate }) {
  const { rowCount } = await db.query(
    `INSERT INTO notification_sends (kind, item_id, for_date, state) VALUES ($1, $2, $3, 'queued')
     ON CONFLICT ON CONSTRAINT notification_sends_once DO NOTHING`,
    [kind, itemId, forDate],
  );
  return rowCount > 0;
}

/** Claims every queued event of this kind, and failed ones under the cap: [{ id, itemId }]. */
export async function claimQueued(db, kind, { maxAttempts = REMINDER_MAX_ATTEMPTS } = {}) {
  const { rows } = await db.query(
    `UPDATE notification_sends SET state = 'claimed', attempts = attempts + 1, updated_at = NOW()
     WHERE kind = $1 AND (state = 'queued' OR (state = 'failed' AND attempts < $2))
     RETURNING id, item_id`,
    [kind, maxAttempts],
  );
  return rows.map((r) => ({ id: r.id, itemId: r.item_id }));
}

/** Records how claimed sends ended: 'sent' | 'failed' | 'skipped'. */
export async function finishSends(db, ids, state) {
  if (!ids?.length) return;
  await db.query(
    'UPDATE notification_sends SET state = $2, updated_at = NOW() WHERE id = ANY($1::uuid[])',
    [ids, state],
  );
}

/** A sendToAllDevices result as a row state. */
export function stateFor(result) {
  if (result?.status === 'sent') return 'sent';
  if (result?.status === 'failed') return 'failed';
  return 'skipped';
}
