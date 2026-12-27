/**
 * Workspace routines (#552): making a routine's task, and moving the routine
 * on when that task is done. Used by the daily job (utils/routinesJob.js),
 * Run now (routes/workspace/routines.js) and ticking a task
 * (routes/workspace/tasks.js), so all three behave the same.
 *
 * Exactly once: a routine's task is inserted with ON CONFLICT DO NOTHING
 * against the unique (routine_id, routine_due) index, so the database itself
 * refuses a second task for the same due date, whether the job runs twice,
 * two runs overlap or the server restarts half way through. Each insert is
 * one statement (task and its tags together), so a crash leaves all or nothing.
 */
import { pool } from '../db/pool.js';
import { nextDueAfter } from './routineSchedule.js';

// Copies each routine matched by `where` into a task due on its next_due,
// tags and reminder time (#549) and all. Returns the tasks made: [{ id, routine_id, title, due_date }].
// A routine that already has a task for that date gets nothing.
function makeTasksSql(where) {
  return `
    WITH due AS (
      SELECT r.id, r.title, r.details, r.next_due, r.reminder_time, r.is_sample FROM workspace_routines r WHERE ${where}
    ), made AS (
      INSERT INTO workspace_tasks (title, details, due_date, reminder_time, routine_id, routine_due, is_sample)
      SELECT title, details, next_due, reminder_time, id, next_due, is_sample FROM due
      ON CONFLICT (routine_id, routine_due) DO NOTHING
      RETURNING id, routine_id, title, due_date
    ), tagged AS (
      INSERT INTO workspace_item_tags (tag_id, item_type, item_id)
      SELECT l.tag_id, 'task', m.id
      FROM made m JOIN workspace_item_tags l ON l.item_type = 'routine' AND l.item_id = m.routine_id
      ON CONFLICT DO NOTHING
    )
    SELECT id, routine_id, title, to_char(due_date, 'YYYY-MM-DD') AS due_date FROM made`;
}

const DUE_ROUTINES = 'r.active AND r.next_due - r.lead_days <= $1::date';
const MAKE_DUE_TASKS = makeTasksSql(DUE_ROUTINES);
const MAKE_ONE_TASK = makeTasksSql('r.id = $1');

/**
 * The daily job's work for `today` (YYYY-MM-DD, UK): a task for every active
 * routine whose next_due, less its lead days, has come. Paused routines are
 * left alone. Returns { checked, due, created: [...] }: checked = active
 * routines, due = how many of them are due (those already with a task for
 * that date are due but not created).
 */
export async function makeDueTasks(today, db = pool) {
  const counts = await db.query(
    `SELECT count(*)::int AS checked, (count(*) FILTER (WHERE ${DUE_ROUTINES}))::int AS due
     FROM workspace_routines r WHERE r.active`,
    [today],
  );
  const { rows } = await db.query(MAKE_DUE_TASKS, [today]);
  return { ...counts.rows[0], created: rows };
}

/**
 * Run now: the task for this routine's next_due, made today whatever the lead
 * days and even if the routine is paused (it was asked for). Returns
 * { created: true, taskId } or { created: false, taskId } when a task for that
 * date already exists, or null if there is no such routine.
 */
export async function makeTaskNow(routineId, db = pool) {
  const { rows } = await db.query(MAKE_ONE_TASK, [routineId]);
  if (rows.length) return { created: true, taskId: rows[0].id };
  const existing = await db.query(
    `SELECT t.id FROM workspace_routines r
     LEFT JOIN workspace_tasks t ON t.routine_id = r.id AND t.routine_due = r.next_due
     WHERE r.id = $1`,
    [routineId],
  );
  if (!existing.rows.length) return null;
  return { created: false, taskId: existing.rows[0].id };
}

/**
 * Call in the transaction that marks task `taskId` done. If it is the task for
 * its routine's current next_due, moves next_due on (from the due date, see
 * nextDueAfter) and sets last_done_at. Ticking it again after reopening, or
 * ticking an older task, changes nothing. Returns { routineId, title, from, to }
 * or null if no routine moved.
 */
export async function advanceRoutineForTask(client, taskId, today) {
  const { rows } = await client.query(
    `SELECT r.id, r.title, r.interval_unit, r.interval_count, to_char(r.next_due, 'YYYY-MM-DD') AS next_due
     FROM workspace_routines r JOIN workspace_tasks t ON t.routine_id = r.id AND t.routine_due = r.next_due
     WHERE t.id = $1
     FOR UPDATE OF r`,
    [taskId],
  );
  if (!rows.length) return null;
  const r = rows[0];
  const to = nextDueAfter(r.next_due, r.interval_unit, r.interval_count, today);
  await client.query(
    'UPDATE workspace_routines SET next_due = $2, last_done_at = now(), updated_at = now() WHERE id = $1',
    [r.id, to],
  );
  return { routineId: r.id, title: r.title, from: r.next_due, to };
}
