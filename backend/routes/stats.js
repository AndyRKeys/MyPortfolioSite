import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { rateLimiterOptions } from '../middleware/rateLimiter.js';
import { pool } from '../db/pool.js';
import { authenticate } from '../middleware/authenticate.js';
import { getMetrics } from '../utils/metrics.js';
import { noStore } from '../middleware/cacheHeaders.js';
import { logger } from '../utils/logger.js';
import { readJobStatuses } from '../utils/jobStatus.js';
import { readStorage } from '../utils/storageStatus.js';
import { readSystem } from '../utils/systemStatus.js';
import { STATS_RATE_WINDOW_MS, STATS_RATE_LIMIT, STORAGE_CACHE_MS } from '../utils/constants.js';

const router = Router();

const statsRateLimit = rateLimit(rateLimiterOptions({
  windowMs: STATS_RATE_WINDOW_MS,
  limit:    STATS_RATE_LIMIT,
  keyType:  'stats',
}));

// Page names are whitelisted to prevent arbitrary values being written to the DB
const ALLOWED_PAGES = new Set(['home', 'blog', 'travel', 'ai-blog']);

// ── Routes

// Public: increment visit count for a page and return the new total.
// Rate-limited per-IP — the only unauthenticated write endpoint, so it must be
// throttled like the admin GETs (#522 M8).
router.post('/visit', statsRateLimit, async (req, res, next) => {
  const page = req.query.page;
  if (!page || !ALLOWED_PAGES.has(page)) {
    return res.status(400).json({ error: 'Invalid page' });
  }
  try {
    const result = await pool.query(
      `INSERT INTO page_visits (page, count, last_visited_at)
       VALUES ($1, 1, NOW())
       ON CONFLICT (page) DO UPDATE
         SET count = page_visits.count + 1,
             last_visited_at = NOW()
       RETURNING count`,
      [page]
    );
    res.json({ page, count: Number(result.rows[0].count) });
  } catch (err) {
    next(Object.assign(new Error('Database error'), { status: 500, cause: err }));
  }
});

// Admin: return all page visit counts
router.get('/visits', statsRateLimit, authenticate, async (_req, res, next) => {
  try {
    const result = await pool.query(
      'SELECT page, count, last_visited_at FROM page_visits ORDER BY count DESC'
    );
    res.json(result.rows.map(r => ({ ...r, count: Number(r.count) })));
  } catch (err) {
    next(Object.assign(new Error('Database error'), { status: 500, cause: err }));
  }
});

// Admin: return rolling per-minute metrics for the last hour
router.get('/metrics', statsRateLimit, authenticate, (_req, res) => {
  res.json(getMetrics());
});

// ── GET /stats/jobs (#606)
// Whether each scheduled job last ran and worked. Read-only: nothing here
// starts or changes a job. Ages are worked out per request (jobStatus.js).
router.get('/jobs', statsRateLimit, authenticate, noStore, async (_req, res) => {
  try {
    const view = await readJobStatuses();
    logger.info(
      { anyFailed: view.anyFailed, states: Object.fromEntries(view.jobs.map((j) => [j.id, j.state])) },
      '[stats/jobs] served',
    );
    res.json(view);
  } catch (err) {
    logger.error({ err: err.message }, '[stats/jobs] failed');
    res.status(500).json({ error: 'Could not read job status' });
  }
});

// ── GET /stats/storage (#534)
// Disk, database, uploads and backups. Cached STORAGE_CACHE_MS: walking the
// uploads folder is slow. A failed part is null and listed in errors.
let storageCache = null; // { at, view }
export function resetStorageCache() { storageCache = null; }

router.get('/storage', statsRateLimit, authenticate, noStore, async (_req, res) => {
  try {
    const now = Date.now();
    const cached = Boolean(storageCache && now - storageCache.at < STORAGE_CACHE_MS);
    if (!cached) storageCache = { at: now, view: await readStorage() };
    const view = storageCache.view;
    logger.info(
      { errors: view.errors, cached, uploadsFiles: view.uploads?.files ?? null, skipped: view.uploads?.skipped ?? null },
      '[stats/storage] served',
    );
    res.json({ ...view, cached });
  } catch (err) {
    logger.error({ err: err.message }, '[stats/storage] failed');
    res.status(500).json({ error: 'Could not read storage' });
  }
});

// ── GET /stats/system
// CPU, load, memory, swap and uptime of the whole server, from /proc (shared
// with the host). Not cached: one read takes a quarter-second CPU sample.
router.get('/system', statsRateLimit, authenticate, noStore, async (_req, res) => {
  try {
    const view = await readSystem();
    if (view.alerts.length) {
      logger.warn({ alerts: view.alerts, memoryPercent: view.memory?.usedPercent ?? null, swapPercent: view.swap?.usedPercent ?? null, loadPerCore: view.load?.perCore ?? null }, '[stats/system] alert');
    }
    if (view.errors.length) logger.warn({ errors: view.errors }, '[stats/system] part failed');
    res.json(view);
  } catch (err) {
    logger.error({ err: err.message }, '[stats/system] failed');
    res.status(500).json({ error: 'Could not read server resources' });
  }
});

export default router;
