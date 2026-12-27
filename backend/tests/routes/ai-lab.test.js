/**
 * AI lab route (#642): wake / resume through the daemon's queue folder.
 * Real temp queue dir via AI_LAB_QUEUE_DIR; pool and audit mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { loggedText } from '../helpers/loggedText.js';
import jwt from 'jsonwebtoken';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, utimesSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const SECRET = 'test-admin-secret-32-chars-minimum!';

vi.mock('../../db/pool.js', () => ({ pool: { query: vi.fn().mockResolvedValue({ rows: [] }) } }));
vi.mock('../../utils/audit.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }));

import { createApp } from '../../app.js';
import { logAudit } from '../../utils/audit.js';
import { pool } from '../../db/pool.js';
import { logger } from '../../utils/logger.js';

const app  = createApp();
const auth = () => `Bearer ${jwt.sign({ userId: 1 }, SECRET)}`;
const get  = (p) => request(app).get(p).set('Authorization', auth());
const post = (p, body) => request(app).post(p).set('Authorization', auth()).send(body);

const ID_A = '11111111-2222-4333-8444-555555555555';
const ID_OPEN = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const SECRET_TITLE = 'Top secret refactor plan';

const status = (over = {}) => ({
  version: 1, written_at: new Date().toISOString(), instance: 'x', mode: 'remote',
  session: { name: 'claude', running: true, windows: ['main', 'r-aaaaaaaa'], window_list: [{ id: '@0', name: 'main' }, { id: '@3', name: 'r-aaaaaaaa' }] },
  remote_control: true,
  recent: [
    { id: ID_A, title: SECRET_TITLE, folder: '/home/u/proj', branch: 'dev', updated_at: '2026-12-22T10:00:00Z', open: false },
    { id: ID_OPEN, title: 'Open one', folder: '/home/u/other', branch: '', updated_at: '2026-12-22T09:00:00Z', open: true },
  ],
  ...over,
});

let dir;
const writeStatus = (obj) => writeFileSync(join(dir, 'status.json'), typeof obj === 'string' ? obj : JSON.stringify(obj));
const age = (seconds) => {
  const t = (Date.now() - seconds * 1000) / 1000;
  utimesSync(join(dir, 'status.json'), t, t);
};
const triggers = () => readdirSync(dir).filter((f) => /^\d+-(wake|new|resume|close|kill)-[0-9a-f-]{36}\.json$/.test(f));

beforeEach(() => {
  process.env.JWT_SECRET = SECRET;
  dir = mkdtempSync(join(tmpdir(), 'ai-lab-'));
  process.env.AI_LAB_QUEUE_DIR = dir;
  vi.clearAllMocks();
  pool.query.mockResolvedValue({ rows: [] }); // no limiter state carries over between tests
});
afterEach(() => {
  delete process.env.JWT_SECRET;
  delete process.env.AI_LAB_QUEUE_DIR;
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('authentication', () => {
  it.each([
    ['get', '/ai-lab/status'],
    ['post', '/ai-lab/wake'],
    ['post', '/ai-lab/new'],
    ['post', '/ai-lab/close'],
    ['post', '/ai-lab/resume'],
    ['post', '/ai-lab/kill'],
    ['get', '/ai-lab/runs/abcdefgh-1234'],
  ])('%s %s returns 401 without a token', async (method, url) => {
    const res = await request(app)[method](url);
    expect(res.status).toBe(401);
  });
});

describe('GET /ai-lab/status', () => {
  it('reports not-configured when the folder is missing', async () => {
    process.env.AI_LAB_QUEUE_DIR = join(dir, 'nope');
    const res = await get('/ai-lab/status');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ configured: false, daemon: { online: false, reason: 'not-configured' }, recent: [] });
  });

  it('reports missing when there is no status file', async () => {
    const res = await get('/ai-lab/status');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ configured: true, daemon: { online: false, reason: 'missing' }, recent: [] });
  });

  it('reports stale but keeps the last list when the file is 2 minutes old', async () => {
    writeStatus(status()); age(120);
    const res = await get('/ai-lab/status');
    expect(res.body.daemon).toMatchObject({ online: false, reason: 'stale' });
    expect(res.body.session.running).toBe(false);
    expect(res.body.recent).toHaveLength(2);
  });

  it('reports invalid for unparseable JSON', async () => {
    writeStatus('{not json');
    const res = await get('/ai-lab/status');
    expect(res.body).toMatchObject({ configured: true, daemon: { online: false, reason: 'invalid' }, recent: [] });
  });

  it('returns the fresh status', async () => {
    writeStatus(status());
    const res = await get('/ai-lab/status');
    expect(res.status).toBe(200);
    expect(res.body.daemon).toMatchObject({ online: true, reason: 'ok' });
    expect(res.body).toMatchObject({ configured: true, mode: 'remote', remote_control: true });
    expect(res.body.session).toEqual({ name: 'claude', running: true, windows: ['main', 'r-aaaaaaaa'], window_list: [{ id: '@0', name: 'main' }, { id: '@3', name: 'r-aaaaaaaa' }] });
    expect(res.body.recent[0]).toEqual({
      id: ID_A, title: SECRET_TITLE, folder: '/home/u/proj', branch: 'dev', updated_at: '2026-12-22T10:00:00Z', open: false,
    });
  });

  it('drops recent entries with a bad id and unknown fields', async () => {
    writeStatus(status({ recent: [
      { id: 'not-a-uuid', title: 'bad' },
      { id: ID_A, title: 't', folder: '/f', branch: 'b', updated_at: 'u', open: false, secret: 'x' },
      'junk',
    ] }));
    const res = await get('/ai-lab/status');
    expect(res.body.recent).toEqual([{ id: ID_A, title: 't', folder: '/f', branch: 'b', updated_at: 'u', open: false }]);
  });

  it('sets Cache-Control: no-store', async () => {
    const res = await get('/ai-lab/status');
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

describe('POST /ai-lab/wake', () => {
  it('queues one atomic trigger, audits and returns 202', async () => {
    writeStatus(status());
    const res = await post('/ai-lab/wake', {});
    expect(res.status).toBe(202);
    expect(res.body.run_id).toMatch(/^[A-Za-z0-9-]{8,64}$/);
    expect(res.headers['cache-control']).toBe('no-store');

    const files = readdirSync(dir).filter((f) => f !== 'status.json');
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^\d+-wake-[0-9a-f-]{36}\.json$/);
    const body = JSON.parse(readFileSync(join(dir, files[0]), 'utf8'));
    expect(body).toEqual({
      action: 'wake', run_id: res.body.run_id, requested_at: expect.any(String), env: expect.any(String),
    });
    expect(logAudit).toHaveBeenCalledTimes(1);
    expect(logAudit).toHaveBeenCalledWith(expect.anything(), 'ai_lab.wake', 'ai_lab', null, { run_id: res.body.run_id });
  });

  it('returns 409 when the daemon status is stale', async () => {
    writeStatus(status()); age(120);
    const res = await post('/ai-lab/wake', {});
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/daemon is not running/);
    expect(triggers()).toHaveLength(0);
    expect(logAudit).not.toHaveBeenCalled();
  });

  it('returns 503 when the queue is not configured', async () => {
    process.env.AI_LAB_QUEUE_DIR = join(dir, 'nope');
    const res = await post('/ai-lab/wake', {});
    expect(res.status).toBe(503);
    expect(res.body.error).toMatch(/^Queue not configured/);
    expect(logAudit).not.toHaveBeenCalled();
  });

  it('returns 500 and audits nothing when the write fails', async () => {
    writeStatus(status());
    // A directory in the way of the rename target is not portable; make the temp name unwritable instead
    const { default: fsp } = await import('fs/promises');
    vi.spyOn(fsp, 'writeFile').mockRejectedValueOnce(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
    const res = await post('/ai-lab/wake', {});
    expect(res.status).toBe(500);
    expect(logAudit).not.toHaveBeenCalled();
    expect(triggers()).toHaveLength(0);
  });
});

describe('POST /ai-lab/new', () => {
  it('queues one atomic trigger with no input, audits and returns 202', async () => {
    writeStatus(status());
    const res = await post('/ai-lab/new', {});
    expect(res.status).toBe(202);
    expect(res.body.run_id).toMatch(/^[A-Za-z0-9-]{8,64}$/);
    expect(res.headers['cache-control']).toBe('no-store');

    const files = readdirSync(dir).filter((f) => f !== 'status.json');
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^\d+-new-[0-9a-f-]{36}\.json$/);
    const body = JSON.parse(readFileSync(join(dir, files[0]), 'utf8'));
    expect(body).toEqual({
      action: 'new', run_id: res.body.run_id, requested_at: expect.any(String), env: expect.any(String),
    });
    expect(logAudit).toHaveBeenCalledTimes(1);
    expect(logAudit).toHaveBeenCalledWith(expect.anything(), 'ai_lab.new', 'ai_lab', null, { run_id: res.body.run_id });
  });

  it('ignores anything in the body: no folder, prompt or command reaches the trigger', async () => {
    writeStatus(status());
    const res = await post('/ai-lab/new', { dir: '/etc', prompt: 'rm -rf /', session_id: ID_A });
    expect(res.status).toBe(202);
    const [file] = triggers();
    const body = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    expect(Object.keys(body).sort()).toEqual(['action', 'env', 'requested_at', 'run_id']);
  });

  it('returns 409 when the daemon status is stale', async () => {
    writeStatus(status()); age(120);
    const res = await post('/ai-lab/new', {});
    expect(res.status).toBe(409);
    expect(triggers()).toHaveLength(0);
    expect(logAudit).not.toHaveBeenCalled();
  });

  it('returns 503 when the queue is not configured', async () => {
    process.env.AI_LAB_QUEUE_DIR = join(dir, 'nope');
    const res = await post('/ai-lab/new', {});
    expect(res.status).toBe(503);
    expect(logAudit).not.toHaveBeenCalled();
  });
});

describe('ALLOW_ENVS: a daemon that does not obey this site', () => {
  let savedEnv;
  beforeEach(() => { savedEnv = process.env.DEPLOY_ENV; process.env.DEPLOY_ENV = 'dev'; });
  afterEach(() => { if (savedEnv === undefined) delete process.env.DEPLOY_ENV; else process.env.DEPLOY_ENV = savedEnv; });

  it('status says env_allowed false when this site is not listed, true when it is or no list is sent', async () => {
    writeStatus(status({ allow_envs: ['prod'] }));
    expect((await get('/ai-lab/status')).body.env_allowed).toBe(false);
    writeStatus(status({ allow_envs: ['prod', 'dev'] }));
    expect((await get('/ai-lab/status')).body.env_allowed).toBe(true);
    writeStatus(status());
    expect((await get('/ai-lab/status')).body.env_allowed).toBe(true);
  });

  it.each([
    ['/ai-lab/wake', {}],
    ['/ai-lab/new', {}],
    ['/ai-lab/kill', {}],
    ['/ai-lab/resume', { session_id: ID_A }],
    ['/ai-lab/close', { window_id: '@3' }],
  ])('%s answers 403 naming this site and queues nothing', async (path, body) => {
    writeStatus(status({ allow_envs: ['prod'] }));
    const res = await post(path, body);
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/This site \(dev\) may not control the Claude session/);
    expect(triggers()).toHaveLength(0);
    expect(logAudit).not.toHaveBeenCalled();
  });
});

describe('POST /ai-lab/close', () => {
  it('400s on a missing or malformed window id, or an extra key', async () => {
    writeStatus(status());
    for (const body of [{}, { window_id: '3' }, { window_id: '@3;rm' }, { window_id: 'main' }, { window_id: '@3', name: 'x' }]) {
      expect((await post('/ai-lab/close', body)).status).toBe(400);
    }
    expect(triggers()).toHaveLength(0);
  });

  it('404s for a window id that is not in the fresh list', async () => {
    writeStatus(status());
    const res = await post('/ai-lab/close', { window_id: '@9' });
    expect(res.status).toBe(404);
    expect(triggers()).toHaveLength(0);
    expect(logAudit).not.toHaveBeenCalled();
  });

  it('404s when the session is not running, even if a stale list names the window', async () => {
    writeStatus(status({ session: { name: 'claude', running: false, windows: [], window_list: [{ id: '@3', name: 'r-aaaaaaaa' }] } }));
    expect((await post('/ai-lab/close', { window_id: '@3' })).status).toBe(404);
  });

  it('409s and 503s like wake when the daemon is stale or the queue missing', async () => {
    writeStatus(status()); age(120);
    expect((await post('/ai-lab/close', { window_id: '@3' })).status).toBe(409);
    process.env.AI_LAB_QUEUE_DIR = join(dir, 'nope');
    expect((await post('/ai-lab/close', { window_id: '@3' })).status).toBe(503);
  });

  it('queues a listed window with its id, audits the id, name and run id', async () => {
    writeStatus(status());
    const res = await post('/ai-lab/close', { window_id: '@3' });
    expect(res.status).toBe(202);
    const [file] = triggers();
    expect(file).toMatch(/^\d+-close-[0-9a-f-]{36}\.json$/);
    const body = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    expect(body).toEqual({ action: 'close', run_id: res.body.run_id, requested_at: expect.any(String), env: expect.any(String), window_id: '@3' });
    expect(logAudit).toHaveBeenCalledWith(expect.anything(), 'ai_lab.close', 'ai_lab', '@3', { run_id: res.body.run_id, window: 'r-aaaaaaaa' });
  });
});

describe('POST /ai-lab/kill', () => {
  it('queues one atomic trigger with no session id, audits and returns 202', async () => {
    writeStatus(status());
    const res = await post('/ai-lab/kill', {});
    expect(res.status).toBe(202);
    expect(res.body.run_id).toMatch(/^[A-Za-z0-9-]{8,64}$/);
    expect(res.headers['cache-control']).toBe('no-store');

    const files = readdirSync(dir).filter((f) => f !== 'status.json');
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^\d+-kill-[0-9a-f-]{36}\.json$/);
    const body = JSON.parse(readFileSync(join(dir, files[0]), 'utf8'));
    expect(body).toEqual({
      action: 'kill', run_id: res.body.run_id, requested_at: expect.any(String), env: expect.any(String),
    });
    expect(logAudit).toHaveBeenCalledTimes(1);
    expect(logAudit).toHaveBeenCalledWith(expect.anything(), 'ai_lab.kill', 'ai_lab', null, { run_id: res.body.run_id });
  });

  it('returns 409 when the daemon status is stale', async () => {
    writeStatus(status()); age(120);
    const res = await post('/ai-lab/kill', {});
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/daemon is not running/);
    expect(triggers()).toHaveLength(0);
    expect(logAudit).not.toHaveBeenCalled();
  });

  it('returns 503 when the queue is not configured', async () => {
    process.env.AI_LAB_QUEUE_DIR = join(dir, 'nope');
    const res = await post('/ai-lab/kill', {});
    expect(res.status).toBe(503);
    expect(res.body.error).toMatch(/^Queue not configured/);
    expect(logAudit).not.toHaveBeenCalled();
  });

  it('returns 500 and audits nothing when the write fails', async () => {
    writeStatus(status());
    const { default: fsp } = await import('fs/promises');
    vi.spyOn(fsp, 'writeFile').mockRejectedValueOnce(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
    const res = await post('/ai-lab/kill', {});
    expect(res.status).toBe(500);
    expect(logAudit).not.toHaveBeenCalled();
    expect(triggers()).toHaveLength(0);
  });
});

describe('POST /ai-lab/resume', () => {
  it('400s on a missing or malformed session id', async () => {
    writeStatus(status());
    expect((await post('/ai-lab/resume', {})).status).toBe(400);
    expect((await post('/ai-lab/resume', { session_id: 'nope' })).status).toBe(400);
    expect((await post('/ai-lab/resume', { session_id: ID_OPEN.toUpperCase() })).status).toBe(400);
    expect(triggers()).toHaveLength(0);
  });

  it('400s on an unknown key', async () => {
    writeStatus(status());
    const res = await post('/ai-lab/resume', { session_id: ID_A, prompt: 'rm -rf /' });
    expect(res.status).toBe(400);
    expect(triggers()).toHaveLength(0);
  });

  it('404s for an id that is not in the fresh list', async () => {
    writeStatus(status());
    const res = await post('/ai-lab/resume', { session_id: '99999999-9999-4999-8999-999999999999' });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('Session not in the recent list');
    expect(logAudit).not.toHaveBeenCalled();
  });

  it('409s for a conversation that is already open', async () => {
    writeStatus(status());
    const res = await post('/ai-lab/resume', { session_id: ID_OPEN });
    expect(res.status).toBe(409);
    expect(triggers()).toHaveLength(0);
  });

  it('409s and 503s like wake when the daemon is stale or the queue missing', async () => {
    writeStatus(status()); age(120);
    expect((await post('/ai-lab/resume', { session_id: ID_A })).status).toBe(409);
    process.env.AI_LAB_QUEUE_DIR = join(dir, 'nope');
    expect((await post('/ai-lab/resume', { session_id: ID_A })).status).toBe(503);
  });

  it('queues a listed session with its id, audits the session id and run id', async () => {
    writeStatus(status());
    const res = await post('/ai-lab/resume', { session_id: ID_A });
    expect(res.status).toBe(202);
    const files = triggers();
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^\d+-resume-[0-9a-f-]{36}\.json$/);
    const body = JSON.parse(readFileSync(join(dir, files[0]), 'utf8'));
    expect(body).toMatchObject({ action: 'resume', run_id: res.body.run_id, session_id: ID_A });
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toHaveLength(0);
    expect(logAudit).toHaveBeenCalledWith(expect.anything(), 'ai_lab.resume', 'ai_lab', ID_A, { run_id: res.body.run_id });
  });

  it('never logs a session title', async () => {
    writeStatus(status());
    const spies = ['info', 'warn', 'error'].map((l) => vi.spyOn(logger, l));
    await post('/ai-lab/resume', { session_id: ID_A });
    await post('/ai-lab/resume', { session_id: ID_OPEN });
    await get('/ai-lab/status');
    const logged = loggedText(spies);
    expect(logged).not.toContain(SECRET_TITLE);
    expect(logged).not.toContain('Open one');
  });
});

describe('GET /ai-lab/runs/:runId', () => {
  it('400s on a bad run id', async () => {
    expect((await get('/ai-lab/runs/short')).status).toBe(400);
    expect((await get('/ai-lab/runs/bad_id_with_underscores')).status).toBe(400);
  });

  it('202s pending until the daemon writes a result', async () => {
    const res = await get('/ai-lab/runs/abcdefgh-1234');
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ pending: true });
  });

  it('200s with the result file', async () => {
    mkdirSync(join(dir, 'results'));
    const result = { run_id: 'abcdefgh-1234', action: 'wake', ok: true, message: 'started', finished_at: '2026-12-22T10:00:00Z' };
    writeFileSync(join(dir, 'results', 'abcdefgh-1234.json'), JSON.stringify(result));
    const res = await get('/ai-lab/runs/abcdefgh-1234');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(result);
  });
});

describe('rate limits apply to the admin JWT (#642 review)', () => {
  const hits = (count) => pool.query.mockResolvedValue({ rows: [{ count, window_start: new Date() }] });

  it('allows the 10th wake in the window', async () => {
    writeStatus(status());
    hits(10);
    expect((await post('/ai-lab/wake', {})).status).toBe(202);
  });

  it('answers 429 to the 11th wake in the window, even with a valid admin JWT', async () => {
    writeStatus(status());
    hits(11);
    const res = await post('/ai-lab/wake', {});
    expect(res.status).toBe(429);
    expect(triggers()).toHaveLength(0);
    expect(logAudit).not.toHaveBeenCalled();
  });

  it('answers 429 to the 11th resume too', async () => {
    writeStatus(status());
    hits(11);
    expect((await post('/ai-lab/resume', { session_id: ID_A })).status).toBe(429);
  });

  it('answers 429 to the 11th new session too', async () => {
    writeStatus(status());
    hits(11);
    const res = await post('/ai-lab/new', {});
    expect(res.status).toBe(429);
    expect(triggers()).toHaveLength(0);
    expect(logAudit).not.toHaveBeenCalled();
  });

  it('answers 429 to the 11th close too', async () => {
    writeStatus(status());
    hits(11);
    expect((await post('/ai-lab/close', { window_id: '@3' })).status).toBe(429);
    expect(triggers()).toHaveLength(0);
  });

  it('answers 429 to the 11th kill too', async () => {
    writeStatus(status());
    hits(11);
    const res = await post('/ai-lab/kill', {});
    expect(res.status).toBe(429);
    expect(triggers()).toHaveLength(0);
    expect(logAudit).not.toHaveBeenCalled();
  });

  it('keeps the read limiter owner-exempt: status still answers with a valid JWT', async () => {
    hits(9999);
    expect((await get('/ai-lab/status')).status).toBe(200);
  });
});