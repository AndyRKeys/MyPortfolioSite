/**
 * Forwarded trip emails (#731; #763 pulled into #764). Admin only, mounted at
 * /api/trips/mail (before /api/trips):
 *   POST /check-now           run the mail check now (utils/tripMailJob.js),
 *                             trying the token again if it was "not configured"
 *   GET  /log                 the last 30 days of trip_mail_log, newest first,
 *                             each with its Outlook link (web_link) or null
 *   POST /log/:id/reread      Read again: the row becomes `requeued` (its old
 *                             draft is kept), then the check runs; the check
 *                             reads it once more and adds a new draft
 *   GET  /settings            the trips model settings (#772, the Settings
 *                             page's "Trips email reading" card): model,
 *                             think, timeout_ms, ctx, each one's source
 *                             (saved|env), the .env defaults, the bounds and
 *                             the models the host's Ollama lists (null with
 *                             models_error while it's down; never a failure)
 *   PUT  /settings            change any of them (null: back to its .env
 *                             default); a changed model must be one Ollama
 *                             lists (503 while Ollama is down; the other
 *                             fields still save); audited with the values
 *   DELETE /settings          Reset to .env defaults: clears all four
 * Check now has a tight run limit (6 a minute) and Read again a looser one of
 * its own (60 a minute: it only marks a row); both apply to the admin JWT too
 * (the default skip would exempt the only caller who gets past
 * authenticate). One run at a time: 409 from Check now while one is going;
 * Read again is still queued then (202) and that run or the next one reads it.
 *
 * The log carries booking titles and each email's Outlook link (web_link,
 * migration 015) to the owner's own page only: never into log lines, audit
 * rows, pushes or search. Logs and audit rows carry ids, outcomes and
 * counts only.
 */
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { pool } from '../db/pool.js';
import { withTransaction } from '../db/transaction.js';
import { rateLimiterOptions } from '../middleware/rateLimiter.js';
import { resolveUser } from '../middleware/resolveUser.js';
import { authenticate } from '../middleware/authenticate.js';
import { noStore } from '../middleware/cacheHeaders.js';
import { exemptIfServiceAccount } from '../utils/serviceKey.js';
import { logAudit } from '../utils/audit.js';
import { logger } from '../utils/logger.js';
import { requireUuid } from '../utils/uuid.js';
import { runTripMailCheck, isTripMailCheckRunning } from '../utils/tripMailJob.js';
import {
  readTripsModelSettings, saveTripsModelSettings, validateTripsModelPatch, listOllamaModels, TRIPS_MODEL_BOUNDS,
} from '../utils/tripsModelSettings.js';
import {
  TRIPS_RATE_WINDOW_MS, TRIPS_RATE_LIMIT, TRIPS_MAIL_LOOKBACK_DAYS,
  TRIPS_MAIL_RUN_RATE_WINDOW_MS, TRIPS_MAIL_RUN_RATE_LIMIT, TRIPS_MAIL_LOG_MAX,
  TRIPS_MAIL_REREAD_RATE_WINDOW_MS, TRIPS_MAIL_REREAD_RATE_LIMIT,
} from '../utils/constants.js';

const LOG = '[trips/mail]';
const BUSY = 'A check is already running';

const router = Router();

// The trips budget (same keyType as routes/trips.js: one budget for the area)
const tripsRateLimit = rateLimit(rateLimiterOptions({
  windowMs: TRIPS_RATE_WINDOW_MS,
  limit:    TRIPS_RATE_LIMIT,
  keyType:  'trips',
}));

// Each run reads the mailbox and may ask the local model about every email:
// at most 6 a minute, admin JWT included (service account only exempt, as ai-lab's write limit)
const tripsMailRunLimit = rateLimit(rateLimiterOptions({
  windowMs: TRIPS_MAIL_RUN_RATE_WINDOW_MS,
  limit:    TRIPS_MAIL_RUN_RATE_LIMIT,
  keyType:  'trips-mail-run',
  skip:     exemptIfServiceAccount,
}));

// Read again only marks the row `requeued` and starts a run only when none is
// going (the single-run guard), so pressing it on several emails is cheap:
// 60 a minute, admin JWT included, its own budget (never Check now's)
const tripsMailRereadLimit = rateLimit(rateLimiterOptions({
  windowMs: TRIPS_MAIL_REREAD_RATE_WINDOW_MS,
  limit:    TRIPS_MAIL_REREAD_RATE_LIMIT,
  keyType:  'trips-mail-reread',
  skip:     exemptIfServiceAccount,
}));

const countsOf = ({ result, checked, imported, rejected, unreadable, duplicate }) => ({ result, checked, imported, rejected, unreadable, duplicate });
const countsText = (r) => `result=${r.result} checked=${r.checked} imported=${r.imported} rejected=${r.rejected}`
  + ` unreadable=${r.unreadable} duplicate=${r.duplicate}`;

// The real check (the job's own Graph source), clearing a "not configured" latch first
async function runNow(trigger) {
  const started = Date.now();
  const result = await runTripMailCheck({ clearNotConfigured: true });
  if (!result.busy) logger.info(`${LOG} ${trigger} finished — ${countsText(result)} ms=${Date.now() - started}`);
  return result;
}

// ── Check now

router.post('/check-now', tripsRateLimit, tripsMailRunLimit, resolveUser, authenticate, noStore, async (req, res, next) => {
  try {
    if (isTripMailCheckRunning()) {
      logger.info(`${LOG} check now refused — a check is already running`);
      return res.status(409).json({ error: BUSY });
    }
    logger.info(`${LOG} check now — started by admin`);
    const result = await runNow('check now');
    if (result.busy) return res.status(409).json({ error: BUSY });
    await logAudit(req, 'trips.mail.check_now', 'trip_mail', null, { result: result.result });
    res.json(countsOf(result));
  } catch (err) {
    logger.error({ err: err?.message }, `${LOG} check now failed`);
    next(err);
  }
});

// ── The log

router.get('/log', tripsRateLimit, resolveUser, authenticate, noStore, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT l.id, l.received_at, l.created_at, l.outcome, l.reason, l.sender_masked, l.booking_id, l.web_link, l.booking_count,
              b.title AS booking_title, b.type AS booking_type, b.status AS booking_status, b.trip_id AS booking_trip_id
       FROM trip_mail_log l
       LEFT JOIN trip_bookings b ON b.id = l.booking_id
       WHERE COALESCE(l.received_at, l.created_at) >= now() - make_interval(days => $1)
       ORDER BY COALESCE(l.received_at, l.created_at) DESC, l.created_at DESC
       LIMIT $2`,
      [TRIPS_MAIL_LOOKBACK_DAYS, TRIPS_MAIL_LOG_MAX],
    );
    res.json({
      lookback_days: TRIPS_MAIL_LOOKBACK_DAYS,
      log: rows.map((r) => ({
        id: r.id, received_at: r.received_at, created_at: r.created_at, outcome: r.outcome, reason: r.reason,
        sender_masked: r.sender_masked,
        // Outlook's own link to the email (migration 015), or null; checked again by the page
        web_link: r.web_link ?? null,
        // how many bookings the email's latest read saved (migration 016); null for rows read before it (shown as one)
        booking_count: r.booking_count ?? null,
        // booking_id is cleared when its booking is deleted (ON DELETE SET NULL)
        booking: r.booking_id
          ? { id: r.booking_id, title: r.booking_title, type: r.booking_type, status: r.booking_status, trip_id: r.booking_trip_id }
          : null,
      })),
    });
  } catch (err) {
    logger.error({ err: { message: err?.message, code: err?.code } }, `${LOG} log list failed`);
    next(err);
  }
});

// ── Read again

class Refused extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

router.post('/log/:id/reread', tripsRateLimit, tripsMailRereadLimit, resolveUser, authenticate, requireUuid(), noStore, async (req, res, next) => {
  const { id } = req.params;
  try {
    await withTransaction(async (client) => {
      const { rows } = await client.query(
        `SELECT id, outcome,
                COALESCE(received_at, created_at) < now() - make_interval(days => $2) AS too_old
         FROM trip_mail_log WHERE id = $1 FOR UPDATE`,
        [id, TRIPS_MAIL_LOOKBACK_DAYS],
      );
      if (!rows.length) throw new Refused(404, 'Email not found');
      if (rows[0].too_old) throw new Refused(409, `This email is older than ${TRIPS_MAIL_LOOKBACK_DAYS} days, so the check no longer reads it`);
      if (rows[0].outcome === 'requeued') throw new Refused(409, 'Already queued to be read again');
      // The old draft, if any, stays as it is: the re-read adds a new one
      await client.query("UPDATE trip_mail_log SET outcome = 'requeued', booking_id = NULL WHERE id = $1", [id]);
    });
  } catch (err) {
    if (err instanceof Refused) {
      logger.info(`${LOG} reread refused — log=${id} status=${err.status}`);
      return res.status(err.status).json({ error: err.message });
    }
    logger.error({ err: { message: err?.message, code: err?.code } }, `${LOG} reread failed — log=${id}`);
    return next(err);
  }
  logger.info(`${LOG} requeued — log=${id}`);
  try {
    await logAudit(req, 'trips.mail.reread', 'trip_mail_log', id, null);
    if (isTripMailCheckRunning()) {
      logger.info(`${LOG} reread queued — log=${id} (a check is running; it or the next one reads it)`);
      return res.status(202).json({ queued: true });
    }
    const result = await runNow('reread check');
    if (result.busy) return res.status(202).json({ queued: true });
    res.json({ queued: true, ...countsOf(result) });
  } catch (err) {
    logger.error({ err: err?.message }, `${LOG} reread check failed — log=${id}`);
    next(err);
  }
});

// ── Model settings (#772)

const SETTINGS_LOG = '[trips/model-settings]';
// The API's names for the fields (snake_case, as the rest of this route) ↔ utils/tripsModelSettings.js
const API_FIELDS = Object.freeze({ model: 'model', think: 'think', timeout_ms: 'timeoutMs', ctx: 'ctx' });
const toApi = (obj) => Object.fromEntries(Object.entries(API_FIELDS).map(([api, f]) => [api, obj[f]]));

// The models Ollama lists, or null when it isn't answering (logged once per request)
async function modelsOrNull() {
  try {
    return await listOllamaModels(process.env);
  } catch (err) {
    logger.warn(`${SETTINGS_LOG} Ollama not answering — models=none reason=${err?.code ?? 'error'}`);
    return null;
  }
}

async function settingsBody(models) {
  const s = await readTripsModelSettings(pool, process.env);
  return {
    ...toApi(s),
    source: toApi(s.source),
    defaults: toApi(s.defaults),
    bounds: Object.fromEntries(Object.entries({ timeout_ms: 'timeoutMs', ctx: 'ctx' })
      .map(([api, f]) => [api, { min: TRIPS_MODEL_BOUNDS[f][0], max: TRIPS_MODEL_BOUNDS[f][1] }])),
    models,
    ...(models === null && { models_error: 'unreachable' }),
  };
}

router.get('/settings', tripsRateLimit, resolveUser, authenticate, noStore, async (req, res, next) => {
  try {
    res.json(await settingsBody(await modelsOrNull()));
  } catch (err) {
    logger.error({ err: { message: err?.message, code: err?.code } }, `${SETTINGS_LOG} could not read the settings`);
    next(err);
  }
});

router.put('/settings', tripsRateLimit, resolveUser, authenticate, noStore, async (req, res, next) => {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null;
  const unknown = body ? Object.keys(body).find((k) => !(k in API_FIELDS)) : null;
  if (!body || unknown) {
    return res.status(400).json({ error: unknown ? `Unknown setting: ${unknown.slice(0, 40)}` : 'Expected an object' });
  }
  const checked = validateTripsModelPatch(Object.fromEntries(Object.entries(body).map(([k, v]) => [API_FIELDS[k], v])));
  if (!checked.ok) {
    logger.info(`${SETTINGS_LOG} save refused — reason=invalid`);
    return res.status(400).json({ error: checked.error.replace('timeoutMs', 'timeout_ms') });
  }
  const { patch } = checked;
  try {
    let models;
    const current = await readTripsModelSettings(pool, process.env);
    // A changed model must be one the host's Ollama lists, so a typo can't be saved
    if (typeof patch.model === 'string' && patch.model !== current.model) {
      models = await modelsOrNull();
      if (models === null) {
        logger.info(`${SETTINGS_LOG} save refused — reason=ollama-unreachable field=model`);
        return res.status(503).json({ error: "Ollama isn't answering, so the model can't be checked. Save the other settings without changing the model, or try again once Ollama is back" });
      }
      if (!models.includes(patch.model)) {
        logger.info(`${SETTINGS_LOG} save refused — reason=model-not-listed`);
        return res.status(400).json({ error: "That model is not one the host's Ollama lists" });
      }
    }
    await saveTripsModelSettings(pool, patch);
    const changed = toApiPatch(patch);
    logger.info(`${SETTINGS_LOG} saved by admin — fields=${Object.keys(changed).join(',')}`);
    // values are not secret: the model's name, on/off and two numbers
    await logAudit(req, 'trips.mail.settings', 'app_settings', null, { changed });
    res.json(await settingsBody(models ?? await modelsOrNull()));
  } catch (err) {
    logger.error({ err: { message: err?.message, code: err?.code } }, `${SETTINGS_LOG} could not save the settings`);
    next(err);
  }
});

// The patch in the API's names, in its order ({ timeout_ms, ctx } …)
function toApiPatch(patch) {
  return Object.fromEntries(Object.entries(API_FIELDS).filter(([, f]) => f in patch).map(([api, f]) => [api, patch[f]]));
}

router.delete('/settings', tripsRateLimit, resolveUser, authenticate, noStore, async (req, res, next) => {
  try {
    await saveTripsModelSettings(pool, { model: null, think: null, timeoutMs: null, ctx: null });
    logger.info(`${SETTINGS_LOG} reset to .env by admin`);
    await logAudit(req, 'trips.mail.settings', 'app_settings', null, { reset: true });
    res.json(await settingsBody(await modelsOrNull()));
  } catch (err) {
    logger.error({ err: { message: err?.message, code: err?.code } }, `${SETTINGS_LOG} could not reset the settings`);
    next(err);
  }
});

export default router;
