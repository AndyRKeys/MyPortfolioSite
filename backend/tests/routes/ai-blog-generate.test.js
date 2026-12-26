/**
 * Generate with AI (#703): POST /ai-blog/generate answers 202 with a job id at
 * once, and GET /ai-blog/generate/:jobId says running, done (title and body)
 * or failed (reason and code). Generation can take minutes (git fetch, then
 * Ollama, then the Anthropic fallback), longer than nginx waits, so the page
 * polls instead of waiting on one request.
 *
 * The real route, job store and generateAiBlogPost run; faked at the edges
 * only: the database pool, git, and the model calls (global fetch).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const mockQuery = vi.hoisted(() => vi.fn());
vi.mock('../../db/pool.js', () => ({ pool: { query: mockQuery } }));
// Day numbers (#696): git faked here — in the backend container /repo is the live checkout
const devDays = vi.hoisted(() => ({ days: [], source: 'none' }));
vi.mock('../../utils/aiDraftsCommits.js', async (importOriginal) => ({
  ...(await importOriginal()),
  readDevDays: vi.fn(async () => ({ days: devDays.days, commitsByDay: new Map(), source: devDays.source })),
}));

import { createApp } from '../../app.js';
import { resetGenerateJobs, GENERATE_JOB_TTL_MS } from '../../utils/aiGenerateJobs.js';

const app = createApp();
const token = () => jwt.sign({ userId: 'test-user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const auth = (r) => r.set('Authorization', `Bearer ${token()}`);
const auditCalls = () => mockQuery.mock.calls.filter(([sql]) => /INSERT INTO audit_log/.test(sql));

const ollamaReply = (text) => ({ ok: true, json: async () => ({ message: { content: text } }) });
const down = { ok: false, status: 503, text: async () => '' };

// Start a job, then poll the way the page does until it is no longer running
async function generate(body = {}) {
  const started = await auth(request(app).post('/ai-blog/generate')).send(body);
  expect(started.status).toBe(202);
  let res;
  await vi.waitFor(async () => {
    res = await auth(request(app).get(`/ai-blog/generate/${started.body.jobId}`));
    expect(res.body.status).not.toBe('running');
  }, { timeout: 3000, interval: 20 });
  return res;
}

let savedKey;
beforeEach(() => {
  resetGenerateJobs();
  mockQuery.mockReset();
  mockQuery.mockResolvedValue({ rows: [] });
  savedKey = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  devDays.days = [];
  devDays.source = 'none';
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  if (savedKey !== undefined) process.env.ANTHROPIC_API_KEY = savedKey;
  else delete process.env.ANTHROPIC_API_KEY;
});

describe('POST /ai-blog/generate', () => {
  it('401 without a login, and nothing is generated', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const res = await request(app).post('/ai-blog/generate').send({});
    expect(res.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('202 at once with a job id, while the model is still working; audited without the context text', async () => {
    let release;
    vi.stubGlobal('fetch', vi.fn(() => new Promise((r) => { release = r; })));
    const res = await auth(request(app).post('/ai-blog/generate')).send({ context: 'secret-ish context' });
    expect(res.status).toBe(202);
    expect(res.headers['cache-control']).toMatch(/no-store/);
    expect(res.body).toMatchObject({ status: 'running', jobId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    const audit = auditCalls();
    expect(audit).toHaveLength(1);
    expect(audit[0][1]).toContain('ai_blog.generate');
    expect(JSON.stringify(audit[0][1])).not.toContain('secret-ish');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    release(ollamaReply('TITLE: x\n---\nbody'));
  });

  it('poll: running, then done with the title, body and day number', async () => {
    let release;
    vi.stubGlobal('fetch', vi.fn(() => new Promise((r) => { release = r; })));
    const started = await auth(request(app).post('/ai-blog/generate')).send({ context: 'tested ollama' });
    const poll = () => auth(request(app).get(`/ai-blog/generate/${started.body.jobId}`));

    const running = await poll();
    expect(running.status).toBe(200);
    expect(running.headers['cache-control']).toMatch(/no-store/);
    expect(running.body).toMatchObject({ status: 'running' });

    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    release(ollamaReply('TITLE: Day 5 — Ollama test\n---\n_We tested Ollama-first generation._\n'));
    let done;
    await vi.waitFor(async () => {
      done = await poll();
      expect(done.body.status).toBe('done');
    }, { timeout: 3000, interval: 20 });
    // git unreadable here: no number, and the model's invented "Day 5" is dropped (#696)
    expect(done.body).toMatchObject({ status: 'done', title: 'Ollama test', dayNumber: null, provider: 'ollama' });
    expect(done.body.body_markdown).toContain('_We tested Ollama-first generation._');
  });

  it('done via the Anthropic fallback when Ollama is down', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    vi.stubGlobal('fetch', async (url) => (String(url).includes('11434') ? down
      : { ok: true, json: async () => ({ content: [{ text: 'TITLE: Metrics feature\n---\n_We added metrics._' }] }) }));
    const res = await generate({ context: 'worked on metrics' });
    expect(res.body).toMatchObject({ status: 'done', title: 'Metrics feature', provider: 'anthropic' });
  });

  it("uses today's real dev-day number (#696): the prompt gets it, the title is \"Day N — …\"", async () => {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());
    devDays.days = ['2026-05-02', '2026-05-03', today];
    devDays.source = 'origin/dev';
    let prompt = '';
    vi.stubGlobal('fetch', async (url, opts) => {
      prompt = JSON.parse(opts.body).messages[1].content;
      return ollamaReply('TITLE: Day 15 — Real numbers\n---\nbody');
    });
    const res = await generate({ context: 'day numbers' });
    expect(res.body).toMatchObject({ status: 'done', title: 'Day 3 — Real numbers', dayNumber: 3 });
    expect(prompt).toContain('This post is Day 3 of the project');
  });

  it('today has no commit on dev yet: no Day N in the title, never a guess (#696)', async () => {
    devDays.days = ['2026-05-02'];
    devDays.source = 'origin/dev';
    vi.stubGlobal('fetch', async () => ollamaReply('TITLE: Day 9 — Early start\n---\nbody'));
    const res = await generate();
    expect(res.body).toMatchObject({ status: 'done', title: 'Early start', dayNumber: null });
  });

  it('failed with code 503 when no provider is available (Ollama down, no Anthropic key)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(down));
    const res = await generate();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'failed', code: 503 });
    expect(res.body.reason).toMatch(/No AI provider available/);
  });

  it('failed with code 502 when the Anthropic API answers with an error', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500, text: async () => 'Internal Server Error' }));
    const res = await generate({ context: 'worked on metrics' });
    expect(res.body).toMatchObject({ status: 'failed', code: 502 });
    expect(res.body.reason).toMatch(/AI generation failed/);
  });

  it('failed with code 500 and a generic reason for an unexpected error (no internals leaked)', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    vi.stubGlobal('fetch', async (url) => {
      if (String(url).includes('11434')) return down;
      throw new Error('connect ECONNREFUSED 10.0.0.1:443 internal detail');
    });
    const res = await generate();
    expect(res.body).toMatchObject({ status: 'failed', code: 500 });
    expect(res.body.reason).not.toMatch(/ECONNREFUSED/);
  });

  it('409 with the running job id while one is running; nothing else starts and it is not audited', async () => {
    let release;
    const fetchSpy = vi.fn(() => new Promise((r) => { release = r; }));
    vi.stubGlobal('fetch', fetchSpy);
    const first = await auth(request(app).post('/ai-blog/generate')).send({});
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    const second = await auth(request(app).post('/ai-blog/generate')).send({});
    expect(second.status).toBe(409);
    expect(second.body).toMatchObject({ jobId: first.body.jobId });
    expect(second.body.error).toMatch(/already/);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(auditCalls()).toHaveLength(1);
    release(ollamaReply('TITLE: x\n---\nbody'));
    // Once it has finished, a new one can start
    await vi.waitFor(async () => {
      const r = await auth(request(app).get(`/ai-blog/generate/${first.body.jobId}`));
      expect(r.body.status).toBe('done');
    }, { timeout: 3000, interval: 20 });
    vi.stubGlobal('fetch', async () => ollamaReply('TITLE: y\n---\nbody'));
    expect((await auth(request(app).post('/ai-blog/generate')).send({})).status).toBe(202);
  });
});

describe('GET /ai-blog/generate/:jobId', () => {
  it('401 without a login', async () => {
    const res = await request(app).get('/ai-blog/generate/00000000-0000-4000-8000-000000000000');
    expect(res.status).toBe(401);
  });

  it('404 for an unknown job id', async () => {
    const res = await auth(request(app).get('/ai-blog/generate/00000000-0000-4000-8000-000000000000'));
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/not found|expired/i);
  });

  it('404 once a finished job has expired', async () => {
    vi.stubGlobal('fetch', async () => ollamaReply('TITLE: x\n---\nbody'));
    const done = await generate();
    expect(done.body.status).toBe('done');
    const jobId = done.req.path.split('/').pop();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + GENERATE_JOB_TTL_MS + 1000);
    const res = await auth(request(app).get(`/ai-blog/generate/${jobId}`));
    expect(res.status).toBe(404);
  });
});
