/**
 * Trips model settings (#772): the local model that reads forwarded trip
 * emails, set on the admin Settings page ("Trips email reading").
 *
 * In app_settings, so they survive restarts and deploys and dev and prod are
 * set separately (each has its own DB). The TRIPS_OLLAMA_* env values are
 * only the defaults (ollamaSettings in utils/tripMailExtract.js): a field
 * with nothing saved reads its env value; a saved one always wins. OLLAMA_HOST
 * stays env-only, and the day questions keep their own fixed window (4096).
 *
 *   trips_ollama_model       a model name the host's Ollama lists (/api/tags)
 *   trips_ollama_think       'on' | 'off'
 *   trips_ollama_timeout_ms  '10000'..'600000'  per model call
 *   trips_ollama_ctx         '4096'..'32768'    the model's window (num_ctx)
 *
 * Read once per mail check (and per script run), never per model call: the
 * values are laid over env as TRIPS_OLLAMA_* (tripsModelEnv), so every
 * reader that takes env (extractBookings, askOllama, the passes) follows
 * them, with TRIPS_OLLAMA_SETTINGS=saved|env for the debug line.
 * A saved value that fails the checks (hand-edited DB) reads as the env
 * value, warned about once per value.
 *
 * Log prefix: [trips/model-settings]
 */
import { pool }   from '../db/pool.js';
import { logger } from './logger.js';
import {
  ollamaSettings, OLLAMA_TIMEOUT_MIN_MS, OLLAMA_TIMEOUT_MAX_MS, OLLAMA_CTX_MIN, OLLAMA_CTX_MAX,
} from './tripMailExtract.js';

const LOG = '[trips/model-settings]';
const FIELDS = ['model', 'think', 'timeoutMs', 'ctx'];
const TAGS_TIMEOUT_MS = 5000;

export const TRIPS_MODEL_KEYS = Object.freeze({
  model:     'trips_ollama_model',
  think:     'trips_ollama_think',
  timeoutMs: 'trips_ollama_timeout_ms',
  ctx:       'trips_ollama_ctx',
});

export const TRIPS_MODEL_BOUNDS = Object.freeze({
  timeoutMs: [OLLAMA_TIMEOUT_MIN_MS, OLLAMA_TIMEOUT_MAX_MS],
  ctx:       [OLLAMA_CTX_MIN, OLLAMA_CTX_MAX],
});

// Ollama model names: 'granite4.2:3b', 'library/llama3.1:8b', 'hf.co/x/y:Q4'
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;

const inBounds = (field, n) => Number.isInteger(n) && n >= TRIPS_MODEL_BOUNDS[field][0] && n <= TRIPS_MODEL_BOUNDS[field][1];

// A stored string → its value, or undefined when it fails the checks
function parseSaved(field, raw) {
  if (typeof raw !== 'string') return undefined;
  if (field === 'model') return MODEL_RE.test(raw) ? raw : undefined;
  if (field === 'think') return raw === 'on' ? true : raw === 'off' ? false : undefined;
  if (!/^\d{1,7}$/.test(raw)) return undefined;
  const n = Number(raw);
  return inBounds(field, n) ? n : undefined;
}

const toStored = (field, value) => (field === 'think' ? (value ? 'on' : 'off') : String(value));

const warned = new Set();   // each bad saved field:value is warned about once

/** Forgets which bad saved values were warned about (tests only). */
export function resetTripsModelWarningsForTests() {
  warned.clear();
}

/** The env defaults (TRIPS_OLLAMA_*, as ollamaSettings reads them): { model, think, timeoutMs, ctx }. */
export function tripsModelDefaults(env = process.env) {
  const { model, think, timeoutMs, ctx } = ollamaSettings(env);
  return { model, think, timeoutMs, ctx };
}

/**
 * The settings in force: { model, think, timeoutMs, ctx, source: { field:
 * 'saved'|'env' }, defaults }. Throws on a database error: the caller
 * decides (readTripsModelEnv keeps env; the route answers 500).
 */
export async function readTripsModelSettings(db = pool, env = process.env) {
  const { rows } = await db.query(
    'SELECT key, value FROM app_settings WHERE key = ANY($1)',
    [Object.values(TRIPS_MODEL_KEYS)],
  );
  const saved = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const defaults = tripsModelDefaults(env);
  const out = { ...defaults, source: {}, defaults };
  for (const field of FIELDS) {
    out.source[field] = 'env';
    const key = TRIPS_MODEL_KEYS[field];
    if (!(key in saved)) continue;
    const value = parseSaved(field, saved[key]);
    if (value === undefined) {
      const tag = `${field}:${String(saved[key]).slice(0, 40)}`;
      if (!warned.has(tag)) {
        warned.add(tag);
        logger.warn(`${LOG} saved ${field} is not valid — using the .env value (save it again on the Settings page)`);
      }
      continue;
    }
    out[field] = value;
    out.source[field] = 'saved';
  }
  return out;
}

/**
 * Checks a change from the Settings page: each of model, think, timeoutMs,
 * ctx optional, null to go back to the env default, at least one given.
 * Whether the model is one Ollama lists is the route's check (it needs Ollama).
 * @returns {{ ok: true, patch: object } | { ok: false, error: string }}
 */
export function validateTripsModelPatch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'Expected an object' };
  const unknown = Object.keys(body).filter((k) => !FIELDS.includes(k));
  if (unknown.length) return { ok: false, error: `Unknown field: ${unknown[0].slice(0, 40)}` };
  const patch = {};
  for (const field of FIELDS) {
    if (!(field in body)) continue;
    const v = body[field];
    if (v === null) { patch[field] = null; continue; }
    if (field === 'model' && !(typeof v === 'string' && MODEL_RE.test(v))) return { ok: false, error: 'model must be a model name' };
    if (field === 'think' && typeof v !== 'boolean') return { ok: false, error: 'think must be true or false' };
    if ((field === 'timeoutMs' || field === 'ctx') && !inBounds(field, v)) {
      const [min, max] = TRIPS_MODEL_BOUNDS[field];
      return { ok: false, error: `${field} must be a whole number from ${min} to ${max}` };
    }
    patch[field] = v;
  }
  if (!Object.keys(patch).length) return { ok: false, error: 'Nothing to change' };
  return { ok: true, patch };
}

/**
 * Saves a change: given fields are stored, null ones deleted (back to the
 * env default). Throws on a bad patch (before any write) or a database error.
 */
export async function saveTripsModelSettings(db = pool, patch = {}) {
  const checked = validateTripsModelPatch(patch);
  if (!checked.ok) throw new Error(`Invalid trips model settings: ${checked.error}`);
  const set = Object.entries(checked.patch).filter(([, v]) => v !== null);
  const cleared = Object.entries(checked.patch).filter(([, v]) => v === null).map(([f]) => TRIPS_MODEL_KEYS[f]);
  if (set.length) {
    // One parameterised multi-row upsert: ($1,$2,NOW()), ($3,$4,NOW()), …
    const values = set.map((_, i) => `($${i * 2 + 1}, $${i * 2 + 2}, NOW())`).join(', ');
    await db.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ${values}
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      set.flatMap(([f, v]) => [TRIPS_MODEL_KEYS[f], toStored(f, v)]),
    );
  }
  if (cleared.length) await db.query('DELETE FROM app_settings WHERE key = ANY($1)', [cleared]);
}

/**
 * env with the settings laid over it as TRIPS_OLLAMA_*, so ollamaSettings
 * (and everything that takes env) reads them; TRIPS_OLLAMA_SETTINGS is
 * 'saved' when any field is saved, else 'env' (the debug line's settings=).
 */
export function tripsModelEnv(env, settings) {
  const anySaved = FIELDS.some((f) => settings.source?.[f] === 'saved');
  return {
    ...env,
    TRIPS_OLLAMA_MODEL: settings.model,
    TRIPS_OLLAMA_THINK: settings.think ? 'on' : 'off',
    TRIPS_OLLAMA_TIMEOUT_MS: String(settings.timeoutMs),
    TRIPS_OLLAMA_CTX: String(settings.ctx),
    TRIPS_OLLAMA_SETTINGS: anySaved ? 'saved' : 'env',
  };
}

/**
 * The env a mail check or script run reads the model with. Never throws: a
 * database error keeps the env values (warned), so a check still runs.
 */
export async function readTripsModelEnv(db = pool, env = process.env) {
  try {
    return tripsModelEnv(env, await readTripsModelSettings(db, env));
  } catch (err) {
    logger.warn({ err: err?.message, code: err?.code }, `${LOG} could not read the saved settings — using .env`);
    return { ...env, TRIPS_OLLAMA_SETTINGS: 'env' };
  }
}

/**
 * The models the host's Ollama lists (/api/tags), names sorted. Throws an
 * error with code 'unreachable' when Ollama doesn't answer or answers an error.
 */
export async function listOllamaModels(env = process.env, { fetchImpl = globalThis.fetch, timeoutMs = TAGS_TIMEOUT_MS } = {}) {
  const { host } = ollamaSettings(env);
  let body;
  try {
    const res = await fetchImpl(`${host}/api/tags`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw Object.assign(new Error(`Ollama answered HTTP ${res.status}`), { status: res.status });
    body = await res.json();
  } catch (err) {
    throw Object.assign(new Error('Ollama unreachable'), { code: 'unreachable', cause: err });
  }
  const names = (body?.models ?? []).map((m) => m?.name ?? m?.model).filter((n) => typeof n === 'string' && n !== '');
  return [...new Set(names)].sort();
}
