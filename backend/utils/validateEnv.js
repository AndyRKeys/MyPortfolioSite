/**
 * Startup environment validation (#357).
 *
 * The original incident: SITE_HOST was present in .env and validated host-side
 * by validate_env() in deploy-lib.sh, but missing from the docker-compose.yml
 * `environment` block — so it was undefined inside the container and the CORS
 * check silently failed. Nothing in the pipeline caught the gap between
 * "defined on host" and "actually bridged into the container".
 *
 * This closes that gap from the container's side: on startup the backend
 * asserts every var it actually reads is present and non-empty, and fails loud
 * (exit 1) rather than booting with broken config and serving traffic.
 */
import { checkWebhookUrl } from './webhookUrl.js';
import { checkVapidEnv, VAPID_RULES } from './vapidConfig.js';

// Vars the app genuinely reads at runtime. Keep in sync with usage in
// app.js (CORS/FRONTEND_URL/SITE_HOST), db/pool.js (DB_*), auth.js
// (JWT_SECRET, WEBAUTHN_*, ADMIN_EMAIL), server.js (PORT), routes/deploy.js (DEPLOY_ENV, REPO_DIR).
// NOTE: SERVICE_JWT_SECRET is intentionally omitted — deploy routes work for admin
// users without it; service token auth simply fails gracefully when unset (the
// regression run then skips its auth checks, #615). ALLOW_TEST_RUNNER_TOKENS is
// optional too: unset means test-runner tokens work on the dev site only.
export const REQUIRED_ENV = [
  'PORT',
  'DEPLOY_ENV',
  'DB_HOST',
  'DB_PORT',
  'DB_NAME',
  'DB_USER',
  'DB_PASSWORD',
  'JWT_SECRET',
  'WEBAUTHN_RP_ID',
  'WEBAUTHN_RP_NAME',
  'WEBAUTHN_ORIGIN',
  'FRONTEND_URL',
  'SITE_HOST',
  'ADMIN_EMAIL',
];

/**
 * Return the list of required vars that are missing or empty in `env`.
 * A var set to '' (e.g. compose `${SITE_HOST:-}` with nothing in .env) counts
 * as missing — an empty value is exactly the silent-failure case we're guarding.
 */
export function findMissingEnv(env = process.env, required = REQUIRED_ENV) {
  return required.filter((key) => {
    const val = env[key];
    return val === undefined || val === null || String(val).trim() === '';
  });
}

/**
 * Validate required env at startup. On any missing var, log each one via the
 * provided logger and exit(1) so the deploy fails fast before serving traffic.
 * Pure-ish: logger and exit are injected so it can be unit-tested.
 */
export function validateEnvOrExit(logger, env = process.env, exit = process.exit) {
  const missing = findMissingEnv(env);
  if (missing.length === 0) return;

  for (const key of missing) {
    logger.fatal(`[startup] Required env var ${key} is missing or empty`);
  }
  logger.fatal(
    `[startup] ${missing.length} required env var(s) missing: ${missing.join(', ')} — refusing to start. ` +
    'Check the service `environment:` block in docker-compose.yml bridges them from .env.',
  );
  exit(1);
}

// Vars the app works without, but worse. Missing ones are logged as warnings at
// startup; the app still boots. Each maps to the reason shown in the warning.
const RECOMMENDED_REASONS = {
  GITHUB_READ_TOKEN: 'the AI Lab GitHub card reads GitHub unauthenticated (60 requests an hour, shared with the public homepage GitHub widget, cached 10 min). '
    + 'See RUNBOOK secrets table (#654).',
};

export const RECOMMENDED_ENV = Object.keys(RECOMMENDED_REASONS);

/**
 * Optional vars with a format rule: warn (never exit) when one is set but
 * unusable, naming the var and the rule, never the value. Returns the names.
 * VAPID_* (#549): push notifications; unset says push is off, half set or
 * malformed names the vars and the rule.
 * SECURITY_WEBHOOK_URL (#684): https, or http only for a LAN host; login
 * alerts then go by email only until it is fixed.
 */
export function warnInvalidOptionalEnv(logger, env = process.env) {
  const bad = [];
  // Push notifications (#549): all three VAPID vars, or push is off
  const vapid = checkVapidEnv(env);
  if (vapid.reason === 'unset') {
    logger.warn('[startup] push notifications are off — VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT are not set (RUNBOOK §15)');
  } else if (!vapid.ok) {
    bad.push('VAPID');
    const names = vapid.missing ?? [{
      'invalid-public-key': 'VAPID_PUBLIC_KEY', 'invalid-private-key': 'VAPID_PRIVATE_KEY', 'invalid-subject': 'VAPID_SUBJECT',
    }[vapid.reason]];
    const rule = VAPID_RULES[vapid.reason] ? ` — ${VAPID_RULES[vapid.reason]}` : '';
    logger.warn(`[startup] VAPID settings are not usable (${vapid.reason}: ${names.join(', ')})${rule} — push notifications are off until fixed (RUNBOOK §15)`);
  }
  const check = checkWebhookUrl(env.SECURITY_WEBHOOK_URL);
  if (!check.ok && check.reason !== 'unset') {
    bad.push('SECURITY_WEBHOOK_URL');
    logger.warn(`[startup] SECURITY_WEBHOOK_URL is not usable (${check.reason}) — it must be https, or http only for a LAN host, `
      + 'with no user:password. Login alerts go by email until it is fixed (RUNBOOK, login alerts).');
  }
  return bad;
}

/**
 * Warn once per recommended var that is missing or empty, and return them.
 * Never exits: these vars are optional.
 */
export function warnRecommendedEnv(logger, env = process.env) {
  const missing = findMissingEnv(env, RECOMMENDED_ENV);
  for (const key of missing) {
    logger.warn(`[startup] Recommended env var ${key} is not set — ${RECOMMENDED_REASONS[key]}`);
  }
  return missing;
}
