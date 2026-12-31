/**
 * The hourly personal-data clean-up (#717), with the database and node-cron
 * mocked: what it registers, what it deletes and logs, and that a failure is
 * logged loudly without stopping the other tables. The deletes themselves are
 * tested on real PostgreSQL in tests/db/dataRetention.db.test.js.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const scheduled = [];
vi.mock('node-cron', () => ({
  default: {
    schedule: vi.fn((expr, cb, opts) => {
      const task = { expr, cb, opts, stop: vi.fn(), destroy: vi.fn(), getNextRun: vi.fn(() => null) };
      scheduled.push(task);
      return task;
    }),
  },
}));
const mockQuery = vi.hoisted(() => vi.fn());
vi.mock('../../db/pool.js', () => ({ pool: { query: mockQuery } }));
const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() }));
vi.mock('../../utils/logger.js', () => ({ logger: log }));

import { readFileSync } from 'node:fs';
import * as constants from '../../utils/constants.js';
import {
  runRetentionJob, startRetentionJob, RETENTION, RETENTION_CRON,
} from '../../utils/dataRetention.js';

beforeEach(() => {
  scheduled.length = 0;
  mockQuery.mockReset();
  Object.values(log).forEach((f) => f.mockReset());
});

describe('retention limits', () => {
  it('login activity 90 days (as /privacy/ states), error reports 30 days', () => {
    expect(RETENTION.audit_log).toBe('90 days');
    expect(RETENTION.client_errors).toBe('30 days');
  });

  it('the trips mail log 90 days (#731)', () => {
    expect(RETENTION.trip_mail_log).toBe('90 days');
  });

  it('rate-limit rows outlive every limiter window (the longest is 1 hour)', () => {
    const windows = Object.entries(constants).filter(([k]) => k.endsWith('RATE_WINDOW_MS')).map(([, v]) => v);
    expect(windows.length).toBeGreaterThan(5);
    expect(Math.max(...windows)).toBeLessThanOrEqual(60 * 60 * 1000);
    expect(RETENTION.rate_limits).toBe('2 hours');
  });
});

describe('SQL style (CLAUDE.md: never string-built SQL)', () => {
  it('every DELETE is a fully literal string, not a template literal', () => {
    const src = readFileSync(new URL('../../utils/dataRetention.js', import.meta.url), 'utf8');
    expect(src).not.toMatch(/query\(\s*`/);
    expect(src).not.toMatch(/DELETE FROM \$\{/);
  });
});

describe('runRetentionJob', () => {
  it('deletes from the four tables with fixed SQL (no parameters from outside) and logs the counts', async () => {
    mockQuery.mockResolvedValue({ rowCount: 2 });
    const result = await runRetentionJob({ trigger: 'schedule' });
    expect(result).toEqual({ result: 'ok', deleted: { audit_log: 2, rate_limits: 2, client_errors: 2, trip_mail_log: 2 } });
    const sql = mockQuery.mock.calls.map(([s]) => s);
    expect(sql).toEqual([
      "DELETE FROM audit_log WHERE created_at < NOW() - INTERVAL '90 days'",
      "DELETE FROM rate_limits WHERE window_start < NOW() - INTERVAL '2 hours'",
      "DELETE FROM client_errors WHERE received_at < NOW() - INTERVAL '30 days'",
      "DELETE FROM trip_mail_log WHERE created_at < NOW() - INTERVAL '90 days'",
    ]);
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({ trigger: 'schedule', deleted: result.deleted }),
      expect.stringContaining('[retention] run finished'),
    );
  });

  it('one table failing is logged as an error, the others still run, result failed', async () => {
    mockQuery
      .mockResolvedValueOnce({ rowCount: 1 })
      .mockRejectedValueOnce(new Error('relation "rate_limits" does not exist'))
      .mockResolvedValueOnce({ rowCount: 0 })
      .mockResolvedValueOnce({ rowCount: 0 });
    const result = await runRetentionJob({ trigger: 'schedule' });
    expect(result.result).toBe('failed');
    expect(result.deleted).toEqual({ audit_log: 1, rate_limits: null, client_errors: 0, trip_mail_log: 0 });
    expect(mockQuery).toHaveBeenCalledTimes(4);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ table: 'rate_limits', err: expect.stringContaining('does not exist') }),
      expect.stringContaining('[retention] delete failed — table=rate_limits'),
    );
  });

  it('never throws', async () => {
    mockQuery.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(runRetentionJob({ trigger: 'schedule' })).resolves.toMatchObject({ result: 'failed' });
  });
});

describe('startRetentionJob', () => {
  it('registers one hourly job in UK time and replaces it when called again', () => {
    startRetentionJob();
    startRetentionJob();
    expect(scheduled).toHaveLength(2);
    expect(scheduled[0].stop).toHaveBeenCalled();
    expect(scheduled[1].expr).toBe(RETENTION_CRON);
    expect(RETENTION_CRON).toBe('23 * * * *');
    expect(scheduled[1].opts).toMatchObject({ name: 'data-retention', noOverlap: true });
    expect(log.info).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('[retention] job scheduled'));
  });

  it('the scheduled callback runs the clean-up', async () => {
    mockQuery.mockResolvedValue({ rowCount: 0 });
    startRetentionJob();
    await scheduled.at(-1).cb();
    expect(mockQuery).toHaveBeenCalledTimes(4);
  });
});
