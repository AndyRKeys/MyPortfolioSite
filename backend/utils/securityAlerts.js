/**
 * Login security alerts (#684, stage 1).
 *
 * Tells the owner when someone tries to log in to the admin console:
 *   - every failed login (auth.login_failed),
 *   - a magic-link request for an email that isn't ADMIN_EMAIL (auth.login_blocked).
 *     Blocked requests are audited with the masked email and, for the owner's
 *     review, the full address in detail.email_full; alerts and logs carry the
 *     masked email only,
 *   - a rate-limit hit on /api/auth/* (auth.rate_limited, first block per window),
 *   - a successful login from an IP address or browser not seen for that user
 *     in the last 90 days (looked up in audit_log).
 *
 * Channels: push notifications to the owner's devices (#549, VAPID_* set and the
 * "Login alerts" switch on) and SECURITY_WEBHOOK_URL (a Home Assistant webhook,
 * which sends a phone notification), sent in parallel; email to ADMIN_EMAIL
 * through the existing mailer only when neither delivered.
 *
 * Flood control (failures only; a login alert is never held back): the first
 * failure in a quiet period alerts straight away; more failures within 15 minutes
 * are rolled into one summary sent when the 15 minutes are up, then the next
 * 15 minutes start; at most SECURITY_ALERT_HOURLY_CAP failure alerts an hour,
 * with anything over the cap carried into the next summary, never dropped.
 * The state is in memory: the backend is one Node process, and a restart only
 * means the next failure alerts straight away.
 *
 * Callers never wait: notifyAuthFailure / notifyLogin return at once, and every
 * error is caught and logged. The webhook has a timeout.
 *
 * Never in an alert or a log line: tokens, passkey data, JWTs, hashes, full email
 * addresses, the webhook URL (it holds the Home Assistant webhook id, a secret)
 * or a push endpoint. Log lines carry no IP or email either:
 *   [security-alert] sent|summarised|suppressed|failed — event=… channel=…
 *   [security-alert] sent — event=… channel=push devices=<n>
 *   [security-alert] failed|skipped — event=… channel=push reason=…
 */
import { pool } from '../db/pool.js';
import { logger } from './logger.js';
import { clientIp, logAudit } from './audit.js';
import { isEmailConfigured, sendSecurityAlertEmail } from './email.js';
import { checkWebhookUrl } from './webhookUrl.js';
import { checkVapidEnv } from './vapidConfig.js';
import { sendToAllDevices } from './push.js';
import { readPushSettings } from './pushSettings.js';
import {
  SECURITY_ALERT_SUMMARY_WINDOW_MS, SECURITY_ALERT_HOURLY_CAP,
  SECURITY_ALERT_WEBHOOK_TIMEOUT_MS, SECURITY_LOGIN_SEEN_DAYS,
} from './constants.js';

export { checkWebhookUrl };

// Audited actions the alerts, the Stats row and the Activity "Security" filter cover
export const SECURITY_EVENTS = ['auth.login_failed', 'auth.login_blocked', 'auth.rate_limited'];
// Rate limiters on /api/auth/* (routes/auth.js keyTypes)
export const AUTH_LIMITERS = new Set(['email', 'email-verify', 'passkey', 'account']);
// app_settings key: the last alert send's outcome, for the Stats row
export const LAST_SEND_KEY = 'security_alerts_last_send';

const HOUR_MS = 60 * 60 * 1000;
const MAX_IPS_LISTED = 5;
const LOG = '[security-alert]';

// ── Masking and shortening

/** j***@g***.com: first letter of the name and of the domain, and the last domain part. */
export function maskEmail(email) {
  if (typeof email !== 'string') return '[invalid]';
  const at = email.lastIndexOf('@');
  if (at < 1 || at === email.length - 1) return '[invalid]';
  const name = email.slice(0, at).toLowerCase();
  const labels = email.slice(at + 1).toLowerCase().split('.').filter(Boolean);
  if (!labels.length) return '[invalid]';
  const tld = labels.length > 1 ? `.${labels[labels.length - 1]}` : '';
  return `${name[0]}***@${labels[0][0]}***${tld}`;
}

const BROWSERS = [
  [/Edg(e|A|iOS)?\//, 'Edge'], [/OPR\/|Opera/, 'Opera'], [/SamsungBrowser\//, 'Samsung Internet'],
  [/Firefox\/|FxiOS\//, 'Firefox'], [/Chrome\/|CriOS\//, 'Chrome'], [/Safari\//, 'Safari'],
];
const SYSTEMS = [
  [/iPhone|iPad|iPod/, 'iOS'], [/Android/, 'Android'], [/Windows/, 'Windows'],
  [/Mac OS X|Macintosh/, 'macOS'], [/CrOS/, 'ChromeOS'], [/Linux|X11/, 'Linux'],
];

/**
 * "Chrome on Windows": browser and OS without versions, so a browser update
 * doesn't count as a new browser. Scripts are named by their tool ("curl").
 */
export function shortUserAgent(ua) {
  if (typeof ua !== 'string' || !ua.trim()) return 'unknown';
  if (/^Mozilla\//.test(ua)) {
    const browser = BROWSERS.find(([re]) => re.test(ua))?.[1] ?? 'Browser';
    const os = SYSTEMS.find(([re]) => re.test(ua))?.[1];
    return os ? `${browser} on ${os}` : browser;
  }
  const tool = ua.trim().split(/[\s/;(]/)[0];
  return (tool || 'unknown').slice(0, 40);
}

/** IP (as the audit log records it) and short browser for a request. */
export function clientInfo(req) {
  return { ip: clientIp(req), browser: shortUserAgent(req.headers?.['user-agent']) };
}

// ── Alert content

const EVENT_TITLE = {
  'auth.login_failed': 'Failed login',
  'auth.login_blocked': 'Blocked login link request',
  'auth.rate_limited': 'Login rate limit hit',
};

const UK_TIME = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
});
const ukTime = (d) => `${UK_TIME.format(new Date(d))} UK`;

/**
 * { title, message, payload } for one alert. Only named fields are copied in,
 * so nothing else on the alert object (or the request) can reach the owner.
 */
export function formatAlert(alert, { env = process.env } = {}) {
  const site = env.SITE_HOST || 'the site';
  const link = `${String(env.FRONTEND_URL || '').replace(/\/+$/, '')}/admin/activity.html`;
  const from = (a) => `IP ${a.ip ?? 'unknown'} · ${a.browser ?? 'unknown'}`;
  let title;
  let lines;
  let payload;

  if (alert.kind === 'summary') {
    title = `${alert.count} more failed login attempts on ${site}`;
    const events = Object.entries(alert.events).map(([e, n]) => `${EVENT_TITLE[e] ?? e} ×${n}`).join(', ');
    const ips = alert.ips.slice(0, MAX_IPS_LISTED).join(', ') + (alert.ips.length > MAX_IPS_LISTED ? ` +${alert.ips.length - MAX_IPS_LISTED} more` : '');
    lines = [
      `${alert.count} more after the last alert: ${events}`,
      `Methods: ${alert.methods.join(', ') || '—'}`,
      `Reasons: ${alert.reasons.join(', ') || '—'}`,
      `${alert.ips.length} IP${alert.ips.length === 1 ? '' : 's'}: ${ips || '—'}`,
      `${ukTime(alert.firstAt)} to ${ukTime(alert.lastAt)}`,
    ];
    payload = { kind: 'summary', count: alert.count, events: alert.events, methods: alert.methods, reasons: alert.reasons, ips: alert.ips, time: ukTime(alert.lastAt) };
  } else if (alert.kind === 'login') {
    title = `New login on ${site}`;
    const what = [alert.newIp && 'IP address', alert.newBrowser && 'browser'].filter(Boolean).join(' and ') || 'source (could not check)';
    lines = [`Login by ${alert.method} from a new ${what}`, from(alert), ukTime(alert.at)];
    payload = { kind: 'login', event: 'auth.login', method: alert.method, ip: alert.ip, browser: alert.browser, newIp: !!alert.newIp, newBrowser: !!alert.newBrowser, time: ukTime(alert.at) };
  } else {
    title = `${EVENT_TITLE[alert.event] ?? alert.event} on ${site}`;
    const what = [alert.method, alert.reason && `reason ${alert.reason}`, alert.email && `email ${alert.email}`, alert.limiter && `limit ${alert.limiter}`]
      .filter(Boolean).join(', ');
    lines = [`${EVENT_TITLE[alert.event] ?? alert.event}: ${what}`, from(alert), ukTime(alert.at)];
    payload = {
      kind: 'failure', event: alert.event, method: alert.method ?? null, reason: alert.reason ?? null, ip: alert.ip ?? null, browser: alert.browser ?? null,
      ...(alert.email ? { email: alert.email } : {}), ...(alert.limiter ? { limiter: alert.limiter } : {}), time: ukTime(alert.at),
    };
  }
  const message = [...lines, link].join('\n');
  // Push (#549): five fields only; the tap opens the Activity page
  const push = { title, body: lines.join('\n'), url: '/admin/activity.html', tag: alert.kind === 'login' ? 'security-login' : 'security-failure', kind: 'security' };
  return { title, message, payload: { title, message, ...payload, site, link }, push };
}

// ── Delivery: push and the webhook together, email as the fallback

/** Which channels could send: { push, webhook: 'ok' | 'unset' | 'invalid', email: boolean } */
export function alertChannels(env = process.env) {
  const vapid = checkVapidEnv(env);
  const push = vapid.ok ? 'ok' : (vapid.reason === 'unset' ? 'unset' : 'invalid');
  const check = checkWebhookUrl(env.SECURITY_WEBHOOK_URL);
  const webhook = check.ok ? 'ok' : (check.reason === 'unset' ? 'unset' : 'invalid');
  return { push, webhook, email: Boolean(String(env.ADMIN_EMAIL || '').trim()) && isEmailConfigured(env) };
}

/**
 * Sends a formatted alert's push message to every device (#549), unless push
 * isn't configured or the "Login alerts" switch is off. A switch that can't be
 * read sends anyway: alerting wins. Never throws.
 */
export async function pushAlert(formatted, { env = process.env, readSettings = readPushSettings, send = sendToAllDevices } = {}) {
  const channel = alertChannels(env).push;
  if (channel !== 'ok') return { status: 'skipped', reason: channel, sent: 0, failed: 0, removed: 0 };
  try {
    const settings = await readSettings({ env });
    if (settings?.loginAlerts === false) return { status: 'skipped', reason: 'off', sent: 0, failed: 0, removed: 0 };
  } catch (err) {
    logger.warn({ err: err?.message }, `${LOG} could not read the push switch — sending the push anyway`);
  }
  try {
    return await send(formatted.push, { env, ttl: 86400, urgency: 'high' });
  } catch (err) {
    logger.error({ err: err?.message }, `${LOG} push send threw`);
    return { status: 'failed', reason: 'error', sent: 0, failed: 0, removed: 0 };
  }
}

// The push outcome kept with the send: counts and why, never a device or endpoint
function pushSummary(r) {
  return {
    status: r?.status ?? 'failed', ...(r?.reason ? { reason: r.reason } : {}),
    sent: r?.sent ?? 0, failed: r?.failed ?? 0, removed: r?.removed ?? 0,
  };
}

function logPush(event, push) {
  if (push.status === 'sent') logger.info(`${LOG} sent — event=${event} channel=push devices=${push.sent}`);
  else if (push.status === 'failed') logger.warn(`${LOG} failed — event=${event} channel=push reason=${push.reason ?? 'error'}`);
  else logger.info(`${LOG} skipped — event=${event} channel=push reason=${push.reason ?? 'unknown'}`);
}

function webhookErrorReason(err) {
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return 'timeout';
  return String(err?.cause?.code || err?.code || 'network').slice(0, 40);
}

async function postWebhook(url, payload, { fetchImpl, timeoutMs }) {
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok ? null : `http-${res.status}`;
  } catch (err) {
    return webhookErrorReason(err);
  }
}

/** Keeps the last send's outcome in app_settings for the Stats row. Never throws. */
export async function recordLastSend(entry, db = pool) {
  try {
    await db.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [LAST_SEND_KEY, JSON.stringify(entry)],
    );
  } catch (err) {
    logger.warn({ err: err.message }, `${LOG} could not record the send result — the Stats Security row may be out of date`);
  }
}

/**
 * Sends one formatted alert: push (#549) and the webhook in parallel; email only
 * if neither delivered. Returns { result: 'sent' | 'failed', channel, delivered?,
 * push, pushError?, webhookError?, reason? } and records it. Never throws.
 */
export async function deliverAlert(formatted, {
  env = process.env, fetchImpl = globalThis.fetch, sendEmail = sendSecurityAlertEmail, record = recordLastSend, sendPush = pushAlert,
  timeoutMs = SECURITY_ALERT_WEBHOOK_TIMEOUT_MS, event = formatted.payload?.event ?? formatted.payload?.kind, now = () => new Date(),
} = {}) {
  const channels = alertChannels(env);
  const pushRun = Promise.resolve()
    .then(() => sendPush(formatted, { env }))
    .catch((err) => ({ status: 'failed', reason: String(err?.message || 'error').slice(0, 40) }));
  const webhookRun = channels.webhook === 'unset' ? Promise.resolve(undefined)
    : channels.webhook === 'invalid' ? Promise.resolve('invalid-url')
      : postWebhook(String(env.SECURITY_WEBHOOK_URL).trim(), { title: formatted.title, message: formatted.message, ...formatted.payload }, { fetchImpl, timeoutMs });
  const [pushRaw, webhookError] = await Promise.all([pushRun, webhookRun]);

  const push = pushSummary(pushRaw);
  logPush(event, push);
  const pushError = push.status === 'failed' ? (push.reason ?? 'error') : undefined;
  const delivered = [];
  if (push.status === 'sent') delivered.push('push');
  if (channels.webhook !== 'unset') {
    if (webhookError) logger.warn(`${LOG} failed — event=${event} channel=webhook reason=${webhookError}`);
    else { delivered.push('webhook'); logger.info(`${LOG} sent — event=${event} channel=webhook`); }
  }
  const extras = { push, ...(pushError ? { pushError } : {}), ...(webhookError ? { webhookError } : {}) };

  if (delivered.length) {
    const out = { result: 'sent', channel: delivered.join('+'), delivered, ...extras };
    await record({ ...out, event, at: now().toISOString() });
    return out;
  }

  if (!channels.email) {
    const out = { result: 'failed', channel: null, reason: 'no-channel', ...extras };
    if (pushError || webhookError) logger.error(`${LOG} failed — event=${event} channel=none reason=no-email-fallback — alert not delivered`);
    else logger.warn(`${LOG} suppressed — event=${event} channel=none reason=no-channel — set up push, SECURITY_WEBHOOK_URL or the mail settings`);
    await record({ ...out, event, at: now().toISOString() });
    return out;
  }

  if (pushError || webhookError) logger.warn(`${LOG} falling back to email — event=${event}`);
  try {
    await sendEmail({ to: env.ADMIN_EMAIL, subject: `[${env.SITE_HOST || 'portfolio'}] ${formatted.title}`, text: formatted.message });
    logger.info(`${LOG} sent — event=${event} channel=email`);
    const out = { result: 'sent', channel: 'email', delivered: ['email'], ...extras };
    await record({ ...out, event, at: now().toISOString() });
    return out;
  } catch (err) {
    const reason = String(err?.message || 'error').slice(0, 120);
    logger.error({ err: reason }, `${LOG} failed — event=${event} channel=email — alert not delivered`);
    const out = { result: 'failed', channel: null, reason: 'email-failed', ...extras };
    await record({ ...out, event, at: now().toISOString(), error: reason });
    return out;
  }
}

// ── Flood control

/**
 * A failure alerter with its own state. send(alert) is called with
 * { kind: 'failure' | 'summary' | 'login', … } and may be async.
 * failure() and login() never throw and never wait.
 */
export function createSecurityAlerter({
  send, now = () => Date.now(), windowMs = SECURITY_ALERT_SUMMARY_WINDOW_MS, hourlyCap = SECURITY_ALERT_HOURLY_CAP,
} = {}) {
  let windowEndsAt = 0;   // failures before this are held for the summary
  let pending = null;     // the summary being built
  let timer = null;
  const sentAt = [];      // failure alerts sent in the last hour
  const inflight = new Set();

  const underCap = () => {
    const t = now();
    while (sentAt.length && t - sentAt[0] >= HOUR_MS) sentAt.shift();
    return sentAt.length < hourlyCap;
  };

  function dispatch(alert) {
    const p = Promise.resolve()
      .then(() => send(alert))
      .catch((err) => logger.error({ err: err?.message }, `${LOG} failed — event=${alert.event ?? alert.kind} channel=unknown — send threw`))
      .finally(() => inflight.delete(p));
    inflight.add(p);
  }

  function hold(a) {
    pending ??= { count: 0, events: {}, methods: new Set(), reasons: new Set(), ips: new Set(), firstAt: a.at };
    pending.count += 1;
    pending.events[a.event] = (pending.events[a.event] ?? 0) + 1;
    if (a.method) pending.methods.add(a.method);
    if (a.reason) pending.reasons.add(a.reason);
    if (a.ip) pending.ips.add(a.ip);
    pending.lastAt = a.at;
    schedule();
  }

  function schedule() {
    if (timer) return;
    timer = setTimeout(flush, Math.max(0, windowEndsAt - now()));
    timer.unref?.();
  }

  function flush() {
    timer = null;
    if (!pending) return;
    windowEndsAt = now() + windowMs;
    if (!underCap()) {
      logger.warn(`${LOG} suppressed — event=summary channel=none reason=hourly-cap pending=${pending.count} — carried into the next summary`);
      schedule();
      return;
    }
    const p = pending;
    pending = null;
    sentAt.push(now());
    dispatch({
      kind: 'summary', count: p.count, events: p.events, methods: [...p.methods], reasons: [...p.reasons], ips: [...p.ips],
      firstAt: p.firstAt, lastAt: p.lastAt,
    });
  }

  return {
    failure(a) {
      try {
        if (!pending && now() >= windowEndsAt) {
          windowEndsAt = now() + windowMs;
          if (underCap()) {
            sentAt.push(now());
            dispatch(a);
            return 'sent';
          }
          hold(a);
          logger.warn(`${LOG} suppressed — event=${a.event} channel=none reason=hourly-cap — held for the next summary`);
          return 'suppressed';
        }
        hold(a);
        logger.info(`${LOG} summarised — event=${a.event} channel=summary pending=${pending.count}`);
        return 'summarised';
      } catch (err) {
        logger.error({ err: err?.message }, `${LOG} failed — event=${a?.event} channel=unknown — flood control error`);
        return 'failed';
      }
    },
    login(a) {
      dispatch(a);
    },
    pendingCount: () => pending?.count ?? 0,
    idle: async () => { while (inflight.size) await Promise.allSettled([...inflight]); },
    stop() {
      if (timer) clearTimeout(timer);
      timer = null;
      pending = null;
      windowEndsAt = 0;
      sentAt.length = 0;
    },
  };
}

// The backend's one alerter: format, then deliver
let alerter = null;
const defaultAlerter = () => {
  alerter ??= createSecurityAlerter({ send: (alert) => deliverAlert(formatAlert(alert), { event: alert.event ?? alert.kind }) });
  return alerter;
};

/** Tests only: drop the shared alerter and any timer it holds. */
export function resetSecurityAlertsForTests() {
  alerter?.stop();
  alerter = null;
}

// ── Hook points for routes (fire-and-forget)

/**
 * A failed, blocked or rate-limited login attempt. Returns at once; never throws.
 * fields: { event, method, reason, email (masked), limiter }
 */
export function notifyAuthFailure(req, { event, method = null, reason = null, email = null, limiter = null }) {
  try {
    defaultAlerter().failure({ kind: 'failure', event, method, reason, email, limiter, ...clientInfo(req), at: new Date() });
  } catch (err) {
    logger.error({ err: err?.message }, `${LOG} failed — event=${event} channel=unknown — could not queue the alert`);
  }
}

/**
 * A request blocked by an /api/auth/* rate limiter. Only the first block in a
 * window (hit number limit + 1) is audited and alerted, so a client hammering
 * a limit writes one row per window, not one per request. Never waits or throws.
 */
export function notifyRateLimited(req, { keyType, limit }) {
  try {
    const used = req.rateLimit?.used;
    if (Number.isFinite(used) && used !== limit + 1) return;
    const path = String(req.originalUrl || req.url || '').split('?')[0].slice(0, 100);
    logAudit(req, 'auth.rate_limited', null, null, { limiter: keyType, method: req.method, path });
    notifyAuthFailure(req, { event: 'auth.rate_limited', reason: 'rate_limited', limiter: keyType });
  } catch (err) {
    logger.error({ err: err?.message }, `${LOG} failed — event=auth.rate_limited channel=unknown — could not record the block`);
  }
}

/**
 * Has this user logged in from this IP, and from this browser, in the last
 * 90 days? excludeId leaves out the audit row of the login being checked.
 * Browser is detail.browser on auth.login rows (rows from before #684 have none).
 */
export async function loginSourceSeen({ db = pool, userId, ip, browser, excludeId = null, days = SECURITY_LOGIN_SEEN_DAYS }) {
  const { rows } = await db.query(
    `SELECT COALESCE(bool_or(ip = $2), FALSE)                 AS ip_seen,
            COALESCE(bool_or(detail->>'browser' = $3), FALSE) AS browser_seen
       FROM audit_log
      WHERE action = 'auth.login'
        AND user_id = $1
        AND created_at > NOW() - make_interval(days => $5::int)
        AND ($4::uuid IS NULL OR id <> $4::uuid)`,
    [userId, ip, browser, excludeId, days],
  );
  return { ipSeen: rows[0]?.ip_seen === true, browserSeen: rows[0]?.browser_seen === true };
}

/**
 * A successful login: alert only if the IP or browser is new for this user.
 * Returns at once; never throws. If the lookup fails, it alerts anyway.
 */
export function notifyLogin(req, { userId, method, auditId = null, db = pool }) {
  const info = clientInfo(req);
  const at = new Date();
  (async () => {
    let seen;
    try {
      seen = await loginSourceSeen({ db, userId, ip: info.ip, browser: info.browser, excludeId: auditId });
    } catch (err) {
      logger.warn({ err: err.message }, `${LOG} could not check earlier logins — alerting anyway`);
      seen = { ipSeen: false, browserSeen: false, unknown: true };
    }
    if (seen.ipSeen && seen.browserSeen) {
      logger.info(`${LOG} suppressed — event=auth.login channel=none reason=known-ip-and-browser`);
      return;
    }
    defaultAlerter().login({ kind: 'login', method, ...info, newIp: !seen.ipSeen && !seen.unknown, newBrowser: !seen.browserSeen && !seen.unknown, at });
  })().catch((err) => logger.error({ err: err?.message }, `${LOG} failed — event=auth.login channel=unknown`));
}

// ── Stats page

/**
 * For the Stats Security row: { counts, last, lastSend }. counts covers the last
 * 24 hours; last is the most recent failed/blocked/rate-limited attempt.
 * Throws on a database error.
 */
export async function readSecurityStatus({ db = pool } = {}) {
  const { rows: [c] } = await db.query(
    `SELECT count(*) FILTER (WHERE action = 'auth.login_failed')::int  AS failed,
            count(*) FILTER (WHERE action = 'auth.login_blocked')::int AS blocked,
            count(*) FILTER (WHERE action = 'auth.rate_limited')::int  AS rate_limited
       FROM audit_log
      WHERE action = ANY($1::text[]) AND created_at > NOW() - INTERVAL '24 hours'`,
    [SECURITY_EVENTS],
  );
  const { rows: [l] } = await db.query(
    `SELECT action, detail->>'reason' AS reason, detail->>'method' AS method, created_at
       FROM audit_log WHERE action = ANY($1::text[]) ORDER BY created_at DESC LIMIT 1`,
    [SECURITY_EVENTS],
  );
  const { rows: [s] } = await db.query('SELECT value FROM app_settings WHERE key = $1', [LAST_SEND_KEY]);
  let lastSend = null;
  try {
    const v = s ? JSON.parse(s.value) : null;
    if (v && typeof v === 'object' && typeof v.result === 'string') lastSend = v;
  } catch { /* unreadable: treated as none */ }
  return {
    counts: { failed: c?.failed ?? 0, blocked: c?.blocked ?? 0, rateLimited: c?.rate_limited ?? 0 },
    last: l ? { action: l.action, reason: l.reason, method: l.method, at: new Date(l.created_at).toISOString() } : null,
    lastSend,
  };
}
