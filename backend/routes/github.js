/**
 * GitHub activity proxy route (#105)
 *
 * Fetches commit, PR, and issue data from the GitHub public API for the
 * AndyRKeys/MyPortfolioSite repository and returns a shaped summary.
 * Responses are cached in memory for 10 minutes to avoid the 60 req/hr
 * unauthenticated rate limit.
 *
 * Counts come from totals GitHub reports, never from the length of one
 * page of results (#636): the Search API's `total_count` for issues and
 * merged/total PRs, and the `Link` header's last page (with `per_page=1`)
 * for the commit total and open PRs. One refresh makes 4 core requests
 * (60/h limit) and 4 search requests (10/min limit).
 */
import { Router } from 'express';
import { logger } from '../utils/logger.js';
import { GITHUB_REPO } from '../utils/constants.js';

const router = Router();

const GITHUB_API           = 'https://api.github.com';
const CACHE_TTL_MS         = 10 * 60 * 1000; // 10 minutes
const PARTIAL_CACHE_TTL_MS = 60 * 1000;      // 1 minute when a count was unavailable
const RECENT_COMMITS       = 30;
const RECENT_PRS           = 20;
const USER_AGENT           = 'MyPortfolioSite-backend/1.0 (github-activity-proxy)';

// ── In-memory cache ──────────────────────────────────────────────────────────

/** @type {{ data: object, fetchedAt: number, ttl: number } | null} */
let cache = null;

function isCacheValid() {
  return cache !== null && (Date.now() - cache.fetchedAt) < cache.ttl;
}

// ── GitHub API helpers ───────────────────────────────────────────────────────

async function ghRequest(path) {
  const url = `${GITHUB_API}${path}`;
  let res;
  try {
    res = await fetch(url, {
      headers: {
        'User-Agent': USER_AGENT,
        'Accept':     'application/vnd.github.v3+json',
      },
    });
  } catch (err) {
    logger.warn({ path, err: err.message }, '[github] GitHub API request failed — network error');
    throw Object.assign(new Error(`GitHub API unreachable for ${path}`), { status: 502 });
  }
  if (!res.ok) {
    let reason;
    try { reason = (await res.json())?.message; } catch { /* body not JSON */ }
    logger.warn(
      {
        status:             res.status,
        path,
        reason,
        rateLimitRemaining: res.headers.get('x-ratelimit-remaining'),
        rateLimitReset:     res.headers.get('x-ratelimit-reset'),
      },
      '[github] GitHub API request failed — non-2xx response',
    );
    throw Object.assign(new Error(`GitHub API ${res.status} for ${path}`), { status: 502 });
  }
  return res;
}

async function ghFetch(path) {
  const res = await ghRequest(path);
  return res.json();
}

/** Returns the page number of rel="last" in a GitHub Link header, or null. */
function parseLastPage(linkHeader) {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(',')) {
    const match = part.match(/<([^>]+)>\s*;\s*rel="last"/);
    if (match) {
      const page = Number(new URL(match[1]).searchParams.get('page'));
      return Number.isInteger(page) && page > 0 ? page : null;
    }
  }
  return null;
}

/**
 * Counts the items of a list endpoint with one request: ask for one item
 * per page and read the last page number from the Link header. No Link
 * header means everything fitted on the one page (0 or 1 items).
 */
async function countViaLink(path) {
  const sep = path.includes('?') ? '&' : '?';
  const res = await ghRequest(`${path}${sep}per_page=1`);
  const lastPage = parseLastPage(res.headers.get('link'));
  if (lastPage !== null) return lastPage;
  const body = await res.json();
  return Array.isArray(body) ? body.length : 0;
}

/** Total count of issues/PRs matching a search query in this repo. */
async function searchCount(qualifiers) {
  const q = encodeURIComponent(`repo:${GITHUB_REPO} ${qualifiers}`);
  const body = await ghFetch(`/search/issues?q=${q}&per_page=1`);
  if (!Number.isInteger(body?.total_count)) {
    logger.warn({ qualifiers }, '[github] search response had no total_count');
    throw new Error(`no total_count for "${qualifiers}"`);
  }
  if (body.incomplete_results) {
    logger.warn({ qualifiers, totalCount: body.total_count }, '[github] search results incomplete — count may be low');
  }
  return body.total_count;
}

/** Runs a count; on failure logs why and returns null so the page still loads. */
async function optionalCount(label, fn) {
  try {
    return await fn();
  } catch (err) {
    logger.warn({ count: label, err: err.message }, '[github] count unavailable — showing no value');
    return null;
  }
}

function sumOrNull(a, b) {
  return a === null || b === null ? null : a + b;
}

async function fetchActivity() {
  logger.info('[github] Fetching fresh data from GitHub API');

  const repo = `/repos/${GITHUB_REPO}`;
  // allSettled, not all: a failed list must not answer 502 while the other
  // requests are still running and logging (#679 deploy)
  const settled = await Promise.allSettled([
    // Lists the page renders: a failure here fails the request (502)
    ghFetch(`${repo}/commits?per_page=${RECENT_COMMITS}`),
    ghFetch(`${repo}/pulls?state=all&sort=created&direction=desc&per_page=${RECENT_PRS}`),
    // Counts: each falls back to null on its own
    optionalCount('commits.total',  () => countViaLink(`${repo}/commits`)),
    optionalCount('prs.open',       () => countViaLink(`${repo}/pulls?state=open`)),
    optionalCount('prs.merged',     () => searchCount('is:pr is:merged')),
    optionalCount('prs.total',      () => searchCount('is:pr')),
    optionalCount('issues.open',    () => searchCount('is:issue is:open')),
    optionalCount('issues.closed',  () => searchCount('is:issue is:closed')),
  ]);
  const failedList = settled.slice(0, 2).find((r) => r.status === 'rejected');
  if (failedList) throw failedList.reason;
  const [
    commitsRaw, prsRaw,
    commitTotal, prsOpen, prsMerged, prsTotal, issuesOpen, issuesClosed,
  ] = settled.map((r) => r.value); // counts never reject: optionalCount returns null

  // Shape commits — pull only the fields the frontend needs
  const commits = commitsRaw.map(c => ({
    sha:     c.sha.slice(0, 7),
    message: c.commit.message.split('\n')[0], // first line only
    date:    c.commit.author.date,
    author:  c.commit.author.name,
  }));

  // Shape PRs — newest first (state=all, sorted by GitHub)
  const pullRequests = prsRaw.map(pr => ({
    number:   pr.number,
    title:    pr.title,
    state:    pr.state,
    mergedAt: pr.merged_at,
  }));

  return {
    commits,
    commitStats: {
      total:  commitTotal,
      recent: commits.length,
    },
    pullRequests,
    issues: {
      open:   issuesOpen,
      closed: issuesClosed,
      total:  sumOrNull(issuesOpen, issuesClosed),
    },
    pullRequestStats: {
      open:   prsOpen,
      merged: prsMerged,
      total:  prsTotal,
    },
    cachedAt: new Date().toISOString(),
  };
}

function hasMissingCount(data) {
  return [
    data.commitStats.total,
    data.issues.open, data.issues.closed,
    data.pullRequestStats.open, data.pullRequestStats.merged, data.pullRequestStats.total,
  ].some(v => v === null);
}

// ── Route ────────────────────────────────────────────────────────────────────

// Public: return shaped GitHub activity (commits, PRs, issues)
router.get('/activity', async (_req, res, next) => {
  try {
    if (isCacheValid()) {
      logger.info('[github] Serving cached GitHub activity');
      return res.json(cache.data);
    }

    const data = await fetchActivity();
    const partial = hasMissingCount(data);
    // A missing count is retried sooner, without hammering the rate limit
    cache = { data, fetchedAt: Date.now(), ttl: partial ? PARTIAL_CACHE_TTL_MS : CACHE_TTL_MS };
    logger.info(
      {
        commits:          data.commits.length,
        commitTotal:      data.commitStats.total,
        issues:           data.issues,
        pullRequestStats: data.pullRequestStats,
        partial,
        cacheTtlMs:       cache.ttl,
        cachedAt:         data.cachedAt,
      },
      '[github] GitHub activity fetched and cached',
    );
    res.json(data);
  } catch (err) {
    next(err);
  }
});

// ── Exports (test helpers) ───────────────────────────────────────────────────

export { isCacheValid, fetchActivity, parseLastPage };
export function resetCache() { cache = null; }

export default router;
