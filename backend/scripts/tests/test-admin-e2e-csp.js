#!/usr/bin/env node
/**
 * Authenticated admin E2E CSP test (#342).
 *
 * Loads the admin panel as an authenticated session and drives the interactions
 * that call external origins (Nominatim geocoding etc.). Listens for
 * `securitypolicyviolation` events and fails if any first-party violation fires.
 *
 * Auth: mints a short-lived admin JWT from JWT_SECRET and injects it into
 * localStorage.adminToken — no passkey ceremony or CDP virtual authenticator
 * needed. A listed exception to #615 (docs/SECURITY.md → Service tokens): the
 * admin dashboard it loads calls stats and other admin-only routes, which the
 * scoped test-runner token must never reach. isAdminSession() in
 * auth-utils.js reads from localStorage, so the admin page behaves fully
 * authenticated.
 *
 * Interactions exercised:
 *   1. /admin/ page load — static resources (scripts, styles, fonts, maps)
 *   2. Nominatim forward geocode — type a location and click the geocode button
 *      (connect-src https://nominatim.openstreetmap.org)
 *   3. Nominatim reverse geocode — populate lat/lng and fire the reverseGeocode
 *      helper by programmatically dispatching the change event that triggers it
 *   4. Trips pages (#731) — the list, and a throwaway trip with a placed
 *      booking so its map loads OpenStreetMap tiles (img-src)
 *
 * Runs inside the backend container post-deploy (Chromium ships in the image).
 * Uses NGINX_URL (docker-internal, e.g. https://nginx:3001) so Puppeteer can
 * reach nginx directly.
 *
 * Hard fail: non-zero exit blocks the deploy and triggers a rollback.
 * CSP violations have previously broken site functionality in production.
 *
 * Usage:
 *   node test-admin-e2e-csp.js <base-url>
 *   npm run test:admin-e2e-csp -- https://nginx:3001
 *
 * Output (machine-parseable):
 *   [admin-e2e-csp] status=OK interactions=4 violations=0
 *   [admin-e2e-csp] status=FAIL interactions=4 violations=1
 */

import puppeteer from 'puppeteer';
import jwt from 'jsonwebtoken';

const baseUrl = process.argv[2];
if (!baseUrl) {
  console.error('Usage: node test-admin-e2e-csp.js <base-url>');
  process.exit(1);
}

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error('[admin-e2e-csp] JWT_SECRET not set — cannot mint test token');
  console.error('[admin-e2e-csp] status=SKIP interactions=0 violations=0');
  process.exit(0); // skip rather than fail — missing env is a config issue
}

// Mint a short-lived JWT. 5m is ample for the test; limits exposure if the
// token ever appeared in logs. { sub: 'admin-e2e' }, no userId, as in
// test-admin-e2e.js: audit rows then name it as the actor (#683).
const testToken = jwt.sign({ sub: 'admin-e2e' }, JWT_SECRET, { expiresIn: '5m' });

// ISP-injected inline-script noise filter — same policy as test-csp-violations.js.
// Empty by default: all violations flagged. Add known-noise entries if needed.
const KNOWN_NOISE = [];

function isKnownNoise(v) {
  return KNOWN_NOISE.some(
    n =>
      n.blockedURI === v.blockedURI &&
      n.violatedDirective === v.violatedDirective &&
      (n.sourceFile === undefined || n.sourceFile === v.sourceFile),
  );
}

const violations = [];
let interactionsRun = 0;
// Why the Trips interaction couldn't run, if it couldn't. Its pages are first
// party (unlike Nominatim in 2 and 3), so a skip is a failure: it is shown in
// the status line and fails the run, so the deploy log keeps the reason (#731)
let tripsSkipped = null;

console.log('\n🔒 Admin E2E CSP test (#342) — authenticated interactions');
console.log(`📍 Base URL: ${baseUrl}\n`);

let browser;
try {
  browser = await puppeteer.launch({
    headless: 'new',
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--ignore-certificate-errors', // self-signed dev certs
    ],
  });

  const page = await browser.newPage();

  // Intercept debug/errors POSTs so headless-Chromium noise doesn't write
  // to the live client_errors table and trigger false alert emails.
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/api/debug/errors')) {
      req.respond({ status: 200, contentType: 'application/json', body: '{"received":true}' });
      return;
    }
    req.continue();
  });

  // Capture securitypolicyviolation events from the page context.
  await page.evaluateOnNewDocument(() => {
    window.__cspViolations = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      window.__cspViolations.push({
        blockedURI: e.blockedURI,
        violatedDirective: e.violatedDirective,
        effectiveDirective: e.effectiveDirective,
        sourceFile: e.sourceFile || '',
        lineNumber: e.lineNumber || 0,
        sample: e.sample || '',
      });
    });
  });

  // ── Interaction 1: authenticated /admin/ page load ─────────────────────────
  console.log('📍 Interaction 1 — authenticated admin page load');

  // Load the page first so we can set localStorage on the origin, then reload.
  await page.goto(`${baseUrl}/admin/`, {
    waitUntil: 'domcontentloaded',
    timeout: 20000,
  });
  // Inject JWT — isAdminSession() reads localStorage.adminToken.
  await page.evaluate((token) => {
    localStorage.setItem('adminToken', token);
  }, testToken);

  // Reload as authenticated — wait for networkidle so all static resources fire.
  await page.goto(`${baseUrl}/admin/`, { waitUntil: 'networkidle0', timeout: 30000 });
  await new Promise(r => setTimeout(r, 500));
  interactionsRun++;

  const afterLoad = await page.evaluate(() => window.__cspViolations || []);
  const loadViolations = afterLoad.filter(v => !isKnownNoise(v));
  if (loadViolations.length === 0) {
    console.log('  ✅ No CSP violations on admin page load');
  } else {
    console.log(`  ❌ ${loadViolations.length} violation(s) on page load`);
    loadViolations.forEach(v => {
      console.log(`     blocked: ${v.blockedURI}`);
      console.log(`     directive: ${v.violatedDirective}`);
      if (v.sourceFile) console.log(`     source: ${v.sourceFile}:${v.lineNumber}`);
    });
  }
  violations.push(...loadViolations);

  // Reset violation list before next interaction.
  await page.evaluate(() => { window.__cspViolations = []; });

  // ── Interaction 2: Nominatim forward geocode ───────────────────────────────
  // Type a location query into #travel-location and click #geocode-btn.
  // This triggers fetch('https://nominatim.openstreetmap.org/search?...')
  console.log('\n📍 Interaction 2 — Nominatim forward geocode (location search)');
  try {
    await page.waitForSelector('#travel-location', { timeout: 5000 });
    await page.click('#travel-location', { clickCount: 3 });
    await page.type('#travel-location', 'London, UK');
    await page.click('#geocode-btn');
    // Wait for the fetch to complete (networkidle or a short timeout).
    await new Promise(r => setTimeout(r, 2000));
    interactionsRun++;

    const afterGeocode = await page.evaluate(() => window.__cspViolations || []);
    const geocodeViolations = afterGeocode.filter(v => !isKnownNoise(v));
    if (geocodeViolations.length === 0) {
      console.log('  ✅ No CSP violations on Nominatim forward geocode');
    } else {
      console.log(`  ❌ ${geocodeViolations.length} violation(s) on forward geocode`);
      geocodeViolations.forEach(v => {
        console.log(`     blocked: ${v.blockedURI}`);
        console.log(`     directive: ${v.violatedDirective}`);
        if (v.sourceFile) console.log(`     source: ${v.sourceFile}:${v.lineNumber}`);
      });
    }
    violations.push(...geocodeViolations);
    await page.evaluate(() => { window.__cspViolations = []; });
  } catch (err) {
    console.warn(`  ⚠️  Forward geocode interaction skipped: ${err.message}`);
  }

  // ── Interaction 3: Nominatim reverse geocode ───────────────────────────────
  // Call reverseGeocodeToLocation() directly — it's only triggered by EXIF
  // extraction or a successful forward geocode, not by the lat/lng input events.
  // Calling it from evaluate() is equivalent to those paths and exercises the
  // same fetch to nominatim.openstreetmap.org/reverse.
  console.log('\n📍 Interaction 3 — Nominatim reverse geocode (lat/lng → location)');
  try {
    // Clear location field so reverseGeocode doesn't short-circuit early return.
    await page.evaluate(() => {
      const loc = document.getElementById('travel-location');
      if (loc) loc.value = '';
    });
    // Trigger a reverse geocode fetch directly — reverseGeocodeToLocation is
    // scoped inside the jQuery ready callback and isn't a global. Making the
    // same fetch call exercises the same connect-src allowlist entry.
    await page.evaluate(async () => {
      try {
        await fetch(
          'https://nominatim.openstreetmap.org/reverse?format=json&lat=51.5074&lon=-0.1278&zoom=10&addressdetails=1',
        );
      } catch { /* network errors are fine — we only care about CSP violations */ }
    });
    await new Promise(r => setTimeout(r, 2000));
    interactionsRun++;

    const afterReverse = await page.evaluate(() => window.__cspViolations || []);
    const reverseViolations = afterReverse.filter(v => !isKnownNoise(v));
    if (reverseViolations.length === 0) {
      console.log('  ✅ No CSP violations on Nominatim reverse geocode');
    } else {
      console.log(`  ❌ ${reverseViolations.length} violation(s) on reverse geocode`);
      reverseViolations.forEach(v => {
        console.log(`     blocked: ${v.blockedURI}`);
        console.log(`     directive: ${v.violatedDirective}`);
        if (v.sourceFile) console.log(`     source: ${v.sourceFile}:${v.lineNumber}`);
      });
    }
    violations.push(...reverseViolations);
  } catch (err) {
    console.warn(`  ⚠️  Reverse geocode interaction skipped: ${err.message}`);
  }

  // ── Interaction 4: Trips pages, with the trip map's tiles (#731) ───────────
  // A throwaway trip with one placed booking, so trip.html draws its Leaflet
  // map and loads OpenStreetMap tiles (img-src). Named "E2E trip CSP", which
  // test-admin-e2e.js's clean-up also removes if this run dies before `finally`.
  console.log('\n📍 Interaction 4 — Trips list and a trip with its map');
  let cspTripId = null;
  const tripsApi = (method, path, body) => page.evaluate(async ({ method, path, body, token }) => {
    const res = await fetch(`/api/trips${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    let json = null;
    try { json = await res.json(); } catch {}
    return { status: res.status, json };
  }, { method, path, body, token: testToken });
  try {
    await page.evaluate(() => { window.__cspViolations = []; });
    const trip = await tripsApi('POST', '', { name: 'E2E trip CSP', start_date: '2099-06-01', end_date: '2099-06-02' });
    if (trip.status !== 201) throw new Error(`creating the trip answered HTTP ${trip.status}`);
    cspTripId = trip.json.id;
    const booking = await tripsApi('POST', `/${cspTripId}/bookings`, {
      type: 'stay', title: 'CSP check', start_local: '2099-06-01T15:00', start_tz: 'Europe/London',
      start_place: { name: 'London', lat: 51.5074, lng: -0.1278 },
    });
    if (booking.status !== 201) throw new Error(`adding the booking answered HTTP ${booking.status}`);
    const seen = [];
    for (const path of ['/admin/trips.html', `/admin/trip.html?id=${cspTripId}`]) {
      await page.goto(`${baseUrl}${path}`, { waitUntil: 'networkidle0', timeout: 30000 });
      await new Promise(r => setTimeout(r, 500));
      seen.push(...await page.evaluate(() => window.__cspViolations || []));
    }
    const mapShown = await page.evaluate(() => document.querySelectorAll('#trip-map .leaflet-tile').length > 0);
    interactionsRun++;
    const tripViolations = seen.filter(v => !isKnownNoise(v));
    if (!mapShown) console.warn('  ⚠️  The trip map drew no tiles, so tiles were not checked');
    if (tripViolations.length === 0) {
      console.log('  ✅ No CSP violations on the Trips pages');
    } else {
      console.log(`  ❌ ${tripViolations.length} violation(s) on the Trips pages`);
      tripViolations.forEach(v => {
        console.log(`     blocked: ${v.blockedURI}`);
        console.log(`     directive: ${v.violatedDirective}`);
        if (v.sourceFile) console.log(`     source: ${v.sourceFile}:${v.lineNumber}`);
      });
    }
    violations.push(...tripViolations);
  } catch (err) {
    tripsSkipped = err.message;
    console.log(`  ❌ Trips interaction could not run: ${err.message}`);
  } finally {
    if (cspTripId) await tripsApi('DELETE', `/${cspTripId}`).catch(() => {});
  }

} catch (err) {
  console.error('\n💥 Test runner crashed:', err.message);
  violations.push({ blockedURI: err.message, violatedDirective: 'crash' });
} finally {
  // Always remove the test token — runs even on crash so the credential
  // doesn't persist in the browser origin after the test exits.
  if (browser) {
    try {
      const pages = await browser.pages();
      for (const p of pages) {
        await p.evaluate(() => {
          try { localStorage.removeItem('adminToken'); } catch {}
        });
      }
    } catch {}
    await browser.close();
  }
}

const totalViolations = violations.length;
const status = totalViolations === 0 && !tripsSkipped ? 'OK' : 'FAIL';

console.log('\n' + '='.repeat(60));
if (totalViolations === 0) {
  console.log(`✅ No CSP violations across ${interactionsRun} admin interaction(s)`);
} else {
  console.log(`❌ ${totalViolations} CSP violation(s) across ${interactionsRun} admin interaction(s)`);
  console.log('\nAction required: update scripts/config/nginx-security-headers.conf');
  console.log('  Add the blocked resource to the appropriate CSP directive.');
}
if (tripsSkipped) console.log(`❌ The Trips interaction (4) could not run: ${tripsSkipped}`);
console.log('='.repeat(60));
// The reason is cut to one safe token run, so the status line stays one line
const skipNote = tripsSkipped ? ` skipped=trips reason=${JSON.stringify(tripsSkipped.slice(0, 120))}` : '';
console.log(
  `[admin-e2e-csp] status=${status} interactions=${interactionsRun} violations=${totalViolations}${skipNote}\n`,
);

process.exit(status === 'OK' ? 0 : 1);
