/**
 * Workspace tasks API on real PostgreSQL (#548).
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { api, pool, resetWorkspace, createTask, addDays, auditRows } from './helpers.js';
import { findDueTasks } from '../../routes/workspace/tasks.js';
import { ukDate } from '../../utils/ukDate.js';

const today = ukDate();
const titles = (res) => res.body.map((t) => t.title);

beforeEach(resetWorkspace);
afterAll(() => pool.end());

describe('reminder time (#549)', () => {
  it('saves and returns a reminder time', async () => {
    const t = await createTask({ title: 'Call the bank', due_date: '2027-01-04', reminder_time: '09:15' });
    expect(t.reminder_time).toBe('09:15');
    expect((await api('get', `/workspace/tasks/${t.id}`).expect(200)).body.reminder_time).toBe('09:15');
  });

  it('PATCH changes or clears it and leaves the other fields alone', async () => {
    const t = await createTask({ title: 'Call the bank', due_date: '2027-01-04', reminder_time: '09:15' });
    const later = (await api('patch', `/workspace/tasks/${t.id}`).send({ reminder_time: '16:00' }).expect(200)).body;
    expect(later).toMatchObject({ reminder_time: '16:00', title: 'Call the bank', due_date: '2027-01-04' });
    const cleared = (await api('patch', `/workspace/tasks/${t.id}`).send({ reminder_time: null }).expect(200)).body;
    expect(cleared).toMatchObject({ reminder_time: null, title: 'Call the bank', due_date: '2027-01-04' });
    const untouched = (await api('patch', `/workspace/tasks/${t.id}`).send({ reminder_time: '10:00' }).expect(200)).body;
    expect((await api('patch', `/workspace/tasks/${t.id}`).send({ title: 'Ring the bank' }).expect(200)).body.reminder_time).toBe(untouched.reminder_time);
  });

  it('a task without a due date can keep a reminder time (never sent, R7)', async () => {
    expect((await createTask({ title: 'Someday', reminder_time: '08:00' })).reminder_time).toBe('08:00');
  });

  it('a new task has no reminder time unless one is given', async () => {
    expect((await createTask({ title: 'x' })).reminder_time).toBeNull();
  });
});

describe('creating', () => {
  it('creates a task with tags and returns it', async () => {
    const res = await api('post', '/workspace/tasks')
      .send({ title: '  Renew cert ', details: 'see docs', priority: 'high', due_date: '2027-06-30', tags: ['site', 'server'] });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      title: 'Renew cert', details: 'see docs', priority: 'high', due_date: '2027-06-30',
      done: false, completed_at: null, due_state: 'later', days_overdue: 0,
    });
    expect(res.body.tags.map((t) => t.name)).toEqual(['server', 'site']);
    expect((await api('get', `/workspace/tasks/${res.body.id}`)).body).toEqual(res.body);
  });

  it('needs only a title', async () => {
    expect(await createTask({ title: 'x' })).toMatchObject({
      details: null, priority: 'normal', due_date: null, due_state: 'none', days_overdue: 0, tags: [],
    });
  });

  it('reuses tags regardless of case and spacing', async () => {
    const first = await createTask({ title: 'a', tags: ['Server', 'server ', ''] });
    const second = await createTask({ title: 'b', tags: ['SERVER'] });
    expect(first.tags.map((t) => t.name)).toEqual(['Server']);
    expect(second.tags).toEqual(first.tags);
  });

  it('rolls back the task when saving tags fails', async () => {
    await pool.query(`CREATE FUNCTION fail_tag() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no'; END $$;
                      CREATE TRIGGER fail_tag BEFORE INSERT ON workspace_item_tags FOR EACH ROW EXECUTE FUNCTION fail_tag()`);
    try {
      expect((await api('post', '/workspace/tasks').send({ title: 'x', tags: ['a'] })).status).toBe(500);
    } finally {
      await pool.query('DROP FUNCTION fail_tag CASCADE');
    }
    expect((await pool.query('SELECT count(*)::int AS n FROM workspace_tasks')).rows[0].n).toBe(0);
  });

  it('records the title but never the details in the audit log', async () => {
    const task = await createTask({ title: 'Renew cert', details: 'private words' });
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'workspace.task.create', entity_type: 'task', entity_id: task.id });
    expect(rows[0].detail.title).toBe('Renew cert');
    expect(JSON.stringify(rows)).not.toContain('private words');
  });
});

describe('listing', () => {
  it('orders by due date, then priority, with undated last', async () => {
    await createTask({ title: 'undated high', priority: 'high' });
    await createTask({ title: 'later', due_date: addDays(today, 5) });
    await createTask({ title: 'today low', priority: 'low', due_date: today });
    await createTask({ title: 'today normal', due_date: today });
    await createTask({ title: 'today high', priority: 'high', due_date: today });
    await createTask({ title: '1 late high', priority: 'high', due_date: addDays(today, -1) });
    await createTask({ title: '2 late', due_date: addDays(today, -2) });
    await createTask({ title: 'undated high, newer', priority: 'high' });
    expect(titles(await api('get', '/workspace/tasks'))).toEqual([
      '2 late', '1 late high', 'today high', 'today normal', 'today low', 'later', 'undated high', 'undated high, newer',
    ]);
  });

  it('reports due_state and days_overdue', async () => {
    expect(await createTask({ title: 'a', due_date: addDays(today, -2) })).toMatchObject({ due_state: 'overdue', days_overdue: 2 });
    expect(await createTask({ title: 'b', due_date: today })).toMatchObject({ due_state: 'today', days_overdue: 0 });
    expect(await createTask({ title: 'c', due_date: addDays(today, 1) })).toMatchObject({ due_state: 'later', days_overdue: 0 });
  });

  it('due=now returns only open tasks that are overdue or due today', async () => {
    await createTask({ title: 'late', due_date: addDays(today, -1) });
    await createTask({ title: 'today', due_date: today });
    await createTask({ title: 'tomorrow', due_date: addDays(today, 1) });
    await createTask({ title: 'undated' });
    const done = await createTask({ title: 'done late', due_date: addDays(today, -1) });
    await pool.query('UPDATE workspace_tasks SET done = true, completed_at = now() WHERE id = $1', [done.id]);
    expect(titles(await api('get', '/workspace/tasks?due=now'))).toEqual(['late', 'today']);
    expect((await findDueTasks(today)).map((t) => t.title)).toEqual(['late', 'today']);
  });

  it('done lists the most recently completed first, at most 200, never as overdue', async () => {
    await pool.query(`INSERT INTO workspace_tasks (title, done, completed_at, due_date)
                      SELECT 'done ' || n, true, now() - n * interval '1 minute', '2026-01-01' FROM generate_series(1, 205) n`);
    await createTask({ title: 'open' });
    const res = await api('get', '/workspace/tasks?status=done');
    expect(res.body).toHaveLength(200);
    expect(res.body[0]).toMatchObject({ title: 'done 1', due_state: 'none', days_overdue: 0 });
    const all = await api('get', '/workspace/tasks?status=all');
    expect(all.body).toHaveLength(201);
    expect(titles(all).slice(0, 2)).toEqual(['open', 'done 1']);
  });

  it('filters by tag and still returns all of each task\'s tags', async () => {
    const both = await createTask({ title: 'both', tags: ['site', 'server'] });
    await createTask({ title: 'other', tags: ['site'] });
    const server = both.tags.find((t) => t.name === 'server');
    const res = await api('get', `/workspace/tasks?tag=${server.id}`);
    expect(titles(res)).toEqual(['both']);
    expect(res.body[0].tags.map((t) => t.name)).toEqual(['server', 'site']);
  });
});

describe('changing', () => {
  const patch = async (id, body) => (await api('patch', `/workspace/tasks/${id}`).send(body).expect(200)).body;
  const full = { title: 'a', details: 'secret words', priority: 'high', due_date: '2027-01-08', tags: ['server'] };

  it('changes only the fields sent', async () => {
    const task = await createTask(full);
    const changed = await patch(task.id, { title: 'b' });
    expect(changed).toEqual({ ...task, title: 'b', updated_at: changed.updated_at });
    expect(Date.parse(changed.updated_at)).toBeGreaterThan(Date.parse(task.updated_at));
  });

  it('null clears the due date and details', async () => {
    const task = await createTask(full);
    expect(await patch(task.id, { due_date: null, details: null }))
      .toMatchObject({ title: 'a', due_date: null, details: null, due_state: 'none' });
  });

  it('sets completed_at when done and clears it when reopened', async () => {
    const task = await createTask(full);
    const done = await patch(task.id, { done: true });
    expect(done).toMatchObject({ done: true, due_state: 'none' });
    expect(done.completed_at).toBeTruthy();
    expect((await patch(task.id, { done: true })).completed_at).toBe(done.completed_at);
    expect(await patch(task.id, { done: false })).toMatchObject({ done: false, completed_at: null });
  });

  it('replaces the tags, removes them all, or leaves them alone', async () => {
    const task = await createTask(full);
    expect((await patch(task.id, { tags: ['site', 'home'] })).tags.map((t) => t.name)).toEqual(['home', 'site']);
    expect((await patch(task.id, { title: 'b' })).tags).toHaveLength(2);
    expect((await patch(task.id, { tags: [] })).tags).toEqual([]);
  });

  it('records what happened in the audit log, without the details', async () => {
    const task = await createTask(full);
    const actionsFor = async (body) => {
      await pool.query('TRUNCATE audit_log');
      await patch(task.id, body);
      const rows = await auditRows();
      expect(JSON.stringify(rows)).not.toContain('secret words');
      return rows.map((r) => r.action.replace('workspace.task.', '')).sort();
    };
    expect(await actionsFor({ title: 'b' })).toEqual(['update']);
    expect(await actionsFor({ done: true })).toEqual(['complete']);
    expect(await actionsFor({ done: true })).toEqual([]);
    expect(await actionsFor({ done: false, title: 'c' })).toEqual(['reopen', 'update']);
  });
});

describe('deleting', () => {
  it('removes the task and its tag links, keeps the tags, and records the title', async () => {
    const task = await createTask({ title: 'gone', tags: ['server'] });
    const res = await api('delete', `/workspace/tasks/${task.id}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ deleted: true });
    expect((await api('get', `/workspace/tasks/${task.id}`)).status).toBe(404);
    const { rows } = await pool.query(`SELECT (SELECT count(*)::int FROM workspace_item_tags) AS links,
                                              (SELECT count(*)::int FROM workspace_tags) AS tags`);
    expect(rows[0]).toEqual({ links: 0, tags: 1 });
    expect((await auditRows()).at(-1)).toMatchObject({ action: 'workspace.task.delete', entity_id: task.id, detail: { title: 'gone' } });
  });
});
