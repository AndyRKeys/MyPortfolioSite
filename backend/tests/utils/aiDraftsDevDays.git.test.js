/**
 * Dev-day numbers against the real git binary (#696).
 *
 * A dev day is any UK date (Europe/London, committer date) with a commit on
 * dev. Builds a bare "origin", a "work" clone that pushes dev, and a
 * "deploy" clone on main (like prod's /repo) made before the dev commits:
 * readDevDays must fetch and count origin/dev, not the checkout's main.
 *
 * Covers UK midnight in winter (GMT) and summer (BST), committer date over
 * author date, a day whose only commit on dev is a merge, and the fallback.
 *
 * Skipped where git is not installed (node:26-bookworm-slim has none); the
 * backend image has git, so it runs in `docker compose exec backend npm test`.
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

let tmp;
const git = (cwd, args, { author, committer } = {}) => execFileSync('git', ['-c', 'safe.directory=*', ...args], {
  cwd,
  encoding: 'utf8',
  env: {
    ...process.env,
    HOME: tmp,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    ...(author ? { GIT_AUTHOR_DATE: author } : {}),
    ...(committer ? { GIT_COMMITTER_DATE: committer, ...(author ? {} : { GIT_AUTHOR_DATE: committer }) } : {}),
  },
}).trim();

let n = 0;
function commit(repo, message, committer, author) {
  fs.writeFileSync(path.join(repo, `f${n++}.txt`), `${message}\n`);
  git(repo, ['add', '.']);
  git(repo, ['commit', '-q', '-m', message], { committer, author });
}

describe.skipIf(!hasGit)('dev days with real git', () => {
  let origin, work, deploy, readDevDays, dayNumberFor, logger;
  const savedHome = process.env.HOME;

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-drafts-days-'));
    origin = path.join(tmp, 'origin.git');
    work   = path.join(tmp, 'work');
    deploy = path.join(tmp, 'deploy');
    git(tmp, ['init', '-q', '--bare', '-b', 'main', origin]);
    git(tmp, ['clone', '-q', origin, work]);
    git(work, ['checkout', '-q', '-b', 'main']);
    commit(work, 'chore: first release', '2026-06-30T09:00:00Z');                        // UK 06-30
    git(work, ['push', '-q', 'origin', 'main']);
    git(tmp, ['clone', '-q', '-b', 'main', origin, deploy]);                             // live checkout on main

    git(work, ['checkout', '-q', '-b', 'dev']);
    // Summer (BST = UTC+1): 23:30Z on 07-01 is 00:30 on 07-02 in the UK
    commit(work, 'feat: just after UK midnight in summer', '2026-07-01T23:30:00Z');       // UK 07-02
    commit(work, 'fix: same UK day', '2026-07-02T21:00:00Z');                              // UK 07-02
    // Winter (GMT): 23:30Z on 12-01 stays 12-01; 00:10Z on 12-02 is 12-02
    commit(work, 'feat: late in winter', '2026-12-01T23:30:00Z');                          // UK 12-01
    commit(work, 'fix: just after UK midnight in winter', '2026-12-02T00:10:00Z');        // UK 12-02
    // Committer date wins: authored 12-03, committed (e.g. rebased) 12-04
    commit(work, 'refactor: rebased later', '2026-12-04T10:00:00Z', '2026-12-03T10:00:00Z'); // UK 12-04
    // A feature branch merged with a merge commit on 12-06: the merge is the
    // only commit made on 12-06, the branch's own commit is dated 12-05
    git(work, ['checkout', '-q', '-b', 'feature']);
    commit(work, 'feat: on a branch', '2026-12-05T12:00:00Z');                             // UK 12-05
    git(work, ['checkout', '-q', 'dev']);
    commit(work, 'docs: keep dev ahead', '2026-12-04T11:00:00Z');                          // UK 12-04
    git(work, ['merge', '-q', '--no-ff', '-m', 'Merge feature', 'feature'], { committer: '2026-12-06T09:00:00Z' }); // UK 12-06
    git(work, ['push', '-q', 'origin', 'dev']);

    process.env.HOME = tmp;
    ({ readDevDays, dayNumberFor } = await import('../../utils/aiDraftsCommits.js'));
    ({ logger } = await import('../../utils/logger.js'));
  });

  afterAll(() => {
    process.env.HOME = savedHome;
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('fetches dev and counts distinct UK committer dates on origin/dev', async () => {
    const r = await readDevDays({ repoDir: deploy });
    expect(r.source).toBe('origin/dev');
    expect(r.days).toEqual([
      '2026-06-30', '2026-07-02', '2026-12-01', '2026-12-02', '2026-12-04', '2026-12-05', '2026-12-06',
    ]);
    expect(logger.warn).not.toHaveBeenCalled();
    // The checkout is still on main
    expect(git(deploy, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('main');
  });

  it('UK midnight: summer 23:30Z counts as the next day, winter 23:30Z does not', async () => {
    const r = await readDevDays({ repoDir: deploy, fetch: false });
    expect(r.days).not.toContain('2026-07-01');
    expect(r.commitsByDay.get('2026-07-02')).toHaveLength(2);
    expect(r.commitsByDay.get('2026-12-01')[0]).toMatch(/feat: late in winter/);
    expect(r.commitsByDay.get('2026-12-02')[0]).toMatch(/just after UK midnight in winter/);
  });

  it('committer date, not author date; a merge-only day is a dev day', async () => {
    const r = await readDevDays({ repoDir: deploy, fetch: false });
    expect(r.days).not.toContain('2026-12-03');
    expect(r.commitsByDay.get('2026-12-06')).toEqual([expect.stringMatching(/Merge feature$/)]);
    expect(dayNumberFor('2026-12-06', r.days)).toBe(7);
    expect(dayNumberFor('2026-12-04', r.days)).toBe(5);
    expect(dayNumberFor('2026-12-03', r.days)).toBeNull();
  });

  it('origin unreachable and no origin/dev: falls back to the local log (main) with a warning', async () => {
    git(deploy, ['remote', 'set-url', 'origin', path.join(tmp, 'missing.git')]);
    git(deploy, ['update-ref', '-d', 'refs/remotes/origin/dev']);
    const r = await readDevDays({ repoDir: deploy });
    expect(r.source).toBe('local');
    expect(r.days).toEqual(['2026-06-30']);
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ step: 'fetch' }),
      expect.stringContaining('[ai-drafts] dev days: could not read origin/dev'));
  });
});
