import { Router } from 'express';
import { pool } from '../db/pool.js';
import { logger } from '../utils/logger.js';
import { authenticate } from '../middleware/authenticate.js';
import { resolveUser } from '../middleware/resolveUser.js';
import { rateLimit } from 'express-rate-limit';
import { PostgresStore } from '../middleware/postgresStore.js';
import { exemptIfTrusted } from '../utils/serviceKey.js';
import { isEmailConfigured, sendErrorAlertEmail } from '../utils/email.js';

const router = Router();

// ── Environment checks ────────────────────────────────────────────────────────
// Dev-only test endpoints (/test-errors, /test-complete) are enabled ONLY when
// NODE_ENV is explicitly 'development'. Unset or any other value fails closed
// (#567: NODE_ENV was never set in prod, so the old !== 'production' check
// treated prod as dev). GET /errors no longer depends on NODE_ENV at all.
const IS_DEV = process.env.NODE_ENV === 'development';

// ── Rate limiting ─────────────────────────────────────────────────────────────
const debugRateLimit = rateLimit({
  windowMs:        60 * 1000,
  limit:           50,
  keyGenerator:    (req) => req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress,
  skip:            exemptIfTrusted,
  message:         { error: 'Rate limited' },
  standardHeaders: true,
  legacyHeaders:   false,
  validate:        { positiveHits: false },
  store:           new PostgresStore({ windowMs: 60 * 1000, keyType: 'debug' }),
});

// ── Alert threshold ───────────────────────────────────────────────────────────
// Fire an email when this many errors arrive within the window. Cooldown
// prevents repeated alerts for sustained storms — one email per window max.
// The cooldown timestamp is persisted to the `app_settings` table (#371) so
// that a container restart inside the window does not re-fire an alert that
// was already sent before the restart.
const ALERT_THRESHOLD        = parseInt(process.env.ERROR_ALERT_THRESHOLD || '20');
const ALERT_WINDOW_MS        = parseInt(process.env.ERROR_ALERT_WINDOW_MS  || String(15 * 60 * 1000));
const ALERT_WINDOW_MIN       = Math.round(ALERT_WINDOW_MS / 60_000);
const LAST_ALERT_SETTING_KEY = 'last_error_alert_at';
let _lastAlertAt = 0;

// Restore the cooldown timestamp from the DB on module load. Fire-and-forget:
// if the DB is not yet ready (boot ordering) or the row doesn't exist, log a
// warning and leave _lastAlertAt at 0 — at worst we may send one extra alert
// on the first request after startup, never one less.
(async () => {
  try {
    const result = await pool.query(
      'SELECT value FROM app_settings WHERE key = $1',
      [LAST_ALERT_SETTING_KEY]
    );
    if (result.rows.length === 0) return;
    const parsed = parseInt(result.rows[0].value, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      _lastAlertAt = parsed;
      logger.info(
        { lastAlertAt: new Date(parsed).toISOString() },
        '[debug/errors] Restored alert cooldown timestamp from app_settings'
      );
    }
  } catch (err) {
    logger.warn(
      { err: err.message },
      '[debug/errors] Could not restore alert cooldown from app_settings — starting from 0'
    );
  }
})();

async function maybeAlert() {
  if (!isEmailConfigured()) return;
  const adminEmail = process.env.ADMIN_EMAIL;
  if (!adminEmail) return;

  // Cooldown: skip if we already alerted within this window
  if (Date.now() - _lastAlertAt < ALERT_WINDOW_MS) return;

  const windowStart = new Date(Date.now() - ALERT_WINDOW_MS).toISOString();
  const result = await pool.query(
    'SELECT COUNT(*)::int AS count FROM client_errors WHERE received_at > $1',
    [windowStart]
  );
  const count = result.rows[0].count;
  if (count < ALERT_THRESHOLD) return;

  // Fetch top error types/messages for the email body
  const top = await pool.query(
    `SELECT type, message, COUNT(*)::int AS count
       FROM client_errors
      WHERE received_at > $1
      GROUP BY type, message
      ORDER BY count DESC
      LIMIT 5`,
    [windowStart]
  );

  const now = Date.now();
  _lastAlertAt = now;
  // Persist the new cooldown timestamp so a container restart in the next
  // ALERT_WINDOW_MS does not re-fire (#371). Failure here must not block the
  // email — the in-memory cooldown still holds until the next restart.
  try {
    await pool.query(
      `INSERT INTO app_settings (key, value, updated_at)
            VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE
            SET value = EXCLUDED.value, updated_at = NOW()`,
      [LAST_ALERT_SETTING_KEY, String(now)]
    );
  } catch (err) {
    logger.error(
      { err: err.message },
      '[debug/errors] Failed to persist alert cooldown to app_settings — will reset on restart'
    );
  }
  logger.warn({ count, windowMin: ALERT_WINDOW_MIN }, '[debug/errors] Alert threshold reached — sending email');
  await sendErrorAlertEmail({ count, windowMinutes: ALERT_WINDOW_MIN, topErrors: top.rows, adminEmail });
}

// ── Sanitize log output ───────────────────────────────────────────────────────
function sanitizeForLog(str, maxLen = 200) {
  if (typeof str !== 'string') return '[non-string]';
  return str.slice(0, maxLen).replace(/[\n\r]/g, '\\n');
}

function sanitizeForDb(str, maxLen) {
  if (typeof str !== 'string' && str !== null && str !== undefined) return null;
  if (!str) return null;
  return str.slice(0, maxLen);
}

// Drop query string and fragment from a reported URL before storing it.
// Page URLs can carry secrets (e.g. /login/?token=<magic-link token>) and the
// stored rows are readable by the admin and included in alert emails (#567).
export function stripUrlQuery(v) {
  if (typeof v !== 'string') return v;
  const cut = v.search(/[?#]/);
  return cut === -1 ? v : v.slice(0, cut);
}

function isValidUuid(v) {
  return typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

/**
 * POST /debug/errors — Receive frontend errors from error-logger.js.
 * Persists to client_errors table and triggers threshold alerting (#333).
 */
router.post('/errors', debugRateLimit, resolveUser, async (req, res) => {
  const { type, message, timestamp, lineno, colno, stack, sessionId, requestId } = req.body;
  const url      = stripUrlQuery(req.body.url);
  const filename = stripUrlQuery(req.body.filename);

  if (!type || !message) {
    const bodySample = sanitizeForLog(JSON.stringify(req.body));
    logger.warn({ bodySample }, '[debug/errors] Malformed error report');
    return res.json({ received: false, error: 'Missing type or message' });
  }

  const typeLog      = sanitizeForLog(type, 50);
  const messageLog   = sanitizeForLog(message, 200);
  const urlLog       = sanitizeForLog(url, 300);
  const filenameLog  = filename  ? sanitizeForLog(filename, 100)  : null;
  const sessionIdLog = sessionId ? sanitizeForLog(sessionId, 40)  : null;
  const requestIdLog = requestId ? sanitizeForLog(requestId, 40)  : null;
  const stackLog     = stack
    ? sanitizeForLog(stack, 300).split('\\n').slice(0, 3).join(' | ')
    : undefined;

  logger.error(
    { type: typeLog, url: urlLog, file: filenameLog, lineno, colno,
      clientTimestamp: timestamp, stack: stackLog,
      sessionId: sessionIdLog, requestId: requestIdLog },
    `[debug/errors] Frontend error — ${messageLog}`
  );

  // Persist to DB — failures are non-fatal; reporting must never break the page
  try {
    await pool.query(
      `INSERT INTO client_errors
         (type, message, url, filename, lineno, colno, stack, session_id, request_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        sanitizeForDb(type, 50),
        sanitizeForDb(message, 1000),
        sanitizeForDb(url, 500),
        sanitizeForDb(filename, 300),
        Number.isInteger(lineno) ? lineno : null,
        Number.isInteger(colno)  ? colno  : null,
        sanitizeForDb(stack, 2000),
        isValidUuid(sessionId) ? sessionId : null,
        isValidUuid(requestId) ? requestId : null,
      ]
    );
    // Check alert threshold asynchronously — don't hold up the response
    maybeAlert().catch(err => logger.error({ err }, '[debug/errors] Alert check failed'));
  } catch (err) {
    logger.error({ err }, '[debug/errors] Failed to persist error to DB');
  }

  res.json({ received: true });
});

/**
 * POST /debug/csp-violations — Receive CSP policy violation reports.
 */
router.post('/csp-violations', debugRateLimit, resolveUser, async (req, res) => {
  const report = req.body['csp-report'] || req.body;
  const { 'document-uri': url, 'violated-directive': directive, 'blocked-uri': blocked, 'source-file': source } = report;

  logger.warn(
    {
      url:       sanitizeForLog(stripUrlQuery(url), 200),
      directive: sanitizeForLog(directive, 100),
      blocked:   sanitizeForLog(stripUrlQuery(blocked), 200),
      source:    source ? sanitizeForLog(stripUrlQuery(source), 200) : 'unknown',
    },
    '[debug/csp-violations] CSP violation reported'
  );

  res.json({ received: true });
});

/**
 * GET /debug/errors — Return persisted frontend errors. Admin JWT required in
 * every environment (#567). Limiter precedes authenticate for CodeQL.
 */
router.get('/errors', debugRateLimit, authenticate, async (req, res, next) => {
  try {
    const limit  = Math.min(parseInt(req.query.limit  || '50'), 200);
    const offset = Math.max(parseInt(req.query.offset || '0'),  0);
    const result = await pool.query(
      `SELECT id, type, message, url, filename, lineno, colno, stack,
              session_id, request_id, received_at
         FROM client_errors
        ORDER BY received_at DESC
        LIMIT $1 OFFSET $2`,
      [limit, offset]
    );
    const countResult = await pool.query('SELECT COUNT(*)::int AS total FROM client_errors');
    res.json({ total: countResult.rows[0].total, errors: result.rows });
  } catch (err) {
    next(Object.assign(new Error('Database error'), { status: 500, cause: err }));
  }
});

/**
 * GET /debug/test-errors — Trigger test errors for verification (dev only).
 */
router.get('/test-errors', (req, res) => {
  if (!IS_DEV) {
    return res.status(403).json({ error: 'Debug endpoints not available in production' });
  }

  res.send(`
<!DOCTYPE html>
<html>
<head>
  <title>Error Logger Test</title>
  <script type="module" src="/resources/js/error-logger.js"></script>
  <script type="module" src="/resources/js/test-errors.js"></script>
</head>
<body>
  <h1>Error Logger Test in Progress</h1>
  <p>Check server logs for 4 test errors...</p>
</body>
</html>
  `);
});

/**
 * POST /debug/test-complete — Signal that test errors have been logged (dev only).
 */
router.post('/test-complete', (req, res) => {
  if (!IS_DEV) {
    return res.status(403).json({ error: 'Debug endpoints not available in production' });
  }

  logger.info('[debug/test-complete] Error logger test complete');
  res.json({ status: 'test-complete' });
});

export default router;
