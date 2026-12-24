/**
 * Dev sample data routes (#616) — the "Sample data" section of the dev Deploy page.
 *
 *   GET    /dev/seed                what Remove would delete, and how many older copies there are
 *   POST   /dev/seed                add the sample data (skips titles already there)
 *   DELETE /dev/seed                remove every is_sample item
 *   GET    /dev/seed/older-copies   list unflagged items with a sample's title (seeded before #616)
 *   DELETE /dev/seed/older-copies   remove the listed ones the owner confirmed
 *
 * Admin only. Every route answers 404 unless DEPLOY_ENV is dev, checked on
 * each request, so on prod they don't exist even for a logged-in admin; the
 * page hides the section when GET /dev/seed says 404. The logic, and the only
 * code that sets is_sample, is in utils/devSeed.js.
 */
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { rateLimiterOptions } from '../middleware/rateLimiter.js';
import { resolveUser } from '../middleware/resolveUser.js';
import { authenticate } from '../middleware/authenticate.js';
import { noStore } from '../middleware/cacheHeaders.js';
import { validate, OlderCopiesDeleteSchema } from '../middleware/validate.js';
import { logAudit } from '../utils/audit.js';
import { logger } from '../utils/logger.js';
import {
  addSampleData, countSampleData, removeSampleData, listOlderCopies, removeOlderCopies,
} from '../utils/devSeed.js';
import { DEV_SEED_RATE_WINDOW_MS, DEV_SEED_RATE_LIMIT } from '../utils/constants.js';

const router = Router();

// Inline, before resolveUser/authenticate, so CodeQL's
// js/missing-rate-limiting detector sees it (#453).
const devSeedRateLimit = rateLimit(rateLimiterOptions({
  windowMs: DEV_SEED_RATE_WINDOW_MS,
  limit:    DEV_SEED_RATE_LIMIT,
  keyType:  'dev-seed',
}));

router.use(noStore);

// Read at request time, not import time, so the check can't go stale
function devOnly(req, res, next) {
  if (process.env.DEPLOY_ENV !== 'dev') {
    logger.warn({ method: req.method, path: req.originalUrl.split('?')[0], env: process.env.DEPLOY_ENV || 'unset' },
      '[dev-seed] refused — not the dev environment (404)');
    return res.status(404).json({ error: 'Not found' });
  }
  next();
}

function fail(res, next, err, operation) {
  if (err.status === 409) {
    logger.warn({ operation }, `[dev-seed] ${operation} refused — another add/remove is running`);
    return res.status(409).json({ error: err.message });
  }
  logger.error({ err, operation }, `[dev-seed] ${operation} failed`);
  next(err);
}

router.get('/', devSeedRateLimit, devOnly, resolveUser, authenticate, async (req, res, next) => {
  try {
    const [sample, older] = await Promise.all([countSampleData(), listOlderCopies()]);
    res.json({ env: 'dev', sample, older_copies: older.counts });
  } catch (err) {
    fail(res, next, err, 'count');
  }
});

router.post('/', devSeedRateLimit, devOnly, resolveUser, authenticate, async (req, res, next) => {
  try {
    const r = await addSampleData();
    logger.info({ added: r.added, skipped: r.skipped, failed: r.failed, check: r.check, byType: r.by_type, problems: r.problems },
      `[dev-seed] add — added=${r.added} skipped=${r.skipped} removed=0 failed=${r.failed} check=${r.check}`);
    await logAudit(req, 'seed.add', 'seed', null, {
      added: r.added, skipped: r.skipped, failed: r.failed, check: r.check, by_type: r.by_type,
    });
    res.json(r);
  } catch (err) {
    fail(res, next, err, 'add');
  }
});

router.delete('/', devSeedRateLimit, devOnly, resolveUser, authenticate, async (req, res, next) => {
  try {
    const removed = await removeSampleData();
    logger.info({ removed },
      `[dev-seed] remove — added=0 skipped=0 removed=${removed.total} tags=${removed.tags}`);
    await logAudit(req, 'seed.remove', 'seed', null, { removed });
    res.json({ removed });
  } catch (err) {
    fail(res, next, err, 'remove');
  }
});

router.get('/older-copies', devSeedRateLimit, devOnly, resolveUser, authenticate, async (req, res, next) => {
  try {
    res.json(await listOlderCopies());
  } catch (err) {
    fail(res, next, err, 'list-older');
  }
});

router.delete('/older-copies', devSeedRateLimit, devOnly, resolveUser, authenticate, validate(OlderCopiesDeleteSchema), async (req, res, next) => {
  try {
    const { removed, ignored } = await removeOlderCopies(req.body.items);
    logger.info({ removed, ignored, asked: req.body.items.length },
      `[dev-seed] remove — added=0 skipped=${ignored} removed=${removed.total} kind=older-copies`);
    await logAudit(req, 'seed.remove', 'seed', null, { kind: 'older-copies', removed, ignored });
    res.json({ removed, ignored });
  } catch (err) {
    fail(res, next, err, 'remove-older');
  }
});

export default router;
