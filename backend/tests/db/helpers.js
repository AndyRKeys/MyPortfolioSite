import { readFile } from 'fs/promises';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { createApp } from '../../app.js';
import { pool } from '../../db/pool.js';

const app = createApp();
// No userId: audit_log.user_id must match a real user, and `sub` is recorded instead
const token = jwt.sign({ sub: 'db-test' }, process.env.JWT_SECRET, { expiresIn: '1h' });

export const api = (method, path) => request(app)[method](path).set('Authorization', `Bearer ${token}`);

export async function resetWorkspace() {
  await pool.query(await readFile(new URL('../../db/schema.sql', import.meta.url), 'utf8'));
  await pool.query('TRUNCATE workspace_tasks, workspace_notes, workspace_snippets, workspace_bookmarks, workspace_routines, workspace_tags, workspace_item_tags, audit_log CASCADE');
  // Trip bookings feed the morning summary (#731): none left over from another
  // file. DELETE, not TRUNCATE: next to free when the tables are empty
  await pool.query('DELETE FROM trip_segments; DELETE FROM trip_bookings; DELETE FROM trips');
}

export async function createTask(body) {
  const res = await api('post', '/workspace/tasks').send(body);
  if (res.status !== 201) throw new Error(`create failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

export async function createNote(body) {
  const res = await api('post', '/workspace/notes').send(body);
  if (res.status !== 201) throw new Error(`create failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

export async function createSnippet(body) {
  const res = await api('post', '/workspace/snippets').send(body);
  if (res.status !== 201) throw new Error(`create failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

export async function createBookmark(body) {
  const res = await api('post', '/workspace/bookmarks').send(body);
  if (res.status !== 201) throw new Error(`create failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

export async function createRoutine(body) {
  const res = await api('post', '/workspace/routines').send(body);
  if (res.status !== 201) throw new Error(`create failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

// YYYY-MM-DD, n days after `date`
export const addDays = (date, n) => new Date(Date.parse(date) + n * 86400000).toISOString().slice(0, 10);

export const auditRows = async () => (await pool.query(
  'SELECT action, entity_type, entity_id, detail FROM audit_log ORDER BY created_at, action')).rows;

export { pool };
