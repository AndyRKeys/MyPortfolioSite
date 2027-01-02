/**
 * The trips model settings on the Settings page (#772): GET/PUT/DELETE
 * /trips/mail/settings. Login, the trips rate limit, no-store, validation,
 * the model checked against the models Ollama lists (and refused while
 * Ollama is down, the other fields still saved), reset to the .env
 * defaults, and the audit row with the changed fields and values.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const { mockQuery, mockLogAudit } = vi.hoisted(() => ({ mockQuery: vi.fn(), mockLogAudit: vi.fn() }));
vi.mock('../../db/pool.js', () => ({ pool: { query: mockQuery, connect: vi.fn() } }));
vi.mock('../../utils/audit.js', () => ({ logAudit: mockLogAudit }));

import { createApp } from '../../app.js';
import { logger } from '../../utils/logger.js';
import { loggedText } from '../helpers/loggedText.js';
import { TRIPS_RATE_LIMIT } from '../../utils/constants.js';

const app = createApp();
const token = jwt.sign({ userId: 'test-user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const call = (method, path) => request(app)[method](path).set('Authorization', `Bearer ${token}`);
const PATH = '/trips/mail/settings';

let tripsHits;
let saved;       // app_settings rows for the trips model keys
let spies;
let fetchMock;

function answerDb() {
  mockQuery.mockImplementation(async (sql, params) => {
    const text = String(sql);
    if (/rate_limits/.test(text)) return { rows: [{ count: params?.[1] === 'trips' ? tripsHits : 1, window_start: new Date() }] };
    if (/SELECT key, value FROM app_settings/.test(text)) {
      return { rows: Object.entries(saved).filter(([k]) => params[0].includes(k)).map(([key, value]) => ({ key, value })) };
    }
    if (/INSERT INTO app_settings/.test(text)) {
      for (let i = 0; i < params.length; i += 2) saved[params[i]] = params[i + 1];
      return { rows: [] };
    }
    if (/DELETE FROM app_settings/.test(text)) {
      for (const k of params[0]) delete saved[k];
      return { rows: [] };
    }
    return { rows: [] };
  });
}
const ollamaUp = (names = ['granite4.2:3b', 'qwen3:8b', 'sample-model:1b']) => {
  fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ models: names.map((name) => ({ name })) }) }));
  vi.stubGlobal('fetch', fetchMock);
};
const ollamaDown = () => {
  fetchMock = vi.fn(async () => { throw new Error('connect ECONNREFUSED'); });
  vi.stubGlobal('fetch', fetchMock);
};

const ENV_KEYS = ['TRIPS_OLLAMA_MODEL', 'TRIPS_OLLAMA_THINK', 'TRIPS_OLLAMA_TIMEOUT_MS', 'TRIPS_OLLAMA_CTX'];
let envBefore;
beforeEach(() => {
  envBefore = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { TRIPS_OLLAMA_MODEL: 'granite4.2:3b', TRIPS_OLLAMA_THINK: 'off', TRIPS_OLLAMA_TIMEOUT_MS: '60000', TRIPS_OLLAMA_CTX: '8192' });
  tripsHits = 1;
  saved = {};
  answerDb();
  mockLogAudit.mockReset().mockResolvedValue(undefined);
  ollamaUp();
  spies = ['debug', 'info', 'warn', 'error'].map((l) => vi.spyOn(logger, l));
});
afterEach(() => {
  for (const [k, v] of Object.entries(envBefore)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('login and limits', () => {
  it.each([['get'], ['put'], ['delete']])('%s without a token → 401, nothing read or saved', async (method) => {
    const res = await request(app)[method](PATH).send({ timeout_ms: 120000 });
    expect(res.status).toBe(401);
    expect(saved).toEqual({});
    expect(fetchMock).not.toHaveBeenCalled();
  });
  // the trips budget runs before authenticate (the admin JWT is exempt from it, as on every trips route)
  it.each([['get'], ['put'], ['delete']])('%s shares the trips rate limit: over it → 429 before the login is checked', async (method) => {
    tripsHits = TRIPS_RATE_LIMIT + 1;
    expect((await request(app)[method](PATH).send({ timeout_ms: 120000 })).status).toBe(429);
    expect(saved).toEqual({});
  });
});

describe('GET /trips/mail/settings', () => {
  it('nothing saved: the .env values, each from env, the defaults, the bounds and the models Ollama lists; no-store', async () => {
    const res = await call('get', PATH);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      model: 'granite4.2:3b', think: false, timeout_ms: 60000, ctx: 8192,
      source: { model: 'env', think: 'env', timeout_ms: 'env', ctx: 'env' },
      defaults: { model: 'granite4.2:3b', think: false, timeout_ms: 60000, ctx: 8192 },
      bounds: { timeout_ms: { min: 10000, max: 600000 }, ctx: { min: 4096, max: 32768 } },
      models: ['granite4.2:3b', 'qwen3:8b', 'sample-model:1b'],
    });
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/\/api\/tags$/);
  });

  it('saved values win and are marked saved', async () => {
    saved = { trips_ollama_timeout_ms: '300000', trips_ollama_think: 'on' };
    const res = await call('get', PATH);
    expect(res.body).toMatchObject({ think: true, timeout_ms: 300000, source: { think: 'saved', timeout_ms: 'saved', model: 'env', ctx: 'env' } });
  });

  it('Ollama down: still 200, models null with the reason', async () => {
    ollamaDown();
    const res = await call('get', PATH);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ model: 'granite4.2:3b', models: null, models_error: 'unreachable' });
    expect(loggedText(spies)).toMatch(/\[trips\/model-settings\] Ollama not answering — models=none/);
  });

  it('a database error → 500, logged', async () => {
    mockQuery.mockImplementation(async (sql) => {
      if (/rate_limits/.test(String(sql))) return { rows: [{ count: 1, window_start: new Date() }] };
      throw Object.assign(new Error('db down'), { code: '57P01' });
    });
    const res = await call('get', PATH);
    expect(res.status).toBe(500);
    expect(loggedText(spies)).toMatch(/\[trips\/model-settings\] could not read the settings/);
  });
});

describe('PUT /trips/mail/settings', () => {
  it('saves the timeout and the window, audits the changed fields and values, answers the new state', async () => {
    const res = await call('put', PATH).send({ timeout_ms: 120000, ctx: 16384 });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(saved).toEqual({ trips_ollama_timeout_ms: '120000', trips_ollama_ctx: '16384' });
    expect(res.body).toMatchObject({ timeout_ms: 120000, ctx: 16384, source: { timeout_ms: 'saved', ctx: 'saved', model: 'env' } });
    expect(mockLogAudit).toHaveBeenCalledWith(expect.anything(), 'trips.mail.settings', 'app_settings', null,
      { changed: { timeout_ms: 120000, ctx: 16384 } });
    expect(loggedText(spies)).toMatch(/\[trips\/model-settings\] saved by admin — fields=timeout_ms,ctx/);
  });

  it('saves thinking on', async () => {
    const res = await call('put', PATH).send({ think: true });
    expect(res.status).toBe(200);
    expect(saved).toEqual({ trips_ollama_think: 'on' });
  });

  it('a model Ollama lists is saved', async () => {
    const res = await call('put', PATH).send({ model: 'qwen3:8b' });
    expect(res.status).toBe(200);
    expect(saved).toEqual({ trips_ollama_model: 'qwen3:8b' });
    expect(res.body.model).toBe('qwen3:8b');
  });

  it('a model Ollama doesn\'t list → 400, nothing saved', async () => {
    const res = await call('put', PATH).send({ model: 'typo-model:3b', timeout_ms: 120000 });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/not one the host's Ollama lists/);
    expect(saved).toEqual({});
    expect(mockLogAudit).not.toHaveBeenCalled();
  });

  it('Ollama down: a model change → 503, nothing saved', async () => {
    ollamaDown();
    const res = await call('put', PATH).send({ model: 'qwen3:8b', timeout_ms: 120000 });
    expect(res.status).toBe(503);
    expect(res.body.error).toMatch(/Ollama isn't answering/);
    expect(saved).toEqual({});
  });

  it('Ollama down: the other fields still save (and the current model, unchanged, needs no check)', async () => {
    ollamaDown();
    const res = await call('put', PATH).send({ model: 'granite4.2:3b', timeout_ms: 120000 });
    expect(res.status).toBe(200);
    expect(saved).toEqual({ trips_ollama_model: 'granite4.2:3b', trips_ollama_timeout_ms: '120000' });
    expect(res.body).toMatchObject({ timeout_ms: 120000, models: null, models_error: 'unreachable' });
  });

  it.each([
    [{ timeout_ms: 9999 }], [{ timeout_ms: 600001 }], [{ timeout_ms: '60000' }],
    [{ ctx: 4095 }], [{ ctx: 40000 }], [{ think: 'yes' }], [{ model: '' }], [{ model: 'a b' }],
    [{}], [{ host: 'http://elsewhere' }], [{ timeoutMs: 60000 }],
  ])('refuses %j with 400, nothing saved', async (body) => {
    const res = await call('put', PATH).send(body);
    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe('string');
    expect(saved).toEqual({});
  });

  it('null puts one field back to its .env default', async () => {
    saved = { trips_ollama_timeout_ms: '300000', trips_ollama_ctx: '16384' };
    const res = await call('put', PATH).send({ timeout_ms: null });
    expect(res.status).toBe(200);
    expect(saved).toEqual({ trips_ollama_ctx: '16384' });
    expect(res.body).toMatchObject({ timeout_ms: 60000, source: { timeout_ms: 'env', ctx: 'saved' } });
  });
});

describe('DELETE /trips/mail/settings (Reset to .env defaults)', () => {
  it('clears every saved value, audited, and answers the .env state', async () => {
    saved = { trips_ollama_model: 'qwen3:8b', trips_ollama_think: 'on', trips_ollama_timeout_ms: '300000', trips_ollama_ctx: '16384', other_key: 'kept' };
    const res = await call('delete', PATH);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(saved).toEqual({ other_key: 'kept' });
    expect(res.body).toMatchObject({ model: 'granite4.2:3b', think: false, timeout_ms: 60000, ctx: 8192 });
    expect(Object.values(res.body.source)).toEqual(['env', 'env', 'env', 'env']);
    expect(mockLogAudit).toHaveBeenCalledWith(expect.anything(), 'trips.mail.settings', 'app_settings', null, { reset: true });
    expect(loggedText(spies)).toMatch(/\[trips\/model-settings\] reset to \.env by admin/);
  });
});
