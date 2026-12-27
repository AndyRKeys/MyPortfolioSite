/**
 * AI Lab GitHub card — fetch and shape open issues and PRs (#654).
 *
 * Reads the GitHub REST API live for GITHUB_REPO; nothing is stored. One
 * fetch makes 2 list calls plus 3 detail calls (mergeable state, check
 * runs, reviews) for each of the first AI_LAB_GITHUB_PR_DETAIL_LIMIT PRs.
 * A failed list call fails the whole view (502); a failed detail call
 * only nulls that field and marks the view partial, and also rateLimited
 * when GitHub refused it because the rate limit is used up.
 *
 * Logs carry counts, `authenticated`, status codes and the rate-limit
 * remaining only: titles, bodies, labels and branch names are never
 * logged, and detail paths name the PR number, never the head SHA.
 */
import { logger } from './logger.js';
import {
  GITHUB_REPO,
  AI_LAB_GITHUB_ISSUE_LIMIT,
  AI_LAB_GITHUB_PR_LIMIT,
  AI_LAB_GITHUB_PR_DETAIL_LIMIT,
} from './constants.js';

const GITHUB_API         = 'https://api.github.com';
const USER_AGENT         = 'MyPortfolioSite-ai-lab';
const REQUEST_TIMEOUT_MS = 10_000;

const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure']);
const STATE_REVIEWS      = new Set(['APPROVED', 'CHANGES_REQUESTED']);

// ── Summaries

/** Rolls a PR's check runs up into one state; a failure beats pending. */
export function summariseChecks(checkRuns) {
  if (checkRuns.length === 0) return 'none';
  if (checkRuns.some((run) => run.status === 'completed' && FAILED_CONCLUSIONS.has(run.conclusion))) {
    return 'failure';
  }
  if (checkRuns.some((run) => run.status !== 'completed')) return 'pending';
  return 'success';
}

/**
 * Rolls a PR's reviews (oldest first, as GitHub lists them) up into one
 * state from each reviewer's latest state-changing review: APPROVED and
 * CHANGES_REQUESTED set it, DISMISSED clears it, and a COMMENTED review
 * never overrides it. 'commented' only when no reviewer holds a state.
 * PENDING is ignored.
 */
export function summariseReviews(reviews) {
  const latest = new Map();
  let commented = false;
  for (const review of reviews) {
    const login = review.user?.login;
    if (review.state === 'DISMISSED') latest.delete(login);
    else if (STATE_REVIEWS.has(review.state)) latest.set(login, review.state);
    else if (review.state === 'COMMENTED') commented = true;
  }
  const states = new Set(latest.values());
  if (states.has('CHANGES_REQUESTED')) return 'changes_requested';
  if (states.has('APPROVED')) return 'approved';
  return commented ? 'commented' : 'none';
}

// ── GitHub requests

/**
 * GETs one API path and returns `{ body, rateLimitRemaining }`. On any
 * failure it logs a warning under `[${area}]` naming `logPath` (never the
 * full URL) and throws an Error with `.status = 502`, `.githubStatus` (the
 * HTTP status GitHub answered, null when it could not be reached), plus
 * `.rateLimited = true` when GitHub refused because the rate limit is used
 * up. Also used by the Security alerts card (#695, dependabotLab.js).
 */
export async function ghGet(path, { logPath, kind, token, fetchImpl, area = 'ai-lab/github' }) {
  const headers = {
    'Accept':               'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent':           USER_AGENT,
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const fail = (status, rateLimitRemaining) => {
    logger.warn({ path: logPath, status, rateLimitRemaining }, `[${area}] GitHub request failed — ${kind}`);
    const rateLimited = (status === 403 || status === 429) && rateLimitRemaining === '0';
    return Object.assign(new Error(`GitHub ${kind} request failed (${status ?? 'network'}) for ${logPath}`), {
      status:       502,
      githubStatus: status,
      ...(rateLimited && { rateLimited: true }),
    });
  };

  let res;
  try {
    res = await fetchImpl(`${GITHUB_API}${path}`, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch {
    throw fail(null, null);
  }
  const rateLimitRemaining = res.headers.get('x-ratelimit-remaining');
  if (!res.ok) throw fail(res.status, rateLimitRemaining);
  try {
    return { body: await res.json(), rateLimitRemaining };
  } catch {
    throw fail(res.status, rateLimitRemaining);
  }
}

/**
 * Runs one detail lookup; on failure returns null and flags the view
 * partial (and rateLimited when the rate limit is used up).
 */
async function optionalDetail(state, fn) {
  try {
    return await fn();
  } catch (err) {
    state.partial = true;
    if (err.rateLimited) state.rateLimited = true;
    if (err.status !== 502) {
      // ghGet already logged HTTP/network failures; this is a malformed body
      logger.warn({ err: err.message }, '[ai-lab/github] GitHub detail response unusable — detail');
    }
    return null;
  }
}

// ── Shaping

function shapeIssue(issue) {
  return {
    number:    issue.number,
    title:     issue.title,
    url:       issue.html_url,
    labels:    (issue.labels ?? []).map((label) => (typeof label === 'string' ? label : label.name)),
    assignee:  issue.assignee?.login ?? null,
    author:    issue.user?.login ?? null,
    updatedAt: issue.updated_at,
  };
}

function shapePull(pull) {
  return {
    number:         pull.number,
    title:          pull.title,
    url:            pull.html_url,
    branch:         pull.head?.ref,
    draft:          Boolean(pull.draft),
    author:         pull.user?.login ?? null,
    updatedAt:      pull.updated_at,
    checks:         null,
    review:         null,
    mergeable:      null,
    mergeableState: null,
  };
}

/** Fills checks, review and mergeable state from the 3 detail calls. */
async function addPullDetails(pull, rawPull, ctx, state) {
  const repo = `/repos/${GITHUB_REPO}`;
  const n = pull.number;
  const sha = encodeURIComponent(rawPull.head?.sha ?? '');
  const opts = (logPath) => ({ ...ctx, kind: 'detail', logPath });

  const [detail, checks, review] = await Promise.all([
    optionalDetail(state, async () => {
      const { body } = await ghGet(`${repo}/pulls/${n}`, opts(`/pulls/${n}`));
      return { mergeable: body.mergeable ?? null, mergeableState: body.mergeable_state ?? null };
    }),
    optionalDetail(state, async () => {
      const { body } = await ghGet(`${repo}/commits/${sha}/check-runs?per_page=100`, opts(`/pulls/${n}/check-runs`));
      if (!Array.isArray(body?.check_runs)) throw new Error('check-runs body has no check_runs array');
      return summariseChecks(body.check_runs);
    }),
    optionalDetail(state, async () => {
      const { body } = await ghGet(`${repo}/pulls/${n}/reviews?per_page=100`, opts(`/pulls/${n}/reviews`));
      if (!Array.isArray(body)) throw new Error('reviews body is not an array');
      return summariseReviews(body);
    }),
  ]);

  pull.checks = checks;
  pull.review = review;
  if (detail) Object.assign(pull, detail);
}

// ── Repo view

/**
 * Fetches the open issues and PRs of GITHUB_REPO and shapes them for the
 * AI Lab card. `fetchImpl` defaults to the global fetch, looked up at call
 * time so tests can inject a stub.
 */
export async function fetchRepoView({ token, fetchImpl = globalThis.fetch } = {}) {
  const ctx = { token, fetchImpl };
  const repo = `/repos/${GITHUB_REPO}`;
  const list = (logPath) => ({ ...ctx, kind: 'list', logPath });

  const [issuesRes, pullsRes] = await Promise.all([
    ghGet(`${repo}/issues?state=open&sort=updated&direction=desc&per_page=${AI_LAB_GITHUB_ISSUE_LIMIT}`, list('/issues')),
    ghGet(`${repo}/pulls?state=open&sort=updated&direction=desc&per_page=${AI_LAB_GITHUB_PR_LIMIT}`, list('/pulls')),
  ]);

  // The issues list counts PRs too, so a full raw page means more may exist
  const issuesLimited = issuesRes.body.length >= AI_LAB_GITHUB_ISSUE_LIMIT;
  const issues = issuesRes.body.filter((item) => !('pull_request' in item)).map(shapeIssue);
  const rawPulls = pullsRes.body;
  const pulls = rawPulls.map(shapePull);

  const state = { partial: false, rateLimited: false };
  const detailed = Math.min(pulls.length, AI_LAB_GITHUB_PR_DETAIL_LIMIT);
  await Promise.all(
    pulls.slice(0, detailed).map((pull, i) => addPullDetails(pull, rawPulls[i], ctx, state)),
  );

  const authenticated = Boolean(token);
  logger.info(
    {
      authenticated,
      issues:             issues.length,
      pulls:              pulls.length,
      detailCalls:        detailed * 3,
      partial:            state.partial,
      rateLimited:        state.rateLimited,
      issuesLimited,
      rateLimitRemaining: pullsRes.rateLimitRemaining,
    },
    '[ai-lab/github] fetched repo view',
  );

  return {
    repo:           GITHUB_REPO,
    authenticated,
    fetchedAt:      new Date().toISOString(),
    partial:        state.partial,
    rateLimited:    state.rateLimited,
    issuesLimited,
    detailsLimited: pulls.length > detailed,
    issues,
    pulls,
  };
}
