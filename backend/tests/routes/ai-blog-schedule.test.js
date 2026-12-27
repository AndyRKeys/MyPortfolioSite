/**
 * GET / PUT /ai-blog/schedule (#605): the nightly AI draft switch and time.
 * The scheduler is mocked so no cron job is registered and nothing is generated.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt     from 'jsonwebtoken';

const mockQuery = vi.hoisted(() => vi.fn());
vi.mock('../../db/pool.js', () => ({ pool: { query: mockQuery } }));

const defaultJob = () => ({ time: '23:59', nextRunAt: new Date('2026-12-25T23:59:00Z') });
const sched = vi.hoisted(() => ({
  scheduleDraftsJob: vi.fn(), getDraftsJob: vi.fn(), runScheduledDraft: vi.fn(), isDraftRunning: vi.fn(() => false),
}));
vi.mock('../../scheduler.js', () => sched);

vi.mock('../../utils/aiGenerate.js', async (importOriginal) => ({ ...(await importOriginal()), generateAiBlogPost: vi.fn() }));
// Day numbers (#696): no real git (in the backend container /repo is the live checkout)
vi.mock('../../utils/aiDraftsCommits.js', async (importOriginal) => ({
  ...(await importOriginal()),
  readDevDays: vi.fn(async () => ({ days: [], commitsByDay: new Map(), source: 'none' })),
}));

import { createApp } from '../../app.js';
import { generateAiBlogPost } from '../../utils/aiGenerate.js';

const app = createApp();
const token = () => jwt.sign({ userId: 'test-user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const auth = (r) => r.set('Authorization', `Bearer ${token()}`);

const settingsRows = (obj) => ({ rows: Object.entries(obj).map(([key, value]) => ({ key, value })) });
const isSettingsRead = (sql) => /SELECT key, value FROM app_settings/.test(sql);
const auditCalls = () => mockQuery.mock.calls.filter(([sql]) => /INSERT INTO audit_log/.test(sql));
const saveCalls  = () => mockQuery.mock.calls.filter(([sql]) => /INSERT INTO app_settings/.test(sql));

let stored;
beforeEach(() => {
  vi.clearAllMocks();
  sched.getDraftsJob.mockReset();
  sched.scheduleDraftsJob.mockReset();
  sched.getDraftsJob.mockImplementation(defaultJob);
  stored = {};
  process.env.AI_BLOG_SCHEDULE = '59 23 * * *';
  mockQuery.mockReset();
  mockQuery.mockImplementation((sql, params) => {
    if (isSettingsRead(sql)) return Promise.resolve(settingsRows(stored));
    if (/INSERT INTO app_settings/.test(sql)) {
      for (let i = 0; i < params.length; i += 2) stored[params[i]] = params[i + 1];
    }
    return Promise.resolve({ rows: [] });
  });
});

describe('GET /ai-blog/schedule', () => {
  it('401 without an admin login', async () => {
    const res = await request(app).get('/ai-blog/schedule');
    expect(res.status).toBe(401);
  });

  it('is not caught by the public /:slug route', async () => {
    const res = await auth(request(app).get('/ai-blog/schedule'));
    expect(res.status).toBe(200);
    expect(mockQuery.mock.calls.some(([sql]) => /FROM posts/.test(sql))).toBe(false);
  });

  it('nothing saved: the env default, source env, next run and no last run', async () => {
    const res = await auth(request(app).get('/ai-blog/schedule'));
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toMatch(/no-store/);
    expect(res.body).toEqual({
      enabled: true, time: '23:59', timezone: 'Europe/London', source: 'env',
      nextRunAt: '2026-12-25T23:59:00.000Z', lastRun: null, running: false,
    });
  });

  it('saved values win over env and survive a reload', async () => {
    stored = {
      ai_blog_schedule_enabled: 'false', ai_blog_schedule_time: '09:00',
      ai_blog_last_run: JSON.stringify({ result: 'no-activity', at: '2026-12-24T09:00:00.000Z' }),
    };
    const res = await auth(request(app).get('/ai-blog/schedule'));
    expect(res.body).toMatchObject({ enabled: false, time: '09:00', source: 'db', nextRunAt: null,
      lastRun: { result: 'no-activity', at: '2026-12-24T09:00:00.000Z' } });
  });

  it('a database error is a 500, not a guess', async () => {
    mockQuery.mockImplementation((sql) => (isSettingsRead(sql) ? Promise.reject(new Error('down')) : Promise.resolve({ rows: [] })));
    const res = await auth(request(app).get('/ai-blog/schedule'));
    expect(res.status).toBe(500);
  });
});

describe('PUT /ai-blog/schedule', () => {
  it('401 without an admin login, nothing saved', async () => {
    const res = await request(app).put('/ai-blog/schedule').send({ enabled: true, time: '09:00' });
    expect(res.status).toBe(401);
    expect(saveCalls()).toHaveLength(0);
  });

  it.each([
    [{ enabled: true, time: '25:00' }],
    [{ enabled: true, time: '9:00' }],
    [{ enabled: true, time: '0 9 * * *' }],
    [{ enabled: 'yes', time: '09:00' }],
    [{ enabled: true }],
    [{ time: '09:00' }],
    [{ enabled: true, time: '09:00', extra: 1 }],
  ])('400 for %j, nothing saved or rescheduled', async (body) => {
    const res = await auth(request(app).put('/ai-blog/schedule')).send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBeTruthy();
    expect(saveCalls()).toHaveLength(0);
    expect(sched.scheduleDraftsJob).not.toHaveBeenCalled();
  });

  it('turning off: saves, keeps the job (it logs each skipped run), audits, and returns the new view', async () => {
    const res = await auth(request(app).put('/ai-blog/schedule')).send({ enabled: false, time: '23:59' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ enabled: false, time: '23:59', source: 'db', nextRunAt: null });
    expect(stored).toMatchObject({ ai_blog_schedule_enabled: 'false', ai_blog_schedule_time: '23:59' });
    expect(sched.scheduleDraftsJob).not.toHaveBeenCalled(); // same time: the job stays as it is
    const [audit] = auditCalls();
    expect(audit[1][1]).toBe('ai_blog.schedule_update');
    // The test token's userId isn't a UUID, so audit.js records it as the actor (#683)
    expect(JSON.parse(audit[1][4])).toEqual({ actor: 'test-user', enabled: false, time: '23:59', previous: { enabled: true, time: '23:59', source: 'env' } });
  });

  it('changing the time reschedules the job in-process (no restart)', async () => {
    sched.scheduleDraftsJob.mockImplementation(() => {
      sched.getDraftsJob.mockImplementation(() => ({ time: '07:30', nextRunAt: new Date('2026-12-26T07:30:00Z') }));
    });
    const res = await auth(request(app).put('/ai-blog/schedule')).send({ enabled: true, time: '07:30' });
    expect(res.status).toBe(200);
    expect(sched.scheduleDraftsJob).toHaveBeenCalledWith('07:30');
    expect(res.body).toMatchObject({ enabled: true, time: '07:30', nextRunAt: '2026-12-26T07:30:00.000Z' });
  });

  it('a database error saving is a 500 and the job is left alone', async () => {
    mockQuery.mockImplementation((sql) => {
      if (isSettingsRead(sql)) return Promise.resolve({ rows: [] });
      if (/INSERT INTO app_settings/.test(sql)) return Promise.reject(new Error('down'));
      return Promise.resolve({ rows: [] });
    });
    const res = await auth(request(app).put('/ai-blog/schedule')).send({ enabled: true, time: '07:30' });
    expect(res.status).toBe(500);
    expect(sched.scheduleDraftsJob).not.toHaveBeenCalled();
  });

  it('does not reach PUT /:id (no post is updated)', async () => {
    await auth(request(app).put('/ai-blog/schedule')).send({ enabled: true, time: '07:30' });
    expect(mockQuery.mock.calls.some(([sql]) => /FROM posts|UPDATE posts/.test(sql))).toBe(false);
  });
});

describe('Generate with AI still works when nightly drafts are off', () => {
  it('POST /ai-blog/generate ignores the nightly switch', async () => {
    stored = { ai_blog_schedule_enabled: 'false', ai_blog_schedule_time: '23:59' };
    generateAiBlogPost.mockResolvedValueOnce({ title: 'T', body_markdown: 'b' });
    const res = await auth(request(app).post('/ai-blog/generate')).send({ context: 'x' });
    expect(res.status).toBe(202);
    // Generate with AI is a job the page polls (#703)
    let job;
    await vi.waitFor(async () => {
      job = (await auth(request(app).get(`/ai-blog/generate/${res.body.jobId}`))).body;
      expect(job.status).toBe('done');
    }, { timeout: 3000, interval: 20 });
    expect(job).toMatchObject({ title: 'T', body_markdown: 'b', dayNumber: null });
  });
});
