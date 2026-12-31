/**
 * Error-logger contract tests against the live deployed site.
 *
 * Migrated from scripts/tests/test-error-logger-browser.js (Puppeteer → Playwright, #535).
 * Loads real pages from the running nginx and answers POST /api/debug/errors
 * in the test (page.route) to capture the reports and simulate the backend
 * being up or down — so buffering/drain is exercised without taking the
 * backend down, and nothing reaches the live client_errors table.
 *
 * Contracts verified (one test each; checks inside use expect.soft so every
 * check reports, as the old script did):
 *   1. Resource-load failures captured (#332) — capture-phase listener
 *   2. Runtime errors logged exactly once (no duplication from capture listener)
 *   2b. Browser-extension errors filtered out, site errors still reported (#356)
 *   3. Reports buffered in localStorage when backend unreachable (#334)
 *   4. Buffer drained and emptied after backend returns (#334)
 *   5. No browser hang under error storm against failing backend (#331)
 *   6. console.error, console.warn and unhandled rejections are reported
 *      (folded in from the deleted scripts/tests/test-error-logger.js, which
 *      checked them on the dev-only /api/debug/test-errors page)
 *
 * Each test loads its own page, so a failure in one never leaves state for the
 * next (test 4 buffers its own report first).
 *
 * Summary line (from tests/e2e/summary-reporter.js, read by the deploy step):
 *   [error-logger-browser] status=OK|FAIL tests=N passed=N failed=N skipped=N browsers=…
 */

import { test, expect } from '@playwright/test';

const BUFFER_KEY = 'errlog:buffer';

// ── Route /api/debug/errors: capture payloads, answer up (200) or down (503)
async function openWithLogger(page) {
  const state = { backendUp: true, delivered: 0, captured: [] };
  await page.route('**/api/debug/errors', (route) => {
    const req = route.request();
    if (req.method() !== 'POST') return route.continue();
    const data = req.postData();
    if (data) {
      try { state.captured.push(JSON.parse(data)); } catch { state.captured.push({ raw: data }); }
    }
    if (state.backendUp) {
      state.delivered++;
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"received":true}' });
    }
    return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"down"}' });
  });
  await page.goto('/', { waitUntil: 'networkidle', timeout: 20_000 });
  // Clear any buffer left from a previous run on this origin.
  await page.evaluate((key) => { try { localStorage.removeItem(key); } catch {} }, BUFFER_KEY);
  state.captured.length = 0;
  return state;
}

const bufferLength = (page) =>
  page.evaluate((key) => JSON.parse(localStorage.getItem(key) || '[]').length, BUFFER_KEY);

test.afterEach(async ({ page }) => {
  // Best-effort cleanup so we don't leave buffered junk on the origin.
  await page.evaluate((key) => { try { localStorage.removeItem(key); } catch {} }, BUFFER_KEY).catch(() => {});
});

// ── 1: resource-load capture (#332)
test('1 — resource-load failure captured (#332)', async ({ page }) => {
  const state = await openWithLogger(page);
  await page.evaluate(() => {
    const s = document.createElement('script');
    s.src = '/resources/js/does-not-exist-' + Date.now() + '.js'; // genuine 404
    document.head.appendChild(s);
  });
  await page.waitForTimeout(600);
  const rc = state.captured.find((r) => r.type === 'resource-error');
  expect.soft(rc, 'resource-error report captured').toBeTruthy();
  expect.soft(rc?.message || '', 'message names the failed load').toMatch(/Failed to load <script>/i);
});

// ── 2: runtime error not duplicated by the capture listener (#332)
// Asserts count/type, not message text: the point is that the capture-phase
// listener must not duplicate the bubble-phase runtime report.
test('2 — runtime error reported exactly once (#332)', async ({ page }) => {
  const state = await openWithLogger(page);
  await page.evaluate(() => setTimeout(() => { throw new Error('pr331-runtime'); }, 0));
  await page.waitForTimeout(600);
  const rt = state.captured.filter((r) => r.type === 'uncaught-error');
  expect(rt.length, 'runtime error reported exactly once (no duplication)').toBe(1);
});

// ── 2b: browser-extension errors filtered out (#356)
// Extension content scripts' uncaught errors reach our handler with a
// chrome-/moz-/safari-extension:// filename and must be dropped. A synthetic
// ErrorEvent stands in (a real extension throw can't be staged), plus a
// control site error to prove genuine errors still get through.
test('2b — browser-extension errors filtered (#356)', async ({ page }) => {
  const state = await openWithLogger(page);
  await page.evaluate(() => {
    window.dispatchEvent(new ErrorEvent('error', {
      message: "Couldn't load fs",
      filename: 'chrome-extension://abcdefghijklmnop/content.js',
      lineno: 1, colno: 1,
    }));
    window.dispatchEvent(new ErrorEvent('error', {
      message: 'genuine-site-error-356',
      filename: window.location.href,
      lineno: 2, colno: 3,
    }));
  });
  await page.waitForTimeout(600);
  const extReport = state.captured.find((r) => String(r.filename || '').startsWith('chrome-extension://'));
  const siteReport = state.captured.find((r) => String(r.message || '').includes('genuine-site-error-356'));
  expect.soft(extReport, 'extension-origin error NOT reported').toBeUndefined();
  expect.soft(siteReport, 'genuine site error still reported').toBeTruthy();
});

// ── 3 + 4 helper: log one error while the backend is down
async function logWhileDown(page, state) {
  const deliveredBefore = state.delivered;
  state.backendUp = false;
  const marker = 'offline-' + Date.now();
  await page.evaluate((m) => console.error(m), marker);
  await page.waitForTimeout(600);
  return { marker, deliveredBefore };
}

// ── 3: buffered when the backend is down (#334)
test('3 — reports buffered when backend unreachable (#334)', async ({ page }) => {
  const state = await openWithLogger(page);
  const { deliveredBefore } = await logWhileDown(page, state);
  expect.soft(state.delivered, 'not delivered to backend while down').toBe(deliveredBefore);
  expect.soft(await bufferLength(page), 'report persisted in localStorage buffer').toBeGreaterThanOrEqual(1);
});

// ── 4: buffer drains after the backend returns (#334)
test('4 — buffer drains when backend returns (#334)', async ({ page }) => {
  const state = await openWithLogger(page);
  const { marker } = await logWhileDown(page, state);
  state.backendUp = true;
  state.captured.length = 0;
  await page.reload({ waitUntil: 'networkidle', timeout: 20_000 });
  await page.waitForTimeout(800);
  const flushed = state.captured.find((r) => String(r.message || '').includes(marker));
  expect.soft(flushed, 'buffered report delivered after reload').toBeTruthy();
  expect.soft(await bufferLength(page), 'localStorage buffer emptied after flush').toBe(0);
});

// ── 5: no hang under an error storm against a failing backend (#331)
test('5 — no browser hang on error storm while down (#331)', async ({ page }) => {
  const state = await openWithLogger(page);
  state.backendUp = false;
  const done = await page.evaluate(async () => {
    for (let i = 0; i < 5; i++) console.error('storm-' + i);
    await new Promise((r) => setTimeout(r, 400));
    return 'done';
  });
  expect(done, 'page remains responsive after 5-error storm').toBe('done');
});

// ── 6: console.error, console.warn and unhandled rejections are reported
// Folded in from scripts/tests/test-error-logger.js (#535), which loaded the
// dev-only /api/debug/test-errors page and checked that its console.error,
// console.warn, uncaught error and unhandled rejection were sent. Triggered
// here directly, on a page every environment serves.
test('6 — console.error, console.warn and unhandled rejections reported', async ({ page }) => {
  const state = await openWithLogger(page);
  const marker = 'logger-' + Date.now();
  await page.evaluate((m) => {
    console.error(`${m} console.error`);
    console.warn(`${m} console.warn`);
    setTimeout(() => { Promise.reject(new Error(`${m} rejection`)); }, 0);
  }, marker);
  await page.waitForTimeout(800);
  const has = (type, field) => state.captured.some((r) => r.type === type && String(r[field] || '').includes(marker));
  expect.soft(has('console-error', 'message'), 'console.error reported').toBe(true);
  expect.soft(has('console-warn', 'message'), 'console.warn reported').toBe(true);
  expect.soft(has('unhandled-rejection', 'reason'), 'unhandled rejection reported').toBe(true);
});
