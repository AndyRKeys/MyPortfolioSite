/**
 * Audit log routes (#154, #155)
 *
 * GET /audit?limit=50&type=all  → recent audit log entries (auth required)
 *   type: all | an action prefix (auth, post.create, …) | security (#684:
 *   failed, blocked and rate-limited logins — the Activity page's Security filter)
 */
import { Router }        from 'express';
import { rateLimit }     from 'express-rate-limit';
import { rateLimiterOptions } from '../middleware/rateLimiter.js';
import { pool }          from '../db/pool.js';
import { authenticate }  from '../middleware/authenticate.js';
import { logger }        from '../utils/logger.js';
import { AUDIT_RATE_WINDOW_MS, AUDIT_RATE_LIMIT } from '../utils/constants.js';
import { SECURITY_EVENTS } from '../utils/securityAlerts.js';

const router = Router();

const auditRateLimit = rateLimit(rateLimiterOptions({
  windowMs: AUDIT_RATE_WINDOW_MS,
  limit:    AUDIT_RATE_LIMIT,
  keyType:  'audit',
}));

// Admin: list recent audit log entries
// Supports ?limit=<n> (max 200, default 50) and ?type=<action-prefix|all>
router.get('/', auditRateLimit, authenticate, async (req, res, next) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
    const rawType = req.query.type && req.query.type !== 'all' ? req.query.type : null;
    const security = rawType === 'security';
    const type    = !security && rawType && /^[a-z_]+(\.[a-z_]+)?$/.test(rawType) ? rawType : null;

    const result = await pool.query(
      `SELECT
         al.id,
         al.action,
         al.entity_type,
         al.entity_id,
         al.detail,
         al.ip,
         al.created_at,
         u.username
       FROM audit_log al
       LEFT JOIN users u ON u.id = al.user_id
       WHERE ($1::text IS NULL OR al.action LIKE ($1 || '%'))
         AND ($3::text[] IS NULL OR al.action = ANY($3::text[]))
       ORDER BY al.created_at DESC
       LIMIT $2`,
      [type, limit, security ? SECURITY_EVENTS : null]
    );

    res.json(result.rows);
  } catch (err) {
    logger.error({ err }, '[audit] GET /audit failed');
    next(err);
  }
});

export default router;
