/**
 * Post detail pages (#648): /blog/post/, /ai-blog/post/ and /travel/post/.
 *
 * All three share one loader (resources/js/utils/postDetailPage.js). Each case
 * here answers the page's API call with a fixed response, then checks what the
 * visitor sees: the tab title, the heading, the date, and whether the post or
 * the "not found" message is shown. The expected values were recorded from the
 * pages before the loader was shared, so any change to them is a regression.
 *
 * Read-only: every API call the pages make is answered here, never sent, so it
 * runs safely against any environment. Runs on Chromium and Firefox with the
 * public pages check (npm run test:public-pages).
 */
import { test, expect } from '@playwright/test';

const MARKDOWN = '# Heading\n\nSome **bold** text.<script>alert(1)</script>';
const MARKDOWN_HTML = '<h1>Heading</h1>\n<p>Some <strong>bold</strong> text.</p>\n';

const CASES = [
  // ── Blog posts
  {
    name: 'blog: post_date shown as a long en-GB date',
    path: '/blog/post/?slug=hello-world',
    api: { url: '/api/posts/hello-world', status: 200, body: { title: 'Hello World', post_date: '2026-05-04T00:00:00.000Z', published_at: '2026-06-01T12:00:00Z', body_markdown: MARKDOWN } },
    want: { docTitle: 'Hello World | AK Portfolio', header: 'Hello World', title: 'Hello World', date: '4 May 2026', body: true, error: false, markdown: MARKDOWN_HTML },
  },
  {
    name: 'blog: published_at used when there is no post_date',
    path: '/blog/post/?slug=no-post-date',
    api: { url: '/api/posts/no-post-date', status: 200, body: { title: 'No Post Date', post_date: null, published_at: '2026-06-01T12:00:00Z', body_markdown: '' } },
    want: { docTitle: 'No Post Date | AK Portfolio', header: 'No Post Date', title: 'No Post Date', date: '1 June 2026', body: true, error: false, markdown: '' },
  },
  {
    name: 'blog: no date at all leaves the date empty',
    path: '/blog/post/?slug=undated',
    api: { url: '/api/posts/undated', status: 200, body: { title: 'Undated', post_date: null, published_at: null, body_markdown: 'x' } },
    want: { docTitle: 'Undated | AK Portfolio', header: 'Undated', title: 'Undated', date: '', body: true, error: false, markdown: '<p>x</p>\n' },
  },
  {
    name: 'blog: an unreadable date leaves the date empty',
    path: '/blog/post/?slug=bad-date',
    api: { url: '/api/posts/bad-date', status: 200, body: { title: 'Bad Date', post_date: 'not-a-date', body_markdown: 'x' } },
    want: { docTitle: 'Bad Date | AK Portfolio', header: 'Bad Date', title: 'Bad Date', date: '', body: true, error: false, markdown: '<p>x</p>\n' },
  },
  {
    name: 'blog: 404 shows the not-found message',
    path: '/blog/post/?slug=missing',
    api: { url: '/api/posts/missing', status: 404, body: { error: 'Post not found' } },
    want: { docTitle: 'Post | AK Portfolio', header: 'Loading…', title: '', date: '', body: false, error: true, markdown: '' },
  },
  {
    name: 'blog: no slug shows the not-found message without calling the API',
    path: '/blog/post/',
    api: null,
    want: { docTitle: 'Post | AK Portfolio', header: 'Loading…', title: '', date: '', body: false, error: true, markdown: '' },
  },

  // ── AI dev blog entries
  {
    name: 'ai-blog: post_date shown as a long en-GB date',
    path: '/ai-blog/post/?slug=day-one',
    api: { url: '/api/ai-blog/day-one', status: 200, body: { title: 'Day One', post_date: '2026-12-24', published_at: null, body_markdown: MARKDOWN } },
    want: { docTitle: 'Day One | AI Dev Blog | AK Portfolio', header: 'Day One', title: 'Day One', date: '24 December 2026', body: true, error: false, markdown: MARKDOWN_HTML },
  },
  {
    name: 'ai-blog: published_at used when there is no post_date',
    path: '/ai-blog/post/?slug=pub-only',
    api: { url: '/api/ai-blog/pub-only', status: 200, body: { title: 'Pub Only', published_at: '2026-03-15T09:30:00Z', body_markdown: '' } },
    want: { docTitle: 'Pub Only | AI Dev Blog | AK Portfolio', header: 'Pub Only', title: 'Pub Only', date: '15 March 2026', body: true, error: false, markdown: '' },
  },
  {
    name: 'ai-blog: 500 shows the not-found message',
    path: '/ai-blog/post/?slug=broken',
    api: { url: '/api/ai-blog/broken', status: 500, body: { error: 'boom' } },
    want: { docTitle: 'AI Dev Blog | AK Portfolio', header: 'Loading…', title: '', date: '', body: false, error: true, markdown: '' },
  },
  {
    name: 'ai-blog: no slug shows the not-found message',
    path: '/ai-blog/post/',
    api: null,
    want: { docTitle: 'AI Dev Blog | AK Portfolio', header: 'Loading…', title: '', date: '', body: false, error: true, markdown: '' },
  },

  // ── Travel memories
  {
    name: 'travel: title, date, location and notes shown',
    path: '/travel/post/?id=42',
    api: { url: '/api/travel/42', status: 200, body: { id: 42, title: 'Kyoto', post_date: '2025-10-03', location: 'Kyoto, Japan', location_estimated: true, notes: 'Temples.', lat: null, lng: null, media: [] } },
    want: { docTitle: 'Kyoto | AK Portfolio', header: 'Kyoto', title: 'Kyoto', date: '3 October 2025', body: true, error: false, location: '~ Kyoto, Japan', notes: 'Temples.' },
  },
  {
    name: 'travel: map and media gallery shown for a located memory',
    path: '/travel/post/?id=43',
    api: { url: '/api/travel/43', status: 200, body: { id: 43, title: 'Oslo', post_date: '2024-02-29T00:00:00.000Z', location: 'Oslo', location_estimated: false, notes: '', lat: '59.91', lng: '10.75', media: [{ url: '/resources/img/placeholder-transparent.png', type: 'image/png' }, { url: '/x.mp4', type: 'video/mp4' }] } },
    want: { docTitle: 'Oslo | AK Portfolio', header: 'Oslo', title: 'Oslo', date: '29 February 2024', body: true, error: false, location: 'Oslo', notes: '', map: true, thumbs: 2 },
  },
  {
    name: 'travel: untitled memory falls back to "Travel Memory"',
    path: '/travel/post/?id=7',
    api: { url: '/api/travel/7', status: 200, body: { id: 7, title: '', post_date: null, location: '', notes: null, media: [] } },
    want: { docTitle: 'Travel Memory | AK Portfolio', header: 'Travel Memory', title: 'Travel Memory', date: '', body: true, error: false, location: '', notes: '' },
  },
  {
    name: 'travel: 404 shows the not-found message',
    path: '/travel/post/?id=999',
    api: { url: '/api/travel/999', status: 404, body: { error: 'Not found' } },
    want: { docTitle: 'Travel Memory | AK Portfolio', header: 'Loading…', title: '', date: '', body: false, error: true },
  },
  {
    name: 'travel: no id shows the not-found message',
    path: '/travel/post/',
    api: null,
    want: { docTitle: 'Travel Memory | AK Portfolio', header: 'Loading…', title: '', date: '', body: false, error: true },
  },
];

// What the visitor sees once the page has settled
function visibleState(page) {
  return page.evaluate(() => {
    const text = (id) => {
      const el = document.getElementById(id);
      return el ? el.textContent : null;
    };
    const shown = (id) => {
      const el = document.getElementById(id);
      return !!el && !el.classList.contains('hidden');
    };
    const md = document.getElementById('post-markdown');
    return {
      // dev-env.js adds "[DEV] " on localhost and the dev server, racing the loader
      docTitle: document.title.replace(/^\[DEV\] /, ''),
      header: text('post-header-title'),
      title: text('post-title'),
      date: text('post-date'),
      loading: shown('post-loading'),
      body: shown('post-body'),
      error: shown('post-error'),
      markdown: md ? md.innerHTML : null,
      location: text('post-location'),
      notes: text('post-notes'),
      map: !!document.querySelector('#post-map.leaflet-container'),
      thumbs: document.querySelectorAll('#post-media-gallery .gallery-thumb').length,
    };
  });
}

for (const c of CASES) {
  test(`post detail — ${c.name}`, async ({ page }) => {
    const apiCalls = [];
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    // CSP violations would mean a new module or inline script the policy blocks
    await page.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener('securitypolicyviolation', (e) => {
        window.__cspViolations.push(e.violatedDirective + ' ' + e.blockedURI);
      });
    });

    // Answer every API call here: nothing reaches a real backend
    await page.route('**/api/**', (route) => {
      const url = new URL(route.request().url());
      apiCalls.push(url.pathname);
      if (c.api && url.pathname === c.api.url) {
        return route.fulfill({ status: c.api.status, contentType: 'application/json', body: JSON.stringify(c.api.body) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });
    // Map tiles: answered empty so the test never depends on openstreetmap.org
    await page.route('https://*.tile.openstreetmap.org/**', (route) => route.fulfill({ status: 204, body: '' }));

    await page.goto(c.path, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
      const loading = document.getElementById('post-loading');
      return loading && loading.classList.contains('hidden');
    });
    // Markdown is parsed after the fetch resolves; give it a moment to land
    await page.waitForTimeout(200);

    const state = await visibleState(page);
    console.log(`  [post-detail] ${c.path} ${JSON.stringify(state)}`);

    expect(state.loading, 'loading message hidden').toBe(false);
    expect(state.docTitle).toBe(c.want.docTitle);
    expect(state.header).toBe(c.want.header);
    expect(state.title).toBe(c.want.title);
    expect(state.date).toBe(c.want.date);
    expect(state.body, 'post body shown').toBe(c.want.body);
    expect(state.error, 'not-found message shown').toBe(c.want.error);
    if ('markdown' in c.want) expect(state.markdown).toBe(c.want.markdown);
    if ('location' in c.want) expect(state.location).toBe(c.want.location);
    if ('notes' in c.want) expect(state.notes).toBe(c.want.notes);
    if ('map' in c.want) expect(state.map, 'map drawn').toBe(c.want.map);
    if ('thumbs' in c.want) expect(state.thumbs).toBe(c.want.thumbs);

    if (c.api) expect(apiCalls).toContain(c.api.url);
    else expect(apiCalls.filter((p) => /^\/api\/(posts|ai-blog|travel)\//.test(p))).toEqual([]);

    expect(pageErrors, 'no unhandled JS errors').toEqual([]);
    expect(await page.evaluate(() => window.__cspViolations), 'no CSP violations').toEqual([]);
  });
}
