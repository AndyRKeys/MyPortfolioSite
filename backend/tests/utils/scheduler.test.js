/**
 * Unit tests for backend/scheduler.js (#500, #605).
 *
 * The nightly AI draft job: settings come from app_settings (the admin's
 * switch and time) with AI_BLOG_SCHEDULE only as the starting value. These
 * tests never touch a real DB, GitHub or AI provider: node-cron, the pool,
 * git and fetch are mocked. The last block uses the real node-cron to check
 * rescheduling and UK time.
 *
 * Coverage:
 *   - Boot: schedule loaded from db / env / env when the db is down
 *   - Rescheduling stops the old job (never two jobs)
 *   - A run: on (draft saved), off (no AI or GitHub calls), no activity,
 *     a database error, a generation failure
 *   - The activity window: since the last run, 24 h on the first run, 7-day cap
 *   - A run at a stale time reschedules itself; overlapping runs are skipped
 *   - Commits come from origin/dev, or the local log when the fetch fails (#682)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── Mocks ─────────────────────────────────────────────────────────────────────

const scheduled = [];   // every task the mocked cron.schedule handed out

vi.mock('node-cron', () => ({
  default: {
    validate: vi.fn(() => true),
    schedule: vi.fn((expr, cb, opts) => {
      const task = { expr, cb, opts, stop: vi.fn(), destroy: vi.fn(), getNextRun: vi.fn(() => new Date('2026-12-25T23:59:00Z')) };
      scheduled.push(task);
      return task;
    }),
  },
}));

vi.mock('../../utils/aiGenerate.js', async (importOriginal) => ({ ...(await importOriginal()), generateAiBlogPost: vi.fn() }));

const db = vi.hoisted(() => ({ settings: {}, fail: false, draft: { id: 99, title: 'Day 42', slug: 'day-42' } }));
const mockQuery = vi.hoisted(() => vi.fn());
vi.mock('../../db/pool.js', () => ({ pool: { query: mockQuery } }));

vi.mock('../../utils/slugify.js', () => ({
  slugify:        vi.fn((s) => s.toLowerCase().replace(/\s+/g, '-')),
  findUniqueSlug: vi.fn((pool, slug) => Promise.resolve(slug)),
}));

vi.mock('../../utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

// git (#682): `git fetch` prints nothing; `git log` gives one commit. The
// dev-days log (#696, `--format=%ct …`) gives commits on three UK days:
// 2026-12-20, 2026-12-22 and 2026-12-25 (so 2026-12-25 is Day 3)
vi.mock('child_process', () => ({
  execFileSync: vi.fn((cmd, args) => (args[0] === 'fetch' ? ''
    : args.includes('--format=%ct %h %s') ? '1798200000 abc1234 feat: test commit\n1797940800 ddd4444 x\n1797768000 eee5555 y\n'
    : 'abc1234 feat: test commit')),
}));

// ── Helpers ───────────────────────────────────────────────────────────────────

const KEYS = { enabled: 'ai_blog_schedule_enabled', time: 'ai_blog_schedule_time', lastRun: 'ai_blog_last_run', coveredUntil: 'ai_blog_covered_until' };
const NOW = new Date('2026-12-25T23:59:00Z');

function routeQuery(sql, params) {
  if (/FROM app_settings/.test(sql)) {
    if (db.fail) return Promise.reject(new Error('ECONNREFUSED'));
    return Promise.resolve({ rows: Object.entries(db.settings).map(([key, value]) => ({ key, value })) });
  }
  if (/INSERT INTO app_settings/.test(sql)) {
    for (let i = 0; i < params.length; i += 2) db.settings[params[i]] = params[i + 1];
    return Promise.resolve({ rows: [] });
  }
  if (/INSERT INTO posts/.test(sql)) return Promise.resolve({ rows: [db.draft] });
  return Promise.resolve({ rows: [] });
}

async function load() {
  vi.resetModules();
  return import('../../scheduler.js');
}

// The next fetch and git log both print nothing: no commits in the window
const noCommits = (execFileSync) => execFileSync.mockReturnValueOnce('').mockReturnValueOnce('');
// Arguments of the first git log call (the fetch comes before it)
const logArgs = (execFileSync) => execFileSync.mock.calls.find(([, args]) => args[0] === 'log')[1];
const lastRun = () => JSON.parse(db.settings[KEYS.lastRun] || 'null');
const logged = (logger, level, text) => logger[level].mock.calls.some((c) => c.some((a) => typeof a === 'string' && a.includes(text)));

// ── Tests ─────────────────────────────────────────────────────────────────────

let originalEnv;
beforeEach(() => {
  originalEnv = process.env.AI_BLOG_SCHEDULE;
  process.env.AI_BLOG_SCHEDULE = '59 23 * * *';
  scheduled.length = 0;
  db.settings = {};
  db.fail = false;
  vi.clearAllMocks();
  mockQuery.mockImplementation(routeQuery);
  // GitHub: non-ok by default so only git commits make the context
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 403 }));
});

afterEach(() => {
  if (originalEnv === undefined) delete process.env.AI_BLOG_SCHEDULE;
  else process.env.AI_BLOG_SCHEDULE = originalEnv;
  vi.unstubAllGlobals();
});

describe('startScheduler (boot)', () => {
  it('nothing saved: schedules the env time in UK time, one job, logs "from env"', async () => {
    const { startScheduler } = await load();
    const { default: cron } = await import('node-cron');
    const { logger } = await import('../../utils/logger.js');

    const task = await startScheduler();

    expect(cron.schedule).toHaveBeenCalledTimes(1);
    expect(cron.schedule).toHaveBeenCalledWith('59 23 * * *', expect.any(Function),
      expect.objectContaining({ timezone: 'Europe/London', name: 'ai-drafts', noOverlap: true }));
    expect(task).toBe(scheduled[0]);
    expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ source: 'env', enabled: true, time: '23:59' }),
      expect.stringContaining('[ai-drafts] schedule loaded from env'));
  });

  it('saved settings win over env', async () => {
    db.settings = { [KEYS.enabled]: 'true', [KEYS.time]: '09:00' };
    const { startScheduler } = await load();
    const { logger } = await import('../../utils/logger.js');
    await startScheduler();
    expect(scheduled[0].expr).toBe('0 9 * * *');
    expect(logged(logger, 'info', '[ai-drafts] schedule loaded from db')).toBe(true);
  });

  it('env off and nothing saved: the job is still registered so each run can log that it skipped', async () => {
    process.env.AI_BLOG_SCHEDULE = 'off';
    const { startScheduler } = await load();
    const task = await startScheduler();
    expect(task).not.toBeNull();
    expect(scheduled[0].expr).toBe('59 23 * * *');
  });

  it('database down at boot: schedules the env default, warns, never throws', async () => {
    db.fail = true;
    process.env.AI_BLOG_SCHEDULE = '30 6 * * *';
    const { startScheduler } = await load();
    const { logger } = await import('../../utils/logger.js');
    await expect(startScheduler()).resolves.toBeTruthy();
    expect(scheduled[0].expr).toBe('30 6 * * *');
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ err: 'ECONNREFUSED' }), expect.stringContaining('[ai-drafts]'));
  });
});

describe('scheduleDraftsJob (rescheduling)', () => {
  it('a time change stops and destroys the old job before registering the new one', async () => {
    const { scheduleDraftsJob, getDraftsJob } = await load();
    const { logger } = await import('../../utils/logger.js');
    scheduleDraftsJob('23:59');
    scheduleDraftsJob('08:15');
    expect(scheduled).toHaveLength(2);
    expect(scheduled[0].stop).toHaveBeenCalled();
    expect(scheduled[0].destroy).toHaveBeenCalled();
    expect(scheduled[1].stop).not.toHaveBeenCalled();
    expect(scheduled[1].expr).toBe('15 8 * * *');
    expect(getDraftsJob()).toMatchObject({ time: '08:15' });
    expect(logged(logger, 'info', '[ai-drafts] rescheduled')).toBe(true);
  });

  it('refuses an invalid time and keeps the current job', async () => {
    const { scheduleDraftsJob } = await load();
    scheduleDraftsJob('23:59');
    expect(() => scheduleDraftsJob('25:00')).toThrow();
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].stop).not.toHaveBeenCalled();
  });
});

describe('runScheduledDraft', () => {
  async function ready(settings = { [KEYS.enabled]: 'true', [KEYS.time]: '23:59' }) {
    db.settings = { ...settings };
    const mod = await load();
    mod.scheduleDraftsJob(settings[KEYS.time] || '23:59');
    return mod;
  }

  it('on, with activity: generates, saves a draft, records "saved" and covers up to now', async () => {
    const { runScheduledDraft } = await ready();
    const { generateAiBlogPost } = await import('../../utils/aiGenerate.js');
    const { logger } = await import('../../utils/logger.js');
    generateAiBlogPost.mockResolvedValueOnce({ title: 'Built things', body_markdown: 'body' });

    const out = await runScheduledDraft({ now: NOW });

    expect(out.result).toBe('saved');
    // One commit: a small day; 2026-12-25 is the third dev day (#696)
    expect(generateAiBlogPost).toHaveBeenCalledWith(expect.stringContaining('Commits:'), 'scheduler', { dayNumber: 3, smallDay: true });
    expect(mockQuery).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO posts'),
      ['ai-blog', 'Day 3 — Built things', 'ai-dev-day-3-2026-12-25', 'body', '2026-12-25', null]);
    expect(logged(logger, 'info', '[ai-drafts] day number — N=3 source=origin/dev')).toBe(true);
    expect(logged(logger, 'info', '[ai-drafts] run started — trigger=schedule')).toBe(true);
    expect(lastRun()).toMatchObject({ result: 'saved', draftId: 99, at: NOW.toISOString() });
    expect(db.settings[KEYS.coveredUntil]).toBe(NOW.toISOString());
    expect(logged(logger, 'info', '[ai-drafts] run started')).toBe(true);
    expect(logged(logger, 'info', '[ai-drafts] run finished')).toBe(true);
  });

  it('off: no GitHub, git or AI calls, no draft, logs and records the skip', async () => {
    const { runScheduledDraft } = await ready({ [KEYS.enabled]: 'false', [KEYS.time]: '23:59' });
    const { generateAiBlogPost } = await import('../../utils/aiGenerate.js');
    const { execFileSync } = await import('child_process');
    const { logger } = await import('../../utils/logger.js');

    const out = await runScheduledDraft({ now: NOW });

    expect(out.result).toBe('off');
    expect(fetch).not.toHaveBeenCalled();
    expect(execFileSync).not.toHaveBeenCalled();
    expect(generateAiBlogPost).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalledWith(expect.stringContaining('INSERT INTO posts'), expect.anything());
    expect(logged(logger, 'info', '[ai-drafts] run skipped — switched off')).toBe(true);
    expect(lastRun()).toMatchObject({ result: 'off' });
    expect(db.settings[KEYS.coveredUntil]).toBeUndefined();
  });

  it('nothing saved and env off: skipped like a saved off', async () => {
    process.env.AI_BLOG_SCHEDULE = 'off';
    const { runScheduledDraft } = await ready({});
    const { generateAiBlogPost } = await import('../../utils/aiGenerate.js');
    expect((await runScheduledDraft({ now: NOW })).result).toBe('off');
    expect(generateAiBlogPost).not.toHaveBeenCalled();
  });

  it('nothing saved and env daily: runs (today\'s behaviour)', async () => {
    const { runScheduledDraft } = await ready({});
    const { generateAiBlogPost } = await import('../../utils/aiGenerate.js');
    generateAiBlogPost.mockResolvedValueOnce({ title: 'T', body_markdown: 'b' });
    expect((await runScheduledDraft({ now: NOW })).result).toBe('saved');
  });

  it('database error reading the settings: skips the run with the reason, no AI or GitHub calls', async () => {
    const { runScheduledDraft } = await ready();
    const { generateAiBlogPost } = await import('../../utils/aiGenerate.js');
    const { logger } = await import('../../utils/logger.js');
    db.fail = true;

    const out = await runScheduledDraft({ now: NOW });

    expect(out.result).toBe('settings-unreadable');
    expect(fetch).not.toHaveBeenCalled();
    expect(generateAiBlogPost).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ err: 'ECONNREFUSED' }),
      expect.stringContaining('[ai-drafts] run skipped — could not read settings'));
  });

  it('no activity: no AI call, records "no-activity" and still advances covered-until', async () => {
    const { runScheduledDraft } = await ready();
    const { execFileSync } = await import('child_process');
    const { generateAiBlogPost } = await import('../../utils/aiGenerate.js');
    noCommits(execFileSync);

    const out = await runScheduledDraft({ now: NOW });

    expect(out.result).toBe('no-activity');
    expect(generateAiBlogPost).not.toHaveBeenCalled();
    expect(lastRun()).toMatchObject({ result: 'no-activity' });
    expect(db.settings[KEYS.coveredUntil]).toBe(NOW.toISOString());
  });

  it('generation fails: records "failed", logs, does not throw, leaves covered-until for a retry', async () => {
    const before = '2026-12-24T23:59:00.000Z';
    const { runScheduledDraft } = await ready({ [KEYS.enabled]: 'true', [KEYS.time]: '23:59', [KEYS.coveredUntil]: before });
    const { generateAiBlogPost } = await import('../../utils/aiGenerate.js');
    const { logger } = await import('../../utils/logger.js');
    generateAiBlogPost.mockRejectedValueOnce(new Error('No AI provider available'));

    const out = await runScheduledDraft({ now: NOW });

    expect(out.result).toBe('failed');
    expect(lastRun()).toMatchObject({ result: 'failed', error: 'No AI provider available' });
    expect(db.settings[KEYS.coveredUntil]).toBe(before);
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ err: 'No AI provider available' }),
      expect.stringContaining('[ai-drafts] run failed'));
  });

  it('activity window starts where the last run stopped (time moved from 23:59 to 09:00)', async () => {
    const covered = '2026-12-24T23:59:00.000Z';
    const { runScheduledDraft } = await ready({ [KEYS.enabled]: 'true', [KEYS.time]: '09:00', [KEYS.coveredUntil]: covered });
    const { execFileSync } = await import('child_process');
    noCommits(execFileSync);
    const now = new Date('2026-12-26T09:00:00Z');

    await runScheduledDraft({ now });

    const args = logArgs(execFileSync);
    expect(args).toContain(`--since=${covered}`);
    expect(args).toContain(`--until=${now.toISOString()}`);
  });

  it('a run always covers the whole UK day, even after an earlier run that day (deleted draft, Draft now again)', async () => {
    const { runScheduledDraft } = await ready({ [KEYS.enabled]: 'true', [KEYS.time]: '23:59', [KEYS.coveredUntil]: '2026-12-26T10:27:48.274Z' });
    const { execFileSync } = await import('child_process');
    noCommits(execFileSync);
    await runScheduledDraft({ now: new Date('2026-12-26T11:14:12Z'), trigger: 'button' });
    expect(logArgs(execFileSync)).toContain('--since=2026-12-26T00:00:00.000Z');   // UK midnight (GMT)
  });

  it('the whole-day window uses UK midnight in summer time (23:00 UTC the day before)', async () => {
    const { runScheduledDraft } = await ready({ [KEYS.enabled]: 'true', [KEYS.time]: '23:59', [KEYS.coveredUntil]: '2026-07-10T12:00:00.000Z' });
    const { execFileSync } = await import('child_process');
    noCommits(execFileSync);
    await runScheduledDraft({ now: new Date('2026-07-10T15:00:00Z') });
    expect(logArgs(execFileSync)).toContain('--since=2026-07-09T23:00:00.000Z');   // 00:00 BST
  });

  it('first run ever covers the last 24 hours', async () => {
    const { runScheduledDraft } = await ready();
    const { execFileSync } = await import('child_process');
    noCommits(execFileSync);
    await runScheduledDraft({ now: NOW });
    expect(logArgs(execFileSync)).toContain('--since=2026-12-24T23:59:00.000Z');
  });

  it('a long gap is capped at 7 days', async () => {
    const { runScheduledDraft } = await ready({ [KEYS.enabled]: 'true', [KEYS.time]: '23:59', [KEYS.coveredUntil]: '2026-10-01T00:00:00.000Z' });
    const { execFileSync } = await import('child_process');
    noCommits(execFileSync);
    await runScheduledDraft({ now: NOW });
    expect(logArgs(execFileSync)).toContain('--since=2026-12-18T23:59:00.000Z');
  });

  it('only PRs merged inside the window count', async () => {
    const { runScheduledDraft } = await ready({ [KEYS.enabled]: 'true', [KEYS.time]: '23:59', [KEYS.coveredUntil]: '2026-12-25T09:00:00.000Z' });
    const { execFileSync } = await import('child_process');
    const { generateAiBlogPost } = await import('../../utils/aiGenerate.js');
    noCommits(execFileSync);
    fetch.mockResolvedValueOnce({ ok: true, json: async () => ([
      { number: 1, title: 'before window', merged_at: '2026-12-24T23:59:59Z' },   // before UK midnight, the window's start
      { number: 2, title: 'inside window', merged_at: '2026-12-25T12:00:00Z' },
      { number: 3, title: 'closed unmerged', merged_at: null },
    ]) });
    generateAiBlogPost.mockResolvedValueOnce({ title: 'T', body_markdown: 'b' });

    await runScheduledDraft({ now: NOW });

    const context = generateAiBlogPost.mock.calls[0][0];
    expect(context).toContain('#2: inside window');
    expect(context).not.toContain('before window');
    expect(context).not.toContain('closed unmerged');
  });

  it('reads commits from origin/dev and logs the source and count (#682)', async () => {
    const { runScheduledDraft } = await ready();
    const { execFileSync } = await import('child_process');
    const { generateAiBlogPost } = await import('../../utils/aiGenerate.js');
    const { logger } = await import('../../utils/logger.js');
    generateAiBlogPost.mockResolvedValueOnce({ title: 'T', body_markdown: 'b' });

    await runScheduledDraft({ now: NOW });

    expect(execFileSync.mock.calls[0][1]).toEqual(['fetch', '--quiet', '--no-tags', 'origin', '+refs/heads/dev:refs/remotes/origin/dev']);
    expect(logArgs(execFileSync)[1]).toBe('origin/dev');
    expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ commitSource: 'origin/dev', commitCount: 1, prCount: 0 }),
      expect.stringContaining('[ai-drafts] activity collected — 1 commit(s) from origin/dev'));
  });

  it('a failed fetch still makes a draft from the local log, with a [ai-drafts] warning (#682)', async () => {
    const { runScheduledDraft } = await ready();
    const { execFileSync } = await import('child_process');
    const { generateAiBlogPost } = await import('../../utils/aiGenerate.js');
    const { logger } = await import('../../utils/logger.js');
    execFileSync.mockImplementationOnce(() => { throw Object.assign(new Error('Command failed: git fetch'), { status: 128, stderr: 'fatal: Could not resolve host: github.com' }); });
    generateAiBlogPost.mockResolvedValueOnce({ title: 'Day 43', body_markdown: 'b' });

    const out = await runScheduledDraft({ now: NOW });

    expect(out.result).toBe('saved');
    expect(logArgs(execFileSync)[1]).toBe('HEAD');
    expect(generateAiBlogPost).toHaveBeenCalledWith(expect.stringContaining('abc1234 feat: test commit'), 'scheduler', expect.any(Object));
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ step: 'fetch', reason: expect.stringContaining('Could not resolve host') }),
      expect.stringContaining('[ai-drafts] could not read origin/dev — falling back to the local checkout'));
    expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ commitSource: 'local', commitCount: 1 }),
      expect.stringContaining('[ai-drafts] activity collected'));
  });

  it('a run at a time that no longer matches the saved one reschedules itself and skips', async () => {
    const { runScheduledDraft, getDraftsJob } = await ready({ [KEYS.enabled]: 'true', [KEYS.time]: '23:59' });
    const { generateAiBlogPost } = await import('../../utils/aiGenerate.js');
    db.settings[KEYS.time] = '07:00';   // e.g. saved while the boot read failed

    const out = await runScheduledDraft({ now: NOW });

    expect(out.result).toBe('rescheduled');
    expect(generateAiBlogPost).not.toHaveBeenCalled();
    expect(getDraftsJob().time).toBe('07:00');
    expect(scheduled[0].destroy).toHaveBeenCalled();
  });

  it('a second run while one is still going is skipped', async () => {
    const { runScheduledDraft } = await ready();
    const { generateAiBlogPost } = await import('../../utils/aiGenerate.js');
    let release;
    generateAiBlogPost.mockImplementationOnce(() => new Promise((r) => { release = r; }));

    const first = runScheduledDraft({ now: NOW });
    await vi.waitFor(() => expect(generateAiBlogPost).toHaveBeenCalled());
    const second = await runScheduledDraft({ now: NOW });
    release({ title: 'T', body_markdown: 'b' });
    await first;

    expect(second.result).toBe('overlap');
    expect(generateAiBlogPost).toHaveBeenCalledTimes(1);
  });

  // ── Draft now (#696) and real day numbers
  it('Draft now (trigger=button) runs even when switched off, and logs the trigger', async () => {
    const { runScheduledDraft } = await ready({ [KEYS.enabled]: 'false', [KEYS.time]: '23:59' });
    const { generateAiBlogPost } = await import('../../utils/aiGenerate.js');
    const { logger } = await import('../../utils/logger.js');
    generateAiBlogPost.mockResolvedValueOnce({ title: 'Manual run', body_markdown: 'b' });

    const out = await runScheduledDraft({ now: NOW, trigger: 'button' });

    expect(out.result).toBe('saved');
    expect(logged(logger, 'info', 'Draft now runs anyway')).toBe(true);
    expect(logged(logger, 'info', '[ai-drafts] run started — trigger=button')).toBe(true);
    expect(db.settings[KEYS.coveredUntil]).toBe(NOW.toISOString());   // the next nightly starts here
  });

  it('Draft now ignores a stale job time (the reschedule check is for the timer only)', async () => {
    const { runScheduledDraft } = await ready({ [KEYS.enabled]: 'true', [KEYS.time]: '23:59' });
    const { generateAiBlogPost } = await import('../../utils/aiGenerate.js');
    db.settings[KEYS.time] = '07:00';
    generateAiBlogPost.mockResolvedValueOnce({ title: 'x', body_markdown: 'b' });
    expect((await runScheduledDraft({ now: NOW, trigger: 'button' })).result).toBe('saved');
  });

  it('isDraftRunning is true during a run, whichever started it', async () => {
    const { runScheduledDraft, isDraftRunning } = await ready();
    const { generateAiBlogPost } = await import('../../utils/aiGenerate.js');
    let release;
    generateAiBlogPost.mockImplementationOnce(() => new Promise((r) => { release = r; }));
    expect(isDraftRunning()).toBe(false);
    const first = runScheduledDraft({ now: NOW, trigger: 'schedule' });
    expect(isDraftRunning()).toBe(true);   // set before the first await
    await vi.waitFor(() => expect(generateAiBlogPost).toHaveBeenCalled());
    expect((await runScheduledDraft({ now: NOW, trigger: 'button' })).result).toBe('overlap');
    release({ title: 'T', body_markdown: 'b' });
    await first;
    expect(isDraftRunning()).toBe(false);
  });

  it('more than two commits: the normal prompt, not a small day', async () => {
    const { runScheduledDraft } = await ready();
    const { execFileSync } = await import('child_process');
    const { generateAiBlogPost } = await import('../../utils/aiGenerate.js');
    execFileSync.mockReturnValueOnce('').mockReturnValueOnce('a1 one\nb2 two\nc3 three');
    generateAiBlogPost.mockResolvedValueOnce({ title: 'Busy day', body_markdown: 'b' });
    await runScheduledDraft({ now: NOW });
    expect(generateAiBlogPost.mock.calls[0][2]).toEqual({ dayNumber: 3, smallDay: false });
  });

  it('git unreadable: the title has no Day N and the slug is the usual one — never a guess', async () => {
    const { runScheduledDraft } = await ready();
    const { execFileSync } = await import('child_process');
    const { generateAiBlogPost } = await import('../../utils/aiGenerate.js');
    const { logger } = await import('../../utils/logger.js');
    // fetch fails, local log fails: no commits; a merged PR makes the activity
    const notRepo = () => { throw new Error('not a git repository'); };
    execFileSync.mockImplementationOnce(notRepo).mockImplementationOnce(notRepo);
    fetch.mockResolvedValueOnce({ ok: true, json: async () => [{ number: 7, title: 'PR', merged_at: '2026-12-25T12:00:00Z' }] });
    generateAiBlogPost.mockResolvedValueOnce({ title: 'Day 24 — Wrapping up', body_markdown: 'b' });

    expect((await runScheduledDraft({ now: NOW })).result).toBe('saved');
    expect(generateAiBlogPost.mock.calls[0][2]).toEqual({ dayNumber: null, smallDay: false });
    expect(mockQuery).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO posts'),
      ['ai-blog', 'Wrapping up', 'wrapping-up', 'b', '2026-12-25', null]);
    expect(logged(logger, 'info', '[ai-drafts] day number — N=none source=none')).toBe(true);
  });

  it('the cron callback runs the draft job', async () => {
    const { startScheduler } = await load();
    db.settings = { [KEYS.enabled]: 'false', [KEYS.time]: '23:59' };
    await startScheduler();
    await scheduled[0].cb();
    expect(lastRun()).toMatchObject({ result: 'off' });
  });
});

// ── The real node-cron (#588, #605) ───────────────────────────────────────────
// The tests above mock node-cron. These check that the installed major still
// behaves the way the scheduler relies on.

describe('node-cron as the scheduler uses it', () => {
  afterEach(() => vi.useRealTimers());

  it('validates expressions the way AI_BLOG_SCHEDULE needs', async () => {
    const { default: cron } = await vi.importActual('node-cron');
    expect(cron.validate('59 23 * * *')).toBe(true);
    expect(cron.validate('0 2 * * 1')).toBe(true);
    expect(cron.validate('not a schedule')).toBe(false);
    expect(cron.validate('61 23 * * *')).toBe(false);
  });

  it('returns a task that waits for its time, then stops', async () => {
    const { default: cron } = await vi.importActual('node-cron');
    const tick = vi.fn();
    const task = cron.schedule('59 23 * * *', tick);
    try {
      expect(typeof task.stop).toBe('function');
      expect(task.getStatus()).not.toBe('stopped');
      expect(tick).not.toHaveBeenCalled();
    } finally {
      task.stop();
      task.destroy();
    }
    expect(task.getStatus()).not.toBe('running');
  });

  it('destroy removes the task, so a reschedule leaves exactly one ai-drafts job', async () => {
    const { default: cron } = await vi.importActual('node-cron');
    const opts = { timezone: 'Europe/London', name: 'ai-drafts-test', noOverlap: true };
    const first = cron.schedule('59 23 * * *', () => {}, opts);
    first.stop();
    first.destroy();
    const second = cron.schedule('0 9 * * *', () => {}, opts);
    try {
      const live = [...cron.getTasks().values()].filter((t) => t.name === 'ai-drafts-test');
      expect(live).toHaveLength(1);
      expect(live[0]).toBe(second);
    } finally {
      second.stop();
      second.destroy();
    }
  });

  it.each([
    ['winter (GMT)', '2026-01-15T12:00:00Z', '2026-01-15T23:59:00.000Z'],
    ['summer (BST)', '2026-07-15T12:00:00Z', '2026-07-15T22:59:00.000Z'],
  ])('23:59 Europe/London fires at the right UTC instant in %s', async (_label, now, expected) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(now));
    const { default: cron } = await vi.importActual('node-cron');
    const task = cron.schedule('59 23 * * *', () => {}, { timezone: 'Europe/London' });
    try {
      expect(task.getNextRun().toISOString()).toBe(expected);
    } finally {
      task.stop();
      task.destroy();
    }
  });
});
