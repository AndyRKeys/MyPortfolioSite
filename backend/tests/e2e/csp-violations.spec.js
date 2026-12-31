/**
 * CSP violation detection across all served pages (#341).
 *
 * Migrated from scripts/tests/test-csp-violations.js (Puppeteer → Playwright, #535).
 * Loads each page in a real browser and listens for `securitypolicyviolation`
 * events. Flags any blocked resource — a missing or stale CSP allowlist entry,
 * or an inline script we added by mistake (our pages have none; CSP is 'self').
 * Known ISP-injected noise can be listed in KNOWN_NOISE.
 *
 * One test per page, so a failure names the page. Each page test adds
 * `pages` and `violations` annotations, which the shared summary reporter sums:
 *   [csp-violations] status=OK|FAIL tests=N passed=N failed=N skipped=N browsers=… pages=N violations=N
 * (the deploy step reads pages and violations). A navigation error is a
 * warning, as before, and shows as navigation_errors=N on that line.
 *
 * A violation that shows in only one browser is a real finding: report it,
 * don't filter it.
 */

import { test, expect } from '@playwright/test';

// Pages to test — all routes served by nginx.
// Admin/setup/login pages load static resources without requiring auth.
const PAGES = ['/', '/blog/', '/travel/', '/login/', '/admin/', '/admin/workspace/', '/admin/workspace/tasks.html', '/admin/trips.html', '/admin/trip.html', '/admin/ai-lab.html', '/setup/'];

// ISP-injected inline scripts arrive as blockedURI='inline' but there is no
// reliable way to tell them from our own inline scripts beyond noting that our
// pages intentionally have no inline scripts at all (CSP is 'self' only).
// We flag ALL violations including inline so that if we accidentally add an
// inline script it's caught — ISP noise is expected and documented.
// To suppress known-noise ISP violations, maintainers should record the
// violatedDirective + sourceFile pattern here:
const KNOWN_NOISE = [
  // Example — uncomment and adjust if ISP injection becomes too noisy:
  // { blockedURI: 'inline', violatedDirective: 'script-src-elem', sourceFile: '' },
];

function isKnownNoise(v) {
  return KNOWN_NOISE.some(
    (n) =>
      n.blockedURI === v.blockedURI &&
      n.violatedDirective === v.violatedDirective &&
      (n.sourceFile === undefined || n.sourceFile === v.sourceFile),
  );
}

// ── Per-page setup: answer error reports, collect violations from the first byte
test.beforeEach(async ({ page }) => {
  // Answer debug/errors POSTs so headless-browser noise doesn't write to the
  // live client_errors table and trigger false alert emails.
  await page.route('**/api/debug/errors', (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"received":true}' });
  });
  await page.addInitScript(() => {
    window.__cspViolations = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      window.__cspViolations.push({
        blockedURI: e.blockedURI,
        violatedDirective: e.violatedDirective,
        effectiveDirective: e.effectiveDirective,
        sourceFile: e.sourceFile || '',
        lineNumber: e.lineNumber || 0,
        columnNumber: e.columnNumber || 0,
        sample: e.sample || '',
      });
    });
  });
});

const collected = (page) => page.evaluate(() => window.__cspViolations || []);

function printViolations(path, violations) {
  const icon = violations.length === 0 ? '✅' : '❌';
  console.log(`  ${icon} ${path} — ${violations.length} violation(s)`);
  for (const v of violations) {
    console.log(`       blocked: ${v.blockedURI}`);
    console.log(`       directive: ${v.violatedDirective} (${v.effectiveDirective})`);
    if (v.sourceFile) console.log(`       source: ${v.sourceFile}:${v.lineNumber}`);
    if (v.sample) console.log(`       sample: ${v.sample.slice(0, 120)}`);
  }
}

// ── One test per page
for (const path of PAGES) {
  test(`no CSP violations on ${path}`, async ({ page }, testInfo) => {
    const note = (type, n) => testInfo.annotations.push({ type, description: String(n) });
    note('pages', 1);
    let violations = [];
    try {
      await page.goto(path, { waitUntil: 'networkidle', timeout: 20_000 });
      // Brief extra wait: some violations fire slightly after networkidle.
      await page.waitForTimeout(500);
      violations = (await collected(page)).filter((v) => !isKnownNoise(v));
    } catch (err) {
      // As before: a page that won't load is a warning here (other steps
      // check page loads), but it is counted on the summary line. A page
      // that loaded but never went network-idle (seen on /travel/ in
      // Firefox) still has its violations read, so it is not left unscanned.
      console.warn(`  ⚠️  ${path} — navigation error: ${err.message.split('\n')[0]}`);
      note('navigation_errors', 1);
      violations = (await collected(page).catch(() => [])).filter((v) => !isKnownNoise(v));
    }
    note('violations', violations.length);
    printViolations(path, violations);
    if (violations.length) {
      console.log('     Action required: update scripts/config/nginx-security-headers.conf');
      console.log('       Add the blocked resource to the appropriate CSP directive.');
      console.log('       See docs/AI.md → Security for the CSP maintenance rule.');
    }
    expect(violations, `${path}: CSP violations`).toEqual([]);
  });
}

// ── The collector itself: a first-party inline script is caught
// Proves the listener and filter would see a real violation. Adds no
// pages/violations annotations, so the summary counts only the page scans.
test('collector catches an injected inline script (self-check)', async ({ page }) => {
  await page.goto('/', { waitUntil: 'networkidle', timeout: 20_000 });
  await page.evaluate(() => {
    const s = document.createElement('script');
    s.textContent = 'window.__cspSelfCheckRan = true;';
    document.head.appendChild(s);
  });
  await page.waitForTimeout(500);
  const caught = (await collected(page)).filter((v) => !isKnownNoise(v));
  expect(caught.length, 'injected inline script reported as a violation').toBeGreaterThanOrEqual(1);
  expect(caught.some((v) => v.blockedURI === 'inline' && /^script-src/.test(v.effectiveDirective)),
    `an inline script-src violation, got ${JSON.stringify(caught)}`).toBe(true);
});
