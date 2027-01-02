/**
 * Authenticated admin CSP scan (#342).
 *
 * Migrated from scripts/tests/test-admin-e2e-csp.js (Puppeteer → Playwright, #535).
 * Signs in as the admin (helpers/adminAuth.js: a 5-minute JWT from the
 * container's JWT_SECRET in localStorage.adminToken) and drives the
 * interactions that call outside origins, listening for
 * `securitypolicyviolation` events. Any first-party violation fails it.
 *
 * One test per interaction; each adds `interactions` and `violations`
 * annotations, which the shared summary reporter sums:
 *   [admin-e2e-csp] status=OK|FAIL tests=N passed=N failed=N skipped=N browsers=… interactions=N violations=N
 *
 *   1. /admin/ page load — static resources (scripts, styles, fonts)
 *   2. Nominatim forward geocode on /admin/travel.html — type a place and
 *      press Geocode (connect-src https://nominatim.openstreetmap.org; the
 *      path behind #330). Before #758 the old script looked for the field on
 *      /admin/ and silently skipped this every run.
 *   3. Nominatim reverse geocode — the same fetch the travel page makes
 *   4. Trips pages (#731) — the list, and a throwaway trip with a booking
 *      placed at both ends so its map loads OpenStreetMap tiles (img-src)
 *      and draws its markers and route line; then the same trip at 390px
 *      (#759), where the map loads only after Show map is clicked
 *
 * Outside services: CSP is checked when the request is made, so a slow or
 * failing Nominatim or tile server doesn't hide a violation and only warns.
 * Our own pages and API must work: a missing field or a refused trips call
 * fails the test (before, it was skipped with a warning).
 *
 * Hard fail: the deploy step rolls back on any failure. CSP violations have
 * previously broken site functionality in production.
 *
 * No JWT_SECRET: every test skips (a config issue, as before), and the deploy
 * reports interactions=0.
 */

import { test, expect } from '@playwright/test';
import { signInAdmin } from './helpers/adminAuth.js';
import { installCspCollector, firstPartyViolations, resetViolations, printViolations } from './helpers/csp.js';

// Its name starts "E2E trip ", which the admin E2E's clean-up also removes
// if a run dies before this spec's own `finally`.
const TRIP_PREFIX = 'E2E trip CSP';

let token;

test.skip(!process.env.JWT_SECRET, '[admin-e2e-csp] JWT_SECRET not set — cannot mint test token');

test.beforeEach(async ({ page, context }) => {
  token = await signInAdmin(context);
  await installCspCollector(page);
});

// Count the interaction, report and assert its violations
async function finish(page, testInfo, label) {
  const violations = await firstPartyViolations(page);
  testInfo.annotations.push({ type: 'interactions', description: '1' });
  testInfo.annotations.push({ type: 'violations', description: String(violations.length) });
  printViolations(label, violations);
  expect(violations, `${label}: CSP violations`).toEqual([]);
}

// ── Interaction 1: authenticated /admin/ page load
test('1 — admin dashboard loads signed in with no CSP violations', async ({ page }, testInfo) => {
  await page.goto('/admin/', { waitUntil: 'networkidle', timeout: 30_000 });
  // Signed in: the dashboard never sends us to the login page
  expect(new URL(page.url()).pathname, 'stayed on the dashboard (signed in)').toBe('/admin/');
  // Some violations fire slightly after networkidle.
  await page.waitForTimeout(500);
  await finish(page, testInfo, 'admin page load');
});

// ── Interaction 2: Nominatim forward geocode (#758)
test('2 — forward geocode on the travel page has no CSP violations', async ({ page }, testInfo) => {
  await page.goto('/admin/travel.html', { waitUntil: 'networkidle', timeout: 30_000 });
  await resetViolations(page);
  await page.locator('#travel-location').fill('London, UK');
  await page.locator('#geocode-btn').click();
  // The button is disabled while the lookup runs. Nominatim is outside, so a
  // slow answer only warns: the CSP check already happened at the request.
  await expect(page.locator('#geocode-btn')).toBeEnabled({ timeout: 15_000 })
    .catch(() => console.warn('  ⚠️  Nominatim did not answer in 15 s; the request was still checked'));
  await page.waitForTimeout(1000);
  await finish(page, testInfo, 'Nominatim forward geocode');
});

// ── Interaction 3: Nominatim reverse geocode
// The travel page reverse-geocodes only after EXIF extraction or a forward
// geocode; making the same fetch here checks the same connect-src entry.
test('3 — reverse geocode fetch has no CSP violations', async ({ page }, testInfo) => {
  await page.goto('/admin/travel.html', { waitUntil: 'networkidle', timeout: 30_000 });
  await resetViolations(page);
  await page.evaluate(async () => {
    try {
      await fetch('https://nominatim.openstreetmap.org/reverse?format=json&lat=51.5074&lon=-0.1278&zoom=10&addressdetails=1');
    } catch { /* network errors are fine — only CSP violations matter */ }
  });
  await page.waitForTimeout(1000);
  await finish(page, testInfo, 'Nominatim reverse geocode');
});

// ── Interaction 4: Trips pages, with the trip map's tiles (#731)
test('4 — Trips list and a trip with its map have no CSP violations', async ({ page, request, browserName }, testInfo) => {
  const headers = { Authorization: `Bearer ${token}` };
  let tripId = null;
  try {
    const trip = await request.post('/api/trips', {
      headers, data: { name: `${TRIP_PREFIX} ${browserName}`, start_date: '2099-06-01', end_date: '2099-06-02' },
    });
    expect(trip.status(), 'creating the throwaway trip').toBe(201);
    tripId = (await trip.json()).id;
    const booking = await request.post(`/api/trips/${tripId}/bookings`, {
      headers,
      // One segment placed at both ends (#768), so the map draws its markers and route line
      data: {
        type: 'transport', title: 'CSP check',
        segments: [{
          kind: 'transport', start_date: '2099-06-01', start_time: '15:00', start_tz: 'Europe/London',
          end_date: '2099-06-01', end_time: '17:00', end_tz: 'Europe/London',
          start_place: { name: 'London', lat: 51.5074, lng: -0.1278 },
          end_place: { name: 'Oxford', lat: 51.752, lng: -1.2577 },
        }],
      },
    });
    expect(booking.status(), 'adding its booking').toBe(201);

    const seen = [];
    for (const path of ['/admin/trips.html', `/admin/trip.html?id=${tripId}`]) {
      await page.goto(path, { waitUntil: 'load', timeout: 30_000 });
      if (path.startsWith('/admin/trip.html')) {
        // Tiles come from outside: none drawn only warns (they were not checked)
        await page.locator('#trip-map .leaflet-tile').first().waitFor({ timeout: 15_000 })
          .catch(() => console.warn('  ⚠️  The trip map drew no tiles, so tiles were not checked'));
      }
      await page.waitForTimeout(500);
      seen.push(...await firstPartyViolations(page));
    }

    // The phone (#759): below 700px the map, Leaflet and the tiles load only
    // after Show map, so the same page at 390px is opened afresh and the map
    // asked for. Leaflet's tile images are made by the vendored script
    // whatever the tile server answers, so here their absence fails.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/admin/trip.html?id=${tripId}`, { waitUntil: 'load', timeout: 30_000 });
    const showMap = page.locator('#trip-show-map');
    await expect(showMap, 'Show map is offered on the phone').toBeVisible({ timeout: 15_000 });
    await expect(page.locator('#trip-map'), 'the map is hidden until Show map').toBeHidden();
    await showMap.click();
    await expect(page.locator('#trip-map'), 'Show map shows the map').toBeVisible({ timeout: 15_000 });
    await page.locator('#trip-map .leaflet-tile').first().waitFor({ state: 'attached', timeout: 15_000 });
    await page.waitForTimeout(500);
    seen.push(...await firstPartyViolations(page));
    testInfo.annotations.push({ type: 'interactions', description: '1' });
    testInfo.annotations.push({ type: 'violations', description: String(seen.length) });
    printViolations('Trips pages', seen);
    expect(seen, 'Trips pages: CSP violations').toEqual([]);
  } finally {
    if (tripId) {
      const del = await request.delete(`/api/trips/${tripId}`, { headers }).catch((err) => err);
      if (!del?.ok?.()) console.warn(`  ⚠️  Could not delete the throwaway trip ${tripId}; the admin E2E clean-up removes it`);
    }
  }
});
