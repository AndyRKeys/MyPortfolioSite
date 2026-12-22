/**
 * Workspace notes (#550). Admin only. Bodies are Markdown, rendered in the browser.
 * Titles may go in the audit log; bodies go in no log and no audit detail.
 */
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { pool } from '../../db/pool.js';
import { withTransaction } from '../../db/transaction.js';
import { rateLimiterOptions } from '../../middleware/rateLimiter.js';
import { resolveUser } from '../../middleware/resolveUser.js';
import { authenticate } from '../../middleware/authenticate.js';
import { noStore } from '../../middleware/cacheHeaders.js';
import { validate, validateQuery, CreateNoteSchema, UpdateNoteSchema, ListNotesSchema } from '../../middleware/validate.js';
import { logAudit } from '../../utils/audit.js';
import { logger } from '../../utils/logger.js';
import { requireUuid } from '../../utils/uuid.js';
import { setItemTags, clearItemTags } from '../../utils/workspaceTags.js';
import { WORKSPACE_RATE_WINDOW_MS, WORKSPACE_RATE_LIMIT } from '../../utils/constants.js';

const router = Router();

const notesRateLimit = rateLimit(rateLimiterOptions({
  windowMs: WORKSPACE_RATE_WINDOW_MS,
  limit:    WORKSPACE_RATE_LIMIT,
  keyType:  'workspace-notes',
}));

// Every response, 401s and errors included, is private to the admin
router.use(noStore);

// ── Queries

const SELECT_NOTE = `
  SELECT n.id, n.title, n.body_md, n.pinned, n.created_at, n.updated_at,
         COALESCE((SELECT json_agg(json_build_object('id', g.id, 'name', g.name) ORDER BY lower(g.name))
                   FROM workspace_item_tags l JOIN workspace_tags g ON g.id = l.tag_id
                   WHERE l.item_type = 'note' AND l.item_id = n.id), '[]') AS tags
  FROM workspace_notes n`;

export async function getNote(id, db = pool) {
  const { rows } = await db.query(`${SELECT_NOTE} WHERE n.id = $1`, [id]);
  return rows[0];
}

// ILIKE treats \ as its escape character, so this makes %, _ and \ match themselves
const likePattern = (q) => `%${q.replace(/[\\%_]/g, '\\$&')}%`;

async function listNotes({ q, tag }) {
  const { rows } = await pool.query(
    `${SELECT_NOTE}
     WHERE ($1::text IS NULL OR n.title ILIKE $1 OR n.body_md ILIKE $1)
       AND ($2::uuid IS NULL OR EXISTS (
         SELECT 1 FROM workspace_item_tags l WHERE l.item_type = 'note' AND l.item_id = n.id AND l.tag_id = $2))
     ORDER BY n.pinned DESC, n.updated_at DESC, n.id`,
    [q ? likePattern(q) : null, tag ?? null],
  );
  return rows;
}

// Inserts one note and its tags inside the caller's transaction; returns its id.
// body is CreateNoteSchema's output. isSample (#616) is for the dev seeding
// code only (utils/devSeed.js): no request schema has an is_sample field.
export async function insertNote(client, body, { isSample = false } = {}) {
  const { title, body_md = '', pinned = false, tags = [] } = body;
  const { rows } = await client.query(
    'INSERT INTO workspace_notes (title, body_md, pinned, is_sample) VALUES ($1, $2, $3, $4) RETURNING id',
    [title, body_md, pinned, isSample],
  );
  await setItemTags(client, 'note', rows[0].id, tags, { isSample });
  return rows[0].id;
}

function fail(next, err, operation, id) {
  logger.error({ err, operation, id }, '[workspace/notes] Request failed');
  next(err);
}

// ── Routes

router.get('/', notesRateLimit, resolveUser, authenticate, validateQuery(ListNotesSchema), async (req, res, next) => {
  try {
    res.json(await listNotes(res.locals.query));
  } catch (err) {
    fail(next, err, 'list');
  }
});

router.get('/:id', notesRateLimit, resolveUser, authenticate, requireUuid(), async (req, res, next) => {
  try {
    const note = await getNote(req.params.id);
    if (!note) return res.status(404).json({ error: 'Note not found' });
    res.json(note);
  } catch (err) {
    fail(next, err, 'get', req.params.id);
  }
});

router.post('/', notesRateLimit, resolveUser, authenticate, validate(CreateNoteSchema), async (req, res, next) => {
  try {
    const note = await withTransaction(async (client) => getNote(await insertNote(client, req.body), client));
    await logAudit(req, 'workspace.note.create', 'note', note.id, { title: note.title });
    res.status(201).json(note);
  } catch (err) {
    fail(next, err, 'create');
  }
});

// Pinning isn't an edit: a patch that only pins or unpins leaves updated_at alone
router.patch('/:id', notesRateLimit, resolveUser, authenticate, requireUuid(), validate(UpdateNoteSchema), async (req, res, next) => {
  const { id } = req.params;
  try {
    const { tags, ...changes } = req.body;
    const edited = Boolean(tags) || Object.keys(changes).some((field) => field !== 'pinned');
    // FOR UPDATE makes a second save, or a delete, wait for this one to finish
    const result = await withTransaction(async (client) => {
      const { rows } = await client.query(
        'SELECT title, body_md, pinned FROM workspace_notes WHERE id = $1 FOR UPDATE',
        [id],
      );
      if (!rows.length) return null;
      const before = rows[0];
      const after = { ...before, ...changes };
      await client.query(
        `UPDATE workspace_notes
         SET title = $2, body_md = $3, pinned = $4, updated_at = CASE WHEN $5 THEN now() ELSE updated_at END
         WHERE id = $1`,
        [id, after.title, after.body_md, after.pinned, edited],
      );
      if (tags) await setItemTags(client, 'note', id, tags);
      return { note: await getNote(id, client), wasPinned: before.pinned };
    });
    if (!result) return res.status(404).json({ error: 'Note not found' });

    const { note, wasPinned } = result;
    if (edited) await logAudit(req, 'workspace.note.update', 'note', id, { title: note.title });
    if (note.pinned !== wasPinned) {
      await logAudit(req, note.pinned ? 'workspace.note.pin' : 'workspace.note.unpin', 'note', id, { title: note.title });
    }
    res.json(note);
  } catch (err) {
    fail(next, err, 'update', id);
  }
});

router.delete('/:id', notesRateLimit, resolveUser, authenticate, requireUuid(), async (req, res, next) => {
  const { id } = req.params;
  try {
    const deleted = await withTransaction(async (client) => {
      const { rows } = await client.query('DELETE FROM workspace_notes WHERE id = $1 RETURNING title', [id]);
      if (rows.length) await clearItemTags(client, 'note', id);
      return rows[0];
    });
    if (!deleted) return res.status(404).json({ error: 'Note not found' });
    await logAudit(req, 'workspace.note.delete', 'note', id, { title: deleted.title });
    res.json({ deleted: true });
  } catch (err) {
    fail(next, err, 'delete', id);
  }
});

export default router;
