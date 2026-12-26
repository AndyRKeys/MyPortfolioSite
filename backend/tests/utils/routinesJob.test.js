/**
 * The daily Workspace routines job (#552), with the database and node-cron
 * mocked: what it registers, what it logs and records, and that a failure or
 * an overlapping run is handled. Exactly-once task creation is tested on real
 * PostgreSQL in tests/db/routines.db.test.js.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const scheduled = [];
vi.mock('node-cron', () => ({
  default: {
    schedule: vi.fn((expr, cb, opts) => {
      const task = { expr, cb, opts, stop: vi.fn(), destroy: vi.fn(), getNextRun: vi.fn(() => new Date('2026-12-26T00:05:00Z')) };
      scheduled.push(task);
      return task;
    }),
  },
}));

const mockQuery = vi.hoisted(() => vi.fn());
vi.mock('../../db/pool.js', () => ({ pool: { query: mockQuery } }));
vi.mock('../../utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

const db = vi.hoisted(() => ({ settings: {}, made: [], counts: { checked: 2, due: 1 }, fail: false }));

function routeQuery(sql, params) {
  if (db.fail && /workspace_routines/.test(sql)) return Promise.reject(new Error('ECONNREFUSED'));
  if (/SELECT count\(\*\)::int AS checked/.test(sql)) return Promise.resolve({ rows: [db.counts] });
  if (/INSERT INTO workspace_tasks/.test(sql)) return Promise.resolve({ rows: db.made });
  if (/INSERT INTO app_settings/.test(sql)) { db.settings[params[0]] = params[1]; return Promise.resolve({ rows: [] }); }
  if (/FROM app_settings/.test(sql)) {
    const value = db.settings[params[0]];
    return Promise.resolve({ rows: value === undefined ? [] : [{ value }] });
  }
  return Promise.resolve({ rows: [] });
}

const NOW = new Date('2026-12-26T00:05:00Z');
const lastRun = () => JSON.parse(db.settings.workspace_routines_last_run || 'null');
const logged = (logger, level, text) => logger[level].mock.calls.some((c) => c.some((a) => typeof a === 'string' && a.includes(text)));

async function load() {
  vi.resetModules();
  const job = await import('../../utils/routinesJob.js');
  const { logger } = await import('../../utils/logger.js');
  const cron = (await import('node-cron')).default;
  return { ...job, logger, cron };
}

beforeEach(() => {
  scheduled.length = 0;
  vi.clearAllMocks();
  Object.assign(db, { settings: {}, made: [], counts: { checked: 2, due: 1 }, fail: false });
  mockQuery.mockReset().mockImplementation(routeQuery);
});

describe('runRoutinesJob', () => {
  it('makes the due tasks for the UK date, audits each by title, logs and records the run', async () => {
    db.made = [{ id: 't1', routine_id: 'r1', title: 'Server updates', due_date: '2026-12-26' }];
    const { runRoutinesJob, logger } = await load();
    expect(await runRoutinesJob({ now: NOW, trigger: 'schedule' })).toEqual({ result: 'ok', checked: 2, due: 1, created: 1 });
    const insert = mockQuery.mock.calls.find(([sql]) => /INSERT INTO workspace_tasks/.test(sql));
    expect(insert[1]).toEqual(['2026-12-26']);
    expect(/r\.active AND r\.next_due - r\.lead_days <= \$1::date/.test(insert[0])).toBe(true);
    expect(/ON CONFLICT \(routine_id, routine_due\) DO NOTHING/.test(insert[0])).toBe(true);
    const audit = mockQuery.mock.calls.find(([sql]) => /INSERT INTO audit_log/.test(sql));
    expect(audit[1][1]).toBe('workspace.routine.task');
    expect(JSON.parse(audit[1][4])).toEqual({ actor: 'routines-job', title: 'Server updates', routine: 'r1' });
    expect(logged(logger, 'info', '[scheduler/routines] run started')).toBe(true);
    expect(logged(logger, 'info', '[scheduler/routines] task created')).toBe(true);
    expect(logged(logger, 'info', '2 active routine(s) checked, 1 task(s) created')).toBe(true);
    expect(lastRun()).toEqual({ result: 'ok', checked: 2, due: 1, created: 1, trigger: 'schedule', at: NOW.toISOString() });
  });

  it('queues a routine-task event for each task it makes (#549)', async () => {
    db.made = [{ id: 't1', routine_id: 'r1', title: 'Server updates', due_date: '2026-12-26' },
      { id: 't2', routine_id: 'r2', title: 'Bins', due_date: '2026-12-27' }];
    const { runRoutinesJob } = await load();
    await runRoutinesJob({ now: NOW });
    const queued = mockQuery.mock.calls.filter(([sql]) => /INSERT INTO notification_sends/.test(sql));
    expect(queued.map(([, p]) => p)).toEqual([['routine-task', 't1', '2026-12-26'], ['routine-task', 't2', '2026-12-26']]);
    expect(queued[0][0]).toMatch(/'queued'/);
  });

  it('a failed event insert is logged, and the run is still ok', async () => {
    db.made = [{ id: 't1', routine_id: 'r1', title: 'Server updates', due_date: '2026-12-26' }];
    mockQuery.mockImplementation((sql, params) => (/INSERT INTO notification_sends/.test(sql)
      ? Promise.reject(new Error('relation does not exist')) : routeQuery(sql, params)));
    const { runRoutinesJob, logger } = await load();
    expect(await runRoutinesJob({ now: NOW })).toMatchObject({ result: 'ok', created: 1 });
    expect(logged(logger, 'warn', '[scheduler/routines] could not queue the routine event')).toBe(true);
  });

  it('uses the UK date: 23:30 UTC in summer is already tomorrow', async () => {
    const { runRoutinesJob } = await load();
    await runRoutinesJob({ now: new Date('2027-07-01T23:30:00Z') });
    const insert = mockQuery.mock.calls.find(([sql]) => /INSERT INTO workspace_tasks/.test(sql));
    expect(insert[1]).toEqual(['2027-07-02']);
  });

  it('records a run that made nothing as ok', async () => {
    db.counts = { checked: 4, due: 1 };   // due, but its task is already there
    const { runRoutinesJob } = await load();
    expect(await runRoutinesJob({ now: NOW })).toMatchObject({ result: 'ok', created: 0 });
    expect(mockQuery.mock.calls.some(([sql]) => /INSERT INTO audit_log/.test(sql))).toBe(false);
  });

  it('a database failure is logged and recorded, never thrown', async () => {
    db.fail = true;
    const { runRoutinesJob, logger } = await load();
    expect(await runRoutinesJob({ now: NOW, trigger: 'boot' })).toEqual({ result: 'failed' });
    expect(logged(logger, 'error', '[scheduler/routines] run failed')).toBe(true);
    expect(lastRun()).toMatchObject({ result: 'failed', trigger: 'boot', error: 'ECONNREFUSED' });
  });

  it('skips a run while the previous one is still going', async () => {
    let release;
    mockQuery.mockImplementation((sql, params) => (/SELECT count/.test(sql)
      ? new Promise((resolve) => { release = () => resolve({ rows: [db.counts] }); })
      : routeQuery(sql, params)));
    const { runRoutinesJob, logger } = await load();
    const first = runRoutinesJob({ now: NOW });
    expect(await runRoutinesJob({ now: NOW })).toEqual({ result: 'overlap' });
    expect(logged(logger, 'warn', 'previous run is still going')).toBe(true);
    release();
    expect((await first).result).toBe('ok');
  });
});

describe('startRoutinesJob', () => {
  it('registers one daily job at 00:05 UK time by default, and catches up at boot', async () => {
    const { startRoutinesJob, cron, logger } = await load();
    const task = startRoutinesJob({ env: {} });
    expect(cron.schedule).toHaveBeenCalledTimes(1);
    expect(task.expr).toBe('5 0 * * *');
    expect(task.opts).toMatchObject({ timezone: 'Europe/London', name: 'workspace-routines', noOverlap: true });
    expect(logged(logger, 'info', '[scheduler/routines] job scheduled')).toBe(true);
    await vi.waitFor(() => expect(lastRun()).toMatchObject({ result: 'ok', trigger: 'boot' }));
  });

  it('uses WORKSPACE_ROUTINE_SCHEDULE, and the cron callback runs the job', async () => {
    const { startRoutinesJob } = await load();
    const task = startRoutinesJob({ env: { WORKSPACE_ROUTINE_SCHEDULE: '30 6 * * *' } });
    expect(task.expr).toBe('30 6 * * *');
    await vi.waitFor(() => expect(lastRun()?.trigger).toBe('boot'));
    await task.cb();
    expect(lastRun()).toMatchObject({ result: 'ok', trigger: 'schedule' });
  });

  it('registers nothing and runs nothing when off', async () => {
    const { startRoutinesJob, cron, logger } = await load();
    expect(startRoutinesJob({ env: { WORKSPACE_ROUTINE_SCHEDULE: 'off' } })).toBeNull();
    expect(cron.schedule).not.toHaveBeenCalled();
    expect(logged(logger, 'warn', 'switched off')).toBe(true);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('warns about a schedule it does not understand and uses the default', async () => {
    const { startRoutinesJob, logger } = await load();
    expect(startRoutinesJob({ env: { WORKSPACE_ROUTINE_SCHEDULE: '*/5 * * * *' } }).expr).toBe('5 0 * * *');
    expect(logged(logger, 'warn', 'not a once-a-day')).toBe(true);
  });

  it('never throws if node-cron refuses', async () => {
    const { startRoutinesJob, cron, logger } = await load();
    cron.schedule.mockImplementationOnce(() => { throw new Error('bad'); });
    expect(startRoutinesJob({ env: {} })).toBeNull();
    expect(logged(logger, 'error', 'could not register the job')).toBe(true);
  });

  it('starting again replaces the job: never two', async () => {
    const { startRoutinesJob } = await load();
    const first = startRoutinesJob({ env: {} });
    startRoutinesJob({ env: {} });
    expect(first.stop).toHaveBeenCalled();
    expect(scheduled).toHaveLength(2);
  });
});

describe('readRoutinesJobStatus', () => {
  it('returns the schedule and the recorded last run', async () => {
    db.settings.workspace_routines_last_run = JSON.stringify({ result: 'ok', at: NOW.toISOString(), created: 0 });
    const { readRoutinesJobStatus } = await load();
    expect(await readRoutinesJobStatus({ env: {} })).toEqual({
      schedule: { enabled: true, time: '00:05', cron: '5 0 * * *', source: 'default' },
      lastRun: { result: 'ok', at: NOW.toISOString(), created: 0 },
    });
  });

  it('treats an unreadable value as no run', async () => {
    db.settings.workspace_routines_last_run = '{nope';
    const { readRoutinesJobStatus } = await load();
    expect((await readRoutinesJobStatus({ env: {} })).lastRun).toBeNull();
  });
});
