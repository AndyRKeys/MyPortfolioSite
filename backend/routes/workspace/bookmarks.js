/**
 * Workspace bookmarks (#551): saved links to dashboards, docs and tools. Admin only.
 * Links are http or https only (validate.js). The server never fetches them:
 * no previews, favicons or link checks, so nothing here can be used to make
 * requests from the server (SSRF).
 * Titles may go in the audit log; links and descriptions go in no log and no
 * audit detail (a link can hold a token). The logger gets ids and counts only.
 */
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { pool } from '../../db/pool.js';
import { withTransaction } from '../../db/transaction.js';
import { rateLimiterOptions } from '../../middleware/rateLimiter.js';
import { resolveUser } from '../../middleware/resolveUser.js';
import { authenticate } from '../../middleware/authenticate.js';
import { noStore } from '../../middleware/cacheHeaders.js';
import {
  validate, validateQuery, CreateBookmarkSchema, UpdateBookmarkSchema, ListBookmarksSchema, bookmarkUrlProblem,
} from '../../middleware/validate.js';
import { logAudit } from '../../utils/audit.js';
import { logger } from '../../utils/logger.js';
import { likePattern } from '../../utils/likePattern.js';
import { requireUuid } from '../../utils/uuid.js';
import { setItemTags, clearItemTags } from '../../utils/workspaceTags.js';
import { WORKSPACE_RATE_WINDOW_MS, WORKSPACE_RATE_LIMIT } from '../../utils/constants.js';

const router = Router();

const bookmarksRateLimit = rateLimit(rateLimiterOptions({
  windowMs: WORKSPACE_RATE_WINDOW_MS,
  limit:    WORKSPACE_RATE_LIMIT,
  keyType:  'workspace-bookmarks',
}));

// Every response, 401s and errors included, is private to the admin
router.use(noStore);

// ── Queries

const SELECT_BOOKMARK = `
  SELECT b.id, b.title, b.url, b.description, b.created_at, b.updated_at,
         COALESCE((SELECT json_agg(json_build_object('id', g.id, 'name', g.name) ORDER BY lower(g.name))
                   FROM workspace_item_tags l JOIN workspace_tags g ON g.id = l.tag_id
                   WHERE l.item_type = 'bookmark' AND l.item_id = b.id), '[]') AS tags
  FROM workspace_bookmarks b`;

export async function getBookmark(id, db = pool) {
  const { rows } = await db.query(`${SELECT_BOOKMARK} WHERE b.id = $1`, [id]);
  return rows[0];
}

async function listBookmarks({ q, tag }) {
  const { rows } = await pool.query(
    `${SELECT_BOOKMARK}
     WHERE ($1::text IS NULL OR b.title ILIKE $1 OR b.url ILIKE $1 OR b.description ILIKE $1)
       AND ($2::uuid IS NULL OR EXISTS (
         SELECT 1 FROM workspace_item_tags l WHERE l.item_type = 'bookmark' AND l.item_id = b.id AND l.tag_id = $2))
     ORDER BY lower(b.title), b.created_at, b.id`,
    [q ? likePattern(q) : null, tag ?? null],
  );
  return rows;
}

// Inserts one bookmark and its tags inside the caller's transaction; returns its id.
// body is CreateBookmarkSchema's output. isSample (#616) is for the dev seeding
// code only (utils/devSeed.js): no request schema has an is_sample field.
export async function insertBookmark(client, body, { isSample = false } = {}) {
  const { title, url, description = null, tags = [] } = body;
  const { rows } = await client.query(
    'INSERT INTO workspace_bookmarks (title, url, description, is_sample) VALUES ($1, $2, $3, $4) RETURNING id',
    [title, url, description, isSample],
  );
  await setItemTags(client, 'bookmark', rows[0].id, tags, { isSample });
  return rows[0].id;
}

// Says in the log why a link was refused; validate() then answers 400. Only
// the scheme is logged, never the link itself.
function logRefusedUrl(req, res, next) {
  const url = req.body?.url;
  if (typeof url === 'string' && bookmarkUrlProblem(url.trim())) {
    let scheme = 'unparseable';
    try { scheme = new URL(url.trim()).protocol; } catch { /* stays unparseable */ }
    logger.warn({ scheme, id: req.params.id }, '[workspace/bookmarks] Refused a link — only http and https can be saved');
  }
  next();
}

function fail(next, err, operation, id) {
  logger.error({ err, operation, id }, '[workspace/bookmarks] Request failed');
  next(err);
}

// ── Routes

router.get('/', bookmarksRateLimit, resolveUser, authenticate, validateQuery(ListBookmarksSchema), async (req, res, next) => {
  try {
    const bookmarks = await listBookmarks(res.locals.query);
    const { q, tag } = res.locals.query;
    logger.debug({ count: bookmarks.length, searched: Boolean(q), tagged: Boolean(tag) }, '[workspace/bookmarks] Listed');
    res.json(bookmarks);
  } catch (err) {
    fail(next, err, 'list');
  }
});

router.get('/:id', bookmarksRateLimit, resolveUser, authenticate, requireUuid(), async (req, res, next) => {
  try {
    const bookmark = await getBookmark(req.params.id);
    if (!bookmark) return res.status(404).json({ error: 'Bookmark not found' });
    res.json(bookmark);
  } catch (err) {
    fail(next, err, 'get', req.params.id);
  }
});

router.post('/', bookmarksRateLimit, resolveUser, authenticate, logRefusedUrl, validate(CreateBookmarkSchema), async (req, res, next) => {
  try {
    const bookmark = await withTransaction(async (client) => getBookmark(await insertBookmark(client, req.body), client));
    await logAudit(req, 'workspace.bookmark.create', 'bookmark', bookmark.id, { title: bookmark.title });
    logger.info({ id: bookmark.id, tags: bookmark.tags.length }, '[workspace/bookmarks] Created');
    res.status(201).json(bookmark);
  } catch (err) {
    fail(next, err, 'create');
  }
});

router.patch('/:id', bookmarksRateLimit, resolveUser, authenticate, requireUuid(), logRefusedUrl, validate(UpdateBookmarkSchema), async (req, res, next) => {
  const { id } = req.params;
  try {
    const { tags, ...changes } = req.body;
    // FOR UPDATE makes a second save, or a delete, wait for this one to finish
    const bookmark = await withTransaction(async (client) => {
      const { rows } = await client.query(
        'SELECT title, url, description FROM workspace_bookmarks WHERE id = $1 FOR UPDATE',
        [id],
      );
      if (!rows.length) return null;
      const after = { ...rows[0], ...changes };
      await client.query(
        `UPDATE workspace_bookmarks SET title = $2, url = $3, description = $4, updated_at = now()
         WHERE id = $1`,
        [id, after.title, after.url, after.description ?? null],
      );
      if (tags) await setItemTags(client, 'bookmark', id, tags);
      return getBookmark(id, client);
    });
    if (!bookmark) {
      logger.info({ id }, '[workspace/bookmarks] Update for a bookmark that no longer exists');
      return res.status(404).json({ error: 'Bookmark not found' });
    }
    await logAudit(req, 'workspace.bookmark.update', 'bookmark', id, { title: bookmark.title });
    logger.info({ id, fields: Object.keys(req.body) }, '[workspace/bookmarks] Updated');
    res.json(bookmark);
  } catch (err) {
    fail(next, err, 'update', id);
  }
});

router.delete('/:id', bookmarksRateLimit, resolveUser, authenticate, requireUuid(), async (req, res, next) => {
  const { id } = req.params;
  try {
    const deleted = await withTransaction(async (client) => {
      const { rows } = await client.query('DELETE FROM workspace_bookmarks WHERE id = $1 RETURNING title', [id]);
      if (rows.length) await clearItemTags(client, 'bookmark', id);
      return rows[0];
    });
    if (!deleted) return res.status(404).json({ error: 'Bookmark not found' });
    await logAudit(req, 'workspace.bookmark.delete', 'bookmark', id, { title: deleted.title });
    logger.info({ id }, '[workspace/bookmarks] Deleted');
    res.json({ deleted: true });
  } catch (err) {
    fail(next, err, 'delete', id);
  }
});

export default router;
