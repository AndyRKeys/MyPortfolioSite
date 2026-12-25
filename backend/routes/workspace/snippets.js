/**
 * Workspace snippets (#551): commands and code to copy. Admin only.
 * Bodies are kept exactly as typed and shown as text, never run or rendered.
 * Titles may go in the audit log; bodies and descriptions go in no log and no
 * audit detail. The logger gets ids and counts only.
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
  validate, validateQuery, CreateSnippetSchema, UpdateSnippetSchema, ListSnippetsSchema,
} from '../../middleware/validate.js';
import { logAudit } from '../../utils/audit.js';
import { logger } from '../../utils/logger.js';
import { likePattern } from '../../utils/likePattern.js';
import { requireUuid } from '../../utils/uuid.js';
import { setItemTags, clearItemTags } from '../../utils/workspaceTags.js';
import { WORKSPACE_RATE_WINDOW_MS, WORKSPACE_RATE_LIMIT } from '../../utils/constants.js';

const router = Router();

const snippetsRateLimit = rateLimit(rateLimiterOptions({
  windowMs: WORKSPACE_RATE_WINDOW_MS,
  limit:    WORKSPACE_RATE_LIMIT,
  keyType:  'workspace-snippets',
}));

// Every response, 401s and errors included, is private to the admin
router.use(noStore);

// ── Queries

const SELECT_SNIPPET = `
  SELECT s.id, s.title, s.body, s.language, s.description, s.created_at, s.updated_at,
         COALESCE((SELECT json_agg(json_build_object('id', g.id, 'name', g.name) ORDER BY lower(g.name))
                   FROM workspace_item_tags l JOIN workspace_tags g ON g.id = l.tag_id
                   WHERE l.item_type = 'snippet' AND l.item_id = s.id), '[]') AS tags
  FROM workspace_snippets s`;

export async function getSnippet(id, db = pool) {
  const { rows } = await db.query(`${SELECT_SNIPPET} WHERE s.id = $1`, [id]);
  return rows[0];
}

async function listSnippets({ q, tag }) {
  const { rows } = await pool.query(
    `${SELECT_SNIPPET}
     WHERE ($1::text IS NULL OR s.title ILIKE $1 OR s.body ILIKE $1 OR s.description ILIKE $1 OR s.language ILIKE $1)
       AND ($2::uuid IS NULL OR EXISTS (
         SELECT 1 FROM workspace_item_tags l WHERE l.item_type = 'snippet' AND l.item_id = s.id AND l.tag_id = $2))
     ORDER BY lower(s.title), s.created_at, s.id`,
    [q ? likePattern(q) : null, tag ?? null],
  );
  return rows;
}

// Inserts one snippet and its tags inside the caller's transaction; returns its id.
// body is CreateSnippetSchema's output. isSample (#616) is for the dev seeding
// code only (utils/devSeed.js): no request schema has an is_sample field.
export async function insertSnippet(client, body, { isSample = false } = {}) {
  const { title, body: text, language = null, description = null, tags = [] } = body;
  const { rows } = await client.query(
    'INSERT INTO workspace_snippets (title, body, language, description, is_sample) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [title, text, language, description, isSample],
  );
  await setItemTags(client, 'snippet', rows[0].id, tags, { isSample });
  return rows[0].id;
}

function fail(next, err, operation, id) {
  logger.error({ err, operation, id }, '[workspace/snippets] Request failed');
  next(err);
}

// ── Routes

router.get('/', snippetsRateLimit, resolveUser, authenticate, validateQuery(ListSnippetsSchema), async (req, res, next) => {
  try {
    const snippets = await listSnippets(res.locals.query);
    const { q, tag } = res.locals.query;
    logger.debug({ count: snippets.length, searched: Boolean(q), tagged: Boolean(tag) }, '[workspace/snippets] Listed');
    res.json(snippets);
  } catch (err) {
    fail(next, err, 'list');
  }
});

router.get('/:id', snippetsRateLimit, resolveUser, authenticate, requireUuid(), async (req, res, next) => {
  try {
    const snippet = await getSnippet(req.params.id);
    if (!snippet) return res.status(404).json({ error: 'Snippet not found' });
    res.json(snippet);
  } catch (err) {
    fail(next, err, 'get', req.params.id);
  }
});

router.post('/', snippetsRateLimit, resolveUser, authenticate, validate(CreateSnippetSchema), async (req, res, next) => {
  try {
    const snippet = await withTransaction(async (client) => getSnippet(await insertSnippet(client, req.body), client));
    await logAudit(req, 'workspace.snippet.create', 'snippet', snippet.id, { title: snippet.title });
    logger.info({ id: snippet.id, tags: snippet.tags.length }, '[workspace/snippets] Created');
    res.status(201).json(snippet);
  } catch (err) {
    fail(next, err, 'create');
  }
});

router.patch('/:id', snippetsRateLimit, resolveUser, authenticate, requireUuid(), validate(UpdateSnippetSchema), async (req, res, next) => {
  const { id } = req.params;
  try {
    const { tags, ...changes } = req.body;
    // FOR UPDATE makes a second save, or a delete, wait for this one to finish
    const snippet = await withTransaction(async (client) => {
      const { rows } = await client.query(
        'SELECT title, body, language, description FROM workspace_snippets WHERE id = $1 FOR UPDATE',
        [id],
      );
      if (!rows.length) return null;
      const after = { ...rows[0], ...changes };
      await client.query(
        `UPDATE workspace_snippets SET title = $2, body = $3, language = $4, description = $5, updated_at = now()
         WHERE id = $1`,
        [id, after.title, after.body, after.language ?? null, after.description ?? null],
      );
      if (tags) await setItemTags(client, 'snippet', id, tags);
      return getSnippet(id, client);
    });
    if (!snippet) {
      logger.info({ id }, '[workspace/snippets] Update for a snippet that no longer exists');
      return res.status(404).json({ error: 'Snippet not found' });
    }
    await logAudit(req, 'workspace.snippet.update', 'snippet', id, { title: snippet.title });
    logger.info({ id, fields: Object.keys(req.body) }, '[workspace/snippets] Updated');
    res.json(snippet);
  } catch (err) {
    fail(next, err, 'update', id);
  }
});

router.delete('/:id', snippetsRateLimit, resolveUser, authenticate, requireUuid(), async (req, res, next) => {
  const { id } = req.params;
  try {
    const deleted = await withTransaction(async (client) => {
      const { rows } = await client.query('DELETE FROM workspace_snippets WHERE id = $1 RETURNING title', [id]);
      if (rows.length) await clearItemTags(client, 'snippet', id);
      return rows[0];
    });
    if (!deleted) return res.status(404).json({ error: 'Snippet not found' });
    await logAudit(req, 'workspace.snippet.delete', 'snippet', id, { title: deleted.title });
    logger.info({ id }, '[workspace/snippets] Deleted');
    res.json({ deleted: true });
  } catch (err) {
    fail(next, err, 'delete', id);
  }
});

export default router;
