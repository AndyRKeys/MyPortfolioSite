/**
 * Unit tests for backend/utils/aiDraftsSettings.js (#605).
 *
 * The nightly AI draft settings live in app_settings. AI_BLOG_SCHEDULE is
 * only the starting value until the admin saves something in the portal.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockQuery = vi.hoisted(() => vi.fn());
vi.mock('../../db/pool.js', () => ({ pool: { query: mockQuery } }));
vi.mock('../../utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  isValidTime, timeToCron, envDefault, readDraftSettings, saveDraftSettings, recordDraftRun,
  DRAFTS_KEYS, DEFAULT_DRAFTS_TIME, DRAFTS_TIMEZONE,
} from '../../utils/aiDraftsSettings.js';

const rows = (obj) => ({ rows: Object.entries(obj).map(([key, value]) => ({ key, value })) });

beforeEach(() => {
  mockQuery.mockReset();
  mockQuery.mockResolvedValue({ rows: [] });
});

describe('isValidTime', () => {
  it.each(['00:00', '09:05', '23:59', '12:30'])('%s is valid', (t) => expect(isValidTime(t)).toBe(true));
  it.each(['24:00', '9:05', '12:60', '12:3', '', '12:30:00', ' 12:30', null, undefined, 1230, '59 23 * * *'])(
    '%s is invalid', (t) => expect(isValidTime(t)).toBe(false));
});

describe('timeToCron', () => {
  it('turns HH:MM into a daily cron expression', () => {
    expect(timeToCron('23:59')).toBe('59 23 * * *');
    expect(timeToCron('09:05')).toBe('5 9 * * *');
    expect(timeToCron('00:00')).toBe('0 0 * * *');
  });
});

describe('envDefault (AI_BLOG_SCHEDULE as the starting value)', () => {
  it('a daily cron is on at that time', () => {
    expect(envDefault('59 23 * * *')).toEqual({ enabled: true, time: '23:59' });
    expect(envDefault(' 5 9 * * * ')).toEqual({ enabled: true, time: '09:05' });
  });
  it.each([['off'], [''], ['   '], [undefined], ['not a cron'], ['0 2 * * 1'], ['*/5 * * * *'], ['61 23 * * *'], ['0 24 * * *']])(
    '%s starts switched off at the default time', (raw) => {
      expect(envDefault(raw)).toEqual({ enabled: false, time: DEFAULT_DRAFTS_TIME });
    });
  it('the default time is 23:59 UK time', () => {
    expect(DEFAULT_DRAFTS_TIME).toBe('23:59');
    expect(DRAFTS_TIMEZONE).toBe('Europe/London');
  });
});

describe('readDraftSettings', () => {
  it('nothing saved → env default, source env', async () => {
    const s = await readDraftSettings({ env: { AI_BLOG_SCHEDULE: '59 23 * * *' } });
    expect(s).toMatchObject({ enabled: true, time: '23:59', source: 'env', lastRun: null, coveredUntil: null });
    // one parameterised query for all keys
    expect(mockQuery).toHaveBeenCalledWith(expect.stringContaining('app_settings'), [Object.values(DRAFTS_KEYS)]);
  });

  it('nothing saved and env off → off, source env', async () => {
    const s = await readDraftSettings({ env: { AI_BLOG_SCHEDULE: 'off' } });
    expect(s).toMatchObject({ enabled: false, time: '23:59', source: 'env' });
  });

  it('saved settings always win over env', async () => {
    mockQuery.mockResolvedValueOnce(rows({ [DRAFTS_KEYS.enabled]: 'false', [DRAFTS_KEYS.time]: '09:00' }));
    const s = await readDraftSettings({ env: { AI_BLOG_SCHEDULE: '59 23 * * *' } });
    expect(s).toMatchObject({ enabled: false, time: '09:00', source: 'db' });
  });

  it('saved on wins over env off', async () => {
    mockQuery.mockResolvedValueOnce(rows({ [DRAFTS_KEYS.enabled]: 'true', [DRAFTS_KEYS.time]: '07:30' }));
    const s = await readDraftSettings({ env: { AI_BLOG_SCHEDULE: 'off' } });
    expect(s).toMatchObject({ enabled: true, time: '07:30', source: 'db' });
  });

  it('a hand-edited bad time in the DB falls back to the env time, never an invalid schedule', async () => {
    mockQuery.mockResolvedValueOnce(rows({ [DRAFTS_KEYS.enabled]: 'true', [DRAFTS_KEYS.time]: '25:99' }));
    const s = await readDraftSettings({ env: { AI_BLOG_SCHEDULE: '0 8 * * *' } });
    expect(s).toMatchObject({ enabled: true, time: '08:00', source: 'db' });
  });

  it('returns the last run and how far activity has been covered', async () => {
    mockQuery.mockResolvedValueOnce(rows({
      [DRAFTS_KEYS.lastRun]: JSON.stringify({ result: 'saved', at: '2026-12-24T23:59:00.000Z', draftId: 'abc' }),
      [DRAFTS_KEYS.coveredUntil]: '2026-12-24T23:59:00.000Z',
    }));
    const s = await readDraftSettings({ env: {} });
    expect(s.lastRun).toEqual({ result: 'saved', at: '2026-12-24T23:59:00.000Z', draftId: 'abc' });
    expect(s.coveredUntil).toBeInstanceOf(Date);
    expect(s.coveredUntil.toISOString()).toBe('2026-12-24T23:59:00.000Z');
  });

  it('a garbled last run or covered-until value reads as none', async () => {
    mockQuery.mockResolvedValueOnce(rows({ [DRAFTS_KEYS.lastRun]: '{oops', [DRAFTS_KEYS.coveredUntil]: 'nope' }));
    const s = await readDraftSettings({ env: {} });
    expect(s.lastRun).toBeNull();
    expect(s.coveredUntil).toBeNull();
  });

  it('a database error is thrown to the caller (the run decides to skip)', async () => {
    mockQuery.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(readDraftSettings({ env: {} })).rejects.toThrow('ECONNREFUSED');
  });
});

describe('saveDraftSettings', () => {
  it('upserts both keys in one parameterised statement', async () => {
    await saveDraftSettings({ enabled: false, time: '06:15' });
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/INSERT INTO app_settings/);
    expect(sql).toMatch(/ON CONFLICT \(key\) DO UPDATE/);
    expect(params).toEqual([DRAFTS_KEYS.enabled, 'false', DRAFTS_KEYS.time, '06:15']);
  });

  it('refuses an invalid time (defence in depth behind the route validation)', async () => {
    await expect(saveDraftSettings({ enabled: true, time: '7pm' })).rejects.toThrow(/time/);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('recordDraftRun', () => {
  it('stores the result, and covered-until when given', async () => {
    const at = new Date('2026-12-25T09:00:00Z');
    await recordDraftRun({ result: 'saved', at, draftId: 'd1', coveredUntil: at });
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/INSERT INTO app_settings/);
    expect(params[0]).toBe(DRAFTS_KEYS.lastRun);
    expect(JSON.parse(params[1])).toEqual({ result: 'saved', at: at.toISOString(), draftId: 'd1' });
    expect(params[2]).toBe(DRAFTS_KEYS.coveredUntil);
    expect(params[3]).toBe(at.toISOString());
  });

  it('a failed run leaves covered-until alone so the next run retries that activity', async () => {
    await recordDraftRun({ result: 'failed', at: new Date('2026-12-25T09:00:00Z'), error: 'x'.repeat(500) });
    const [sql, params] = mockQuery.mock.calls[0];
    expect(params).toHaveLength(2);
    expect(sql).not.toMatch(/\$3/);
    const stored = JSON.parse(params[1]);
    expect(stored.result).toBe('failed');
    expect(stored.error.length).toBeLessThanOrEqual(200);
  });

  it('never throws: a DB error is logged and swallowed', async () => {
    mockQuery.mockRejectedValueOnce(new Error('down'));
    await expect(recordDraftRun({ result: 'off', at: new Date() })).resolves.toBe(false);
    const { logger } = await import('../../utils/logger.js');
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ err: 'down' }), expect.stringContaining('[ai-drafts]'));
  });
});
