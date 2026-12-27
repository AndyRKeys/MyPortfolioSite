/**
 * Workspace routines on real PostgreSQL (#552): saving, the daily job making
 * exactly one task per routine and due date (twice, at once, after a crash),
 * paused routines, lead days, Run now, ticking the task moving next_due on,
 * deleting, the summary and the audit log (titles only).
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import {
  api, pool, resetWorkspace, createRoutine, createTask, auditRows, addDays,
} from './helpers.js';
import { makeDueTasks, makeTaskNow } from '../../utils/workspaceRoutines.js';
import { runRoutinesJob, ROUTINES_LAST_RUN_KEY } from '../../utils/routinesJob.js';
import { ukDate } from '../../utils/ukDate.js';

const today = ukDate();
const MONTHLY = { title: 'Server updates', interval_unit: 'month', interval_count: 1, next_due: today };
const routineTasks = async (routineId) => (await pool.query(
  `SELECT id, title, details, to_char(due_date, 'YYYY-MM-DD') AS due_date, to_char(routine_due, 'YYYY-MM-DD') AS routine_due, done
   FROM workspace_tasks WHERE routine_id = $1 ORDER BY routine_due`, [routineId])).rows;
const getRoutine = async (id) => (await api('get', `/workspace/routines/${id}`).expect(200)).body;
const tick = (taskId, done = true) => api('patch', `/workspace/tasks/${taskId}`).send({ done }).expect(200);

beforeEach(async () => {
  await resetWorkspace();
  await pool.query('DELETE FROM app_settings WHERE key = $1', [ROUTINES_LAST_RUN_KEY]);
});
afterAll(() => pool.end());

describe('reminder time (#549)', () => {
  const reminderOf = async (taskId) => (await pool.query(
    `SELECT to_char(reminder_time, 'HH24:MI') AS t FROM workspace_tasks WHERE id = $1`, [taskId])).rows[0].t;

  it('saves, changes and clears a routine reminder time', async () => {
    const r = await createRoutine({ ...MONTHLY, reminder_time: '07:00' });
    expect(r.reminder_time).toBe('07:00');
    const changed = (await api('patch', `/workspace/routines/${r.id}`).send({ reminder_time: '08:30' }).expect(200)).body;
    expect(changed).toMatchObject({ reminder_time: '08:30', title: MONTHLY.title });
    expect((await api('patch', `/workspace/routines/${r.id}`).send({ reminder_time: null }).expect(200)).body.reminder_time).toBeNull();
  });

  it("a routine's task copies its reminder time (daily job and Run now)", async () => {
    const daily = await createRoutine({ ...MONTHLY, title: 'Daily one', reminder_time: '07:00' });
    await makeDueTasks(today);
    expect(await reminderOf((await routineTasks(daily.id))[0].id)).toBe('07:00');
    const later = await createRoutine({ ...MONTHLY, title: 'Run now one', next_due: addDays(today, 30), reminder_time: '18:45' });
    const made = await makeTaskNow(later.id);
    expect(await reminderOf(made.taskId)).toBe('18:45');
    expect((await api('get', `/workspace/tasks/${made.taskId}`).expect(200)).body.reminder_time).toBe('18:45');
  });

  it('a routine with no reminder time makes tasks with none', async () => {
    const r = await createRoutine(MONTHLY);
    await makeDueTasks(today);
    expect(await reminderOf((await routineTasks(r.id))[0].id)).toBeNull();
  });
});

describe('saving', () => {
  it('creates a routine with tags and returns it', async () => {
    const res = await api('post', '/workspace/routines').send({
      title: ' Outlook token check ', details: 'Renew before 90 days', interval_unit: 'day', interval_count: 60,
      next_due: '2027-03-01', lead_days: 7, tags: ['server', 'Email'],
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      title: 'Outlook token check', details: 'Renew before 90 days', interval_unit: 'day', interval_count: 60,
      next_due: '2027-03-01', lead_days: 7, create_on: '2027-02-22', active: true, last_done_at: null, open_task_id: null,
    });
    expect(Object.keys(res.body).sort()).toEqual([
      'active', 'create_on', 'created_at', 'details', 'id', 'interval_count', 'interval_unit', 'last_done_at',
      'lead_days', 'next_due', 'open_task_id', 'reminder_time', 'tags', 'title', 'updated_at',
    ]);
    expect(res.body.tags.map((t) => t.name)).toEqual(['Email', 'server']);
    expect(await getRoutine(res.body.id)).toEqual(res.body);
  });

  it('records titles but never details in the audit log', async () => {
    const r = await createRoutine({ ...MONTHLY, details: 'private words' });
    await api('patch', `/workspace/routines/${r.id}`).send({ active: false }).expect(200);
    await api('patch', `/workspace/routines/${r.id}`).send({ active: true, details: 'more private words' }).expect(200);
    expect((await auditRows()).map((a) => a.action).sort()).toEqual([
      'workspace.routine.create', 'workspace.routine.pause', 'workspace.routine.resume', 'workspace.routine.update',
    ]);
    expect(JSON.stringify(await auditRows())).not.toMatch(/private/);
  });

  it('lists active routines first, soonest due first, and searches and filters by tag', async () => {
    await createRoutine({ ...MONTHLY, title: 'later', next_due: '2027-06-01', tags: ['server'] });
    await createRoutine({ ...MONTHLY, title: 'paused', next_due: '2027-01-01', active: false });
    await createRoutine({ ...MONTHLY, title: 'soon', next_due: '2027-02-01', details: 'check BACKUPS' });
    const titles = async (qs = '') => (await api('get', `/workspace/routines${qs}`).expect(200)).body.map((r) => r.title);
    expect(await titles()).toEqual(['soon', 'later', 'paused']);
    expect(await titles('?q=backups')).toEqual(['soon']);
    const tag = (await api('get', '/workspace/tags')).body.find((t) => t.name === 'server');
    expect(await titles(`?tag=${tag.id}`)).toEqual(['later']);
  });

  it('the database refuses a bad interval, a zero count and negative lead days', async () => {
    const insert = (unit, count, lead) => pool.query(
      `INSERT INTO workspace_routines (title, interval_unit, interval_count, next_due, lead_days) VALUES ('x', $1, $2, '2027-01-01', $3)`,
      [unit, count, lead]);
    await expect(insert('year', 1, 0)).rejects.toMatchObject({ code: '23514' });
    await expect(insert('day', 0, 0)).rejects.toMatchObject({ code: '23514' });
    await expect(insert('day', 1, -1)).rejects.toMatchObject({ code: '23514' });
  });
});

describe('the daily job: exactly one task', () => {
  it('makes a task for a due routine, with its title, details, due date and tags', async () => {
    const r = await createRoutine({ ...MONTHLY, details: 'apt upgrade', tags: ['server'] });
    const result = await makeDueTasks(today);
    expect(result).toMatchObject({ checked: 1, due: 1 });
    expect(result.created).toHaveLength(1);
    const [task] = await routineTasks(r.id);
    expect(task).toMatchObject({ title: 'Server updates', details: 'apt upgrade', due_date: today, routine_due: today, done: false });
    const shown = (await api('get', `/workspace/tasks/${task.id}`).expect(200)).body;
    expect(shown).toMatchObject({ routine_id: r.id, routine_title: 'Server updates', due_state: 'today' });
    expect(shown.tags.map((t) => t.name)).toEqual(['server']);
    expect((await getRoutine(r.id)).open_task_id).toBe(task.id);
  });

  it('running the job twice makes one task', async () => {
    const r = await createRoutine(MONTHLY);
    await runRoutinesJob({ trigger: 'schedule' });
    const second = await runRoutinesJob({ trigger: 'schedule' });
    expect(second).toEqual({ result: 'ok', checked: 1, due: 1, created: 0 });
    expect(await routineTasks(r.id)).toHaveLength(1);
  });

  it('two runs at the same moment make one task', async () => {
    const r = await createRoutine(MONTHLY);
    const results = await Promise.all([makeDueTasks(today), makeDueTasks(today), makeDueTasks(today)]);
    expect(results.reduce((n, x) => n + x.created.length, 0)).toBe(1);
    expect(await routineTasks(r.id)).toHaveLength(1);
  });

  it('a run that crashes half way leaves nothing, and the next run makes the one task', async () => {
    const r = await createRoutine(MONTHLY);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      expect((await makeDueTasks(today, client)).created).toHaveLength(1);
      await client.query('ROLLBACK');   // the server stopped before the run finished
    } finally {
      client.release();
    }
    expect(await routineTasks(r.id)).toHaveLength(0);
    await makeDueTasks(today);
    await makeDueTasks(today);   // and again after the restart
    expect(await routineTasks(r.id)).toHaveLength(1);
  });

  it('the database itself refuses a second task for the same routine and due date', async () => {
    const r = await createRoutine(MONTHLY);
    await makeDueTasks(today);
    await expect(pool.query(
      `INSERT INTO workspace_tasks (title, routine_id, routine_due) VALUES ('copy', $1, $2)`, [r.id, today],
    )).rejects.toMatchObject({ code: '23505' });
  });

  it('editing the task\'s due date does not make the job create it again', async () => {
    const r = await createRoutine(MONTHLY);
    await makeDueTasks(today);
    const [task] = await routineTasks(r.id);
    await api('patch', `/workspace/tasks/${task.id}`).send({ due_date: addDays(today, 3) }).expect(200);
    await makeDueTasks(today);
    expect(await routineTasks(r.id)).toHaveLength(1);
  });

  it('paused routines create nothing', async () => {
    const r = await createRoutine({ ...MONTHLY, active: false });
    expect(await makeDueTasks(today)).toEqual({ checked: 0, due: 0, created: [] });
    expect(await routineTasks(r.id)).toHaveLength(0);
  });

  it('makes nothing before the due date, less the lead days', async () => {
    const r = await createRoutine({ ...MONTHLY, next_due: addDays(today, 7), lead_days: 6 });
    expect((await makeDueTasks(today)).created).toHaveLength(0);
    expect((await makeDueTasks(addDays(today, 1))).created).toHaveLength(1);   // 6 days early
    expect(await routineTasks(r.id)).toEqual([expect.objectContaining({ due_date: addDays(today, 7) })]);
  });

  it('an overdue routine gets its task too, due on its own date', async () => {
    const r = await createRoutine({ ...MONTHLY, next_due: addDays(today, -3) });
    await makeDueTasks(today);
    const [task] = await routineTasks(r.id);
    expect(task.due_date).toBe(addDays(today, -3));
  });

  it('records each run for the Stats page and audits each task by title', async () => {
    await createRoutine({ ...MONTHLY, details: 'private words' });
    await runRoutinesJob({ trigger: 'boot' });
    const { rows } = await pool.query('SELECT value FROM app_settings WHERE key = $1', [ROUTINES_LAST_RUN_KEY]);
    expect(JSON.parse(rows[0].value)).toMatchObject({ result: 'ok', trigger: 'boot', checked: 1, due: 1, created: 1 });
    const audit = (await auditRows()).find((a) => a.action === 'workspace.routine.task');
    expect(audit).toMatchObject({ entity_type: 'task', detail: { actor: 'routines-job', title: 'Server updates' } });
    expect(JSON.stringify(await auditRows())).not.toMatch(/private/);
  });
});

describe('Run now', () => {
  it('makes the task straight away, whatever the lead days, and only once', async () => {
    const r = await createRoutine({ ...MONTHLY, next_due: '2090-01-31' });
    const first = await api('post', `/workspace/routines/${r.id}/run-now`);
    expect(first.status).toBe(201);
    expect(first.body.created).toBe(true);
    expect(first.body.task).toMatchObject({ title: 'Server updates', due_date: '2090-01-31', routine_id: r.id });
    expect(first.body.routine.open_task_id).toBe(first.body.task.id);
    const again = await api('post', `/workspace/routines/${r.id}/run-now`);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ created: false, task: { id: first.body.task.id } });
    expect(await routineTasks(r.id)).toHaveLength(1);
    expect((await auditRows()).filter((a) => a.action === 'workspace.routine.run')).toHaveLength(1);
  });

  it('works for a paused routine (it was asked for)', async () => {
    const r = await createRoutine({ ...MONTHLY, active: false });
    expect((await api('post', `/workspace/routines/${r.id}/run-now`)).status).toBe(201);
  });

  it('404s for a routine that does not exist', async () => {
    expect(await makeTaskNow('11111111-2222-4333-8444-555555555555')).toBeNull();
  });
});

describe('ticking the task moves next_due on', () => {
  async function runAndTick(body) {
    const r = await createRoutine({ ...MONTHLY, ...body });
    const { task } = (await api('post', `/workspace/routines/${r.id}/run-now`).expect(201)).body;
    await tick(task.id);
    return { routine: await getRoutine(r.id), task };
  }

  it.each([
    ['day', 1, '2090-01-01', '2090-01-02'],
    ['day', 60, '2090-01-01', '2090-03-02'],
    ['week', 1, '2090-12-28', '2091-01-04'],
    ['week', 2, '2090-01-01', '2090-01-15'],
    ['month', 1, '2090-01-15', '2090-02-15'],
    ['month', 1, '2090-01-31', '2090-02-28'],   // month end
    ['month', 1, '2092-01-31', '2092-02-29'],   // leap year
    ['month', 3, '2090-11-30', '2091-02-28'],
  ])('every %i %s(s): %s → %s', async (unit, count, from, to) => {
    const { routine } = await runAndTick({ interval_unit: unit, interval_count: count, next_due: from });
    expect(routine.next_due).toBe(to);
    expect(routine.last_done_at).not.toBeNull();
    expect(routine.open_task_id).toBeNull();
  });

  it('counts from the due date, skipping due dates already gone by', async () => {
    const { routine } = await runAndTick({ interval_unit: 'day', interval_count: 1, next_due: addDays(today, -5) });
    expect(routine.next_due).toBe(addDays(today, 1));
  });

  it('reopening and ticking again does not move it twice', async () => {
    const { routine, task } = await runAndTick({ next_due: '2090-01-31' });
    await tick(task.id, false);
    await tick(task.id, true);
    expect((await getRoutine(routine.id)).next_due).toBe('2090-02-28');
  });

  it('then the job makes the next task when that comes due', async () => {
    const { routine } = await runAndTick({ interval_unit: 'week', interval_count: 1, next_due: today });
    expect(routine.next_due).toBe(addDays(today, 7));
    expect((await makeDueTasks(today)).created).toHaveLength(0);
    expect((await makeDueTasks(addDays(today, 7))).created).toHaveLength(1);
    expect(await routineTasks(routine.id)).toHaveLength(2);
  });

  it('editing or ticking an ordinary task changes no routine', async () => {
    const r = await createRoutine({ ...MONTHLY, next_due: '2090-01-31' });
    const task = await createTask({ title: 'ordinary' });
    await tick(task.id);
    expect((await getRoutine(r.id)).next_due).toBe('2090-01-31');
  });
});

describe('deleting', () => {
  it('deletes the routine and its tag links; its tasks stay, unlinked', async () => {
    const r = await createRoutine({ ...MONTHLY, tags: ['server'] });
    await makeDueTasks(today);
    await api('delete', `/workspace/routines/${r.id}`).expect(200, { deleted: true });
    await api('get', `/workspace/routines/${r.id}`).expect(404);
    const { rows } = await pool.query('SELECT routine_id, title FROM workspace_tasks');
    expect(rows).toEqual([{ routine_id: null, title: 'Server updates' }]);
    const links = await pool.query(`SELECT count(*)::int AS n FROM workspace_item_tags WHERE item_type = 'routine'`);
    expect(links.rows[0].n).toBe(0);
    expect((await auditRows()).at(-1)).toMatchObject({ action: 'workspace.routine.delete', detail: { title: 'Server updates' } });
  });
});

describe('summary', () => {
  it('counts active and paused routines', async () => {
    await createRoutine(MONTHLY);
    await createRoutine({ ...MONTHLY, title: 'b', active: false });
    expect((await api('get', '/workspace/summary')).body.routines).toEqual({ active: 1, paused: 1 });
  });
});
