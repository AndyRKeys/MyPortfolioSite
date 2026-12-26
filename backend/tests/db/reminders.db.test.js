/**
 * Push reminders on real PostgreSQL (#549, part 3).
 *
 * - Migration 010: reminder_time on tasks and routines, and notification_sends,
 *   whose unique (kind, item_id, for_date) key makes each send happen once.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { readFile } from 'fs/promises';
import { pool, resetWorkspace } from './helpers.js';

const sqlFile = (path) => readFile(new URL(`../../db/${path}`, import.meta.url), 'utf8');
const TASK_ID = '11111111-2222-4333-8444-555555555555';

beforeEach(async () => {
  await resetWorkspace();
  await pool.query('TRUNCATE notification_sends');
});

afterAll(async () => {
  await pool.end();
});

describe('schema', () => {
  it('010 is re-runnable', async () => {
    const sql = await sqlFile('migrations/010_push_reminders.sql');
    await pool.query(sql);
    await pool.query(sql);
  });

  it('reminder_time is a nullable TIME on tasks and routines', async () => {
    const { rows } = await pool.query(
      `SELECT table_name, data_type, is_nullable FROM information_schema.columns
       WHERE column_name = 'reminder_time' AND table_name IN ('workspace_tasks', 'workspace_routines') ORDER BY 1`,
    );
    expect(rows).toEqual([
      { table_name: 'workspace_routines', data_type: 'time without time zone', is_nullable: 'YES' },
      { table_name: 'workspace_tasks', data_type: 'time without time zone', is_nullable: 'YES' },
    ]);
  });

  it('one row per (kind, item, day), also when item_id is null', async () => {
    const add = (kind, item, day) => pool.query(
      `INSERT INTO notification_sends (kind, item_id, for_date, state) VALUES ($1, $2, $3, 'claimed')`, [kind, item, day]);
    await add('morning-summary', null, '2027-01-04');
    await expect(add('morning-summary', null, '2027-01-04')).rejects.toMatchObject({ code: '23505' });
    await add('task-reminder', TASK_ID, '2027-01-04');
    await expect(add('task-reminder', TASK_ID, '2027-01-04')).rejects.toMatchObject({ code: '23505' });
    await add('task-reminder', TASK_ID, '2027-01-05');
    await add('task-overdue', TASK_ID, '2027-01-04');
  });

  it('kind and state are checked', async () => {
    await expect(pool.query(`INSERT INTO notification_sends (kind, for_date, state) VALUES ('other', '2027-01-04', 'claimed')`))
      .rejects.toMatchObject({ code: '23514' });
    await expect(pool.query(`INSERT INTO notification_sends (kind, for_date, state) VALUES ('morning-summary', '2027-01-04', 'done')`))
      .rejects.toMatchObject({ code: '23514' });
  });
});
