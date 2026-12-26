// What the service worker may cache (#549). Pure rules, no browser needed.
// Usage: node --test scripts/tests/test-sw-rules.mjs   (Node 22 or later)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../../resources/js/sw-rules.js';

const R = globalThis.PortfolioSw;
const ORIGIN = 'https://andykeys.me';

const get = (path, extra = {}) => ({ method: 'GET', url: ORIGIN + path, origin: ORIGIN, ...extra });
const nav = (path) => get(path, { mode: 'navigate' });
const classOf = (req) => R.classify(req);

function expectAll(cases, expected) {
  for (const req of cases) {
    assert.equal(classOf(req), expected, `${req.method} ${req.url}${req.mode ? ' (' + req.mode + ')' : ''}`);
  }
}

test('the public lists are allow-listed, with any query string', () => {
  expectAll([get('/api/posts'), get('/api/posts?limit=5'), get('/api/travel'), get('/api/ai-blog')], 'public-api');
});

test('single public posts by key are allow-listed', () => {
  expectAll([
    get('/api/posts/my-first-post'),
    get('/api/travel/123e4567-e89b-12d3-a456-426614174000'),
    get('/api/ai-blog/ai-dev-day-41-2026-12-26'),
  ], 'public-api');
});

test('reserved keys, extra segments, trailing slashes and odd characters are never cached', () => {
  expectAll([
    get('/api/posts/all'),
    get('/api/ai-blog/all'),
    get('/api/ai-blog/schedule'),
    get('/api/ai-blog/generate'),
    get('/api/travel/admin/5'),
    get('/api/posts/admin/5'),
    get('/api/posts/admin'),
    get('/api/posts/'),
    get('/api/posts/a%2Fb'),
    get('/api/posts/a.b'),
    get('/api/posts/a/b'),
  ], 'network-only');
});

test('every other API path is never cached', () => {
  expectAll([
    get('/api/auth/setup/status'),
    get('/api/stats/jobs'),
    get('/api/search?q=x'),
    get('/api/workspace/tasks'),
    get('/api/github/activity'),
    get('/api/debug/client-errors'),
    get('/api'),
    get('/api/'),
  ], 'network-only');
});

test('writes and authenticated reads are never cached', () => {
  expectAll([
    { method: 'POST', url: ORIGIN + '/api/posts', origin: ORIGIN },
    { method: 'PUT', url: ORIGIN + '/resources/css/styles.css', origin: ORIGIN },
    get('/api/posts', { hasAuthorization: true }),
    get('/resources/js/admin.js', { hasAuthorization: true }),
  ], 'network-only');
});

test('Range requests are never cached', () => {
  expectAll([get('/uploads/x.mp4', { hasRange: true }), get('/api/posts', { hasRange: true })], 'network-only');
});

test('versioned static files and the manifest are static (stale-while-revalidate)', () => {
  expectAll([get('/resources/css/style.css?v=abc123'), get('/resources/js/blog.js?v=abc123'), get('/manifest.webmanifest')], 'static');
});

test('unversioned static files and uploads are static-fresh (network first)', () => {
  // Module imports inside JS carry no ?v=, so a cached copy could be one deploy stale (#549 C1)
  expectAll([
    get('/resources/js/utils/html.js'),
    get('/resources/js/config.js'),
    get('/resources/js/config.js?v='),
    get('/resources/img/icons/icon-192.png'),
    get('/uploads/abc.webp'),
  ], 'static-fresh');
});

test('paths are checked after normalising, and fail closed', () => {
  // nginx merges slashes and decodes %xx, so these reach admin or API routes (#549 M1)
  expectAll([nav('//admin/posts.html'), nav('/%61dmin/'), nav('/blog/%2e%2e/admin/'), nav('/%E0%A4%A'), nav('//blog/')], 'admin-page');
  expectAll([
    get('/api//posts/x'),
    get('/api/posts//'),
    get('/%61pi/posts'),
    get('//api/posts'),
    get('/%E0%A4%A'),
    get('/resources/%2e%2e/admin/index.html'),
    get('//resources/js/blog.js?v=abc'),
  ], 'network-only');
});

test('navigation cache keys never hold a token, and login and search are never stored', () => {
  const key = (path) => R.navigationCacheKey(ORIGIN + path, ORIGIN);
  assert.equal(key('/login/?token=abc'), null);
  assert.equal(key('/blog/?token=abc'), null);
  assert.equal(key('/blog/?TOKEN=abc'), null);
  assert.equal(key('/login/'), null);
  assert.equal(key('/search/?q=secret'), null);
  assert.equal(key('/search/'), null);
  assert.equal(key('/blog/'), ORIGIN + '/blog/');
  assert.equal(key('/blog/post/?slug=x'), ORIGIN + '/blog/post/?slug=x');
});

test('navigations under /admin/ are admin pages', () => {
  expectAll([nav('/admin/'), nav('/admin/posts.html'), nav('/admin/workspace/tasks.html'), nav('/admin')], 'admin-page');
});

test('other same-origin navigations are public pages', () => {
  expectAll([nav('/'), nav('/blog/'), nav('/blog/post.html?slug=x'), nav('/offline.html'), nav('/privacy/'), nav('/administrator/')], 'public-page');
});

test('non-navigation fetches of pages are not cached', () => {
  expectAll([get('/admin/posts.html'), get('/blog/'), get('/sw.js')], 'network-only');
});

test('cross-origin requests are left to the browser', () => {
  expectAll([
    get('', { url: 'https://fonts.googleapis.com/css2?family=Inter' }),
    get('', { url: 'https://a.tile.openstreetmap.org/1/1/1.png' }),
    get('', { url: 'https://api.github.com/users/x/events' }),
    { method: 'POST', url: 'https://nominatim.openstreetmap.org/search', origin: ORIGIN },
    { ...nav('/'), url: 'https://example.com/admin/' },
  ], 'bypass');
});

test('cache names carry the deploy version', () => {
  assert.equal(R.CACHE_PREFIX, 'portfolio-');
  assert.equal(R.cacheNameFor('abc1234'), 'portfolio-abc1234');
});

test('activate deletes only our other caches', () => {
  assert.deepEqual(R.cachesToDelete(['portfolio-old', 'portfolio-abc1234', 'other-app'], 'portfolio-abc1234'), ['portfolio-old']);
  assert.deepEqual(R.cachesToDelete([], 'portfolio-x'), []);
});

test('only full, same-origin 200 responses are stored', () => {
  assert.equal(R.isCacheableResponse({ status: 200, type: 'basic' }), true);
  for (const res of [
    { status: 206, type: 'basic' },
    { status: 404, type: 'basic' },
    { status: 500, type: 'basic' },
    { status: 0, type: 'opaque' },
    { status: 200, type: 'cors' },
  ]) {
    assert.equal(R.isCacheableResponse(res), false, JSON.stringify(res));
  }
});
