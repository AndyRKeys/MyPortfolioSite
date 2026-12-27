/**
 * The once-a-minute reminders tick (#549 part 3), with node-cron mocked and the
 * two senders injected. What the senders do is tested on real PostgreSQL in
 * tests/db/reminders.db.test.js.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const scheduled = [];
vi.mock('node-cron', () => ({
  default: {
    schedule: vi.fn((expr, cb, opts) => {
      const task = { expr, cb, opts, stop: vi.fn(), destroy: vi.fn() };
      scheduled.push(task);
      return task;
    }),
  },
}));
vi.mock('../../db/pool.js', () => ({ pool: { query: vi.fn(() => Promise.resolve({ rows: [] })) } }));
vi.mock('../../utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

const logged = (logger, level, text) => logger[level].mock.calls.some((c) => c.some((a) => typeof a === 'string' && a.includes(text)));
const NOW = new Date('2027-01-04T07:30:00Z');

async function load() {
  vi.resetModules();
  const job = await import('../../utils/remindersJob.js');
  const { logger } = await import('../../utils/logger.js');
  const cron = (await import('node-cron')).default;
  return { ...job, logger, cron };
}

beforeEach(() => {
  scheduled.length = 0;
  vi.clearAllMocks();
});

describe('runRemindersTick', () => {
  it('calls the reminders, then the summary, with the same now', async () => {
    const { runRemindersTick } = await load();
    const calls = [];
    const sendReminders = vi.fn(async (now) => { calls.push(['reminders', now]); return { due: 1, sent: 1, failed: 0, skipped: 0 }; });
    const sendSummary = vi.fn(async (now) => { calls.push(['summary', now]); return { result: 'sent' }; });
    expect(await runRemindersTick({ now: NOW, sendReminders, sendSummary })).toEqual({
      result: 'ok', reminders: { due: 1, sent: 1, failed: 0, skipped: 0 }, summary: { result: 'sent' },
    });
    expect(calls).toEqual([['reminders', NOW], ['summary', NOW]]);
  });

  it('a second tick while one runs is refused', async () => {
    const { runRemindersTick, logger } = await load();
    let release;
    const sendReminders = () => new Promise((resolve) => { release = () => resolve({ due: 0, sent: 0, failed: 0, skipped: 0 }); });
    const sendSummary = async () => ({ result: 'not-yet' });
    const first = runRemindersTick({ now: NOW, sendReminders, sendSummary });
    expect(await runRemindersTick({ now: NOW, sendReminders, sendSummary })).toEqual({ result: 'overlap' });
    expect(logged(logger, 'warn', '[reminders/job] tick skipped')).toBe(true);
    // The tick looks up the zone (#731) before it calls the senders
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    release();
    expect((await first).result).toBe('ok');
  });

  it('a sender that throws gives result failed, never a throw', async () => {
    const { runRemindersTick, logger } = await load();
    const r = await runRemindersTick({ now: NOW, sendReminders: async () => { throw new Error('boom'); }, sendSummary: async () => ({ result: 'not-yet' }) });
    expect(r).toEqual({ result: 'failed' });
    expect(logged(logger, 'error', '[reminders/job] tick failed')).toBe(true);
  });

  it('a quiet tick logs only at debug', async () => {
    const { runRemindersTick, logger } = await load();
    await runRemindersTick({ now: NOW, sendReminders: async () => ({ due: 0, sent: 0, failed: 0, skipped: 0 }), sendSummary: async () => ({ result: 'not-yet' }) });
    expect(logger.info).not.toHaveBeenCalled();
    expect(logged(logger, 'debug', '[reminders] tick')).toBe(true);
  });
});

describe('startRemindersJob', () => {
  it('registers one every-minute job in UK time', async () => {
    const { startRemindersJob, cron, logger } = await load();
    const task = startRemindersJob();
    expect(cron.schedule).toHaveBeenCalledTimes(1);
    expect(task.expr).toBe('* * * * *');
    expect(task.opts).toMatchObject({ timezone: 'Europe/London', name: 'push-reminders', noOverlap: true });
    expect(logged(logger, 'info', '[reminders/job] scheduled')).toBe(true);
  });

  it('a second start replaces the first job', async () => {
    const { startRemindersJob, cron } = await load();
    const first = startRemindersJob();
    startRemindersJob();
    expect(first.stop).toHaveBeenCalled();
    expect(cron.schedule).toHaveBeenCalledTimes(2);
  });

  it('the cron callback runs a tick', async () => {
    const { startRemindersJob, logger } = await load();
    const task = startRemindersJob();
    await task.cb();   // real senders against the mocked pool: they log and return, never throw
    expect(logged(logger, 'error', '[reminders/job] tick failed')).toBe(false);
  });

  it('a registration failure is logged and returns null', async () => {
    const { startRemindersJob, cron, logger } = await load();
    cron.schedule.mockImplementationOnce(() => { throw new Error('bad cron'); });
    expect(startRemindersJob()).toBeNull();
    expect(logged(logger, 'error', '[reminders/job] could not register')).toBe(true);
  });
});

describe('runRemindersTick: the zone you are in (#731)', () => {
  it('works out the zone once and passes it to both senders; the tick line says zone=', async () => {
    const { runRemindersTick, logger } = await load();
    const findZone = vi.fn(async () => 'Asia/Tokyo');
    const sendReminders = vi.fn(async () => ({ due: 0, sent: 0, failed: 0, skipped: 0 }));
    const sendSummary = vi.fn(async () => ({ result: 'not-yet' }));
    await runRemindersTick({ now: NOW, findZone, sendReminders, sendSummary });
    expect(findZone).toHaveBeenCalledTimes(1);
    expect(findZone.mock.calls[0][0]).toBe(NOW);
    expect(sendReminders.mock.calls[0][1]).toMatchObject({ zone: 'Asia/Tokyo' });
    expect(sendSummary.mock.calls[0][1]).toMatchObject({ zone: 'Asia/Tokyo' });
    expect(logged(logger, 'debug', 'zone=Asia/Tokyo')).toBe(true);
  });

  it('by default the zone comes from currentZone: no trips (empty pool) → Europe/London', async () => {
    const { runRemindersTick, logger } = await load();
    const sendReminders = vi.fn(async () => ({ due: 0, sent: 0, failed: 0, skipped: 0 }));
    await runRemindersTick({ now: NOW, sendReminders, sendSummary: async () => ({ result: 'not-yet' }) });
    expect(sendReminders.mock.calls[0][1]).toMatchObject({ zone: 'Europe/London' });
    expect(logged(logger, 'debug', '[reminders] tick — zone=Europe/London')).toBe(true);
  });
});

describe('runRemindersTick: trip reminders (#731)', () => {
  it('sends trip reminders after the task reminders, with the same now and zone', async () => {
    const { runRemindersTick, logger } = await load();
    const calls = [];
    const findZone = vi.fn(async () => 'Asia/Tokyo');
    const sendReminders = vi.fn(async () => { calls.push('reminders'); return { due: 0, sent: 0, failed: 0, skipped: 0 }; });
    const sendTrips = vi.fn(async () => { calls.push('trips'); return { due: 2, sent: 2, failed: 0, skipped: 0 }; });
    const sendSummary = vi.fn(async () => { calls.push('summary'); return { result: 'not-yet' }; });
    const r = await runRemindersTick({ now: NOW, findZone, sendReminders, sendTrips, sendSummary });
    expect(r.result).toBe('ok');
    expect(calls).toEqual(['reminders', 'trips', 'summary']);
    expect(sendTrips.mock.calls[0][0]).toBe(NOW);
    expect(sendTrips.mock.calls[0][1]).toMatchObject({ zone: 'Asia/Tokyo' });
    expect(logged(logger, 'debug', 'trips=2')).toBe(true);
  });

  it('by default the real trip sender runs and never breaks the tick', async () => {
    const { runRemindersTick, logger } = await load();
    const r = await runRemindersTick({
      now: NOW, sendReminders: async () => ({ due: 0, sent: 0, failed: 0, skipped: 0 }), sendSummary: async () => ({ result: 'not-yet' }),
    });
    expect(r.result).toBe('ok');
    expect(logged(logger, 'error', '[reminders/job] tick failed')).toBe(false);
  });
});
