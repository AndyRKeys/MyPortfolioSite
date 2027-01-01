/**
 * Workspace tables on real PostgreSQL (#548).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFile } from 'fs/promises';
import { pool } from '../../db/pool.js';
import { runMigrations } from '../../db/migrate.js';

const sqlFile = (path) => readFile(new URL(`../../db/${path}`, import.meta.url), 'utf8');

afterAll(() => pool.end());

describe('Workspace tables', () => {
  beforeAll(async () => {
    await pool.query('DROP TABLE IF EXISTS workspace_item_tags, workspace_tags, workspace_tasks, workspace_notes, workspace_snippets, workspace_bookmarks, workspace_routines CASCADE');
  });

  it('applies schema.sql and all migrations twice without error', async () => {
    const schema = await sqlFile('schema.sql');
    await pool.query(schema);
    await runMigrations(pool);
    await pool.query(schema);
    await pool.query(await sqlFile('migrations/004_workspace_tasks.sql'));
    await pool.query(await sqlFile('migrations/005_workspace_notes.sql'));
    await pool.query(await sqlFile('migrations/006_sample_data_flag.sql'));
    await pool.query(await sqlFile('migrations/007_workspace_snippets_bookmarks.sql'));
    await pool.query(await sqlFile('migrations/008_workspace_routines.sql'));
    await pool.query(await sqlFile('migrations/009_push_subscriptions.sql'));
    await pool.query(await sqlFile('migrations/009_push_subscriptions.sql'));   // #549: re-runnable
    await pool.query(await sqlFile('migrations/010_push_reminders.sql'));
    await pool.query(await sqlFile('migrations/010_push_reminders.sql'));      // #549 part 3: re-runnable
    await pool.query(await sqlFile('migrations/011_trips.sql'));
    await pool.query(await sqlFile('migrations/011_trips.sql'));               // #731: re-runnable
    await pool.query(await sqlFile('migrations/012_trips_sample.sql'));
    await pool.query(await sqlFile('migrations/012_trips_sample.sql'));        // #731 sample data: re-runnable
    await pool.query(await sqlFile('migrations/013_trips_mail_reread.sql'));
    await pool.query(await sqlFile('migrations/013_trips_mail_reread.sql'));   // #731 Read again: re-runnable
    await pool.query(await sqlFile('migrations/014_trips_review_flags.sql'));
    await pool.query(await sqlFile('migrations/014_trips_review_flags.sql'));  // #731 review flags: re-runnable
    await pool.query(await sqlFile('migrations/015_trips_mail_web_link.sql'));
    await pool.query(await sqlFile('migrations/015_trips_mail_web_link.sql')); // #731 email links: re-runnable
    await pool.query(await sqlFile('migrations/016_trip_segments.sql'));
    await pool.query(await sqlFile('migrations/016_trip_segments.sql'));       // #768 trip segments: re-runnable
    await pool.query(schema);
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM workspace_tasks');
    expect(rows[0].n).toBe(0);
  });

  it('creates the same tables from the migration alone as from schema.sql', async () => {
    const columns = async () => (await pool.query(
      `SELECT table_name, column_name, data_type, column_default, is_nullable
       FROM information_schema.columns WHERE table_name LIKE 'workspace%' ORDER BY 1, 2`,
    )).rows;
    const fromSchema = await columns();
    await pool.query('DROP TABLE workspace_item_tags, workspace_tags, workspace_tasks, workspace_notes, workspace_snippets, workspace_bookmarks, workspace_routines CASCADE');
    await pool.query(await sqlFile('migrations/004_workspace_tasks.sql'));
    await pool.query(await sqlFile('migrations/005_workspace_notes.sql'));
    await pool.query(await sqlFile('migrations/006_sample_data_flag.sql'));
    await pool.query(await sqlFile('migrations/007_workspace_snippets_bookmarks.sql'));
    await pool.query(await sqlFile('migrations/008_workspace_routines.sql'));
    await pool.query(await sqlFile('migrations/010_push_reminders.sql'));
    expect(fromSchema.length).toBeGreaterThan(0);
    expect(await columns()).toEqual(fromSchema);
  });

  it('creates the snippet and bookmark tables', async () => {
    const { rows } = await pool.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_name IN ('workspace_snippets', 'workspace_bookmarks') ORDER BY 1`,
    );
    expect(rows.map((r) => r.table_name)).toEqual(['workspace_bookmarks', 'workspace_snippets']);
  });

  it('creates the routines table and the one-task-per-due-date index (#552)', async () => {
    const { rows } = await pool.query(
      `SELECT indexdef FROM pg_indexes WHERE indexname = 'workspace_tasks_routine_due'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].indexdef).toMatch(/UNIQUE INDEX .* \(routine_id, routine_due\)/);
    await pool.query(await sqlFile('migrations/008_workspace_routines.sql'));   // and again: re-runnable
  });

  it('rejects a priority outside low, normal, high', async () => {
    await expect(pool.query(`INSERT INTO workspace_tasks (title, priority) VALUES ('x', 'urgent')`))
      .rejects.toMatchObject({ code: '23514' });
  });

  it('treats Server and server as the same tag', async () => {
    await pool.query(`INSERT INTO workspace_tags (name) VALUES ('Server')`);
    await expect(pool.query(`INSERT INTO workspace_tags (name) VALUES ('server')`))
      .rejects.toMatchObject({ code: '23505' });
  });

  it('deleting a tag deletes its links', async () => {
    await pool.query(`INSERT INTO workspace_item_tags (tag_id, item_type, item_id)
                      SELECT id, 'task', gen_random_uuid() FROM workspace_tags WHERE name = 'Server'`);
    await pool.query(`DELETE FROM workspace_tags WHERE name = 'Server'`);
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM workspace_item_tags');
    expect(rows[0].n).toBe(0);
  });
});
