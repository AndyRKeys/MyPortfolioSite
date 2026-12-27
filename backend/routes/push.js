/**
 * Push notifications (#549): the owner's devices, a test send and the switch.
 * Admin only: every route needs the admin JWT, is rate limited and no-store.
 *
 *   GET    /push/public-key    { configured, publicKey } (the VAPID public key)
 *   POST   /push/subscribe     this device's PushSubscription.toJSON()
 *   DELETE /push/subscribe     { endpoint }: this device turns push off
 *   GET    /push/devices       the list (a hash of each endpoint, never the endpoint)
 *   DELETE /push/devices/:id   remove a device from the list
 *   POST   /push/test          a test notification to every device
 *   GET    /push/settings      { loginAlerts, morningSummary, summaryTime, taskReminders,
 *                                routineEvents, overdueEvents, deployResults, the trip switches
 *                                tripBookings, tripCheckin, tripUpcoming, tripMail, tripSummary,
 *                                the trip lead times tripFlightLeadMin, tripOtherLeadMin,
 *                                tripCheckinLeadMin (minutes, 5-10080), tripUpcomingDays (1-30),
 *                                source }
 *   PUT    /push/settings      any non-empty subset of those (not source); answers with all
 *
 * Endpoints and subscription keys go in no log, response or audit detail: only
 * the push service's host and the device label do.
 *   [push/routes] <action> — label=… host=…
 *   [push/routes] subscribe refused — reason=… host=…
 */
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { pool } from '../db/pool.js';
import { rateLimiterOptions } from '../middleware/rateLimiter.js';
import { resolveUser } from '../middleware/resolveUser.js';
import { authenticate } from '../middleware/authenticate.js';
import { noStore } from '../middleware/cacheHeaders.js';
import { validate, PushSubscribeSchema, PushUnsubscribeSchema, PushSettingsSchema } from '../middleware/validate.js';
import { logAudit } from '../utils/audit.js';
import { logger } from '../utils/logger.js';
import { UUID_RE, requireUuid } from '../utils/uuid.js';
import { checkVapidEnv } from '../utils/vapidConfig.js';
import { validateSubscription, endpointHost, endpointHash, sendToAllDevices } from '../utils/push.js';
import { readPushSettings, savePushSettings } from '../utils/pushSettings.js';
import { shortUserAgent } from '../utils/securityAlerts.js';
import { PUSH_RATE_WINDOW_MS, PUSH_RATE_LIMIT, PUSH_MAX_DEVICES } from '../utils/constants.js';

const router = Router();
const LOG = '[push/routes]';

const pushRateLimit = rateLimit(rateLimiterOptions({
  windowMs: PUSH_RATE_WINDOW_MS,
  limit:    PUSH_RATE_LIMIT,
  keyType:  'push',
}));

// Every response, 401s and errors included, is private to the admin
router.use(noStore);

const NOT_CONFIGURED = { error: 'Push is not configured' };

const TEST_MESSAGE = Object.freeze({
  title: 'Test notification', body: 'Push notifications work on this device.', url: '/admin/settings.html', tag: 'push-test', kind: 'test',
});

router.get('/public-key', pushRateLimit, resolveUser, authenticate, noStore, (req, res) => {
  const vapid = checkVapidEnv();
  res.json({ configured: vapid.ok, publicKey: vapid.ok ? vapid.publicKey : null });
});

router.post('/subscribe', pushRateLimit, resolveUser, authenticate, noStore, validate(PushSubscribeSchema), async (req, res, next) => {
  if (!checkVapidEnv().ok) return res.status(503).json(NOT_CONFIGURED);
  const sub = validateSubscription(req.body);
  const host = endpointHost(req.body.endpoint);
  if (!sub.ok) {
    logger.warn(`${LOG} subscribe refused — reason=${sub.reason} host=${host}`);
    return res.status(400).json({ error: 'This subscription cannot be used', reason: sub.reason });
  }
  const label = shortUserAgent(req.headers['user-agent']);
  const userId = typeof req.user?.id === 'string' && UUID_RE.test(req.user.id) ? req.user.id : null;
  try {
    const { rows: [state] } = await pool.query(
      `SELECT (SELECT count(*) FROM push_subscriptions)::int AS n,
              EXISTS (SELECT 1 FROM push_subscriptions WHERE endpoint = $1) AS known`,
      [sub.endpoint],
    );
    if (!state.known && state.n >= PUSH_MAX_DEVICES) {
      logger.warn(`${LOG} subscribe refused — reason=device-limit host=${host} devices=${state.n}`);
      return res.status(409).json({ error: 'Device limit reached' });
    }
    const { rows: [row] } = await pool.query(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, label)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (endpoint) DO UPDATE SET
         p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, label = EXCLUDED.label,
         user_id = COALESCE(EXCLUDED.user_id, push_subscriptions.user_id), failure_count = 0
       RETURNING id, label, (xmax = 0) AS created`,
      [userId, sub.endpoint, sub.p256dh, sub.auth, label],
    );
    logger.info(`${LOG} subscribed — label=${label} host=${host} created=${row.created}`);
    await logAudit(req, 'push.subscribed', 'push_subscription', row.id, { label, host });
    res.status(row.created ? 201 : 200).json({ id: row.id, label: row.label, created: row.created });
  } catch (err) {
    logger.error({ err: err.message }, `${LOG} subscribe failed — host=${host}`);
    next(err);
  }
});

router.delete('/subscribe', pushRateLimit, resolveUser, authenticate, noStore, validate(PushUnsubscribeSchema), async (req, res, next) => {
  const host = endpointHost(req.body.endpoint);
  try {
    const { rows } = await pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1 RETURNING id, label', [req.body.endpoint]);
    if (!rows.length) return res.status(404).json({ error: 'Device not found' });
    logger.info(`${LOG} unsubscribed — label=${rows[0].label} host=${host}`);
    await logAudit(req, 'push.unsubscribed', 'push_subscription', rows[0].id, { label: rows[0].label, host });
    res.status(204).end();
  } catch (err) {
    logger.error({ err: err.message }, `${LOG} unsubscribe failed — host=${host}`);
    next(err);
  }
});

router.get('/devices', pushRateLimit, resolveUser, authenticate, noStore, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, endpoint, label, created_at, last_success_at, last_failure_at, failure_count
         FROM push_subscriptions ORDER BY created_at, id`,
    );
    res.json({
      devices: rows.map((r) => ({
        id: r.id, label: r.label, host: endpointHost(r.endpoint), endpointHash: endpointHash(r.endpoint),
        createdAt: r.created_at, lastSuccessAt: r.last_success_at, lastFailureAt: r.last_failure_at, failureCount: r.failure_count,
      })),
    });
  } catch (err) {
    logger.error({ err: err.message }, `${LOG} could not list the devices`);
    next(err);
  }
});

router.delete('/devices/:id', pushRateLimit, resolveUser, authenticate, noStore, requireUuid('id'), async (req, res, next) => {
  try {
    const { rows } = await pool.query('DELETE FROM push_subscriptions WHERE id = $1 RETURNING id, label, endpoint', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Device not found' });
    const host = endpointHost(rows[0].endpoint);
    logger.info(`${LOG} device removed — label=${rows[0].label} host=${host}`);
    await logAudit(req, 'push.device_removed', 'push_subscription', rows[0].id, { label: rows[0].label, host });
    res.status(204).end();
  } catch (err) {
    logger.error({ err: err.message }, `${LOG} could not remove a device`);
    next(err);
  }
});

router.post('/test', pushRateLimit, resolveUser, authenticate, noStore, async (req, res, next) => {
  if (!checkVapidEnv().ok) return res.status(503).json(NOT_CONFIGURED);
  try {
    const result = await sendToAllDevices(TEST_MESSAGE);
    logger.info(`${LOG} test sent — status=${result.status} sent=${result.sent} failed=${result.failed} removed=${result.removed}`);
    await logAudit(req, 'push.test', 'push_subscription', null, { sent: result.sent, failed: result.failed, removed: result.removed });
    res.json(result);
  } catch (err) {
    logger.error({ err: err.message }, `${LOG} test send failed`);
    next(err);
  }
});

router.get('/settings', pushRateLimit, resolveUser, authenticate, noStore, async (req, res, next) => {
  try {
    res.json(await readPushSettings());
  } catch (err) {
    logger.error({ err: err.message }, `${LOG} could not read the settings`);
    next(err);
  }
});

router.put('/settings', pushRateLimit, resolveUser, authenticate, noStore, validate(PushSettingsSchema), async (req, res, next) => {
  const changes = req.body;   // validated: only known switches and the summary time
  try {
    await savePushSettings(changes);
    logger.info(`${LOG} settings saved — ${Object.keys(changes).join(',')}`);
    await logAudit(req, 'push.settings_updated', 'app_settings', null, changes);
    res.json(await readPushSettings());
  } catch (err) {
    logger.error({ err: err.message }, `${LOG} could not save the settings`);
    next(err);
  }
});

export default router;
