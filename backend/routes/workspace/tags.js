/**
 * Tags shared by every Workspace app (#548). Admin only.
 * There is no create route: naming a new tag on an item creates it.
 */
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { pool } from '../../db/pool.js';
import { rateLimiterOptions } from '../../middleware/rateLimiter.js';
import { resolveUser } from '../../middleware/resolveUser.js';
import { authenticate } from '../../middleware/authenticate.js';
import { noStore } from '../../middleware/cacheHeaders.js';
import { validate, TagNameSchema } from '../../middleware/validate.js';
import { logAudit } from '../../utils/audit.js';
import { logger } from '../../utils/logger.js';
import { requireUuid } from '../../utils/uuid.js';
import { WORKSPACE_RATE_WINDOW_MS, WORKSPACE_RATE_LIMIT } from '../../utils/constants.js';

const router = Router();

const tagsRateLimit = rateLimit(rateLimiterOptions({
  windowMs: WORKSPACE_RATE_WINDOW_MS,
  limit:    WORKSPACE_RATE_LIMIT,
  keyType:  'workspace-tags',
}));

const UNIQUE_VIOLATION = '23505';

function fail(next, err, operation, id) {
  logger.error({ err, operation, id }, '[workspace/tags] Request failed');
  next(err);
}

router.get('/', tagsRateLimit, resolveUser, authenticate, noStore, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT g.id, g.name, count(l.tag_id)::int AS item_count
       FROM workspace_tags g LEFT JOIN workspace_item_tags l ON l.tag_id = g.id
       GROUP BY g.id ORDER BY lower(g.name)`,
    );
    res.json(rows);
  } catch (err) {
    fail(next, err, 'list');
  }
});

router.patch('/:id', tagsRateLimit, resolveUser, authenticate, requireUuid(), validate(TagNameSchema), async (req, res, next) => {
  const { id } = req.params;
  const { name } = req.body;
  try {
    // The subquery reads the name as it was before this statement
    const { rows } = await pool.query(
      `UPDATE workspace_tags g SET name = $2 WHERE g.id = $1
       RETURNING g.id, g.name,
         (SELECT name FROM workspace_tags WHERE id = $1) AS old_name,
         (SELECT count(*)::int FROM workspace_item_tags WHERE tag_id = $1) AS item_count`,
      [id, name],
    );
    if (!rows.length) return res.status(404).json({ error: 'Tag not found' });
    const { old_name, ...tag } = rows[0];
    await logAudit(req, 'workspace.tag.rename', 'tag', id, { title: `${old_name} → ${name}` });
    res.json(tag);
  } catch (err) {
    if (err.code === UNIQUE_VIOLATION) return res.status(409).json({ error: `A tag called "${name}" already exists` });
    fail(next, err, 'rename', id);
  }
});

// The database deletes the tag's links with it
router.delete('/:id', tagsRateLimit, resolveUser, authenticate, requireUuid(), async (req, res, next) => {
  const { id } = req.params;
  try {
    const { rows } = await pool.query('DELETE FROM workspace_tags WHERE id = $1 RETURNING name', [id]);
    if (!rows.length) return res.status(404).json({ error: 'Tag not found' });
    await logAudit(req, 'workspace.tag.delete', 'tag', id, { title: rows[0].name });
    res.json({ deleted: true });
  } catch (err) {
    fail(next, err, 'delete', id);
  }
});

export default router;
