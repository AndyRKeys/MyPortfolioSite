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
