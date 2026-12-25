/**
 * collectDraftCommits (#682): the commits a nightly AI draft is written from.
 *
 * /repo is the live deploy checkout (main on prod), so the job fetches dev
 * and reads origin/dev; on any failure it falls back to the local HEAD log
 * with a [ai-drafts] warning. It must only fetch and read: never check out,
 * reset or otherwise change the working tree.
 *
 * git is faked at the execFileSync boundary here (a real fetch needs the
 * network); aiDraftsCommits.git.test.js runs the real git binary against a
 * local "origin".
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('child_process', () => ({ execFileSync: vi.fn() }));
vi.mock('../../utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

const { execFileSync } = await import('child_process');
const { logger } = await import('../../utils/logger.js');
const { collectDraftCommits, DRAFTS_GIT_BRANCH } = await import('../../utils/aiDraftsCommits.js');

const SINCE = new Date('2026-12-24T23:59:00Z');
const UNTIL = new Date('2026-12-25T23:59:00Z');
const REPO  = '/nonexistent-repo-for-tests';

// Fake git: answer by subcommand + ref. A value that is an Error is thrown.
function fakeGit({ fetch = '', originLog = '', localLog = '' } = {}) {
  execFileSync.mockImplementation((cmd, args) => {
    const answer = args[0] === 'fetch' ? fetch
      : args[0] === 'log' && args.includes('origin/dev') ? originLog
      : args[0] === 'log' && args.includes('HEAD') ? localLog
      : new Error(`unexpected git ${args.join(' ')}`);
    if (answer instanceof Error) throw answer;
    return answer;
  });
}

function gitError(message, extra = {}) {
  return Object.assign(new Error(message), extra);
}

beforeEach(() => vi.clearAllMocks());

describe('collectDraftCommits', () => {
  it('fetches dev and reads origin/dev — prod sees commits made on dev', async () => {
    fakeGit({ originLog: 'aaa1111 feat: made on dev today\nbbb2222 fix: also dev\n' });
    const r = await collectDraftCommits(SINCE, UNTIL, { repoDir: REPO });

    expect(r).toEqual({ commits: 'aaa1111 feat: made on dev today\nbbb2222 fix: also dev', source: 'origin/dev', count: 2 });
    expect(DRAFTS_GIT_BRANCH).toBe('dev');

    const [fetchCall, logCall] = execFileSync.mock.calls;
    expect(fetchCall[0]).toBe('git');
    expect(fetchCall[1]).toEqual(['fetch', '--quiet', '--no-tags', 'origin', '+refs/heads/dev:refs/remotes/origin/dev']);
    expect(fetchCall[2]).toMatchObject({ cwd: REPO, encoding: 'utf8', timeout: expect.any(Number) });
    expect(logCall[1]).toEqual(['log', 'origin/dev', '--since=2026-12-24T23:59:00.000Z', '--until=2026-12-25T23:59:00.000Z', '--format=%h %s']);
    expect(logCall[2]).toMatchObject({ cwd: REPO, timeout: expect.any(Number) });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('only ever fetches and logs — never checkout, reset, pull, merge or switch', async () => {
    fakeGit({ fetch: gitError('Command failed: git fetch'), localLog: 'ccc3333 local\n' });
    await collectDraftCommits(SINCE, UNTIL, { repoDir: REPO });
    fakeGit({ originLog: 'aaa1111 x\n' });
    await collectDraftCommits(SINCE, UNTIL, { repoDir: REPO });
    for (const [cmd, args] of execFileSync.mock.calls) {
      expect(cmd).toBe('git');
      expect(['fetch', 'log']).toContain(args[0]);
    }
  });

  it('fetch fails: falls back to the local HEAD log, warns with the reason (credentials stripped)', async () => {
    fakeGit({
      fetch: gitError('Command failed: git fetch', {
        status: 128,
        stderr: 'fatal: unable to access \'https://user:s3cret@github.com/x/y.git/\': Could not resolve host: github.com\n',
      }),
      localLog: 'ccc3333 fix: local only\n',
    });
    const r = await collectDraftCommits(SINCE, UNTIL, { repoDir: REPO });

    expect(r).toEqual({ commits: 'ccc3333 fix: local only', source: 'local', count: 1 });
    const localCall = execFileSync.mock.calls.find(([, a]) => a[0] === 'log');
    expect(localCall[1]).toEqual(['log', 'HEAD', '--since=2026-12-24T23:59:00.000Z', '--until=2026-12-25T23:59:00.000Z', '--format=%h %s']);

    expect(logger.warn).toHaveBeenCalledTimes(1);
    const [ctx, msg] = logger.warn.mock.calls[0];
    expect(msg).toContain('[ai-drafts]');
    expect(msg).toContain('falling back to the local checkout');
    expect(ctx).toMatchObject({ step: 'fetch', status: 128 });
    expect(ctx.reason).toContain('Could not resolve host');
    expect(JSON.stringify(ctx)).not.toContain('s3cret');
  });

  it('fetch times out: the reason says so, still falls back', async () => {
    fakeGit({ fetch: gitError('spawnSync git ETIMEDOUT', { code: 'ETIMEDOUT', signal: 'SIGTERM' }), localLog: 'ddd4444 x\n' });
    const r = await collectDraftCommits(SINCE, UNTIL, { repoDir: REPO });
    expect(r.source).toBe('local');
    expect(logger.warn.mock.calls[0][0]).toMatchObject({ step: 'fetch', code: 'ETIMEDOUT', signal: 'SIGTERM' });
  });

  it('fetch works but origin/dev cannot be read: falls back, step is "log origin/dev"', async () => {
    fakeGit({ originLog: gitError('bad ref', { status: 128, stderr: "fatal: ambiguous argument 'origin/dev'" }), localLog: 'eee5555 x\n' });
    const r = await collectDraftCommits(SINCE, UNTIL, { repoDir: REPO });
    expect(r.source).toBe('local');
    expect(logger.warn.mock.calls[0][0]).toMatchObject({ step: 'log origin/dev' });
  });

  it('no commits in the window on origin/dev: empty, source origin/dev, no fallback', async () => {
    fakeGit({ originLog: '\n' });
    const r = await collectDraftCommits(SINCE, UNTIL, { repoDir: REPO });
    expect(r).toEqual({ commits: '', source: 'origin/dev', count: 0 });
    expect(execFileSync.mock.calls.some(([, a]) => a.includes('HEAD'))).toBe(false);
  });

  it('both fail: no commits, source "none", two warnings, never throws', async () => {
    fakeGit({ fetch: gitError('no network'), localLog: gitError('not a git repository', { status: 128 }) });
    const r = await collectDraftCommits(SINCE, UNTIL, { repoDir: REPO });
    expect(r).toEqual({ commits: '', source: 'none', count: 0 });
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn.mock.calls[1][1]).toContain('[ai-drafts] local git log failed');
  });
});
