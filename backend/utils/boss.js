import { PgBoss } from 'pg-boss';
import pgBossPackage from 'pg-boss/package.json' with { type: 'json' };
import { pool } from '../db/pool.js';
import { logger } from './logger.js';
import {
  BOSS_SCHEMA,
  BOSS_LEGACY_SCHEMA,
  BOSS_MIN_MIGRATABLE_SCHEMA,
} from './constants.js';

let boss = null;

export function getBoss() {
  return boss;
}

// ── Schema version ────────────────────────────────────────────────────────────

// pg-boss's own schema version (its `version` table), or null when it isn't installed.
export async function readSchemaVersion(db, schema = BOSS_SCHEMA) {
  const { rows: [{ table }] } = await db.query('SELECT to_regclass($1) AS table', [`${schema}.version`]);
  if (!table) return null;
  const { rows } = await db.query(`SELECT version FROM ${schema}.version`);
  return rows.length ? Number(rows[0].version) : null;
}

// ── v10 job hand-over (#640) ──────────────────────────────────────────────────

// The v10 schema, if there is one: pg-boss 11+ can't migrate it (v11 rebuilt the
// job tables and ships no migration from version 24; v12 refuses to start on
// it), so pg-boss 12 runs in its own schema and this one is left as it was.
export async function readLegacyVersion(db) {
  const version = await readSchemaVersion(db, BOSS_LEGACY_SCHEMA);
  return version !== null && version < BOSS_MIN_MIGRATABLE_SCHEMA ? version : null;
}

// Copy jobs the v10 schema never finished (queued, waiting to retry, or cut off
// mid-run by the deploy's shutdown) into the new queue, then mark them cancelled
// in the old schema so a later boot doesn't copy them again. The new job keeps
// the old id, so a crash between the two steps can't queue a job twice. Runs on
// every boot: after a rollback to a v10 build and back, it picks up the jobs
// that build queued.
export async function carryOverLegacyJobs(bossInstance, db) {
  if (await readLegacyVersion(db) === null) return { carried: 0, skipped: 0 };

  const { rows } = await db.query(
    `SELECT id, name, data, state, retry_limit, retry_delay, retry_backoff
       FROM ${BOSS_LEGACY_SCHEMA}.job
      WHERE state IN ('created', 'retry', 'active')
      ORDER BY created_on`);
  if (rows.length === 0) return { carried: 0, skipped: 0 };

  const queues = new Set();
  let carried = 0;
  let skipped = 0;
  for (const job of rows) {
    if (!queues.has(job.name)) {
      await bossInstance.createQueue(job.name);
      queues.add(job.name);
    }
    const newId = await bossInstance.send(job.name, job.data, {
      id:           job.id,
      retryLimit:   job.retry_limit,
      retryDelay:   job.retry_delay,
      retryBackoff: job.retry_backoff,
    });
    // null: a job with this id is already in the new queue (an earlier, interrupted run)
    if (newId) carried++; else skipped++;
    await db.query(
      `UPDATE ${BOSS_LEGACY_SCHEMA}.job SET state = 'cancelled', completed_on = now()
        WHERE name = $1 AND id = $2`, [job.name, job.id]);
    logger.info({ jobId: job.id, queue: job.name, legacyState: job.state, carried: Boolean(newId) },
      '[boss] legacy job carried over');
  }
  logger.warn({ carried, skipped, legacySchema: BOSS_LEGACY_SCHEMA },
    `[boss] carried ${carried} unfinished job(s) over from the v10 schema ${BOSS_LEGACY_SCHEMA} (${skipped} already present)`);
  return { carried, skipped };
}

// ── Start ─────────────────────────────────────────────────────────────────────

export async function initBoss({ db = pool } = {}) {
  const before = await readSchemaVersion(db);
  const legacy = await readLegacyVersion(db);
  logger.info({ pgBoss: pgBossPackage.version, node: process.version, schema: BOSS_SCHEMA, schemaVersion: before, legacyVersion: legacy },
    `[boss] starting pg-boss ${pgBossPackage.version} — schema ${BOSS_SCHEMA} v${before ?? 'none'}` +
    (legacy === null ? '' : `, v10 schema ${BOSS_LEGACY_SCHEMA} v${legacy} found (left as is; its unfinished jobs are copied over)`));

  boss = new PgBoss({
    host:     process.env.DB_HOST     || 'localhost',
    port:     parseInt(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME     || 'portfolio_db',
    user:     process.env.DB_USER     || 'postgres',
    password: process.env.DB_PASSWORD,
    schema:   BOSS_SCHEMA,
  });

  boss.on('error', (err) =>
    logger.error({ err: err.message }, '[boss] pg-boss error')
  );

  try {
    await boss.start();
  } catch (err) {
    logger.error({ err: err.message, schema: BOSS_SCHEMA, schemaVersion: before },
      '[boss] pg-boss start failed — schema create/migration did not complete');
    throw err;
  }

  const after = await readSchemaVersion(db);
  const outcome = before === null ? 'created' : before === after ? 'up to date' : 'migrated';
  logger.info({ pgBoss: pgBossPackage.version, schema: BOSS_SCHEMA, from: before, to: after, outcome },
    `[boss] pg-boss started — schema ${BOSS_SCHEMA} ${outcome}` +
    (outcome === 'migrated' ? ` v${before} → v${after}` : ` at v${after}`));

  try {
    await carryOverLegacyJobs(boss, db);
  } catch (err) {
    // The new queue works without them; the old jobs stay in the v10 schema
    // and are tried again on the next boot.
    logger.error({ err: err.message, legacySchema: BOSS_LEGACY_SCHEMA },
      '[boss] carrying v10 jobs over failed — they stay in the v10 schema and are retried next boot');
  }

  return boss;
}
