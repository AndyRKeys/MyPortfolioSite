/**
 * Workspace tasks (#548). Admin only.
 */
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { pool } from '../../db/pool.js';
import { withTransaction } from '../../db/transaction.js';
import { rateLimiterOptions } from '../../middleware/rateLimiter.js';
import { resolveUser } from '../../middleware/resolveUser.js';
import { authenticate } from '../../middleware/authenticate.js';
import { noStore } from '../../middleware/cacheHeaders.js';
import { validate, validateQuery, CreateTaskSchema, UpdateTaskSchema, ListTasksSchema } from '../../middleware/validate.js';
import { logAudit } from '../../utils/audit.js';
import { logger } from '../../utils/logger.js';
import { ukDate } from '../../utils/ukDate.js';
import { requireUuid } from '../../utils/uuid.js';
import { setItemTags, clearItemTags } from '../../utils/workspaceTags.js';
import { advanceRoutineForTask } from '../../utils/workspaceRoutines.js';
import { WORKSPACE_RATE_WINDOW_MS, WORKSPACE_RATE_LIMIT, DONE_TASKS_LIMIT } from '../../utils/constants.js';

const router = Router();

const tasksRateLimit = rateLimit(rateLimiterOptions({
  windowMs: WORKSPACE_RATE_WINDOW_MS,
  limit:    WORKSPACE_RATE_LIMIT,
  keyType:  'workspace-tasks',
}));

// ── Queries

// $1 is today's date in the UK. due_date is returned as text: pg would turn a
// DATE into a JavaScript date, which can shift it by a day.
const SELECT_TASK = `
  SELECT t.id, t.title, t.details, t.priority, to_char(t.due_date, 'YYYY-MM-DD') AS due_date,
         to_char(t.reminder_time, 'HH24:MI') AS reminder_time,
         t.done, t.completed_at, t.created_at, t.updated_at,
         t.routine_id, (SELECT r.title FROM workspace_routines r WHERE r.id = t.routine_id) AS routine_title,
         CASE WHEN t.done OR t.due_date IS NULL THEN 'none'
              WHEN t.due_date < $1::date THEN 'overdue'
              WHEN t.due_date = $1::date THEN 'today'
              ELSE 'later' END AS due_state,
         CASE WHEN NOT t.done AND t.due_date < $1::date THEN $1::date - t.due_date ELSE 0 END AS days_overdue,
         COALESCE((SELECT json_agg(json_build_object('id', g.id, 'name', g.name) ORDER BY lower(g.name))
                   FROM workspace_item_tags l JOIN workspace_tags g ON g.id = l.tag_id
                   WHERE l.item_type = 'task' AND l.item_id = t.id), '[]') AS tags
  FROM workspace_tasks t`;

const HAS_TAG = `($2::uuid IS NULL OR EXISTS (
  SELECT 1 FROM workspace_item_tags l WHERE l.item_type = 'task' AND l.item_id = t.id AND l.tag_id = $2))`;

export async function getTask(id, db = pool) {
  const { rows } = await db.query(`${SELECT_TASK} WHERE t.id = $2`, [ukDate(), id]);
  return rows[0];
}

async function listOpen({ today = ukDate(), tag = null, dueBy = null } = {}) {
  const { rows } = await pool.query(
    `${SELECT_TASK}
     WHERE NOT t.done AND ${HAS_TAG} AND ($3::date IS NULL OR t.due_date <= $3)
     ORDER BY t.due_date ASC NULLS LAST, array_position(ARRAY['high', 'normal', 'low'], t.priority), t.created_at, t.id`,
    [today, tag, dueBy],
  );
  return rows;
}

async function listDone({ tag = null } = {}) {
  const { rows } = await pool.query(
    `${SELECT_TASK} WHERE t.done AND ${HAS_TAG} ORDER BY t.completed_at DESC, t.id LIMIT $3`,
    [ukDate(), tag, DONE_TASKS_LIMIT],
  );
  return rows;
}

// Open tasks due on or before `date` (YYYY-MM-DD). Reminders (#549) use this too,
// so they always agree with the dashboard.
export function findDueTasks(date) {
  return listOpen({ today: date, dueBy: date });
}

// Inserts one task and its tags inside the caller's transaction; returns its id.
// body is CreateTaskSchema's output. The options are for the dev seeding code
// only (utils/devSeed.js, #616): no request schema has is_sample, and a new
// task is never done through the API.
export async function insertTask(client, body, { isSample = false, done = false } = {}) {
  const { title, details, priority = 'normal', due_date, reminder_time, tags = [] } = body;
  const { rows } = await client.query(
    `INSERT INTO workspace_tasks (title, details, priority, due_date, reminder_time, is_sample, done, completed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $7 THEN now() END) RETURNING id`,
    [title, details || null, priority, due_date ?? null, reminder_time ?? null, isSample, done],
  );
  await setItemTags(client, 'task', rows[0].id, tags, { isSample });
  return rows[0].id;
}

function fail(next, err, operation, id) {
  logger.error({ err, operation, id }, '[workspace/tasks] Request failed');
  next(err);
}

// ── Routes

router.get('/', tasksRateLimit, resolveUser, authenticate, noStore, validateQuery(ListTasksSchema), async (req, res, next) => {
  try {
    const { status, tag, due } = res.locals.query;
    if (due) return res.json(await listOpen({ tag, dueBy: ukDate() }));
    const open = status === 'done' ? [] : await listOpen({ tag });
    const done = status === 'open' ? [] : await listDone({ tag });
    res.json([...open, ...done]);
  } catch (err) {
    fail(next, err, 'list');
  }
});

router.get('/:id', tasksRateLimit, resolveUser, authenticate, noStore, requireUuid(), async (req, res, next) => {
  try {
    const task = await getTask(req.params.id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    res.json(task);
  } catch (err) {
    fail(next, err, 'get', req.params.id);
  }
});

router.post('/', tasksRateLimit, resolveUser, authenticate, validate(CreateTaskSchema), async (req, res, next) => {
  try {
    const task = await withTransaction(async (client) => getTask(await insertTask(client, req.body), client));
    await logAudit(req, 'workspace.task.create', 'task', task.id, { title: task.title });
    res.status(201).json(task);
  } catch (err) {
    fail(next, err, 'create');
  }
});

router.patch('/:id', tasksRateLimit, resolveUser, authenticate, requireUuid(), validate(UpdateTaskSchema), async (req, res, next) => {
  const { id } = req.params;
  try {
    const { tags, ...changes } = req.body;
    const result = await withTransaction(async (client) => {
      const { rows } = await client.query(
        `SELECT title, details, priority, to_char(due_date, 'YYYY-MM-DD') AS due_date,
                to_char(reminder_time, 'HH24:MI') AS reminder_time, done
         FROM workspace_tasks WHERE id = $1 FOR UPDATE`,
        [id],
      );
      if (!rows.length) return null;
      const before = rows[0];
      const after = { ...before, ...changes };
      await client.query(
        `UPDATE workspace_tasks
         SET title = $2, details = $3, priority = $4, due_date = $5, done = $6, reminder_time = $7, updated_at = now(),
             completed_at = CASE WHEN NOT $6 THEN NULL WHEN done THEN completed_at ELSE now() END
         WHERE id = $1`,
        [id, after.title, after.details || null, after.priority, after.due_date, after.done, after.reminder_time ?? null],
      );
      if (tags) await setItemTags(client, 'task', id, tags);
      // A routine's task done (#552): the routine moves on in the same transaction
      const advanced = after.done && !before.done ? await advanceRoutineForTask(client, id, ukDate()) : null;
      return { task: await getTask(id, client), wasDone: before.done, advanced };
    });
    if (!result) return res.status(404).json({ error: 'Task not found' });

    const { task, wasDone, advanced } = result;
    if (advanced) {
      logger.info({ taskId: id, routineId: advanced.routineId, from: advanced.from, to: advanced.to },
        '[workspace/routines] Task done — next due date moved on');
    }
    const edited = tags || Object.keys(changes).some((field) => field !== 'done');
    if (edited) await logAudit(req, 'workspace.task.update', 'task', id, { title: task.title });
    if (task.done !== wasDone) {
      await logAudit(req, task.done ? 'workspace.task.complete' : 'workspace.task.reopen', 'task', id, { title: task.title });
    }
    res.json(task);
  } catch (err) {
    fail(next, err, 'update', id);
  }
});

router.delete('/:id', tasksRateLimit, resolveUser, authenticate, requireUuid(), async (req, res, next) => {
  const { id } = req.params;
  try {
    const deleted = await withTransaction(async (client) => {
      const { rows } = await client.query('DELETE FROM workspace_tasks WHERE id = $1 RETURNING title', [id]);
      if (rows.length) await clearItemTags(client, 'task', id);
      return rows[0];
    });
    if (!deleted) return res.status(404).json({ error: 'Task not found' });
    await logAudit(req, 'workspace.task.delete', 'task', id, { title: deleted.title });
    res.json({ deleted: true });
  } catch (err) {
    fail(next, err, 'delete', id);
  }
});

export default router;
