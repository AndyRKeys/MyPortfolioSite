/**
 * POST /ai-blog/schedule/run-now — the Draft now button (#696).
 *
 * Uses the real scheduler (runScheduledDraft, the running flag, the run
 * record) behind the real route. Faked at the edges only: the database pool,
 * git (in the backend container /repo is the live checkout), GitHub and the
 * AI model.
 *
 * The route answers 202 at once and the run goes on in the background; the
 * card then polls GET /schedule until running is false and shows lastRun.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const mockQuery = vi.hoisted(() => vi.fn());
vi.mock('../../db/pool.js', () => ({ pool: { query: mockQuery } }));

const git = vi.hoisted(() => ({ commits: 'abc1234 feat: built a thing' }));
vi.mock('../../utils/aiDraftsCommits.js', async (importOriginal) => ({
  ...(await importOriginal()),
  collectDraftCommits: vi.fn(async () => ({ commits: git.commits, source: 'origin/dev', count: git.commits ? 1 : 0 })),
  readDevDays: vi.fn(async () => ({ days: ['2026-05-02'], commitsByDay: new Map(), source: 'origin/dev' })),
}));

vi.mock('../../utils/aiGenerate.js', async (importOriginal) => ({ ...(await importOriginal()), generateAiBlogPost: vi.fn() }));

import { createApp } from '../../app.js';
import { generateAiBlogPost } from '../../utils/aiGenerate.js';

const app = createApp();
const token = () => jwt.sign({ userId: 'test-user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const auth = (r) => r.set('Authorization', `Bearer ${token()}`);

let stored;
const auditCalls = () => mockQuery.mock.calls.filter(([sql]) => /INSERT INTO audit_log/.test(sql));
const postInserts = () => mockQuery.mock.calls.filter(([sql]) => /INSERT INTO posts/.test(sql));

// Poll GET /schedule the way the card does, until the run is over
async function finished() {
  let body;
  await vi.waitFor(async () => {
    body = (await auth(request(app).get('/ai-blog/schedule'))).body;
    expect(body.running).toBe(false);
  }, { timeout: 3000, interval: 20 });
  return body;
}

beforeEach(() => {
  vi.clearAllMocks();
  git.commits = 'abc1234 feat: built a thing';
  stored = { ai_blog_schedule_enabled: 'true', ai_blog_schedule_time: '23:59' };
  mockQuery.mockReset();
  mockQuery.mockImplementation((sql, params) => {
    if (/SELECT key, value FROM app_settings/.test(sql)) {
      return Promise.resolve({ rows: Object.entries(stored).map(([key, value]) => ({ key, value })) });
    }
    if (/INSERT INTO app_settings/.test(sql)) {
      for (let i = 0; i < params.length; i += 2) stored[params[i]] = params[i + 1];
      return Promise.resolve({ rows: [] });
    }
    if (/INSERT INTO posts/.test(sql)) return Promise.resolve({ rows: [{ id: 321, title: params[1], slug: params[2] }] });
    return Promise.resolve({ rows: [] });
  });
  // GitHub: no merged PRs
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 403 }));
});

describe('POST /ai-blog/schedule/run-now', () => {
  it('401 without an admin login, and nothing runs', async () => {
    const res = await request(app).post('/ai-blog/schedule/run-now');
    expect(res.status).toBe(401);
    expect(generateAiBlogPost).not.toHaveBeenCalled();
  });

  it('saved: 202 at once with running true, then lastRun says saved with the draft id; audited', async () => {
    generateAiBlogPost.mockResolvedValueOnce({ title: 'Button draft', body_markdown: 'body' });
    const res = await auth(request(app).post('/ai-blog/schedule/run-now'));
    expect(res.status).toBe(202);
    expect(res.headers['cache-control']).toMatch(/no-store/);
    expect(res.body).toMatchObject({ started: true, running: true, startedAt: expect.any(String) });

    const view = await finished();
    expect(view.lastRun).toMatchObject({ result: 'saved', draftId: 321, at: res.body.startedAt });
    expect(postInserts()).toHaveLength(1);
    const audit = auditCalls();
    expect(audit).toHaveLength(1);
    expect(audit[0][1]).toContain('ai_blog.draft_now');
  });

  it('skipped: no activity since the last run — no AI call, lastRun no-activity', async () => {
    git.commits = '';
    const res = await auth(request(app).post('/ai-blog/schedule/run-now'));
    expect(res.status).toBe(202);
    const view = await finished();
    expect(view.lastRun).toMatchObject({ result: 'no-activity' });
    expect(generateAiBlogPost).not.toHaveBeenCalled();
  });

  it('failed: the reason is recorded in lastRun', async () => {
    generateAiBlogPost.mockRejectedValueOnce(new Error('No AI provider available'));
    await auth(request(app).post('/ai-blog/schedule/run-now'));
    const view = await finished();
    expect(view.lastRun).toMatchObject({ result: 'failed', error: 'No AI provider available' });
    expect(postInserts()).toHaveLength(0);
  });

  it('409 while a run is in progress: starts nothing, not audited', async () => {
    let release;
    generateAiBlogPost.mockImplementationOnce(() => new Promise((r) => { release = r; }));
    expect((await auth(request(app).post('/ai-blog/schedule/run-now'))).status).toBe(202);
    await vi.waitFor(() => expect(generateAiBlogPost).toHaveBeenCalled());

    const busy = await auth(request(app).post('/ai-blog/schedule/run-now'));
    expect(busy.status).toBe(409);
    expect(busy.body.error).toMatch(/already in progress/);
    expect((await auth(request(app).get('/ai-blog/schedule'))).body.running).toBe(true);

    release({ title: 'x', body_markdown: 'b' });
    await finished();
    expect(generateAiBlogPost).toHaveBeenCalledTimes(1);
    expect(auditCalls()).toHaveLength(1);
  });

  it('runs even when the nightly switch is off (the switch only controls the schedule)', async () => {
    stored.ai_blog_schedule_enabled = 'false';
    generateAiBlogPost.mockResolvedValueOnce({ title: 'Off but asked for', body_markdown: 'b' });
    await auth(request(app).post('/ai-blog/schedule/run-now'));
    const view = await finished();
    expect(view.enabled).toBe(false);
    expect(view.lastRun).toMatchObject({ result: 'saved' });
  });
});
