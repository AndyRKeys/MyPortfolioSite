/**
 * Dev sample data routes (#616): dev only (404 elsewhere, checked per request),
 * admin only, validation of the older-copies confirm, the activity log and the
 * [dev-seed] log lines. What adding and removing do to the database is tested
 * on real PostgreSQL in tests/db/devSeed.db.test.js.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

vi.mock('../../db/pool.js', () => ({ pool: { query: vi.fn().mockResolvedValue({ rows: [] }) } }));
vi.mock('../../utils/audit.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../utils/devSeed.js', () => ({
  addSampleData:     vi.fn(),
  countSampleData:   vi.fn(),
  removeSampleData:  vi.fn(),
  listOlderCopies:   vi.fn(),
  removeOlderCopies: vi.fn(),
}));

import { createApp } from '../../app.js';
import { logAudit } from '../../utils/audit.js';
import { logger } from '../../utils/logger.js';
import * as devSeed from '../../utils/devSeed.js';

const app = createApp();
const token = jwt.sign({ userId: 'test-user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const call = (method, path) => request(app)[method](path).set('Authorization', `Bearer ${token}`);
const ID = '11111111-2222-4333-8444-555555555555';

const ROUTES = [
  ['get', '/dev/seed'],
  ['post', '/dev/seed'],
  ['delete', '/dev/seed'],
  ['get', '/dev/seed/older-copies'],
  ['delete', '/dev/seed/older-copies'],
];

const ADDED = {
  added: 3, skipped: 43, failed: 0, wrong: 0, check: 'ok', due_now: 6,
  by_type: { blog: { added: 3, skipped: 15, failed: 0 } }, items: [], problems: [], warnings: [],
};
const REMOVED = { blog: 18, travel: 8, other_posts: 0, tasks: 14, notes: 6, tags: 4, total: 46 };

const originalEnv = process.env.DEPLOY_ENV;
beforeEach(() => {
  vi.clearAllMocks();
  process.env.DEPLOY_ENV = 'dev';
  devSeed.addSampleData.mockResolvedValue(ADDED);
  devSeed.countSampleData.mockResolvedValue(REMOVED);
  devSeed.removeSampleData.mockResolvedValue(REMOVED);
  devSeed.listOlderCopies.mockResolvedValue({ items: [], counts: { blog: 17, travel: 0, task: 0, note: 0, total: 17 } });
  devSeed.removeOlderCopies.mockResolvedValue({ removed: { blog: 1, travel: 0, task: 0, note: 0, total: 1 }, ignored: 0 });
});
afterEach(() => {
  if (originalEnv === undefined) delete process.env.DEPLOY_ENV;
  else process.env.DEPLOY_ENV = originalEnv;
  vi.restoreAllMocks();
});

const nothingTouched = () => {
  for (const fn of Object.values(devSeed)) expect(fn).not.toHaveBeenCalled();
  expect(logAudit).not.toHaveBeenCalled();
};

describe('dev only: 404 elsewhere, even for the admin', () => {
  it.each(['prod', 'staging', undefined])('DEPLOY_ENV=%s', async (env) => {
    if (env === undefined) delete process.env.DEPLOY_ENV;
    else process.env.DEPLOY_ENV = env;
    for (const [method, path] of ROUTES) {
      const res = await call(method, path).send({ items: [{ type: 'blog', id: ID }] });
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(res.headers['cache-control']).toBe('no-store');
    }
    // Without a login it is still 404: prod doesn't reveal the routes exist
    for (const [method, path] of ROUTES) expect((await request(app)[method](path)).status).toBe(404);
    nothingTouched();
  });

  it('is checked on every request, not when the app starts', async () => {
    expect((await call('get', '/dev/seed')).status).toBe(200);
    process.env.DEPLOY_ENV = 'prod';
    expect((await call('get', '/dev/seed')).status).toBe(404);
  });

  it('logs the refusal', async () => {
    process.env.DEPLOY_ENV = 'prod';
    const warn = vi.spyOn(logger, 'warn');
    await call('delete', '/dev/seed');
    expect(warn.mock.calls.some(([, msg]) => msg === '[dev-seed] refused — not the dev environment (404)')).toBe(true);
  });
});

describe('admin only', () => {
  it.each(ROUTES)('%s %s returns 401 without a login, touching nothing', async (method, path) => {
    const res = await request(app)[method](path).send({ items: [{ type: 'blog', id: ID }] });
    expect(res.status).toBe(401);
    expect(res.headers['cache-control']).toBe('no-store');
    nothingTouched();
  });

  it('401 for a token signed with another secret', async () => {
    const bad = jwt.sign({ userId: 'x' }, 'not-the-secret');
    expect((await request(app).post('/dev/seed').set('Authorization', `Bearer ${bad}`)).status).toBe(401);
    nothingTouched();
  });
});

describe('GET /dev/seed', () => {
  it('returns what Remove would delete and how many older copies there are', async () => {
    const res = await call('get', '/dev/seed');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ env: 'dev', sample: REMOVED, older_copies: { blog: 17, travel: 0, task: 0, note: 0, total: 17 } });
  });
});

describe('POST /dev/seed', () => {
  it('adds, records seed.add, and logs the [dev-seed] add line', async () => {
    const info = vi.spyOn(logger, 'info');
    const res = await call('post', '/dev/seed');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(ADDED);
    expect(logAudit).toHaveBeenCalledWith(expect.anything(), 'seed.add', 'seed', null,
      { added: 3, skipped: 43, failed: 0, check: 'ok', by_type: ADDED.by_type });
    expect(info.mock.calls.some(([, msg]) => msg === '[dev-seed] add — added=3 skipped=43 removed=0 failed=0 check=ok')).toBe(true);
  });

  it('returns 200 with check=failed when the read-back finds a problem (the page shows it)', async () => {
    devSeed.addSampleData.mockResolvedValue({ ...ADDED, failed: 1, check: 'failed', problems: ['Task "x" couldn\'t be added'] });
    const res = await call('post', '/dev/seed');
    expect(res.status).toBe(200);
    expect(res.body.check).toBe('failed');
  });

  it('409 while another add or remove is running', async () => {
    devSeed.addSampleData.mockRejectedValue(Object.assign(new Error('Sample data is already being added or removed — try again in a moment'), { status: 409 }));
    const res = await call('post', '/dev/seed');
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/already being added or removed/);
    expect(logAudit).not.toHaveBeenCalled();
  });

  it('500 on a database error, without its detail', async () => {
    devSeed.addSampleData.mockRejectedValue(new Error('connection refused'));
    const res = await call('post', '/dev/seed');
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('connection refused');
  });
});

describe('DELETE /dev/seed', () => {
  it('removes, records seed.remove with the counts, and logs the [dev-seed] remove line', async () => {
    const info = vi.spyOn(logger, 'info');
    const res = await call('delete', '/dev/seed');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ removed: REMOVED });
    expect(logAudit).toHaveBeenCalledWith(expect.anything(), 'seed.remove', 'seed', null, { removed: REMOVED });
    expect(info.mock.calls.some(([, msg]) => msg === '[dev-seed] remove — added=0 skipped=0 removed=46 tags=4')).toBe(true);
  });
});

describe('older copies', () => {
  it('GET lists them', async () => {
    const res = await call('get', '/dev/seed/older-copies');
    expect(res.status).toBe(200);
    expect(res.body.counts.total).toBe(17);
  });

  it('DELETE removes the confirmed ids and records it', async () => {
    const items = [{ type: 'blog', id: ID }];
    const res = await call('delete', '/dev/seed/older-copies').send({ items });
    expect(res.status).toBe(200);
    expect(devSeed.removeOlderCopies).toHaveBeenCalledWith(items);
    expect(logAudit).toHaveBeenCalledWith(expect.anything(), 'seed.remove', 'seed', null,
      { kind: 'older-copies', removed: { blog: 1, travel: 0, task: 0, note: 0, total: 1 }, ignored: 0 });
  });

  it('DELETE accepts a sample trip (#731)', async () => {
    const items = [{ type: 'trip', id: ID }];
    const res = await call('delete', '/dev/seed/older-copies').send({ items });
    expect(res.status).toBe(200);
    expect(devSeed.removeOlderCopies).toHaveBeenCalledWith(items);
  });

  it.each([
    ['no body', undefined],
    ['no items', {}],
    ['an empty list', { items: [] }],
    ['an unknown type', { items: [{ type: 'user', id: ID }] }],
    ['a non-UUID id', { items: [{ type: 'blog', id: '1 OR 1=1' }] }],
    ['an extra field', { items: [{ type: 'blog', id: ID, is_sample: false }] }],
    ['an extra top-level field', { items: [{ type: 'blog', id: ID }], all: true }],
    ['more than 2000 items', { items: Array.from({ length: 2001 }, () => ({ type: 'blog', id: ID })) }],
  ])('DELETE refuses %s with 400 and removes nothing', async (_label, body) => {
    const res = await call('delete', '/dev/seed/older-copies').send(body);
    expect(res.status).toBe(400);
    nothingTouched();
  });
});
