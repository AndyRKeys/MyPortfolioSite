/**
 * Nightly AI blog draft settings (#605).
 *
 * The admin's switch and time live in app_settings, so they survive restarts
 * and deploys and dev and prod are set separately (each has its own DB).
 * AI_BLOG_SCHEDULE is only the starting value: it is used until something is
 * saved in the portal, after which the saved settings always win.
 *
 *   ai_blog_schedule_enabled  'true' | 'false'
 *   ai_blog_schedule_time     'HH:MM', UK time (Europe/London)
 *   ai_blog_last_run          JSON { result, at, draftId?, error? }
 *   ai_blog_covered_until     ISO time the last successful run covered activity up to
 *
 * Log prefix: [ai-drafts]
 */
import { pool }   from '../db/pool.js';
import { logger } from './logger.js';

export const DRAFTS_TIMEZONE     = 'Europe/London';
export const DEFAULT_DRAFTS_TIME = '23:59';
export const DRAFTS_KEYS = Object.freeze({
  enabled:      'ai_blog_schedule_enabled',
  time:         'ai_blog_schedule_time',
  lastRun:      'ai_blog_last_run',
  coveredUntil: 'ai_blog_covered_until',
});

const TIME_RE      = /^([01]\d|2[0-3]):[0-5]\d$/;
const ENV_DAILY_RE = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/;
const ERROR_MAX    = 200;

const pad = (n) => String(n).padStart(2, '0');

export const isValidTime = (t) => typeof t === 'string' && TIME_RE.test(t);

/** 'HH:MM' → a daily node-cron expression ('M H * * *'). */
export function timeToCron(time) {
  if (!isValidTime(time)) throw new Error(`Invalid drafts time: ${time}`);
  const [h, m] = time.split(':').map(Number);
  return `${m} ${h} * * *`;
}

/**
 * The starting value from AI_BLOG_SCHEDULE. Only a once-a-day cron
 * ('M H * * *') is understood; 'off', empty, invalid or any other pattern
 * starts switched off at the default time.
 */
export function envDefault(raw) {
  const match = ENV_DAILY_RE.exec(String(raw ?? '').trim());
  if (match) {
    const m = Number(match[1]);
    const h = Number(match[2]);
    if (m < 60 && h < 24) return { enabled: true, time: `${pad(h)}:${pad(m)}` };
  }
  return { enabled: false, time: DEFAULT_DRAFTS_TIME };
}

function parseLastRun(value) {
  if (!value) return null;
  try {
    const v = JSON.parse(value);
    return v && typeof v === 'object' && typeof v.result === 'string' ? v : null;
  } catch {
    return null;
  }
}

function parseDate(value) {
  const d = value ? new Date(value) : null;
  return d && Number.isFinite(d.getTime()) ? d : null;
}

/**
 * Current settings: { enabled, time, source: 'db'|'env', lastRun, coveredUntil }.
 * Throws on a database error: the caller decides (a run skips, a route 500s).
 */
export async function readDraftSettings({ env = process.env, db = pool } = {}) {
  const { rows } = await db.query(
    'SELECT key, value FROM app_settings WHERE key = ANY($1)',
    [Object.values(DRAFTS_KEYS)],
  );
  const saved = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const fallback = envDefault(env.AI_BLOG_SCHEDULE);
  const hasSaved = DRAFTS_KEYS.enabled in saved || DRAFTS_KEYS.time in saved;

  let enabled = fallback.enabled;
  let time = fallback.time;
  if (DRAFTS_KEYS.enabled in saved) enabled = saved[DRAFTS_KEYS.enabled] === 'true';
  if (DRAFTS_KEYS.time in saved) {
    if (isValidTime(saved[DRAFTS_KEYS.time])) time = saved[DRAFTS_KEYS.time];
    else logger.warn({ value: String(saved[DRAFTS_KEYS.time]).slice(0, 20) }, '[ai-drafts] saved time is not HH:MM — using the env time');
  }

  return {
    enabled,
    time,
    source: hasSaved ? 'db' : 'env',
    lastRun: parseLastRun(saved[DRAFTS_KEYS.lastRun]),
    coveredUntil: parseDate(saved[DRAFTS_KEYS.coveredUntil]),
  };
}

// One parameterised multi-row upsert: ($1,$2,NOW()), ($3,$4,NOW()), …
async function upsert(pairs, db) {
  const values = pairs.map((_, i) => `($${i * 2 + 1}, $${i * 2 + 2}, NOW())`).join(', ');
  await db.query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ${values}
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    pairs.flat(),
  );
}

/** Save the admin's switch and time. Throws on a bad time or a database error. */
export async function saveDraftSettings({ enabled, time }, { db = pool } = {}) {
  if (!isValidTime(time)) throw new Error('Invalid drafts time: must be HH:MM');
  await upsert([[DRAFTS_KEYS.enabled, enabled ? 'true' : 'false'], [DRAFTS_KEYS.time, time]], db);
}

/**
 * Record how a run ended. coveredUntil is only moved on when given (a saved
 * draft or no activity), so a failed run's activity is picked up next time.
 * Never throws: returns false if it could not be stored.
 */
export async function recordDraftRun({ result, at, draftId, error, coveredUntil }, { db = pool } = {}) {
  const entry = { result, at: at.toISOString() };
  if (draftId !== undefined && draftId !== null) entry.draftId = draftId;
  if (error) entry.error = String(error).slice(0, ERROR_MAX);
  const pairs = [[DRAFTS_KEYS.lastRun, JSON.stringify(entry)]];
  if (coveredUntil) pairs.push([DRAFTS_KEYS.coveredUntil, coveredUntil.toISOString()]);
  try {
    await upsert(pairs, db);
    return true;
  } catch (err) {
    logger.warn({ err: err.message, result }, '[ai-drafts] could not record the run result');
    return false;
  }
}
