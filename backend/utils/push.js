/**
 * Web Push to the owner's devices (#549).
 *
 * Each request is built by web-push's generateRequestDetails (the VAPID JWT and
 * the RFC 8291 aes128gcm encryption) and sent with the built-in fetch and a
 * timeout, like the login-alert webhook. Devices are sent to in parallel.
 *
 *   2xx       delivered: last_success_at = now, failure_count = 0
 *   404, 410  the subscription has expired: the row is deleted
 *   other     (status, timeout, network error) failure_count + 1
 *
 * Never logged, returned or put in a payload: the endpoint (only its host is
 * logged), the subscription keys, the VAPID private key. Errors from web-push
 * are never logged whole (a WebPushError carries the endpoint).
 *
 *   [push] sent|failed|removed — kind=… host=… status=…
 *   [push] done — kind=… sent=N failed=N removed=N
 *   [push] skipped — kind=… reason=unset|invalid|no-devices
 */
import crypto from 'node:crypto';
import { generateRequestDetails } from 'web-push';
import { pool } from '../db/pool.js';
import { logger } from './logger.js';
import { checkVapidEnv } from './vapidConfig.js';
import {
  PUSH_SEND_TIMEOUT_MS, PUSH_TITLE_MAX, PUSH_BODY_MAX, PUSH_PAYLOAD_MAX_BYTES,
} from './constants.js';

const LOG = '[push]';
const ENDPOINT_MAX = 1000;

// ── Which push services we send to
// The server POSTs to whatever endpoint a subscription names, so only the
// browsers' push services are accepted (a stolen admin token can't turn the
// backend into a relay to other hosts). push.invalid is reserved (RFC 2606) and
// never resolves: the admin E2E's stub device uses it.
const EXACT_HOSTS = new Set(['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com', 'push.invalid']);
const HOST_SUFFIXES = ['.push.services.mozilla.com', '.notify.windows.com', '.push.apple.com'];

export function isAllowedPushHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (!h) return false;
  return EXACT_HOSTS.has(h) || HOST_SUFFIXES.some((s) => h.endsWith(s) && h.length > s.length);
}

const B64URL = /^[A-Za-z0-9_-]+$/;
const decodedLength = (v) => (typeof v === 'string' && B64URL.test(v) ? Buffer.from(v, 'base64url') : null);

/**
 * A browser subscription (PushSubscription.toJSON()) checked for sending:
 * { ok: true, endpoint, p256dh, auth } or { ok: false, reason }.
 */
export function validateSubscription(body) {
  if (!body || typeof body !== 'object' || typeof body.endpoint !== 'string'
    || !body.keys || typeof body.keys !== 'object') return { ok: false, reason: 'shape' };
  const { endpoint } = body;
  if (endpoint.length > ENDPOINT_MAX) return { ok: false, reason: 'too-long' };
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return { ok: false, reason: 'not-https' };
  }
  if (url.protocol !== 'https:') return { ok: false, reason: 'not-https' };
  if (url.username || url.password) return { ok: false, reason: 'credentials' };
  if (url.port) return { ok: false, reason: 'port' };
  if (!isAllowedPushHost(url.hostname)) return { ok: false, reason: 'host-not-allowed' };
  const pub = decodedLength(body.keys.p256dh);
  const auth = decodedLength(body.keys.auth);
  if (!pub || pub.length !== 65 || pub[0] !== 0x04 || !auth || auth.length !== 16) return { ok: false, reason: 'bad-key' };
  return { ok: true, endpoint, p256dh: body.keys.p256dh, auth: body.keys.auth };
}

/** The push service's host name, for logs. */
export function endpointHost(endpoint) {
  try {
    return new URL(endpoint).hostname || 'invalid';
  } catch {
    return 'invalid';
  }
}

/** First 16 hex chars of SHA-256(endpoint): lets the page spot "this device" without the endpoint. */
export function endpointHash(endpoint) {
  return crypto.createHash('sha256').update(String(endpoint), 'utf8').digest('hex').slice(0, 16);
}

// ── Payload

// Same-origin path only: starts with one "/" and has no backslash
function safeUrl(url) {
  if (typeof url !== 'string' || !url.startsWith('/') || url.startsWith('//') || url.includes('\\')) return '/admin/';
  return url;
}

const clip = (v, max) => String(v ?? '').trim().slice(0, max);

/**
 * The JSON sent to every device: { title, body, url, tag, kind } and nothing
 * else. Dev titles start "[dev] ". Always ≤ PUSH_PAYLOAD_MAX_BYTES.
 */
export function buildPayload({ title, body, url, tag, kind }, { env = process.env } = {}) {
  const prefix = env.DEPLOY_ENV === 'dev' ? '[dev] ' : '';
  const out = {
    title: clip(`${prefix}${clip(title, PUSH_TITLE_MAX)}`, PUSH_TITLE_MAX),
    body: clip(body, PUSH_BODY_MAX),
    url: safeUrl(url),
    tag: clip(tag || 'general', 64),
    kind: clip(kind || 'general', 32),
  };
  let json = JSON.stringify(out);
  while (Buffer.byteLength(json) > PUSH_PAYLOAD_MAX_BYTES && out.body.length) {
    out.body = out.body.slice(0, Math.floor(out.body.length * 0.8));
    json = JSON.stringify(out);
  }
  return json;
}

// ── Sending

function failureReason(err) {
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return 'timeout';
  return String(err?.cause?.code || err?.code || err?.name || 'network').slice(0, 40);
}

async function sendOne(device, payload, { vapidDetails, ttl, urgency, fetchImpl, timeoutMs }) {
  const details = generateRequestDetails(
    { endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } },
    payload,
    { vapidDetails, TTL: ttl, urgency },
  );
  const res = await fetchImpl(details.endpoint, {
    method: details.method,
    headers: details.headers,
    body: details.body,
    // Never follow a redirect: the endpoint is allow-listed, its redirect target isn't (SSRF hardening)
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });
  await res.arrayBuffer().catch(() => {});
  return res.status;
}

async function recordOutcome(db, device, result) {
  if (result === 'sent') {
    await db.query('UPDATE push_subscriptions SET last_success_at = NOW(), failure_count = 0 WHERE id = $1', [device.id]);
  } else if (result === 'removed') {
    await db.query('DELETE FROM push_subscriptions WHERE id = $1', [device.id]);
  } else {
    await db.query('UPDATE push_subscriptions SET last_failure_at = NOW(), failure_count = failure_count + 1 WHERE id = $1', [device.id]);
  }
}

/**
 * Sends message to every subscribed device. Never throws. Returns
 * { status: 'sent'|'failed'|'skipped', reason?, sent, failed, removed, results }.
 */
export async function sendToAllDevices(message, {
  env = process.env, db = pool, fetchImpl, timeoutMs = PUSH_SEND_TIMEOUT_MS, ttl = 300, urgency = 'normal',
} = {}) {
  const kind = clip(message?.kind || 'general', 32);
  const empty = { sent: 0, failed: 0, removed: 0, results: [] };
  const vapid = checkVapidEnv(env);
  if (!vapid.ok) {
    const reason = vapid.reason === 'unset' ? 'unset' : 'invalid';
    logger.info(`${LOG} skipped — kind=${kind} reason=${reason}`);
    return { status: 'skipped', reason, ...empty };
  }

  let devices;
  try {
    ({ rows: devices } = await db.query('SELECT id, endpoint, p256dh, auth, label FROM push_subscriptions ORDER BY created_at, id'));
  } catch (err) {
    logger.error({ err: err.message }, `${LOG} failed — kind=${kind} reason=db — could not read the devices`);
    return { status: 'failed', reason: 'error', ...empty };
  }
  if (!devices.length) {
    logger.info(`${LOG} skipped — kind=${kind} reason=no-devices`);
    return { status: 'skipped', reason: 'no-devices', ...empty };
  }

  const payload = buildPayload(message, { env });
  const send = fetchImpl ?? globalThis.fetch; // read at call time, so test guards apply
  const vapidDetails = { subject: vapid.subject, publicKey: vapid.publicKey, privateKey: vapid.privateKey };

  const results = await Promise.all(devices.map(async (device) => {
    const host = endpointHost(device.endpoint);
    let status = null;
    let result;
    let reason;
    try {
      status = await sendOne(device, payload, { vapidDetails, ttl, urgency, fetchImpl: send, timeoutMs });
      if (status >= 200 && status < 300) result = 'sent';
      else if (status === 404 || status === 410) result = 'removed';
      else if (status >= 300 && status < 400) { result = 'failed'; reason = `redirect-${status}`; }
      else { result = 'failed'; reason = `http-${status}`; }
    } catch (err) {
      result = 'failed';
      reason = failureReason(err);
    }
    const line = `${LOG} ${result} — kind=${kind} host=${host} status=${status ?? 'none'}${reason ? ` reason=${reason}` : ''}`;
    if (result === 'sent') logger.info(line);
    else logger.warn(line);
    try {
      await recordOutcome(db, device, result);
    } catch (err) {
      logger.warn({ err: err.message }, `${LOG} could not record the outcome — kind=${kind} host=${host}`);
    }
    return { id: device.id, label: device.label, result, status, ...(reason ? { reason } : {}) };
  }));

  const count = (r) => results.filter((x) => x.result === r).length;
  const sent = count('sent');
  const failed = count('failed');
  const removed = count('removed');
  logger.info(`${LOG} done — kind=${kind} sent=${sent} failed=${failed} removed=${removed}`);
  return {
    status: sent > 0 ? 'sent' : 'failed',
    ...(sent > 0 ? {} : { reason: 'all-failed' }),
    sent, failed, removed, results,
  };
}
