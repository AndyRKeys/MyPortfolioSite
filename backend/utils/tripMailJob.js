/**
 * The Trips mail check (#731). Every 5 minutes it reads the owner's Outlook
 * "Trips" folder (a child of Inbox; TRIPS_MAIL_FOLDER renames it) through
 * Microsoft Graph with Mail.Read, looking at messages received in the last 30
 * days (graphMailSource, utils/tripMailGraph.js). It never moves, flags,
 * marks or changes mail: dev and prod both read the same folder and each
 * imports every booking into its own database.
 *
 * Each message whose internetMessageId isn't already in trip_mail_log, or
 * whose row is `requeued` (Read again on the Trips page, routes/tripsMail.js):
 *   - checkSender fails → logged `rejected` with the reason and a masked
 *     sender (cut to 120 characters), never read further; one "Trips email
 *     rejected" push per run, with the count when there were several. The
 *     sender check runs on a re-read too;
 *   - else, only now and only when the message has attachments (Graph's
 *     hasAttachments, or a fake message's attachments), its PDF attachments
 *     are fetched (source.pdfAttachments: at most 3, in memory, never
 *     written anywhere) and read (readPdfs, each in its own memory-limited
 *     child process). A fetch that throws (a Graph refusal, a network error,
 *     the 30 s timeout) or a PDF that can't be read is counted on the pdf
 *     line and the email is read without it: it never stops the email being
 *     read and filed;
 *   - then extractBookings reads it, with the PDFs' text (at most 20 bookings, #768), with the
 *     model settings read once for the run (the Settings page's, else TRIPS_OLLAMA_*, #772), and every
 *     booking is filed in the email's one transaction (fileMessage). A
 *     message already imported (a draft held with its source_message_id, its
 *     log row deleted by hand) → `duplicate`, nothing filed. Else each booking
 *     on its own: one already held with the same (non-null) reference and
 *     first-segment start date is skipped as a duplicate; the rest are saved,
 *     each in its own savepoint, as drafts (source email) on the trip covering
 *     their first segment's start date (matchTrip; never a dev sample trip). A
 *     booking the database refuses is dropped; when nothing was saved and one
 *     was refused, the email is kept as the plain `other` draft (`unreadable`,
 *     reason insert-refused). Outcome: `imported` when one was saved,
 *     `duplicate` when every one was a duplicate (no draft, no push),
 *     `unreadable` when nothing could be read (still an `other` draft). The
 *     log row's booking_id is the first saved booking (else the first
 *     duplicate), booking_count how many were saved. One push per email:
 *     "Booking to check" for one draft, "N bookings to check" for more, the
 *     first draft's title ("Forwarded booking" in place of the subject when
 *     unreadable) and day, opening the first draft's trip. A re-read skips
 *     both duplicate checks: it is asked for, so it always adds new drafts
 *     beside the old ones, which are never touched;
 * A re-read turns its `requeued` row into the new outcome in the same
 * transaction as the drafts, only while the row is still `requeued` (else
 * another run had it, and this one rolls back); a first read inserts its row
 * ON CONFLICT DO NOTHING, as before.
 * The trip-mail push is claimed in notification_sends (item = the log row, for
 * the UTC date of the run; a run's rejects share the first one's claim) and
 * sent only when the Trips email switch is on.
 *
 * Until the refresh token carries Mail.Read (or with no Outlook settings) the
 * run is `not-configured`: logged once per boot, after which no token is asked
 * for until a restart. A token that has worked (an ok run this boot, or the
 * last recorded run) and is then refused is `failed` with reason
 * `token-refused` instead, red on Stats, and is asked for again each run.
 * Check now (clearNotConfigured) clears that latch and asks once more; still
 * refused, it is latched again. A run asked for while one is going returns
 * at once with busy: true (isTripMailCheckRunning says whether one is).
 * Each real run's { at, result, reason?, counts } is kept in app_settings
 * (trips_mail_last_run) for the Stats page (utils/jobStatus.js).
 *
 * fakeMailSource is for tests and the admin E2E only: any source other than
 * graphMailSource is refused unless DEPLOY_ENV=dev (and the process itself
 * isn't prod). There is no env switch. A test-source run never records the
 * last run, so it can't paint over the real check's Stats row.
 *
 * Logs never carry a subject, body, reference or unmasked sender:
 *   [trips/mail] run — checked=N imported=N rejected=N unreadable=N duplicate=N ms=…   (emails)
 *   [trips/mail] rejected — reason=not-owner|auth-failed sender=<masked>
 *   [trips/mail] extract — method=…            (tripMailExtract.js)
 *   [trips/mail] pdf — found=N read=N pages=N chars=N ocr_pages=N skipped=<r:N,…> failed=<r:N,…> ms=N
 *       (per email with attachments, accepted senders only; never a name or
 *       any text) found: PDFs downloaded and handed to the reader; read: those
 *       read (the rest are in failed); pages/chars: pages and characters of
 *       text read from them; ocr_pages: of those pages, the ones read by
 *       OCR (scanned PDFs, no text layer); skipped: attachments not downloaded or not
 *       handed over, by reason (not-pdf, inline, item, too-big, over-count);
 *       failed: PDFs the reader couldn't read, by reason (encrypted, broken,
 *       timeout, memory, no-text, ocr-missing), plus fetch:1 when fetching
 *       them threw;
 *       ms: fetch and read time. Reasons sorted, `none` when there are none.
 *   [trips/mail] pdf fetch failed — status=… code=…   (warn; read without PDFs)
 *   [trips/mail] graph failed — status=… code=…
 *   [trips/mail] not configured — reason=no-outlook|no-mail-read
 *   [trips/mail] token refused — status=… code=…
 *   [trips/mail] duplicate — reason=already-imported
 *   [trips/mail] filed — saved=N duplicate=N refused=N outcome=… log=<id>   (bookings, per email)
 *   [trips/mail] reread — log=<id>
 *   [trips/mail] reread taken — log=<id> (another run finished it first)
 *   [trips/mail] link dropped — web_link=dropped reason=…   (debug; never the URL)
 *   [trips/mail] links filled — n=N        (rows already logged given their link; only when N > 0)
 *   [trips/mail] links not filled — err=…  (warn; the next run tries again)
 */
import cron from 'node-cron';
import { pool } from '../db/pool.js';
import { logger } from './logger.js';
import { isOAuth2Configured, redactEmail } from './email.js';
import { graphMailSource, fetchPdfAttachments, MAIL_READ_SCOPE, MailCheckError } from './tripMailGraph.js';
import { checkSender } from './tripMailSender.js';
import { outlookWebLink } from './tripMailLink.js';
import { extractBookings, noneBooking, noneFlags } from './tripMailExtract.js';
import { readPdfs } from './tripMailPdf.js';
import { insertBooking, matchTrip, TripRequestError } from './trips.js';
import { sendToAllDevices } from './push.js';
import { readPushSettings } from './pushSettings.js';
import { readTripsModelEnv } from './tripsModelSettings.js';
import { NOTIFY_KINDS, claimSend, finishSends, stateFor } from './notificationSends.js';
import { trySend } from './reminderCommon.js';
import { TRIPS_MAIL_CRON, TRIPS_MAIL_LOOKBACK_DAYS, REMINDER_TTL_S } from './constants.js';

const LOG = '[trips/mail]';
const DAY_MS = 24 * 60 * 60 * 1000;

export const TRIPS_MAIL_LAST_RUN_KEY = 'trips_mail_last_run';
export { graphMailSource, MAIL_READ_SCOPE };

let notConfigured = null;   // the reason, once a run found it; kept until restart
let okSinceBoot = false;    // a real run has read the folder since boot
let running = false;
let task = null;

const SENDER_MAX = 120;      // a masked From from unverified mail, as stored and logged
const NONE_PUSH_TITLE = 'Forwarded booking';
const REQUEUED = 'requeued';

/** Whether a mail check is going right now (Check now answers 409 then). */
export function isTripMailCheckRunning() {
  return running;
}

/** Clears the once-per-boot state (tests only). */
export function resetTripMailJobForTests() {
  notConfigured = null;
  okSinceBoot = false;
  running = false;
}

// ── Mail sources

// A fetch serving a fake message's attachments as Graph would (the listing,
// then each one's bytes as a stream), so fakeMailSource runs the real filter,
// byte cap and %PDF- check in fetchPdfAttachments
function fakeAttachmentFetch(attachments) {
  const list = attachments.map((a, i) => ({
    '@odata.type': a['@odata.type'] ?? '#microsoft.graph.fileAttachment',
    id: `fake-${i}`, name: a.name ?? '', contentType: a.contentType ?? '', size: a.bytes?.length ?? 0, isInline: a.isInline === true,
  }));
  return async (url) => {
    const at = /\/attachments\/fake-(\d+)\/\$value$/.exec(new URL(url).pathname);
    if (!at) return new Response(JSON.stringify({ value: list }), { status: 200 });
    return new Response(attachments[Number(at[1])]?.bytes ?? new Uint8Array(0), { status: 200 });
  };
}

/**
 * A source handing back fixed messages (tests and the admin E2E, dev only). A
 * message may carry attachments: [{ '@odata.type'?, name, contentType,
 * isInline, bytes }], read by pdfAttachments through the real code path.
 */
export function fakeMailSource(messages) {
  return {
    list: async () => messages.map((m) => ({ ...m })),
    pdfAttachments: async (message) => {
      const attachments = Array.isArray(message?.attachments) ? message.attachments : [];
      if (!attachments.length) return { pdfs: [], skipped: {} };
      return fetchPdfAttachments({ graphId: 'fake-message', hasAttachments: true },
        { fetchImpl: fakeAttachmentFetch(attachments), getToken: async () => 'fake-token' });
    },
  };
}

// ── One message

const shortDate = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short' });
// '12 Mar' from 'YYYY-MM-DDTHH:MM' (the booking's own local date)
const localDay = (localIso) => shortDate.format(new Date(`${String(localIso).slice(0, 10)}T12:00:00Z`));

// The email's log row: a new one (another run may have it: ON CONFLICT DO
// NOTHING), or on a re-read its `requeued` row turned into the outcome, only
// while it is still requeued. The row's id, or null when another run had it.
// msg.webLink is already checked (checkMessage): Outlook's own link or null;
// a re-read sets it again, so an older row gets its link. bookingCount: how
// many drafts the email made (null for a rejected one, never read).
async function logRow(client, msg, { outcome, reason = null, sender = null, bookingId = null, bookingCount = null }, rereadLogId = null) {
  if (rereadLogId) {
    const { rows } = await client.query(
      `UPDATE trip_mail_log SET outcome = $1, reason = $2, sender_masked = $3, booking_id = $4, web_link = $6, booking_count = $7
       WHERE id = $5 AND outcome = '${REQUEUED}' RETURNING id`,
      [outcome, reason, sender, bookingId, rereadLogId, msg.webLink ?? null, bookingCount],
    );
    if (!rows.length) logger.info(`${LOG} reread taken — log=${rereadLogId} (another run finished it first)`);
    return rows[0]?.id ?? null;
  }
  const { rows } = await client.query(
    `INSERT INTO trip_mail_log (message_id, received_at, outcome, reason, sender_masked, booking_id, web_link, booking_count)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (message_id) DO NOTHING RETURNING id`,
    [msg.internetMessageId, Date.parse(msg.receivedDateTime) ? msg.receivedDateTime : null, outcome, reason, sender, bookingId, msg.webLink ?? null, bookingCount],
  );
  return rows[0]?.id ?? null;
}

// A booking already held with the same (non-null) reference and first-segment
// start date, not one filed from this same message: two bookings of one email
// may share both (findImported has already turned away a message held before)
async function findDuplicate(client, msg, booking) {
  if (!booking.reference) return null;
  const { rows } = await client.query(
    `SELECT b.id FROM trip_bookings b JOIN trip_segments s ON s.booking_id = b.id AND s.position = 0
     WHERE b.reference = $1 AND s.start_date = $2::date AND b.source_message_id IS DISTINCT FROM $3
     ORDER BY b.created_at LIMIT 1`,
    [booking.reference, booking.segments[0].start_date, msg.internetMessageId],
  );
  return rows[0]?.id ?? null;
}

// A draft already imported from this very message (its log row deleted by
// hand): the oldest, or null. source_message_id is indexed, not unique (013).
async function findImported(client, msg) {
  const { rows } = await client.query(
    'SELECT id FROM trip_bookings WHERE source_message_id = $1 ORDER BY created_at LIMIT 1', [msg.internetMessageId]);
  return rows[0]?.id ?? null;
}

// Whether a booking's first segment starts on a stand-in date (#768: flagged date-missing)
const startsOnStandIn = (reviewFlags) => Boolean(reviewFlags?.segments?.[0]?.some((f) => f.field === 'start_date' && f.reason === 'date-missing'));

// One booking as a draft from this email, in its own savepoint: { id, tripId,
// booking, dateToSet }, or null when the database refuses it (the savepoint
// rolled back). unfiled: its first date is only when the email arrived, so
// it is never filed on a trip by it (#768 review I1).
async function saveDraft(client, msg, booking, reviewFlags, { unfiled = false } = {}) {
  await client.query('SAVEPOINT booking');
  try {
    const tripId = unfiled ? null : await matchTrip(client, booking.segments[0].start_date);
    const id = await insertBooking(client, tripId, booking,
      { status: 'draft', source: 'email', sourceMessageId: msg.internetMessageId, reviewFlags });
    await client.query('RELEASE SAVEPOINT booking');
    return { id, tripId, booking, dateToSet: startsOnStandIn(reviewFlags) };
  } catch (err) {
    if (!(err instanceof TripRequestError)) throw err;
    await client.query('ROLLBACK TO SAVEPOINT booking');
    return null;
  }
}

/**
 * The file line: counts, the outcome and the log row only (never content).
 * Exported for the unit tests.
 */
export function filedLine({ outcome, logId, counts }) {
  return `${LOG} filed — saved=${counts.saved} duplicate=${counts.duplicate} refused=${counts.refused} outcome=${outcome} log=${logId}`;
}

// Saves the email's drafts (or its duplicate) and its log row in one
// transaction. { outcome, logId, saved: [{ id, tripId, booking }], counts:
// { saved, duplicate, refused } }; logId null when another run had the row.
// A re-read (rereadLogId) skips both duplicate checks: it always adds drafts.
async function fileMessage(db, msg, read, rereadLogId) {
  const client = await db.connect();
  const counts = { saved: 0, duplicate: 0, refused: 0 };
  try {
    await client.query('BEGIN');
    const saved = [];
    let firstDuplicate = null;
    let outcome;
    let reason = null;
    const heldId = rereadLogId ? null : await findImported(client, msg);
    if (heldId) {
      logger.info(`${LOG} duplicate — reason=already-imported booking=${heldId}`);
      counts.duplicate = read.bookings.length;
      outcome = 'duplicate';
      reason = 'already-imported';
      firstDuplicate = heldId;
    } else {
      for (const { booking, flags, unfiled } of read.bookings) {
        const dupId = rereadLogId ? null : await findDuplicate(client, msg, booking);
        if (dupId) {
          counts.duplicate += 1;
          firstDuplicate ??= dupId;
          continue;
        }
        const draft = await saveDraft(client, msg, booking, flags, { unfiled });
        if (draft) saved.push(draft);
        else counts.refused += 1;
      }
      if (saved.length) outcome = read.method === 'none' ? 'unreadable' : 'imported';
      else if (counts.refused) {
        // Nothing saved and the database refused what was read (it ends before it starts): keep the email as an `other` draft
        const booking = noneBooking(msg.subject, msg.receivedDateTime);
        const plain = await saveDraft(client, msg, booking, noneFlags(booking));
        if (!plain) throw new Error('the plain draft was refused');
        saved.push(plain);
        outcome = 'unreadable';
        reason = 'insert-refused';
      } else outcome = 'duplicate';
    }
    counts.saved = saved.length;
    const logId = await logRow(client, msg,
      { outcome, reason, bookingId: saved[0]?.id ?? firstDuplicate, bookingCount: saved.length }, rereadLogId);
    if (!logId) {
      await client.query('ROLLBACK');
      return { outcome: 'raced', logId: null, saved: [], counts };
    }
    await client.query('COMMIT');
    const filed = { outcome, logId, saved, counts };
    logger.info(filedLine(filed));
    return filed;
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

/**
 * The one push for a filed email, or null when nothing was saved: "Booking
 * to check" or "N bookings to check", the first draft's title and day, opening
 * its trip (else the Trips page). An unreadable draft is titled with the
 * subject, which can carry a booking reference: never on the lock screen.
 * Exported for the unit tests.
 */
export function filedPush({ outcome, logId, saved }) {
  if (!saved.length) return null;
  const [first] = saved;
  const title = outcome === 'unreadable' ? NONE_PUSH_TITLE : first.booking.title;
  const heading = saved.length === 1 ? 'Booking to check' : `${saved.length} bookings to check`;
  const url = first.tripId ? `/admin/trip.html?id=${first.tripId}` : '/admin/trips.html';
  // a stand-in start is no booked day (#768): "date to set" instead
  const day = first.dateToSet ? 'date to set' : localDay(first.booking.segments[0].start_date);
  return mailMessage(heading, `${title}, ${day}`, url, logId);
}

// ── PDF attachments

// reason:count pairs, sorted by reason; 'none' when there are none
function reasonCounts(counts) {
  const pairs = Object.entries(counts ?? {}).filter(([, n]) => n > 0).sort(([a], [b]) => a.localeCompare(b));
  return pairs.length ? pairs.map(([r, n]) => `${r}:${n}`).join(',') : 'none';
}

/**
 * The pdf line: counts and reasons only, never a name or any text (see the
 * header comment for each count). Exported for the unit tests.
 */
export function pdfLine({ found = 0, read = 0, pages = 0, chars = 0, ocrPages = 0, skipped = {}, failed = {}, ms = 0 }) {
  return `${LOG} pdf — found=${found} read=${read} pages=${pages} chars=${chars} ocr_pages=${ocrPages}`
    + ` skipped=${reasonCounts(skipped)} failed=${reasonCounts(failed)} ms=${Math.max(0, Math.round(ms))}`;
}

const hasAttachments = (msg) => msg.hasAttachments === true || (Array.isArray(msg.attachments) && msg.attachments.length > 0);

// An accepted email's PDF attachments, read: readPdfs' ok results ([] when
// there are none or none could be read). Never throws: a fetch that fails is
// counted as fetch:1 and the email is read without PDFs.
async function readAttachments(msg, { source, graph, readPdfsImpl }) {
  if (!hasAttachments(msg) || typeof source?.pdfAttachments !== 'function') return [];
  const started = Date.now();
  let fetched = { pdfs: [], skipped: {} };
  const failed = {};
  try {
    fetched = await source.pdfAttachments(msg, graph);
  } catch (err) {
    failed.fetch = 1;
    logger.warn(`${LOG} pdf fetch failed — status=${err?.status ?? 'none'} code=${err?.code ?? err?.name ?? 'error'}`);
  }
  const pdfs = Array.isArray(fetched?.pdfs) ? fetched.pdfs : [];
  let read = { results: [], failed: {}, pages: 0, chars: 0 };
  if (pdfs.length) {
    try {
      read = await readPdfsImpl(pdfs);
    } catch {
      // readPdfs never throws; should it, the email is still read
      read = { results: [], failed: { broken: pdfs.length }, pages: 0, chars: 0 };
    }
  }
  for (const [reason, n] of Object.entries(read.failed ?? {})) failed[reason] = (failed[reason] ?? 0) + n;
  const results = Array.isArray(read.results) ? read.results : [];
  logger.info(pdfLine({
    found: pdfs.length, read: results.length, pages: read.pages ?? 0, chars: read.chars ?? 0, ocrPages: read.ocrPages ?? 0,
    skipped: fetched?.skipped, failed, ms: Date.now() - started,
  }));
  return results;
}

// ── One message, read

// rereadLogId: the `requeued` log row when this is a Read again, else null
async function checkMessage(raw, counts, deps, rereadLogId = null) {
  const { db, env, modelEnv, ollama } = deps;
  if (rereadLogId) logger.info(`${LOG} reread — log=${rereadLogId}`);
  // Only Outlook's own link to the email is kept (utils/tripMailLink.js); never the URL in a log line
  const { link, dropped } = outlookWebLink(raw.webLink);
  if (dropped) logger.debug(`${LOG} link dropped — web_link=dropped reason=${dropped}`);
  const msg = { ...raw, webLink: link };
  const sender = checkSender({ from: msg.from, headers: msg.headers }, { env });
  if (!sender.ok) {
    const masked = redactEmail(String(msg.from ?? '')).slice(0, SENDER_MAX);
    logger.warn(`${LOG} rejected — reason=${sender.reason} sender=${masked}`);
    const logId = await logRow(db, msg, { outcome: 'rejected', reason: sender.reason, sender: masked }, rereadLogId);
    if (!logId) return;
    counts.rejected += 1;
    deps.rejectedIds.push(logId);   // one push for the run's rejects, after the loop
    return;
  }
  // Only now, with the sender accepted, are any attachments fetched
  const pdfs = await readAttachments(msg, deps);
  let read = await extractBookings(
    { subject: msg.subject, html: msg.html, text: msg.text, receivedAt: msg.receivedDateTime, pdfs },
    { env: modelEnv ?? env, ...(ollama && { ollama }) },
  );
  if (!read.bookings?.length) {
    // extractBookings always gives one; never file an email as a duplicate of nothing
    const booking = noneBooking(msg.subject, msg.receivedDateTime);
    read = { method: 'none', bookings: [{ booking, flags: noneFlags(booking) }] };
  }
  const filed = await fileMessage(db, msg, read, rereadLogId);
  if (!filed.logId) return;
  counts[filed.outcome] += 1;
  const push = filedPush(filed);
  if (push) await pushOnce(push, filed.logId, deps);
}

// Rows logged before links were saved (or whose link Graph gave later) get
// the link from this run's listing: one parameterised UPDATE, only Outlook's
// own links (utils/tripMailLink.js), never over a link already there, never
// on a `requeued` row (its re-read sets it). Nothing is re-read or filed.
// Logs the count only, and only when some were filled.
async function fillLinks(db, messages, logged) {
  const ids = [];
  const links = [];
  for (const m of messages) {
    const row = logged.get(m.internetMessageId);
    if (!row || row.outcome === REQUEUED || row.web_link != null) continue;
    const { link } = outlookWebLink(m.webLink);
    if (!link || ids.includes(m.internetMessageId)) continue;
    ids.push(m.internetMessageId);
    links.push(link);
  }
  if (!ids.length) return;
  try {
    const { rowCount } = await db.query(
      `UPDATE trip_mail_log SET web_link = v.link
         FROM unnest($1::text[], $2::text[]) AS v(message_id, link)
        WHERE trip_mail_log.message_id = v.message_id AND trip_mail_log.web_link IS NULL AND trip_mail_log.outcome <> $3`,
      [ids, links, REQUEUED],
    );
    if (rowCount > 0) logger.info(`${LOG} links filled — n=${rowCount}`);
  } catch (err) {
    // Never fails the run: the next one tries again
    logger.warn(`${LOG} links not filled — err=${err?.code ?? err?.name ?? 'error'}`);
  }
}

// One "Trips email rejected" push per run, claimed on the run's first rejected log row
async function pushRejects(ids, deps) {
  if (!ids.length) return;
  const title = ids.length === 1 ? 'Trips email rejected' : `${ids.length} Trips emails rejected`;
  await pushOnce(mailMessage(title, 'sender check failed', '/admin/trips.html', ids[0]), ids[0], deps);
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

// Has the token worked before? An ok run this boot, or the last recorded run
// ok (or already token-refused). Never throws.
async function tokenWorkedBefore(db) {
  if (okSinceBoot) return true;
  try {
    const last = await readTripMailStatus({ db });
    return last?.result === 'ok' || last?.reason === 'token-refused';
  } catch {
    return false;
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
 * clearNotConfigured (Check now): forget a "not configured" latch and ask for
 * the token once more.
 * @returns {Promise<{ result: 'ok'|'not-configured'|'failed', checked, imported, rejected, unreadable, duplicate, busy? }>}
 * (busy: true when another run was going, so this one did nothing; the
 * recorded run also carries reason: 'token-refused' when that is why it failed)
 */
export async function runTripMailCheck({
  now = new Date(), db = pool, env = process.env, source = graphMailSource, send = sendToAllDevices,
  readSettings = readPushSettings, ollama, graph = {}, clearNotConfigured = false, readPdfsImpl = readPdfs,
  readModelEnv = readTripsModelEnv,
} = {}) {
  const counts = { checked: 0, imported: 0, rejected: 0, unreadable: 0, duplicate: 0 };
  const real = source === graphMailSource;
  if (!real && (env.DEPLOY_ENV !== 'dev' || process.env.DEPLOY_ENV === 'prod')) {
    logger.error(`${LOG} refused — reason=test-source-outside-dev env=${env.DEPLOY_ENV ?? 'unset'}`);
    return { result: 'failed', ...counts };
  }
  if (running) {
    // routine while a long run (model passes, #776) goes on: info, not warn
    logger.info(`${LOG} run skipped — the previous run is still going`);
    return { result: 'failed', busy: true, ...counts };
  }
  running = true;
  if (real && clearNotConfigured && notConfigured) {
    logger.info(`${LOG} check now — trying again after not-configured reason=${notConfigured}`);
    notConfigured = null;
  }
  const started = Date.now();
  let result = 'ok';
  let reason;
  try {
    if (real && !notConfigured && !isOAuth2Configured(env)) markNotConfigured('no-outlook');
    if (real && notConfigured) {
      logger.debug(`${LOG} skipped — not configured reason=${notConfigured}`);
      result = 'not-configured';
      return { result, ...counts };
    }
    const since = new Date(now.getTime() - TRIPS_MAIL_LOOKBACK_DAYS * DAY_MS);
    let messages;
    try {
      messages = await source.list({ since, env, ...graph });
    } catch (err) {
      if (err instanceof MailCheckError && err.notConfigured && real && await tokenWorkedBefore(db)) {
        // It worked before, so this is a revoked or expired token, not setup still to do: red, retried each run
        logger.error(`${LOG} token refused — status=${err.status ?? 'token'} code=${err.code} (it worked before: re-run scripts/generate-outlook-refresh-token.js; RUNBOOK §16)`);
        result = 'failed';
        reason = 'token-refused';
      } else if (err instanceof MailCheckError && err.notConfigured) {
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
    // Already logged → skipped, unless its row is `requeued` (Read again)
    const { rows } = ids.length
      ? await db.query('SELECT id, message_id, outcome, web_link FROM trip_mail_log WHERE message_id = ANY($1::text[])', [ids])
      : { rows: [] };
    const logged = new Map(rows.map((r) => [r.message_id, r]));
    const rereadOf = (m) => (logged.get(m.internetMessageId)?.outcome === REQUEUED ? logged.get(m.internetMessageId).id : null);
    const fresh = messages.filter((m) => ids.includes(m.internetMessageId) && (!logged.has(m.internetMessageId) || rereadOf(m)));
    counts.checked = fresh.length;
    await fillLinks(db, messages, logged);
    if (!fresh.length) return { result, ...counts };

    const settings = await readSettings({ env, db }).catch((err) => {
      logger.warn({ err: err?.message }, `${LOG} could not read the push settings — no trip-mail push this run`);
      return null;
    });
    // The model settings (#772): the Settings page's values over the TRIPS_OLLAMA_* defaults,
    // read once for the run (Check now and Read again run this too); never throws
    const modelEnv = await readModelEnv(db, env);
    const deps = { db, env, modelEnv, send, settings, now, ollama, source, graph, readPdfsImpl, rejectedIds: [] };
    for (const msg of fresh) {
      try {
        await checkMessage(msg, counts, deps, rereadOf(msg));
      } catch (err) {
        // Not logged as read, so the next run tries it again
        result = 'failed';
        logger.error({ err: err?.message }, `${LOG} message failed — reason=${err?.code ?? err?.name ?? 'error'}`);
      }
    }
    await pushRejects(deps.rejectedIds, deps);
    return { result, ...counts };
  } catch (err) {
    result = 'failed';
    logger.error({ err: err?.message }, `${LOG} run failed`);
    return { result, ...counts };
  } finally {
    running = false;
    // A run that is only "not configured" says so at debug: the once-per-boot line is the warning
    const level = { ok: 'info', failed: 'warn' }[result] ?? 'debug';
    const ms = Date.now() - started;
    logger[level](`${LOG} run — checked=${counts.checked} imported=${counts.imported} rejected=${counts.rejected}`
      + ` unreadable=${counts.unreadable} duplicate=${counts.duplicate} ms=${ms} result=${result}`);
    // Only the real check is the Stats row: a test-source run (dev E2E) never paints over it
    if (real) {
      if (result === 'ok') okSinceBoot = true;
      // at is the run's finish (its start plus how long it took): a long run
      // (model passes, #776) mustn't leave the Stats row already stale (jobStatus.js)
      await recordRun(db, { at: new Date(now.getTime() + ms).toISOString(), result, ...(reason && { reason }), counts });
    }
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
