/**
 * AI lab queue (#642): file IO between the backend container and the host
 * daemon (scripts/setup/ai-lab-daemon.sh) through the shared queue folder.
 *
 *   backend → daemon : <epoch-ms>-<action>.json trigger files
 *   daemon → backend : status.json (refreshed every ~15 s), results/<run_id>.json
 *
 * The daemon only reads *.json names that start with a digit, so the dotfile
 * temp name used for the atomic write, status.json and results/ never match.
 */
import fsPromises from 'fs/promises';
import path       from 'path';
import crypto     from 'crypto';

import { AI_LAB_STATUS_MAX_AGE_MS } from './constants.js';

export const STATUS_FILE = 'status.json';
export const RESULTS_DIR = 'results';
export const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const RUN_ID_RE     = /^[A-Za-z0-9-]{8,64}$/;
export const WINDOW_ID_RE  = /^@[0-9]{1,6}$/;

// Read at call time so tests (and a changed compose file) take effect without a reload
export function queueDir() {
  return process.env.AI_LAB_QUEUE_DIR || '/ai-lab-queue';
}

// ── Status ────────────────────────────────────────────────────────────────────

// Keep only the known fields of a recent conversation; drop entries without a valid id
function cleanRecent(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((r) => r && typeof r === 'object' && typeof r.id === 'string' && SESSION_ID_RE.test(r.id))
    .map((r) => ({
      id:         r.id,
      title:      typeof r.title === 'string' ? r.title : '',
      folder:     typeof r.folder === 'string' ? r.folder : '',
      branch:     typeof r.branch === 'string' ? r.branch : '',
      updated_at: typeof r.updated_at === 'string' ? r.updated_at : '',
      open:       r.open === true,
    }));
}

function cleanStatus(raw) {
  const session = raw.session && typeof raw.session === 'object' ? raw.session : {};
  return {
    mode: raw.mode === 'remote' || raw.mode === 'terminal' ? raw.mode : null,
    session: {
      name:    typeof session.name === 'string' ? session.name : 'claude',
      running: session.running === true,
      windows: Array.isArray(session.windows) ? session.windows.filter((w) => typeof w === 'string') : [],
      // id + name per window (#642 follow-up: close one window); entries with a bad id are dropped
      window_list: Array.isArray(session.window_list)
        ? session.window_list
          .filter((w) => w && typeof w === 'object' && typeof w.id === 'string' && WINDOW_ID_RE.test(w.id))
          .map((w) => ({
            id:   w.id,
            name: typeof w.name === 'string' ? w.name : '',
            // The conversation the window holds (#723); absent when the daemon can't tell
            ...(typeof w.session_id === 'string' && SESSION_ID_RE.test(w.session_id) ? { session_id: w.session_id } : {}),
          }))
        : [],
    },
    remote_control: raw.remote_control === true,
    recent: cleanRecent(raw.recent),
    // Sites (DEPLOY_ENV values) the daemon obeys; null from a daemon too old to say
    allow_envs: Array.isArray(raw.allow_envs)
      ? raw.allow_envs.filter((e) => typeof e === 'string' && /^[a-z0-9_-]{1,32}$/.test(e))
      : null,
  };
}

// { configured, online, reason, ageSeconds, status } — reason is ok |
// not-configured (folder missing) | missing (no status file) | stale (daemon
// stopped beating) | invalid (unreadable JSON). A stale status is still returned
// so the page can show the last list; only `online` says whether to trust it.
// Read through a file handle, like the deploy daemon's features file.
export async function readStatus({ now = Date.now(), dir = queueDir() } = {}) {
  try {
    await fsPromises.access(dir);
  } catch {
    return { configured: false, online: false, reason: 'not-configured', status: null };
  }
  let fh;
  try {
    fh = await fsPromises.open(path.join(dir, STATUS_FILE), 'r');
  } catch {
    return { configured: true, online: false, reason: 'missing', status: null };
  }
  try {
    const st   = await fh.stat();
    const text = await fh.readFile('utf8');
    const raw  = JSON.parse(text);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { configured: true, online: false, reason: 'invalid', status: null };
    }
    const ageMs = now - st.mtimeMs;
    const ageSeconds = Math.round(ageMs / 1000);
    // A future mtime beyond the limit is as suspect as an old one
    const fresh = Number.isFinite(ageMs) && Math.abs(ageMs) <= AI_LAB_STATUS_MAX_AGE_MS;
    return {
      configured: true,
      online: fresh,
      reason: fresh ? 'ok' : 'stale',
      ageSeconds,
      status: cleanStatus(raw),
    };
  } catch {
    return { configured: true, online: false, reason: 'invalid', status: null };
  } finally {
    await fh.close().catch(() => {});
  }
}

// ── Triggers ──────────────────────────────────────────────────────────────────

// Write <epoch-ms>-<action>-<run_id>.json atomically (dot-named temp, then rename). The run id
// keeps two requests in the same millisecond from sharing a name, where the second rename
// would replace the first trigger after both callers got a 202. The daemon takes only the
// timestamp from the name (up to the first '-') and everything else from the JSON.
// fields: { env, session_id?, window_id? }. Throws on a write failure: nothing was queued.
export async function writeTrigger(action, fields = {}) {
  const dir     = queueDir();
  const run_id  = crypto.randomUUID();
  const payload = { action, run_id, requested_at: new Date().toISOString(), env: fields.env || 'unknown' };
  if (fields.session_id) payload.session_id = fields.session_id;
  if (fields.window_id)  payload.window_id  = fields.window_id;
  const file = `${Date.now()}-${action}-${run_id}.json`;
  const tmp  = path.join(dir, `.${file}.tmp`);
  try {
    await fsPromises.writeFile(tmp, JSON.stringify(payload));
    await fsPromises.rename(tmp, path.join(dir, file));
  } catch (err) {
    await fsPromises.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  return { run_id, file };
}

// ── Results ───────────────────────────────────────────────────────────────────

// The daemon's result for a run, or null while it has not written one (or the
// file is half-written / unreadable — the next poll will see it).
export async function readResult(runId) {
  if (!RUN_ID_RE.test(runId)) return null;
  // CodeQL (js/path-injection) doesn't count the regex above as a guard, so
  // also check containment, as travel.js does: the resolved file must sit
  // directly inside results/.
  const resultsDir = path.resolve(queueDir(), RESULTS_DIR);
  const file       = path.resolve(resultsDir, `${runId}.json`);
  if (path.dirname(file) !== resultsDir || !file.startsWith(resultsDir + path.sep)) return null;
  try {
    const text = await fsPromises.readFile(file, 'utf8');
    const raw  = JSON.parse(text);
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  } catch {
    return null;
  }
}
