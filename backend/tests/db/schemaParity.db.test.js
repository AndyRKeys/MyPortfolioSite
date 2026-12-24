/**
 * schema.sql and db/migrations/ must describe the same columns (#638).
 *
 * Migration 002's media columns were never copied into schema.sql, so a
 * database built from schema.sql alone had no full_url / thumb_url /
 * media_status and the travel routes returned 500. This builds one database
 * from each source, side by side in two PostgreSQL schemas, and compares
 * information_schema, so a migration whose columns are missing from schema.sql
 * (or the other way round) fails here.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFile } from 'fs/promises';
import pg from 'pg';
import { pool } from '../../db/pool.js';
import { runMigrations } from '../../db/migrate.js';

const SCHEMA_ONLY = 'parity_schema_sql';
const MIGRATIONS  = 'parity_migrations';

// A pool whose connections create and find tables in one PostgreSQL schema
const poolFor = (schema) => new pg.Pool({
  host:     process.env.DB_HOST || 'localhost',
  port:     parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'portfolio_db',
  user:     process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD,
  options:  `-c search_path=${schema}`,
});

// schema_migrations is created by the migration runner, not by schema.sql
const columns = async (schema) => (await pool.query(
  `SELECT table_name, column_name, data_type, character_maximum_length,
          numeric_precision, numeric_scale, column_default, is_nullable, is_generated
   FROM information_schema.columns
   WHERE table_schema = $1 AND table_name <> 'schema_migrations'
   ORDER BY table_name, column_name`,
  [schema],
)).rows;

const dropSchemas = () => pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA_ONLY}, ${MIGRATIONS} CASCADE`);

let schemaPool;
let migrationsPool;

beforeAll(async () => {
  // Installed in public first, so neither schema's CREATE EXTENSION puts
  // pgcrypto inside itself (and DROP SCHEMA ... CASCADE never removes it)
  await pool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto SCHEMA public');
  await dropSchemas();
  await pool.query(`CREATE SCHEMA ${SCHEMA_ONLY}`);
  await pool.query(`CREATE SCHEMA ${MIGRATIONS}`);
  schemaPool     = poolFor(SCHEMA_ONLY);
  migrationsPool = poolFor(MIGRATIONS);
  await schemaPool.query(await readFile(new URL('../../db/schema.sql', import.meta.url), 'utf8'));
  await runMigrations(migrationsPool);
});

afterAll(async () => {
  await schemaPool?.end();
  await migrationsPool?.end();
  await dropSchemas();
  await pool.end();
});

describe('schema.sql vs migrations', () => {
  it('gives the same tables and columns', async () => {
    const fromSchema     = await columns(SCHEMA_ONLY);
    const fromMigrations = await columns(MIGRATIONS);
    expect(fromSchema.length).toBeGreaterThan(50);
    expect(fromSchema).toEqual(fromMigrations);
  });

  it('includes migration 002\'s media columns on posts and post_media', async () => {
    const media = (await columns(SCHEMA_ONLY))
      .filter((c) => ['full_url', 'thumb_url', 'media_status'].includes(c.column_name))
      .map((c) => `${c.table_name}.${c.column_name}:${c.data_type}`);
    expect(media).toEqual([
      'post_media.full_url:text', 'post_media.media_status:text', 'post_media.thumb_url:text',
      'posts.full_url:text', 'posts.media_status:text', 'posts.thumb_url:text',
    ]);
  });
});
