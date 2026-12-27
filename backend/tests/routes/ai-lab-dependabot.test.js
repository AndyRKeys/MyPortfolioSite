/**
 * AI lab Security alerts card route (#695): GET /ai-lab/dependabot.
 * fetchDependabotAlerts is a spy (the shaping is tested in
 * tests/utils/dependabotLab.test.js); pool and audit mocked as in
 * ai-lab-github.test.js.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { loggedText } from '../helpers/loggedText.js';
import jwt from 'jsonwebtoken';

const SECRET = 'test-admin-secret-32-chars-minimum!';

vi.mock('../../db/pool.js', () => ({ pool: { query: vi.fn().mockResolvedValue({ rows: [] }) } }));
vi.mock('../../utils/audit.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../utils/dependabotLab.js', async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, fetchDependabotAlerts: vi.fn() };
});

import { createApp } from '../../app.js';
import { pool } from '../../db/pool.js';
import { logger } from '../../utils/logger.js';
import { fetchDependabotAlerts, emptyView } from '../../utils/dependabotLab.js';
import { resetDependabotCache } from '../../routes/ai-lab.js';

const app  = createApp();
const auth = () => `Bearer ${jwt.sign({ userId: 1 }, SECRET)}`;
const get  = () => request(app).get('/ai-lab/dependabot').set('Authorization', auth());

const view = (over = {}) => ({
  repo: 'AndyRKeys/MyPortfolioSite', state: 'ok', fetchedAt: '2026-12-26T10:00:00.000Z',
  total: 2, limited: false, counts: { critical: 0, high: 0, medium: 2, low: 0, unknown: 0 },
  alerts: [{ number: 79, severity: 'medium', package: 'SECRET-pkg', summary: 'SECRET advisory' }],
  ...over,
});

const T0 = new Date('2026-12-26T10:00:00Z').getTime();
const at = (ms) => vi.setSystemTime(T0 + ms);

beforeEach(() => {
  process.env.JWT_SECRET = SECRET;
  process.env.GITHUB_READ_TOKEN = 't0k';
  vi.clearAllMocks();
  pool.query.mockResolvedValue({ rows: [] });
  fetchDependabotAlerts.mockResolvedValue(view());
  resetDependabotCache();
  // Fake Date only, so supertest's real timers keep working
  vi.useFakeTimers({ toFake: ['Date'] });
  at(0);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete process.env.JWT_SECRET;
  delete process.env.GITHUB_READ_TOKEN;
});

describe('GET /ai-lab/dependabot', () => {
  it('returns 401 without a JWT and never calls GitHub', async () => {
    const res = await request(app).get('/ai-lab/dependabot');
    expect(res.status).toBe(401);
    expect(fetchDependabotAlerts).not.toHaveBeenCalled();
  });

  it('sends Cache-Control: no-store', async () => {
    const res = await get();
    expect(res.headers['cache-control']).toContain('no-store');
  });

  it('passes GITHUB_READ_TOKEN, trimmed, and serves the alerts', async () => {
    process.env.GITHUB_READ_TOKEN = '  t0k  ';
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ...view(), cached: false });
    expect(fetchDependabotAlerts).toHaveBeenCalledWith({ token: 't0k' });
  });

  it.each([
    ['unset', undefined],
    ['blank', '   '],
  ])('answers state no_token when GITHUB_READ_TOKEN is %s, without calling GitHub', async (_label, value) => {
    if (value === undefined) delete process.env.GITHUB_READ_TOKEN;
    else process.env.GITHUB_READ_TOKEN = value;
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ...emptyView('no_token'), cached: false });
    expect(fetchDependabotAlerts).not.toHaveBeenCalled();
  });

  it('serves no_token even when an earlier token left a cached view', async () => {
    await get();
    delete process.env.GITHUB_READ_TOKEN;
    const res = await get();
    expect(res.body.state).toBe('no_token');
  });

  it('serves the no_access state (403/404 from GitHub) as 200 so the card can say so', async () => {
    fetchDependabotAlerts.mockResolvedValue({ ...emptyView('no_access'), githubStatus: 403, fetchedAt: '2026-12-26T10:00:00.000Z' });
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ state: 'no_access', githubStatus: 403, alerts: [] });
  });

  it('serves the cached copy within 60 s, then fetches again', async () => {
    expect((await get()).body.cached).toBe(false);
    at(59 * 1000);
    const second = await get();
    expect(second.body).toEqual({ ...view(), cached: true });
    expect(fetchDependabotAlerts).toHaveBeenCalledTimes(1);
    at(61 * 1000);
    expect((await get()).body.cached).toBe(false);
    expect(fetchDependabotAlerts).toHaveBeenCalledTimes(2);
  });

  it('shares one in-flight fetch between concurrent requests on a cold cache', async () => {
    let release;
    fetchDependabotAlerts.mockImplementation(() => new Promise((resolve) => { release = () => resolve(view()); }));
    const first  = get().then((r) => r);
    const second = get().then((r) => r);
    // Let both requests reach the handler before GitHub answers
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await new Promise((r) => setTimeout(r, 50));
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(fetchDependabotAlerts).toHaveBeenCalledTimes(1);
  });

  it('answers 502 with the rate-limit reason when GitHub is rate limited', async () => {
    fetchDependabotAlerts.mockRejectedValue(Object.assign(new Error('rl'), { status: 502, githubStatus: 403, rateLimited: true }));
    const res = await get();
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: 'GitHub rate limit reached — try again later' });
  });

  it('answers 502 naming the GitHub status, and does not cache the failure', async () => {
    fetchDependabotAlerts.mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 502, githubStatus: 500 }));
    const res = await get();
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: 'Could not reach GitHub (HTTP 500)' });

    const next = await get();
    expect(next.status).toBe(200);
    expect(next.body.cached).toBe(false);
    expect(fetchDependabotAlerts).toHaveBeenCalledTimes(2);
  });

  it('answers 502 "no response" when GitHub could not be reached at all', async () => {
    fetchDependabotAlerts.mockRejectedValue(Object.assign(new Error('net'), { status: 502, githubStatus: null }));
    const res = await get();
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: 'Could not reach GitHub (no response)' });
  });

  it('logs served with counts and GitHub unavailable with status and reason, never alert text', async () => {
    const info = vi.spyOn(logger, 'info');
    const warn = vi.spyOn(logger, 'warn');
    await get();
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ state: 'ok', cached: false, counts: view().counts }),
      '[ai-lab/dependabot] served',
    );
    resetDependabotCache();
    fetchDependabotAlerts.mockRejectedValueOnce(Object.assign(new Error('GitHub alerts request failed (500) for /dependabot/alerts'), { status: 502, githubStatus: 500 }));
    await get();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ githubStatus: 500, rateLimited: false, err: 'GitHub alerts request failed (500) for /dependabot/alerts' }),
      '[ai-lab/dependabot] GitHub unavailable',
    );
    expect(loggedText(info, warn)).not.toContain('SECRET');
  });

  // aiLabReadLimit runs before authenticate, so requests without a login count
  it('answers 429 to the 61st request in the window, before GitHub is asked', async () => {
    pool.query.mockResolvedValue({ rows: [{ count: 61, window_start: new Date() }] });
    expect((await request(app).get('/ai-lab/dependabot')).status).toBe(429);
    expect(fetchDependabotAlerts).not.toHaveBeenCalled();
  });
});
