/**
 * Workspace tags and summary on real PostgreSQL (#548).
 */
import { it, expect, beforeEach, afterAll } from 'vitest';
import { api, pool, resetWorkspace, createTask, addDays, auditRows } from './helpers.js';
import { ukDate } from '../../utils/ukDate.js';

const today = ukDate();
const tagId = async (name) => (await api('get', '/workspace/tags')).body.find((t) => t.name === name)?.id;

beforeEach(resetWorkspace);
afterAll(() => pool.end());

it('lists tags by name with how many items use each', async () => {
  await createTask({ title: 'a', tags: ['site', 'Server'] });
  const b = await createTask({ title: 'b', tags: ['server', 'unused'] });
  await api('patch', `/workspace/tasks/${b.id}`).send({ tags: ['server'] });
  const res = await api('get', '/workspace/tags');
  expect(res.body.map(({ name, item_count }) => [name, item_count])).toEqual([['Server', 2], ['site', 1], ['unused', 0]]);
});

it('renames a tag everywhere, and records it', async () => {
  const task = await createTask({ title: 'a', tags: ['server'] });
  const id = await tagId('server');
  const res = await api('patch', `/workspace/tags/${id}`).send({ name: ' Servers ' });
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ id, name: 'Servers', item_count: 1 });
  expect((await api('get', `/workspace/tasks/${task.id}`)).body.tags).toEqual([{ id, name: 'Servers' }]);
  expect((await auditRows()).at(-1)).toMatchObject({ action: 'workspace.tag.rename', entity_type: 'tag', entity_id: id, detail: { title: 'server → Servers' } });
});

it('allows a change of case, but not another tag\'s name', async () => {
  await createTask({ title: 'a', tags: ['server', 'site'] });
  const id = await tagId('site');
  expect((await api('patch', `/workspace/tags/${id}`).send({ name: 'Site' })).status).toBe(200);
  const res = await api('patch', `/workspace/tags/${id}`).send({ name: 'SERVER' });
  expect(res.status).toBe(409);
  expect(res.body).toEqual({ error: 'A tag called "SERVER" already exists' });
});

it('deletes a tag and keeps the tasks', async () => {
  const task = await createTask({ title: 'a', tags: ['server'] });
  const id = await tagId('server');
  expect((await api('delete', `/workspace/tags/${id}`)).body).toEqual({ deleted: true });
  expect((await api('get', `/workspace/tasks/${task.id}`)).body).toMatchObject({ title: 'a', tags: [] });
  expect((await auditRows()).at(-1)).toMatchObject({ action: 'workspace.tag.delete', detail: { title: 'server' } });
});

it('counts open, overdue and due-today tasks', async () => {
  expect((await api('get', '/workspace/summary')).body).toEqual({ tasks: { open: 0, overdue: 0, due_today: 0 }, notes: { total: 0 }, snippets: { total: 0 }, bookmarks: { total: 0 }, routines: { active: 0, paused: 0 } });
  await createTask({ title: 'late', due_date: addDays(today, -1) });
  await createTask({ title: 'today', due_date: today });
  await createTask({ title: 'undated' });
  const done = await createTask({ title: 'done', due_date: addDays(today, -1) });
  await api('patch', `/workspace/tasks/${done.id}`).send({ done: true });
  expect((await api('get', '/workspace/summary')).body).toEqual({ tasks: { open: 3, overdue: 1, due_today: 1 }, notes: { total: 0 }, snippets: { total: 0 }, bookmarks: { total: 0 }, routines: { active: 0, paused: 0 } });
});
