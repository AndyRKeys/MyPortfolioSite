/**
 * collectDraftCommits against the real git binary (#682).
 *
 * Builds, in a temp dir: a bare "origin", a "deploy" clone checked out on
 * main (like prod's /repo), and a "work" clone that pushes commits to dev
 * after the deploy clone was made. The helper must see those dev commits
 * by fetching, and must leave the deploy clone's branch, HEAD and working
 * tree exactly as they were. Proves the real argument lists work.
 *
 * Skipped where git is not installed (node:26-bookworm-slim has none); the
 * backend image has git, so it runs in `docker compose exec backend npm test`
 * and at deploy time.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

vi.mock('../../utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

let hasGit = true;
try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { hasGit = false; }

const DAY = '2026-12-25';
const at = (hhmm) => `${DAY}T${hhmm}:00Z`;

let tmp;
// safe.directory=*: the root-only test below hands the repos to another uid,
// and the test's own setup commands still run as root
const git = (cwd, args, date) => execFileSync('git', ['-c', 'safe.directory=*', ...args], {
  cwd,
  encoding: 'utf8',
  env: {
    ...process.env,
    HOME: tmp,                       // no user/global config from the host
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}),
  },
}).trim();

function commit(repo, file, message, date) {
  fs.writeFileSync(path.join(repo, file), `${message}\n`);
  git(repo, ['add', file]);
  git(repo, ['commit', '-q', '-m', message], date);
}

describe.skipIf(!hasGit)('collectDraftCommits with real git', () => {
  let origin, work, deploy, collectDraftCommits, logger;
  const savedHome = process.env.HOME;

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-drafts-git-'));
    origin = path.join(tmp, 'origin.git');
    work   = path.join(tmp, 'work');
    deploy = path.join(tmp, 'deploy');
    git(tmp, ['init', '-q', '--bare', '-b', 'main', origin]);
    git(tmp, ['clone', '-q', origin, work]);
    git(work, ['checkout', '-q', '-b', 'main']);
    commit(work, 'a.txt', 'chore: released on main', at('08:00'));
    git(work, ['push', '-q', 'origin', 'main']);
    git(work, ['checkout', '-q', '-b', 'dev']);
    commit(work, 'b.txt', 'feat: early dev work', at('09:00'));
    git(work, ['push', '-q', 'origin', 'dev']);

    // The live checkout: on main, made before today's later dev commits
    git(tmp, ['clone', '-q', '-b', 'main', origin, deploy]);
    fs.writeFileSync(path.join(deploy, 'untracked.txt'), 'local file the job must not touch\n');

    commit(work, 'c.txt', 'fix: later dev work', at('15:00'));
    git(work, ['push', '-q', 'origin', 'dev']);

    process.env.HOME = tmp;
    ({ collectDraftCommits } = await import('../../utils/aiDraftsCommits.js'));
    ({ logger } = await import('../../utils/logger.js'));
  });

  afterAll(() => {
    process.env.HOME = savedHome;
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('fetches and reads origin/dev, without changing the checkout', async () => {
    const before = {
      branch: git(deploy, ['rev-parse', '--abbrev-ref', 'HEAD']),
      head: git(deploy, ['rev-parse', 'HEAD']),
      status: git(deploy, ['status', '--porcelain']),
    };

    const r = await collectDraftCommits(new Date(at('00:00')), new Date(at('23:59')), { repoDir: deploy });

    expect(r.source).toBe('origin/dev');
    expect(r.count).toBe(3);
    expect(r.commits).toMatch(/fix: later dev work/);
    expect(r.commits).toMatch(/feat: early dev work/);
    expect(logger.warn).not.toHaveBeenCalled();

    expect(git(deploy, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(before.branch);
    expect(git(deploy, ['rev-parse', 'HEAD'])).toBe(before.head);
    expect(git(deploy, ['status', '--porcelain'])).toBe(before.status);
    expect(before.branch).toBe('main');
  });

  it('the --since/--until window is applied to origin/dev', async () => {
    const r = await collectDraftCommits(new Date(at('12:00')), new Date(at('23:59')), { repoDir: deploy });
    expect(r).toMatchObject({ source: 'origin/dev', count: 1 });
    expect(r.commits).toMatch(/^[0-9a-f]+ fix: later dev work$/);
  });

  // The backend container runs as root over a bind mount owned by the host
  // user (#627): the fetch must run as that user and leave nothing in .git
  // owned by root. Only meaningful (and possible) when the test runs as root.
  it.skipIf(process.getuid?.() !== 0)('as root over a repo owned by someone else: fetches as the owner, nothing root-owned in .git', async () => {
    const OWNER = 1000;
    commit(work, 'd.txt', 'docs: dev work after chown', at('16:00'));
    git(work, ['push', '-q', 'origin', 'dev']);
    execFileSync('chown', ['-R', `${OWNER}:${OWNER}`, tmp]);

    const r = await collectDraftCommits(new Date(at('15:30')), new Date(at('23:59')), { repoDir: deploy });

    expect(r).toMatchObject({ source: 'origin/dev', count: 1 });
    expect(r.commits).toMatch(/docs: dev work after chown/);
    const foreign = execFileSync('find', [path.join(deploy, '.git'), '!', '-uid', String(OWNER)], { encoding: 'utf8' }).trim();
    expect(foreign).toBe('');
  });

  it('origin unreachable: falls back to the local HEAD log with a warning', async () => {
    vi.mocked(logger.warn).mockClear();
    git(deploy, ['remote', 'set-url', 'origin', path.join(tmp, 'missing.git')]);
    git(deploy, ['update-ref', '-d', 'refs/remotes/origin/dev']);
    const head = git(deploy, ['rev-parse', 'HEAD']);

    const r = await collectDraftCommits(new Date(at('00:00')), new Date(at('23:59')), { repoDir: deploy });

    expect(r).toMatchObject({ source: 'local', count: 1 });
    expect(r.commits).toMatch(/chore: released on main/);
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ step: 'fetch' }),
      expect.stringContaining('falling back to the local checkout'));
    expect(git(deploy, ['rev-parse', 'HEAD'])).toBe(head);
  });
});
