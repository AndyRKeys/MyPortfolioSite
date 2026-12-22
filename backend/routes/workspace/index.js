/**
 * Admin Workspace (#548): one router per app, shared tags, and the counts
 * shown on the dashboard and the Workspace page.
 */
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { pool } from '../../db/pool.js';
import { rateLimiterOptions } from '../../middleware/rateLimiter.js';
import { resolveUser } from '../../middleware/resolveUser.js';
import { authenticate } from '../../middleware/authenticate.js';
import { noStore } from '../../middleware/cacheHeaders.js';
import { logger } from '../../utils/logger.js';
import { ukDate } from '../../utils/ukDate.js';
import { WORKSPACE_RATE_WINDOW_MS, WORKSPACE_RATE_LIMIT } from '../../utils/constants.js';
import notesRoutes from './notes.js';
import tagsRoutes from './tags.js';
import tasksRoutes from './tasks.js';

const router = Router();

const summaryRateLimit = rateLimit(rateLimiterOptions({
  windowMs: WORKSPACE_RATE_WINDOW_MS,
  limit:    WORKSPACE_RATE_LIMIT,
  keyType:  'workspace-summary',
}));

router.get('/summary', summaryRateLimit, resolveUser, authenticate, noStore, async (req, res, next) => {
  try {
    const [tasks, notes] = await Promise.all([
      pool.query(
        `SELECT count(*)::int AS open,
                (count(*) FILTER (WHERE due_date < $1::date))::int AS overdue,
                (count(*) FILTER (WHERE due_date = $1::date))::int AS due_today
         FROM workspace_tasks WHERE NOT done`,
        [ukDate()],
      ),
      pool.query('SELECT count(*)::int AS total FROM workspace_notes'),
    ]);
    res.json({ tasks: tasks.rows[0], notes: notes.rows[0] });
  } catch (err) {
    logger.error({ err }, '[workspace/summary] Request failed');
    next(err);
  }
});

router.use('/notes', notesRoutes);
router.use('/tags', tagsRoutes);
router.use('/tasks', tasksRoutes);

export default router;
