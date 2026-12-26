/**
 * Push notification settings (#549).
 *
 * Global (one admin), in app_settings, so they survive restarts and deploys and
 * dev and prod are set separately (each has its own DB).
 *
 *   push_login_alerts  'true' | 'false'   login alerts on push (webhook and
 *                                         email are not affected by it)
 *
 * Defaults: on in prod, off on dev, so a subscribed dev install doesn't double
 * the owner's alerts. Part 3 adds the reminder switches to PUSH_SETTINGS_KEYS.
 *
 * Log prefix: [push-settings]
 */
import { pool }   from '../db/pool.js';
import { logger } from './logger.js';

export const PUSH_SETTINGS_KEYS = Object.freeze({
  loginAlerts: 'push_login_alerts',
});

export function pushDefaults(env = process.env) {
  return { loginAlerts: env.DEPLOY_ENV !== 'dev' };
}

/**
 * { loginAlerts, source: 'db' | 'default' }. A saved value other than
 * 'true' / 'false' counts as unsaved. Throws on a database error.
 */
export async function readPushSettings({ env = process.env, db = pool } = {}) {
  const { rows } = await db.query(
    'SELECT key, value FROM app_settings WHERE key = ANY($1)',
    [Object.values(PUSH_SETTINGS_KEYS)],
  );
  const saved = rows.find((r) => r.key === PUSH_SETTINGS_KEYS.loginAlerts)?.value;
  if (saved === 'true' || saved === 'false') return { loginAlerts: saved === 'true', source: 'db' };
  return { ...pushDefaults(env), source: 'default' };
}

/** Saves the switches. Throws on a database error. */
export async function savePushSettings({ loginAlerts }, { db = pool } = {}) {
  await db.query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [PUSH_SETTINGS_KEYS.loginAlerts, loginAlerts ? 'true' : 'false'],
  );
  logger.info(`[push-settings] saved — loginAlerts=${Boolean(loginAlerts)}`);
}
