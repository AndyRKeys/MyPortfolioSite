/**
 * AI lab GitHub card route (#654): GET /ai-lab/github.
 * fetchRepoView is a spy; pool and audit mocked as in ai-lab.test.js.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const SECRET = 'test-admin-secret-32-chars-minimum!';

vi.mock('../../db/pool.js', () => ({ pool: { query: vi.fn().mockResolvedValue({ rows: [] }) } }));
vi.mock('../../utils/audit.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../utils/githubLab.js', () => ({ fetchRepoView: vi.fn() }));

import { createApp } from '../../app.js';
import { pool } from '../../db/pool.js';
import { fetchRepoView } from '../../utils/githubLab.js';
import { resetGithubCache } from '../../routes/ai-lab.js';

const app  = createApp();
const auth = () => `Bearer ${jwt.sign({ userId: 1 }, SECRET)}`;
const get  = () => request(app).get('/ai-lab/github').set('Authorization', auth());

const view = (over = {}) => ({
  repo: 'AndyRKeys/MyPortfolioSite', authenticated: false, fetchedAt: '2026-12-25T10:00:00.000Z',
  partial: false, detailsLimited: false, issues: [{ number: 1, title: 'An issue' }], pulls: [],
  ...over,
});

const T0 = new Date('2026-12-25T10:00:00Z').getTime();
const at = (ms) => vi.setSystemTime(T0 + ms);

beforeEach(() => {
  process.env.JWT_SECRET = SECRET;
  delete process.env.GITHUB_READ_TOKEN;
  vi.clearAllMocks();
  pool.query.mockResolvedValue({ rows: [] });
  fetchRepoView.mockResolvedValue(view());
  resetGithubCache();
  // Fake Date only, so supertest's real timers keep working
  vi.useFakeTimers({ toFake: ['Date'] });
  at(0);
});
afterEach(() => {
  vi.useRealTimers();
  delete process.env.JWT_SECRET;
  delete process.env.GITHUB_READ_TOKEN;
});

describe('GET /ai-lab/github', () => {
  it('returns 401 without a JWT and never calls GitHub', async () => {
    const res = await request(app).get('/ai-lab/github');
    expect(res.status).toBe(401);
    expect(fetchRepoView).not.toHaveBeenCalled();
  });

  it('serves the view, then the cached copy within the TTL', async () => {
    const first = await get();
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ ...view(), cached: false });

    at(30 * 1000);
    const second = await get();
    expect(second.status).toBe(200);
    expect(second.body).toEqual({ ...view(), cached: true });
    expect(fetchRepoView).toHaveBeenCalledTimes(1);
  });

  it('sends Cache-Control: no-store', async () => {
    const res = await get();
    expect(res.headers['cache-control']).toContain('no-store');
  });

  it('passes GITHUB_READ_TOKEN to fetchRepoView', async () => {
    process.env.GITHUB_READ_TOKEN = 't0k';
    await get();
    expect(fetchRepoView).toHaveBeenCalledWith({ token: 't0k' });
  });

  it.each([
    ['unset', undefined],
    ['blank', '  '],
  ])('passes token undefined when GITHUB_READ_TOKEN is %s', async (_label, value) => {
    if (value !== undefined) process.env.GITHUB_READ_TOKEN = value;
    await get();
    expect(fetchRepoView).toHaveBeenCalledWith({ token: undefined });
  });

  it('caches a full result 60 s with a token', async () => {
    process.env.GITHUB_READ_TOKEN = 't0k';
    fetchRepoView.mockResolvedValue(view({ authenticated: true }));
    await get();
    at(59 * 1000);
    await get();
    expect(fetchRepoView).toHaveBeenCalledTimes(1);
    at(61 * 1000);
    expect((await get()).body.cached).toBe(false);
    expect(fetchRepoView).toHaveBeenCalledTimes(2);
  });

  it('refetches a partial result after 61 s even with no token', async () => {
    fetchRepoView.mockResolvedValue(view({ partial: true }));
    await get();
    at(61 * 1000);
    const res = await get();
    expect(res.body.cached).toBe(false);
    expect(fetchRepoView).toHaveBeenCalledTimes(2);
  });

  it('keeps a full anonymous result for 10 minutes', async () => {
    await get();
    at(61 * 1000);
    expect((await get()).body.cached).toBe(true);
    expect(fetchRepoView).toHaveBeenCalledTimes(1);
    at(10 * 60 * 1000 + 1000);
    expect((await get()).body.cached).toBe(false);
    expect(fetchRepoView).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['no token', undefined],
    ['a token', 't0k'],
  ])('keeps a rate-limited partial result for 10 minutes with %s', async (_label, token) => {
    if (token) process.env.GITHUB_READ_TOKEN = token;
    fetchRepoView.mockResolvedValue(view({ authenticated: Boolean(token), partial: true, rateLimited: true }));
    await get();
    at(61 * 1000);
    expect((await get()).body.cached).toBe(true);
    expect(fetchRepoView).toHaveBeenCalledTimes(1);
    at(10 * 60 * 1000 + 1000);
    expect((await get()).body.cached).toBe(false);
    expect(fetchRepoView).toHaveBeenCalledTimes(2);
  });

  it('shares one in-flight fetch between concurrent requests on a cold cache', async () => {
    let release;
    fetchRepoView.mockImplementation(() => new Promise((resolve) => { release = () => resolve(view()); }));
    const first  = get().then((r) => r);
    const second = get().then((r) => r);
    // Let both requests reach the handler before GitHub answers
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await new Promise((r) => setTimeout(r, 50));
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(fetchRepoView).toHaveBeenCalledTimes(1);
  });

  it('clears the shared fetch after a failure so the next request tries again', async () => {
    let reject;
    fetchRepoView.mockImplementationOnce(() => new Promise((_resolve, rej) => {
      reject = () => rej(Object.assign(new Error('boom'), { status: 502 }));
    }));
    const first  = get().then((r) => r);
    const second = get().then((r) => r);
    await vi.waitFor(() => expect(reject).toBeTypeOf('function'));
    await new Promise((r) => setTimeout(r, 50));
    reject();
    const [a, b] = await Promise.all([first, second]);
    expect(a.status).toBe(502);
    expect(b.status).toBe(502);
    expect(fetchRepoView).toHaveBeenCalledTimes(1);

    const next = await get();
    expect(next.status).toBe(200);
    expect(fetchRepoView).toHaveBeenCalledTimes(2);
  });

  it('logs the error message when GitHub is unavailable', async () => {
    const { logger } = await import('../../utils/logger.js');
    const warn = vi.spyOn(logger, 'warn');
    fetchRepoView.mockRejectedValueOnce(new Error('GitHub list request failed (500) for /issues'));
    await get();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: 'GitHub list request failed (500) for /issues' }),
      '[ai-lab/github] GitHub unavailable',
    );
    warn.mockRestore();
  });

  it('answers 502 with the rate-limit hint when GitHub is rate limited', async () => {
    fetchRepoView.mockRejectedValue(Object.assign(new Error('rate limited'), { status: 502, rateLimited: true }));
    const res = await get();
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: 'GitHub rate limit reached — set GITHUB_READ_TOKEN' });
  });

  it('answers 502 on any other failure and does not cache it', async () => {
    fetchRepoView.mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 502 }));
    const res = await get();
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: 'Could not reach GitHub' });

    const next = await get();
    expect(next.status).toBe(200);
    expect(next.body.cached).toBe(false);
    expect(fetchRepoView).toHaveBeenCalledTimes(2);
  });

  // aiLabReadLimit keeps the default skip, which exempts a valid admin JWT (#415),
  // so the limit is shown without one: it runs before authenticate, so these count.
  it('answers 429 to the 61st request in the window', async () => {
    pool.query.mockResolvedValue({ rows: [{ count: 60, window_start: new Date() }] });
    expect((await request(app).get('/ai-lab/github')).status).toBe(401);
    pool.query.mockResolvedValue({ rows: [{ count: 61, window_start: new Date() }] });
    expect((await request(app).get('/ai-lab/github')).status).toBe(429);
    expect(fetchRepoView).not.toHaveBeenCalled();
  });
});
