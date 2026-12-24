/**
 * pg-boss 12 on real PostgreSQL (#640). pg-boss 11+ can't migrate the v10
 * schema (pgboss, version 24) that dev and prod have, and v10 can't run on a
 * newer one, so utils/boss.js runs pg-boss 12 in its own schema (pgboss_v12),
 * leaves pgboss as it was for a rollback, and copies unfinished jobs over.
 * The v10 schema here is pg-boss 10.4.2's own SQL (fixtures/).
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { readFile } from 'fs/promises';
import { pool } from '../../db/pool.js';
import { initBoss, readSchemaVersion } from '../../utils/boss.js';
import { MEDIA_JOB_NAME } from '../../utils/constants.js';

const V10_SCHEMA = new URL('./fixtures/pgboss-v10-schema.sql', import.meta.url);
const ID = (n) => `00000000-0000-4000-8000-00000000000${n}`;

let boss = null;

async function dropBossSchemas() {
  await pool.query('DROP SCHEMA IF EXISTS pgboss_v12 CASCADE');
  await pool.query('DROP SCHEMA IF EXISTS pgboss CASCADE');
}

// A v10 install with the media queue and jobs in each state, as the v10 app leaves them
async function installV10WithJobs() {
  await pool.query(await readFile(V10_SCHEMA, 'utf8'));
  await pool.query(`SELECT pgboss.create_queue($1, '{"policy":"standard"}')`, [MEDIA_JOB_NAME]);
  const jobs = [[1, 'created'], [2, 'retry'], [3, 'active'], [4, 'completed'], [5, 'failed']];
  for (const [n, state] of jobs) {
    await pool.query(
      `INSERT INTO pgboss.job (id, name, data, state, retry_limit, retry_delay, retry_backoff)
       VALUES ($1, $2, $3, $4, 3, 0, true)`,
      [ID(n), MEDIA_JOB_NAME, { filePath: `/app/uploads/original/v10-${n}.jpg`, mimeType: 'image/jpeg' }, state]);
  }
}

const newJobs = async () => (await pool.query(
  'SELECT id, data, state, retry_limit, retry_backoff FROM pgboss_v12.job WHERE name = $1 ORDER BY id',
  [MEDIA_JOB_NAME])).rows;

const legacyStates = async () => (await pool.query(
  'SELECT id, state::text FROM pgboss.job ORDER BY id')).rows.map(r => [r.id, r.state]);

async function start() {
  boss = await initBoss();
  return boss;
}

async function stop() {
  if (boss) await boss.stop({ graceful: false });
  boss = null;
}

beforeEach(dropBossSchemas);
afterEach(stop);
afterAll(async () => {
  await dropBossSchemas();
  await pool.end();
});

describe('pg-boss 12 on a fresh database', () => {
  it('creates its schema and sends and works a media job', async () => {
    await start();
    expect(await readSchemaVersion(pool)).toBeGreaterThanOrEqual(49);

    await boss.createQueue(MEDIA_JOB_NAME);
    // The options upload.js and travel.js send with
    const id = await boss.send(MEDIA_JOB_NAME, { filePath: '/x/a.jpg', mimeType: 'image/jpeg' },
      { retryLimit: 3, retryDelay: 0, retryBackoff: true });
    expect(id).toEqual(expect.any(String));

    const received = new Promise((resolve) => {
      boss.work(MEDIA_JOB_NAME, { batchSize: 1, pollingIntervalSeconds: 0.5 }, async (jobs) => resolve(jobs));
    });
    const jobs = await received;
    expect(Array.isArray(jobs)).toBe(true);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ id, data: { filePath: '/x/a.jpg', mimeType: 'image/jpeg' } });
  });

  it('is up to date on a second start', async () => {
    await start();
    await stop();
    const version = await readSchemaVersion(pool);
    await start();
    expect(await readSchemaVersion(pool)).toBe(version);
  });
});

describe('upgrading from a pg-boss v10 schema', () => {
  it('pg-boss 12 by itself refuses the v10 schema (why it gets its own)', async () => {
    await installV10WithJobs();
    const { PgBoss } = await import('pg-boss');
    const raw = new PgBoss({
      host: process.env.DB_HOST, port: parseInt(process.env.DB_PORT || '5432'),
      database: process.env.DB_NAME, user: process.env.DB_USER, password: process.env.DB_PASSWORD,
      schema: 'pgboss',
    });
    raw.on('error', () => {});
    await expect(raw.start()).rejects.toThrow(/Cannot migrate pg-boss schema from version 24/);
    await raw.stop({ graceful: false }).catch(() => {});
  });

  it('creates pgboss_v12 and leaves the v10 schema as it was, for a rollback', async () => {
    await installV10WithJobs();
    const v10Tables = async () => (await pool.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'pgboss' ORDER BY 1`)).rows;
    const tablesBefore = await v10Tables();
    await start();

    expect(await readSchemaVersion(pool)).toBeGreaterThanOrEqual(49);
    expect(await readSchemaVersion(pool, 'pgboss')).toBe(24);
    expect(await v10Tables()).toEqual(tablesBefore);
    // v10 can still queue in its schema after the upgrade (what a rollback does)
    await pool.query(`INSERT INTO pgboss.job (name, data) VALUES ($1, '{}')`, [MEDIA_JOB_NAME]);
  });

  it('carries queued, retrying and interrupted jobs over with their ids, and leaves finished ones', async () => {
    await installV10WithJobs();
    await start();

    const jobs = await newJobs();
    expect(jobs.map(j => j.id)).toEqual([ID(1), ID(2), ID(3)]);
    for (const job of jobs) {
      expect(job).toMatchObject({ state: 'created', retry_limit: 3, retry_backoff: true });
    }
    expect(jobs[0].data).toEqual({ filePath: '/app/uploads/original/v10-1.jpg', mimeType: 'image/jpeg' });

    expect(await legacyStates()).toEqual([
      [ID(1), 'cancelled'], [ID(2), 'cancelled'], [ID(3), 'cancelled'],
      [ID(4), 'completed'], [ID(5), 'failed'],
    ]);
  });

  it('a job queued under v10 is processed by the v12 worker', async () => {
    await installV10WithJobs();
    await start();

    const seen = [];
    const done = new Promise((resolve) => {
      boss.work(MEDIA_JOB_NAME, { batchSize: 1, pollingIntervalSeconds: 0.5 }, async ([job]) => {
        seen.push(job.id);
        if (seen.length === 3) resolve();
      });
    });
    await done;
    expect(seen.sort()).toEqual([ID(1), ID(2), ID(3)]);
  });

  it('a restart after the hand-over changes nothing and copies nothing twice', async () => {
    await installV10WithJobs();
    await start();
    await stop();
    await start();

    expect((await newJobs()).map(j => j.id)).toEqual([ID(1), ID(2), ID(3)]);
    expect(await readSchemaVersion(pool, 'pgboss')).toBe(24);
  });

  it('after a rollback to v10 and back, copies the jobs v10 queued meanwhile', async () => {
    await installV10WithJobs();
    await start();
    await stop();
    // The v10 build, rolled back to, queues another upload in its own schema
    await pool.query(
      `INSERT INTO pgboss.job (id, name, data, retry_limit, retry_delay, retry_backoff)
       VALUES ($1, $2, '{"filePath":"/app/uploads/original/v10-6.jpg","mimeType":"image/jpeg"}', 3, 0, true)`,
      [ID(6), MEDIA_JOB_NAME]);
    await start();

    expect((await newJobs()).map(j => j.id)).toEqual([ID(1), ID(2), ID(3), ID(6)]);
  });

  it('a job already copied before a crash is not queued twice', async () => {
    await installV10WithJobs();
    await start();
    // As if the crash came between sending a job and marking it cancelled
    await pool.query(`UPDATE pgboss.job SET state = 'created' WHERE id = $1`, [ID(1)]);
    await stop();
    await start();

    expect((await newJobs()).map(j => j.id)).toEqual([ID(1), ID(2), ID(3)]);
    expect((await legacyStates())[0]).toEqual([ID(1), 'cancelled']);
  });
});
