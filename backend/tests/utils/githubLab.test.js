/**
 * AI Lab GitHub card — fetch-and-shape module tests (#654)
 *
 * fetchImpl is injected, so no real HTTP calls are made. The stub routes
 * by URL path and records every call for the header and call-count checks.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { summariseChecks, summariseReviews, fetchRepoView } from '../../utils/githubLab.js';
import {
  GITHUB_REPO,
  AI_LAB_GITHUB_CACHE_MS, AI_LAB_GITHUB_CACHE_ANON_MS,
  AI_LAB_GITHUB_ISSUE_LIMIT, AI_LAB_GITHUB_PR_LIMIT, AI_LAB_GITHUB_PR_DETAIL_LIMIT,
} from '../../utils/constants.js';
import { logger } from '../../utils/logger.js';

// ── Fake GitHub data

function jsonResponse(data, status = 200, headers = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok:      status >= 200 && status < 300,
    status,
    headers: { get: (name) => lower[name.toLowerCase()] ?? null },
    json:    async () => data,
  };
}

function makeIssue(number, extra = {}) {
  return {
    number,
    title:      `SECRET TITLE issue ${number}`,
    html_url:   `https://github.com/${GITHUB_REPO}/issues/${number}`,
    labels:     [{ name: 'bug' }, { name: 'UI' }],
    assignee:   { login: 'AndyRKeys' },
    user:       { login: 'someone' },
    updated_at: '2026-12-24T10:00:00Z',
    ...extra,
  };
}

function makePull(number, extra = {}) {
  return {
    number,
    title:      `SECRET TITLE PR ${number}`,
    html_url:   `https://github.com/${GITHUB_REPO}/pull/${number}`,
    draft:      false,
    head:       { ref: `secret-branch-${number}`, sha: `sha${number}` },
    user:       { login: 'AndyRKeys' },
    updated_at: '2026-12-24T11:00:00Z',
    ...extra,
  };
}

/**
 * Builds a fetch stub. `overrides` maps a path (after /repos/{repo}) to a
 * response, taking precedence over the defaults built from issues/pulls.
 */
function makeFetch({ issues = [makeIssue(1)], pulls = [makePull(2)], details = {}, overrides = {} } = {}) {
  const prefix = `https://api.github.com/repos/${GITHUB_REPO}`;
  const calls = [];
  const fetchImpl = vi.fn(async (url, init) => {
    calls.push({ url, init });
    const u = new URL(url);
    const path = u.pathname.replace(new URL(prefix).pathname, '');
    if (path in overrides) return overrides[path];
    if (path === '/issues') return jsonResponse(issues, 200, { 'x-ratelimit-remaining': '4999' });
    if (path === '/pulls') return jsonResponse(pulls, 200, { 'x-ratelimit-remaining': '4998' });
    let m;
    if ((m = path.match(/^\/pulls\/(\d+)$/))) {
      const d = details[m[1]] ?? { mergeable: true, mergeable_state: 'clean' };
      return jsonResponse(d);
    }
    if ((m = path.match(/^\/commits\/([^/]+)\/check-runs$/))) {
      return jsonResponse({ total_count: 1, check_runs: [{ status: 'completed', conclusion: 'success' }] });
    }
    if ((m = path.match(/^\/pulls\/(\d+)\/reviews$/))) {
      return jsonResponse([{ user: { login: 'alice' }, state: 'APPROVED' }]);
    }
    return jsonResponse({ message: 'Not Found' }, 404);
  });
  return { fetchImpl, calls };
}

function isDetailCall(url) {
  return /\/pulls\/\d+($|\?|\/reviews)|\/check-runs/.test(url);
}

// ── Constants

describe('AI Lab GitHub constants', () => {
  it('have the agreed values', () => {
    expect(AI_LAB_GITHUB_CACHE_MS).toBe(60 * 1000);
    expect(AI_LAB_GITHUB_CACHE_ANON_MS).toBe(10 * 60 * 1000);
    expect(AI_LAB_GITHUB_ISSUE_LIMIT).toBe(50);
    expect(AI_LAB_GITHUB_PR_LIMIT).toBe(30);
    expect(AI_LAB_GITHUB_PR_DETAIL_LIMIT).toBe(10);
  });
});

// ── summariseChecks

describe('summariseChecks', () => {
  it('returns none for no runs', () => {
    expect(summariseChecks([])).toBe('none');
  });

  it('returns success when every run completed with success/neutral/skipped', () => {
    expect(summariseChecks([
      { status: 'completed', conclusion: 'success' },
      { status: 'completed', conclusion: 'skipped' },
    ])).toBe('success');
  });

  it('returns pending while a run is not completed', () => {
    expect(summariseChecks([{ status: 'in_progress', conclusion: null }])).toBe('pending');
  });

  it('lets a failure win over pending', () => {
    expect(summariseChecks([
      { status: 'in_progress' },
      { status: 'completed', conclusion: 'failure' },
    ])).toBe('failure');
  });
});

// ── summariseReviews

describe('summariseReviews', () => {
  const r = (login, state) => ({ user: { login }, state });

  it('returns none for no reviews', () => {
    expect(summariseReviews([])).toBe('none');
  });

  it("uses each reviewer's latest review", () => {
    expect(summariseReviews([r('alice', 'CHANGES_REQUESTED'), r('alice', 'APPROVED')])).toBe('approved');
  });

  it('lets changes requested win over approved', () => {
    expect(summariseReviews([r('alice', 'APPROVED'), r('bob', 'CHANGES_REQUESTED')])).toBe('changes_requested');
  });

  it('clears a reviewer whose review was dismissed', () => {
    expect(summariseReviews([r('alice', 'APPROVED'), r('alice', 'DISMISSED')])).toBe('none');
  });

  it('returns commented when only comments exist', () => {
    expect(summariseReviews([r('alice', 'COMMENTED')])).toBe('commented');
  });

  it('does not let a later comment override an approval', () => {
    expect(summariseReviews([r('alice', 'APPROVED'), r('alice', 'COMMENTED')])).toBe('approved');
  });

  it('does not let a later comment override a change request', () => {
    expect(summariseReviews([r('alice', 'CHANGES_REQUESTED'), r('alice', 'COMMENTED')])).toBe('changes_requested');
  });

  it("does not let another reviewer's comment override an approval", () => {
    expect(summariseReviews([r('alice', 'APPROVED'), r('bob', 'COMMENTED')])).toBe('approved');
  });

  it('returns commented after an approval is dismissed and a comment follows', () => {
    expect(summariseReviews([r('alice', 'APPROVED'), r('alice', 'DISMISSED'), r('alice', 'COMMENTED')])).toBe('commented');
  });

  it('ignores pending reviews', () => {
    expect(summariseReviews([r('alice', 'PENDING')])).toBe('none');
  });
});

// ── fetchRepoView

describe('fetchRepoView', () => {
  let spies;
  beforeEach(() => {
    spies = ['info', 'warn', 'error'].map((level) => vi.spyOn(logger, level).mockImplementation(() => {}));
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shapes issues and drops items that are pull requests', async () => {
    const { fetchImpl } = makeFetch({
      issues: [makeIssue(5), makeIssue(6, { pull_request: { url: 'x' } })],
    });
    const view = await fetchRepoView({ fetchImpl });

    expect(view.repo).toBe(GITHUB_REPO);
    expect(view.issues).toEqual([{
      number:    5,
      title:     'SECRET TITLE issue 5',
      url:       `https://github.com/${GITHUB_REPO}/issues/5`,
      labels:    ['bug', 'UI'],
      assignee:  'AndyRKeys',
      author:    'someone',
      updatedAt: '2026-12-24T10:00:00Z',
    }]);
    expect(new Date(view.fetchedAt).toISOString()).toBe(view.fetchedAt);
  });

  it('shapes pull requests with branch, draft and mergeable state', async () => {
    const { fetchImpl } = makeFetch({
      pulls:   [makePull(7, { draft: true, head: { ref: 'feature/x', sha: 'abc' } })],
      details: { 7: { mergeable: false, mergeable_state: 'dirty' } },
    });
    const view = await fetchRepoView({ fetchImpl });

    expect(view.pulls).toHaveLength(1);
    expect(view.pulls[0]).toMatchObject({
      number:         7,
      title:          'SECRET TITLE PR 7',
      url:            `https://github.com/${GITHUB_REPO}/pull/7`,
      branch:         'feature/x',
      draft:          true,
      author:         'AndyRKeys',
      updatedAt:      '2026-12-24T11:00:00Z',
      checks:         'success',
      review:         'approved',
      mergeable:      false,
      mergeableState: 'dirty',
    });
    expect(view.partial).toBe(false);
    expect(view.detailsLimited).toBe(false);
  });

  it('keeps author null for a deleted user', async () => {
    const { fetchImpl } = makeFetch({
      issues: [makeIssue(9, { user: null })],
      pulls:  [makePull(10, { user: null })],
    });
    const view = await fetchRepoView({ fetchImpl });

    expect(view.issues[0]).toHaveProperty('author', null);
    expect(view.pulls[0]).toHaveProperty('author', null);
  });

  it('keeps mergeable null when GitHub has not computed it yet', async () => {
    const { fetchImpl } = makeFetch({
      pulls:   [makePull(8)],
      details: { 8: { mergeable: null, mergeable_state: 'unknown' } },
    });
    const view = await fetchRepoView({ fetchImpl });

    expect(view.pulls[0].mergeable).toBeNull();
    expect(view.pulls[0].mergeableState).toBe('unknown');
    expect(view.partial).toBe(false);
  });

  it('fetches details for the first 10 PRs only', async () => {
    const pulls = Array.from({ length: 12 }, (_, i) => makePull(100 + i));
    const { fetchImpl, calls } = makeFetch({ pulls });
    const view = await fetchRepoView({ fetchImpl });

    expect(calls.filter((c) => isDetailCall(c.url))).toHaveLength(30);
    expect(view.pulls).toHaveLength(12);
    for (const pr of view.pulls.slice(0, 10)) {
      expect(pr.checks).toBe('success');
      expect(pr.review).toBe('approved');
      expect(pr.mergeable).toBe(true);
    }
    for (const pr of view.pulls.slice(10)) {
      expect(pr.checks).toBeNull();
      expect(pr.review).toBeNull();
      expect(pr.mergeable).toBeNull();
      expect(pr.mergeableState).toBeNull();
    }
    expect(view.detailsLimited).toBe(true);
  });

  it('nulls only the failed detail field and marks the view partial', async () => {
    const { fetchImpl } = makeFetch({
      pulls:     [makePull(20), makePull(21)],
      overrides: { '/commits/sha20/check-runs': jsonResponse({ message: 'Not Found' }, 404) },
    });
    const view = await fetchRepoView({ fetchImpl });

    expect(view.pulls[0].checks).toBeNull();
    expect(view.pulls[0].review).toBe('approved');
    expect(view.pulls[0].mergeable).toBe(true);
    expect(view.pulls[1].checks).toBe('success');
    expect(view.partial).toBe(true);
  });

  it('marks the view rateLimited when a detail call hits the rate limit', async () => {
    const { fetchImpl } = makeFetch({
      pulls:     [makePull(22)],
      overrides: { '/pulls/22/reviews': jsonResponse({ message: 'API rate limit exceeded' }, 403, { 'x-ratelimit-remaining': '0' }) },
    });
    const view = await fetchRepoView({ fetchImpl });

    expect(view.pulls[0].review).toBeNull();
    expect(view.partial).toBe(true);
    expect(view.rateLimited).toBe(true);
  });

  it('keeps rateLimited false when a detail call fails for another reason', async () => {
    const { fetchImpl } = makeFetch({
      pulls:     [makePull(23)],
      overrides: { '/pulls/23/reviews': jsonResponse({ message: 'Forbidden' }, 403, { 'x-ratelimit-remaining': '42' }) },
    });
    const view = await fetchRepoView({ fetchImpl });

    expect(view.partial).toBe(true);
    expect(view.rateLimited).toBe(false);
  });

  it('marks issuesLimited when the issues list fills the page', async () => {
    const issues = Array.from({ length: 50 }, (_, i) => makeIssue(300 + i));
    const { fetchImpl } = makeFetch({ issues });
    const view = await fetchRepoView({ fetchImpl });
    expect(view.issues).toHaveLength(50);
    expect(view.issuesLimited).toBe(true);
  });

  it('marks issuesLimited by the raw page size, counting PRs the list returned', async () => {
    const issues = [
      ...Array.from({ length: 45 }, (_, i) => makeIssue(400 + i)),
      ...Array.from({ length: 5 }, (_, i) => makeIssue(500 + i, { pull_request: {} })),
    ];
    const { fetchImpl } = makeFetch({ issues });
    const view = await fetchRepoView({ fetchImpl });
    expect(view.issues).toHaveLength(45);
    expect(view.issuesLimited).toBe(true);
  });

  it('keeps issuesLimited false below the page size', async () => {
    const { fetchImpl } = makeFetch();
    const view = await fetchRepoView({ fetchImpl });
    expect(view.issuesLimited).toBe(false);
    expect(view.rateLimited).toBe(false);
  });

  it('rejects with a rate-limited 502 when the pulls list hits the rate limit', async () => {
    const { fetchImpl } = makeFetch({
      overrides: { '/pulls': jsonResponse({ message: 'API rate limit exceeded' }, 403, { 'x-ratelimit-remaining': '0' }) },
    });
    await expect(fetchRepoView({ fetchImpl })).rejects.toMatchObject({ status: 502, rateLimited: true });
  });

  it('rejects with a plain 502 when the issues list fails for another reason', async () => {
    const { fetchImpl } = makeFetch({
      overrides: { '/issues': jsonResponse({ message: 'boom' }, 500) },
    });
    const err = await fetchRepoView({ fetchImpl }).catch((e) => e);
    expect(err.status).toBe(502);
    expect(err.rateLimited).toBeFalsy();
  });

  it('sends the token on every call when given one', async () => {
    const { fetchImpl, calls } = makeFetch();
    const view = await fetchRepoView({ token: 't0k', fetchImpl });

    expect(view.authenticated).toBe(true);
    expect(calls.length).toBeGreaterThan(2);
    for (const { init } of calls) {
      expect(init.headers.Authorization).toBe('Bearer t0k');
      expect(init.headers.Accept).toBe('application/vnd.github+json');
      expect(init.headers['X-GitHub-Api-Version']).toBe('2022-11-28');
      expect(init.headers['User-Agent']).toBe('MyPortfolioSite-ai-lab');
      expect(init.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it('sends no Authorization header without a token', async () => {
    const { fetchImpl, calls } = makeFetch();
    const view = await fetchRepoView({ fetchImpl });

    expect(view.authenticated).toBe(false);
    for (const { init } of calls) {
      expect(init.headers).not.toHaveProperty('Authorization');
    }
  });

  it('requests the agreed list URLs', async () => {
    const { fetchImpl, calls } = makeFetch();
    await fetchRepoView({ fetchImpl });
    const urls = calls.map((c) => c.url);
    const base = `https://api.github.com/repos/${GITHUB_REPO}`;

    expect(urls).toContain(`${base}/issues?state=open&sort=updated&direction=desc&per_page=50`);
    expect(urls).toContain(`${base}/pulls?state=open&sort=updated&direction=desc&per_page=30`);
    expect(urls).toContain(`${base}/commits/sha2/check-runs?per_page=100`);
    expect(urls).toContain(`${base}/pulls/2/reviews?per_page=100`);
  });

  it('never logs titles, labels or branch names', async () => {
    const { fetchImpl } = makeFetch({
      pulls:     [makePull(30), makePull(31)],
      overrides: {
        '/commits/sha30/check-runs': jsonResponse({}, 500),
        '/pulls/31/reviews':         jsonResponse({}, 500),
        '/pulls/31':                 jsonResponse({}, 500),
      },
    });
    await fetchRepoView({ fetchImpl });
    const { fetchImpl: failing } = makeFetch({ overrides: { '/issues': jsonResponse({}, 500) } });
    await fetchRepoView({ fetchImpl: failing }).catch(() => {});

    const logged = JSON.stringify(spies.map((s) => s.mock.calls));
    expect(spies.some((s) => s.mock.calls.length > 0)).toBe(true);
    expect(logged).not.toContain('SECRET TITLE');
    expect(logged).not.toContain('secret-branch');
    expect(logged).not.toContain('"UI"');
    expect(logged).not.toContain('sha30');
  });
});
