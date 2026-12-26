/**
 * The git commits a nightly AI draft is written from (#682), and the real
 * dev-day numbers the AI dev blog series uses (#696).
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
 * Dev days (#696): a dev day is any UK date (Europe/London, committer date)
 * with a commit on dev. Day N is the number of distinct dev days up to and
 * including the day a post covers, read from origin/dev so dev and prod
 * always agree. Nothing is stored. If no number can be worked out, callers
 * leave `Day N` out of the title: a number is never guessed.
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
export const DEV_DAYS_TIMEZONE = 'Europe/London';
// A day with this many commits or fewer gets the short "small day" prompt
export const SMALL_DAY_MAX_COMMITS = 2;
// One line per commit: committer time (unix seconds), short hash, subject
const DAYS_FORMAT = '--format=%ct %h %s';

const ukDateFmt = new Intl.DateTimeFormat('en-CA', { timeZone: DEV_DAYS_TIMEZONE });
/** The UK calendar date (YYYY-MM-DD) of a Date. */
export const ukDate = (d) => ukDateFmt.format(d);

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
// git in repoDir as the repo owner (#627); returns { git, uid }
async function repoGit(repoDir) {
  const base = {
    ...(await gitSpawnOptions(repoDir)),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  };
  return {
    git: (args, timeout) => execFileSync('git', args, { ...base, timeout }),
    uid: base.uid ?? process.getuid?.(),
  };
}

export async function collectDraftCommits(since, until, { repoDir = process.env.REPO_DIR || '/repo' } = {}) {
  const range = [`--since=${since.toISOString()}`, `--until=${until.toISOString()}`, '--format=%h %s'];
  const { git, uid } = await repoGit(repoDir);

  let step = 'fetch';
  try {
    git(['fetch', '--quiet', '--no-tags', 'origin', FETCH_REFSPEC], FETCH_TIMEOUT_MS);
    step = `log ${REMOTE_REF}`;
    return toResult(git(['log', REMOTE_REF, ...range], LOG_TIMEOUT_MS), REMOTE_REF);
  } catch (err) {
    logger.warn({ ...failure(step, err), uid },
      `[ai-drafts] could not read ${REMOTE_REF} — falling back to the local checkout`);
  }

  try {
    return toResult(git(['log', 'HEAD', ...range], LOG_TIMEOUT_MS), 'local');
  } catch (err) {
    logger.warn(failure('log HEAD', err), '[ai-drafts] local git log failed — skipping commit context');
    return { commits: '', source: 'none', count: 0 };
  }
}

// ── Dev days (#696)

// Parse `%ct %h %s` lines into { days: sorted dates, commitsByDay }
function parseDays(out) {
  const commitsByDay = new Map();
  for (const line of String(out ?? '').split('\n')) {
    const m = /^(\d+) (\S+) ?(.*)$/.exec(line.trim());
    if (!m) continue;
    const day = ukDate(new Date(Number(m[1]) * 1000));
    if (!commitsByDay.has(day)) commitsByDay.set(day, []);
    commitsByDay.get(day).push(`${m[2]} ${m[3]}`.trim());
  }
  return { days: [...commitsByDay.keys()].sort(), commitsByDay };
}

/**
 * Every dev day on origin/dev: { days, commitsByDay, source }. days is the
 * sorted list of UK dates with a commit; commitsByDay maps a date to its
 * `<hash> <subject>` lines. With fetch (the default) dev is fetched first,
 * as collectDraftCommits does; pass fetch: false when it was just fetched.
 * Falls back to the local HEAD log, then to source 'none' with no days.
 * Never throws.
 */
export async function readDevDays({ repoDir = process.env.REPO_DIR || '/repo', fetch = true } = {}) {
  const { git, uid } = await repoGit(repoDir);
  let step = fetch ? 'fetch' : `log ${REMOTE_REF}`;
  try {
    if (fetch) {
      git(['fetch', '--quiet', '--no-tags', 'origin', FETCH_REFSPEC], FETCH_TIMEOUT_MS);
      step = `log ${REMOTE_REF}`;
    }
    return { ...parseDays(git(['log', REMOTE_REF, DAYS_FORMAT], LOG_TIMEOUT_MS)), source: REMOTE_REF };
  } catch (err) {
    logger.warn({ ...failure(step, err), uid },
      `[ai-drafts] dev days: could not read ${REMOTE_REF} — falling back to the local checkout`);
  }
  try {
    return { ...parseDays(git(['log', 'HEAD', DAYS_FORMAT], LOG_TIMEOUT_MS)), source: 'local' };
  } catch (err) {
    logger.warn(failure('log HEAD', err), '[ai-drafts] dev days: local git log failed — no day numbers');
    return { days: [], commitsByDay: new Map(), source: 'none' };
  }
}

/** Day N of date (YYYY-MM-DD) in days, or null when date is not a dev day. */
export function dayNumberFor(date, days) {
  const i = days.indexOf(date);
  return i === -1 ? null : i + 1;
}

/**
 * The dev day a post covering (since, until] is numbered for: the latest
 * dev day in that window (normally the run's own date). Returns
 * { date, dayNumber } — dayNumber null (and date the UK date of until)
 * when the window holds no dev day.
 */
export function devDayForWindow(days, since, until) {
  const from = ukDate(since);
  const to = ukDate(until);
  for (let i = days.length - 1; i >= 0; i--) {
    if (days[i] <= to && days[i] >= from) return { date: days[i], dayNumber: i + 1 };
    if (days[i] < from) break;
  }
  return { date: to, dayNumber: null };
}

/** Log the day-number decision — one greppable line per draft. */
export function logDayNumber({ date, dayNumber, source, caller, devDays }) {
  const reason = dayNumber ? undefined
    : source === 'none' ? 'git could not be read' : 'no commit on dev that day';
  logger.info({ date, dayNumber, source, caller, devDays, reason },
    `[ai-drafts] day number — N=${dayNumber ?? 'none'} source=${source}${reason ? ` (${reason}; title has no Day N)` : ''}`);
}
