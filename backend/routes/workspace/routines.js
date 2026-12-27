/**
 * Workspace routines (#552): recurring chores that create a task when they
 * come due. Admin only. The daily job (utils/routinesJob.js) makes the tasks;
 * Run now makes one straight away; ticking the task moves the routine on
 * (routes/workspace/tasks.js). Titles may go in the audit log; details go in
 * no log and no audit detail.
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
  validate, validateQuery, CreateRoutineSchema, UpdateRoutineSchema, ListRoutinesSchema,
} from '../../middleware/validate.js';
import { logAudit } from '../../utils/audit.js';
import { logger } from '../../utils/logger.js';
import { likePattern } from '../../utils/likePattern.js';
import { requireUuid } from '../../utils/uuid.js';
import { setItemTags, clearItemTags } from '../../utils/workspaceTags.js';
import { makeTaskNow } from '../../utils/workspaceRoutines.js';
import { getTask } from './tasks.js';
import { WORKSPACE_RATE_WINDOW_MS, WORKSPACE_RATE_LIMIT } from '../../utils/constants.js';

const router = Router();

const routinesRateLimit = rateLimit(rateLimiterOptions({
  windowMs: WORKSPACE_RATE_WINDOW_MS,
  limit:    WORKSPACE_RATE_LIMIT,
  keyType:  'workspace-routines',
}));

// Every response, 401s and errors included, is private to the admin
router.use(noStore);

// ── Queries

// Dates are returned as text: pg would turn a DATE into a JavaScript date,
// which can shift it by a day. create_on is the day the job makes the task;
// open_task_id is this routine's task that isn't done yet, if there is one.
const SELECT_ROUTINE = `
  SELECT r.id, r.title, r.details, r.interval_unit, r.interval_count,
         to_char(r.next_due, 'YYYY-MM-DD') AS next_due, r.lead_days,
         to_char(r.reminder_time, 'HH24:MI') AS reminder_time,
         to_char(r.next_due - r.lead_days, 'YYYY-MM-DD') AS create_on,
         r.active, r.last_done_at, r.created_at, r.updated_at,
         (SELECT t.id FROM workspace_tasks t WHERE t.routine_id = r.id AND NOT t.done
          ORDER BY t.routine_due, t.created_at LIMIT 1) AS open_task_id,
         COALESCE((SELECT json_agg(json_build_object('id', g.id, 'name', g.name) ORDER BY lower(g.name))
                   FROM workspace_item_tags l JOIN workspace_tags g ON g.id = l.tag_id
                   WHERE l.item_type = 'routine' AND l.item_id = r.id), '[]') AS tags
  FROM workspace_routines r`;

export async function getRoutine(id, db = pool) {
  const { rows } = await db.query(`${SELECT_ROUTINE} WHERE r.id = $1`, [id]);
  return rows[0];
}

// Active ones first, soonest due first
async function listRoutines({ q, tag }) {
  const { rows } = await pool.query(
    `${SELECT_ROUTINE}
     WHERE ($1::text IS NULL OR r.title ILIKE $1 OR r.details ILIKE $1)
       AND ($2::uuid IS NULL OR EXISTS (
         SELECT 1 FROM workspace_item_tags l WHERE l.item_type = 'routine' AND l.item_id = r.id AND l.tag_id = $2))
     ORDER BY r.active DESC, r.next_due, lower(r.title), r.id`,
    [q ? likePattern(q) : null, tag ?? null],
  );
  return rows;
}

// Inserts one routine and its tags inside the caller's transaction; returns its id.
// body is CreateRoutineSchema's output. isSample (#616) is for the dev seeding
// code only (utils/devSeed.js): no request schema has an is_sample field.
export async function insertRoutine(client, body, { isSample = false } = {}) {
  const { title, details = null, interval_unit, interval_count, next_due, lead_days = 0, active = true, reminder_time = null, tags = [] } = body;
  const { rows } = await client.query(
    `INSERT INTO workspace_routines (title, details, interval_unit, interval_count, next_due, lead_days, active, reminder_time, is_sample)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [title, details || null, interval_unit, interval_count, next_due, lead_days, active, reminder_time, isSample],
  );
  await setItemTags(client, 'routine', rows[0].id, tags, { isSample });
  return rows[0].id;
}

function fail(next, err, operation, id) {
  logger.error({ err, operation, id }, '[workspace/routines] Request failed');
  next(err);
}

// ── Routes

router.get('/', routinesRateLimit, resolveUser, authenticate, validateQuery(ListRoutinesSchema), async (req, res, next) => {
  try {
    const routines = await listRoutines(res.locals.query);
    const { q, tag } = res.locals.query;
    logger.debug({ count: routines.length, searched: Boolean(q), tagged: Boolean(tag) }, '[workspace/routines] Listed');
    res.json(routines);
  } catch (err) {
    fail(next, err, 'list');
  }
});

router.get('/:id', routinesRateLimit, resolveUser, authenticate, requireUuid(), async (req, res, next) => {
  try {
    const routine = await getRoutine(req.params.id);
    if (!routine) return res.status(404).json({ error: 'Routine not found' });
    res.json(routine);
  } catch (err) {
    fail(next, err, 'get', req.params.id);
  }
});

router.post('/', routinesRateLimit, resolveUser, authenticate, validate(CreateRoutineSchema), async (req, res, next) => {
  try {
    const routine = await withTransaction(async (client) => getRoutine(await insertRoutine(client, req.body), client));
    await logAudit(req, 'workspace.routine.create', 'routine', routine.id, { title: routine.title });
    logger.info({ id: routine.id, unit: routine.interval_unit, count: routine.interval_count, nextDue: routine.next_due },
      '[workspace/routines] Created');
    res.status(201).json(routine);
  } catch (err) {
    fail(next, err, 'create');
  }
});

router.patch('/:id', routinesRateLimit, resolveUser, authenticate, requireUuid(), validate(UpdateRoutineSchema), async (req, res, next) => {
  const { id } = req.params;
  try {
    const { tags, ...changes } = req.body;
    // FOR UPDATE makes a second save, a tick on its task, or a delete, wait for this one
    const result = await withTransaction(async (client) => {
      const { rows } = await client.query(
        `SELECT title, details, interval_unit, interval_count, to_char(next_due, 'YYYY-MM-DD') AS next_due,
                lead_days, active, to_char(reminder_time, 'HH24:MI') AS reminder_time
         FROM workspace_routines WHERE id = $1 FOR UPDATE`,
        [id],
      );
      if (!rows.length) return null;
      const before = rows[0];
      const after = { ...before, ...changes };
      await client.query(
        `UPDATE workspace_routines
         SET title = $2, details = $3, interval_unit = $4, interval_count = $5, next_due = $6,
             lead_days = $7, active = $8, reminder_time = $9, updated_at = now()
         WHERE id = $1`,
        [id, after.title, after.details || null, after.interval_unit, after.interval_count, after.next_due,
          after.lead_days, after.active, after.reminder_time ?? null],
      );
      if (tags) await setItemTags(client, 'routine', id, tags);
      return { routine: await getRoutine(id, client), wasActive: before.active };
    });
    if (!result) {
      logger.info({ id }, '[workspace/routines] Update for a routine that no longer exists');
      return res.status(404).json({ error: 'Routine not found' });
    }
    const { routine, wasActive } = result;
    const edited = tags || Object.keys(changes).some((field) => field !== 'active');
    if (edited) await logAudit(req, 'workspace.routine.update', 'routine', id, { title: routine.title });
    if (routine.active !== wasActive) {
      await logAudit(req, routine.active ? 'workspace.routine.resume' : 'workspace.routine.pause', 'routine', id, { title: routine.title });
    }
    logger.info({ id, fields: Object.keys(req.body), active: routine.active, nextDue: routine.next_due }, '[workspace/routines] Updated');
    res.json(routine);
  } catch (err) {
    fail(next, err, 'update', id);
  }
});

// Makes the task for the routine's next due date now. 201 with the new task,
// or 200 with the one already there: never a second task for the same date.
router.post('/:id/run-now', routinesRateLimit, resolveUser, authenticate, requireUuid(), async (req, res, next) => {
  const { id } = req.params;
  try {
    const made = await makeTaskNow(id);
    if (!made) return res.status(404).json({ error: 'Routine not found' });
    const [routine, task] = await Promise.all([getRoutine(id), getTask(made.taskId)]);
    if (made.created) {
      await logAudit(req, 'workspace.routine.run', 'routine', id, { title: routine.title, task: made.taskId });
    }
    logger.info({ id, taskId: made.taskId, created: made.created, due: task?.due_date },
      made.created ? '[workspace/routines] Run now — task created' : '[workspace/routines] Run now — task already there, none created');
    res.status(made.created ? 201 : 200).json({ created: made.created, task, routine });
  } catch (err) {
    fail(next, err, 'run-now', id);
  }
});

// The routine's tasks stay, no longer linked to it (ON DELETE SET NULL)
router.delete('/:id', routinesRateLimit, resolveUser, authenticate, requireUuid(), async (req, res, next) => {
  const { id } = req.params;
  try {
    const deleted = await withTransaction(async (client) => {
      const { rows } = await client.query('DELETE FROM workspace_routines WHERE id = $1 RETURNING title', [id]);
      if (rows.length) await clearItemTags(client, 'routine', id);
      return rows[0];
    });
    if (!deleted) return res.status(404).json({ error: 'Routine not found' });
    await logAudit(req, 'workspace.routine.delete', 'routine', id, { title: deleted.title });
    logger.info({ id }, '[workspace/routines] Deleted');
    res.json({ deleted: true });
  } catch (err) {
    fail(next, err, 'delete', id);
  }
});

export default router;
