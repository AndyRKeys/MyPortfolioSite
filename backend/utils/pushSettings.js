/**
 * Push notification settings (#549).
 *
 * Global (one admin), in app_settings, so they survive restarts and deploys and
 * dev and prod are set separately (each has its own DB).
 *
 *   push_login_alerts        'true' | 'false'  login alerts on push (webhook and
 *                                              email are not affected by it)
 *   push_morning_summary     'true' | 'false'  the morning summary (part 3)
 *   push_summary_time        'HH:MM'           its time, UK; held events go then too
 *   push_task_reminders      'true' | 'false'  a push at a task's reminder time
 *   push_event_routine_task  'true' | 'false'  "routine added a task" (held)
 *   push_event_task_overdue  'true' | 'false'  "task now overdue" (held)
 *   push_deploy_results      'true' | 'false'  one push per deploy
 *
 * Defaults: prod as in the spec's table; on dev every switch is off, so a
 * subscribed dev install doesn't double the owner's alerts, except Deploy
 * results (DEPLOY_RESULTS_ON_DEV). Each key falls back to its default on its
 * own: an unsaved or junk value reads as the default.
 *
 * Log prefix: [push-settings]
 */
import { pool }   from '../db/pool.js';
import { logger } from './logger.js';
import { isValidTime } from './aiDraftsSettings.js';

export const PUSH_SETTINGS_KEYS = Object.freeze({
  loginAlerts:    'push_login_alerts',
  morningSummary: 'push_morning_summary',
  summaryTime:    'push_summary_time',
  taskReminders:  'push_task_reminders',
  routineEvents:  'push_event_routine_task',
  overdueEvents:  'push_event_task_overdue',
  deployResults:  'push_deploy_results',
});

export const DEFAULT_SUMMARY_TIME = '07:30';

// Deploy results are on on dev too (owner decision 2026-12-26): the owner deploys
// dev far more than prod. One-line change if that ever flips.
export const DEPLOY_RESULTS_ON_DEV = true;

const TIME_FIELDS = new Set(['summaryTime']);

export function pushDefaults(env = process.env) {
  const prod = env.DEPLOY_ENV !== 'dev';
  return {
    loginAlerts: prod,
    morningSummary: prod,
    summaryTime: DEFAULT_SUMMARY_TIME,
    taskReminders: prod,
    routineEvents: false,
    overdueEvents: false,
    deployResults: prod || DEPLOY_RESULTS_ON_DEV,
  };
}

function parseSaved(field, value) {
  if (TIME_FIELDS.has(field)) return isValidTime(value) ? value : undefined;
  if (value === 'true' || value === 'false') return value === 'true';
  return undefined;
}

/**
 * Every switch and the summary time, plus source: 'db' when any key is saved
 * (with a usable value), else 'default'. Throws on a database error.
 */
export async function readPushSettings({ env = process.env, db = pool } = {}) {
  const { rows } = await db.query(
    'SELECT key, value FROM app_settings WHERE key = ANY($1)',
    [Object.values(PUSH_SETTINGS_KEYS)],
  );
  const out = pushDefaults(env);
  let saved = false;
  for (const [field, key] of Object.entries(PUSH_SETTINGS_KEYS)) {
    const value = parseSaved(field, rows.find((r) => r.key === key)?.value);
    if (value !== undefined) { out[field] = value; saved = true; }
  }
  return { ...out, source: saved ? 'db' : 'default' };
}

/** Saves the fields present in changes (one statement). Throws on an unknown field or a database error. */
export async function savePushSettings(changes, { db = pool } = {}) {
  const keys = [];
  const values = [];
  for (const [field, value] of Object.entries(changes || {})) {
    const key = PUSH_SETTINGS_KEYS[field];
    if (!key) throw new Error(`unknown push setting: ${String(field).slice(0, 40)}`);
    keys.push(key);
    values.push(TIME_FIELDS.has(field) ? String(value) : (value ? 'true' : 'false'));
  }
  if (!keys.length) return;
  await db.query(
    `INSERT INTO app_settings (key, value, updated_at)
     SELECT k, v, NOW() FROM unnest($1::text[], $2::text[]) AS t(k, v)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [keys, values],
  );
  const summary = Object.entries(changes).map(([f, v]) => `${f}=${TIME_FIELDS.has(f) ? v : Boolean(v)}`).join(' ');
  logger.info(`[push-settings] saved — ${summary}`);
}
