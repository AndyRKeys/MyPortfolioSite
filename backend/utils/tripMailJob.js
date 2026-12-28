/**
 * The Trips mail check (#731). Every 5 minutes it reads the owner's Outlook
 * "Trips" folder (a child of Inbox; TRIPS_MAIL_FOLDER renames it) through
 * Microsoft Graph with Mail.Read, looking at messages received in the last 30
 * days (graphMailSource, utils/tripMailGraph.js). It never moves, flags,
 * marks or changes mail: dev and prod both read the same folder and each
 * imports every booking into its own database.
 *
 * Each message whose internetMessageId isn't already in trip_mail_log:
 *   - checkSender fails → logged `rejected` with the reason and a masked
 *     sender, a "Trips email rejected" push, never read further;
 *   - else extractBooking reads it; a booking already held with the same
 *     (non-null) reference and start → `duplicate`, no draft, no push;
 *   - else it is saved as a draft (source email) on the trip covering its
 *     start date (matchTrip; never a dev sample trip), logged `imported`, or
 *     `unreadable` when nothing could be read (still an `other` draft), with a
 *     "Booking to check" push. The booking and its log row are one transaction.
 * The trip-mail push is claimed in notification_sends (item = the log row, for
 * the UTC date of the run) and sent only when the Trips email switch is on.
 *
 * Until the refresh token carries Mail.Read (or with no Outlook settings) the
 * run is `not-configured`: logged once per boot, after which no token is asked
 * for until a restart. Each run's { at, result, counts } is kept in
 * app_settings (trips_mail_last_run) for the Stats page (utils/jobStatus.js).
 *
 * fakeMailSource is for tests and the admin E2E only: any source other than
 * graphMailSource is refused unless DEPLOY_ENV=dev. There is no env switch.
 *
 * Logs never carry a subject, body, reference or unmasked sender:
 *   [trips/mail] run — checked=N imported=N rejected=N unreadable=N duplicate=N ms=…
 *   [trips/mail] rejected — reason=not-owner|auth-failed sender=<masked>
 *   [trips/mail] extract — method=…            (tripMailExtract.js)
 *   [trips/mail] graph failed — status=… code=…
 *   [trips/mail] not configured — reason=no-outlook|no-mail-read
 */
import cron from 'node-cron';
import { pool } from '../db/pool.js';
import { logger } from './logger.js';
import { isOAuth2Configured, redactEmail } from './email.js';
import { graphMailSource, MAIL_READ_SCOPE, MailCheckError } from './tripMailGraph.js';
import { checkSender } from './tripMailSender.js';
import { extractBooking, noneBooking } from './tripMailExtract.js';
import { insertBooking, matchTrip, TripRequestError } from './trips.js';
import { sendToAllDevices } from './push.js';
import { readPushSettings } from './pushSettings.js';
import { NOTIFY_KINDS, claimSend, finishSends, stateFor } from './notificationSends.js';
import { trySend } from './reminderCommon.js';
import { TRIPS_MAIL_CRON, TRIPS_MAIL_LOOKBACK_DAYS, REMINDER_TTL_S } from './constants.js';

const LOG = '[trips/mail]';
const DAY_MS = 24 * 60 * 60 * 1000;

export const TRIPS_MAIL_LAST_RUN_KEY = 'trips_mail_last_run';
export { graphMailSource, MAIL_READ_SCOPE };

let notConfigured = null;   // the reason, once a run found it; kept until restart
let running = false;
let task = null;

/** Clears the once-per-boot state (tests only). */
export function resetTripMailJobForTests() {
  notConfigured = null;
  running = false;
}

// ── Mail sources

/** A source handing back fixed messages (tests and the admin E2E, dev only). */
export function fakeMailSource(messages) {
  return { list: async () => messages.map((m) => ({ ...m })) };
}

// ── One message

const shortDate = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short' });
// '12 Mar' from 'YYYY-MM-DDTHH:MM' (the booking's own local date)
const localDay = (localIso) => shortDate.format(new Date(`${String(localIso).slice(0, 10)}T12:00:00Z`));

async function logRow(client, msg, { outcome, reason = null, sender = null, bookingId = null }) {
  const { rows } = await client.query(
    `INSERT INTO trip_mail_log (message_id, received_at, outcome, reason, sender_masked, booking_id)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (message_id) DO NOTHING RETURNING id`,
    [msg.internetMessageId, Date.parse(msg.receivedDateTime) ? msg.receivedDateTime : null, outcome, reason, sender, bookingId],
  );
  return rows[0]?.id ?? null;
}

async function findDuplicate(client, booking) {
  if (!booking.reference) return null;
  const { rows } = await client.query(
    'SELECT id FROM trip_bookings WHERE reference = $1 AND start_local = $2::timestamp ORDER BY created_at LIMIT 1',
    [booking.reference, booking.start_local],
  );
  return rows[0]?.id ?? null;
}

// Saves the draft (or the duplicate) and its log row in one transaction.
// { outcome, logId, tripId, booking } — logId null when another run had it.
async function fileMessage(db, msg, extracted) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    let { booking } = extracted;
    let outcome = extracted.method === 'none' ? 'unreadable' : 'imported';
    let reason = null;
    const dupId = await findDuplicate(client, booking);
    if (dupId) {
      const logId = await logRow(client, msg, { outcome: 'duplicate', bookingId: dupId });
      await client.query('COMMIT');
      return { outcome: 'duplicate', logId };
    }
    const tripId = await matchTrip(client, booking.start_local, booking.start_tz);
    const opts = { status: 'draft', source: 'email', sourceMessageId: msg.internetMessageId };
    let bookingId;
    await client.query('SAVEPOINT booking');
    try {
      bookingId = await insertBooking(client, tripId, booking, opts);
    } catch (err) {
      if (!(err instanceof TripRequestError)) throw err;
      // The database refused what was read (it ends before it starts): keep the email as an `other` draft
      await client.query('ROLLBACK TO SAVEPOINT booking');
      booking = noneBooking(msg.subject, msg.receivedDateTime);
      outcome = 'unreadable';
      reason = 'insert-refused';
      bookingId = await insertBooking(client, await matchTrip(client, booking.start_local, booking.start_tz), booking, opts);
    }
    const filedTrip = (await client.query('SELECT trip_id FROM trip_bookings WHERE id = $1', [bookingId])).rows[0].trip_id;
    const logId = await logRow(client, msg, { outcome, reason, bookingId });
    if (!logId) {
      await client.query('ROLLBACK');
      return { outcome: 'raced', logId: null };
    }
    await client.query('COMMIT');
    return { outcome, logId, tripId: filedTrip, booking };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// The trip-mail push, claimed once per log row. Never throws.
async function pushOnce(message, logId, { db, env, send, settings, now }) {
  if (!settings?.tripMail || !logId) return;
  try {
    const id = await claimSend(db, { kind: NOTIFY_KINDS.tripMail, itemId: logId, forDate: now.toISOString().slice(0, 10) });
    if (!id) return;
    const state = stateFor(await trySend(send, message, env, REMINDER_TTL_S, LOG));
    await finishSends(db, [id], state);
  } catch (err) {
    logger.warn({ err: err?.message }, `${LOG} push failed — kind=trip-mail log=${logId}`);
  }
}

const mailMessage = (title, body, url, logId) => ({ title, body, url, tag: `trip-mail-${logId}`, kind: NOTIFY_KINDS.tripMail });

async function checkMessage(msg, counts, deps) {
  const { db, env, ollama } = deps;
  const sender = checkSender({ from: msg.from, headers: msg.headers }, { env });
  if (!sender.ok) {
    const masked = redactEmail(String(msg.from ?? ''));
    logger.warn(`${LOG} rejected — reason=${sender.reason} sender=${masked}`);
    const logId = await logRow(db, msg, { outcome: 'rejected', reason: sender.reason, sender: masked });
    if (!logId) return;
    counts.rejected += 1;
    await pushOnce(mailMessage('Trips email rejected', 'sender check failed', '/admin/trips.html', logId), logId, deps);
    return;
  }
  const extracted = await extractBooking(
    { subject: msg.subject, html: msg.html, text: msg.text, receivedAt: msg.receivedDateTime }, ollama ? { ollama } : {},
  );
  const filed = await fileMessage(db, msg, extracted);
  if (!filed.logId) return;
  counts[filed.outcome] += 1;
  if (filed.outcome === 'duplicate') return;
  const url = filed.tripId ? `/admin/trip.html?id=${filed.tripId}` : '/admin/trips.html';
  const body = `${filed.booking.title}, ${localDay(filed.booking.start_local)}`;
  await pushOnce(mailMessage('Booking to check', body, url, filed.logId), filed.logId, deps);
}

// ── The run

async function recordRun(db, entry) {
  try {
    await db.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [TRIPS_MAIL_LAST_RUN_KEY, JSON.stringify(entry)],
    );
  } catch (err) {
    logger.warn({ err: err.message, result: entry.result }, `${LOG} could not record the run result`);
  }
}

function markNotConfigured(reason) {
  if (!notConfigured) {
    logger.warn(`${LOG} not configured — reason=${reason} (re-run scripts/generate-outlook-refresh-token.js and restart; trips by hand still work)`);
  }
  notConfigured = reason;
}

/**
 * One mail check. Never throws.
 * @returns {Promise<{ result: 'ok'|'not-configured'|'failed', checked, imported, rejected, unreadable, duplicate }>}
 */
export async function runTripMailCheck({
  now = new Date(), db = pool, env = process.env, source = graphMailSource, send = sendToAllDevices,
  readSettings = readPushSettings, ollama, graph = {},
} = {}) {
  const counts = { checked: 0, imported: 0, rejected: 0, unreadable: 0, duplicate: 0 };
  if (source !== graphMailSource && env.DEPLOY_ENV !== 'dev') {
    logger.error(`${LOG} refused — reason=test-source-outside-dev env=${env.DEPLOY_ENV ?? 'unset'}`);
    return { result: 'failed', ...counts };
  }
  if (running) {
    logger.warn(`${LOG} run skipped — the previous run is still going`);
    return { result: 'failed', ...counts };
  }
  running = true;
  const started = Date.now();
  let result = 'ok';
  try {
    if (source === graphMailSource && !notConfigured && !isOAuth2Configured(env)) markNotConfigured('no-outlook');
    if (source === graphMailSource && notConfigured) {
      logger.debug(`${LOG} skipped — not configured reason=${notConfigured}`);
      result = 'not-configured';
      return { result, ...counts };
    }
    const since = new Date(now.getTime() - TRIPS_MAIL_LOOKBACK_DAYS * DAY_MS);
    let messages;
    try {
      messages = await source.list({ since, env, ...graph });
    } catch (err) {
      if (err instanceof MailCheckError && err.notConfigured) {
        markNotConfigured('no-mail-read');
        logger.info(`${LOG} graph refused — status=${err.status ?? 'token'} code=${err.code}`);
        result = 'not-configured';
      } else if (err?.code === 'folder-not-found') {
        logger.error(`${LOG} folder not found — name=${err.folder} parent=Inbox (make the folder and its Outlook rule; RUNBOOK §16)`);
        result = 'failed';
      } else {
        logger.error(`${LOG} graph failed — status=${err?.status ?? 'none'} code=${err?.code ?? err?.name ?? 'error'}`);
        result = 'failed';
      }
      return { result, ...counts };
    }

    const ids = messages.map((m) => m.internetMessageId).filter((id) => typeof id === 'string' && id !== '');
    const skipped = messages.length - ids.length;
    if (skipped) logger.warn(`${LOG} skipped — count=${skipped} reason=no-message-id`);
    const { rows } = ids.length
      ? await db.query('SELECT message_id FROM trip_mail_log WHERE message_id = ANY($1::text[])', [ids])
      : { rows: [] };
    const seen = new Set(rows.map((r) => r.message_id));
    const fresh = messages.filter((m) => ids.includes(m.internetMessageId) && !seen.has(m.internetMessageId));
    counts.checked = fresh.length;
    if (!fresh.length) return { result, ...counts };

    const settings = await readSettings({ env, db }).catch((err) => {
      logger.warn({ err: err?.message }, `${LOG} could not read the push settings — no trip-mail push this run`);
      return null;
    });
    const deps = { db, env, send, settings, now, ollama };
    for (const msg of fresh) {
      try {
        await checkMessage(msg, counts, deps);
      } catch (err) {
        // Not logged as read, so the next run tries it again
        result = 'failed';
        logger.error({ err: err?.message }, `${LOG} message failed — reason=${err?.code ?? err?.name ?? 'error'}`);
      }
    }
    return { result, ...counts };
  } catch (err) {
    result = 'failed';
    logger.error({ err: err?.message }, `${LOG} run failed`);
    return { result, ...counts };
  } finally {
    running = false;
    // A run that is only "not configured" says so at debug: the once-per-boot line is the warning
    const level = { ok: 'info', failed: 'warn' }[result] ?? 'debug';
    logger[level](`${LOG} run — checked=${counts.checked} imported=${counts.imported} rejected=${counts.rejected}`
      + ` unreadable=${counts.unreadable} duplicate=${counts.duplicate} ms=${Date.now() - started} result=${result}`);
    await recordRun(db, { at: now.toISOString(), result, counts });
  }
}

/** The last run for the Stats page: { at, result, counts } or null. */
export async function readTripMailStatus({ db = pool } = {}) {
  const { rows } = await db.query('SELECT value FROM app_settings WHERE key = $1', [TRIPS_MAIL_LAST_RUN_KEY]);
  try {
    const v = rows[0] ? JSON.parse(rows[0].value) : null;
    return v && typeof v === 'object' && typeof v.result === 'string' ? v : null;
  } catch {
    return null;
  }
}

/** Registers the every-5-minutes job (replacing any earlier one). Never throws; null if it couldn't. */
export function startTripMailJob() {
  task?.stop();
  task?.destroy?.();
  try {
    task = cron.schedule(TRIPS_MAIL_CRON, () => runTripMailCheck(), { timezone: 'Europe/London', name: 'trips-mail', noOverlap: true });
  } catch (err) {
    task = null;
    logger.error({ err: err?.message }, `${LOG} could not register — forwarded booking emails will not be read`);
    return null;
  }
  logger.info(`${LOG} scheduled — every 5 minutes, reading ${TRIPS_MAIL_LOOKBACK_DAYS} days`);
  return task;
}
