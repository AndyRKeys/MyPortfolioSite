/**
 * utils/boss.js (#640): pg-boss 12 start-up in its own schema (pgboss_v12),
 * the [boss] log lines, and copying unfinished jobs over from the pg-boss v10
 * schema (pgboss), which v11+ can't migrate in place.
 * pg-boss and the database are faked here; tests/db/boss.db.test.js runs the
 * same code on real PostgreSQL with the real pg-boss.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const fake = vi.hoisted(() => ({ instances: [], startError: null, sendResult: (id) => id }));

vi.mock('pg-boss', () => ({
  PgBoss: class {
    constructor(config) {
      this.config      = config;
      this.on          = vi.fn();
      this.start       = vi.fn(async () => {
        if (fake.startError) throw fake.startError;
        fake.onStart?.();
        return this;
      });
      this.createQueue = vi.fn().mockResolvedValue();
      this.send        = vi.fn(async (_name, _data, opts) => fake.sendResult(opts.id));
      fake.instances.push(this);
    }
  },
}));

vi.mock('../../db/pool.js', () => ({ pool: { query: vi.fn() } }));

vi.mock('../../utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

const { initBoss, getBoss, readSchemaVersion, readLegacyVersion, carryOverLegacyJobs } =
  await import('../../utils/boss.js');
const { logger } = await import('../../utils/logger.js');

// A fake database holding pg-boss schema versions (pgboss_v12: pg-boss 12's,
// pgboss: v10's), the v10 job rows, and every statement run against it.
function fakeDb({ versions = {}, legacyJobs = [] } = {}) {
  const db = {
    versions: { pgboss_v12: null, pgboss: null, ...versions },
    legacyJobs,
    statements: [],
    query: vi.fn(async (sql, params = []) => {
      db.statements.push(sql);
      if (sql.startsWith('SELECT to_regclass')) {
        const schema = params[0].split('.')[0];
        return { rows: [{ table: db.versions[schema] === null ? null : params[0] }] };
      }
      const m = sql.match(/^SELECT version FROM (\w+)\.version$/);
      if (m) return { rows: [{ version: String(db.versions[m[1]]) }] };
      if (/FROM pgboss\.job/.test(sql)) {
        return { rows: db.legacyJobs.filter(j => ['created', 'retry', 'active'].includes(j.state)) };
      }
      if (/^UPDATE pgboss\.job/.test(sql)) {
        db.legacyJobs.find(j => j.id === params[1]).state = 'cancelled';
        return { rows: [] };
      }
      throw new Error(`unexpected SQL: ${sql}`);
    }),
  };
  return db;
}

const legacyJob = (id, state = 'created') => ({
  id, name: 'process-media', state,
  data: { filePath: `/app/uploads/original/${id}.jpg`, mimeType: 'image/jpeg' },
  retry_limit: 3, retry_delay: 0, retry_backoff: true,
});

const logged = (level) => logger[level].mock.calls.map(([, msg]) => msg);

beforeEach(() => {
  vi.clearAllMocks();
  fake.instances.length = 0;
  fake.startError = null;
  fake.onStart = null;
  fake.sendResult = (id) => id;
});

// ── Schema version ────────────────────────────────────────────────────────────

describe('readSchemaVersion', () => {
  it('is null when pg-boss is not installed', async () => {
    expect(await readSchemaVersion(fakeDb())).toBeNull();
  });

  it('reads pgboss_v12 by default, as a number', async () => {
    expect(await readSchemaVersion(fakeDb({ versions: { pgboss_v12: 49, pgboss: 24 } }))).toBe(49);
  });

  it('reads another schema when asked', async () => {
    expect(await readSchemaVersion(fakeDb({ versions: { pgboss: 24 } }), 'pgboss')).toBe(24);
  });
});

describe('readLegacyVersion', () => {
  it.each([
    [null, null], [24, 24], [23, 23], [25, null], [49, null],
  ])('pgboss at v%s → %s', async (version, expected) => {
    expect(await readLegacyVersion(fakeDb({ versions: { pgboss: version } }))).toBe(expected);
  });
});

// ── Start ─────────────────────────────────────────────────────────────────────

describe('initBoss', () => {
  it('starts pg-boss 12 on the pgboss_v12 schema with the DB settings', async () => {
    const db = fakeDb();
    fake.onStart = () => { db.versions.pgboss_v12 = 49; };
    const boss = await initBoss({ db });

    expect(getBoss()).toBe(boss);
    expect(boss.start).toHaveBeenCalledTimes(1);
    expect(boss.config).toMatchObject({ schema: 'pgboss_v12' });
    expect(boss.on).toHaveBeenCalledWith('error', expect.any(Function));
  });

  it('logs the pg-boss and Node versions, and a new schema as created', async () => {
    const db = fakeDb();
    fake.onStart = () => { db.versions.pgboss_v12 = 49; };
    await initBoss({ db });

    const [startFields, startMsg] = logger.info.mock.calls[0];
    expect(startMsg).toMatch(/^\[boss\] starting pg-boss 12\.\d+\.\d+ — schema pgboss_v12 vnone$/);
    expect(startFields).toMatchObject({ node: process.version, schemaVersion: null, legacyVersion: null });
    expect(logged('info')).toContain('[boss] pg-boss started — schema pgboss_v12 created at v49');
  });

  it('logs an in-place migration with both versions', async () => {
    const db = fakeDb({ versions: { pgboss_v12: 48 } });
    fake.onStart = () => { db.versions.pgboss_v12 = 49; };
    await initBoss({ db });
    expect(logged('info')).toContain('[boss] pg-boss started — schema pgboss_v12 migrated v48 → v49');
  });

  it('logs an up-to-date schema', async () => {
    await initBoss({ db: fakeDb({ versions: { pgboss_v12: 49 } }) });
    expect(logged('info')).toContain('[boss] pg-boss started — schema pgboss_v12 up to date at v49');
  });

  it('logs and rethrows when pg-boss fails to start (server.js aborts boot)', async () => {
    fake.startError = new Error('connection refused');
    await expect(initBoss({ db: fakeDb({ versions: { pgboss_v12: 49 } }) })).rejects.toThrow('connection refused');
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: 'connection refused', schema: 'pgboss_v12', schemaVersion: 49 }),
      '[boss] pg-boss start failed — schema create/migration did not complete',
    );
  });

  it('with a v10 schema: leaves it in place, says so, and copies its unfinished jobs', async () => {
    const db = fakeDb({
      versions: { pgboss: 24 },
      legacyJobs: [legacyJob('a'), legacyJob('b', 'retry'), legacyJob('c', 'active'), legacyJob('d', 'completed')],
    });
    fake.onStart = () => { db.versions.pgboss_v12 = 49; };
    const boss = await initBoss({ db });

    expect(db.versions).toEqual({ pgboss_v12: 49, pgboss: 24 });
    expect(db.statements.some(s => /^(ALTER|DROP)/.test(s))).toBe(false);
    expect(boss.send.mock.calls.map(([, , opts]) => opts.id)).toEqual(['a', 'b', 'c']);
    expect(db.legacyJobs.map(j => j.state)).toEqual(['cancelled', 'cancelled', 'cancelled', 'completed']);
    expect(logged('info')[0]).toMatch(/, v10 schema pgboss v24 found \(left as is; its unfinished jobs are copied over\)$/);
    expect(logged('info')).toContain('[boss] pg-boss started — schema pgboss_v12 created at v49');
  });

  it('still starts when copying the v10 jobs fails, and says so', async () => {
    const db = fakeDb({ versions: { pgboss: 24 }, legacyJobs: [legacyJob('a')] });
    fake.onStart = () => { db.versions.pgboss_v12 = 49; };
    fake.sendResult = () => { throw new Error('queue gone'); };

    await expect(initBoss({ db })).resolves.toBeDefined();
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: 'queue gone', legacySchema: 'pgboss' }),
      expect.stringMatching(/^\[boss\] carrying v10 jobs over failed/),
    );
    expect(db.legacyJobs[0].state).toBe('created'); // left for the next boot
  });
});

// ── v10 job hand-over ─────────────────────────────────────────────────────────

describe('carryOverLegacyJobs', () => {
  const fakeBoss = () => ({
    createQueue: vi.fn().mockResolvedValue(),
    send:        vi.fn(async (_n, _d, opts) => fake.sendResult(opts.id)),
  });

  it('does nothing without a v10 schema', async () => {
    const boss = fakeBoss();
    const db = fakeDb({ versions: { pgboss_v12: 49 } });
    expect(await carryOverLegacyJobs(boss, db)).toEqual({ carried: 0, skipped: 0 });
    expect(boss.send).not.toHaveBeenCalled();
    expect(db.statements.some(s => /pgboss\.job/.test(s))).toBe(false);
  });

  it('leaves a newer pg-boss in the pgboss schema alone', async () => {
    const boss = fakeBoss();
    const db = fakeDb({ versions: { pgboss_v12: 49, pgboss: 49 }, legacyJobs: [legacyJob('a')] });
    expect(await carryOverLegacyJobs(boss, db)).toEqual({ carried: 0, skipped: 0 });
    expect(db.legacyJobs[0].state).toBe('created');
  });

  it('copies data, id and retry settings, creating each queue once', async () => {
    const boss = fakeBoss();
    const db = fakeDb({ versions: { pgboss_v12: 49, pgboss: 24 }, legacyJobs: [legacyJob('a'), legacyJob('b')] });

    expect(await carryOverLegacyJobs(boss, db)).toEqual({ carried: 2, skipped: 0 });
    expect(boss.createQueue).toHaveBeenCalledTimes(1);
    expect(boss.createQueue).toHaveBeenCalledWith('process-media');
    expect(boss.send).toHaveBeenCalledWith('process-media',
      { filePath: '/app/uploads/original/a.jpg', mimeType: 'image/jpeg' },
      { id: 'a', retryLimit: 3, retryDelay: 0, retryBackoff: true });
    expect(logger.warn).toHaveBeenCalledWith(
      { carried: 2, skipped: 0, legacySchema: 'pgboss' },
      '[boss] carried 2 unfinished job(s) over from the v10 schema pgboss (0 already present)',
    );
  });

  it('counts a job already in the new queue (interrupted earlier run) as skipped, not twice', async () => {
    const boss = fakeBoss();
    fake.sendResult = () => null; // pg-boss returns null for a job id it already has
    const db = fakeDb({ versions: { pgboss_v12: 49, pgboss: 24 }, legacyJobs: [legacyJob('a')] });

    expect(await carryOverLegacyJobs(boss, db)).toEqual({ carried: 0, skipped: 1 });
    expect(db.legacyJobs[0].state).toBe('cancelled');
  });

  it('finds nothing to do on the next boot', async () => {
    const boss = fakeBoss();
    const db = fakeDb({ versions: { pgboss_v12: 49, pgboss: 24 }, legacyJobs: [legacyJob('a')] });
    await carryOverLegacyJobs(boss, db);
    boss.send.mockClear();

    expect(await carryOverLegacyJobs(boss, db)).toEqual({ carried: 0, skipped: 0 });
    expect(boss.send).not.toHaveBeenCalled();
  });
});
