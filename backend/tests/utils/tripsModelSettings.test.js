/**
 * Unit tests for backend/utils/tripsModelSettings.js (#772).
 *
 * The trips model settings (model, thinking, timeout, window) live in
 * app_settings; the TRIPS_OLLAMA_* env values are only the defaults.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockQuery = vi.hoisted(() => vi.fn());
const mockLogger = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../../db/pool.js', () => ({ pool: { query: mockQuery } }));
vi.mock('../../utils/logger.js', () => ({ logger: mockLogger }));

import {
  TRIPS_MODEL_KEYS, TRIPS_MODEL_BOUNDS, readTripsModelSettings, saveTripsModelSettings,
  validateTripsModelPatch, tripsModelEnv, readTripsModelEnv, listOllamaModels, resetTripsModelWarningsForTests,
} from '../../utils/tripsModelSettings.js';
import { ollamaSettings } from '../../utils/tripMailExtract.js';

const db = { query: mockQuery };
const rows = (obj) => ({ rows: Object.entries(obj).map(([key, value]) => ({ key, value })) });
const ENV = { TRIPS_OLLAMA_MODEL: 'envmodel:3b', TRIPS_OLLAMA_THINK: 'off', TRIPS_OLLAMA_TIMEOUT_MS: '60000', TRIPS_OLLAMA_CTX: '8192' };

beforeEach(() => {
  mockQuery.mockReset();
  mockQuery.mockResolvedValue({ rows: [] });
  Object.values(mockLogger).forEach((f) => f.mockReset());
  resetTripsModelWarningsForTests();
});

describe('readTripsModelSettings', () => {
  it('nothing saved → the env values, each from env', async () => {
    const s = await readTripsModelSettings(db, ENV);
    expect(s).toMatchObject({
      model: 'envmodel:3b', think: false, timeoutMs: 60000, ctx: 8192,
      source: { model: 'env', think: 'env', timeoutMs: 'env', ctx: 'env' },
      defaults: { model: 'envmodel:3b', think: false, timeoutMs: 60000, ctx: 8192 },
    });
    expect(mockQuery).toHaveBeenCalledWith(expect.stringContaining('app_settings'), [Object.values(TRIPS_MODEL_KEYS)]);
  });

  it('with no TRIPS_OLLAMA_* the defaults are ollamaSettings\' (OLLAMA_MODEL, 60 s, 8192)', async () => {
    const s = await readTripsModelSettings(db, { OLLAMA_MODEL: 'shared:1b' });
    expect(s).toMatchObject({ model: 'shared:1b', think: false, timeoutMs: 60000, ctx: 8192 });
  });

  it('saved values win, field by field', async () => {
    mockQuery.mockResolvedValueOnce(rows({ [TRIPS_MODEL_KEYS.timeoutMs]: '300000', [TRIPS_MODEL_KEYS.think]: 'on' }));
    const s = await readTripsModelSettings(db, ENV);
    expect(s).toMatchObject({
      model: 'envmodel:3b', think: true, timeoutMs: 300000, ctx: 8192,
      source: { model: 'env', think: 'saved', timeoutMs: 'saved', ctx: 'env' },
    });
  });

  it('all four saved', async () => {
    mockQuery.mockResolvedValueOnce(rows({
      [TRIPS_MODEL_KEYS.model]: 'saved:7b', [TRIPS_MODEL_KEYS.think]: 'off',
      [TRIPS_MODEL_KEYS.timeoutMs]: '10000', [TRIPS_MODEL_KEYS.ctx]: '32768',
    }));
    const s = await readTripsModelSettings(db, { ...ENV, TRIPS_OLLAMA_THINK: 'on' });
    expect(s).toMatchObject({ model: 'saved:7b', think: false, timeoutMs: 10000, ctx: 32768 });
    expect(Object.values(s.source)).toEqual(['saved', 'saved', 'saved', 'saved']);
  });

  it.each([
    ['timeoutMs', '9999'], ['timeoutMs', '600001'], ['timeoutMs', 'soon'],
    ['ctx', '4095'], ['ctx', '32769'], ['ctx', '8k'],
    ['think', 'maybe'], ['model', ''], ['model', 'bad model; rm'],
  ])('a bad saved %s (%s) falls back to env, with one warning', async (field, value) => {
    mockQuery.mockResolvedValue(rows({ [TRIPS_MODEL_KEYS[field]]: value }));
    const s = await readTripsModelSettings(db, ENV);
    expect(s.source[field]).toBe('env');
    expect(s[field]).toEqual(s.defaults[field]);
    await readTripsModelSettings(db, ENV);
    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
    expect(mockLogger.warn.mock.calls[0][0]).toMatch(/\[trips\/model-settings\] saved .* using the \.env value/);
  });

  it('throws on a database error (the caller decides)', async () => {
    mockQuery.mockRejectedValueOnce(new Error('db down'));
    await expect(readTripsModelSettings(db, ENV)).rejects.toThrow('db down');
  });
});

describe('validateTripsModelPatch', () => {
  it('accepts each field in bounds, and null to reset', () => {
    expect(validateTripsModelPatch({ model: 'a:1b', think: true, timeoutMs: 10000, ctx: 32768 }))
      .toEqual({ ok: true, patch: { model: 'a:1b', think: true, timeoutMs: 10000, ctx: 32768 } });
    expect(validateTripsModelPatch({ model: null, think: null, timeoutMs: null, ctx: null }).ok).toBe(true);
    expect(validateTripsModelPatch({ timeoutMs: 600000 })).toEqual({ ok: true, patch: { timeoutMs: 600000 } });
  });
  it.each([
    [{ timeoutMs: 9999 }], [{ timeoutMs: 600001 }], [{ timeoutMs: 1.5e4 + 0.5 }], [{ timeoutMs: '60000' }],
    [{ ctx: 4095 }], [{ ctx: 32769 }], [{ think: 'on' }], [{ model: '' }], [{ model: 'x'.repeat(201) }],
    [{ model: 'a b' }], [{}], [{ other: 1 }], [null], [[]],
  ])('refuses %j', (body) => {
    const r = validateTripsModelPatch(body);
    expect(r.ok).toBe(false);
    expect(typeof r.error).toBe('string');
  });
  it('the bounds are those of ollamaSettings', () => {
    expect(TRIPS_MODEL_BOUNDS).toEqual({ timeoutMs: [10000, 600000], ctx: [4096, 32768] });
  });
});

describe('saveTripsModelSettings', () => {
  it('upserts the given fields and deletes the nulled ones', async () => {
    await saveTripsModelSettings(db, { timeoutMs: 300000, think: true, ctx: null });
    const sqls = mockQuery.mock.calls.map((c) => c[0]);
    expect(sqls.some((s) => /INSERT INTO app_settings/.test(s))).toBe(true);
    expect(mockQuery).toHaveBeenCalledWith(expect.stringMatching(/INSERT INTO app_settings/),
      [TRIPS_MODEL_KEYS.think, 'on', TRIPS_MODEL_KEYS.timeoutMs, '300000']);
    expect(mockQuery).toHaveBeenCalledWith(expect.stringMatching(/DELETE FROM app_settings WHERE key = ANY\(\$1\)/), [[TRIPS_MODEL_KEYS.ctx]]);
  });
  it('refuses a bad patch without touching the database', async () => {
    await expect(saveTripsModelSettings(db, { ctx: 1 })).rejects.toThrow(/ctx/);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('tripsModelEnv / readTripsModelEnv', () => {
  it('overlays the settings on env, so ollamaSettings reads them, and marks the source', () => {
    const settings = { model: 'saved:7b', think: true, timeoutMs: 300000, ctx: 16384, source: { model: 'saved', think: 'env', timeoutMs: 'env', ctx: 'env' } };
    const env = tripsModelEnv({ ...ENV, OLLAMA_HOST: 'http://h:1' }, settings);
    expect(ollamaSettings(env)).toEqual({ host: 'http://h:1', model: 'saved:7b', think: true, timeoutMs: 300000, ctx: 16384 });
    expect(env.TRIPS_OLLAMA_SETTINGS).toBe('saved');
    expect(tripsModelEnv(ENV, { ...settings, source: { model: 'env', think: 'env', timeoutMs: 'env', ctx: 'env' } }).TRIPS_OLLAMA_SETTINGS).toBe('env');
  });
  it('reads the saved values into env', async () => {
    mockQuery.mockResolvedValueOnce(rows({ [TRIPS_MODEL_KEYS.timeoutMs]: '120000' }));
    const env = await readTripsModelEnv(db, ENV);
    expect(ollamaSettings(env).timeoutMs).toBe(120000);
    expect(env.TRIPS_OLLAMA_SETTINGS).toBe('saved');
  });
  it('never throws: a database error keeps env, with a warning', async () => {
    mockQuery.mockRejectedValueOnce(Object.assign(new Error('db down'), { code: '57P01' }));
    const env = await readTripsModelEnv(db, ENV);
    expect(ollamaSettings(env).timeoutMs).toBe(60000);
    expect(env.TRIPS_OLLAMA_SETTINGS).toBe('env');
    expect(mockLogger.warn.mock.calls[0][1]).toMatch(/could not read the saved settings — using \.env/);
  });
});

describe('listOllamaModels', () => {
  const okFetch = (body) => vi.fn(async () => ({ ok: true, json: async () => body }));
  it('lists /api/tags names, sorted', async () => {
    const fetchImpl = okFetch({ models: [{ name: 'b:1b' }, { model: 'a:7b' }, { name: 'b:1b' }, {}] });
    expect(await listOllamaModels({ OLLAMA_HOST: 'http://h:1' }, { fetchImpl })).toEqual(['a:7b', 'b:1b']);
    expect(fetchImpl).toHaveBeenCalledWith('http://h:1/api/tags', expect.objectContaining({ signal: expect.anything() }));
  });
  it('throws unreachable on an HTTP error or a network error', async () => {
    await expect(listOllamaModels({}, { fetchImpl: vi.fn(async () => ({ ok: false, status: 500 })) })).rejects.toMatchObject({ code: 'unreachable' });
    await expect(listOllamaModels({}, { fetchImpl: vi.fn(async () => { throw new Error('ECONNREFUSED'); }) })).rejects.toMatchObject({ code: 'unreachable' });
  });
});
