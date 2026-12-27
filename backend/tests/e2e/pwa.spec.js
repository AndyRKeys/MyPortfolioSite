/**
 * Installable app and offline (#549): the service worker in a real browser.
 *
 * Checks that the worker registers with a cache named after the deploy
 * version, never stores admin pages or non-allow-listed API responses, and
 * that offline navigation shows cached public pages, the offline page, or the
 * admin offline message.
 *
 * Certificates: the deploy runs this against https://nginx with a certificate
 * for the real host name. Chromium refuses to register a service worker on a
 * certificate error even with ignoreHTTPSErrors, so Chromium is launched with
 * --ignore-certificate-errors for this spec only. Firefox registers without it.
 * Offline checks run in Chromium only (see FIREFOX_OFFLINE).
 *
 * Like public-pages.spec.js, POST /api/debug/errors is answered locally so
 * headless-browser noise never reaches the client_errors table.
 */

import { test as base, expect } from '@playwright/test';

const test = base.extend({
  launchOptions: [async ({ browserName, launchOptions }, use) => {
    const args = browserName === 'chromium'
      ? [...(launchOptions.args || []), '--ignore-certificate-errors']
      : launchOptions.args;
    await use({ ...launchOptions, args });
  }, { scope: 'worker' }],
});

test.use({ serviceWorkers: 'allow' });

test.beforeEach(async ({ page }) => {
  await page.route('**/api/debug/errors', (route) => {
    if (route.request().method() === 'POST') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"received":true}' });
    }
    return route.continue();
  });
});

// ── Helpers

// Loads a page and waits until the worker controls it (pwa.js registers it).
async function loadControlled(page, path) {
  await page.goto(path);
  await page.waitForFunction(() => Boolean(navigator.serviceWorker && navigator.serviceWorker.controller), null, { timeout: 10_000 });
}

// Every cached entry: cache name, URL, status.
async function cachedEntries(page) {
  return page.evaluate(async () => {
    const out = [];
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const req of await cache.keys()) {
        const res = await cache.match(req);
        out.push({ cache: name, url: req.url, status: res ? res.status : null });
      }
    }
    return out;
  });
}

// True once any cache holds a response for this same-origin path.
async function isCached(page, path) {
  return page.evaluate(async (url) => Boolean(await caches.match(url)), path);
}

// Loads the real rules into the page so cached URLs are checked against them.
async function injectRules(page) {
  await page.addScriptTag({ url: '/resources/js/sw-rules.js' });
}

// Playwright's offline mode in Firefox fails requests before the service
// worker sees them (NS_ERROR_OFFLINE), so offline checks run in Chromium only.
// Firefox still runs the registration and what-is-cached checks.
const FIREFOX_OFFLINE = 'Playwright offline emulation in Firefox bypasses the service worker';

// ── Tests

test('registers a root-scoped worker whose cache carries the deploy version', async ({ page }) => {
  await loadControlled(page, '/');
  const scope = await page.evaluate(async () => (await navigator.serviceWorker.getRegistration('/')).scope);
  expect(new URL(scope).pathname).toBe('/');

  const src = await page.locator('script[src^="/resources/js/pwa.js"]').getAttribute('src');
  const version = new URL(src, page.url()).searchParams.get('v');
  expect(version, 'nginx adds ?v=<deploy version> to pwa.js').toBeTruthy();

  const ours = (await page.evaluate(() => caches.keys())).filter((k) => k.startsWith('portfolio-'));
  expect(ours).toEqual([`portfolio-${version}`]);
});

test('never caches admin pages or non-allow-listed API responses', async ({ page }) => {
  await loadControlled(page, '/');
  for (const path of ['/', '/blog/', '/travel/', '/ai-blog/', '/admin/']) {
    await page.goto(path);
    await page.waitForLoadState('networkidle').catch(() => {});
  }
  await page.goto('/');
  await page.evaluate(() => fetch('/api/auth/setup/status').catch(() => null));

  await injectRules(page);
  const origin = new URL(page.url()).origin;
  const entries = await cachedEntries(page);
  expect(entries.length).toBeGreaterThan(0);
  const bad = await page.evaluate(({ urls, origin }) => urls.filter((url) => {
    const path = new URL(url).pathname;
    if (path === '/admin' || path.startsWith('/admin/') || path.startsWith('/api/auth')) return true;
    if (path.startsWith('/api/')) return PortfolioSw.classify({ method: 'GET', url, origin }) !== 'public-api';
    return false;
  }), { urls: entries.map((e) => e.url), origin });
  expect(bad).toEqual([]);
});

test('offline, a visited public page shows its cached content', async ({ page, context, browserName }) => {
  test.skip(browserName === 'firefox', FIREFOX_OFFLINE);
  // The first visit installs the worker; files it loaded before taking control
  // aren't cached, so visit once more online, as a returning visitor would.
  await loadControlled(page, '/blog/');
  await page.reload();
  // Cards may be hidden behind the timeline view; they are rendered either way
  const cards = page.locator('#posts-list .post-card');
  await expect.poll(() => cards.count()).toBeGreaterThan(0);
  const onlineTitles = await cards.allTextContents();

  await context.setOffline(true);
  await page.reload();
  await expect.poll(() => cards.count()).toBeGreaterThan(0);
  await expect(page.locator('#posts-list')).not.toContainText('Could not load posts');
  expect(await cards.allTextContents()).toEqual(onlineTitles);
});

test('offline, an unvisited public page shows the offline page', async ({ page, context, browserName }) => {
  test.skip(browserName === 'firefox', FIREFOX_OFFLINE);
  await loadControlled(page, '/');
  await context.setOffline(true);
  const res = await page.goto('/travel/');
  expect(res.status()).toBe(200);
  await expect(page.locator('#offline-title')).toHaveText("You're offline");
  await expect(page.locator('#offline-admin')).toBeHidden();
  const headerBg = await page.evaluate(() => getComputedStyle(document.querySelector('body > header')).backgroundImage);
  expect(headerBg, 'the site stylesheet is applied').toContain('gradient');
});

test('offline, admin shows the admin offline message and no admin content', async ({ page, context, browserName }) => {
  test.skip(browserName === 'firefox', FIREFOX_OFFLINE);
  // Take control on a page that doesn't redirect, then visit the admin online
  // while controlled (it redirects to /login/), so the worker had its chance to
  // store admin pages and must not have
  await loadControlled(page, '/');
  await page.goto('/admin/posts.html');
  await page.waitForLoadState('networkidle').catch(() => {});
  await context.setOffline(true);
  const res = await page.goto('/admin/posts.html');
  expect(res.status()).toBe(200);
  await expect(page.locator('#offline-admin')).toBeVisible();
  await expect(page.locator('#offline-admin')).toContainText('The admin needs a connection');
  expect(await page.locator('[class*="admin-"], [id^="admin-"]').count()).toBe(0);
});

test('cross-origin requests are left alone', async ({ page }) => {
  await loadControlled(page, '/travel/');
  await page.reload();
  await page.waitForLoadState('networkidle').catch(() => {});
  const origin = new URL(page.url()).origin;
  const foreign = (await cachedEntries(page)).filter((e) => new URL(e.url).origin !== origin);
  expect(foreign).toEqual([]);
});

test('a cached upload image still loads offline; Range requests are not cached', async ({ page, context, browserName }) => {
  test.skip(browserName === 'firefox', FIREFOX_OFFLINE);
  await loadControlled(page, '/travel/');
  const upload = await page.evaluate(async () => {
    const posts = await (await fetch('/api/travel')).json();
    for (const post of posts) {
      const urls = [post.media_url, ...((post.media || []).map((m) => m.media_url || m.url))];
      const hit = urls.find((u) => typeof u === 'string' && u.startsWith('/uploads/') && /\.(png|jpe?g|webp|gif)$/i.test(u));
      if (hit) return hit;
    }
    return null;
  });
  test.skip(!upload, 'no travel post with an uploaded image on this site');

  const online = await page.evaluate(async (url) => {
    const full = await fetch(url);
    const ranged = await fetch(url, { headers: { Range: 'bytes=0-15' } });
    return { full: full.status, ranged: ranged.status };
  }, upload);
  expect(online.full).toBe(200);
  expect([200, 206]).toContain(online.ranged);

  await injectRules(page); // before going offline: the page itself never loads the rules
  // The worker stores the image after handing it over (storeLater), and a
  // large original takes a second or two to land. Going offline before then
  // makes the offline fetch fail on a busy run (#726), so wait until it's there.
  await expect.poll(() => isCached(page, upload), {
    message: `the worker stores ${upload} after the online fetch`,
    timeout: 15_000,
  }).toBe(true);
  await context.setOffline(true);
  const offline = await page.evaluate(async (url) => {
    const res = await fetch(url);
    return { status: res.status, size: (await res.arrayBuffer()).byteLength };
  }, upload);
  expect(offline.status).toBe(200);
  expect(offline.size).toBeGreaterThan(0);

  const entries = await cachedEntries(page);
  expect(entries.some((e) => new URL(e.url).pathname === upload)).toBe(true);
  const notCacheable = await page.evaluate((list) => list.filter((e) => !PortfolioSw.isCacheableResponse({ status: e.status, type: 'basic' })), entries);
  expect(notCacheable).toEqual([]);
});

test('error reports still reach the test route while the worker controls the page', async ({ page }) => {
  // Every browser spec answers POST /api/debug/errors itself so headless noise
  // never reaches the client_errors table. The worker leaves writes to the
  // browser (no respondWith), which keeps page.route in the path.
  let intercepted = 0;
  await page.route('**/api/debug/errors', (route) => {
    intercepted++;
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"received":true}' });
  });
  await loadControlled(page, '/');
  const status = await page.evaluate(async () => (await fetch('/api/debug/errors', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  })).status);
  expect(status).toBe(200);
  expect(intercepted).toBe(1);
});

test('public pages swallow the install offer and never show a prompt', async ({ page }) => {
  await page.goto('/blog/');
  await page.waitForFunction(() => document.readyState === 'complete');
  const result = await page.evaluate(() => {
    const event = new Event('beforeinstallprompt', { cancelable: true });
    let prompts = 0;
    event.prompt = () => { prompts++; };
    window.dispatchEvent(event);
    return { prevented: event.defaultPrevented, prompts, button: Boolean(document.getElementById('install-app-btn')) };
  });
  expect(result).toEqual({ prevented: true, prompts: 0, button: false });
});

test('after a deploy, an unversioned module import comes from the network, not the cache', async ({ page }) => {
  // nginx versions only the <script> tags; imports inside modules carry no ?v=.
  // Stand in for the copy an older deploy cached: same URL, older contents.
  await loadControlled(page, '/blog/');
  await page.reload();
  const cards = page.locator('#posts-list .post-card');
  await expect.poll(() => cards.count()).toBeGreaterThan(0);
  await page.evaluate(async () => {
    const name = (await caches.keys()).find((k) => k.startsWith('portfolio-'));
    const cache = await caches.open(name);
    await cache.put(new URL('/resources/js/config.js', location.origin).href, new Response(
      "export const isDev = false;\nexport const API_BASE = '/stale-api';\n",
      { headers: { 'Content-Type': 'text/javascript' } },
    ));
  });
  await page.reload();
  await expect.poll(() => cards.count()).toBeGreaterThan(0);
  await expect(page.locator('#posts-list')).not.toContainText('Could not load posts');
});

test('a failed cache write never turns an online response into the offline page', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'Playwright runs code inside a service worker in Chromium only');
  await loadControlled(page, '/');
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  // A full disk or quota: every cache write fails
  await worker.evaluate(() => {
    Cache.prototype.put = () => Promise.reject(new DOMException('storage full', 'QuotaExceededError'));
  });
  const res = await page.goto('/blog/');
  expect(res.status()).toBe(200);
  await expect(page.locator('#offline-title')).toHaveCount(0);
  await expect.poll(() => page.locator('#posts-list .post-card').count()).toBeGreaterThan(0);
  const api = await page.evaluate(async () => (await fetch('/api/posts')).status);
  expect(api).toBe(200);
});

test('token addresses, login and search are never stored', async ({ page }) => {
  // A legacy magic link is /login/?token=<raw>; /blog/ ignores the parameter, so
  // the check runs there without sending a login attempt (which would alert, #684)
  await loadControlled(page, '/');
  for (const path of ['/blog/?token=pwa-spec-not-a-token', '/login/', '/search/?q=pwa-spec']) {
    await page.goto(path);
    await page.waitForLoadState('networkidle').catch(() => {});
  }
  const urls = (await cachedEntries(page)).map((e) => new URL(e.url));
  expect(urls.filter((u) => u.searchParams.has('token')).map(String)).toEqual([]);
  expect(urls.filter((u) => u.pathname === '/login/' || u.pathname === '/search/').map(String)).toEqual([]);
});

test('a site that no longer loads pwa.js retires the worker (rollback past #549)', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'Playwright routes service worker requests in Chromium only');
  await loadControlled(page, '/');
  // Stand in for a rolled-back site: the same page, without the pwa.js tag
  await context.route('**/github/', async (route) => {
    const res = await route.fetch();
    const body = (await res.text()).replace(/<script type="module" src="\/resources\/js\/pwa\.js[^"]*"><\/script>/, '');
    await route.fulfill({ response: res, body });
  });
  await page.goto('/github/');
  await expect.poll(() => page.evaluate(async () => {
    const reg = await navigator.serviceWorker.getRegistration('/');
    const ours = (await caches.keys()).filter((k) => k.startsWith('portfolio-'));
    return { registered: Boolean(reg), caches: ours.length };
  }), { timeout: 10_000 }).toEqual({ registered: false, caches: 0 });
});

test('the dev site installs as the orange "AK dev" app, prod as "Andy Keys"', async ({ page }) => {
  // The same spec runs on dev (https://nginx:3001) and prod (https://nginx):
  // the site's own isDev rule says which manifest and colours to expect
  await page.goto('/');
  const isDev = await page.evaluate(async () => (await import('/resources/js/config.js')).isDev);
  const manifest = await page.evaluate(async () => (await fetch('/manifest.webmanifest')).json());
  const theme = page.locator('meta[name="theme-color"]');
  const touchIcon = page.locator('link[rel="apple-touch-icon"]');
  if (isDev) {
    expect(manifest.short_name).toBe('AK dev');
    expect(manifest.theme_color).toBe('#ff8c00');
    await expect(theme).toHaveAttribute('content', '#ff8c00');
    await expect(touchIcon).toHaveAttribute('href', /\/resources\/img\/icons\/apple-touch-icon-dev\.png$/);
  } else {
    expect(manifest.short_name).toBe('Andy Keys');
    await expect(theme).toHaveAttribute('content', '#1a1a1a');
    await expect(touchIcon).toHaveAttribute('href', /\/resources\/img\/icons\/apple-touch-icon\.png/);
  }
});
