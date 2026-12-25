/**
 * The git commits a nightly AI draft is written from (#682).
 *
 * The backend mounts the site's live deploy checkout at /repo. On prod that
 * is main, which only moves at release, and `git log --since` filters by
 * commit date, so work done on dev days earlier was skipped when it was
 * released. So: fetch dev, then read origin/dev. If either step fails, log
 * why and read the local HEAD instead.
 *
 * /repo is live: this only runs `git fetch` (which updates
 * refs/remotes/origin/dev and FETCH_HEAD) and `git log`. It never checks
 * out, resets, pulls or touches the working tree or the current branch.
 *
 * git runs as the repo's owner, like the deploy console (#627 — a root
 * fetch once left root-owned files in .git that broke the deploy scripts).
 *
 * Log prefix: [ai-drafts]
 */

import { execFileSync } from 'child_process';
import { logger } from './logger.js';
import { gitSpawnOptions } from './repoGit.js';

export const DRAFTS_GIT_BRANCH = 'dev';
const REMOTE_REF       = `origin/${DRAFTS_GIT_BRANCH}`;
const FETCH_REFSPEC    = `+refs/heads/${DRAFTS_GIT_BRANCH}:refs/remotes/${REMOTE_REF}`;
const FETCH_TIMEOUT_MS = 30_000;
const LOG_TIMEOUT_MS   = 10_000;

// What went wrong, safe to log: no credentials from a remote URL, short.
function failure(step, err) {
  const stderr = String(err?.stderr ?? '').trim();
  const reason = (stderr.split('\n').filter(Boolean).pop() || err?.message || String(err))
    .replace(/(\/\/)[^@\s/]+@/g, '$1[redacted]@')
    .slice(0, 300);
  const info = { step, reason };
  if (err?.code !== undefined)   info.code = err.code;
  if (err?.status !== undefined && err.status !== null) info.status = err.status;
  if (err?.signal)               info.signal = err.signal;
  return info;
}

const toResult = (out, source) => {
  const commits = String(out ?? '').trim();
  return { commits, source, count: commits ? commits.split('\n').length : 0 };
};

/**
 * Commits between since and until, one `<short hash> <subject>` per line.
 * Never throws. Returns { commits, source, count }, source being
 * 'origin/dev', 'local' (fallback) or 'none' (git unusable).
 */
export async function collectDraftCommits(since, until, { repoDir = process.env.REPO_DIR || '/repo' } = {}) {
  const range = [`--since=${since.toISOString()}`, `--until=${until.toISOString()}`, '--format=%h %s'];
  const base = {
    ...(await gitSpawnOptions(repoDir)),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  };
  const git = (args, timeout) => execFileSync('git', args, { ...base, timeout });

  let step = 'fetch';
  try {
    git(['fetch', '--quiet', '--no-tags', 'origin', FETCH_REFSPEC], FETCH_TIMEOUT_MS);
    step = `log ${REMOTE_REF}`;
    return toResult(git(['log', REMOTE_REF, ...range], LOG_TIMEOUT_MS), REMOTE_REF);
  } catch (err) {
    logger.warn({ ...failure(step, err), uid: base.uid ?? process.getuid?.() },
      `[ai-drafts] could not read ${REMOTE_REF} — falling back to the local checkout`);
  }

  try {
    return toResult(git(['log', 'HEAD', ...range], LOG_TIMEOUT_MS), 'local');
  } catch (err) {
    logger.warn(failure('log HEAD', err), '[ai-drafts] local git log failed — skipping commit context');
    return { commits: '', source: 'none', count: 0 };
  }
}
