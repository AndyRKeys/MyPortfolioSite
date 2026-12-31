/**
 * Hourly clean-up of visitors' personal data (#717).
 *
 * Keeps the database to the limits stated on /privacy/:
 *   - audit_log (login activity: IPs, browsers, the email typed into a blocked
 *     magic-link request): 90 days. pruneAuditLog() also runs at startup, but
 *     with no restart rows could outlive the limit.
 *   - rate_limits (one row per IP and limiter): the row only matters inside
 *     its window (1 hour at most, utils/constants.js); the limiter itself
 *     never deletes one, so an IP would stay for good. Deleting an expired
 *     row changes nothing for the limiter: its next request starts a new
 *     window either way.
 *   - client_errors (browser error reports, no IP): 30 days, as the deploy's
 *     prune_client_errors does, for weeks without a deploy.
 *   - trip_mail_log (one row per forwarded booking email read, with the
 *     sender masked; #731): 90 days. Not visitors' data, but the owner's
 *     mail outcomes need no longer, and the mail check only reads 30 days.
 *
 * Fixed SQL only. Registered from server.js; never throws.
 * Log prefix: [retention]
 */
import cron from 'node-cron';
import { pool } from '../db/pool.js';
import { logger } from './logger.js';

// Table → age limit (a PostgreSQL interval). Change /privacy/ with these.
export const RETENTION = Object.freeze({
  audit_log:     '90 days',
  rate_limits:   '2 hours',
  client_errors: '30 days',
  trip_mail_log: '90 days',
});

// One fully literal statement per table (CLAUDE.md: never string-built SQL).
// Keep these in step with RETENTION above; the unit test compares them.
const DELETE_SQL = Object.freeze({
  audit_log:     "DELETE FROM audit_log WHERE created_at < NOW() - INTERVAL '90 days'",
  rate_limits:   "DELETE FROM rate_limits WHERE window_start < NOW() - INTERVAL '2 hours'",
  client_errors: "DELETE FROM client_errors WHERE received_at < NOW() - INTERVAL '30 days'",
  trip_mail_log: "DELETE FROM trip_mail_log WHERE created_at < NOW() - INTERVAL '90 days'",
});

export const RETENTION_CRON = '23 * * * *';
const TIMEZONE = 'Europe/London';

let task = null;

/**
 * One pass. Returns { result: 'ok' | 'failed', deleted: { table: count | null } }.
 * A table that fails is logged and left at null; the others still run.
 */
export async function runRetentionJob({ trigger = 'schedule', db = pool } = {}) {
  const deleted = {};
  let failed = false;
  for (const [table, interval] of Object.entries(RETENTION)) {
    try {
      const res = await db.query(DELETE_SQL[table]);
      deleted[table] = res?.rowCount ?? 0;
    } catch (err) {
      deleted[table] = null;
      failed = true;
      logger.error({ table, interval, trigger, err: err.message },
        `[retention] delete failed — table=${table} limit=${interval}: rows past the /privacy/ limit stay until a run succeeds`);
    }
  }
  const result = failed ? 'failed' : 'ok';
  const removed = Object.values(deleted).reduce((n, v) => n + (v ?? 0), 0);
  logger[failed ? 'warn' : 'info']({ trigger, result, deleted }, `[retention] run finished — result=${result} removed=${removed}`);
  return { result, deleted };
}

/** Registers the hourly job (replacing any earlier one). Returns the task, or null. */
export function startRetentionJob() {
  task?.stop();
  task?.destroy?.();
  try {
    task = cron.schedule(RETENTION_CRON, () => runRetentionJob({ trigger: 'schedule' }), {
      timezone: TIMEZONE, name: 'data-retention', noOverlap: true,
    });
  } catch (err) {
    task = null;
    logger.error({ err: err.message }, '[retention] could not register the job — personal data may outlive the /privacy/ limits');
    return null;
  }
  logger.info({ cron: RETENTION_CRON, limits: RETENTION }, '[retention] job scheduled');
  return task;
}
