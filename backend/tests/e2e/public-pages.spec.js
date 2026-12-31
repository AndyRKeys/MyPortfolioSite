/**
 * Load each public page in a real browser and fail if any unhandled JS
 * exceptions occur. Catches the class of errors (null dereferences, failed
 * imports) that curl-based smoke tests cannot see.
 *
 * Migrated from scripts/tests/test-public-pages.js (Puppeteer → Playwright).
 * Runs on Chromium and Firefox via playwright.config.js.
 *
 * Discovered during #389 (jQuery removal): blog and travel pages had JS errors
 * that the HTTP smoke suite did not flag. Only visible once a browser ran the
 * page JS.
 *
 * IMPORTANT: intercepts POST /api/debug/errors so headless-browser internal
 * noise ("Couldn't load fs/zlib" etc.) does not write to the live client_errors
 * table and trigger false alert emails.
 *
 * Machine-readable summary line (preserved for deploy pipeline compat):
 *   [public-pages] status=OK|FAIL passed=N failed=N total=N
 */

import { test, expect } from '@playwright/test';

// ── Static pages ──────────────────────────────────────────────────────────────

// Static pages always included — individual content pages added dynamically below.
const STATIC_PAGES = [
  '/', '/blog/', '/travel/', '/login/', '/setup/', '/privacy/',
  // Christmas theme forced on (#664): the same pages must load cleanly with snow running
  '/?christmas=1', '/blog/?christmas=1', '/travel/?christmas=1',
  // Admin sub-pages (#378) — unauthenticated load still runs all page JS before the auth redirect
  '/admin/', '/admin/posts.html', '/admin/travel.html', '/admin/deploy.html', '/admin/ai-lab.html',
  '/admin/media.html', '/admin/stats.html', '/admin/settings.html',
  '/admin/workspace/', '/admin/workspace/tasks.html', '/admin/workspace/notes.html',
  '/admin/workspace/snippets.html', '/admin/workspace/bookmarks.html', '/admin/workspace/routines.html',
  '/admin/trips.html', '/admin/trip.html',
];

// ── Time budget

// Each page costs a navigation plus PAGE_SETTLE_MS of waiting for deferred
// scripts. One test drives every page, so the default 30 s test timeout ran out
// once the list reached 18 pages (#672). The timeout grows with the list instead:
// PER_PAGE_BUDGET_MS per page (static pages plus the blog and travel post pages
// discovered at run time), plus fixed headroom for discovery and slow starts.
// Playwright applies it per browser project, so Chromium and Firefox each get it.
const PAGE_SETTLE_MS = 1500;
const PER_PAGE_BUDGET_MS = 2000;
const HEADROOM_MS = 30_000;
const DYNAMIC_PAGE_COUNT = 2; // /blog/post/ and /travel/post/, when content exists
const PAGE_COUNT_MAX = STATIC_PAGES.length + DYNAMIC_PAGE_COUNT;
const TEST_TIMEOUT_MS = HEADROOM_MS + PAGE_COUNT_MAX * PER_PAGE_BUDGET_MS;

// ── Dynamic slug discovery ────────────────────────────────────────────────────

// Fetch the first item from an API endpoint and return the value of `field`.
// Uses a browser page so ignoreHTTPSErrors covers the self-signed dev cert.
// Returns null if the request fails or no item is found.
async function fetchFirstField(page, baseURL, apiPath, field) {
  try {
    const items = await page.evaluate(async (url) => {
      try {
        const res = await fetch(url);
        return res.ok ? res.json() : null;
      } catch { return null; }
    }, `${baseURL}${apiPath}`);
    const found = Array.isArray(items) ? items.find((i) => i[field]) : null;
    return found ? found[field] : null;
  } catch {
    return null;
  }
}

// ── Shared results accumulator ────────────────────────────────────────────────

// Counts are accumulated across all test() calls in this file.
// afterAll prints the machine-readable summary for the deploy pipeline.
const results = { passed: 0, failed: 0 };

test.afterAll(() => {
  const total = results.passed + results.failed;
  // A failed test restarts the worker, and the new worker's afterAll would print
  // an empty "status=OK passed=0" line last, which the deploy reads (#714)
  if (total === 0) return;
  const status = results.failed === 0 ? 'OK' : 'FAIL';
  console.log(`[public-pages] status=${status} passed=${results.passed} failed=${results.failed} total=${total}`);
});

// ── Page list builder ─────────────────────────────────────────────────────────

// Build the full page list once (including dynamic slugs) before the test loop.
// Playwright doesn't support dynamic test generation inside beforeAll easily, so
// we use a single test that drives all pages, mirroring the original script's
// sequential approach.

test('all public pages load without unhandled JS errors', async ({ page, baseURL }) => {
  test.setTimeout(TEST_TIMEOUT_MS);
  console.log(`  [public-pages] timeout=${TEST_TIMEOUT_MS}ms — up to ${PAGE_COUNT_MAX} pages × ${PER_PAGE_BUDGET_MS}ms + ${HEADROOM_MS}ms headroom`);

  // Block POST /api/debug/errors — prevents headless-browser noise from
  // polluting the live client_errors table and triggering false alert emails.
  await page.route('**/api/debug/errors', (route) => {
    if (route.request().method() === 'POST') {
      route.fulfill({ status: 200, contentType: 'application/json', body: '{"received":true}' });
    } else {
      route.continue();
    }
  });

  // Discover live content slugs so post-detail pages are exercised too (#397).
  const [blogSlug, travelId] = await Promise.all([
    fetchFirstField(page, baseURL, '/api/posts', 'slug'),
    fetchFirstField(page, baseURL, '/api/travel', 'id'),
  ]);

  const pages = [...STATIC_PAGES];

  if (blogSlug) {
    pages.push(`/blog/post/?slug=${encodeURIComponent(blogSlug)}`);
    console.log(`  [public-pages] blog post discovered: /blog/post/?slug=${blogSlug}`);
  } else {
    console.log('  [public-pages] no published blog post found — /blog/post/ skipped');
  }

  if (travelId) {
    pages.push(`/travel/post/?id=${encodeURIComponent(travelId)}`);
    console.log(`  [public-pages] travel post discovered: /travel/post/?id=${travelId}`);
  } else {
    console.log('  [public-pages] no travel memory found — /travel/post/ skipped');
  }

  // ── Per-page checks ───────────────────────────────────────────────────────

  let allPassed = true;

  for (const path of pages) {
    const url = `${baseURL}${path}`;
    const pageErrors = [];

    // Collect unhandled JS exceptions — extension-sourced errors are ignored
    // (same filter as the original Puppeteer script).
    const onPageError = (err) => {
      if (!err.message.includes('-extension://')) {
        pageErrors.push(err.message);
      }
    };
    page.on('pageerror', onPageError);

    let response;
    try {
      response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
    } catch (err) {
      results.failed++;
      allPassed = false;
      console.log(`  [public-pages] FAIL ${path} — navigation failed: ${err.message}`);
      page.off('pageerror', onPageError);
      continue;
    }

    const status = response ? response.status() : 0;
    // 401 is expected for pages that redirect unauthenticated users — still load the page JS
    if (!response || (status >= 400 && status !== 401)) {
      results.failed++;
      allPassed = false;
      console.log(`  [public-pages] FAIL ${path} — HTTP ${status}`);
      page.off('pageerror', onPageError);
      continue;
    }

    // Allow deferred module imports and inline scripts to finish executing
    await page.waitForTimeout(PAGE_SETTLE_MS);

    page.off('pageerror', onPageError);

    if (pageErrors.length === 0) {
      results.passed++;
      console.log(`  [public-pages] PASS ${path}`);
    } else {
      results.failed++;
      allPassed = false;
      console.log(`  [public-pages] FAIL ${path} — ${pageErrors.length} unhandled JS error(s):`);
      pageErrors.forEach((e) => console.log(`     • ${e}`));
    }
  }

  // Playwright assertion — makes the test red in the runner if any page failed
  expect(allPassed, 'One or more pages had JS errors or HTTP failures — see console output above').toBe(true);
});

// ── Header home link (#714) ───────────────────────────────────────────────────

// Every page that carries the site header, outside the admin (the admin pages
// redirect a logged-out browser, so test-admin-e2e.js I17 covers them). The
// post pages need no slug: the header is static markup either way.
const HEADER_PAGES = [
  '/', '/blog/', '/blog/post/', '/travel/', '/travel/post/', '/ai-blog/', '/ai-blog/post/',
  '/github/', '/search/', '/login/', '/setup/', '/offline.html', '/privacy/',
];

// What the header offers: the logo and the name each sit in a link to /, the
// point at their centre lands in that link (so nothing covers them), and only
// one of the header's home links is in the tab order and the accessibility tree.
function readHeader(page) {
  return page.evaluate(() => {
    const header = document.querySelector('body > header');
    const homeLink = (el) => {
      const a = el && el.closest('a');
      return a && a.getAttribute('href') === '/' && header.contains(a) ? a : null;
    };
    const hit = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return Boolean(homeLink(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)));
    };
    const logo = header && header.querySelector('h1');
    const name = header && header.querySelector('h2');
    const links = header ? [...header.querySelectorAll('a[href="/"]')] : [];
    const label = document.querySelector('.nav-toggle-label');
    return {
      header: Boolean(header),
      logoText: logo ? logo.textContent.trim() : null,
      nameText: name ? name.textContent.trim() : null,
      logoLinked: Boolean(logo && homeLink(logo.firstElementChild || logo)),
      nameLinked: Boolean(name && homeLink(name.firstElementChild || name)),
      logoHit: hit(logo && logo.firstElementChild),
      nameHit: hit(name && name.firstElementChild),
      announced: links.filter((a) => a.tabIndex >= 0 && a.getAttribute('aria-hidden') !== 'true').length,
      toggleLabelInLink: Boolean(label && label.closest('a')),
    };
  });
}

test('the header logo and name link to the homepage on every public page (#714)', async ({ page, baseURL }) => {
  test.setTimeout(HEADROOM_MS + HEADER_PAGES.length * PER_PAGE_BUDGET_MS);
  await page.route('**/api/debug/errors', (route) => {
    if (route.request().method() === 'POST') {
      route.fulfill({ status: 200, contentType: 'application/json', body: '{"received":true}' });
    } else {
      route.continue();
    }
  });

  const failedPages = [];
  for (const path of HEADER_PAGES) {
    await page.goto(`${baseURL}${path}`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    const h = await readHeader(page);
    const ok = h.header && h.logoText === 'A|K' && h.nameText === 'Andy | Keys'
      && h.logoLinked && h.nameLinked && h.logoHit && h.nameHit
      && h.announced === 1 && !h.toggleLabelInLink;
    if (ok) {
      results.passed++;
      console.log(`  [header-home] PASS ${path}`);
    } else {
      results.failed++;
      failedPages.push(path);
      console.log(`  [header-home] FAIL ${path} — ${JSON.stringify(h)}`);
    }
  }
  expect(failedPages, 'Header home link missing or wrong on these pages — see [header-home] lines above').toEqual([]);
});

test('clicking the header logo or name goes to the homepage (#714)', async ({ page, baseURL }) => {
  await page.goto(`${baseURL}/blog/`, { waitUntil: 'domcontentloaded' });
  await page.locator('body > header h1 a').click();
  await expect(page).toHaveURL(`${baseURL}/`);

  await page.goto(`${baseURL}/login/`, { waitUntil: 'domcontentloaded' });
  await page.locator('body > header h2').first().locator('a').click();
  await expect(page).toHaveURL(`${baseURL}/`);
});

test('on a phone the menu button still opens and closes the menu and stays out of any link (#714)', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${baseURL}/blog/`, { waitUntil: 'domcontentloaded' });
  const toggle = page.locator('.nav-toggle');
  await expect(toggle).toBeVisible();
  expect(await toggle.evaluate((el) => Boolean(el.closest('a')))).toBe(false);
  await toggle.click();
  await expect(page.locator('ul.nav')).toHaveClass(/nav-open/);
  await expect(page).toHaveURL(`${baseURL}/blog/`);
  await toggle.click();
  await expect(page.locator('ul.nav')).not.toHaveClass(/nav-open/);
});

// ── Privacy notice and footer link (#717), no email address (#719) ────────────

const mockErrorReports = (page) => page.route('**/api/debug/errors', (route) => {
  if (route.request().method() === 'POST') {
    route.fulfill({ status: 200, contentType: 'application/json', body: '{"received":true}' });
  } else {
    route.continue();
  }
});

// Every page with a footer (login, search, setup and the admin have none)
const FOOTER_PAGES = [
  '/', '/blog/', '/blog/post/', '/travel/', '/travel/post/', '/ai-blog/', '/ai-blog/post/',
  '/github/', '/offline.html', '/privacy/',
];

// The deploy opens the site as https://nginx:3001, a name the dev certificate
// doesn't cover. ignoreHTTPSErrors hides that for pages, but not for Chromium's
// service worker script, which logs a console error. The worker isn't tested
// here (pwa.spec.js does that), so it is blocked.
test.describe('privacy notice', () => {
  test.use({ serviceWorkers: 'block' });

  test('/privacy/ loads with no console errors or CSP violations (#717)', async ({ page, baseURL }) => {
    await mockErrorReports(page);
    // Collect CSP violations from the page itself (inline script or style, a blocked origin)
    await page.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener('securitypolicyviolation', (e) => {
        window.__cspViolations.push(`${e.violatedDirective} ${e.blockedURI}`);
      });
    });
    const problems = [];
    page.on('pageerror', (err) => problems.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      // Only the page's own errors: a failed API call on a static harness is a network error, not the page's
      if (msg.type() === 'error' && !/Failed to load resource/.test(msg.text())) problems.push(`console: ${msg.text()}`);
    });
    const res = await page.goto(`${baseURL}/privacy/`, { waitUntil: 'load' });
    expect(res.status()).toBe(200);
    await page.waitForTimeout(PAGE_SETTLE_MS);
    const csp = await page.evaluate(() => window.__cspViolations);
    console.log(`  [privacy] ${problems.length + csp.length === 0 ? 'PASS' : 'FAIL'} /privacy/ — console/page errors=${problems.length} csp=${csp.length}`);
    expect(problems, 'console or page errors on /privacy/').toEqual([]);
    expect(csp, 'CSP violations on /privacy/').toEqual([]);

    // The notice covers each thing the site records, with its limit
    await expect(page.locator('h2', { hasText: 'Privacy notice' })).toBeVisible();
    await expect(page.locator('#privacy-updated')).toContainText(/Last updated: \d{1,2} \w+ 20\d\d/);
    await expect(page.locator('#privacy-server-logs')).toContainText('30 days');
    await expect(page.locator('#privacy-logins')).toContainText('90 days');
    await expect(page.locator('#privacy-backups')).toContainText('up to 8 days');
    await expect(page.locator('#privacy-contact')).toContainText('does not store');
    await expect(page.locator('#privacy-trips-mail')).toContainText('masked copy of the sender\'s address is kept in the logs for 90 days');
    await expect(page.locator('main a[href="/#contact-form-section"]').first()).toBeVisible();
    await expect(page.locator('main a[href^="https://www.odpa.gg/"]')).toBeVisible();
    await expect(page.locator('#privacy-basis')).toContainText('legitimate interests');
    await expect(page.locator('#privacy-other')).toContainText('GitHub');
    // No email address anywhere on the page
    expect(await page.locator('a[href^="mailto:"]').count()).toBe(0);
  });
});

test('every page footer links to /privacy/ (#717)', async ({ page, baseURL }) => {
  test.setTimeout(HEADROOM_MS + FOOTER_PAGES.length * PER_PAGE_BUDGET_MS);
  await mockErrorReports(page);
  const failedPages = [];
  for (const path of FOOTER_PAGES) {
    await page.goto(`${baseURL}${path}`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    const link = page.locator('footer a[href="/privacy/"]');
    const ok = (await link.count()) === 1 && (await link.textContent()).trim() === 'Privacy' && await link.isVisible();
    console.log(`  [footer-privacy] ${ok ? 'PASS' : 'FAIL'} ${path}`);
    if (ok) results.passed++; else { results.failed++; failedPages.push(path); }
  }
  expect(failedPages, 'Footer Privacy link missing on these pages — see [footer-privacy] lines above').toEqual([]);

  await page.goto(`${baseURL}/blog/`, { waitUntil: 'domcontentloaded' });
  await page.locator('footer a[href="/privacy/"]').click();
  await expect(page).toHaveURL(`${baseURL}/privacy/`);
});

test('the login page has a small Privacy link next to the email form (#717)', async ({ page, baseURL }) => {
  await mockErrorReports(page);
  await page.goto(`${baseURL}/login/`, { waitUntil: 'domcontentloaded' });
  const link = page.locator('#login-card .login-privacy a[href="/privacy/"]');
  await expect(link).toBeVisible();
  await expect(link).toHaveText('Privacy');
  await link.click();
  await expect(page).toHaveURL(`${baseURL}/privacy/`);
});

for (const [label, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]]) {
  test(`homepage: no mailto: link, and "Get in touch" goes to the contact form on ${label} (#719)`, async ({ page, baseURL }) => {
    await page.setViewportSize(viewport);
    await mockErrorReports(page);
    await page.goto(`${baseURL}/`, { waitUntil: 'domcontentloaded' });
    expect(await page.locator('a[href^="mailto:"]').count(), 'mailto: links on the homepage').toBe(0);
    const link = page.locator('.contact-info a');
    await expect(link).toHaveCount(1);
    await expect(link).toHaveAttribute('href', '#contact-form-section');
    await expect(link).toHaveText('Send me a message');
    await link.click();
    await expect(page).toHaveURL(`${baseURL}/#contact-form-section`);
    await expect(page.locator('#contact-form')).toBeInViewport();
  });
}
