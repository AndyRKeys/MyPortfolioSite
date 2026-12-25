/**
 * GitHub activity proxy route tests (#105, #636)
 * GET /github/activity
 *
 * The GitHub API fetch is mocked so no real HTTP calls are made.
 * Tests verify: shape of response, counts taken from the totals GitHub
 * reports (Search API total_count, Link header last page) rather than
 * the length of one page, the null fallback for a failed count,
 * 10-minute cache behaviour, and upstream failure handling.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';

// ── Fake GitHub data ─────────────────────────────────────────────────────────

function makeCommit(i) {
  return {
    sha: `abc123${i}deadbeef0123456789`,
    commit: {
      message: `feat: commit number ${i}\n\nBody paragraph.`,
      author: { date: '2026-06-01T12:00:00Z', name: 'Andy Keys' },
    },
  };
}

function makePR(number, state, mergedAt = null) {
  return { number, title: `PR ${number}`, state, merged_at: mergedAt };
}

// Totals well above one page of 100, as on the real repo (600+ issues and PRs)
const TOTALS = {
  commits:      1234,
  prsOpen:      3,
  prsMerged:    412,
  prsTotal:     430,
  issuesOpen:   57,
  issuesClosed: 245,
};

const FAKE_COMMITS = [makeCommit(1), makeCommit(2), makeCommit(3)];
const FAKE_PRS = [
  makePR(12, 'open'),
  makePR(11, 'closed', '2026-05-01T00:00:00Z'),
  makePR(10, 'closed', null), // closed but not merged
];

function lastPageLink(path, lastPage) {
  return `<https://api.github.com${path}&page=2>; rel="next", <https://api.github.com${path}&page=${lastPage}>; rel="last"`;
}

function jsonResponse(data, headers = {}, status = 200) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok:      status >= 200 && status < 300,
    status,
    headers: { get: (name) => lower[name.toLowerCase()] ?? null },
    json:    async () => data,
  };
}

/**
 * Routes each GitHub API URL to a fake response. `fail` is a predicate on
 * the decoded path+query: matching requests get a 403 rate-limit response.
 */
function mockFetch({ fail = () => false, totals = TOTALS } = {}) {
  return vi.fn(async (url) => {
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname + u.search);
    if (fail(path)) {
      return jsonResponse({ message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' }, 403);
    }
    const perPage = u.searchParams.get('per_page');

    if (u.pathname.endsWith('/commits')) {
      if (perPage === '1') return jsonResponse([FAKE_COMMITS[0]], { link: lastPageLink(u.pathname + u.search, totals.commits) });
      return jsonResponse(FAKE_COMMITS);
    }
    if (u.pathname.endsWith('/pulls')) {
      if (perPage === '1') {
        return totals.prsOpen > 1
          ? jsonResponse([FAKE_PRS[0]], { link: lastPageLink(u.pathname + u.search, totals.prsOpen) })
          : jsonResponse(FAKE_PRS.slice(0, totals.prsOpen)); // fits on one page: no Link header
      }
      return jsonResponse(FAKE_PRS);
    }
    if (u.pathname === '/search/issues') {
      const q = u.searchParams.get('q');
      let total;
      if (q.endsWith('is:pr is:merged'))        total = totals.prsMerged;
      else if (q.endsWith('is:pr'))             total = totals.prsTotal;
      else if (q.endsWith('is:issue is:open'))  total = totals.issuesOpen;
      else if (q.endsWith('is:issue is:closed')) total = totals.issuesClosed;
      return jsonResponse({ total_count: total, incomplete_results: false, items: [] });
    }
    return jsonResponse([]);
  });
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('GET /github/activity', () => {
  let app;

  beforeEach(async () => {
    // Reset module + cache before each test so tests don't bleed into each other
    vi.resetModules();
    vi.useRealTimers();
    global.fetch = mockFetch();
    const { resetCache } = await import('../../routes/github.js');
    resetCache();
    // Re-import app so it picks up the reset module state
    const { createApp: freshApp } = await import('../../app.js');
    app = freshApp();
  });

  it('returns 200 with the expected top-level shape', async () => {
    const res = await request(app).get('/github/activity');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      commits:          expect.any(Array),
      commitStats:      expect.objectContaining({ total: expect.any(Number), recent: expect.any(Number) }),
      pullRequests:     expect.any(Array),
      issues:           expect.objectContaining({ open: expect.any(Number), closed: expect.any(Number), total: expect.any(Number) }),
      pullRequestStats: expect.objectContaining({ open: expect.any(Number), merged: expect.any(Number), total: expect.any(Number) }),
      cachedAt:         expect.any(String),
    });
  });

  it('shapes commits correctly — 7-char SHA, first-line message, date, author', async () => {
    const res = await request(app).get('/github/activity');
    expect(res.status).toBe(200);
    const commit = res.body.commits[0];
    expect(commit.sha).toHaveLength(7);
    expect(commit.message).toBe('feat: commit number 1'); // first line only
    expect(commit.date).toBe('2026-06-01T12:00:00Z');
    expect(commit.author).toBe('Andy Keys');
  });

  it('shapes the PR list newest first with state and merge date', async () => {
    const res = await request(app).get('/github/activity');
    expect(res.body.pullRequests.map(p => p.number)).toEqual([12, 11, 10]);
    expect(res.body.pullRequests[1]).toEqual({ number: 11, title: 'PR 11', state: 'closed', mergedAt: '2026-05-01T00:00:00Z' });
  });

  it('reports issue and PR counts above 100 from Search API total_count (#636)', async () => {
    const res = await request(app).get('/github/activity');
    expect(res.body.issues).toEqual({ open: 57, closed: 245, total: 302 });
    expect(res.body.pullRequestStats).toEqual({ open: 3, merged: 412, total: 430 });
  });

  it('reports the true commit total from the Link header, not the 30 recent commits (#636)', async () => {
    const res = await request(app).get('/github/activity');
    expect(res.body.commitStats).toEqual({ total: 1234, recent: 3 });
  });

  it('counts a list that fits on one page (no Link header) from the body', async () => {
    global.fetch = mockFetch({ totals: { ...TOTALS, prsOpen: 1 } });
    const res = await request(app).get('/github/activity');
    expect(res.body.pullRequestStats.open).toBe(1);

    const { resetCache } = await import('../../routes/github.js');
    resetCache();
    global.fetch = mockFetch({ totals: { ...TOTALS, prsOpen: 0 } });
    const res2 = await request(app).get('/github/activity');
    expect(res2.body.pullRequestStats.open).toBe(0);
  });

  it('searches only issues or only PRs in this repo, with per_page=1', async () => {
    const { GITHUB_REPO } = await import('../../utils/constants.js');
    await request(app).get('/github/activity');
    const queries = global.fetch.mock.calls
      .map(([url]) => new URL(url))
      .filter(u => u.pathname === '/search/issues');
    expect(queries.map(u => u.searchParams.get('q')).sort()).toEqual([
      `repo:${GITHUB_REPO} is:issue is:closed`,
      `repo:${GITHUB_REPO} is:issue is:open`,
      `repo:${GITHUB_REPO} is:pr`,
      `repo:${GITHUB_REPO} is:pr is:merged`,
    ]);
    for (const u of queries) expect(u.searchParams.get('per_page')).toBe('1');
  });

  it('stays within the rate limits: 4 core and 4 search requests per refresh', async () => {
    await request(app).get('/github/activity');
    const paths = global.fetch.mock.calls.map(([url]) => new URL(url).pathname);
    expect(paths.filter(p => p === '/search/issues')).toHaveLength(4);
    expect(paths.filter(p => p !== '/search/issues')).toHaveLength(4);
  });

  it('requests GitHub API paths built from the shared GITHUB_REPO constant (#522 M13)', async () => {
    const { GITHUB_REPO } = await import('../../utils/constants.js');
    const res = await request(app).get('/github/activity');
    expect(res.status).toBe(200);
    expect(global.fetch).toHaveBeenCalled();
    for (const [url] of global.fetch.mock.calls) {
      expect(decodeURIComponent(String(url))).toContain(GITHUB_REPO);
    }
  });

  it('returns null for a count GitHub refused, keeping the rest of the page (#636)', async () => {
    global.fetch = mockFetch({ fail: p => p.startsWith('/search/issues') && p.includes('is:issue is:closed') });
    const res = await request(app).get('/github/activity');
    expect(res.status).toBe(200);
    expect(res.body.issues).toEqual({ open: 57, closed: null, total: null });
    expect(res.body.pullRequestStats).toEqual({ open: 3, merged: 412, total: 430 });
    expect(res.body.commits).toHaveLength(3);
  });

  it('returns null for every count when the Search API is rate limited', async () => {
    global.fetch = mockFetch({ fail: p => p.startsWith('/search/') });
    const res = await request(app).get('/github/activity');
    expect(res.status).toBe(200);
    expect(res.body.issues).toEqual({ open: null, closed: null, total: null });
    expect(res.body.pullRequestStats).toMatchObject({ merged: null, total: null, open: 3 });
    expect(res.body.commitStats.total).toBe(1234);
  });

  it('caches the response — second request does not call fetch again', async () => {
    await request(app).get('/github/activity');
    const fetchCallsAfterFirst = global.fetch.mock.calls.length;
    await request(app).get('/github/activity');
    // fetch call count must not increase on the cached hit
    expect(global.fetch.mock.calls.length).toBe(fetchCallsAfterFirst);
  });

  it('refetches after the 10-minute cache expires', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await request(app).get('/github/activity');
    const first = global.fetch.mock.calls.length;
    vi.setSystemTime(Date.now() + 9 * 60 * 1000);
    await request(app).get('/github/activity');
    expect(global.fetch.mock.calls.length).toBe(first);
    vi.setSystemTime(Date.now() + 2 * 60 * 1000);
    await request(app).get('/github/activity');
    expect(global.fetch.mock.calls.length).toBe(first * 2);
    vi.useRealTimers();
  });

  it('caches a result with a missing count for only 1 minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    global.fetch = mockFetch({ fail: p => p.startsWith('/search/') });
    await request(app).get('/github/activity');
    const first = global.fetch.mock.calls.length;
    vi.setSystemTime(Date.now() + 30 * 1000);
    await request(app).get('/github/activity');
    expect(global.fetch.mock.calls.length).toBe(first); // still cached
    vi.setSystemTime(Date.now() + 31 * 1000);
    global.fetch = mockFetch();
    const res = await request(app).get('/github/activity');
    expect(global.fetch).toHaveBeenCalled(); // retried after a minute
    expect(res.body.issues.closed).toBe(245);
    vi.useRealTimers();
  });

  it('returns 502 when a list request (commits or PRs) fails', async () => {
    global.fetch = mockFetch({ fail: p => p.includes('/commits?per_page=30') });
    const res = await request(app).get('/github/activity');
    expect(res.status).toBe(502);
  });

  it('returns 502 when GitHub API returns non-200 for everything', async () => {
    global.fetch = vi.fn(async () => jsonResponse({ message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' }, 403));
    const res = await request(app).get('/github/activity');
    expect(res.status).toBe(502);
  });

  // #679 deploy: Promise.all gave up on the first failed list request, so the
  // count requests still in flight logged after the 502 was sent (and after the
  // test file ended, which Vitest reports as an unhandled error)
  it('waits for every GitHub request to settle before answering 502', async () => {
    let inFlight = 0;
    let inFlightAtResponse = null;
    global.fetch = vi.fn(async (url) => {
      inFlight++;
      try {
        if (String(url).includes('/commits?per_page=30')) throw new TypeError('fetch failed');
        await new Promise((r) => setTimeout(r, 50)); // counts are slower than the failing list
        throw new TypeError('fetch failed');
      } finally {
        inFlight--;
      }
    });
    const res = await request(app).get('/github/activity').buffer(true).parse((r, cb) => {
      inFlightAtResponse = inFlight;
      r.on('data', () => {}); r.on('end', () => cb(null, null));
    });
    expect(res.status).toBe(502);
    expect(inFlightAtResponse).toBe(0);
  });

  it('returns 502 when GitHub is unreachable', async () => {
    global.fetch = vi.fn(async () => { throw new TypeError('fetch failed'); });
    const res = await request(app).get('/github/activity');
    expect(res.status).toBe(502);
  });
});

describe('parseLastPage', () => {
  it('reads rel="last" from a Link header', async () => {
    const { parseLastPage } = await import('../../routes/github.js');
    const link = '<https://api.github.com/repositories/1/commits?per_page=1&page=2>; rel="next", '
      + '<https://api.github.com/repositories/1/commits?per_page=1&page=987>; rel="last"';
    expect(parseLastPage(link)).toBe(987);
  });

  it('returns null without a Link header or rel="last"', async () => {
    const { parseLastPage } = await import('../../routes/github.js');
    expect(parseLastPage(null)).toBeNull();
    expect(parseLastPage('<https://api.github.com/x?page=1>; rel="prev"')).toBeNull();
  });
});
