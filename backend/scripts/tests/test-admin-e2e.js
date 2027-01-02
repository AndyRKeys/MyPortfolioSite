#!/usr/bin/env node
/**
 * Admin E2E test suite.
 *
 * Covers two levels:
 *   Smoke       — admin page loads authenticated; each section is present and
 *                 free of JS console errors on load.
 *   Interaction — create/delete a blog post; create/delete a travel memory;
 *                 trigger a git fetch and verify streaming output; add, tick,
 *                 edit, filter and delete a Workspace task; write, preview,
 *                 pin, search, filter and delete a Workspace note; add,
 *                 copy, search, filter and delete a Workspace snippet; add,
 *                 open, search and delete a Workspace bookmark; add a
 *                 Workspace routine, run it now, tick its task (the routine
 *                 moves on), pause, resume and delete it; add a trip with a
 *                 two-segment flight across zones and a stay, edit the
 *                 flight's segments (add, move, delete), shift its dates,
 *                 add a tour with day lines, check the timeline and map,
 *                 and delete the trip; Settings shows the trip push
 *                 settings and saves a lead time (I20); on dev, one Trips
 *                 mail check with the test mail source files a two-segment
 *                 emailed draft, which is shifted and accepted (I20 j), and an
 *                 unfiled one, opened with Check, its review flag shown and
 *                 cleared with Looks right (the badge goes on Cancel), and fixed (I20 k); a
 *                 partly read email still saved, its guessed type and stand-in
 *                 date labelled in the form (I20 k2, #768); an email whose
 *                 booking is only in its PDF attachment (I20 o, #760); a tour
 *                 itinerary PDF read a day at a time (I20 p, #776); the
 *                 refreshed trip page and list at phone and planning widths:
 *                 the lead card with Copy (and its refused-clipboard
 *                 fallback) and Directions, Show map, the gaps, At a glance,
 *                 a transport booking's coach and seat, the list's cards
 *                 (I20 q, #759); the
 *                 Forwarded emails log, Read again and Check now (I20 l);
 *                 Settings → Trips email reading: change the model timeout,
 *                 save, reload, reset to the .env defaults (I21, #772; real
 *                 only on dev with nothing saved, else answered in the page).
 *
 * Auth: mints a short-lived admin JWT from JWT_SECRET and injects it into
 * localStorage.adminToken — no passkey ceremony needed. This is a listed
 * exception to #615 (docs/SECURITY.md → Service tokens): the suite drives the
 * whole admin UI — deploy, stats, AI Lab, CV, passkeys — which the scoped
 * test-runner token must never reach, so it needs the admin token. It runs
 * inside the backend container, which already holds JWT_SECRET.
 *
 * Test data uses an [E2E] prefix so entries are identifiable if cleanup fails.
 * Cleanup runs in a finally block even on crash.
 *
 * Exit code: 1 on any failure — failing admin E2E blocks the deploy because
 * the admin panel is required to manage site content.
 *
 * Runs inside the backend container post-deploy (Chromium ships in the image).
 * Uses NGINX_URL (docker-internal, e.g. https://nginx:3001).
 *
 * Usage:
 *   node test-admin-e2e.js <base-url>
 *   npm run test:admin-e2e -- https://nginx:3001
 *
 * Output (machine-parseable summary line):
 *   [admin-e2e] status=OK|FAIL smoke=N/N interactions=N/N
 */

import puppeteer from 'puppeteer';
import jwt       from 'jsonwebtoken';

const baseUrl = process.argv[2];
if (!baseUrl) {
  console.error('Usage: node test-admin-e2e.js <base-url>');
  process.exit(1);
}

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error('[admin-e2e] JWT_SECRET not set — cannot mint test token');
  console.error('[admin-e2e] status=SKIP smoke=0/0 interactions=0/0');
  process.exit(0);
}

const TEST_PREFIX  = '[E2E]';
const TEST_TITLE   = `${TEST_PREFIX} Admin E2E test post`;
const TEST_TRAVEL  = `${TEST_PREFIX} Admin E2E test memory`;
const TEST_TASK    = `${TEST_PREFIX} Workspace task`;
const TEST_TAG     = `${TEST_PREFIX} tag`;
const TEST_NOTE    = `${TEST_PREFIX} Workspace note`;
// Hostile Markdown: the preview must run none of it, and keep the safe link.
// The links get a paragraph of their own: on the <script> line they'd be raw HTML.
const TEST_NOTE_BODY = '# Heading\n\n<script>window.e2eXss=1</script><img src=x onerror="window.e2eXss=1">\n\n'
  + '[bad](javascript:window.e2eXss=1) [good](https://example.com)';

// A snippet holding HTML and leading spaces: shown literally, copied exactly (#551)
const TEST_SNIPPET = `${TEST_PREFIX} Workspace snippet`;
const TEST_SNIPPET_BODY = '  docker compose ps\n<script>window.e2eXss=1</script><img src=x onerror="window.e2eXss=1">\n\tdone';
const TEST_BOOKMARK = `${TEST_PREFIX} Workspace bookmark`;
const TEST_BOOKMARK_URL = 'https://example.com/e2e-bookmark';
const TEST_ROUTINE = `${TEST_PREFIX} Workspace routine`;
const TEST_REMINDER_TASK = `${TEST_PREFIX} Reminder task`;
const TEST_REMINDER_ROUTINE = `${TEST_PREFIX} Reminder routine`;

// Trips (#731): every trip this suite (or tests/e2e/admin-csp.spec.js) makes is named
// "E2E trip …", and only those are ever cleaned up, never the owner's trips
const TEST_TRIP_PREFIX = 'E2E trip ';
const TEST_TRIP = `${TEST_TRIP_PREFIX}I20`;
const TEST_TRIP_HOSTILE = '<img src=x onerror=window.__i20=1>';
// A 1×1 transparent PNG: the trip blocks answer every map tile with it, so
// they never depend on or send anything to OpenStreetMap
const BLANK_TILE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

// No userId: audit_log.user_id must match a real user, so audit rows record
// `sub` as the actor instead, and the Activity page names it (#683)
const E2E_ACTOR = 'admin-e2e';
const testToken = jwt.sign({ sub: E2E_ACTOR }, JWT_SECRET, { expiresIn: '5m' });

// ── Counters ──────────────────────────────────────────────────────────────────

let smokePass = 0, smokeTotal = 0;
let interactPass = 0, interactTotal = 0;
const failures = [];

function pass(label) {
  console.log(`  ✅ ${label}`);
}

function fail(label, detail = '') {
  console.log(`  ❌ ${label}${detail ? ': ' + detail : ''}`);
  failures.push(label + (detail ? ': ' + detail : ''));
}

function smoke(label, ok, detail = '') {
  smokeTotal++;
  if (ok) { smokePass++; pass(label); }
  else    { fail(label, detail); }
}

function interact(label, ok, detail = '') {
  interactTotal++;
  if (ok) { interactPass++; pass(label); }
  else    { fail(label, detail); }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

// Click a switch after centring it on screen. Puppeteer only scrolls to an
// element that is outside the window, so a switch hidden under the sticky menu
// counts as visible and the click lands on the menu (rolled back #720 twice).
async function clickCentred(page, selector) {
  await page.$eval(selector, (el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await page.locator(selector).setTimeout(8000).click();
}

// Flip a notification switch and wait for the save it sends. Returns what the
// page saw, for the failure message.
async function flipSwitch(page, selector) {
  await page.evaluate(() => {
    window.__switchEvents = [];
    if (window.__switchWatch) return;
    window.__switchWatch = true;
    for (const type of ['mousedown', 'click', 'change']) {
      document.addEventListener(type, (e) => window.__switchEvents.push(`${type}:${e.target.id || e.target.tagName}`), true);
    }
  });
  const sent = page.waitForRequest((r) => r.method() === 'PUT' && r.url().includes('/api/push/settings'), { timeout: 8000 })
    .then(() => true, () => false);
  await clickCentred(page, selector);
  const requestSent = await sent;
  await page.waitForFunction((sel) => !document.querySelector(sel).disabled, { timeout: 8000 }, selector).catch(() => {});
  return { requestSent, events: await page.evaluate(() => window.__switchEvents) };
}

// Wait for an element matching selector to contain the given text (up to ms).
async function waitForText(page, selector, text, ms = 8000) {
  await page.waitForFunction(
    (sel, txt) => {
      const el = document.querySelector(sel);
      return el && el.textContent.includes(txt);
    },
    { timeout: ms },
    selector, text,
  );
}

// Find the delete button inside the list row whose title matches text.
async function findDeleteBtn(page, listSelector, titleText) {
  return page.evaluateHandle((listSel, title) => {
    const list = document.querySelector(listSel);
    if (!list) return null;
    const rows = list.querySelectorAll('.saved-memory-row');
    for (const row of rows) {
      const strong = row.querySelector('strong');
      if (strong && strong.textContent.trim() === title) {
        const btns = row.querySelectorAll('.btn-small.btn-danger');
        for (const btn of btns) {
          if (btn.textContent.trim() === 'Delete') return btn;
        }
      }
    }
    return null;
  }, listSelector, titleText);
}

// Returns true if the list contains a row with the given title text.
async function listContains(page, listSelector, titleText) {
  return page.evaluate((listSel, title) => {
    const list = document.querySelector(listSel);
    if (!list) return false;
    return Array.from(list.querySelectorAll('strong'))
      .some(el => el.textContent.trim() === title);
  }, listSelector, titleText);
}

// Delete everything whose title or name starts with the [E2E] prefix.
// Uses a browser page to make authenticated API calls so the browser's
// --ignore-certificate-errors covers the self-signed dev cert — no
// rejectUnauthorized bypass in Node code. Best-effort.
async function deleteTestData(browser) {
  const cleanupPage = await browser.newPage();
  // Must be on the site: from a blank page these calls are cross-origin and refused
  await cleanupPage.goto(`${baseUrl}/login/`, { waitUntil: 'domcontentloaded', timeout: 20000 });
  const authHeaders = { Authorization: `Bearer ${testToken}`, 'Content-Type': 'application/json' };

  const isTestItem = label => label?.startsWith(TEST_PREFIX);
  // pick: the array of items in the list's answer, for lists that answer an object
  const checkAndDelete = async (listUrl, deleteBase, matches = isTestItem, pick = data => data) => {
    try {
      const items = pick(await cleanupPage.evaluate(async (url, headers) => {
        try {
          const r = await fetch(url, { headers });
          return r.ok ? r.json() : [];
        } catch { return []; }
      }, listUrl, authHeaders));
      for (const item of (Array.isArray(items) ? items : [])) {
        const label = item.title ?? item.name;
        if (matches(label)) {
          await cleanupPage.evaluate(async (url, headers) => {
            try { await fetch(url, { method: 'DELETE', headers }); } catch {}
          }, `${deleteBase}/${item.id}`, authHeaders);
          console.log(`  cleaned up: ${label}`);
        }
      }
    } catch { /* best effort */ }
  };

  await checkAndDelete(`${baseUrl}/api/posts/all`, `${baseUrl}/api/posts`);
  await checkAndDelete(`${baseUrl}/api/travel/all`, `${baseUrl}/api/travel`);
  await checkAndDelete(`${baseUrl}/api/workspace/tasks?status=all`, `${baseUrl}/api/workspace/tasks`);
  await checkAndDelete(`${baseUrl}/api/workspace/notes`, `${baseUrl}/api/workspace/notes`);
  await checkAndDelete(`${baseUrl}/api/workspace/snippets`, `${baseUrl}/api/workspace/snippets`);
  await checkAndDelete(`${baseUrl}/api/workspace/bookmarks`, `${baseUrl}/api/workspace/bookmarks`);
  await checkAndDelete(`${baseUrl}/api/workspace/routines`, `${baseUrl}/api/workspace/routines`);
  await checkAndDelete(`${baseUrl}/api/workspace/tags`, `${baseUrl}/api/workspace/tags`);
  // GET /api/trips answers { trips, drafts }; a trip's bookings go with it
  await checkAndDelete(`${baseUrl}/api/trips`, `${baseUrl}/api/trips`,
    label => label?.startsWith(TEST_TRIP_PREFIX), data => data?.trips);
  await cleanupPage.close();
}

// ── Main ──────────────────────────────────────────────────────────────────────

console.log('\n🧪 Admin E2E test suite');
console.log(`📍 Base URL: ${baseUrl}\n`);

let browser;

try {
  browser = await puppeteer.launch({
    headless: 'new',
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--ignore-certificate-errors',
    ],
  });

  // A run that was killed never reached its clean-up, and what it left behind
  // would fail this one
  await deleteTestData(browser).catch(err => console.log(`  ⚠️  Could not clear old test data: ${err.message}`));

  const page = await browser.newPage();

  // Suppress debug/errors POSTs so test runs don't pollute the client_errors table.
  // POST /api/deploy and /api/deploy/rollback are ALWAYS answered here, never
  // sent (#627): this suite runs during a deploy, and a real request would
  // queue another deploy. I5b checks what the Deploy button would send; I5c
  // sets deployReply to check how the page reports each outcome (#632).
  const deployRequests = [];
  let deployReply = { status: 200, contentType: 'text/event-stream', body: 'data: {"type":"done"}\n\n' };
  // I5d: answer GET /api/deploy/branches with this instead of sending it
  let branchesReply = null;
  // I5e (#616): answer GET /api/deploy/status / GET /api/dev/seed(/older-copies)
  // with these when set. Sample data changes (POST/DELETE /api/dev/seed…) are
  // ALWAYS answered here, never sent: a real Remove would delete sample data
  // someone added to the dev site on purpose.
  let statusReply = null;
  // I5r (#738): GET /api/deploy/stream is answered with this when set
  let streamReply = null;
  const streamRequests = [];
  // I5r: answer this many GET /api/deploy/status with a 502, as nginx does during a restart
  let statusDownFor = 0;
  let seedStatusReply = null;
  let olderListReply = null;
  const seedRequests = [];
  let seedReply = { status: 200, contentType: 'application/json', body: '{}' };
  // I5f (#642): GET /api/ai-lab/status is answered with this; POSTs to /api/ai-lab/*
  // are ALWAYS answered here, never sent: a real wake would start Claude on the server
  let aiLabStatusReply = null;
  const aiLabRequests = [];
  // I5f (#654): GET /api/ai-lab/github is answered with this { status, body } when set,
  // so the card does not depend on GitHub; every request to it is recorded
  let aiLabGithubReply = null;
  const aiLabGithubRequests = [];
  // I14 (#695): GET /api/ai-lab/dependabot is answered with this { status, body } when
  // set, so stubbed alerts never reach GitHub; with it null the real route answers
  // (dev has no GITHUB_READ_TOKEN, so it says "not set" without asking GitHub).
  // Every request to it is recorded.
  let dependabotReply = null;
  const dependabotRequests = [];
  // I5h (#606, #534): GET /api/stats/jobs and /api/stats/storage are answered
  // with these when set (read-only routes; real data is used otherwise)
  let statsJobsReply = null;
  let statsStorageReply = null;
  let statsSystemReply = null;
  // I7b (#615): GET /api/audit is answered with this when set
  let auditReply = null;
  // I7c (#684): every GET /api/audit URL, to check the Security filter's query
  const auditRequests = [];
  // I5i (#605): GET /api/ai-blog/schedule is answered with this when set. PUTs to
  // it are ALWAYS answered here, never sent: a real save would change when (and
  // whether) the dev site generates its nightly AI drafts
  let aiDraftsReply = null;     // an object, or a function returning one per GET
  let aiDraftsPutReply = null;
  const aiDraftsRequests = [];
  // I5k (#696): POST /api/ai-blog/schedule/run-now WITH a login is ALWAYS
  // answered here (409 unless set), never sent: a real Draft now would call
  // the AI model and save a real draft on every dev deploy. Without a login
  // it goes to the server, which must answer 401 (nothing can start).
  let aiDraftsRunReply = null;
  const aiDraftsRunRequests = [];
  // I5l (#703): POST /api/ai-blog/generate WITH a login is ALWAYS answered here
  // (409 unless set), never sent: a real Generate with AI would call the AI
  // model on every dev deploy. GET /api/ai-blog/generate/:jobId is answered
  // with aiGenPollReply when set (an object, or a function returning one).
  let aiGenStartReply = null;
  let aiGenPollReply = null;
  const aiGenRequests = [];
  // I5j (#682): GET /api/ai-blog/all (the admin AI Dev Blog list) is answered
  // with this when set (read-only route; real data is used otherwise)
  let aiBlogAllReply = null;
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const aiLabPath = new URL(req.url()).pathname.replace(/\/+$/, '');
    if (aiLabPath.startsWith('/api/ai-lab/')) {
      if (aiLabPath === '/api/ai-lab/dependabot') {
        dependabotRequests.push({ method: req.method(), url: req.url(), body: req.postData() || '' });
        if (dependabotReply) {
          req.respond({ status: dependabotReply.status, contentType: 'application/json', body: JSON.stringify(dependabotReply.body) });
          return;
        }
      }
      if (aiLabPath === '/api/ai-lab/github') {
        aiLabGithubRequests.push({ method: req.method(), url: req.url(), body: req.postData() || '' });
        if (aiLabGithubReply) {
          req.respond({ status: aiLabGithubReply.status, contentType: 'application/json', body: JSON.stringify(aiLabGithubReply.body) });
          return;
        }
      }
      if (req.method() === 'POST') {
        aiLabRequests.push({ path: aiLabPath, body: req.postData() || '' });
        req.respond({ status: 202, contentType: 'application/json', body: '{"run_id":"e2e-run-0001"}' });
        return;
      }
      if (aiLabStatusReply && aiLabPath === '/api/ai-lab/status') {
        req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(aiLabStatusReply) });
        return;
      }
      if (aiLabPath.startsWith('/api/ai-lab/runs/')) {
        req.respond({ status: 202, contentType: 'application/json', body: '{"pending":true}' });
        return;
      }
    }
    const reqPath = new URL(req.url()).pathname.replace(/\/+$/, '');
    if (reqPath === '/api/ai-blog/schedule/run-now' && req.headers().authorization) {
      aiDraftsRunRequests.push({ method: req.method() });
      const reply = aiDraftsRunReply || { status: 409, body: { error: 'A drafts run is already in progress. Wait for it to finish.' } };
      req.respond({ status: reply.status, contentType: 'application/json', body: JSON.stringify(reply.body) });
      return;
    }
    if (reqPath === '/api/ai-blog/generate' && req.headers().authorization) {
      aiGenRequests.push({ method: req.method(), body: req.postData() || '' });
      const reply = aiGenStartReply || { status: 409, body: { error: 'A draft is already being generated. Wait for it to finish.' } };
      req.respond({ status: reply.status, contentType: 'application/json', body: JSON.stringify(reply.body) });
      return;
    }
    if (aiGenPollReply && reqPath.startsWith('/api/ai-blog/generate/')) {
      const reply = typeof aiGenPollReply === 'function' ? aiGenPollReply() : aiGenPollReply;
      req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(reply) });
      return;
    }
    if (reqPath === '/api/ai-blog/schedule') {
      if (req.method() !== 'GET') {
        aiDraftsRequests.push({ method: req.method(), body: req.postData() || '' });
        const reply = aiDraftsPutReply || { status: 200, body: { enabled: true, time: '23:59', timezone: 'Europe/London', source: 'db', nextRunAt: null, lastRun: null } };
        req.respond({ status: reply.status, contentType: 'application/json', body: JSON.stringify(reply.body) });
        return;
      }
      if (aiDraftsReply) {
        const view = typeof aiDraftsReply === 'function' ? aiDraftsReply() : aiDraftsReply;
        req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(view) });
        return;
      }
    }
    if (aiBlogAllReply && req.method() === 'GET' && reqPath === '/api/ai-blog/all') {
      req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(aiBlogAllReply) });
      return;
    }
    if (statsJobsReply && req.method() === 'GET' && reqPath === '/api/stats/jobs') {
      req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(statsJobsReply) });
      return;
    }
    if (statsStorageReply && req.method() === 'GET' && reqPath === '/api/stats/storage') {
      req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(statsStorageReply) });
      return;
    }
    if (statsSystemReply && req.method() === 'GET' && reqPath === '/api/stats/system') {
      req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(statsSystemReply) });
      return;
    }
    if (req.method() === 'GET' && reqPath === '/api/audit') auditRequests.push(req.url());
    if (auditReply && req.method() === 'GET' && reqPath === '/api/audit') {
      req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(auditReply) });
      return;
    }
    if (branchesReply && req.method() === 'GET' && reqPath === '/api/deploy/branches') {
      req.respond(branchesReply);
      return;
    }
    if (statusDownFor > 0 && req.method() === 'GET' && reqPath === '/api/deploy/status') {
      statusDownFor--;
      req.respond({ status: 502, contentType: 'text/html', body: '<h1>502 Bad Gateway</h1>' });
      return;
    }
    if (statusReply && req.method() === 'GET' && reqPath === '/api/deploy/status') {
      req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(statusReply) });
      return;
    }
    if (streamReply && req.method() === 'GET' && reqPath === '/api/deploy/stream') {
      streamRequests.push(req.url());
      // A promise holds the reply back, so I5r can look at the page mid-run
      Promise.resolve(streamReply).then((reply) => req.respond(reply)).catch(() => {});
      return;
    }
    if (reqPath === '/api/dev/seed' || reqPath === '/api/dev/seed/older-copies') {
      if (req.method() !== 'GET') {
        seedRequests.push({ method: req.method(), path: reqPath, body: req.postData() || '' });
        req.respond(seedReply);
        return;
      }
      const canned = reqPath === '/api/dev/seed' ? seedStatusReply : olderListReply;
      if (canned) {
        req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(canned) });
        return;
      }
    }
    if (req.method() === 'POST' && req.url().includes('/api/debug/errors')) {
      req.respond({ status: 200, contentType: 'application/json', body: '{"received":true}' });
      return;
    }
    const deployPath = new URL(req.url()).pathname.replace(/\/+$/, '');
    if (req.method() === 'POST' && (deployPath === '/api/deploy' || deployPath === '/api/deploy/rollback')) {
      deployRequests.push(req.postData() || '');
      req.respond(deployReply);
      return;
    }
    req.continue();
  });

  // This suite runs during a deploy, so the real status names that deploy as the
  // active run (#738): the Deploy page would follow it and keep Deploy disabled.
  // Hide every active run except I5r's own.
  const ACTIVE_RUN_ID = '00000000-0000-4000-8000-000000000738';
  await page.evaluateOnNewDocument((testRunId) => {
    const realFetch = window.fetch;
    window.fetch = async (...args) => {
      const res = await realFetch(...args);
      if (!res.ok || !String(args[0]).endsWith('/deploy/status')) return res;
      const body = await res.json();
      if (body.active_run?.run_id !== testRunId) body.active_run = null;
      return new Response(JSON.stringify(body), { status: res.status, headers: { 'Content-Type': 'application/json' } });
    };
  }, ACTIVE_RUN_ID);

  // Collect console errors and unhandled JS exceptions for smoke checks (#397).
  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', err => {
    if (!err.message.includes('-extension://')) pageErrors.push(err.message);
  });

  // Auto-accept all confirm() dialogs (delete confirmations, etc.).
  // The last dialog's text is kept so a test can check what a confirm said (#616).
  let lastDialog = '';
  page.on('dialog', async dialog => { lastDialog = dialog.message(); await dialog.accept(); });

  // ── Authenticated page load ──────────────────────────────────────────────

  console.log('── Smoke tests ─────────────────────────────────────────────');

  // Load unauthenticated first so we can set localStorage on the origin.
  await page.goto(`${baseUrl}/admin/`, { waitUntil: 'domcontentloaded', timeout: 20000 });
  await page.evaluate(token => localStorage.setItem('adminToken', token), testToken);

  // Discard errors from the unauthenticated first load (401s from init calls
  // that fired before the token was in localStorage — expected, not a bug).
  consoleErrors.length = 0;

  // Reload as authenticated.
  await page.goto(`${baseUrl}/admin/`, { waitUntil: 'networkidle0', timeout: 30000 });

  // S1: page loads authenticated (not redirected to login)
  const url = page.url();
  smoke('Page loads authenticated (no redirect to login)', url.includes('/admin/'), `landed at ${url}`);

  // S2: no console errors on load
  // Filter known noise (zlib warning from exifr is cosmetic and not a code error)
  const realErrors = consoleErrors.filter(e => !e.includes('zlib'));
  smoke('No JS console errors on page load', realErrors.length === 0, realErrors.join('; '));

  // S2b: no unhandled JS exceptions on load (#397)
  smoke('No unhandled JS exceptions on page load', pageErrors.length === 0, pageErrors.join('; '));
  const pageErrorsAtLoad = pageErrors.length; // snapshot — S-final only reports new errors from interactions

  // S3: admin sub-nav present, correct item count, and Dashboard is active (#378, +Activity #155, +AI Blog, +Trips #731)
  const subnavExists = await page.$('.admin-subnav') !== null;
  smoke('Admin sub-nav present', subnavExists, '.admin-subnav not found');
  if (subnavExists) {
    const subnavCount = await page.$$eval('.admin-subnav-item', els => els.length);
    smoke('Admin sub-nav has 12 items', subnavCount === 12, `found ${subnavCount}`);
    const subnavLabels = await page.$$eval('.admin-subnav-item .admin-subnav-label', els => els.map(e => e.textContent.trim()));
    smoke('Admin sub-nav includes Activity', subnavLabels.includes('Activity'), `labels: ${subnavLabels.join(', ')}`);
    smoke('Admin sub-nav includes AI Lab', subnavLabels.includes('AI Lab'), `labels: ${subnavLabels.join(', ')}`);
    smoke('Admin sub-nav includes AI Blog', subnavLabels.includes('AI Blog'), `labels: ${subnavLabels.join(', ')}`);
    const activeLabel = await page.$eval('.admin-subnav-item.active', el => el.textContent.trim()).catch(() => '');
    smoke('Dashboard active in sub-nav', activeLabel.includes('Dashboard'), `active item: "${activeLabel}"`);
  }

  // S4: all 11 dashboard navigation cards present (#378, +Activity #155, +AI Dev Blog #106, +Workspace #548, +Trips #731)
  const cardCount = await page.$$eval('.admin-dashboard-card', els => els.length).catch(() => 0);
  smoke('Dashboard has 11 navigation cards', cardCount === 11, `found ${cardCount}`);

  // S4a: a short last row of cards is centred, not left-aligned (#680). At this
  // 800px viewport the 11 cards sit three per row, so the last row has two.
  const lastRow = await page.$eval('.admin-dashboard-grid', (grid) => {
    const g = grid.getBoundingClientRect();
    const cards = [...grid.querySelectorAll('.admin-dashboard-card')].map((c) => c.getBoundingClientRect());
    const lastTop = Math.round(cards[cards.length - 1].top);
    const row = cards.filter((r) => Math.round(r.top) === lastTop);
    const rowCentre = (row[0].left + row[row.length - 1].right) / 2;
    return { offset: Math.round(rowCentre - (g.left + g.width / 2)), count: row.length, perRow: cards.filter((r) => Math.round(r.top) === Math.round(cards[0].top)).length };
  }).catch((err) => ({ error: err.message }));
  smoke('Dashboard — short last row of cards is centred',
    !lastRow.error && lastRow.count < lastRow.perRow && Math.abs(lastRow.offset) <= 2,
    lastRow.error || `last row of ${lastRow.count} (rows of ${lastRow.perRow}) is ${lastRow.offset}px off centre`);

  // S4b: mobile hamburger menu opens on the admin page and contains the full
  // menu. nav.js used to bail out of all its init (including the toggle click
  // listener) on every /admin/ path, leaving the hamburger visible but inert
  // on mobile. Once that was fixed, the admin section bar below it (Dashboard/
  // Workspace/Posts/...) still only fit ~4 of its 10 items on a phone screen
  // with no hint it scrolled — none of this was caught by this suite because
  // it never ran at a mobile viewport. Those sections now fold into the
  // hamburger menu itself on mobile instead of staying in the separate bar.
  await page.setViewport({ width: 390, height: 844, isMobile: true });
  await page.click('.nav-toggle');
  const mobileMenuOpen = await page.$eval('ul.nav', el => el.classList.contains('nav-open'));
  smoke('Admin page — mobile hamburger menu opens', mobileMenuOpen, 'ul.nav did not get .nav-open after tapping .nav-toggle');
  const subnavHiddenOnMobile = await page.$eval('.admin-subnav', el => getComputedStyle(el).display === 'none');
  smoke('Admin page — section bar hidden on mobile', subnavHiddenOnMobile, '.admin-subnav is still visible at a mobile viewport');
  const mobileMenuLabels = await page.$$eval('ul.nav li', els => els.map(el => el.textContent.trim()));
  const hasAllSections = ['Dashboard', 'Workspace', 'Trips', 'Posts', 'AI Blog', 'Deploy', 'Media', 'Activity', 'Stats', 'Settings']
    .every(label => mobileMenuLabels.some(text => text.includes(label)));
  smoke('Admin page — mobile menu includes every admin section', hasAllSections, `menu items: ${mobileMenuLabels.join(', ')}`);
  await page.setViewport({ width: 800, height: 600 });

  // S5: Search link present in rendered nav on blog and travel pages (#157)
  // Nav is JS-rendered so check DOM after navigation, not raw HTML
  await page.goto(`${baseUrl}/blog/`, { waitUntil: 'networkidle0', timeout: 20000 });
  const blogNav = await page.$('a[href="/search/"]') !== null;
  smoke('Blog page — Search link in nav', blogNav, 'a[href="/search/"] not found in rendered /blog/');
  await page.goto(`${baseUrl}/travel/`, { waitUntil: 'networkidle0', timeout: 20000 });
  const travelNav = await page.$('a[href="/search/"]') !== null;
  smoke('Travel page — Search link in nav', travelNav, 'a[href="/search/"] not found in rendered /travel/');

  // S7: public search page loads without errors (#157)
  consoleErrors.length = 0;
  await page.goto(`${baseUrl}/search/`, { waitUntil: 'networkidle0', timeout: 20000 });
  const searchFormExists = await page.$('#search-form') !== null;
  smoke('Search page — form present', searchFormExists, '#search-form not found');
  const searchPageErrors = consoleErrors.filter(e => !e.includes('zlib'));
  smoke('Search page — no JS console errors', searchPageErrors.length === 0, searchPageErrors.join('; '));

  // S7b: embedded search input present on /blog/ and /travel/ listing pages (#469)
  await page.goto(`${baseUrl}/blog/`, { waitUntil: 'networkidle0', timeout: 20000 });
  const blogSearchInputExists = await page.$('#listing-search-input') !== null;
  smoke('Blog page — embedded search input present', blogSearchInputExists, '#listing-search-input not found on /blog/');
  await page.goto(`${baseUrl}/travel/`, { waitUntil: 'networkidle0', timeout: 20000 });
  const travelSearchInputExists = await page.$('#listing-search-input') !== null;
  smoke('Travel page — embedded search input present', travelSearchInputExists, '#listing-search-input not found on /travel/');

  // S8: admin activity dashboard loads and shows table (#155)
  consoleErrors.length = 0;
  await page.goto(`${baseUrl}/admin/activity.html`, { waitUntil: 'networkidle0', timeout: 20000 });
  const activityTableExists = await page.$('#activity-tbody') !== null;
  smoke('Activity dashboard — table present', activityTableExists, '#activity-tbody not found');
  const activityPageErrors = consoleErrors.filter(e => !e.includes('zlib'));
  smoke('Activity dashboard — no JS console errors', activityPageErrors.length === 0, activityPageErrors.join('; '));

  // S9: CV history section present on media page (#109)
  consoleErrors.length = 0;
  await page.goto(`${baseUrl}/admin/media.html`, { waitUntil: 'networkidle0', timeout: 20000 });
  const cvHistoryExists = await page.$('#cv-history') !== null;
  smoke('CV history — section present on media page', cvHistoryExists, '#cv-history not found');
  const mediaPageErrors = consoleErrors.filter(e => !e.includes('zlib'));
  smoke('CV history — no JS console errors on media page', mediaPageErrors.length === 0, mediaPageErrors.join('; '));

  // S10: Workspace and Trips pages load without errors (#548, #731)
  for (const [name, path, selector] of [
    ['Workspace page', '/admin/workspace/', '#tag-list'],
    ['Tasks page', '/admin/workspace/tasks.html', '#new-task-title'],
    ['Notes page', '/admin/workspace/notes.html', '#note-search'],
    ['Snippets page', '/admin/workspace/snippets.html', '#snippet-search'],
    ['Bookmarks page', '/admin/workspace/bookmarks.html', '#bookmark-search'],
    ['Routines page', '/admin/workspace/routines.html', '#routine-search'],
    // Trips (#731): a trip with no ?id says so instead of loading one
    ['Trips page', '/admin/trips.html', '#new-trip'],
    ['Trip page', '/admin/trip.html', '#trip-timeline'],
  ]) {
    consoleErrors.length = 0;
    await page.goto(`${baseUrl}${path}`, { waitUntil: 'networkidle0', timeout: 20000 });
    smoke(`${name} — loads`, await page.$(selector) !== null, `${selector} not found`);
    smoke(`${name} — no JS console errors`, consoleErrors.length === 0, consoleErrors.join('; '));
  }

  // ── Interaction tests ────────────────────────────────────────────────────

  console.log('\n── Interaction tests ───────────────────────────────────────');

  // ── I1: create a blog post ───────────────────────────────────────────────
  console.log('\n📝 I1 — create blog post');
  await page.goto(`${baseUrl}/admin/posts.html`, { waitUntil: 'networkidle0', timeout: 20000 });
  try {
    await page.waitForSelector('#post-title', { timeout: 5000 });
    await page.$eval('#post-title', el => { el.value = ''; });
    await page.type('#post-title', TEST_TITLE);
    await page.$eval('#post-date', el => { el.value = '2026-01-01'; });
    await page.$eval('#post-body', el => { el.value = 'E2E test content — safe to delete.'; });

    await page.click('#post-save-btn');
    // Wait for the post to appear in the list — loadAll() runs after save.
    // Don't wait on #post-message: clearForm() calls setMessage('') synchronously
    // right after setMessage('Draft saved.'), so the text is never visible to poll.
    await page.waitForFunction(
      (title) => Array.from(document.querySelectorAll('#posts-admin-list strong'))
        .some(el => el.textContent.trim() === title),
      { timeout: 15000 },
      TEST_TITLE,
    );
    interact('Create blog post — appears in list', true);
  } catch (e) {
    interact('Create blog post', false, e.message);
  }

  // ── I2: delete the blog post ─────────────────────────────────────────────
  console.log('\n🗑️  I2 — delete blog post');
  try {
    const delBtn = await findDeleteBtn(page, '#posts-admin-list', TEST_TITLE);
    const isNull = await page.evaluate(el => el === null, delBtn);
    if (isNull) throw new Error('Delete button not found for test post');

    const deleteRes = page.waitForResponse(
      r => r.url().includes('/api/posts') && r.request().method() === 'DELETE',
      { timeout: 10000 },
    );
    await delBtn.click();
    await deleteRes;
    // List reloads after delete
    await page.waitForFunction(
      (title) => !Array.from(document.querySelectorAll('#posts-admin-list strong'))
        .some(el => el.textContent.trim() === title),
      { timeout: 5000 },
      TEST_TITLE,
    );
    interact('Delete blog post — removed from list', true);
  } catch (e) {
    interact('Delete blog post', false, e.message);
  }

  // ── I3: create a travel memory ───────────────────────────────────────────
  console.log('\n🌍 I3 — create travel memory');
  await page.goto(`${baseUrl}/admin/travel.html`, { waitUntil: 'networkidle0', timeout: 20000 });
  try {
    await page.waitForSelector('#travel-title', { timeout: 5000 });
    await page.$eval('#travel-title', el => { el.value = ''; });
    await page.type('#travel-title', TEST_TRAVEL);
    await page.$eval('#travel-date', el => { el.value = '2026-01-01'; });
    await page.$eval('#travel-notes', el => { el.value = 'E2E test memory — safe to delete.'; });

    await page.click('#travel-save-btn');
    // Same pattern as posts: wait for item in list, not the message.
    await page.waitForFunction(
      (title) => Array.from(document.querySelectorAll('#saved-memories-list strong'))
        .some(el => el.textContent.trim() === title),
      { timeout: 15000 },
      TEST_TRAVEL,
    );
    interact('Create travel memory — appears in list', true);
  } catch (e) {
    interact('Create travel memory', false, e.message);
  }

  // ── I4: delete the travel memory ─────────────────────────────────────────
  console.log('\n🗑️  I4 — delete travel memory');
  try {
    const delBtn = await findDeleteBtn(page, '#saved-memories-list', TEST_TRAVEL);
    const isNull = await page.evaluate(el => el === null, delBtn);
    if (isNull) throw new Error('Delete button not found for test memory');

    const deleteRes = page.waitForResponse(
      r => r.url().includes('/api/travel') && r.request().method() === 'DELETE',
      { timeout: 10000 },
    );
    await delBtn.click();
    await deleteRes;
    await page.waitForFunction(
      (title) => !Array.from(document.querySelectorAll('#saved-memories-list strong'))
        .some(el => el.textContent.trim() === title),
      { timeout: 5000 },
      TEST_TRAVEL,
    );
    interact('Delete travel memory — removed from list', true);
  } catch (e) {
    interact('Delete travel memory', false, e.message);
  }

  // ── I5: deploy fetch streams output ──────────────────────────────────────
  console.log('\n📡 I5 — deploy fetch (git fetch origin)');
  await page.goto(`${baseUrl}/admin/deploy.html`, { waitUntil: 'networkidle0', timeout: 20000 });
  try {
    await page.waitForSelector('#fetch-btn:not([disabled])', { timeout: 8000 });
    await page.click('#fetch-btn');
    // Wait for the output panel to appear and contain at least one character,
    // or for the completion message — whichever comes first.
    await page.waitForFunction(
      () => {
        const msg = document.getElementById('deploy-message');
        const out = document.getElementById('deploy-output');
        return (msg && msg.textContent.includes('Fetch')) ||
               (out && !out.classList.contains('hidden') && out.textContent.length > 0);
      },
      { timeout: 30000 },
    );
    interact('Deploy fetch — output appeared', true);
  } catch (e) {
    interact('Deploy fetch — output appeared', false, e.message);
  }

  // ── I5b: Deploy sends the selected branch (dev) / nothing (prod) (#627) ──
  // The POST is intercepted above — no deploy is queued.
  console.log('\n🚀 I5b — deploy sends the selected branch (request intercepted)');
  try {
    await page.goto(`${baseUrl}/admin/deploy.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.waitForSelector('#deploy-btn:not([disabled])', { timeout: 8000 });
    const isProd = await page.$eval('#branch-selector-group', el => el.classList.contains('hidden'));
    let expected;
    if (!isProd) {
      await page.waitForFunction(
        () => document.querySelectorAll('#deploy-branch-select option').length > 1,
        { timeout: 8000 },
      );
      expected = await page.$eval('#deploy-branch-select', el => el.options[0].value);
      await page.select('#deploy-branch-select', expected);
    }
    deployRequests.length = 0;
    await page.click('#deploy-btn');
    await page.waitForFunction(
      () => document.getElementById('deploy-message')?.textContent.includes('Deploy'),
      { timeout: 10000 },
    );
    const sent = deployRequests[0] ?? null;
    if (isProd) {
      interact('Deploy (prod) — sends no branch, no selector shown', sent === '', `sent: ${sent}`);
    } else {
      const body = sent ? JSON.parse(sent) : {};
      interact(`Deploy (dev) — sends the selected branch (${expected})`, body.branch === expected, `sent: ${sent}`);
    }
  } catch (e) {
    interact('Deploy — sends the selected branch', false, e.message);
  }

  // ── I5c: deploy outcomes and rollback buttons (#632, #633) ──────────────
  // Every POST is answered by the interception above — nothing is queued.
  console.log('\n🧭 I5c — deploy outcomes and rollback buttons (requests intercepted)');
  const sse = (...events) => ({
    status: 200, contentType: 'text/event-stream',
    body: events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''),
  });
  // deployAndRead(reply) → { text, color } of #deploy-message after Deploy
  const deployAndRead = async (reply) => {
    deployReply = reply;
    await page.$eval('#deploy-message', el => { el.textContent = ''; });
    await page.waitForSelector('#deploy-btn:not([disabled])', { timeout: 8000 });
    await page.click('#deploy-btn');
    await page.waitForFunction(
      () => document.getElementById('deploy-message')?.textContent.trim().length > 0,
      { timeout: 10000 },
    );
    return page.$eval('#deploy-message', el => ({ text: el.textContent, color: el.style.color }));
  };
  try {
    await page.goto(`${baseUrl}/admin/deploy.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    const started = { type: 'started', fromByte: 0, runId: '00000000-0000-4000-8000-0000000000e2' };

    let m = await deployAndRead(sse(started, { type: 'done', status: 'failed' }));
    interact('Deploy — a FAILED run is reported as failed, not complete', /Deploy failed/.test(m.text) && m.color.includes('error'), JSON.stringify(m));

    m = await deployAndRead(sse(started, { type: 'error', code: 'timeout', text: 'The deploy daemon did not start this request within 15 min' }));
    interact('Deploy — a stream timeout is an error, not complete', /did not start this request/.test(m.text) && m.color.includes('error'), JSON.stringify(m));

    m = await deployAndRead({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Could not queue the deploy (EACCES) — check the deploy-queue folder on the server' }) });
    interact('Deploy — a queue write failure (500) is shown as an error', /Could not queue the deploy/.test(m.text) && m.color.includes('error'), JSON.stringify(m));

    m = await deployAndRead(sse(started, { type: 'done', status: 'ok' }));
    interact('Deploy — an ok run is reported as complete', /Deploy complete/.test(m.text), JSON.stringify(m));
  } catch (e) {
    interact('Deploy — outcomes reported correctly', false, e.message);
  } finally {
    deployReply = sse({ type: 'done' });
  }

  try {
    const isProd = await page.$eval('#branch-selector-group', el => el.classList.contains('hidden'));
    const rollbackState = () => page.evaluate(() => ({
      buttons: document.querySelectorAll('#commit-list .rollback-btn').length,
      note:    Boolean(document.getElementById('rollback-note')),
      heading: document.querySelector('#commit-browser h3')?.textContent || '',
    }));
    const waitForHeading = (branch) => page.waitForFunction(
      b => (document.querySelector('#commit-browser h3')?.textContent || '').endsWith(`— ${b}`),
      { timeout: 8000 }, branch,
    );
    if (isProd) {
      await waitForHeading('main');
      const st = await rollbackState();
      interact('Rollback (prod) — buttons shown for main, no note', st.buttons > 0 && !st.note, JSON.stringify(st));
    } else {
      const options = await page.$$eval('#deploy-branch-select option', els => els.map(e => e.value));
      const other = options.find(v => v !== 'dev' && v !== '__other__');
      if (other) {
        await page.select('#deploy-branch-select', other);
        await waitForHeading(other);
        const st = await rollbackState();
        interact(`Rollback (dev) — no buttons for ${other}, note shown`, st.buttons === 0 && st.note, JSON.stringify(st));
      } else {
        console.log('  ⏭️  no branch other than dev on origin — skipped the "other branch" check');
      }
      if (options.includes('dev')) {
        await page.select('#deploy-branch-select', 'dev');
        await waitForHeading('dev');
        const st = await rollbackState();
        interact('Rollback (dev) — buttons shown for dev, no note', st.buttons > 0 && !st.note, JSON.stringify(st));
      }
    }
  } catch (e) {
    interact('Rollback buttons follow the deploy branch', false, e.message);
  }

  // ── I5r: a deploy in progress comes back after a refresh (#738) ──────────
  console.log('\n🔄 I5r — a deploy in progress is shown again (status and stream intercepted)');
  try {
    const live = await page.evaluate(async (token) => {
      const r = await fetch('/api/deploy/status', { headers: { Authorization: `Bearer ${token}` } });
      return r.json();
    }, testToken);
    const run = { run_id: ACTIVE_RUN_ID, state: 'running', kind: 'deploy', branch: 'feature/x', started_at: '2026-12-27 14:01:25' };
    const openWith = async (active_run, stream) => {
      statusReply = { ...live, can_deploy: true, daemon: { running: true, heartbeat_age_seconds: 3, reason: 'ok' }, active_run };
      streamReply = stream;
      streamRequests.length = 0;
      await page.goto(`${baseUrl}/admin/deploy.html`, { waitUntil: 'networkidle0', timeout: 20000 });
      await page.waitForSelector('#commit-list .commit-row', { timeout: 8000 });
    };
    const view = () => page.evaluate(() => ({
      message:  document.getElementById('deploy-message').textContent,
      output:   document.getElementById('deploy-output').textContent,
      shown:    !document.getElementById('deploy-output').classList.contains('hidden'),
      disabled: document.getElementById('deploy-btn').disabled,
    }));

    await openWith(run, sse({ type: 'line', text: 'building the image' }, { type: 'done', status: 'rolled_back' }));
    await page.waitForFunction(() => /rolled back/.test(document.getElementById('deploy-message').textContent), { timeout: 8000 });
    let v = await view();
    interact('Active run — its output and outcome are shown after a refresh',
      v.shown && v.output.includes('building the image') && !v.disabled && streamRequests.length === 1 && streamRequests[0].endsWith(`runId=${ACTIVE_RUN_ID}`),
      JSON.stringify({ ...v, streamRequests }));

    // Still going: the stream request is left unanswered while the page is checked
    let answer;
    const held = new Promise((resolve) => { answer = resolve; });
    statusReply = { ...statusReply, active_run: { ...run, state: 'queued' } };
    streamReply = held;
    await page.goto(`${baseUrl}/admin/deploy.html`, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForFunction(() => /waiting to start/.test(document.getElementById('deploy-message').textContent), { timeout: 8000 });
    await page.waitForSelector('#commit-list .commit-row .commit-sha', { timeout: 8000 });
    v = await view();
    const rollbackOpen = await page.$$eval('#commit-list .rollback-btn:not([disabled])', (els) => els.length);
    interact('Active run — while it waits or runs, Deploy and Roll back are disabled',
      v.disabled && rollbackOpen === 0 && v.message.includes('feature/x'), JSON.stringify({ ...v, rollbackOpen }));
    answer(sse({ type: 'done', status: 'ok' }));
    await page.waitForFunction(() => /Deploy complete/.test(document.getElementById('deploy-message').textContent), { timeout: 8000 });
    await page.waitForSelector('#deploy-btn:not([disabled])', { timeout: 8000 });

    statusDownFor = 2;
    await openWith(run, sse({ type: 'done', status: 'ok' }));
    await page.waitForFunction(() => /Deploy complete/.test(document.getElementById('deploy-message').textContent), { timeout: 10000 });
    interact('Active run — a page opened while the backend restarts waits, then follows the run', statusDownFor === 0 && streamRequests.length === 1, JSON.stringify(streamRequests));

    await openWith(null, sse({ type: 'done', status: 'ok' }));
    v = await view();
    interact('No active run — the page opens as usual, nothing is followed', !v.shown && !v.disabled && v.message === '' && streamRequests.length === 0, JSON.stringify({ ...v, streamRequests }));
  } catch (e) {
    interact('Active run — a deploy in progress is shown after a refresh', false, e.message);
  } finally {
    statusReply = null;
    streamReply = null;
    statusDownFor = 0;
  }

  // ── I5d: no branch list still loads the commit browser (#629 review) ─────
  // GET /deploy/branches is answered with a 429 by the interception above.
  console.log('\n🌿 I5d — branch list unavailable falls back to the deploy branch');
  try {
    branchesReply = { status: 429, contentType: 'application/json', body: JSON.stringify({ error: 'Too many requests' }) };
    await page.goto(`${baseUrl}/admin/deploy.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    const isProd = await page.$eval('#branch-selector-group', el => el.classList.contains('hidden'));
    if (isProd) {
      console.log('  ⏭️  prod has no branch selector — skipped');
    } else {
      await page.waitForFunction(
        () => (document.querySelector('#commit-browser h3')?.textContent || '').endsWith('— dev'),
        { timeout: 8000 },
      );
      const st = await page.evaluate(() => ({
        selected: document.getElementById('deploy-branch-select').value,
        commits:  document.querySelectorAll('#commit-list .commit-row').length,
        message:  document.getElementById('deploy-message').textContent,
      }));
      interact('Branch list 429 — commit browser and history load for dev', st.selected === 'dev' && st.commits > 0 && /Could not load the branch list/.test(st.message), JSON.stringify(st));
    }
  } catch (e) {
    interact('Branch list 429 — commit browser and history load for dev', false, e.message);
  } finally {
    branchesReply = null;
  }

  // ── I5e: deploy options and Sample data (#616) ───────────────────────────
  // Every deploy POST and every sample data change is answered by the
  // interception above — nothing is queued, added or removed.
  console.log('\n🧪 I5e — deploy options and Sample data (requests intercepted)');
  let realStatus = null;
  try {
    await page.goto(`${baseUrl}/admin/deploy.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    realStatus = await page.evaluate(async (token) => {
      const r = await fetch('/api/deploy/status', { headers: { Authorization: `Bearer ${token}` } });
      return r.json();
    }, testToken);
    const isProd = realStatus.env === 'prod';
    const expectedOptions = isProd ? ['dry_run'] : ['seed', 'dry_run', 'skip_regression', 'skip_vitest', 'skip_browser', 'install_host_scripts'];
    interact(`Deploy options — the backend offers ${expectedOptions.join(', ')} on ${realStatus.env}, and says whether the daemon applies them`,
      JSON.stringify(realStatus.deploy_options) === JSON.stringify(expectedOptions)
        && ['ok', 'missing', 'old-daemon', 'stale'].includes(realStatus.options_reason),
      JSON.stringify({ options: realStatus.deploy_options, reason: realStatus.options_reason }));

    // A daemon that applies options: tick every one shown and check what Deploy sends
    statusReply = { ...realStatus, can_deploy: true, options_supported: true, options_reason: 'ok', daemon_options: expectedOptions };
    await page.goto(`${baseUrl}/admin/deploy.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.waitForSelector('#deploy-btn:not([disabled])', { timeout: 8000 });
    const shown = await page.$$eval('#deploy-options .deploy-option:not(.hidden) input', els => els.map(e => ({ name: e.name, disabled: e.disabled })));
    interact('Deploy options — only this env\'s options are shown, enabled',
      JSON.stringify(shown.map(o => o.name)) === JSON.stringify(expectedOptions) && shown.every(o => !o.disabled), JSON.stringify(shown));
    const labelled = await page.$$eval('#deploy-options .deploy-option:not(.hidden)', els => els.every(l => l.querySelector('input') && l.textContent.trim().length > 0));
    smoke('Deploy options — every checkbox is inside its text label', labelled);
    for (const o of shown) await page.click(`#deploy-options input[name="${o.name}"]`);
    deployRequests.length = 0;
    deployReply = sse({ type: 'started', fromByte: 0, runId: '00000000-0000-4000-8000-0000000000e3' }, { type: 'done', status: 'dry_run' });
    await page.$eval('#deploy-message', el => { el.textContent = ''; });
    await page.click('#deploy-btn');
    await page.waitForFunction(() => document.getElementById('deploy-message')?.textContent.trim().length > 0, { timeout: 10000 });
    const sent = deployRequests[0] ? JSON.parse(deployRequests[0]) : {};
    const wanted = Object.fromEntries(expectedOptions.map(n => [n, true]));
    interact('Deploy options — ticked options are sent as { name: true }', JSON.stringify(sent.options) === JSON.stringify(wanted), JSON.stringify(sent));
    // #616 review: a dry run never switches the checkout, so the confirm says exactly that
    interact('Deploy options — the confirm names the options and says what a dry run does and does not change',
      /Options: .*dry run/.test(lastDialog) && /fetches the branch/.test(lastDialog) && /Nothing is switched, rebuilt or restarted/.test(lastDialog), lastDialog);
    if (!isProd) {
      // #652: with a dry run, the host scripts line says nothing is installed
      interact('Install host scripts — a dry run\'s confirm says it only reports what it would install',
        /Host scripts: the dry run only reports what it would install from \S+; nothing is installed/.test(lastDialog), lastDialog);
    }
    const after = await page.evaluate(() => ({
      message: document.getElementById('deploy-message').textContent,
      ticked:  document.querySelectorAll('#deploy-options input:checked').length,
    }));
    interact('Deploy options — a dry run is reported as one, and the options are cleared', /Dry run complete — the branch was fetched; the site, checkout/.test(after.message) && after.ticked === 0, JSON.stringify(after));

    if (!isProd) {
      // #652: Install host scripts alone — the confirm names the branch, and the request carries only the boolean
      await page.waitForSelector('#deploy-btn:not([disabled])', { timeout: 8000 });
      const branchShown = await page.$eval('#deploy-branch-select', el => el.value);
      await page.click('#deploy-options input[name="install_host_scripts"]');
      deployRequests.length = 0;
      lastDialog = '';
      deployReply = sse({ type: 'started', fromByte: 0, runId: '00000000-0000-4000-8000-0000000000e4' }, { type: 'done', status: 'ok' });
      await page.$eval('#deploy-message', el => { el.textContent = ''; });
      await page.click('#deploy-btn');
      await page.waitForFunction(() => document.getElementById('deploy-message')?.textContent.trim().length > 0, { timeout: 10000 });
      const hostSent = deployRequests[0] ? JSON.parse(deployRequests[0]) : {};
      interact('Install host scripts — the confirm names the branch and says the scripts outlive the deploy',
        lastDialog.includes(`Host scripts will be installed from ${branchShown} and keep running after a reboot until main is reinstalled`)
          && /Options: install host scripts\./.test(lastDialog), lastDialog);
      interact('Install host scripts — the request carries only the branch and { install_host_scripts: true }',
        JSON.stringify(hostSent) === JSON.stringify({ branch: branchShown, options: { install_host_scripts: true } }), JSON.stringify(hostSent));

      // #742: skipping tests is said in the confirm
      await page.waitForSelector('#deploy-btn:not([disabled])', { timeout: 8000 });
      await page.click('#deploy-options input[name="skip_browser"]');
      deployRequests.length = 0;
      await page.$eval('#deploy-message', el => { el.textContent = ''; });
      await page.click('#deploy-btn');
      await page.waitForFunction(() => document.getElementById('deploy-message')?.textContent.trim().length > 0, { timeout: 10000 });
      interact('Skip browser tests — the confirm says what it means, and only that option is sent',
        /Options: skip browser tests\./.test(lastDialog) && /later failed deploy will not roll back to it/.test(lastDialog)
          && JSON.stringify(JSON.parse(deployRequests[0]).options) === JSON.stringify({ skip_browser: true }), JSON.stringify({ lastDialog, sent: deployRequests[0] }));

      // A #616 daemon (no options= line) knows only the first three: newer toggles are greyed out, with why
      statusReply = { ...realStatus, can_deploy: true, options_supported: true, options_reason: 'ok', daemon_options: ['seed', 'dry_run', 'skip_regression'] };
      await page.goto(`${baseUrl}/admin/deploy.html`, { waitUntil: 'networkidle0', timeout: 20000 });
      await page.waitForSelector('#deploy-btn:not([disabled])', { timeout: 8000 });
      const legacy = await page.evaluate(() => ({
        host:   document.querySelector('#deploy-options input[name="install_host_scripts"]').disabled,
        others: ['seed', 'dry_run', 'skip_regression'].every(n => !document.querySelector(`#deploy-options input[name="${n}"]`).disabled),
        hint:   document.getElementById('deploy-options-hint').textContent,
      }));
      interact('Install host scripts — an older daemon greys out only the newer toggles, and says why',
        legacy.host && legacy.others && /too old for: skip backend tests, skip browser tests, install host scripts/.test(legacy.hint), JSON.stringify(legacy));
    }

    // #652: the host scripts install record — a warning while it isn't main
    statusReply = { ...realStatus, can_deploy: true, host_scripts: { installer: 'claude-session', branch: 'feature/x', commit: 'a'.repeat(40), installed_at: '2026-12-24T10:00:00Z', released: false } };
    await page.goto(`${baseUrl}/admin/deploy.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.waitForSelector('#deploy-btn:not([disabled])', { timeout: 8000 });
    const unreleased = await page.$eval('#host-scripts-status', el => ({ text: el.textContent, hidden: el.classList.contains('hidden'), warn: el.classList.contains('host-scripts-unreleased') }));
    interact('Host scripts — installed from a feature branch: shown with a warning until main is reinstalled',
      !unreleased.hidden && unreleased.warn && unreleased.text.startsWith('Host scripts: installed from feature/x @ aaaaaaa') && /until main is reinstalled/.test(unreleased.text),
      JSON.stringify(unreleased));
    statusReply = { ...realStatus, can_deploy: true, host_scripts: { installer: 'claude-session', branch: 'main', commit: 'b'.repeat(40), installed_at: '2026-12-24T10:00:00Z', released: true } };
    await page.goto(`${baseUrl}/admin/deploy.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.waitForSelector('#deploy-btn:not([disabled])', { timeout: 8000 });
    const released = await page.$eval('#host-scripts-status', el => ({ text: el.textContent, hidden: el.classList.contains('hidden'), warn: el.classList.contains('host-scripts-unreleased') }));
    interact('Host scripts — installed from main: shown, no warning',
      !released.hidden && !released.warn && released.text === 'Host scripts: installed from main @ bbbbbbb', JSON.stringify(released));
    // #652 review: an install that stopped part-way is a warning even from main
    statusReply = { ...realStatus, can_deploy: true, host_scripts: { installer: 'claude-session', branch: 'main', commit: 'c'.repeat(40), installed_at: '2026-12-24T10:00:00Z', state: 'partial', released: false } };
    await page.goto(`${baseUrl}/admin/deploy.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.waitForSelector('#deploy-btn:not([disabled])', { timeout: 8000 });
    const partial = await page.$eval('#host-scripts-status', el => ({ text: el.textContent, warn: el.classList.contains('host-scripts-unreleased') }));
    interact('Host scripts — partly installed (state=partial): a warning even from main',
      partial.warn && partial.text.startsWith('Host scripts: partly installed from main @ ccccccc') && /stopped part-way/.test(partial.text), JSON.stringify(partial));

    // A daemon whose heartbeat stopped (or an older one): shown but disabled, with why; Deploy sends no options
    statusReply = { ...realStatus, can_deploy: true, options_supported: false, options_reason: 'stale' };
    await page.goto(`${baseUrl}/admin/deploy.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.waitForSelector('#deploy-btn:not([disabled])', { timeout: 8000 });
    const old = await page.evaluate(() => ({
      disabled: [...document.querySelectorAll('#deploy-options .deploy-option:not(.hidden) input')].every(i => i.disabled),
      hint:     document.getElementById('deploy-options-hint').textContent,
    }));
    deployRequests.length = 0;
    deployReply = sse({ type: 'done', status: 'ok' });
    await page.click('#deploy-btn');
    await page.waitForFunction(() => document.getElementById('deploy-message')?.textContent.includes('Deploy'), { timeout: 10000 });
    const plain = deployRequests[0] ? JSON.parse(deployRequests[0] || '{}') : {};
    interact('Deploy options — with a stale or older daemon they are disabled, say why, and none are sent',
      old.disabled && /not checked in for over a minute/.test(old.hint) && !('options' in plain), JSON.stringify({ old, plain }));
  } catch (e) {
    interact('Deploy options — shown, sent and cleared correctly', false, e.message);
  } finally {
    statusReply = null;
    deployReply = sse({ type: 'done' });
  }

  try {
    // The real GET /api/dev/seed decides whether the section exists: 404 on prod
    seedStatusReply = null;
    await page.goto(`${baseUrl}/admin/deploy.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    const realSeed = await page.evaluate(async (token) => (await fetch('/api/dev/seed', { headers: { Authorization: `Bearer ${token}` } })).status, testToken);
    const hidden = await page.$eval('#sample-data-section', el => el.classList.contains('hidden'));
    if (realStatus?.env === 'prod') {
      interact('Sample data (prod) — routes are 404 and the section is hidden', realSeed === 404 && hidden, JSON.stringify({ realSeed, hidden }));
    } else {
      interact('Sample data (dev) — the section is shown', realSeed === 200 && !hidden, JSON.stringify({ realSeed, hidden }));

      seedStatusReply = {
        env: 'dev',
        sample: { blog: 18, travel: 8, other_posts: 0, tasks: 14, notes: 6, tags: 4, trips: 2, trip_bookings: 11, total: 48 },
        older_copies: { blog: 2, travel: 0, task: 0, note: 0, total: 2 },
      };
      await page.goto(`${baseUrl}/admin/deploy.html`, { waitUntil: 'networkidle0', timeout: 20000 });
      await page.waitForSelector('#sample-data-section:not(.hidden)', { timeout: 8000 });
      const counts = await page.$eval('#sample-data-counts', el => el.textContent);
      interact('Sample data — shows what is there now', counts.includes('18 posts, 8 travel memories, 14 tasks, 6 notes and 2 trips with 11 bookings'), counts);

      const readMessage = async () => {
        await page.waitForFunction(() => /^(Added|Removed|Could not)/.test(document.getElementById('sample-data-message')?.textContent || ''), { timeout: 8000 });
        return page.$eval('#sample-data-message', el => el.textContent);
      };
      seedRequests.length = 0;
      seedReply = { status: 200, contentType: 'application/json', body: JSON.stringify({ added: 3, skipped: 43, failed: 0, check: 'ok', problems: [], items: [] }) };
      await page.click('#sample-add-btn');
      let msg = await readMessage();
      interact('Sample data — Add sends POST and says what it did', seedRequests[0]?.method === 'POST' && msg === 'Added 3, 43 already there.', JSON.stringify({ msg, seedRequests }));

      await page.$eval('#sample-data-message', el => { el.textContent = ''; });
      seedRequests.length = 0;
      seedReply = { status: 200, contentType: 'application/json', body: JSON.stringify({ removed: { blog: 18, travel: 8, other_posts: 0, tasks: 14, notes: 6, tags: 4, trips: 2, trip_bookings: 11, total: 48 } }) };
      await page.click('#sample-remove-btn');
      msg = await readMessage();
      interact('Sample data — Remove confirms with the counts first', lastDialog.startsWith('Remove 18 posts, 8 travel memories, 14 tasks, 6 notes and 2 trips with 11 bookings?'), lastDialog);
      interact('Sample data — Remove sends DELETE and says what went', seedRequests[0]?.method === 'DELETE' && seedRequests[0]?.path === '/api/dev/seed' && msg.startsWith('Removed 18 posts') && msg.includes('4 unused sample tags'), JSON.stringify({ msg, seedRequests }));

      const ID1 = '11111111-2222-4333-8444-555555555555';
      const ID2 = '11111111-2222-4333-8444-666666666666';
      olderListReply = { items: [
        { type: 'blog', id: ID1, title: '<img src=x onerror="window.e2eXss=1">Old copy', slug: 'old-copy-1' },
        { type: 'blog', id: ID2, title: 'Old copy', slug: 'old-copy-2' },
      ], counts: { blog: 2, travel: 0, task: 0, note: 0, total: 2 } };
      const olderShown = await page.$eval('#sample-older', el => !el.classList.contains('hidden'));
      await page.click('#sample-older-show-btn');
      await page.waitForSelector('#sample-older-list:not(.hidden) li', { timeout: 8000 });
      const listed = await page.evaluate(() => ({
        items: [...document.querySelectorAll('#sample-older-list li')].map(li => li.textContent),
        imgs:  document.querySelectorAll('#sample-older-list img').length,
        xss:   Boolean(window.e2eXss),
      }));
      interact('Sample data — older copies are listed as text before removing', olderShown && listed.items.length === 2 && listed.imgs === 0 && !listed.xss
        && listed.items[0].includes('<img'), JSON.stringify(listed));
      await page.$eval('#sample-data-message', el => { el.textContent = ''; });
      seedRequests.length = 0;
      seedReply = { status: 200, contentType: 'application/json', body: JSON.stringify({ removed: { blog: 2, travel: 0, task: 0, note: 0, total: 2 }, ignored: 0 }) };
      await page.click('#sample-older-remove-btn');
      msg = await readMessage();
      const body = seedRequests[0] ? JSON.parse(seedRequests[0].body) : {};
      interact('Sample data — removing older copies sends exactly the listed ids',
        seedRequests[0]?.method === 'DELETE' && seedRequests[0]?.path === '/api/dev/seed/older-copies'
          && JSON.stringify(body.items) === JSON.stringify([{ type: 'blog', id: ID1 }, { type: 'blog', id: ID2 }])
          && msg === 'Removed 2 older copies.', JSON.stringify({ msg, body }));
    }
  } catch (e) {
    interact('Sample data — section works', false, e.message);
  } finally {
    seedStatusReply = null;
    olderListReply = null;
  }

  // ── I5g: deploy refused while the deploy daemon is down (#606) ─────────────
  // The real status first: a deploy's own E2E runs while the daemon is up (its
  // heartbeat keeps beating during a deploy), so a red line here names the cause
  // of any I5 deploy checks that timed out. Then a stubbed stopped daemon.
  console.log('\n🛑 I5g — deploy refused while the daemon is down (status intercepted)');
  try {
    await page.goto(`${baseUrl}/admin/deploy.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    const live = await page.evaluate(async (token) => {
      const r = await fetch('/api/deploy/status', { headers: { Authorization: `Bearer ${token}` } });
      return r.json();
    }, testToken);
    interact('Deploy daemon — the backend reports it running on this host', live.daemon?.running === true, JSON.stringify(live.daemon));

    const daemonMsg = 'Deploy daemon not running: nothing would process this deploy';
    statusReply = { ...live, can_deploy: true, daemon: { running: false, heartbeat_age_seconds: 360, reason: 'not-running' } };
    await page.goto(`${baseUrl}/admin/deploy.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.waitForFunction(
      (m) => document.getElementById('deploy-daemon-warning')?.textContent.includes(m), { timeout: 8000 }, daemonMsg);
    const down = await page.evaluate(() => ({
      disabled: document.getElementById('deploy-btn').disabled,
      shown: !document.getElementById('deploy-daemon-warning').classList.contains('hidden'),
    }));
    interact('Deploy daemon down — Deploy is disabled and the page says why', down.disabled && down.shown, JSON.stringify(down));

    // No heartbeat file: warn, but Deploy stays enabled (the daemon may be running but unable to write it)
    statusReply = { ...live, can_deploy: true, daemon: { running: false, heartbeat_age_seconds: null, reason: 'no-heartbeat' } };
    await page.goto(`${baseUrl}/admin/deploy.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.waitForFunction(
      () => document.getElementById('deploy-daemon-warning')?.textContent.includes('no heartbeat file'), { timeout: 8000 });
    const noHb = await page.evaluate(() => ({
      disabled: document.getElementById('deploy-btn').disabled,
      shown: !document.getElementById('deploy-daemon-warning').classList.contains('hidden'),
    }));
    interact('Deploy daemon with no heartbeat file — warning shown, Deploy still enabled', !noHb.disabled && noHb.shown, JSON.stringify(noHb));

    statusReply = { ...live, can_deploy: true, daemon: { running: true, heartbeat_age_seconds: 3, reason: 'ok' } };
    await page.goto(`${baseUrl}/admin/deploy.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.waitForSelector('#deploy-btn:not([disabled])', { timeout: 8000 });
    const hidden = await page.$eval('#deploy-daemon-warning', el => el.classList.contains('hidden'));
    interact('Deploy daemon running — Deploy is enabled and no warning shows', hidden, `warning hidden: ${hidden}`);
  } catch (e) {
    interact('Deploy daemon — refusal shown on the page', false, e.message);
  } finally {
    statusReply = null;
  }

  // ── I5h: scheduled jobs and storage panels, dashboard warning (#606, #534) ─
  // Both routes are read-only; the stubs pin every state the page must show.
  console.log('\n🩺 I5h — scheduled jobs and storage (status intercepted)');
  const jobRow = (id, label, state, reason, details = {}, lastRunAt = null) => ({ id, label, state, reason, lastRunAt, details });
  const jobsView = (env, jobs) => ({ env, generatedAt: new Date().toISOString(), anyFailed: jobs.some(j => j.state === 'fail'), jobs });
  const storageView = {
    env: 'dev', generatedAt: new Date().toISOString(), cached: false, errors: [],
    disk: { totalBytes: 2e12, usedBytes: 8e11, freeBytes: 1.2e12, usedPercent: 40 },
    database: { name: 'portfolio_dev', bytes: 48e6 }, uploads: { bytes: 1.4e9, files: 3120, skipped: 0 },
    backups: { bytes: 9.6e9, files: 21, latestAt: new Date().toISOString(), diskFreeBytes: 1.2e12, ageSeconds: 3600 },
  };
  try {
    // Real data first: the routes answer and the panels fill, with no console errors
    await page.goto(`${baseUrl}/admin/stats.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.waitForSelector('#jobs-table tr[data-job="backup"]', { timeout: 10000 });
    await page.waitForSelector('#storage-disk', { timeout: 10000 });
    await page.waitForSelector('#system-memory meter', { timeout: 10000 });
    const realSystem = await page.$eval('#system-cpu', n => n.textContent);
    interact('Server card (real) — CPU, memory meter and the rest fill from /api/stats/system', /cores/.test(realSystem), realSystem);
    const realRows = await page.$$eval('#jobs-table tr[data-job]', rows => rows.map(r => r.dataset.job));
    interact('Scheduled jobs (real) — every job has a row', ['backup', 'ai-drafts', 'routines', 'trips-mail', 'tls-cert', 'deploy-daemon', 'containers', 'ai-lab', 'log-rotate', 'security', 'settings'].every(id => realRows.includes(id)), JSON.stringify(realRows));
    const realSecurity = await page.$eval('#jobs-table tr[data-job="security"]', tr => tr.textContent).catch(() => '');
    interact('Security row (real, #684) — shows the 24-hour counts', /Last 24 h: \d+ failed, \d+ blocked, \d+ rate limited/.test(realSecurity), realSecurity);

    statsJobsReply = jobsView('dev', [
      jobRow('backup', 'Prod backup', 'fail', 'failed', { failedParts: 'db', note: 'Covers prod only' }, new Date().toISOString()),
      jobRow('ai-drafts', 'AI blog drafts', 'off', 'off'),
      jobRow('routines', 'Workspace routines', 'ok', 'ok', { time: '00:05', source: 'default', created: 2, checked: 5 }, new Date().toISOString()),
      jobRow('trips-mail', 'Trips mail', 'fail', 'stale-mail', { checked: 3, imported: 1, rejected: 1, unreadable: 0, duplicate: 1 }, new Date().toISOString()),
      jobRow('tls-cert', '<img src=x onerror=alert(1)>', 'ok', 'ok', { daysLeft: 74 }),
      jobRow('deploy-daemon', 'Deploy daemon', 'ok', 'ok', { heartbeatAgeSeconds: 8, queued: 0, oldestQueuedSeconds: null }),
      jobRow('containers', 'Containers', 'fail', 'containers-down', { total: 7, running: 6, problems: 'ollama:exited' }, new Date().toISOString()),
      jobRow('ai-lab', 'AI Lab daemon', 'ok', 'ok', { heartbeatAgeSeconds: 12, sessionRunning: false, windows: 0 }),
      jobRow('log-rotate', 'Log rotation', 'ok', 'ok', {}, new Date().toISOString()),
      jobRow('security', 'Security (login alerts)', 'fail', 'alert-failed', { failed24h: 4, blocked24h: 2, rateLimited24h: 1,
        lastAction: 'auth.login_failed', lastReason: 'invalid_token', lastMethod: 'email_magic_link', channel: 'webhook', emailFallback: true,
        webhookError: 'timeout', lastSendResult: 'failed', lastSendChannel: null, lastSendAt: new Date().toISOString() }, new Date().toISOString()),
      jobRow('settings', 'Settings (env vars)', 'fail', 'partial', { missing: [], partial: ['OUTLOOK_REFRESH_TOKEN'], optionalUnset: ['GITHUB_TOKEN'], email: 'smtp', serviceSecretReused: false }),
      jobRow('dev-cert', 'Dev certificate renewal', 'unknown', 'missing'),
    ]);
    statsStorageReply = storageView;
    await page.goto(`${baseUrl}/admin/stats.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.waitForSelector('#jobs-table tr[data-job="backup"]', { timeout: 10000 });
    const rows = await page.$$eval('#jobs-table tr[data-job]', trs => Object.fromEntries(trs.map(tr => [tr.dataset.job, {
      badge: tr.querySelector('[class*="job-state-"]')?.textContent.trim(),
      cls: tr.querySelector('[class*="job-state-"]')?.className,
      text: tr.textContent,
    }])));
    interact('Scheduled jobs — a failed backup shows Failed, which parts and Covers prod only',
      rows.backup?.badge === 'Failed' && /job-state-fail/.test(rows.backup.cls) && /db/.test(rows.backup.text) && /Covers prod only/.test(rows.backup.text), JSON.stringify(rows.backup));
    interact('Scheduled jobs — a missing status shows No information, never OK',
      rows['dev-cert']?.badge === 'No information' && /No status file yet/.test(rows['dev-cert'].text), JSON.stringify(rows['dev-cert']));
    interact('Scheduled jobs — a container down shows Failed with which one and the count',
      rows.containers?.badge === 'Failed' && /6 of 7 running and healthy/.test(rows.containers.text) && /ollama:exited/.test(rows.containers.text), JSON.stringify(rows.containers));
    interact('Scheduled jobs — AI Lab daemon OK, Claude stopped',
      rows['ai-lab']?.badge === 'OK' && /Checked in 12 s ago/.test(rows['ai-lab'].text) && /Claude stopped/.test(rows['ai-lab'].text), JSON.stringify(rows['ai-lab']));
    interact('Scheduled jobs — Settings names the unset vars (names only) and the email route',
      rows.settings?.badge === 'Failed' && /not set: OUTLOOK_REFRESH_TOKEN/.test(rows.settings.text) && /email via SMTP/.test(rows.settings.text)
        && /optional, not set: GITHUB_TOKEN/.test(rows.settings.text), JSON.stringify(rows.settings));
    interact('Scheduled jobs — AI drafts switched off shows Off', rows['ai-drafts']?.badge === 'Off', JSON.stringify(rows['ai-drafts']));
    interact('Security row (#684) — alerts failing shows Failed (red) with the counts, last attempt and the webhook error',
      rows.security?.badge === 'Failed' && /job-state-fail/.test(rows.security.cls) && /could not be sent/.test(rows.security.text)
        && /Last 24 h: 4 failed, 2 blocked, 1 rate limited/.test(rows.security.text) && /failed login \(invalid_token\)/.test(rows.security.text)
        && /webhook error: timeout/.test(rows.security.text), JSON.stringify(rows.security));
    interact('Scheduled jobs — Workspace routines shows OK, what the last run did and its time (#552)',
      rows.routines?.badge === 'OK' && /2 tasks created/.test(rows.routines.text) && /5 active routines checked/.test(rows.routines.text)
        && /Daily at 00:05 UK/.test(rows.routines.text), JSON.stringify(rows.routines));
    interact('Scheduled jobs — Trips mail stale shows Failed, over 20 minutes, with its counts (#731)',
      rows['trips-mail']?.badge === 'Failed' && /Last run over 20 minutes ago/.test(rows['trips-mail'].text)
        && /3 new: 1 imported, 0 unreadable, 1 duplicate, 1 rejected/.test(rows['trips-mail'].text), JSON.stringify(rows['trips-mail']));
    const imgs = await page.$$eval('#jobs-card img', els => els.length);
    smoke('Scheduled jobs — a hostile label renders as text (no <img> in the card)', imgs === 0 && /<img src=x/.test(rows['tls-cert']?.text || ''));
    const storage = await page.evaluate(() => ({
      meter: !!document.querySelector('#storage-disk meter'),
      disk: document.getElementById('storage-disk')?.textContent || '',
      db: document.getElementById('storage-database')?.textContent || '',
      uploads: document.getElementById('storage-uploads')?.textContent || '',
      backups: document.getElementById('storage-backups')?.textContent || '',
    }));
    interact('Storage — disk meter, database, uploads and backups shown in readable units',
      storage.meter && /40% used/.test(storage.disk) && /portfolio_dev/.test(storage.db) && /48\.0 MB/.test(storage.db)
        && /1\.4 GB/.test(storage.uploads) && /3,120 files/.test(storage.uploads) && /9\.6 GB/.test(storage.backups), JSON.stringify(storage));

    // Dashboard warning: shown with the failed label, linking to the Stats page
    await page.goto(`${baseUrl}/admin/index.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.waitForFunction(() => { const a = document.getElementById('server-status-alert'); return a && !a.hidden; }, { timeout: 8000 });
    const alertInfo = await page.$eval('#server-status-alert', a => ({ text: a.textContent, href: a.querySelector('a')?.getAttribute('href') }));
    interact('Dashboard — a failed job shows "Something needs attention" with its name and a link to Stats',
      /Something needs attention: Prod backup/.test(alertInfo.text) && alertInfo.href === '/admin/stats.html', JSON.stringify(alertInfo));

    // A server alert warns on its own, with every job fine
    statsJobsReply = jobsView('dev', [jobRow('deploy-daemon', 'Deploy daemon', 'ok', 'ok', { heartbeatAgeSeconds: 2, queued: 0, oldestQueuedSeconds: null })]);
    statsSystemReply = { generatedAt: new Date().toISOString(), cpu: { cores: 4, usedPercent: 97 }, load: { one: 9, five: 8.4, fifteen: 6, perCore: 2.1 },
      memory: { totalBytes: 32e9, availableBytes: 1e9, usedBytes: 31e9, usedPercent: 97 }, swap: { totalBytes: 8e9, usedBytes: 0, usedPercent: 0 },
      uptime: { seconds: 3600, bootedAt: new Date(Date.now() - 3600e3).toISOString(), recentBoot: true }, alerts: ['memory', 'load'], errors: [] };
    await page.goto(`${baseUrl}/admin/index.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.waitForFunction(() => { const a = document.getElementById('server-status-alert'); return a && !a.hidden; }, { timeout: 8000 });
    const sysAlert = await page.$eval('#server-status-alert', a => a.textContent);
    interact('Dashboard — a server alert (memory, load) warns even when every job is fine',
      /Something needs attention: Server memory, Server load/.test(sysAlert), sysAlert);
    statsSystemReply = { ...statsSystemReply, alerts: [] };

    statsJobsReply = jobsView('dev', [
      jobRow('backup', 'Prod backup', 'unknown', 'missing'),
      jobRow('ai-drafts', 'AI blog drafts', 'off', 'off'),
      jobRow('deploy-daemon', 'Deploy daemon', 'ok', 'ok', { heartbeatAgeSeconds: 2, queued: 0, oldestQueuedSeconds: null }),
    ]);
    await page.goto(`${baseUrl}/admin/index.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    const hiddenOk = await page.$eval('#server-status-alert', a => a.hidden);
    interact('Dashboard — no warning when nothing failed (unknown and off do not count)', hiddenOk, `hidden: ${hiddenOk}`);
  } catch (e) {
    interact('Scheduled jobs and storage — panels and dashboard warning', false, e.message);
  } finally {
    statsJobsReply = null;
    statsStorageReply = null;
    statsSystemReply = null;
  }

  // ── I5i: nightly AI drafts switch and time (#605) ─────────────────────────
  // The real GET is read-only; every PUT is answered by the interceptor above,
  // so nothing about the dev site's nightly drafts changes and nothing is generated.
  console.log('\n🌙 I5i — nightly AI drafts card (saves intercepted)');
  const draftsCard = () => page.evaluate(() => ({
    enabled: document.getElementById('ai-drafts-enabled')?.checked,
    disabled: document.getElementById('ai-drafts-enabled')?.disabled,
    time: document.getElementById('ai-drafts-time')?.value,
    next: document.getElementById('ai-drafts-next')?.textContent || '',
    last: document.getElementById('ai-drafts-last')?.textContent || '',
    source: document.getElementById('ai-drafts-source')?.textContent || '',
    message: document.getElementById('ai-drafts-message')?.textContent || '',
    messageColor: document.getElementById('ai-drafts-message')?.style.color || '',
    imgs: document.querySelectorAll('#ai-drafts-card img').length,
    genEnabled: !document.getElementById('ai-blog-gen-btn')?.disabled,
  }));
  try {
    // Real data: the card fills from GET /api/ai-blog/schedule
    consoleErrors.length = 0;
    await page.goto(`${baseUrl}/admin/ai-blog.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.waitForFunction(() => { const c = document.getElementById('ai-drafts-enabled'); return c && !c.disabled; }, { timeout: 10000 });
    const real = await draftsCard();
    interact('AI drafts (real) — the switch and a HH:MM time load from the API', /^\d{2}:\d{2}$/.test(real.time) && /Saved here|Not saved here yet/.test(real.source), JSON.stringify(real));
    const draftsErrors = consoleErrors.filter(e => !e.includes('zlib'));
    smoke('AI Dev Blog page — no JS console errors', draftsErrors.length === 0, draftsErrors.join('; '));

    // Stubbed: on, env default, a failed last run with hostile error text
    aiDraftsReply = {
      enabled: true, time: '07:30', timezone: 'Europe/London', source: 'env',
      nextRunAt: '2027-01-15T07:30:00.000Z',
      lastRun: { result: 'failed', at: '2027-01-14T07:30:00.000Z', error: '<img src=x onerror=alert(1)>' },
    };
    await page.goto(`${baseUrl}/admin/ai-blog.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.waitForFunction(() => { const c = document.getElementById('ai-drafts-enabled'); return c && !c.disabled; }, { timeout: 10000 });
    const on = await draftsCard();
    interact('AI drafts — saved values shown: switch on, 07:30, next run in UK time',
      on.enabled === true && on.time === '07:30' && /Next run: .*07:30.*UK time/.test(on.next), JSON.stringify(on));
    interact('AI drafts — a failed last run says failed, with the reason',
      /Last run: .*failed/.test(on.last) && /<img src=x/.test(on.last), JSON.stringify(on));
    smoke('AI drafts — a hostile error renders as text (no <img> in the card)', on.imgs === 0);
    interact('AI drafts — says AI_BLOG_SCHEDULE is used until something is saved', /AI_BLOG_SCHEDULE/.test(on.source) && /Not saved here yet/.test(on.source), on.source);

    // Turn off and move the time: the PUT carries exactly { enabled, time }
    aiDraftsPutReply = { status: 200, body: { enabled: false, time: '21:15', timezone: 'Europe/London', source: 'db', nextRunAt: null,
      lastRun: { result: 'no-activity', at: '2027-01-14T07:30:00.000Z' } } };
    await page.click('#ai-drafts-enabled');
    await page.$eval('#ai-drafts-time', (el) => { el.value = '21:15'; });
    await page.click('#ai-drafts-save-btn');
    await waitForText(page, '#ai-drafts-message', 'Saved');
    const put = aiDraftsRequests.at(-1);
    let putBody = null;
    try { putBody = JSON.parse(put?.body || 'null'); } catch { /* reported below */ }
    interact('AI drafts — Save sends PUT { enabled: false, time: "21:15" } (intercepted, not sent)',
      put?.method === 'PUT' && putBody?.enabled === false && putBody?.time === '21:15' && Object.keys(putBody).length === 2, JSON.stringify(put));
    const off = await draftsCard();
    interact('AI drafts — switched off: says so, no next run, last run skipped for no activity',
      off.enabled === false && /Switched off/.test(off.next) && /skipped, no git or PR activity/.test(off.last) && /Saved here/.test(off.source), JSON.stringify(off));
    interact('AI drafts — Generate with AI still available when nightly drafts are off', off.genEnabled === true, JSON.stringify(off));

    // A rejected save shows the server's reason in red
    aiDraftsPutReply = { status: 400, body: { error: 'time: Must be a 24-hour time like 23:59' } };
    await page.click('#ai-drafts-save-btn');
    await waitForText(page, '#ai-drafts-message', '24-hour time');
    const bad = await draftsCard();
    interact('AI drafts — a 400 shows the reason as an error', /error/.test(bad.messageColor), JSON.stringify(bad));
  } catch (e) {
    interact('AI drafts — nightly drafts card', false, e.message);
  } finally {
    aiDraftsReply = null;
    aiDraftsPutReply = null;
  }

  // ── I5k: Draft now button (#696) ─────────────────────────────────────────
  // Draft now with a login is ALWAYS answered by the interceptor (see above):
  // the E2E runs on every dev deploy and must never call the AI model or pile
  // up real drafts. The route itself (saved / skipped / failed / 409 / 401 /
  // audit) is covered by tests/routes/ai-blog-draft-now.test.js. One real
  // request is sent: without a login, which the server must refuse (401).
  console.log('\n▶️  I5k — Draft now button (runs intercepted)');
  const runCard = () => page.evaluate(() => ({
    btnText: document.getElementById('ai-drafts-run-btn')?.textContent || '',
    btnDisabled: document.getElementById('ai-drafts-run-btn')?.disabled,
    note: document.getElementById('ai-drafts-run-note')?.textContent || '',
    result: document.getElementById('ai-drafts-run-result')?.textContent || '',
    resultColor: document.getElementById('ai-drafts-run-result')?.style.color || '',
    editBtn: !!document.getElementById('ai-drafts-run-edit'),
    imgs: document.querySelectorAll('#ai-drafts-card img').length,
  }));
  const STARTED = '2027-01-14T10:00:00.000Z';
  const viewWith = (running, lastRun) => ({
    enabled: false, time: '23:59', timezone: 'Europe/London', source: 'db', nextRunAt: null, lastRun, running,
  });
  try {
    await page.goto(`${baseUrl}/admin/ai-blog.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.waitForFunction(() => { const b = document.getElementById('ai-drafts-run-btn'); return b && !b.disabled; }, { timeout: 10000 });
    const idle = await runCard();
    interact('Draft now — the button is on the Nightly AI drafts card and enabled', idle.btnText === 'Draft now' && idle.btnDisabled === false, JSON.stringify(idle));
    interact('Draft now — says it runs even when off and covers the whole day',
      /even when it is switched off/.test(idle.note) && /covers the whole of today/.test(idle.note), idle.note);

    // The real route without a login: refused, nothing started
    const unauthStatus = await page.evaluate(async () => (await fetch('/api/ai-blog/schedule/run-now', { method: 'POST' })).status);
    smoke('Draft now (real) — POST /api/ai-blog/schedule/run-now without a login is 401', unauthStatus === 401, `status ${unauthStatus}`);

    // A run already in progress: 409, the reason is shown, the button comes back
    aiDraftsRunReply = null;
    const sentBefore = aiDraftsRunRequests.length;
    await page.click('#ai-drafts-run-btn');
    await waitForText(page, '#ai-drafts-run-result', 'already in progress');
    const busy = await runCard();
    interact('Draft now — a 409 says a run is already in progress (intercepted, not sent)',
      aiDraftsRunRequests.length === sentBefore + 1 && aiDraftsRunRequests.at(-1).method === 'POST' && busy.btnDisabled === false, JSON.stringify(busy));

    // Started (202): the card polls GET /schedule; running, then a saved draft
    let polls = 0;
    aiDraftsReply = () => (++polls === 1 ? viewWith(true, null)
      : viewWith(false, { result: 'saved', at: STARTED, draftId: 900003 }));
    aiDraftsRunReply = { status: 202, body: { started: true, startedAt: STARTED, ...viewWith(true, null) } };
    await page.click('#ai-drafts-run-btn');
    await waitForText(page, '#ai-drafts-run-result', 'Drafting');
    const working = await runCard();
    interact('Draft now — shows it is working and disables the button while it runs', working.btnDisabled === true && /Drafting/.test(working.btnText), JSON.stringify(working));
    await waitForText(page, '#ai-drafts-run-result', 'Draft saved', 20000);
    const saved = await runCard();
    interact('Draft now — a saved run says "Draft saved" with an Edit draft button', saved.editBtn && saved.btnDisabled === false, JSON.stringify(saved));

    // A failed run shows the reason, as text
    polls = 0;
    aiDraftsReply = () => (++polls === 1 ? viewWith(true, null)
      : viewWith(false, { result: 'failed', at: STARTED, error: '<img src=x onerror=alert(1)> No AI provider available' }));
    await page.click('#ai-drafts-run-btn');
    await waitForText(page, '#ai-drafts-run-result', 'Failed', 20000);
    const failed = await runCard();
    interact('Draft now — a failed run shows the reason in red', /No AI provider available/.test(failed.result) && /error/.test(failed.resultColor), JSON.stringify(failed));
    smoke('Draft now — a hostile error renders as text (no <img> in the card)', failed.imgs === 0 && /<img src=x/.test(failed.result), JSON.stringify(failed));
  } catch (e) {
    interact('Draft now — button', false, e.message);
  } finally {
    aiDraftsReply = null;
    aiDraftsRunReply = null;
  }

  // ── I5l: Generate with AI starts a job and polls (#703) ──────────────────
  // Generate with a login is ALWAYS answered by the interceptor (see above):
  // the E2E runs on every dev deploy and must never call the AI model. The
  // route itself (202 / running / done / failed / 409 / 401 / 404 / expiry)
  // is covered by tests/routes/ai-blog-generate.test.js. One real request is
  // sent: without a login, which the server must refuse (401).
  console.log('\n✨ I5l — Generate with AI (start and poll intercepted)');
  const genState = () => page.evaluate(() => ({
    btnText: document.getElementById('ai-blog-gen-btn')?.textContent || '',
    btnDisabled: document.getElementById('ai-blog-gen-btn')?.disabled,
    message: document.getElementById('ai-blog-gen-message')?.textContent || '',
    messageColor: document.getElementById('ai-blog-gen-message')?.style.color || '',
    title: document.getElementById('ai-blog-title')?.value || '',
    body: document.getElementById('ai-blog-body')?.value || '',
  }));
  try {
    await page.goto(`${baseUrl}/admin/ai-blog.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.waitForFunction(() => { const b = document.getElementById('ai-blog-gen-btn'); return b && !b.disabled; }, { timeout: 10000 });

    // The real route without a login: refused, nothing generated
    const unauthStatus = await page.evaluate(async () => (await fetch('/api/ai-blog/generate', { method: 'POST' })).status);
    smoke('Generate with AI (real) — POST /api/ai-blog/generate without a login is 401', unauthStatus === 401, `status ${unauthStatus}`);

    // Started (202): working state, then the poll says done and the form fills
    let genPolls = 0;
    aiGenStartReply = { status: 202, body: { jobId: 'e2e-gen-0001', status: 'running' } };
    aiGenPollReply = () => (++genPolls === 1 ? { status: 'running', startedAt: '2027-01-14T10:00:00.000Z' }
      : { status: 'done', title: 'Day 3 — E2E generated', body_markdown: '_E2E generated body._', dayNumber: 3, provider: 'ollama' });
    await page.$eval('#ai-blog-gen-context', (el) => { el.value = 'e2e context'; });
    const sentBefore = aiGenRequests.length;
    await page.click('#ai-blog-gen-btn');
    await waitForText(page, '#ai-blog-gen-message', 'Generating');
    const working = await genState();
    interact('Generate with AI — shows it is working and disables the button while it runs',
      working.btnDisabled === true && /Generating/.test(working.btnText), JSON.stringify(working));
    let sent = null;
    try { sent = JSON.parse(aiGenRequests.at(-1)?.body || 'null'); } catch { /* reported below */ }
    interact('Generate with AI — sends POST { context } (intercepted, not sent)',
      aiGenRequests.length === sentBefore + 1 && aiGenRequests.at(-1).method === 'POST' && sent?.context === 'e2e context', JSON.stringify(aiGenRequests.at(-1)));
    await waitForText(page, '#ai-blog-gen-message', 'Draft generated', 20000);
    const filled = await genState();
    interact('Generate with AI — when the poll says done, the title and body fill and the button comes back',
      filled.title === 'Day 3 — E2E generated' && filled.body === '_E2E generated body._' && filled.btnDisabled === false && filled.btnText === 'Generate with AI' && genPolls >= 2,
      JSON.stringify({ ...filled, genPolls }));

    // Failed: the reason is shown in red
    genPolls = 0;
    aiGenPollReply = () => (++genPolls === 1 ? { status: 'running' }
      : { status: 'failed', reason: 'AI generation failed — upstream API error.', code: 502 });
    await page.click('#ai-blog-gen-btn');
    await waitForText(page, '#ai-blog-gen-message', 'upstream API error', 20000);
    const failed = await genState();
    interact('Generate with AI — a failed job shows the reason in red', /error/.test(failed.messageColor) && failed.btnDisabled === false, JSON.stringify(failed));
  } catch (e) {
    interact('Generate with AI — start and poll', false, e.message);
  } finally {
    aiGenStartReply = null;
    aiGenPollReply = null;
  }

  // ── I5j: AI Dev Blog list shows a text preview per post (#682) ─────────────
  // The list is stubbed: a draft with a Markdown excerpt, and one whose excerpt
  // is hostile HTML, which must render as text.
  console.log('\n📝 I5j — AI Dev Blog list previews (list stubbed)');
  try {
    aiBlogAllReply = [{
      id: 900001, title: 'E2E preview draft', slug: 'e2e-preview-draft', post_date: '2027-01-14',
      published_at: null, created_at: '2027-01-14T23:59:00.000Z',
      excerpt: '_We fixed the **deploy** page._\n\n## What we worked on\n\n- Read [the logs](https://example.com/x)\n',
    }, {
      id: 900002, title: 'E2E hostile excerpt', slug: 'e2e-hostile-excerpt', post_date: '2027-01-13',
      published_at: '2027-01-13T23:59:00.000Z', created_at: '2027-01-13T23:59:00.000Z',
      excerpt: '<img src=x onerror=alert(1)> and <script>window.__e2eXss = 1</script>',
    }];
    await page.goto(`${baseUrl}/admin/ai-blog.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.waitForFunction(() => document.querySelectorAll('#ai-blog-admin-list .ai-blog-preview').length >= 2, { timeout: 10000 });
    const rows = await page.evaluate(() => ({
      previews: [...document.querySelectorAll('#ai-blog-admin-list .saved-memory-row')].map((row) => ({
        title: row.querySelector('strong')?.textContent || '',
        preview: row.querySelector('.ai-blog-preview')?.textContent || '',
        lines: (() => {
          const p = row.querySelector('.ai-blog-preview');
          if (!p) return 0;
          return Math.round(p.getBoundingClientRect().height / parseFloat(getComputedStyle(p).lineHeight || '16'));
        })(),
      })),
      imgs: document.querySelectorAll('#ai-blog-admin-list img').length,
      scripts: document.querySelectorAll('#ai-blog-admin-list script').length,
      xss: window.__e2eXss === 1,
    }));
    const [draftRow, hostileRow] = rows.previews;
    interact('AI Dev Blog list — a draft shows a plain-text preview under its title',
      draftRow?.title === 'E2E preview draft' && draftRow.preview === 'We fixed the deploy page. Read the logs', JSON.stringify(draftRow));
    interact('AI Dev Blog list — the preview is at most two lines', rows.previews.every((r) => r.lines <= 2), JSON.stringify(rows.previews));
    smoke('AI Dev Blog list — a hostile excerpt renders as text (no <img>/<script> added, nothing ran)',
      rows.imgs === 0 && rows.scripts === 0 && !rows.xss && /<img src=x onerror=alert\(1\)>/.test(hostileRow?.preview || ''), JSON.stringify(rows));
  } catch (e) {
    interact('AI Dev Blog list — text previews', false, e.message);
  } finally {
    aiBlogAllReply = null;
  }

  // ── I5f: AI Lab page (#642) ──────────────────────────────────────────────
  // POSTs are intercepted above — nothing is woken on the server.
  console.log('\n🧪 I5f — AI Lab page (requests intercepted)');
  try {
    aiLabStatusReply = {
      configured: true,
      daemon: { online: true, reason: 'ok', age_seconds: 3 },
      mode: 'remote',
      session: { name: 'claude', running: true, windows: ['main', 'r-11111111', 'n-1224-151226', 'n-1227-101552'],
        window_list: [{ id: '@0', name: 'main' }, { id: '@4', name: 'r-11111111' }, { id: '@5', name: 'n-1224-151226' },
          { id: '@6', name: 'n-1227-101552', session_id: '11111111-2222-4333-8444-555555555555' }] },
      remote_control: true,
      recent: [{
        id: '11111111-2222-4333-8444-555555555555',
        title: '<img src=x onerror=alert(1)>',
        folder: '/home/modnar3/MyPortfolioSite-dev',
        branch: 'dev',
        updated_at: new Date().toISOString(),
        open: false,
      }],
    };
    // #654: the GitHub card, stubbed — hostile issue text, an issue whose url is not GitHub,
    // a draft PR still being checked, a PR with conflicts, failing checks and changes
    // requested, a PR blocked by branch protection, and no server token
    const githubView = {
      repo: 'AndyRKeys/MyPortfolioSite',
      authenticated: false,
      fetchedAt: new Date(Date.now() - 2 * 60000).toISOString(),
      partial: false,
      detailsLimited: false,
      cached: false,
      issues: [{
        number: 9001,
        title: '<img src=x onerror=alert(1)>',
        url: 'https://github.com/AndyRKeys/MyPortfolioSite/issues/9001',
        labels: ['bug', '"><script>x</script>'],
        assignee: null,
        author: 'AndyRKeys',
        updatedAt: new Date().toISOString(),
      }, {
        number: 9004,
        title: 'Not a GitHub link',
        url: 'javascript:alert(1)',
        labels: [],
        assignee: null,
        author: 'AndyRKeys',
        updatedAt: new Date().toISOString(),
      }],
      pulls: [{
        number: 9002, title: 'Draft work', url: 'https://github.com/AndyRKeys/MyPortfolioSite/pull/9002',
        branch: 'feature/issue-9002-draft', draft: true, author: 'AndyRKeys', updatedAt: new Date().toISOString(),
        checks: 'pending', review: 'none', mergeable: null, mergeableState: null,
      }, {
        number: 9003, title: 'Conflicted work', url: 'https://github.com/AndyRKeys/MyPortfolioSite/pull/9003',
        branch: 'feature/issue-9003-conflict', draft: false, author: 'AndyRKeys', updatedAt: new Date().toISOString(),
        checks: 'failure', review: 'changes_requested', mergeable: false, mergeableState: 'dirty',
      }, {
        number: 9005, title: 'Blocked work', url: 'https://github.com/AndyRKeys/MyPortfolioSite/pull/9005',
        branch: 'feature/issue-9005-blocked', draft: false, author: 'AndyRKeys', updatedAt: new Date().toISOString(),
        checks: 'success', review: 'approved', mergeable: true, mergeableState: 'blocked',
      }],
    };
    aiLabGithubReply = { status: 200, body: githubView };
    aiLabGithubRequests.length = 0;
    consoleErrors.length = 0;
    aiLabRequests.length = 0;
    await page.goto(`${baseUrl}/admin/ai-lab.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.waitForSelector('#ai-lab-tbody tr', { timeout: 8000 });
    const lab = await page.evaluate(() => ({
      imgs:    document.querySelectorAll('#ai-lab-tbody img').length,
      title:   document.querySelector('#ai-lab-tbody td')?.textContent,
      folder:  document.querySelectorAll('#ai-lab-tbody td')[1]?.textContent,
      wake:    document.getElementById('ai-lab-wake-btn').disabled,
      newBtn:  document.getElementById('ai-lab-new-btn').disabled,
      kill:    document.getElementById('ai-lab-kill-btn').disabled,
      resume:  document.querySelector('#ai-lab-tbody button')?.textContent,
      daemon:  document.getElementById('ai-lab-daemon').textContent,
    }));
    interact('AI Lab — recent title is escaped (no element created)', lab.imgs === 0 && lab.title === '<img src=x onerror=alert(1)>', JSON.stringify(lab));
    interact('AI Lab — folder shows only its last segment', lab.folder === 'MyPortfolioSite-dev', JSON.stringify(lab));
    interact('AI Lab — daemon online, Wake enabled, Resume offered', lab.daemon === 'Online' && lab.wake === false && lab.resume === 'Resume', JSON.stringify(lab));
    interact('AI Lab — session running, Stop Claude enabled', lab.kill === false, JSON.stringify(lab));
    interact('AI Lab — daemon online, New session enabled', lab.newBtn === false, JSON.stringify(lab));
    const labErrors = consoleErrors.filter(e => !e.includes('zlib'));
    interact('AI Lab — no console errors on load', labErrors.length === 0, labErrors.join('; '));

    // ── GitHub card (#654): escaped, linked to GitHub only, PR states in words
    await page.waitForSelector('#ai-lab-github-pulls tbody tr', { timeout: 8000 });
    const gh = await page.evaluate(() => {
      const card  = document.getElementById('ai-lab-github-card');
      const issue = document.querySelector('#ai-lab-github-issues tbody tr');
      const link  = issue?.cells[0].querySelector('a');
      const pulls = [...document.querySelectorAll('#ai-lab-github-pulls tbody tr')].map(tr => [...tr.cells].map(td => td.textContent.trim()));
      const plain = document.querySelectorAll('#ai-lab-github-issues tbody tr')[1];
      return {
        heading:    document.getElementById('ai-lab-github-issues-title').textContent,
        plainTitle: plain?.cells[1].textContent.trim(),
        plainLinks: plain ? plain.querySelectorAll('a').length : -1,
        imgs:    card.querySelectorAll('img').length,
        scripts: card.querySelectorAll('script').length,
        title:   issue?.cells[1].textContent,
        labels:  issue?.cells[2].textContent,
        href:    link?.getAttribute('href'),
        rel:     link?.getAttribute('rel'),
        target:  link?.getAttribute('target'),
        pulls,
        meta:    document.getElementById('ai-lab-github-meta').textContent,
      };
    });
    interact('AI Lab GitHub — issue title and labels are escaped (no element created)',
      gh.imgs === 0 && gh.scripts === 0 && gh.title === '<img src=x onerror=alert(1)>' && gh.labels === 'bug, "><script>x</script>', JSON.stringify(gh));
    interact('AI Lab GitHub — issue # links to its GitHub page in a new tab with noopener',
      gh.href === githubView.issues[0].url && (gh.rel || '').includes('noopener') && gh.target === '_blank', JSON.stringify(gh));
    interact('AI Lab GitHub — a non-GitHub url is shown as plain text, never a link',
      gh.plainLinks === 0 && gh.plainTitle === 'Not a GitHub link', JSON.stringify(gh));
    interact('AI Lab GitHub — issues heading shows the count when under the page limit',
      gh.heading === 'Open issues (2)', gh.heading);
    const [draftRow, conflictRow, blockedRow] = gh.pulls;
    interact('AI Lab GitHub — draft PR: title ends (draft), merge state Checking…',
      draftRow?.[1].endsWith('(draft)') && draftRow?.[5] === 'Checking…', JSON.stringify(draftRow));
    interact('AI Lab GitHub — PR with conflicts: Failing, Changes requested, Conflicts',
      conflictRow?.[3] === 'Failing' && conflictRow?.[4] === 'Changes requested' && conflictRow?.[5] === 'Conflicts', JSON.stringify(conflictRow));
    interact('AI Lab GitHub — mergeable but blocked by branch protection: Blocked, not Ready',
      blockedRow?.[5] === 'Blocked', JSON.stringify(blockedRow));
    interact('AI Lab GitHub — no server token: the meta line says to set GITHUB_READ_TOKEN',
      gh.meta.includes('AndyRKeys/MyPortfolioSite') && gh.meta.includes('set GITHUB_READ_TOKEN'), gh.meta);
    const ghReq = aiLabGithubRequests[0];
    interact('AI Lab GitHub — the page sends a plain GET with no body or query string',
      aiLabGithubRequests.length >= 1 && ghReq.method === 'GET' && ghReq.body === '' && new URL(ghReq.url).search === '', JSON.stringify(aiLabGithubRequests));

    // GitHub unavailable: Refresh shows the server's message and the rest of the page still works
    aiLabGithubReply = { status: 502, body: { error: 'GitHub rate limit reached — set GITHUB_READ_TOKEN' } };
    const ghBefore = aiLabGithubRequests.length;
    await page.click('#ai-lab-github-refresh');
    await page.waitForFunction(
      () => document.getElementById('ai-lab-github-error').textContent.includes('rate limit'),
      { timeout: 8000 },
    ).catch(() => {});
    const ghFail = await page.evaluate(() => ({
      error: document.getElementById('ai-lab-github-error').textContent,
      wake:  Boolean(document.getElementById('ai-lab-wake-btn')?.offsetParent),
      daemon: document.getElementById('ai-lab-daemon').textContent,
    }));
    interact('AI Lab GitHub — 502: Refresh re-requests and shows the error; Wake Claude still renders',
      aiLabGithubRequests.length > ghBefore && ghFail.error === 'GitHub rate limit reached — set GITHUB_READ_TOKEN' && ghFail.wake && ghFail.daemon === 'Online',
      JSON.stringify(ghFail));

    // A full page of issues: the heading says latest 50, not a total
    aiLabGithubReply = { status: 200, body: { ...githubView, issuesLimited: true } };
    await page.click('#ai-lab-github-refresh');
    await page.waitForFunction(
      () => document.getElementById('ai-lab-github-issues-title').textContent.includes('latest'),
      { timeout: 8000 },
    ).catch(() => {});
    const ghHeading = await page.evaluate(() => document.getElementById('ai-lab-github-issues-title').textContent);
    interact('AI Lab GitHub — a full page of issues reads Open issues (latest 50)',
      ghHeading === 'Open issues (latest 50)', ghHeading);
    aiLabGithubReply = { status: 200, body: githubView };

    await page.click('#ai-lab-wake-btn');
    // The POST is recorded Node-side when intercepted; poll for it rather than trusting the message
    const waitUntil = Date.now() + 5000;
    while (aiLabRequests.length === 0 && Date.now() < waitUntil) await new Promise(r => setTimeout(r, 100));
    interact('AI Lab — Wake POSTs /api/ai-lab/wake with an empty body', aiLabRequests[0]?.path === '/api/ai-lab/wake' && aiLabRequests[0]?.body === '{}', JSON.stringify(aiLabRequests));
    const busy = await page.evaluate(() => ({
      msg:  document.getElementById('ai-lab-message').textContent,
      wake: document.getElementById('ai-lab-wake-btn').disabled,
    }));
    interact('AI Lab — says Queued and Wake is disabled while the run is pending', busy.msg === 'Queued…' && busy.wake === true, JSON.stringify(busy));
    // Reload so Wake's pending run isn't still in flight when Stop is clicked below
    aiLabStatusReply.session.running = true;
    await page.reload({ waitUntil: 'networkidle0', timeout: 20000 });
    await page.waitForSelector('#ai-lab-tbody tr', { timeout: 8000 });

    // ── New session (#642 follow-up): POSTs /api/ai-lab/new with an empty body
    aiLabRequests.length = 0;
    await page.click('#ai-lab-new-btn');
    const newWaitUntil = Date.now() + 5000;
    while (aiLabRequests.length === 0 && Date.now() < newWaitUntil) await new Promise(r => setTimeout(r, 100));
    interact('AI Lab — New session POSTs /api/ai-lab/new with an empty body', aiLabRequests[0]?.path === '/api/ai-lab/new' && aiLabRequests[0]?.body === '{}', JSON.stringify(aiLabRequests));
    const newBusy = await page.evaluate(() => ({
      msg:    document.getElementById('ai-lab-message').textContent,
      newBtn: document.getElementById('ai-lab-new-btn').disabled,
      wake:   document.getElementById('ai-lab-wake-btn').disabled,
    }));
    interact('AI Lab — says Queued and New session/Wake are disabled while the run is pending', newBusy.msg === 'Queued…' && newBusy.newBtn === true && newBusy.wake === true, JSON.stringify(newBusy));
    await page.reload({ waitUntil: 'networkidle0', timeout: 20000 });
    await page.waitForSelector('#ai-lab-tbody tr', { timeout: 8000 });

    // ── Close one window (#642 follow-up): listed with what it holds, confirms, POSTs its id
    const wins = await page.evaluate(() => ({
      rows:  [...document.querySelectorAll('#ai-lab-windows-tbody tr')].map(tr => [...tr.cells].slice(0, 2).map(td => td.textContent)),
      imgs:  document.querySelectorAll('#ai-lab-windows-tbody img').length,
    }));
    interact('AI Lab — open windows listed with what they hold (resumed title escaped, new, main)',
      wins.imgs === 0 && JSON.stringify(wins.rows) === JSON.stringify([
        ['main', 'Main window'], ['r-11111111', 'Resumed: <img src=x onerror=alert(1)>'], ['n-1224-151226', 'New conversation (started 24/12 15:12)'],
        ['n-1227-101552', 'New: <img src=x onerror=alert(1)>'],
      ]), JSON.stringify(wins));
    aiLabRequests.length = 0;
    lastDialog = '';
    await page.click('#ai-lab-windows-tbody button[data-window-id="@5"]');
    const closeWaitUntil = Date.now() + 5000;
    while (aiLabRequests.length === 0 && Date.now() < closeWaitUntil) await new Promise(r => setTimeout(r, 100));
    interact('AI Lab — Close asks first, naming the window, and says the others keep running',
      lastDialog.includes('Close window n-1224-151226?') && lastDialog.includes('other windows keep running'), lastDialog);
    interact('AI Lab — Close POSTs /api/ai-lab/close with only the window id', aiLabRequests[0]?.path === '/api/ai-lab/close' && aiLabRequests[0]?.body === '{"window_id":"@5"}', JSON.stringify(aiLabRequests));
    await page.reload({ waitUntil: 'networkidle0', timeout: 20000 });
    await page.waitForSelector('#ai-lab-tbody tr', { timeout: 8000 });
    // Clicking Close scrolled down and reload keeps the scroll: Stop Claude would then be
    // scrolled in under the fixed nav, and the click would land on its Home link
    await page.evaluate(() => window.scrollTo(0, 0));

    // ── Kill switch (#642 follow-up): confirms, then POSTs /api/ai-lab/kill
    aiLabRequests.length = 0;
    await page.click('#ai-lab-kill-btn');
    const killWaitUntil = Date.now() + 5000;
    while (aiLabRequests.length === 0 && Date.now() < killWaitUntil) await new Promise(r => setTimeout(r, 100));
    interact('AI Lab — Stop Claude asks for confirmation first', lastDialog.toLowerCase().includes('stop the claude session'), lastDialog);
    interact('AI Lab — Stop Claude POSTs /api/ai-lab/kill with an empty body', aiLabRequests[0]?.path === '/api/ai-lab/kill' && aiLabRequests[0]?.body === '{}', JSON.stringify(aiLabRequests));
    const killBusy = await page.evaluate(() => ({
      msg:  document.getElementById('ai-lab-message').textContent,
      kill: document.getElementById('ai-lab-kill-btn').disabled,
    }));
    interact('AI Lab — says Queued and Stop Claude is disabled while the run is pending', killBusy.msg === 'Queued…' && killBusy.kill === true, JSON.stringify(killBusy));

    // Not running: Stop Claude is disabled, nothing to confirm or send
    aiLabStatusReply.session.running = false;
    aiLabRequests.length = 0;
    await page.reload({ waitUntil: 'networkidle0', timeout: 20000 });
    await page.waitForSelector('#ai-lab-tbody tr', { timeout: 8000 });
    const notRunning = await page.evaluate(() => document.getElementById('ai-lab-kill-btn').disabled);
    interact('AI Lab — session not running: Stop Claude is disabled', notRunning === true, String(notRunning));

    // A daemon that does not obey this site (ALLOW_ENVS): every control disabled, and it says why
    aiLabStatusReply.session.running = true;
    aiLabStatusReply.env_allowed = false;
    await page.reload({ waitUntil: 'networkidle0', timeout: 20000 });
    await page.waitForSelector('#ai-lab-tbody tr', { timeout: 8000 });
    const notAllowed = await page.evaluate(() => ({
      text: document.getElementById('ai-lab-daemon').textContent,
      enabled: [...document.querySelectorAll('#ai-lab-wake-btn, #ai-lab-new-btn, #ai-lab-kill-btn, #ai-lab-tbody button, #ai-lab-windows-tbody button')]
        .filter(b => !b.disabled).map(b => b.id || b.textContent),
    }));
    interact('AI Lab — site not in ALLOW_ENVS: every control disabled, says why',
      notAllowed.enabled.length === 0 && notAllowed.text.includes('ALLOW_ENVS'), JSON.stringify(notAllowed));

    // Intercepted run is always pending; leave the page so its 60 s wait is dropped
    await page.goto(`${baseUrl}/admin/`, { waitUntil: 'domcontentloaded', timeout: 20000 });
  } catch (e) {
    interact('AI Lab — page works', false, e.message);
  } finally {
    aiLabStatusReply = null;
    aiLabGithubReply = null;
  }

  // ── I14: AI Lab Security alerts card (#695) ──────────────────────────────
  // First the real route (dev has no GITHUB_READ_TOKEN: "not set", GitHub never
  // asked), then stubbed replies, answered above and never sent to GitHub.
  console.log('\n🛡 I14 — AI Lab Security alerts card (Dependabot)');
  try {
    const DEPENDABOT_TEXT = {
      no_token:  'GITHUB_READ_TOKEN is not set',
      no_access: 'The token cannot read Dependabot alerts',
      empty:     'No open Dependabot alerts.',
    };
    const readDependabot = () => page.evaluate(() => {
      const card = document.getElementById('ai-lab-dependabot-card');
      const stateEl = document.getElementById('ai-lab-dependabot-state');
      const table = document.getElementById('ai-lab-dependabot-table');
      return {
        title:   card?.querySelector('h2.admin-card-title')?.textContent.trim(),
        counts:  document.getElementById('ai-lab-dependabot-counts')?.textContent,
        meta:    document.getElementById('ai-lab-dependabot-meta')?.textContent,
        state:   stateEl && !stateEl.classList.contains('hidden') ? stateEl.textContent : '',
        error:   document.getElementById('ai-lab-dependabot-error')?.textContent,
        tableShown: Boolean(table && !table.classList.contains('hidden')),
        limitedShown: !document.getElementById('ai-lab-dependabot-limited')?.classList.contains('hidden'),
        rows: [...document.querySelectorAll('#ai-lab-dependabot-table tbody tr')].map(tr => [...tr.cells].map(td => td.textContent.trim())),
        links: [...document.querySelectorAll('#ai-lab-dependabot-table tbody tr')].map(tr => {
          const a = tr.querySelector('a');
          return a ? { href: a.getAttribute('href'), rel: a.getAttribute('rel'), target: a.getAttribute('target') } : null;
        }),
        badges: [...document.querySelectorAll('#ai-lab-dependabot-table tbody .activity-badge')].map(b => b.className),
        imgs:    card ? card.querySelectorAll('img').length : -1,
        scripts: card ? card.querySelectorAll('script').length : -1,
      };
    });
    const waitRendered = () => page.waitForFunction(() => {
      const meta = document.getElementById('ai-lab-dependabot-meta')?.textContent;
      const btn = document.getElementById('ai-lab-dependabot-refresh');
      return meta !== 'Loading…' && btn && !btn.disabled;
    }, { timeout: 15000 });

    // The GitHub card on the same page is stubbed, so this block spends none of the
    // unauthenticated GitHub budget the public homepage widget shares
    aiLabGithubReply = { status: 200, body: { repo: 'AndyRKeys/MyPortfolioSite', authenticated: true, fetchedAt: new Date().toISOString(),
      partial: false, rateLimited: false, issuesLimited: false, detailsLimited: false, issues: [], pulls: [] } };

    // Real route: whatever the server answers, the card shows that state
    dependabotReply = null;
    dependabotRequests.length = 0;
    consoleErrors.length = 0;
    const realResponse = page.waitForResponse(r => new URL(r.url()).pathname === '/api/ai-lab/dependabot', { timeout: 20000 });
    await page.goto(`${baseUrl}/admin/ai-lab.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    const realRes = await realResponse;
    const realBody = await realRes.json().catch(() => ({}));
    await waitRendered();
    const real = await readDependabot();
    const realReq = dependabotRequests[0];
    interact('Security alerts — the card is on the AI Lab page',
      real.title?.startsWith('Security alerts (Dependabot)'), JSON.stringify(real));
    interact('Security alerts — the page sends a plain GET with no body or query string',
      dependabotRequests.length >= 1 && realReq.method === 'GET' && realReq.body === '' && new URL(realReq.url).search === '', JSON.stringify(dependabotRequests));
    let realOk;
    if (realRes.status() !== 200) realOk = real.error.length > 0;
    else if (realBody.state === 'no_token') realOk = real.state.includes(DEPENDABOT_TEXT.no_token) && !real.tableShown;
    else if (realBody.state === 'no_access') realOk = real.state.includes(DEPENDABOT_TEXT.no_access) && !real.tableShown;
    else if (realBody.state === 'ok') realOk = realBody.total === 0 ? real.state === DEPENDABOT_TEXT.empty : real.rows.length === realBody.alerts.length;
    interact(`Security alerts — real route (HTTP ${realRes.status()}, state ${realBody.state ?? '—'}) renders that state`,
      realOk === true, JSON.stringify({ status: realRes.status(), state: realBody.state, real }));
    const dependabotErrors = consoleErrors.filter(e => !e.includes('zlib') && !e.includes('502'));
    interact('Security alerts — no console errors on load', dependabotErrors.length === 0, dependabotErrors.join('; '));

    // Stubbed alerts: hostile text escaped, sorted rows kept in order, GitHub-only links
    const ALERT_URL = 'https://github.com/AndyRKeys/MyPortfolioSite/security/dependabot/9001';
    dependabotReply = { status: 200, body: {
      repo: 'AndyRKeys/MyPortfolioSite', state: 'ok', fetchedAt: new Date().toISOString(),
      total: 3, limited: true, cached: false,
      counts: { critical: 1, high: 0, medium: 2, low: 0, unknown: 0 },
      alerts: [
        { number: 9001, severity: 'critical', package: '<img src=x onerror=alert(1)>', ecosystem: 'npm', scope: 'runtime',
          manifest: 'backend/package-lock.json', summary: '<script>alert(2)</script> bad', ghsaId: 'GHSA-e2e0-0000-0001',
          cveId: 'CVE-2026-9001', fixedIn: null, createdAt: new Date().toISOString(), url: ALERT_URL },
        { number: 9002, severity: 'medium', package: '@vitest/mocker', ecosystem: 'npm', scope: 'development',
          manifest: 'backend/package-lock.json', summary: 'Code injection', ghsaId: 'GHSA-e2e0-0000-0002',
          cveId: null, fixedIn: '4.1.12', createdAt: new Date().toISOString(), url: 'https://github.com/AndyRKeys/MyPortfolioSite/security/dependabot/9002' },
        { number: 9003, severity: 'medium', package: 'left-pad', ecosystem: 'npm', scope: null,
          manifest: 'package-lock.json', summary: 'Not a GitHub link', ghsaId: null,
          cveId: null, fixedIn: '2.0.0', createdAt: new Date().toISOString(), url: 'https://evil.example/alert' },
      ],
    } };
    await page.click('#ai-lab-dependabot-refresh');
    await page.waitForSelector('#ai-lab-dependabot-table tbody tr', { timeout: 8000 });
    const stub = await readDependabot();
    const [crit, med, plain] = stub.rows;
    interact('Security alerts — heading shows the counts by severity',
      stub.counts === '— 1 critical · 2 medium', JSON.stringify(stub.counts));
    interact('Security alerts — package and advisory text are escaped (no element created)',
      stub.imgs === 0 && stub.scripts === 0 && crit?.[1] === '<img src=x onerror=alert(1)> (npm)' && crit?.[4].startsWith('<script>alert(2)</script> bad'), JSON.stringify(crit));
    interact('Security alerts — rows in the server order, severity badges, critical marked',
      stub.rows.length === 3 && crit?.[0] === 'critical' && med?.[0] === 'medium' && stub.badges[0].includes('dependabot-critical'), JSON.stringify({ rows: stub.rows, badges: stub.badges }));
    interact('Security alerts — dependency scope, manifest, ids and fixed version in words',
      crit?.[2] === 'Runtime' && med?.[2] === 'Development' && plain?.[2] === '—' && crit?.[3] === 'backend/package-lock.json'
        && crit?.[4].includes('GHSA-e2e0-0000-0001 · CVE-2026-9001') && crit?.[5] === 'no fix yet' && med?.[5] === '4.1.12', JSON.stringify(stub.rows));
    interact('Security alerts — advisory links to the alert on GitHub in a new tab with noopener',
      stub.links[0]?.href === ALERT_URL && (stub.links[0]?.rel || '').includes('noopener') && stub.links[0]?.target === '_blank', JSON.stringify(stub.links));
    interact('Security alerts — a non-GitHub url is plain text, never a link',
      stub.links[2] === null && plain?.[4] === 'Not a GitHub link', JSON.stringify(stub.links));
    interact('Security alerts — a full page says only the first 100 are shown',
      stub.limitedShown === true, JSON.stringify(stub));

    // No open alerts: says so plainly
    dependabotReply = { status: 200, body: { ...dependabotReply.body, total: 0, limited: false, counts: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 }, alerts: [] } };
    await page.click('#ai-lab-dependabot-refresh');
    await page.waitForFunction(() => document.getElementById('ai-lab-dependabot-table').classList.contains('hidden'), { timeout: 8000 }).catch(() => {});
    const none = await readDependabot();
    interact('Security alerts — no open alerts: says so, counts "none open", no table',
      none.state === DEPENDABOT_TEXT.empty && none.counts === '— none open' && !none.tableShown && !none.limitedShown, JSON.stringify(none));

    // Token without the permission (GitHub 403/404)
    dependabotReply = { status: 200, body: { repo: 'AndyRKeys/MyPortfolioSite', state: 'no_access', githubStatus: 403, fetchedAt: new Date().toISOString(),
      total: 0, limited: false, counts: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 }, alerts: [], cached: false } };
    await page.click('#ai-lab-dependabot-refresh');
    await page.waitForFunction((t) => document.getElementById('ai-lab-dependabot-state').textContent.includes(t), { timeout: 8000 }, DEPENDABOT_TEXT.no_access).catch(() => {});
    const noAccess = await readDependabot();
    interact('Security alerts — token lacks the permission: says so, no table',
      noAccess.state.includes(DEPENDABOT_TEXT.no_access) && noAccess.state.includes('Dependabot alerts: read-only') && !noAccess.tableShown && noAccess.counts === '', JSON.stringify(noAccess));

    // GitHub unavailable: Refresh shows the server's reason; the rest of the page still works
    dependabotReply = { status: 502, body: { error: 'Could not reach GitHub (HTTP 503)' } };
    await page.click('#ai-lab-dependabot-refresh');
    await page.waitForFunction(() => document.getElementById('ai-lab-dependabot-error').textContent.includes('HTTP 503'), { timeout: 8000 }).catch(() => {});
    const failed = await page.evaluate(() => ({
      error: document.getElementById('ai-lab-dependabot-error').textContent,
      wake:  Boolean(document.getElementById('ai-lab-wake-btn')),
      refreshEnabled: !document.getElementById('ai-lab-dependabot-refresh').disabled,
    }));
    interact('Security alerts — 502: shows the server reason, Refresh usable again',
      failed.error === 'Could not reach GitHub (HTTP 503)' && failed.refreshEnabled && failed.wake, JSON.stringify(failed));

    // Leave the page so the AI Lab status poll stops
    await page.goto(`${baseUrl}/admin/`, { waitUntil: 'domcontentloaded', timeout: 20000 });
  } catch (e) {
    interact('Security alerts card', false, e.message);
  } finally {
    dependabotReply = null;
    aiLabGithubReply = null;
  }

  // ── I6: full-text search returns results (#157) ──────────────────────────
  console.log('\n🔍 I6 — full-text search');
  await page.goto(`${baseUrl}/search/`, { waitUntil: 'networkidle0', timeout: 20000 });
  try {
    await page.waitForSelector('#search-input', { timeout: 5000 });
    await page.$eval('#search-input', el => { el.value = ''; });
    await page.type('#search-input', 'portfolio');
    await page.click('button[type="submit"]');
    // Wait for results container to be populated (results or "no results" message)
    await page.waitForFunction(
      () => {
        const el = document.getElementById('search-results');
        return el && el.textContent.trim().length > 0;
      },
      { timeout: 10000 },
    );
    interact('Search — results container populated', true);
  } catch (e) {
    interact('Search — results container populated', false, e.message);
  }

  // ── I7a (#683): the test's own audited actions are recorded, with its actor ──
  // I1–I4 created and deleted TEST_TITLE / TEST_TRAVEL; their rows must name
  // E2E_ACTOR. Before #683 these inserts failed (user_id is a UUID column).
  console.log('\n📋 I7a — activity log records the test as its actor');
  try {
    await page.goto(`${baseUrl}/admin/activity.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.waitForFunction(
      (title, actor) => [...document.querySelectorAll('#activity-tbody tr')].some((tr) =>
        tr.querySelector('.activity-detail')?.textContent.includes(title)
        && tr.querySelector('.activity-user')?.textContent.trim() === actor),
      { timeout: 10000 },
      TEST_TITLE, E2E_ACTOR,
    );
    interact(`Activity log — the test's post row is recorded with actor ${E2E_ACTOR}`, true);
  } catch (e) {
    const seen = await page.$$eval('#activity-tbody tr', (trs) => trs.slice(0, 5).map((tr) => tr.textContent.replace(/\s+/g, ' ').trim())).catch(() => []);
    interact(`Activity log — the test's post row is recorded with actor ${E2E_ACTOR}`, false, `${e.message} — first rows: ${JSON.stringify(seen)}`);
  }

  // ── I7: activity log shows entries written by I1–I4 (#154/#155) ──────────
  console.log('\n📋 I7 — activity log has entries');
  await page.goto(`${baseUrl}/admin/activity.html`, { waitUntil: 'networkidle0', timeout: 20000 });
  try {
    await page.waitForFunction(
      () => {
        const tbody = document.getElementById('activity-tbody');
        if (!tbody) return false;
        const rows = tbody.querySelectorAll('tr');
        return rows.length > 0 && !tbody.textContent.includes('Failed to load');
      },
      { timeout: 10000 },
    );
    interact('Activity log — shows audit entries from test interactions', true);
  } catch (e) {
    interact('Activity log — shows audit entries from test interactions', false, e.message);
  }

  // ── I7b (#615): a script's row names its service scope as the user ─────────
  console.log('\n📋 I7b — activity log names service tokens');
  try {
    const at = new Date().toISOString();
    auditReply = [
      { id: 'a1', action: 'post.delete', entity_type: 'post', entity_id: 'p1', detail: { actor: 'service:test-runner', title: 'Scripted' }, created_at: at, username: null },
      { id: 'a2', action: 'post.create', entity_type: 'post', entity_id: 'p2', detail: { title: 'By hand' }, created_at: at, username: 'andy' },
      { id: 'a3', action: 'deploy.fetch', entity_type: 'deploy', entity_id: null, detail: { actor: '<img src=x onerror=window.e2eXss=1>' }, created_at: at, username: null },
      { id: 'a4', action: 'auth.login_failed', entity_type: null, entity_id: null, detail: { reason: 'x' }, created_at: at, username: null },
    ];
    await page.goto(`${baseUrl}/admin/activity.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    const users = await page.$$eval('#activity-tbody td.activity-user', tds => tds.map(td => td.textContent));
    const imgs = await page.$$eval('#activity-tbody img', els => els.length);
    interact('Activity log — a service token row shows service:test-runner, a user row the username, neither a dash',
      users[0] === 'service:test-runner' && users[1] === 'andy' && users[3] === '—', JSON.stringify(users));
    interact('Activity log — an actor is shown as text (no element created)',
      imgs === 0 && users[2] === '<img src=x onerror=window.e2eXss=1>', JSON.stringify({ imgs, actor: users[2] }));
  } catch (e) {
    interact('Activity log — names service tokens', false, e.message);
  } finally {
    auditReply = null;
  }

  // ── I7c (#684): the Security filter asks for login security events only ───
  console.log('\n🔐 I7c — activity log Security filter');
  try {
    // Real data first: the filter answers and every row is a login security event
    await page.goto(`${baseUrl}/admin/activity.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    auditRequests.length = 0;
    await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/audit') && r.url().includes('type=security'), { timeout: 10000 }),
      page.click('[data-activity-filter="security"]'),
    ]);
    await page.waitForFunction(() => !/Loading/.test(document.getElementById('activity-tbody')?.textContent || ''), { timeout: 8000 });
    const realActions = await page.$$eval('#activity-tbody .activity-badge', (els) => els.map((e) => e.getAttribute('title')));
    const allowed = ['auth.login_failed', 'auth.login_blocked', 'auth.rate_limited'];
    interact('Activity Security filter (real) — asks for type=security and shows only failed/blocked/rate-limited logins',
      auditRequests.some((u) => new URL(u).searchParams.get('type') === 'security') && realActions.every((a) => allowed.includes(a)),
      JSON.stringify({ requests: auditRequests, realActions }));
    const active = await page.$eval('[data-activity-filter="security"]', (b) => b.classList.contains('active'));
    interact('Activity Security filter — its button is marked active', active, `active: ${active}`);

    // Stubbed rows: method, reason, masked email, limiter and IP in the detail column
    const at = new Date().toISOString();
    auditReply = [
      { id: 's1', action: 'auth.login_blocked', entity_type: null, entity_id: null, ip: '203.0.113.7', created_at: at, username: null,
        detail: { method: 'email_magic_link', reason: 'not_admin_email', email: 'j***@g***.com' } },
      { id: 's2', action: 'auth.rate_limited', entity_type: null, entity_id: null, ip: '198.51.100.2', created_at: at, username: null,
        detail: { limiter: 'email-verify', method: 'POST', path: '/api/auth/email/verify' } },
      { id: 's3', action: 'auth.login_failed', entity_type: null, entity_id: null, ip: '203.0.113.7', created_at: at, username: null,
        detail: { method: 'passkey', reason: '<img src=x onerror=window.e2eXss=1>' } },
    ];
    await page.click('[data-activity-filter="security"]');
    await page.waitForFunction(() => /j\*\*\*@g\*\*\*\.com/.test(document.getElementById('activity-tbody')?.textContent || ''), { timeout: 8000 });
    const details = await page.$$eval('#activity-tbody td.activity-detail', (tds) => tds.map((td) => td.textContent));
    const imgs = await page.$$eval('#activity-tbody img', (els) => els.length);
    interact('Activity Security filter — rows show method, reason, masked email, limiter and IP; a hostile reason stays text',
      /email_magic_link · not_admin_email · j\*\*\*@g\*\*\*\.com · IP 203\.0\.113\.7/.test(details[0]) && /limit email-verify/.test(details[1])
        && /IP 198\.51\.100\.2/.test(details[1]) && imgs === 0 && /<img src=x/.test(details[2]), JSON.stringify({ details, imgs }));
  } catch (e) {
    interact('Activity Security filter', false, e.message);
  } finally {
    auditReply = null;
  }

  // ── I8: a Workspace task from start to finish (#548) ─────────────────────
  console.log('\n☑ I8 — Workspace task');
  try {
    const tasksUrl = `${baseUrl}/admin/workspace/tasks.html`;
    const waitForTask = (title, present = true) => page.waitForFunction(
      (t, want) => [...document.querySelectorAll('.task-title')].some(el => el.textContent === t) === want,
      { timeout: 10000 }, title, present,
    );
    // Tick or untick the task and wait until the server has saved it
    const setDone = async (done) => {
      const box = await page.waitForSelector(`input[aria-label="Done: ${TEST_TASK}"]`, { timeout: 10000 });
      const saved = page.waitForResponse(r => r.request().method() === 'PATCH' && r.url().includes('/api/workspace/tasks/'), { timeout: 10000 });
      await box.click();
      const res = await saved;
      if (!res.ok() || (await res.json()).done !== done) throw new Error(`setting done=${done} failed: HTTP ${res.status()}`);
    };

    await page.goto(tasksUrl, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.type('#new-task-title', TEST_TASK);
    await page.evaluate((tag) => {
      const form = document.getElementById('new-task');
      form.querySelector('details').open = true;
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
      form.querySelector('input[type=date]').value = today;
      form.querySelector('.task-fields input[type=text]').value = tag;
    }, TEST_TAG);
    await page.click('#new-task button[type=submit]');
    await waitForTask(TEST_TASK);
    const group = await page.evaluate((t) => {
      const title = [...document.querySelectorAll('.task-title')].find(el => el.textContent === t);
      return title.closest('ul').previousElementSibling.textContent;
    }, TEST_TASK);
    interact('Workspace task — added under Today', group === 'Today', `found under "${group}"`);

    // The dashboard shows five at most, so with more due the link gives the total instead
    await page.goto(`${baseUrl}/admin/`, { waitUntil: 'networkidle0', timeout: 20000 });
    const onDashboard = await page.evaluate((t) => {
      const section = document.getElementById('due-now');
      return !section.hidden && (section.textContent.includes(t) || /\(\d+ due\)/.test(section.textContent));
    }, TEST_TASK);
    interact('Workspace task — due on the dashboard', onDashboard, 'not in Due now');

    await page.goto(tasksUrl, { waitUntil: 'networkidle0', timeout: 20000 });
    await setDone(true);
    await setDone(false);
    interact('Workspace task — ticked and unticked', true);

    await page.evaluate((t) => [...document.querySelectorAll('.task-title')].find(el => el.textContent === t).click(), TEST_TASK);
    await page.waitForSelector('.task-editor input[type=text]', { timeout: 5000 });
    await page.type('.task-editor input[type=text]', ' edited');
    await page.click('.task-editor button[type=submit]');
    await waitForTask(`${TEST_TASK} edited`);
    interact('Workspace task — title edited', true);

    // Wait for the filtered list itself: with only the test's task on the site the
    // count is already 1, and clicking a row that's about to be redrawn fails
    await page.evaluate((tag) => {
      window.e2eOldRows = [...document.getElementById('task-list').children];
      const select = document.getElementById('task-tag-filter');
      select.value = [...select.options].find(o => o.textContent === tag).value;
      select.dispatchEvent(new Event('change'));
    }, TEST_TAG);
    await page.waitForFunction(
      () => window.e2eOldRows.every(row => !row.isConnected)
        && document.querySelectorAll('.task-title').length === 1, { timeout: 10000 });
    interact('Workspace task — filtered by tag', true);

    await page.click('.task-title');
    await page.waitForSelector('.task-editor .btn-delete', { timeout: 5000 });
    await page.click('.task-editor .btn-delete');   // the confirm() is accepted above
    await waitForTask(`${TEST_TASK} edited`, false);
    await page.waitForFunction(() => !document.querySelector('.task-editor'), { timeout: 10000 });
    interact('Workspace task — deleted', true);
  } catch (e) {
    interact('Workspace task', false, e.message);
  }

  // ── I9: a Workspace note from start to finish (#550) ─────────────────────
  console.log('\n🗒 I9 — Workspace note');
  try {
    const waitForNote = (title, present = true) => page.waitForFunction(
      (t, want) => [...document.querySelectorAll('.note-title')].some(el => el.textContent === t) === want,
      { timeout: 10000 }, title, present,
    );
    // Wait for the list to be redrawn: the old rows go when the new answer arrives
    const markRows = () => page.evaluate(() => { window.e2eOldRows = [...document.getElementById('note-list').children]; });
    const waitForRedraw = () => page.waitForFunction(
      () => window.e2eOldRows.every(row => !row.isConnected), { timeout: 10000 });
    const clickEditorButton = (text) => page.evaluate((t) => {
      [...document.querySelectorAll('.note-editor button')].find(b => b.textContent === t).click();
    }, text);
    const awaitNoteRequest = (method) => page.waitForResponse(
      r => r.request().method() === method && r.url().includes('/api/workspace/notes'), { timeout: 10000 });

    await page.goto(`${baseUrl}/admin/workspace/notes.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.click('#new-note');
    await page.waitForSelector('.note-editor .note-title-input', { timeout: 5000 });
    await page.type('.note-editor .note-title-input', TEST_NOTE);
    await page.evaluate((tag, body) => {
      document.querySelector('.note-editor input[type=text]:not(.note-title-input)').value = tag;
      document.querySelector('.note-editor textarea').value = body;
    }, TEST_TAG, TEST_NOTE_BODY);
    const created = awaitNoteRequest('POST');
    await page.click('.note-editor button[type=submit]');
    const createRes = await created;
    if (!createRes.ok()) throw new Error(`create failed: HTTP ${createRes.status()}`);
    await waitForNote(TEST_NOTE);
    interact('Workspace note — created', true);

    await clickEditorButton('Preview');
    await page.waitForSelector('.note-editor .note-preview:not([hidden]) h1', { timeout: 5000 });
    await new Promise(r => setTimeout(r, 500));   // time for a broken image's onerror to fire, were it kept
    const preview = await page.evaluate(() => {
      const box = document.querySelector('.note-editor .note-preview');
      const good = box.querySelector('a[href="https://example.com"], a[href="https://example.com/"]');
      return {
        heading: box.querySelector('h1')?.textContent,
        script:  box.querySelector('script') !== null,
        onerror: box.querySelector('[onerror]') !== null,
        jsLink:  [...box.querySelectorAll('a')].some(a => /^\s*javascript:/i.test(a.getAttribute('href') || '')),
        xss:     window.e2eXss,
        goodRel: good?.getAttribute('rel'),
      };
    });
    interact('Workspace note — preview shows the heading', preview.heading === 'Heading', `h1 is "${preview.heading}"`);
    interact('Workspace note — preview drops hostile HTML',
      !preview.script && !preview.onerror && !preview.jsLink && preview.xss === undefined,
      JSON.stringify(preview));
    interact('Workspace note — links open with rel="noopener noreferrer"',
      preview.goodRel === 'noopener noreferrer', `rel is "${preview.goodRel}"`);

    const pinned = awaitNoteRequest('PATCH');
    await clickEditorButton('Pin');
    const pinRes = await pinned;
    if (!pinRes.ok() || (await pinRes.json()).pinned !== true) throw new Error(`pin failed: HTTP ${pinRes.status()}`);
    await page.waitForFunction((t) => {
      const title = [...document.querySelectorAll('.note-title')].find(el => el.textContent === t);
      return title?.closest('ul').previousElementSibling?.textContent === 'Pinned';
    }, { timeout: 10000 }, TEST_NOTE);
    interact('Workspace note — pinned', true);

    await markRows();
    await page.type('#note-search', 'Workspace note');
    await waitForRedraw();
    await waitForNote(TEST_NOTE);
    interact('Workspace note — found by search', true);

    // Clear the search first, so the tag filter is tested on its own
    await markRows();
    await page.$eval('#note-search', el => { el.value = ''; el.dispatchEvent(new Event('input')); });
    await waitForRedraw();
    await markRows();
    await page.evaluate((tag) => {
      const select = document.getElementById('note-tag-filter');
      select.value = [...select.options].find(o => o.textContent === tag).value;
      select.dispatchEvent(new Event('change'));
    }, TEST_TAG);
    await waitForRedraw();
    await waitForNote(TEST_NOTE);
    const allTagged = await page.evaluate((tag) => [...document.querySelectorAll('.note-row')]
      .every(row => [...row.querySelectorAll('.tag-chip')].some(c => c.textContent === tag)), TEST_TAG);
    interact('Workspace note — filtered by tag', allTagged, 'a note without the tag is listed');

    const deleted = awaitNoteRequest('DELETE');
    await page.click('.note-editor .btn-delete');   // the confirm() is accepted above
    const deleteRes = await deleted;
    if (!deleteRes.ok()) throw new Error(`delete failed: HTTP ${deleteRes.status()}`);
    await waitForNote(TEST_NOTE, false);
    await page.waitForFunction(() => !document.querySelector('.note-editor'), { timeout: 10000 });
    interact('Workspace note — deleted', true);
  } catch (e) {
    interact('Workspace note', false, e.message);
  }

  // ── Shared by I10 and I11: the Snippets and Bookmarks pages (#551) ──────
  const waitForRow = (selector, text, present = true) => page.waitForFunction(
    (sel, t, want) => [...document.querySelectorAll(sel)].some(el => el.textContent === t) === want,
    { timeout: 10000 }, selector, text, present,
  );
  const markList = (id) => page.evaluate((listId) => {
    window.e2eOldRows = [...document.getElementById(listId).children];
  }, id);
  const waitForListRedraw = () => page.waitForFunction(
    () => window.e2eOldRows.every(row => !row.isConnected), { timeout: 10000 });
  const awaitItemRequest = (method, path) => page.waitForResponse(
    r => r.request().method() === method && r.url().includes(`/api/workspace/${path}`), { timeout: 10000 });
  // Fills the editor's fields (by data-field) and its tags box
  const fillItemEditor = (values, tag) => page.evaluate((v, t) => {
    for (const [key, value] of Object.entries(v)) {
      const input = document.querySelector(`.item-editor [data-field="${key}"]`);
      input.value = value;
      input.dispatchEvent(new Event('input'));
    }
    if (t) document.querySelector('.item-editor input[type=text]:not([data-field])').value = t;
  }, values, tag);
  const chooseOption = (selectId, text) => page.evaluate((id, t) => {
    const select = document.getElementById(id);
    select.value = [...select.options].find(o => o.textContent === t).value;
    select.dispatchEvent(new Event('change'));
  }, selectId, text);

  // ── I10: a Workspace snippet from start to finish (#551) ─────────────────
  console.log('\n⌨ I10 — Workspace snippet');
  try {
    // Copy writes to the real clipboard; the test reads it back
    await browser.defaultBrowserContext().overridePermissions(new URL(baseUrl).origin, ['clipboard-read', 'clipboard-write', 'clipboard-sanitized-write']);
    await page.goto(`${baseUrl}/admin/workspace/snippets.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.bringToFront();
    await page.click('#new-snippet');
    await page.waitForSelector('.item-editor [data-field="title"]', { timeout: 5000 });
    await fillItemEditor({ title: TEST_SNIPPET, body: TEST_SNIPPET_BODY, language: 'bash' }, TEST_TAG);
    const created = awaitItemRequest('POST', 'snippets');
    await page.click('.item-editor button[type=submit]');
    const createRes = await created;
    if (!createRes.ok()) throw new Error(`create failed: HTTP ${createRes.status()}`);
    await waitForRow('.snippet-title', TEST_SNIPPET);
    interact('Workspace snippet — created', true);

    await new Promise(r => setTimeout(r, 500));   // time for a broken image's onerror to fire, were it kept
    const shown = await page.evaluate((t) => {
      const row = [...document.querySelectorAll('.snippet-row')].find(r => r.querySelector('.snippet-title').textContent === t);
      const pre = row.querySelector('pre.snippet-body');
      return {
        text:     pre.textContent,
        elements: pre.querySelectorAll('script, img').length,
        badge:    row.querySelector('.language-badge')?.textContent,
        xss:      window.e2eXss,
      };
    }, TEST_SNIPPET);
    interact('Workspace snippet — HTML shown literally, never run',
      shown.text === TEST_SNIPPET_BODY && shown.elements === 0 && shown.xss === undefined,
      JSON.stringify(shown));
    interact('Workspace snippet — language badge', shown.badge === 'bash', `badge is "${shown.badge}"`);

    await page.evaluate((t) => {
      [...document.querySelectorAll('.snippet-row')].find(r => r.querySelector('.snippet-title').textContent === t)
        .querySelector('.snippet-copy').click();
    }, TEST_SNIPPET);
    await waitForText(page, '#snippet-status', 'Copied');
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    interact('Workspace snippet — Copy puts the exact text on the clipboard', copied === TEST_SNIPPET_BODY,
      `clipboard has ${JSON.stringify(copied)}`);

    await markList('snippet-list');
    await page.type('#snippet-search', 'Workspace snippet');
    await waitForListRedraw();
    await waitForRow('.snippet-title', TEST_SNIPPET);
    interact('Workspace snippet — found by search', true);

    await chooseOption('snippet-language-filter', 'bash');
    const allBash = await page.evaluate(() => [...document.querySelectorAll('.snippet-row')]
      .every(row => row.querySelector('.language-badge')?.textContent === 'bash'));
    await waitForRow('.snippet-title', TEST_SNIPPET);
    interact('Workspace snippet — filtered by language', allBash, 'a snippet in another language is listed');
    await chooseOption('snippet-language-filter', 'All languages');

    await markList('snippet-list');
    await page.$eval('#snippet-search', el => { el.value = ''; el.dispatchEvent(new Event('input')); });
    await waitForListRedraw();
    await markList('snippet-list');
    await chooseOption('snippet-tag-filter', TEST_TAG);
    await waitForListRedraw();
    await waitForRow('.snippet-title', TEST_SNIPPET);
    const allTagged = await page.evaluate((tag) => [...document.querySelectorAll('.snippet-row')]
      .every(row => [...row.querySelectorAll('.tag-chip')].some(c => c.textContent === tag)), TEST_TAG);
    interact('Workspace snippet — filtered by tag', allTagged, 'a snippet without the tag is listed');

    // The editor is still open from saving
    const deleted = awaitItemRequest('DELETE', 'snippets');
    await page.click('.item-editor .btn-delete');   // the confirm() is accepted above
    const deleteRes = await deleted;
    if (!deleteRes.ok()) throw new Error(`delete failed: HTTP ${deleteRes.status()}`);
    await waitForRow('.snippet-title', TEST_SNIPPET, false);
    interact('Workspace snippet — deleted', true);
  } catch (e) {
    interact('Workspace snippet', false, e.message);
  }

  // ── I11: a Workspace bookmark from start to finish (#551) ────────────────
  console.log('\n🔖 I11 — Workspace bookmark');
  try {
    await page.goto(`${baseUrl}/admin/workspace/bookmarks.html`, { waitUntil: 'networkidle0', timeout: 20000 });

    // The API refuses a javascript: link outright
    const refused = await page.evaluate(async (token, title) => {
      const r = await fetch('/api/workspace/bookmarks', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, url: 'javascript:window.e2eXss=1' }),
      });
      return r.status;
    }, testToken, TEST_BOOKMARK);
    interact('Workspace bookmark — javascript: link refused with 400', refused === 400, `HTTP ${refused}`);

    await page.click('#new-bookmark');
    await page.waitForSelector('.item-editor [data-field="url"]', { timeout: 5000 });
    // The page says so too, before sending anything
    await fillItemEditor({ title: TEST_BOOKMARK, url: 'javascript:window.e2eXss=1' }, TEST_TAG);
    await page.click('.item-editor button[type=submit]');
    await waitForText(page, '.item-editor .form-error', 'http');
    interact('Workspace bookmark — page refuses a javascript: link', true);

    await fillItemEditor({ url: TEST_BOOKMARK_URL });
    const created = awaitItemRequest('POST', 'bookmarks');
    await page.click('.item-editor button[type=submit]');
    const createRes = await created;
    if (!createRes.ok()) throw new Error(`create failed: HTTP ${createRes.status()}`);
    await waitForRow('.bookmark-link', TEST_BOOKMARK);
    const link = await page.evaluate((t) => {
      const a = [...document.querySelectorAll('a.bookmark-link')].find(el => el.textContent === t);
      return {
        href:   a.getAttribute('href'),
        target: a.getAttribute('target'),
        rel:    a.getAttribute('rel'),
        group:  a.closest('ul').previousElementSibling?.textContent,
      };
    }, TEST_BOOKMARK);
    interact('Workspace bookmark — created under its tag', link.group === TEST_TAG, `under "${link.group}"`);
    interact('Workspace bookmark — opens in a new tab with rel="noopener noreferrer"',
      link.href === TEST_BOOKMARK_URL && link.target === '_blank' && link.rel === 'noopener noreferrer',
      JSON.stringify(link));

    await markList('bookmark-list');
    await page.type('#bookmark-search', 'e2e-bookmark');   // matches the link, not the title
    await waitForListRedraw();
    await waitForRow('.bookmark-link', TEST_BOOKMARK);
    interact('Workspace bookmark — found by search', true);

    const deleted = awaitItemRequest('DELETE', 'bookmarks');
    await page.click('.item-editor .btn-delete');
    const deleteRes = await deleted;
    if (!deleteRes.ok()) throw new Error(`delete failed: HTTP ${deleteRes.status()}`);
    await waitForRow('.bookmark-link', TEST_BOOKMARK, false);
    interact('Workspace bookmark — deleted', true);
  } catch (e) {
    interact('Workspace bookmark', false, e.message);
  }

  // ── I12: a Workspace routine from start to finish (#552) ─────────────────
  // Create → Run now → the task appears in Tasks with a routine badge → tick
  // it → next due moves on a month (from the due date, clamped to month end)
  // → pause and resume → delete. Run now is used rather than the daily job,
  // so the test doesn't depend on the time of day.
  console.log('\n↻ I12 — Workspace routine');
  try {
    const ukDay = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
    const today = ukDay(new Date());
    // The next due date a month on, as routineSchedule.js works it out
    const [y, m, d] = today.split('-').map(Number);
    const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    const nextMonth = new Date(Date.UTC(y, m, Math.min(d, lastDay)));
    const expectedNext = nextMonth.toISOString().slice(0, 10);
    const readRoutine = (title) => page.evaluate(async (token, t) => {
      const r = await fetch('/api/workspace/routines', { headers: { Authorization: `Bearer ${token}` } });
      return (await r.json()).find(x => x.title === t) || null;
    }, testToken, title);

    await page.goto(`${baseUrl}/admin/workspace/routines.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.click('#new-routine');
    await page.waitForSelector('.item-editor [data-field="interval_unit"]', { timeout: 5000 });
    await fillItemEditor({ title: TEST_ROUTINE, interval_count: '1', next_due: today, lead_days: '0' }, TEST_TAG);
    await page.select('.item-editor [data-field="interval_unit"]', 'month');
    const created = awaitItemRequest('POST', 'routines');
    await page.click('.item-editor button[type=submit]');
    const createRes = await created;
    if (!createRes.ok()) throw new Error(`create failed: HTTP ${createRes.status()} ${await createRes.text()}`);
    await waitForRow('.routine-title', TEST_ROUTINE);
    const shown = await page.evaluate((t) => {
      const row = [...document.querySelectorAll('.routine-row')].find(r => r.querySelector('.routine-title')?.textContent === t);
      return { interval: row.querySelector('.routine-interval')?.textContent, run: !!row.querySelector('.routine-run') };
    }, TEST_ROUTINE);
    interact('Workspace routine — created, shown as "Every month" with Run now', shown.interval === 'Every month' && shown.run, JSON.stringify(shown));

    const ran = awaitItemRequest('POST', 'routines/');
    await page.evaluate((t) => {
      const row = [...document.querySelectorAll('.routine-row')].find(r => r.querySelector('.routine-title')?.textContent === t);
      row.querySelector('.routine-run').click();
    }, TEST_ROUTINE);
    const runRes = await ran;
    const runBody = await runRes.json();
    interact('Workspace routine — Run now creates the task', runRes.status() === 201 && runBody.created === true
      && runBody.task?.due_date === today, `HTTP ${runRes.status()} ${JSON.stringify(runBody)}`);
    await page.waitForFunction((t) => {
      const row = [...document.querySelectorAll('.routine-row')].find(r => r.querySelector('.routine-title')?.textContent === t);
      return row && row.querySelector('.routine-task-link') && !row.querySelector('.routine-run');
    }, { timeout: 10000 }, TEST_ROUTINE);
    // A second Run now (straight to the API) must not make a second task
    const again = await page.evaluate(async (token, id) => {
      const r = await fetch(`/api/workspace/routines/${id}/run-now`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
      return { status: r.status, created: (await r.json()).created };
    }, testToken, runBody.routine.id);
    interact('Workspace routine — Run now again makes no second task', again.status === 200 && again.created === false, JSON.stringify(again));

    // The task is on the Tasks page, due today, with a routine badge
    await page.goto(`${baseUrl}/admin/workspace/tasks.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.waitForFunction((t) => [...document.querySelectorAll('.task-title')].filter(el => el.textContent === t).length === 1,
      { timeout: 10000 }, TEST_ROUTINE);
    const task = await page.evaluate((t) => {
      const title = [...document.querySelectorAll('.task-title')].find(el => el.textContent === t);
      const row = title.closest('li');
      return { group: title.closest('ul').previousElementSibling?.textContent, badge: row.querySelector('.routine-badge')?.textContent };
    }, TEST_ROUTINE);
    interact('Workspace routine — its task is in Tasks under Today, with a routine badge',
      task.group === 'Today' && task.badge === '↻ Routine', JSON.stringify(task));

    const ticked = page.waitForResponse(r => r.request().method() === 'PATCH' && r.url().includes('/api/workspace/tasks/'), { timeout: 10000 });
    await page.click(`input[aria-label="Done: ${TEST_ROUTINE}"]`);
    const tickRes = await ticked;
    if (!tickRes.ok()) throw new Error(`tick failed: HTTP ${tickRes.status()}`);
    const after = await readRoutine(TEST_ROUTINE);
    interact('Workspace routine — ticking the task moves next due on a month', after?.next_due === expectedNext
      && after.last_done_at && !after.open_task_id, `next_due ${after?.next_due}, expected ${expectedNext}`);

    await page.goto(`${baseUrl}/admin/workspace/routines.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    await waitForRow('.routine-title', TEST_ROUTINE);
    const paused = awaitItemRequest('PATCH', 'routines/');
    await page.evaluate((t) => {
      const row = [...document.querySelectorAll('.routine-row')].find(r => r.querySelector('.routine-title')?.textContent === t);
      row.querySelector('.routine-toggle').click();
    }, TEST_ROUTINE);
    if ((await (await paused).json()).active !== false) throw new Error('pause did not save');
    await page.waitForFunction((t) => {
      const row = [...document.querySelectorAll('.routine-row')].find(r => r.querySelector('.routine-title')?.textContent === t);
      return row?.classList.contains('is-paused') && row.querySelector('.routine-toggle')?.textContent === 'Resume';
    }, { timeout: 10000 }, TEST_ROUTINE);
    const resumed = awaitItemRequest('PATCH', 'routines/');
    await page.evaluate((t) => {
      const row = [...document.querySelectorAll('.routine-row')].find(r => r.querySelector('.routine-title')?.textContent === t);
      row.querySelector('.routine-toggle').click();
    }, TEST_ROUTINE);
    if ((await (await resumed).json()).active !== true) throw new Error('resume did not save');
    interact('Workspace routine — paused and resumed', true);

    await page.evaluate((t) => {
      const row = [...document.querySelectorAll('.routine-row')].find(r => r.querySelector('.routine-title')?.textContent === t);
      row.querySelector('.routine-title').click();
    }, TEST_ROUTINE);
    await page.waitForSelector('.item-editor .btn-delete', { timeout: 5000 });
    const deleted = awaitItemRequest('DELETE', 'routines');
    await page.click('.item-editor .btn-delete');   // the confirm() is accepted above
    const deleteRes = await deleted;
    if (!deleteRes.ok()) throw new Error(`delete failed: HTTP ${deleteRes.status()}`);
    await waitForRow('.routine-title', TEST_ROUTINE, false);
    interact('Workspace routine — deleted', true);
  } catch (e) {
    interact('Workspace routine', false, e.message);
  }

  // ── I13: installable app — the service worker on admin pages (#549) ─────
  // After every admin page above ran with the worker active: it controls the
  // admin, keeps one cache named portfolio-<version>, and that cache holds no
  // admin page and no API response outside the public allow-list. Headless
  // Chrome fires no beforeinstallprompt, so the Install app button stays hidden.
  console.log('\n📲 I13 — installable app: service worker and caches');
  try {
    consoleErrors.length = 0;
    for (const path of ['/admin/', '/admin/posts.html', '/admin/workspace/tasks.html']) {
      await page.goto(`${baseUrl}${path}`, { waitUntil: 'networkidle0', timeout: 20000 });
    }
    const controlled = await page.waitForFunction(
      () => Boolean(navigator.serviceWorker && navigator.serviceWorker.controller), { timeout: 10000 },
    ).then(() => true).catch(() => false);
    interact('Installable app — the service worker controls the admin', controlled);

    await page.addScriptTag({ url: `${baseUrl}/resources/js/sw-rules.js` });
    const cacheState = await page.evaluate(async () => {
      const keys = await caches.keys();
      const urls = [];
      for (const name of keys) {
        for (const req of await (await caches.open(name)).keys()) urls.push(req.url);
      }
      const origin = location.origin;
      const forbidden = urls.filter((url) => {
        const path = new URL(url).pathname;
        if (path === '/admin' || path.startsWith('/admin/')) return true;
        if (path.startsWith('/api/')) return PortfolioSw.classify({ method: 'GET', url, origin }) !== 'public-api';
        return false;
      });
      return { keys, count: urls.length, forbidden };
    });
    interact('Installable app — exactly one cache, named portfolio-<version>',
      cacheState.keys.length === 1 && cacheState.keys[0].startsWith('portfolio-'), JSON.stringify(cacheState.keys));
    interact('Installable app — no admin page or non-public API response is cached',
      cacheState.forbidden.length === 0, `${cacheState.forbidden.length} of ${cacheState.count}: ${cacheState.forbidden.slice(0, 5).join(', ')}`);

    // The dashboard has no install button: it lives on Settings → This device
    await page.goto(`${baseUrl}/admin/`, { waitUntil: 'networkidle0', timeout: 20000 });
    interact('Installable app — the dashboard has no install button',
      await page.$('#install-app-btn') === null);

    const INSTALL_TEXT = {
      installed: "Installed — you're using the app.",
      ready: 'Ready to install on this device.',
      dismissed: "Not installed — you can install it from Chrome's menu.",
      unavailable: "To install, open this page in Chrome on your phone, or use your browser's Install option.",
    };
    const readCard = () => page.evaluate(() => {
      const card = document.getElementById('device-card');
      const btn = document.getElementById('install-app-btn');
      return {
        title: card && card.querySelector('h2.admin-card-title')?.textContent.trim(),
        status: document.getElementById('install-status')?.textContent.trim(),
        buttonShown: Boolean(btn && !btn.hidden && btn.offsetParent !== null),
      };
    });
    // Headless Chrome fires no beforeinstallprompt: the card explains how to install
    await page.goto(`${baseUrl}/admin/settings.html`, { waitUntil: 'networkidle0', timeout: 20000 });
    const idle = await readCard();
    interact('Installable app — Settings has the This device card, with no offer the install hint and no button',
      idle.title === 'This device' && idle.status === INSTALL_TEXT.unavailable && !idle.buttonShown, JSON.stringify(idle));

    // A stand-in for the browser's install offer (outcome given per run)
    const offerInstall = (outcome) => page.evaluate(async (outcome) => {
      const event = new Event('beforeinstallprompt', { cancelable: true });
      window.e2eInstallPrompts = 0;
      event.prompt = () => { window.e2eInstallPrompts++; };
      event.userChoice = Promise.resolve({ outcome });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    }, outcome);
    const prevented = await offerInstall('dismissed');
    const ready = await readCard();
    await page.click('#install-app-btn');
    await page.waitForFunction((t) => document.getElementById('install-status').textContent.trim() === t, { timeout: 3000 }, INSTALL_TEXT.dismissed).catch(() => {});
    const dismissed = { ...(await readCard()), prompts: await page.evaluate(() => window.e2eInstallPrompts) };
    interact('Installable app — an offer shows Install app; a click prompts once, then "Not installed" with no button',
      prevented && ready.buttonShown && ready.status === INSTALL_TEXT.ready
        && dismissed.prompts === 1 && !dismissed.buttonShown && dismissed.status === INSTALL_TEXT.dismissed,
      JSON.stringify({ prevented, ready, dismissed }));

    await offerInstall('accepted');
    await page.click('#install-app-btn');
    await page.waitForFunction((t) => document.getElementById('install-status').textContent.trim() === t, { timeout: 3000 }, INSTALL_TEXT.installed).catch(() => {});
    const accepted = await readCard();
    interact('Installable app — an accepted offer shows "Installed" with no button',
      accepted.status === INSTALL_TEXT.installed && !accepted.buttonShown, JSON.stringify(accepted));
    interact('Installable app — no console errors on the admin pages', consoleErrors.length === 0, consoleErrors.join('; '));
  } catch (e) {
    interact('Installable app', false, e.message);
  }

  // ── I15 (#549): push notifications. Its own page and request interception, so
  // the shared handler above is not edited. POST /api/push/test is ALWAYS
  // answered here (a real one would notify the owner's phone), and so is the
  // switch's first save; the magic-link verify is answered too (a real one would
  // raise a login alert). The stub device's push host, push.invalid, never resolves.
  console.log('\n📣 I15 — push notifications');
  {
    const { createECDH, randomBytes, createHash } = await import('node:crypto');
    // A fresh browser profile: the shared one is logged in by the blocks above,
    // and (i) needs a logged-out start (first dev deploy of #711 failed on this).
    // --ignore-certificate-errors is browser-wide, so the dev cert still passes.
    const pushContext = await browser.createBrowserContext();
    const pushPage = await pushContext.newPage();
    const ecdh = createECDH('prime256v1'); ecdh.generateKeys();
    const stub = {
      endpoint: `https://push.invalid/e2e-${Date.now()}`,
      keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
    };
    const stubHash = createHash('sha256').update(stub.endpoint, 'utf8').digest('hex').slice(0, 16);
    const PUSH_TEXT = {
      unsupported: "This browser can't receive notifications.",
      notConfigured: "Push isn't set up on this server yet.",
      denied: 'Notifications are blocked for this site. Allow them in the browser\'s site settings, then try again.',
      off: 'Notifications are off on this device.',
      on: 'Notifications are on for this device.',
      removed: 'This device was removed from the list. Enable to turn notifications back on.',
    };
    const pushRequests = [];   // every /api/push/* request the page made: "METHOD path"
    const passedTest = [];     // POST /api/push/test requests that reached the backend (must stay empty)
    const settingsPuts = [];   // intercepted PUT bodies
    let interceptSettingsPut = false;
    const verifyBodies = [];
    let auditStub = null;
    const pushErrors = [];
    const api = (method, path, body) => pushPage.evaluate(async ({ method, path, body }) => {
      const res = await fetch(path, {
        method, headers: { Authorization: `Bearer ${localStorage.getItem('adminToken')}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      let json = null;
      try { json = await res.json(); } catch {}
      return { status: res.status, cacheControl: res.headers.get('cache-control'), json };
    }, { method, path, body });

    try {
      await pushPage.setRequestInterception(true);
      pushPage.on('request', (req) => {
        const url = new URL(req.url());
        if (url.pathname.startsWith('/api/push/')) pushRequests.push(`${req.method()} ${url.pathname}`);
        if (url.pathname === '/api/debug/errors') return req.respond({ status: 204, body: '' });
        if (req.method() === 'POST' && url.pathname === '/api/push/test') {
          return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({
            status: 'sent', sent: 1, failed: 1, removed: 0,
            results: [{ id: 'x', label: '<img src=x onerror=window.__pushXss=1>', result: 'failed', status: 500, reason: 'http-500' }],
          }) });
        }
        if (interceptSettingsPut && req.method() === 'PUT' && url.pathname === '/api/push/settings') {
          settingsPuts.push(req.postData() || '');
          const body = JSON.parse(req.postData() || '{}');
          return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ loginAlerts: body.loginAlerts, source: 'db' }) });
        }
        if (req.method() === 'POST' && url.pathname === '/api/auth/email/verify') {
          verifyBodies.push(req.postData() || '');
          return req.respond({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'Invalid or expired link' }) });
        }
        if (auditStub && req.method() === 'GET' && url.pathname === '/api/audit') {
          return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(auditStub) });
        }
        if (req.method() === 'POST' && url.pathname === '/api/push/test') passedTest.push(url.pathname);
        req.continue();
      });
      pushPage.on('console', (msg) => { if (msg.type() === 'error') pushErrors.push(msg.text()); });
      pushPage.on('pageerror', (err) => pushErrors.push(err.message));
      pushPage.on('dialog', async (d) => { await d.accept(); });

      // (i) Return to the page after login: first with no token
      await pushPage.goto(`${baseUrl}/admin/settings.html`, { waitUntil: 'networkidle0', timeout: 20000 });
      await pushPage.waitForFunction(() => location.pathname === '/login/', { timeout: 8000 }).catch(() => {});
      const loginUrl = new URL(pushPage.url());
      interact('Push I15 (i) — a logged-out admin page goes to /login/?next=<that page>',
        loginUrl.pathname === '/login/' && loginUrl.search === '?next=%2Fadmin%2Fsettings.html', pushPage.url());

      // The magic link is unaffected (fragment, then the legacy query form)
      await pushPage.goto(`${baseUrl}/login/#token=e2e-not-a-token`, { waitUntil: 'networkidle0', timeout: 20000 });
      await pushPage.waitForFunction(() => /Invalid or expired link/.test(document.getElementById('verify-status')?.textContent || ''), { timeout: 8000 }).catch(() => {});
      const frag = { url: pushPage.url(), status: await pushPage.$eval('#verify-status', (e) => e.textContent.trim()).catch(() => '') };
      interact('Push I15 (i) — #token= is still sent in the body, cleared from the address bar, and an error shown',
        verifyBodies[0] === JSON.stringify({ token: 'e2e-not-a-token' }) && !frag.url.includes('e2e-not-a-token') && /Invalid or expired link/.test(frag.status),
        JSON.stringify({ verifyBodies, frag }));
      await pushPage.goto(`${baseUrl}/login/?token=e2e-not-a-token&next=/admin/posts.html`, { waitUntil: 'networkidle0', timeout: 20000 });
      await pushPage.waitForFunction(() => /Invalid or expired link/.test(document.getElementById('verify-status')?.textContent || ''), { timeout: 8000 }).catch(() => {});
      interact('Push I15 (i) — the legacy ?token= is still sent and cleared from the address bar',
        verifyBodies.length === 2 && verifyBodies[1] === JSON.stringify({ token: 'e2e-not-a-token' }) && !pushPage.url().includes('e2e-not-a-token'),
        JSON.stringify({ verifyBodies, url: pushPage.url() }));

      // Logged in: ?next= is followed for a same-origin path, refused for anything else
      await pushPage.evaluate((t) => localStorage.setItem('adminToken', t), testToken);
      await pushPage.goto(`${baseUrl}/login/?next=/admin/settings.html`, { waitUntil: 'networkidle0', timeout: 20000 });
      interact('Push I15 (i) — /login/?next=/admin/settings.html lands on Settings when logged in',
        new URL(pushPage.url()).pathname === '/admin/settings.html', pushPage.url());
      const hostile = {};
      // Final review C1: dot-segments that normalise to //host, sent encoded so they arrive as typed
      const dotted = ['/.//evil.example', '/a/..//evil.example', '/%2e//evil.example', '/%2E%2E//evil.example', '/./\\evil.example'].map(encodeURIComponent);
      for (const next of ['//evil.example', 'https://evil.example/', '%2F%5Cevil.example', 'javascript:alert(1)', ...dotted]) {
        await pushPage.goto(`${baseUrl}/login/?next=${next}`, { waitUntil: 'networkidle0', timeout: 20000 });
        const u = new URL(pushPage.url());
        hostile[next] = `${u.origin === new URL(baseUrl).origin ? '' : u.origin}${u.pathname}`;
      }
      interact('Push I15 (i) — a hostile ?next= lands on /admin/ on this site',
        Object.values(hostile).every((p) => p === '/admin/'), JSON.stringify(hostile));

      // (a) Dashboard load: no subscription in headless Chrome → nothing registered
      pushRequests.length = 0;
      await pushPage.goto(`${baseUrl}/admin/`, { waitUntil: 'networkidle0', timeout: 20000 });
      interact('Push I15 (a) — the dashboard registers nothing when this browser has no subscription',
        !pushRequests.includes('POST /api/push/subscribe'), JSON.stringify(pushRequests));

      // (b) Settings: the This device push status and the Notifications card
      await pushPage.goto(`${baseUrl}/admin/settings.html`, { waitUntil: 'networkidle0', timeout: 20000 });
      await pushPage.waitForFunction(() => (document.getElementById('push-status')?.textContent || '').trim().length > 0, { timeout: 8000 }).catch(() => {});
      const settingsView = await pushPage.evaluate(() => ({
        inCard: Boolean(document.querySelector('#device-card #device-push #push-status')),
        status: document.getElementById('push-status')?.textContent.trim(),
        intro: document.querySelector('#notifications-card')?.textContent || '',
      }));
      interact('Push I15 (b) — Settings shows the push status in This device and the Notifications card',
        settingsView.inCard && Object.values(PUSH_TEXT).includes(settingsView.status) && settingsView.intro.includes('These settings apply to every device.'),
        JSON.stringify(settingsView));

      // (c) Public key, real API
      const pk = await api('GET', '/api/push/public-key');
      interact('Push I15 (c) — GET /api/push/public-key answers, no-store, configured is a boolean',
        pk.status === 200 && pk.cacheControl === 'no-store' && typeof pk.json?.configured === 'boolean', JSON.stringify(pk));

      if (pk.json?.configured !== true) {
        interact('Push I15 (d) — subscribe (push not configured on this site — set VAPID keys (RUNBOOK §15))', true);
        interact('Push I15 (e) — remove (push not configured on this site — set VAPID keys (RUNBOOK §15))', true);
      } else {
        // (d) Subscribe, real API; the list shows the hash, never the endpoint or keys
        const sub = await api('POST', '/api/push/subscribe', stub);
        await pushPage.goto(`${baseUrl}/admin/settings.html`, { waitUntil: 'networkidle0', timeout: 20000 });
        await pushPage.waitForSelector('.push-device-row', { timeout: 8000 }).catch(() => {});
        const rowId = await pushPage.$$eval('.push-device-row', (rows, h) => rows.find((r) => r.dataset.hash === h)?.dataset.id ?? null, stubHash);
        const html = await pushPage.content();
        interact('Push I15 (d) — a subscribed device is listed, with neither its endpoint nor its key in the page',
          sub.status === 201 && Boolean(rowId) && !html.includes('push.invalid') && !html.includes(stub.keys.p256dh), JSON.stringify({ sub: sub.status, rowId }));

        // (e) Remove through the UI
        if (rowId) {
          await pushPage.click(`.push-device-row[data-id="${rowId}"] .push-device-remove`);
          await pushPage.waitForFunction((id) => !document.querySelector(`.push-device-row[data-id="${id}"]`), { timeout: 8000 }, rowId).catch(() => {});
        }
        const gone = await pushPage.$(`.push-device-row[data-id="${rowId}"]`) === null;
        const listed = await api('GET', '/api/push/devices');
        interact('Push I15 (e) — Remove takes the device off the page and the server',
          Boolean(rowId) && gone && !(listed.json?.devices || []).some((d) => d.endpointHash === stubHash), JSON.stringify({ gone, n: listed.json?.devices?.length }));
      }

      // (f) Send test, intercepted: a hostile label never becomes markup
      await pushPage.click('#push-test-btn');
      await pushPage.waitForFunction(() => /Sent to/.test(document.getElementById('push-test-result')?.textContent || ''), { timeout: 8000 }).catch(() => {});
      const testView = await pushPage.evaluate(() => ({
        text: document.getElementById('push-test-result')?.textContent.trim(),
        xss: window.__pushXss, imgs: document.querySelectorAll('#notifications-card img').length,
      }));
      interact('Push I15 (f) — Send test reports "Sent to 1 device, 1 failed"; nothing reaches the backend; a hostile label stays text',
        testView.text === 'Sent to 1 device, 1 failed' && testView.xss === undefined && testView.imgs === 0 && passedTest.length === 0, JSON.stringify({ testView, passedTest }));

      // (g) The switch: shows the real value; a change sends exactly { loginAlerts }
      const real = await api('GET', '/api/push/settings');
      const shown = await pushPage.$eval('#push-login-alerts', (el) => el.checked);
      interact('Push I15 (g) — the Login alerts switch shows the saved value', typeof real.json?.loginAlerts === 'boolean' && shown === real.json.loginAlerts,
        JSON.stringify({ real: real.json, shown }));
      interceptSettingsPut = true;
      const flip = await flipSwitch(pushPage, '#push-login-alerts');
      interceptSettingsPut = false;
      const restore = await api('PUT', '/api/push/settings', { loginAlerts: real.json?.loginAlerts });
      interact('Push I15 (g) — a change sends exactly { loginAlerts: <new> }; the real value is put back unchanged',
        settingsPuts.length === 1 && settingsPuts[0] === JSON.stringify({ loginAlerts: !real.json?.loginAlerts })
          && restore.status === 200 && restore.json?.loginAlerts === real.json?.loginAlerts, JSON.stringify({ settingsPuts, flip, restore }));

      // (j) The Activity page shows the full blocked address as text
      auditStub = [{ id: 'p1', action: 'auth.login_blocked', entity_type: null, entity_id: null, ip: '203.0.113.7', created_at: new Date().toISOString(), username: null,
        detail: { method: 'email_magic_link', reason: 'not_admin_email', email: 'a***@e***.com', email_full: '<img src=x onerror=window.__auditXss=1>@evil.example' } }];
      await pushPage.goto(`${baseUrl}/admin/activity.html`, { waitUntil: 'networkidle0', timeout: 20000 });
      await pushPage.waitForFunction(() => /submitted/.test(document.getElementById('activity-tbody')?.textContent || ''), { timeout: 8000 }).catch(() => {});
      const auditView = await pushPage.evaluate(() => ({
        text: document.querySelector('#activity-tbody td.activity-detail')?.textContent || '',
        imgs: document.querySelectorAll('#activity-tbody img').length, xss: window.__auditXss,
      }));
      interact('Push I15 (j) — Activity shows "submitted <full address>" as text, never markup',
        auditView.text.includes('submitted <img src=x onerror=window.__auditXss=1>@evil.example') && auditView.imgs === 0 && auditView.xss === undefined,
        JSON.stringify(auditView));
      auditStub = null;

      // (h) No console errors (the logged-out load's expected 401s are left out)
      const realPushErrors = pushErrors.filter((e) => !e.includes('zlib') && !/401|Unauthorized/.test(e) && !/status of 400/.test(e));
      interact('Push I15 (h) — no console errors on these pages', realPushErrors.length === 0, realPushErrors.join('; '));
    } catch (e) {
      interact('Push notifications (I15)', false, e.message);
    } finally {
      try {
        const list = await api('GET', '/api/push/devices');
        for (const d of list.json?.devices || []) {
          if (d.endpointHash === stubHash) await api('DELETE', `/api/push/devices/${d.id}`);
        }
      } catch {}
      await pushPage.close().catch(() => {});
      await pushContext.close().catch(() => {});
    }
  }

  // ── I17 (#714): the header logo and name link to the homepage ──────────────
  // One admin page and one Workspace page, in the shared logged-in browser.
  // The logo is the one link in the tab order (the name's link is hidden from
  // the keyboard and screen readers), the first Tab reaches it with a visible
  // focus ring, and Enter goes to the public homepage.
  console.log('\n🏠 I17 — header home link');
  try {
    await page.setViewport({ width: 800, height: 600 });
    for (const path of ['/admin/posts.html', '/admin/workspace/notes.html']) {
      await page.goto(`${baseUrl}${path}`, { waitUntil: 'networkidle0', timeout: 20000 });
      const header = await page.evaluate(() => {
        const links = [...document.querySelectorAll('body > header a')].map((a) => ({
          href: a.getAttribute('href'), text: a.textContent.trim(), tab: a.tabIndex, hidden: a.getAttribute('aria-hidden'),
          heading: a.parentElement.tagName,
        }));
        const label = document.querySelector('.nav-toggle-label');
        return { links, labelInLink: Boolean(label && label.closest('a')) };
      });
      const [logo, name] = header.links;
      interact(`Header home link — ${path}: A|K and Andy | Keys link to /, only A|K in the tab order`,
        header.links.length === 2 && logo.href === '/' && logo.text === 'A|K' && logo.heading === 'H1' && logo.tab === 0 && logo.hidden === null
          && name.href === '/' && name.text === 'Andy | Keys' && name.heading === 'H2' && name.tab === -1 && name.hidden === 'true',
        JSON.stringify(header.links));
      interact(`Header home link — ${path}: the menu button's A|K is not inside a link`, !header.labelInLink);

      await page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); });
      await page.keyboard.press('Tab');
      const focus = await page.evaluate(() => {
        const el = document.activeElement;
        const s = getComputedStyle(el);
        return {
          isLogo: el.matches('body > header h1 a.header-home'), focusVisible: el.matches(':focus-visible'),
          outline: `${s.outlineStyle} ${s.outlineWidth}`, cursor: s.cursor,
        };
      });
      interact(`Header home link — ${path}: the first Tab reaches it with a visible focus ring`,
        focus.isLogo && focus.focusVisible && focus.outline !== 'none 0px' && !focus.outline.startsWith('none') && focus.cursor === 'pointer',
        JSON.stringify(focus));
    }
    // Enter on the logo itself follows it home (focus() throws if there is no
    // such link, so another focused link to / cannot pass this)
    await page.focus('body > header h1 a.header-home');
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 20000 }),
      page.keyboard.press('Enter'),
    ]);
    const landed = new URL(page.url()).pathname;
    interact('Header home link — Enter on it goes to the homepage', landed === '/', `landed at ${page.url()}`);
  } catch (e) {
    interact('Header home link (I17)', false, e.message);
  }

  // ── I18 (#549 part 3): reminder times and the notification switches ──────
  // Its own page (the shared page's request handler is not edited) in the
  // logged-in default context. Its task and routine are due in 2099, so no
  // reminder can ever fire. Only ONE real setting is saved, Deploy results, on
  // dev only, and it is put back in `finally`; on prod, and for every other
  // switch and time save, the request is answered here, so this block can never
  // cause a real reminder push or leave prod's deploy pushes off.
  console.log('\n🔔 I18 — reminder times and notification switches');
  {
    const remPage = await browser.newPage();
    const settingsPuts = [];
    let interceptSettings = false;
    let holdSettings = null;   // (d) answers a held save itself: called with the request
    const remErrors = [];
    let realDeploy = null;
    const realPuts = [];   // settings PUTs from the page that reached the server
    let siteEnv = null;
    let changedDeploy = false;
    const ids = { task: null, routine: null };
    const api = (method, path, body) => remPage.evaluate(async ({ method, path, body, token }) => {
      const res = await fetch(path, {
        method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      let json = null;
      try { json = await res.json(); } catch {}
      return { status: res.status, json };
    }, { method, path, body, token: testToken });
    try {
      await remPage.setRequestInterception(true);
      remPage.on('request', (req) => {
        const url = new URL(req.url());
        if (url.pathname === '/api/debug/errors') return req.respond({ status: 204, body: '' });
        if (holdSettings && req.method() === 'PUT' && url.pathname === '/api/push/settings') return holdSettings(req);
        if (!interceptSettings && req.method() === 'PUT' && url.pathname === '/api/push/settings') realPuts.push(req.postData() || '');
        if (interceptSettings && req.method() === 'PUT' && url.pathname === '/api/push/settings') {
          const body = req.postData() || '{}';
          settingsPuts.push(body);
          return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...JSON.parse(body), source: 'db' }) });
        }
        req.continue();
      });
      remPage.on('console', (msg) => { if (msg.type() === 'error') remErrors.push(msg.text()); });
      remPage.on('pageerror', (err) => remErrors.push(err.message));
      remPage.on('dialog', async (d) => { await d.accept(); });
      await remPage.goto(`${baseUrl}/admin/workspace/tasks.html`, { waitUntil: 'networkidle0', timeout: 20000 });

      // (a) Task form: due 2099-12-31 with a reminder at 09:15
      await remPage.type('#new-task-title', TEST_REMINDER_TASK);
      await remPage.evaluate(() => {
        const form = document.getElementById('new-task');
        form.querySelector('details').open = true;
        form.querySelector('input[type=date]').value = '2099-12-31';
        form.querySelector('input[type=time]').value = '09:15';
      });
      const created = remPage.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/api/workspace/tasks'), { timeout: 10000 });
      await remPage.click('#new-task button[type=submit]');
      const createdTask = await (await created).json();
      ids.task = createdTask.id;
      await remPage.waitForFunction((t) => [...document.querySelectorAll('.task-title')].some((el) => el.textContent === t), { timeout: 10000 }, TEST_REMINDER_TASK);
      const rowReminder = await remPage.evaluate((t) => {
        const row = [...document.querySelectorAll('.task-title')].find((el) => el.textContent === t).closest('li');
        return row.querySelector('.task-reminder')?.textContent ?? null;
      }, TEST_REMINDER_TASK);
      const saved = await api('GET', `/api/workspace/tasks/${ids.task}`);
      interact('Reminders I18 (a) — a task saved with a reminder shows "Reminder 09:15" and the API has 09:15',
        rowReminder === 'Reminder 09:15' && saved.json?.reminder_time === '09:15', JSON.stringify({ rowReminder, api: saved.json?.reminder_time }));

      // ... and clearing it in the edit form saves null
      await remPage.evaluate((t) => [...document.querySelectorAll('.task-title')].find((el) => el.textContent === t).click(), TEST_REMINDER_TASK);
      await remPage.waitForSelector('.task-editor input[type=time]', { timeout: 5000 });
      await remPage.evaluate(() => { document.querySelector('.task-editor input[type=time]').value = ''; });
      const patched = remPage.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes(`/api/workspace/tasks/${ids.task}`), { timeout: 10000 });
      await remPage.click('.task-editor button[type=submit]');
      const patchedTask = await (await patched).json();
      interact('Reminders I18 (a) — clearing the time in the edit form saves null', patchedTask.reminder_time === null, JSON.stringify(patchedTask.reminder_time));

      // (b) Routine form: next due 2099-12-31 with a reminder at 07:00
      await remPage.goto(`${baseUrl}/admin/workspace/routines.html`, { waitUntil: 'networkidle0', timeout: 20000 });
      await remPage.click('#new-routine');
      await remPage.waitForSelector('.item-editor [data-field="reminder_time"]', { timeout: 5000 });
      await remPage.evaluate((title) => {
        const set = (key, value) => {
          const input = document.querySelector(`.item-editor [data-field="${key}"]`);
          input.value = value;
          input.dispatchEvent(new Event('input'));
        };
        set('title', title); set('interval_count', '1'); set('next_due', '2099-12-31'); set('lead_days', '0'); set('reminder_time', '07:00');
      }, TEST_REMINDER_ROUTINE);
      const routineSaved = remPage.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/api/workspace/routines'), { timeout: 10000 });
      await remPage.click('.item-editor button[type=submit]');
      const routineBody = await (await routineSaved).json();
      ids.routine = routineBody.id;
      await remPage.waitForFunction((t) => [...document.querySelectorAll('.routine-title')].some((el) => el.textContent === t), { timeout: 10000 }, TEST_REMINDER_ROUTINE);
      const routineLine = await remPage.evaluate((t) => {
        const row = [...document.querySelectorAll('.routine-row')].find((r) => r.querySelector('.routine-title')?.textContent === t);
        return row?.querySelector('.routine-schedule')?.textContent ?? '';
      }, TEST_REMINDER_ROUTINE);
      interact('Reminders I18 (b) — a routine saved with a reminder shows "Reminder 07:00"',
        routineBody.reminder_time === '07:00' && routineLine.includes('Reminder 07:00'), JSON.stringify({ api: routineBody.reminder_time, routineLine }));

      // (c) Settings: each new control shows the saved value
      siteEnv = (await api('GET', '/api/deploy/status')).json?.env ?? null;
      const real = await api('GET', '/api/push/settings');
      realDeploy = real.json?.deployResults;
      await remPage.goto(`${baseUrl}/admin/settings.html`, { waitUntil: 'networkidle0', timeout: 20000 });
      await remPage.waitForFunction(() => document.querySelectorAll('[data-push-setting]').length >= 7, { timeout: 8000 }).catch(() => {});
      const shown = await remPage.evaluate(() => Object.fromEntries([...document.querySelectorAll('[data-push-setting]')]
        .map((el) => [el.dataset.pushSetting, el.type === 'checkbox' ? el.checked : el.value])));
      const fields = ['morningSummary', 'summaryTime', 'taskReminders', 'routineEvents', 'overdueEvents', 'deployResults', 'loginAlerts'];
      interact('Reminders I18 (c) — every notification control shows the saved value',
        real.status === 200 && fields.every((f) => shown[f] === real.json[f]), JSON.stringify({ shown, real: real.json }));

      // (d) Intercepted saves send exactly the one field changed
      interceptSettings = true;
      await flipSwitch(remPage, '#push-task-reminders');
      // The time box, typed into on desktop Chrome/Edge: each part typed fires
      // `change` with a complete value (07:30 → 01:30 → 12:30 …). Nothing may be
      // saved mid-edit and the box must keep focus; one save, of the final value,
      // when it loses focus.
      const midEdit = await remPage.evaluate(async () => {
        const t = document.getElementById('push-summary-time');
        t.focus();
        for (const v of ['01:00', '12:00', '12:45']) {
          t.value = v;
          t.dispatchEvent(new Event('input', { bubbles: true }));
          t.dispatchEvent(new Event('change', { bubbles: true }));
          await new Promise((r) => setTimeout(r, 150));
        }
        return { focused: document.activeElement === t, disabled: t.disabled };
      });
      const putsMidEdit = settingsPuts.length;
      await remPage.evaluate(() => document.getElementById('push-summary-time').blur());
      await new Promise((r) => setTimeout(r, 800));
      await remPage.waitForFunction(() => !document.getElementById('push-summary-time').disabled, { timeout: 8000 }).catch(() => {});
      interceptSettings = false;
      interact('Reminders I18 (d) — a switch sends exactly { taskReminders: <flipped> }',
        settingsPuts[0] === JSON.stringify({ taskReminders: !real.json?.taskReminders }), JSON.stringify(settingsPuts));
      interact('Reminders I18 (d) — typing a time part by part saves nothing and keeps focus; leaving the box saves once, { summaryTime: "12:45" }',
        putsMidEdit === 1 && midEdit.focused && !midEdit.disabled
          && settingsPuts.length === 2 && settingsPuts[1] === JSON.stringify({ summaryTime: '12:45' }),
        JSON.stringify({ putsMidEdit, midEdit, settingsPuts }));

      // A switch is locked while its save is in flight: a second quick flip was
      // dropped, leaving the page and the server disagreeing. All answered here.
      const held = [];
      holdSettings = (req) => { held.push(req); };
      const overdue = '#push-overdue-events';
      const switchState = () => remPage.$eval(overdue, (el) => ({ checked: el.checked, disabled: el.disabled }));
      const atStart = await switchState();
      await clickCentred(remPage, overdue);
      for (let i = 0; i < 40 && held.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
      const inFlight = await switchState();
      await remPage.click(overdue);   // the second quick flip
      const afterSecond = await switchState();
      await held[0]?.respond({ status: 200, contentType: 'application/json', body: held[0].postData() });
      await remPage.waitForFunction((sel) => !document.querySelector(sel).disabled, { timeout: 8000 }, overdue).catch(() => {});
      await new Promise((r) => setTimeout(r, 200));
      const settled = await switchState();
      interact('Reminders I18 (d) — a switch is locked while saving, so a quick second flip cannot be lost',
        held.length === 1 && inFlight.disabled && afterSecond.checked === !atStart.checked && settled.checked === !atStart.checked && !settled.disabled,
        JSON.stringify({ puts: held.map((r) => r.postData()), atStart, inFlight, afterSecond, settled }));

      // A refused save: the switch goes back to the saved value, with the reason shown
      const errorsBefore = remErrors.length;
      holdSettings = (req) => req.respond({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'E2E refused save' }) });
      await clickCentred(remPage, overdue);
      await remPage.waitForFunction(() => /E2E refused save/.test(document.getElementById('notifications-message')?.textContent || ''), { timeout: 8000 }).catch(() => {});
      const refused = await remPage.evaluate((sel) => ({ checked: document.querySelector(sel).checked, disabled: document.querySelector(sel).disabled,
        message: document.getElementById('notifications-message').textContent }), overdue);
      holdSettings = null;
      await new Promise((r) => setTimeout(r, 200));
      remErrors.splice(errorsBefore);   // the browser's own "500" line for the refusal above
      interact('Reminders I18 (d) — a refused save puts the switch back and says why',
        refused.checked === settled.checked && !refused.disabled && refused.message === 'E2E refused save', JSON.stringify({ settled, refused }));

      // (e) Deploy results. On dev: one real save, a reload shows it, put back in
      // finally. On prod the E2E runs at every deploy, so a run cut off before
      // `finally` would leave deploy pushes off: there the save is answered here.
      if (siteEnv === 'prod') {
        interceptSettings = true;
        const before = settingsPuts.length;
        await flipSwitch(remPage, '#push-deploy-results');
        interceptSettings = false;
        interact('Reminders I18 (e) — on prod the Deploy results switch sends { deployResults: <flipped> } (answered here, not saved)',
          settingsPuts.length === before + 1 && settingsPuts[before] === JSON.stringify({ deployResults: !realDeploy }), JSON.stringify(settingsPuts));
      } else {
        const realSave = remPage.waitForResponse((r) => r.request().method() === 'PUT' && r.url().includes('/api/push/settings'), { timeout: 10000 });
        await clickCentred(remPage, '#push-deploy-results');
        const realRes = await realSave;
        changedDeploy = true;
        await remPage.reload({ waitUntil: 'networkidle0', timeout: 20000 });
        await remPage.waitForFunction(() => document.querySelectorAll('[data-push-setting]').length >= 7, { timeout: 8000 }).catch(() => {});
        const afterReload = await remPage.$eval('#push-deploy-results', (el) => el.checked);
        interact('Reminders I18 (e) — the Deploy results switch saves for real and survives a reload',
          realRes.status() === 200 && afterReload === !realDeploy, JSON.stringify({ status: realRes.status(), afterReload, realDeploy }));
      }
      interact(`Reminders I18 (e) — on prod the page saves no real setting (site: ${siteEnv})`,
        siteEnv !== 'prod' || realPuts.length === 0, JSON.stringify(realPuts));

      // (f) No console errors on these pages
      const realErrors = remErrors.filter((e) => !e.includes('zlib'));
      interact('Reminders I18 (f) — no console errors on these pages', realErrors.length === 0, realErrors.join('; '));
    } catch (e) {
      interact('Reminder times and switches (I18)', false, e.message);
    } finally {
      try {
        if (changedDeploy && typeof realDeploy === 'boolean') {
          const restored = await api('PUT', '/api/push/settings', { deployResults: realDeploy });
          interact('Reminders I18 (e) — the real Deploy results value is put back', restored.status === 200 && restored.json?.deployResults === realDeploy,
            JSON.stringify(restored));
        }
        if (ids.task) await api('DELETE', `/api/workspace/tasks/${ids.task}`);
        if (ids.routine) await api('DELETE', `/api/workspace/routines/${ids.routine}`);
      } catch {}
      await remPage.close().catch(() => {});
    }
  }

  // ── I20 (#731): a trip, bookings across zones, the map, and delete ────────
  // Its own page in the logged-in default context. Map tiles and Nominatim are
  // answered here (a blank tile, fixed places), so the block never depends on
  // or sends anything to OpenStreetMap. The trip is in 2099 and the site's trip
  // reminders only ever go to confirmed bookings near now, so nothing is pushed.
  // Its trip is named "E2E trip I20"; `finally` and the suite's cleanup delete it.
  // Since #768 a booking is a list of segments: (b) adds a flight with two, (d)
  // edits them in the form (a 400 shown on its card; add, move up, delete),
  // (m) shifts it by +2 days and (n) adds a tour with day lines. The steps run
  // a, b, c, d, m, n, e, f, g, h, i (m and n came later; their letters stay
  // clear of the mail block's j, k and l).
  // (h) saves one real setting, the flight lead time, on dev only, and puts it
  // back in `finally`; on prod that save is answered here, as I18 (e) does.
  console.log('\n🧳 I20 — Trips');
  {
    const tripPage = await browser.newPage();
    const tripErrors = [];
    const dialogs = [];
    const placeQueries = [];
    const bookingPatches = [];
    const settingsPuts = [];   // (h): settings PUTs from the page
    let siteEnv = null;
    let realFlightLead = null;
    let changedLead = false;
    let tripId = null;
    const PLACES = {
      'Heathrow Airport, London': { display_name: 'Heathrow Airport, London, England', lat: '51.4700', lon: '-0.4543' },
      'JFK Airport, New York': { display_name: 'John F. Kennedy International Airport, New York, United States', lat: '40.6413', lon: '-73.7781' },
      'E2E Hotel, London': { display_name: 'E2E Hotel, Bath Road, London, England', lat: '51.4810', lon: '-0.4460' },
    };
    const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' };
    const STAY = 'Stay before the flight';
    const FLIGHT = 'Flight to New York';
    // A booking with several segments names each row "<title> · <segment>" (#768)
    const OUT = `${FLIGHT} · LHR → JFK`;
    const BACK = `${FLIGHT} · JFK → LHR`;
    const STATION = `${FLIGHT} · E2E Station`;
    const TOUR = 'E2E tour';
    let saw400 = false;   // (d): Chrome logs the refused request as a console error, which (i) expects once
    const api = (method, path, body) => tripPage.evaluate(async ({ method, path, body, token }) => {
      const res = await fetch(path, {
        method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      let json = null;
      try { json = await res.json(); } catch {}
      return { status: res.status, json };
    }, { method, path, body, token: testToken });
    const readBooking = async id => (await api('GET', `/api/trips/${tripId}`)).json?.bookings?.find(b => b.id === id);
    // Sets a form control the way typing would, so the form's listeners run
    const setField = (scope, name, value) => tripPage.$eval(`${scope} [name="${name}"]`, (input, v) => {
      input.value = v;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, value);
    // The n-th segment card of a booking form (1-based), in its order now
    const card = (scope, n) => `${scope} .trip-segment:nth-child(${n})`;
    // Looks the place up through the (answered) Nominatim search and picks the first match
    const findPlace = async (scope, which, address) => {
      await setField(scope, `${which}_address`, address);
      await clickCentred(tripPage, `${scope} [data-place="${which}"] .trip-place-find`);
      await tripPage.waitForSelector(`${scope} [data-place="${which}"] .trip-place-result`, { timeout: 8000 });
      await clickCentred(tripPage, `${scope} [data-place="${which}"] .trip-place-result`);
      await tripPage.waitForFunction((sel) => document.querySelector(sel)?.textContent.startsWith('On the map at'),
        { timeout: 5000 }, `${scope} [data-place="${which}"] .trip-point`);
    };
    // A booking is on the timeline when one of its parts has its Edit button:
    // "Edit <title>", or "Edit <title> · <segment>" with several segments (a
    // tour's stay nights carry no title line of their own)
    const timelineHas = (title, present = true) => tripPage.waitForFunction(
      (t, want) => [...document.querySelectorAll('#trip-timeline .trip-booking-edit')].some((b) => {
        const label = b.getAttribute('aria-label') || '';
        return label === `Edit ${t}` || label.startsWith(`Edit ${t} · `);
      }) === want,
      { timeout: 10000 }, title, present,
    );
    // Each day heading of the timeline with what is under it: titles, times,
    // the segment rows, and the tour-day blocks with their lines
    const readDays = () => tripPage.$$eval('#trip-timeline .trip-day-heading', hs => hs.map(h => {
      const list = h.nextElementSibling;
      const pick = (root, sel) => [...root.querySelectorAll(sel)].map(el => el.textContent);
      return {
        heading: h.textContent, titles: pick(list, '.trip-booking-title'), starts: pick(list, '.trip-start-time'),
        ends: pick(list, '.trip-end-time'), endDays: pick(list, '.trip-end-day'), endZones: pick(list, '.trip-booking-when .trip-zone'),
        rows: [...list.querySelectorAll(':scope > .trip-booking')].map(r => ({
          title: r.querySelector('.trip-booking-title')?.textContent ?? null,
          time: r.querySelector('.trip-booking-time')?.textContent ?? null,
          zones: r.querySelectorAll('.trip-booking-time .trip-zone').length,
        })),
        tour: [...list.querySelectorAll(':scope > .trip-stay')].filter(b => b.querySelector('.trip-stay-tour'))
          .map(b => ({ day: b.querySelector('.trip-stay-tour').textContent, lines: pick(b, '.trip-day-lines li') })),
      };
    }));
    // Opens Add booking, fills it with fill(scope) and saves; returns the saved booking
    const addBooking = async (fill) => {
      await clickCentred(tripPage, '#add-booking');
      await tripPage.waitForSelector('#new-booking-area .trip-editor form', { timeout: 5000 });
      await fill('#new-booking-area');
      const created = tripPage.waitForResponse((r) => r.request().method() === 'POST' && /\/api\/trips\/[^/]+\/bookings$/.test(new URL(r.url()).pathname), { timeout: 10000 });
      await clickCentred(tripPage, '#new-booking-area form > .task-actions button[type=submit]');
      const res = await created;
      if (res.status() !== 201) throw new Error(`add booking failed: HTTP ${res.status()} ${await res.text()}`);
      const booking = await res.json();
      await timelineHas(booking.title);
      return booking;
    };
    // The open booking form on the timeline, and its Cancel (nothing changed, so it asks nothing)
    const ED = '#trip-timeline .trip-editor';
    const cancelEditor = async () => {
      await tripPage.$$eval(`${ED} form > .task-actions button.btn-secondary`, (buttons) => buttons.find((b) => b.textContent === 'Cancel').click());
      await tripPage.waitForFunction((sel) => !document.querySelector(sel), { timeout: 5000 }, ED);
    };
    try {
      await tripPage.setRequestInterception(true);
      tripPage.on('request', (req) => {
        const url = new URL(req.url());
        if (url.pathname === '/api/debug/errors') return req.respond({ status: 204, body: '' });
        if (url.hostname.endsWith('.tile.openstreetmap.org')) return req.respond({ status: 200, contentType: 'image/png', body: BLANK_TILE });
        if (url.hostname === 'nominatim.openstreetmap.org') {
          if (req.method() === 'OPTIONS') return req.respond({ status: 204, headers: CORS, body: '' });
          const q = url.searchParams.get('q') || '';
          placeQueries.push(q);
          return req.respond({ status: 200, contentType: 'application/json', headers: CORS, body: JSON.stringify(PLACES[q] ? [PLACES[q]] : []) });
        }
        if (req.method() === 'PATCH' && url.pathname.startsWith('/api/trips/bookings/')) bookingPatches.push(req.postData() || '');
        if (req.method() === 'PUT' && url.pathname === '/api/push/settings') {
          const body = req.postData() || '{}';
          settingsPuts.push(body);
          if (siteEnv === 'prod') return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...JSON.parse(body), source: 'db' }) });
        }
        req.continue();
      });
      tripPage.on('console', (msg) => { if (msg.type() === 'error') tripErrors.push(msg.text()); });
      tripPage.on('pageerror', (err) => tripErrors.push(err.message));
      tripPage.on('dialog', async (d) => { dialogs.push(d.message()); await d.accept(); });

      // (a) A new trip from the Trips page opens its own page
      await tripPage.goto(`${baseUrl}/admin/trips.html`, { waitUntil: 'networkidle0', timeout: 20000 });
      await tripPage.evaluate(() => { document.getElementById('new-trip-more').open = true; });
      await tripPage.type('#new-trip-fields input[type=text]', TEST_TRIP);
      await tripPage.evaluate(() => {
        const [start, end] = document.querySelectorAll('#new-trip-fields input[type=date]');
        start.value = '2099-03-13';
        end.value = '2099-03-20';
      });
      await Promise.all([
        tripPage.waitForNavigation({ waitUntil: 'networkidle0', timeout: 20000 }),
        tripPage.click('#new-trip button[type=submit]'),
      ]);
      tripId = new URL(tripPage.url()).searchParams.get('id');
      await waitForText(tripPage, '#trip-name', TEST_TRIP);
      const dates = await tripPage.$eval('#trip-dates', el => el.textContent);
      interact('Trips I20 (a) — a new trip opens its own page with its dates',
        new URL(tripPage.url()).pathname === '/admin/trip.html' && Boolean(tripId) && dates === '13–20 Mar 2099',
        `url ${tripPage.url()}, dates "${dates}"`);

      // (b) A flight with two segments (#768): LHR 22:00 London → JFK 01:10 New York
      // the next day, and back JFK 09:00 → LHR 21:00 on the 18th; then a stay the day before
      const flight = await addBooking(async (scope) => {
        await setField(scope, 'type', 'flight');
        await setField(scope, 'title', FLIGHT);
        const outCard = card(scope, 1);
        await setField(outCard, 'start_date', '2099-03-14');
        await setField(outCard, 'start_time', '22:00');
        await setField(outCard, 'start_tz', 'Europe/London');
        await setField(outCard, 'end_date', '2099-03-15');
        await setField(outCard, 'end_time', '01:10');
        await setField(outCard, 'end_tz', 'America/New_York');
        await setField(outCard, 'detail_flight_number', 'E2E117');
        await setField(outCard, 'detail_seat', '12A');
        await setField(outCard, 'detail_departure_airport', 'lhr');
        await setField(outCard, 'detail_arrival_airport', 'JFK');
        await setField(outCard, 'detail_fare', 'Economy Smart');
        await findPlace(outCard, 'start', 'Heathrow Airport, London');
        await findPlace(outCard, 'end', 'JFK Airport, New York');
        await clickCentred(tripPage, `${scope} .trip-segment-add`);
        await tripPage.waitForSelector(card(scope, 2), { timeout: 5000 });
        const backCard = card(scope, 2);
        await setField(backCard, 'start_date', '2099-03-18');
        await setField(backCard, 'start_time', '09:00');
        await setField(backCard, 'start_tz', 'America/New_York');
        await setField(backCard, 'end_date', '2099-03-18');
        await setField(backCard, 'end_time', '21:00');
        await setField(backCard, 'end_tz', 'Europe/London');
        await setField(backCard, 'detail_flight_number', 'E2E118');
        await setField(backCard, 'detail_departure_airport', 'JFK');
        await setField(backCard, 'detail_arrival_airport', 'LHR');
      });
      await addBooking(async (scope) => {
        await setField(scope, 'type', 'stay');
        await setField(scope, 'title', STAY);
        const stayCard = card(scope, 1);
        await setField(stayCard, 'start_date', '2099-03-13');
        await setField(stayCard, 'start_time', '15:00');
        await setField(stayCard, 'start_tz', 'Europe/London');
        await setField(stayCard, 'end_date', '2099-03-14');
        await setField(stayCard, 'end_time', '11:00');
        await setField(stayCard, 'end_tz', 'Europe/London');
        await findPlace(stayCard, 'start', 'E2E Hotel, London');
      });
      const [out, back] = flight.segments || [];
      interact('Trips I20 (b) — place search went through Nominatim search (answered here)',
        placeQueries.length === 3 && placeQueries.includes('JFK Airport, New York'), JSON.stringify(placeQueries));
      interact('Trips I20 (b) — the airport codes are saved upper-case in each segment\'s details, with no lookup of their own',
        out?.details?.departure_airport === 'LHR' && out?.details?.arrival_airport === 'JFK'
          && back?.details?.departure_airport === 'JFK' && back?.details?.arrival_airport === 'LHR' && placeQueries.length === 3,
        JSON.stringify({ out: out?.details, back: back?.details, placeQueries }));
      interact('Trips I20 (b) — the flight\'s Fare box saves details.fare (PR #764)',
        out?.details?.fare === 'Economy Smart', JSON.stringify({ fare: out?.details?.fare ?? '(missing)' }));
      interact('Trips I20 (b) — the flight was saved with two segments in order, the first in two zones with both map points',
        flight.status === 'confirmed' && flight.segments?.length === 2 && out.position === 0 && back.position === 1
          && out.start_date === '2099-03-14' && out.start_time === '22:00' && out.start_tz === 'Europe/London'
          && out.end_date === '2099-03-15' && out.end_time === '01:10' && out.end_tz === 'America/New_York'
          && Number(out.start_lat) === 51.47 && Number(out.end_lng) === -73.7781
          && back.start_date === '2099-03-18' && back.start_time === '09:00' && back.end_tz === 'Europe/London' && back.details?.flight_number === 'E2E118',
        JSON.stringify({ status: flight.status, segments: flight.segments?.map(s => ({ position: s.position, start: [s.start_date, s.start_time, s.start_tz], end: [s.end_date, s.end_time, s.end_tz], start_lat: s.start_lat, end_lng: s.end_lng })) }));

      // (c) The timeline: the stay first, then each flight segment under its own
      // day heading; the first leg 22:00, arriving 01:10 the next day (shown) with the arrival's zone named
      const days = await readDays();
      const byDay = Object.fromEntries(days.map(d => [d.heading, d]));
      const outDay = byDay['Sat 14 Mar 2099'];
      interact('Trips I20 (c) — the stay is first, each flight segment under its own day heading',
        days.map(d => d.heading).join('|') === 'Fri 13 Mar 2099|Sat 14 Mar 2099|Wed 18 Mar 2099'
          && byDay['Fri 13 Mar 2099'].titles.length > 0 && byDay['Fri 13 Mar 2099'].titles.every(t => t === STAY)
          && outDay?.titles.join('|') === OUT && byDay['Wed 18 Mar 2099']?.titles.join('|') === BACK, JSON.stringify(days));
      interact('Trips I20 (c) — the first leg shows 22:00 and arrives 01:10 on the next day, shown, with a zone label',
        outDay?.starts[0] === '22:00' && outDay?.ends[0] === '01:10' && outDay?.endDays[0] === 'Sun 15 Mar 2099'
          && /New York/.test(outDay?.endZones[0] || ''), JSON.stringify(outDay));
      const links = await tripPage.$$eval('#trip-timeline .trip-place-links a', as => as.map(a => a.getAttribute('href')));
      interact('Trips I20 (c) — each placed address has geo: and OpenStreetMap directions, never Google',
        links.includes('geo:51.47,-0.4543?q=51.47,-0.4543')
          && links.includes('https://www.openstreetmap.org/directions?route=%3B40.6413%2C-73.7781')
          && !links.some(h => /google/i.test(h)), JSON.stringify(links));

      // (d) Editing the flight's segments. Edit on the first leg's row opens the form at that segment.
      await clickCentred(tripPage, `#trip-timeline button[aria-label="Edit ${OUT}"]`);
      await tripPage.waitForSelector(`${ED} .trip-segment`, { timeout: 5000 });
      const outSel = `${ED} .trip-segment[data-segment-id="${out.id}"]`;
      const backSel = `${ED} .trip-segment[data-segment-id="${back.id}"]`;
      const newSel = `${ED} .trip-segment:not([data-segment-id])`;
      const order = () => tripPage.$$eval(`${ED} .trip-segment`, cards => cards.map(c => c.dataset.segmentId ?? 'new'));
      const openedAt = await tripPage.evaluate(() => document.activeElement?.closest('.trip-segment')?.dataset.segmentId ?? null);
      interact('Trips I20 (d) — Edit on a segment\'s row opens the form with both segments, at that segment',
        JSON.stringify(await order()) === JSON.stringify([out.id, back.id]) && openedAt === out.id, JSON.stringify({ openedAt }));
      // A zone only the server refuses (the page checks only that one is typed): its 400 names
      // segments.1, and the form shows it on segment 2's card with that box focused
      await setField(backSel, 'start_tz', 'Mars/Olympus');
      const refused = tripPage.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes(`/api/trips/bookings/${flight.id}`), { timeout: 10000 });
      await clickCentred(tripPage, `${ED} form > .task-actions button[type=submit]`);
      const refusedRes = await refused;
      saw400 = refusedRes.status() === 400;
      await tripPage.waitForFunction((sel) => document.querySelector(`${sel} .trip-segment-error`)?.textContent, { timeout: 5000 }, backSel);
      const onCard = await tripPage.evaluate((sel, ed) => ({
        card: document.querySelector(`${sel} .trip-segment-error`).textContent,
        form: document.querySelector(`${ed} form > .form-error`)?.textContent ?? '',
        focused: document.activeElement?.name === 'start_tz' && document.activeElement.closest('.trip-segment') === document.querySelector(sel),
        cardsWithError: [...document.querySelectorAll(`${ed} .trip-segment-error`)].filter(p => p.textContent).length,
      }), backSel, ED);
      interact('Trips I20 (d) — a 400 about segment 2 shows on its card ("Segment 2: …") with its zone box focused',
        refusedRes.status() === 400 && /^Segment 2: .*time zone/.test(onCard.card) && onCard.form.startsWith(onCard.card)
          && onCard.focused && onCard.cardsWithError === 1, JSON.stringify({ status: refusedRes.status(), ...onCard }));
      // Then: the zone put right and the seat edited; a third segment (a train, date only,
      // no time) added and moved up one; the flight back deleted
      await setField(backSel, 'start_tz', 'America/New_York');
      await setField(outSel, 'detail_seat', '14C');
      await clickCentred(tripPage, `${ED} .trip-segment-add`);
      await tripPage.waitForSelector(newSel, { timeout: 5000 });
      await setField(newSel, 'kind', 'transport');
      await setField(newSel, 'start_date', '2099-03-16');
      await setField(newSel, 'start_time', '');
      await setField(newSel, 'start_tz', 'America/New_York');
      await setField(newSel, 'start_place_name', 'E2E Station');
      const added = await order();
      await clickCentred(tripPage, `${newSel} .trip-segment-up`);
      const moved = await order();
      await clickCentred(tripPage, `${backSel} .trip-segment-remove`);
      const left = await order();
      interact('Trips I20 (d) — Add segment puts a card last, Move up moves it before the flight back, Delete segment takes the flight back away',
        JSON.stringify(added) === JSON.stringify([out.id, back.id, 'new']) && JSON.stringify(moved) === JSON.stringify([out.id, 'new', back.id])
          && JSON.stringify(left) === JSON.stringify([out.id, 'new']), JSON.stringify({ added, moved, left }));
      const patched = tripPage.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes(`/api/trips/bookings/${flight.id}`), { timeout: 10000 });
      await clickCentred(tripPage, `${ED} form > .task-actions button[type=submit]`);
      const patchRes = await patched;
      await tripPage.waitForFunction((sel) => !document.querySelector(sel), { timeout: 10000 }, ED);
      await timelineHas(FLIGHT);
      const sent = JSON.parse(bookingPatches.at(-1) || '{}');
      interact('Trips I20 (d) — only the segment list is sent: the first leg by its id, the new one without',
        patchRes.status() === 200 && JSON.stringify(Object.keys(sent)) === '["segments"]' && sent.segments?.length === 2
          && sent.segments[0].id === out.id && sent.segments[1].id === undefined,
        JSON.stringify({ status: patchRes.status(), sent }));
      const edited = await readBooking(flight.id);
      const [e1, e2] = edited?.segments || [];
      interact('Trips I20 (d) — read back: the first leg with seat 14C, then the date-only train; the flight back gone',
        edited?.segments?.length === 2 && e1.id === out.id && e1.position === 0 && e1.details?.seat === '14C' && e1.details?.flight_number === 'E2E117'
          && e2.kind === 'transport' && e2.position === 1 && e2.start_date === '2099-03-16' && e2.start_time === null
          && e2.start_tz === 'America/New_York' && e2.start_place_name === 'E2E Station' && !edited.segments.some(s => s.id === back.id),
        JSON.stringify(edited?.segments?.map(s => ({ id: s.id, position: s.position, kind: s.kind, start: [s.start_date, s.start_time, s.start_tz], place: s.start_place_name, details: s.details }))));
      // A date-only segment is "All day" under its date: no time, no zone label
      const afterEdit = await readDays();
      const allDay = afterEdit.find(d => d.heading === 'Mon 16 Mar 2099')?.rows.find(r => r.title === STATION);
      interact('Trips I20 (d) — the date-only segment shows "All day" with no time or zone label; the flight back is off the timeline',
        allDay?.time === 'All day' && allDay?.zones === 0 && !afterEdit.some(d => d.titles.includes(BACK)),
        JSON.stringify({ allDay, headings: afterEdit.map(d => d.heading) }));

      // (m) Shift dates by +2 (#768): a preview of the new first and last days, then every
      // segment moves on the server, times and zones kept; the form opens again on the result
      await clickCentred(tripPage, `#trip-timeline button[aria-label="Edit ${OUT}"]`);
      await tripPage.waitForSelector(`${ED} .trip-shift-open`, { timeout: 5000 });
      await clickCentred(tripPage, `${ED} .trip-shift-open`);
      await setField(ED, 'shift_days', '2');
      const preview = await tripPage.$eval(`${ED} .trip-shift-preview`, p => p.textContent);
      const shiftCall = tripPage.waitForResponse((r) => r.request().method() === 'POST'
        && new URL(r.url()).pathname === `/api/trips/bookings/${flight.id}/shift`, { timeout: 10000 });
      await clickCentred(tripPage, `${ED} .trip-shift-go`);
      const shiftRes = await shiftCall;
      const shiftSent = shiftRes.request().postData();
      await tripPage.waitForFunction((t, sel) => document.getElementById('trip-status').textContent === t && document.querySelector(sel),
        { timeout: 10000 }, `Moved "${FLIGHT}" 2 days later.`, `${outSel} [name="start_date"]`);
      const reopened = await tripPage.$eval(`${outSel} [name="start_date"]`, i => i.value);
      const shifted = await readBooking(flight.id);
      const [s1, s2] = shifted?.segments || [];
      interact('Trips I20 (m) — Shift dates previews the new days and sends { days: 2 }',
        preview === 'New dates: 16–18 Mar 2099 (now 14–16 Mar 2099)' && shiftRes.status() === 200 && shiftSent === JSON.stringify({ days: 2 }),
        JSON.stringify({ preview, status: shiftRes.status(), sent: shiftSent }));
      interact('Trips I20 (m) — both segments moved 2 days, times and zones kept',
        s1?.start_date === '2099-03-16' && s1?.start_time === '22:00' && s1?.start_tz === 'Europe/London'
          && s1?.end_date === '2099-03-17' && s1?.end_time === '01:10' && s1?.end_tz === 'America/New_York'
          && s2?.start_date === '2099-03-18' && s2?.start_time === null,
        JSON.stringify(shifted?.segments?.map(s => [s.start_date, s.start_time, s.start_tz, s.end_date, s.end_time, s.end_tz])));
      interact('Trips I20 (m) — the form opens again on the shifted booking, with the status line',
        reopened === '2099-03-16', JSON.stringify({ reopened }));
      await cancelEditor();

      // (n) A tour (#768) of two date-only stays, 13–15 and 15–17 Mar, with day lines on
      // days 1, 3 and 5: each day's lines show under that date, day 5 (no stay night) on its own
      const tour = await addBooking(async (scope) => {
        await setField(scope, 'type', 'tour');
        await setField(scope, 'title', TOUR);
        const firstStop = card(scope, 1);
        await setField(firstStop, 'start_date', '2099-03-13');
        await setField(firstStop, 'start_tz', 'Europe/London');
        await setField(firstStop, 'end_date', '2099-03-15');
        await setField(firstStop, 'end_tz', 'Europe/London');
        await setField(firstStop, 'start_city', 'E2E Town');
        await clickCentred(tripPage, `${scope} .trip-segment-add`);
        await tripPage.waitForSelector(card(scope, 2), { timeout: 5000 });
        const secondStop = card(scope, 2);
        await setField(secondStop, 'start_date', '2099-03-15');
        await setField(secondStop, 'start_tz', 'Europe/London');
        await setField(secondStop, 'end_date', '2099-03-17');
        await setField(secondStop, 'end_tz', 'Europe/London');
        await setField(secondStop, 'start_city', 'E2E Village');
        await tripPage.waitForSelector(`${scope} [name="day_4"]`, { timeout: 5000 });
        await setField(scope, 'day_0', 'Arrive and settle in');
        await setField(scope, 'day_2', 'Walk to the E2E falls\nDinner');
        await setField(scope, 'day_4', 'Head home');
      });
      interact('Trips I20 (n) — the tour is saved with two stay segments and its day lines by offset',
        tour.type === 'tour' && tour.segments?.map(s => s.kind).join() === 'stay,stay'
          && JSON.stringify((tour.days || []).map(d => [d.offset, d.lines])) === JSON.stringify([[0, ['Arrive and settle in']],
            [2, ['Walk to the E2E falls', 'Dinner']], [4, ['Head home']]]),
        JSON.stringify({ type: tour.type, kinds: tour.segments?.map(s => s.kind), days: tour.days }));
      const tourDays = (await readDays()).flatMap(d => d.tour.filter(t => t.day.startsWith(`Tour · ${TOUR},`)).map(t => ({ heading: d.heading, ...t })));
      const tourWant = [
        { heading: 'Fri 13 Mar 2099', day: `Tour · ${TOUR}, day 1 of 5`, lines: ['Arrive and settle in'] },
        { heading: 'Sat 14 Mar 2099', day: `Tour · ${TOUR}, day 2 of 5`, lines: [] },
        { heading: 'Sun 15 Mar 2099', day: `Tour · ${TOUR}, day 3 of 5`, lines: ['Walk to the E2E falls', 'Dinner'] },
        { heading: 'Mon 16 Mar 2099', day: `Tour · ${TOUR}, day 4 of 5`, lines: [] },
        { heading: 'Tue 17 Mar 2099', day: `Tour · ${TOUR}, day 5 of 5`, lines: ['Head home'] },
      ];
      interact('Trips I20 (n) — the timeline shows "Tour · …, day N of 5" each day, each day\'s lines under its own date',
        JSON.stringify(tourDays) === JSON.stringify(tourWant), JSON.stringify(tourDays));

      // (e) A title that is markup shows as text and never runs
      await addBooking(async (scope) => {
        await setField(scope, 'type', 'other');
        await setField(scope, 'title', TEST_TRIP_HOSTILE);
        const only = card(scope, 1);
        await setField(only, 'start_date', '2099-03-15');
        await setField(only, 'start_time', '10:00');
        await setField(only, 'start_tz', 'America/New_York');
      });
      await new Promise(r => setTimeout(r, 500));   // time for a broken image's onerror to fire, were it markup
      const hostile = await tripPage.evaluate((t) => ({
        asText: [...document.querySelectorAll('#trip-timeline .trip-booking-title')].some(el => el.textContent === t),
        img: document.querySelector('#trip-timeline img, #trip-map .leaflet-popup img') !== null,
        ran: window.__i20,
      }), TEST_TRIP_HOSTILE);
      interact('Trips I20 (e) — a markup title shows as text and window.__i20 stays undefined',
        hostile.asText && !hostile.img && hostile.ran === undefined, JSON.stringify(hostile));

      // (f) One marker per placed segment end (#768): both ends of the first leg and the
      // stay; none for the train, the tour or the markup booking (no map points).
      // A dashed route line only for the segment placed at both ends; segments are never joined
      const markers = await tripPage.evaluate(() => ({
        hidden: document.getElementById('trip-map').hidden,
        count: document.querySelectorAll('#trip-map .leaflet-marker-icon').length,
        titles: [...document.querySelectorAll('#trip-map .leaflet-marker-icon')].map(m => m.title).sort(),
        routes: [...document.querySelectorAll('#trip-map .leaflet-overlay-pane path')].map(p => p.getAttribute('stroke-dasharray')),
      }));
      interact('Trips I20 (f) — the map has one marker per placed segment end',
        !markers.hidden && markers.count === 3 && markers.titles.join('|') === [OUT, OUT, STAY].sort().join('|'), JSON.stringify(markers));
      interact('Trips I20 (f) — one dashed route line, for the one segment placed at both ends',
        markers.routes.length === 1 && markers.routes[0] === '6 6', JSON.stringify(markers.routes));

      // (g) Deleting the trip asks first, naming how many bookings go with it
      await tripPage.click('#trip-edit');
      await tripPage.waitForSelector('.trip-edit-form .btn-delete', { timeout: 5000 });
      dialogs.length = 0;
      await Promise.all([
        tripPage.waitForNavigation({ waitUntil: 'networkidle0', timeout: 20000 }),
        tripPage.click('.trip-edit-form .btn-delete'),   // the confirm() is accepted above
      ]);
      // Gone from the API: checked with the list (200), not GET /:id, whose
      // expected 404 Chrome would log as a console error and (i) would count
      const after = await api('GET', '/api/trips');
      const gone = { stillListed: (after.json?.trips || []).some(t => t.id === tripId), status: after.status };
      const listed = await tripPage.$$eval('#trip-list a[href^="/admin/trip.html?id="]', as => as.map(a => a.textContent));
      interact('Trips I20 (g) — the delete question names the trip and its 4 bookings',
        dialogs.length === 1 && dialogs[0].includes(`"${TEST_TRIP}"`) && dialogs[0].includes('4 bookings'), JSON.stringify(dialogs));
      interact('Trips I20 (g) — the trip is deleted and gone from the Trips page',
        new URL(tripPage.url()).pathname === '/admin/trips.html' && gone.status === 200 && !gone.stillListed && !listed.includes(TEST_TRIP),
        JSON.stringify({ url: tripPage.url(), status: gone.status, stillListed: gone.stillListed, listed }));
      if (gone.status === 200 && !gone.stillListed) tripId = null;

      // (h) Settings → Notifications: the Trips group shows the saved values, and
      // a lead time shown in hours saves minutes
      siteEnv = (await api('GET', '/api/deploy/status')).json?.env ?? null;
      const realPush = await api('GET', '/api/push/settings');
      realFlightLead = realPush.json?.tripFlightLeadMin;
      await tripPage.goto(`${baseUrl}/admin/settings.html`, { waitUntil: 'networkidle0', timeout: 20000 });
      await tripPage.waitForFunction(() => document.getElementById('push-trip-flight-lead')?.value !== '', { timeout: 8000 }).catch(() => {});
      const tripControls = await tripPage.evaluate(() => ({
        group: document.getElementById('push-trips-group')?.textContent ?? null,
        values: Object.fromEntries([...document.querySelectorAll('[data-push-setting^="trip"]')]
          .map((el) => [el.dataset.pushSetting, el.type === 'checkbox' ? el.checked : el.value])),
      }));
      const inUnit = (v, scale) => String(Math.round((v / scale) * 1000) / 1000);
      const r = realPush.json || {};
      const expected = {
        tripBookings: r.tripBookings, tripCheckin: r.tripCheckin, tripUpcoming: r.tripUpcoming, tripMail: r.tripMail, tripSummary: r.tripSummary,
        tripFlightLeadMin: inUnit(r.tripFlightLeadMin, 60), tripOtherLeadMin: inUnit(r.tripOtherLeadMin, 1),
        tripCheckinLeadMin: inUnit(r.tripCheckinLeadMin, 60), tripUpcomingDays: inUnit(r.tripUpcomingDays, 1),
      };
      const shownKeys = Object.keys(tripControls.values);
      const mismatched = [...new Set([...Object.keys(expected), ...shownKeys])]
        .filter((k) => tripControls.values[k] !== expected[k]);
      interact('Trips I20 (h) — Settings shows the Trips group with every saved trip setting (lead times in hours or days)',
        realPush.status === 200 && tripControls.group === 'Trips' && mismatched.length === 0,
        JSON.stringify({ status: realPush.status, group: tripControls.group, mismatched: mismatched.map((k) => ({ key: k, shown: tripControls.values[k], expected: expected[k] })) }));

      // Flight lead to 2 hours (4 if it is already 2, so there is a change): one save, in minutes
      const [hours, minutes] = realFlightLead === 120 ? ['4', 240] : ['2', 120];
      const putsBefore = settingsPuts.length;
      const leadSave = tripPage.waitForResponse((res) => res.request().method() === 'PUT' && res.url().includes('/api/push/settings'), { timeout: 10000 });
      // Set before the save goes, so a save that times out here (but lands) is still put back
      changedLead = siteEnv !== 'prod';
      await tripPage.evaluate((v) => {
        const box = document.getElementById('push-trip-flight-lead');
        box.focus();
        box.value = v;
        box.dispatchEvent(new Event('input', { bubbles: true }));
        box.dispatchEvent(new Event('change', { bubbles: true }));
        box.blur();   // leaving the box saves at once
      }, hours);
      const leadRes = await leadSave;
      const leadBody = await leadRes.json().catch(() => null);
      await tripPage.waitForFunction(() => !document.getElementById('push-trip-flight-lead').disabled, { timeout: 8000 }).catch(() => {});
      const leadShown = await tripPage.$eval('#push-trip-flight-lead', (el) => el.value);
      const stored = siteEnv === 'prod' ? null : (await api('GET', '/api/push/settings')).json?.tripFlightLeadMin;
      interact(`Trips I20 (h) — the flight lead set to ${hours} hours sends exactly { tripFlightLeadMin: ${minutes} }`,
        settingsPuts.length === putsBefore + 1 && settingsPuts[putsBefore] === JSON.stringify({ tripFlightLeadMin: minutes })
          && leadRes.status() === 200 && leadBody?.tripFlightLeadMin === minutes && leadShown === hours
          && (siteEnv === 'prod' || stored === minutes),
        JSON.stringify({ sent: settingsPuts.slice(putsBefore), status: leadRes.status(), answer: leadBody?.tripFlightLeadMin, leadShown, stored, siteEnv }));

      // (i) No console errors on these pages, but for the one refused request (d) made on purpose
      const realTripErrors = tripErrors.filter((e) => !e.includes('zlib'));
      const expected400 = realTripErrors.findIndex((e) => /status of 400/.test(e));
      if (saw400 && expected400 >= 0) realTripErrors.splice(expected400, 1);
      interact('Trips I20 (i) — no console errors on these pages', realTripErrors.length === 0, realTripErrors.join('; '));
    } catch (e) {
      interact('Trips (I20)', false, e.message);
    } finally {
      try {
        if (changedLead && Number.isInteger(realFlightLead)) {
          const restored = await api('PUT', '/api/push/settings', { tripFlightLeadMin: realFlightLead });
          interact('Trips I20 (h) — the real flight lead time is put back', restored.status === 200 && restored.json?.tripFlightLeadMin === realFlightLead,
            JSON.stringify(restored));
        }
      } catch {}
      try {
        if (tripId) await api('DELETE', `/api/trips/${tripId}`);
      } catch {}
      await tripPage.close().catch(() => {});
    }
  }

  // ── I20 (q) (#759): the refreshed trip page and Trips list ──────────────────
  // Its own trip "E2E trip I20 q", 10–14 May 2099, deleted at the end (checked
  // by listing, never a GET that would 404) and in `finally`. Made up, through
  // the API: a flight 10 May 21:00 London → 11 May 08:00 Tokyo with a
  // reference and no seat; a stay 11–12 May; a tour 12–14 May with day lines,
  // one date-only stay 12–13 May and a date-only farewell on the 14th. The
  // night of 13 May is left open. Then a transport booking with coach and seat
  // is added through the form. Tiles are answered here, as in I20.
  //   Phone (390 × 844): the lead card comes first, with Copy and a geo:
  //   Directions link; a refused clipboard selects the reference (no console
  //   error); the map (and Leaflet) load only after Show map.
  //   Planning (1280 × 900): map beside the timeline, the gap notices, At a
  //   glance, "Coach 7 · Seat 12A" on the timeline, the list card's pill and counts.
  console.log('\n🧭 I20 (q) — Trips pages: phone lead, gaps, At a glance, list cards');
  {
    const qPage = await browser.newPage();
    const qErrors = [];
    const Q_TRIP = `${TEST_TRIP_PREFIX}I20 q`;
    const Q_FLIGHT = 'E2E flight to Tokyo';
    const Q_REF = 'E2EQ759';
    const Q_COACH = 'E2E coach to the lakes';
    const PHONE = { width: 390, height: 844 };
    const WIDE = { width: 1280, height: 900 };
    let qTripId = null;
    const api = (method, path, body) => qPage.evaluate(async ({ method, path, body, token }) => {
      const res = await fetch(path, {
        method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      let json = null;
      try { json = await res.json(); } catch {}
      return { status: res.status, json };
    }, { method, path, body, token: testToken });
    const setField = (scope, name, value) => qPage.$eval(`${scope} [name="${name}"]`, (input, v) => {
      input.value = v;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, value);
    const openTrip = async () => {
      await qPage.goto(`${baseUrl}/admin/trip.html?id=${qTripId}`, { waitUntil: 'networkidle0', timeout: 20000 });
      await qPage.waitForSelector('#trip-lead .trip-lead-card', { timeout: 10000 });
    };
    // Shown: not hidden by the attribute or by CSS, and with a size
    const isShown = sel => qPage.$eval(sel, (node) => !node.hidden && getComputedStyle(node).display !== 'none' && node.getClientRects().length > 0);
    try {
      await qPage.setRequestInterception(true);
      qPage.on('request', (req) => {
        const url = new URL(req.url());
        if (url.pathname === '/api/debug/errors') return req.respond({ status: 204, body: '' });
        if (url.hostname.endsWith('.tile.openstreetmap.org')) return req.respond({ status: 200, contentType: 'image/png', body: BLANK_TILE });
        req.continue();
      });
      qPage.on('console', (msg) => { if (msg.type() === 'error') qErrors.push(msg.text()); });
      qPage.on('pageerror', (err) => qErrors.push(err.message));
      qPage.on('dialog', async (d) => { qErrors.push(`unexpected dialog: ${d.message()}`); await d.dismiss(); });

      // The trip and its first three bookings, through the API
      await qPage.setViewport(PHONE);
      await qPage.goto(`${baseUrl}/admin/trips.html`, { waitUntil: 'networkidle0', timeout: 20000 });
      const past = await qPage.$eval('#trips-past', d => ({ tag: d.tagName, open: d.open }));
      interact('Trips I20 (q) — on the phone, past trips are a folded <details>',
        past.tag === 'DETAILS' && past.open === false, JSON.stringify(past));
      const made = await api('POST', '/api/trips', { name: Q_TRIP, start_date: '2099-05-10', end_date: '2099-05-14' });
      if (made.status !== 201) throw new Error(`creating the trip failed: HTTP ${made.status}`);
      qTripId = made.json.id;
      const tokyo = 'Asia/Tokyo';
      const bookings = [
        {
          type: 'flight', title: Q_FLIGHT, reference: Q_REF,
          segments: [{
            kind: 'flight', start_date: '2099-05-10', start_time: '21:00', start_tz: 'Europe/London',
            end_date: '2099-05-11', end_time: '08:00', end_tz: tokyo,
            start_place: { name: 'E2E Airport, London', lat: 51.47, lng: -0.4543 },
            end_place: { name: 'E2E Airport, Tokyo', lat: 35.5494, lng: 139.7798 },
            details: { flight_number: 'E2E759' },
          }],
        },
        {
          type: 'stay', title: 'E2E hotel in Tokyo',
          segments: [{
            kind: 'stay', start_date: '2099-05-11', start_time: '15:00', start_tz: tokyo,
            end_date: '2099-05-12', end_time: '10:00', end_tz: tokyo,
            start_place: { name: 'E2E Hotel, Tokyo', lat: 35.6812, lng: 139.7671 },
          }],
        },
        {
          type: 'tour', title: 'E2E lakes tour',
          days: [{ offset: 0, lines: ['Meet the group'] }, { offset: 1, lines: ['E2E lake walk'] }, { offset: 2, lines: ['Farewell lunch'] }],
          segments: [
            { kind: 'stay', start_date: '2099-05-12', start_tz: tokyo, end_date: '2099-05-13', end_tz: tokyo, start_place: { name: 'E2E Inn', city: 'E2E Town' } },
            { kind: 'activity', start_date: '2099-05-14', start_tz: tokyo, start_place: { name: 'E2E farewell lunch' } },
          ],
        },
      ];
      for (const booking of bookings) {
        const added = await api('POST', `/api/trips/${qTripId}/bookings`, booking);
        if (added.status !== 201) throw new Error(`adding the ${booking.type} booking failed: HTTP ${added.status} ${JSON.stringify(added.json)}`);
      }

      // Phone: the lead card first, with the reference's Copy and a geo: Directions link
      await openTrip();
      const phone = await qPage.evaluate(() => {
        const top = sel => document.querySelector(sel)?.getBoundingClientRect().top ?? null;
        const lead = document.getElementById('trip-lead');
        return {
          leadTop: top('#trip-lead'), actionsTop: top('.trip-page > .trip-actions'), gapsTop: top('#trip-gaps'),
          firstIsCard: lead.querySelector('.trip-lead-card') === lead.querySelector('.trip-lead-card, .trip-rest'),
          ref: lead.querySelector('.trip-lead-card .trip-copy-ref')?.textContent ?? null,
          copy: lead.querySelector('.trip-lead-card .trip-copy')?.textContent ?? null,
          go: lead.querySelector('.trip-lead-card a.trip-lead-go')?.getAttribute('href') ?? null,
          title: lead.querySelector('.trip-lead-card .trip-lead-title')?.textContent ?? null,
          leaflet: typeof window.L,
        };
      });
      interact('Trips I20 (q) — phone: the lead card (the flight) is first, above the buttons and gaps, with Copy and a geo: Directions link',
        phone.leadTop !== null && phone.leadTop < phone.actionsTop && phone.leadTop < phone.gapsTop && phone.firstIsCard
          && phone.title === Q_FLIGHT && phone.ref === Q_REF && phone.copy === 'Copy' && /^geo:/.test(phone.go || ''),
        JSON.stringify(phone));

      // A refused clipboard: the reference is selected to copy by hand, and nothing is logged as an error
      await qPage.evaluate(() => {
        const refuse = () => Promise.reject(new DOMException('Refused by the test', 'NotAllowedError'));
        if (navigator.clipboard) Object.defineProperty(navigator.clipboard, 'writeText', { value: refuse, configurable: true });
        else Object.defineProperty(navigator, 'clipboard', { value: { writeText: refuse }, configurable: true });
        getSelection().removeAllRanges();
      });
      const errorsBeforeCopy = qErrors.length;
      await clickCentred(qPage, '#trip-lead .trip-lead-card .trip-copy');
      await qPage.waitForFunction(() => document.querySelector('#trip-lead .trip-copy')?.textContent === 'Selected', { timeout: 5000 }).catch(() => {});
      const copied = await qPage.evaluate(() => ({
        selected: getSelection().toString().trim(),
        button: document.querySelector('#trip-lead .trip-copy')?.textContent ?? null,
        // The aria-label hides the button's words, so a polite status announces them
        said: document.querySelector('#trip-lead .trip-copy-status[role="status"]')?.textContent ?? null,
      }));
      interact('Trips I20 (q) — a refused clipboard selects the reference text, announced, with no console error',
        copied.selected === Q_REF && copied.button === 'Selected' && /selected/i.test(copied.said ?? '')
          && qErrors.length === errorsBeforeCopy,
        JSON.stringify({ ...copied, newErrors: qErrors.slice(errorsBeforeCopy) }));

      // The map, and Leaflet with it, load only after Show map
      const before = { map: await isShown('#trip-map'), button: await isShown('#trip-show-map'), leaflet: phone.leaflet };
      await clickCentred(qPage, '#trip-show-map');
      await qPage.waitForSelector('#trip-map .leaflet-tile', { timeout: 10000 });
      const after = {
        map: await isShown('#trip-map'),
        expanded: await qPage.$eval('#trip-show-map', b => b.getAttribute('aria-expanded')),
        label: await qPage.$eval('#trip-show-map', b => b.textContent),
      };
      interact('Trips I20 (q) — phone: the map is hidden (Leaflet not loaded) until Show map, then shown with its tiles',
        !before.map && before.button && before.leaflet === 'undefined' && after.map && after.expanded === 'true' && after.label === 'Hide map',
        JSON.stringify({ before, after }));

      // Planning width: the map beside the timeline, the gaps, At a glance
      await qPage.setViewport(WIDE);
      await openTrip();
      await qPage.waitForSelector('#trip-map .leaflet-tile', { timeout: 10000 });
      const layout = await qPage.evaluate(() => {
        const map = document.getElementById('trip-map').getBoundingClientRect();
        const timeline = document.getElementById('trip-timeline').getBoundingClientRect();
        return { mapLeft: map.left, mapWidth: map.width, timelineRight: timeline.right, timelineWidth: timeline.width };
      });
      interact('Trips I20 (q) — planning: the map sits to the right of the timeline',
        layout.mapWidth > 0 && layout.timelineWidth > 0 && layout.mapLeft >= layout.timelineRight, JSON.stringify(layout));
      const gaps = await qPage.$$eval('#trip-gaps li', lis => lis.map(li => li.textContent));
      interact('Trips I20 (q) — the gaps name the open night of Wed 13 May and the flight with no seat',
        await isShown('#trip-gaps') && gaps.includes('No stay booked for the night of Wed 13 May')
          && gaps.some(g => g.endsWith('has no seat yet') && g.startsWith(Q_FLIGHT)) && gaps.length === 2,
        JSON.stringify(gaps));
      const glance = await qPage.$$eval('#trip-glance .trip-glance-item', items => items.map(i => i.textContent));
      interact('Trips I20 (q) — At a glance shows "Nights booked: 3 of 4"',
        await isShown('#trip-glance') && glance.includes('Nights booked: 3 of 4'), JSON.stringify(glance));

      // A transport booking through the form: its coach and seat show on the timeline
      await clickCentred(qPage, '#add-booking');
      await qPage.waitForSelector('#new-booking-area .trip-editor form', { timeout: 5000 });
      const scope = '#new-booking-area';
      const first = `${scope} .trip-segment:nth-child(1)`;
      await setField(scope, 'type', 'transport');
      await setField(scope, 'title', Q_COACH);
      await setField(first, 'start_date', '2099-05-13');
      await setField(first, 'start_time', '09:00');
      await setField(first, 'start_tz', tokyo);
      await setField(first, 'end_date', '2099-05-13');
      await setField(first, 'end_time', '11:00');
      await setField(first, 'end_tz', tokyo);
      await setField(first, 'detail_coach', '7');
      await setField(first, 'detail_seat', '12A');
      const created = qPage.waitForResponse((r) => r.request().method() === 'POST' && /\/api\/trips\/[^/]+\/bookings$/.test(new URL(r.url()).pathname), { timeout: 10000 });
      await clickCentred(qPage, `${scope} form > .task-actions button[type=submit]`);
      const createdRes = await created;
      const coach = createdRes.status() === 201 ? await createdRes.json() : null;
      await qPage.waitForFunction(() => [...document.querySelectorAll('#trip-timeline .trip-booking-meta')].some(p => p.textContent === 'Coach 7 · Seat 12A'), { timeout: 10000 }).catch(() => {});
      const metas = await qPage.$$eval('#trip-timeline .trip-booking-meta', ps => ps.map(p => p.textContent));
      interact('Trips I20 (q) — a transport booking saves coach 7 and seat 12A, and the timeline shows "Coach 7 · Seat 12A"',
        createdRes.status() === 201 && coach?.segments?.[0]?.details?.coach === '7' && coach?.segments?.[0]?.details?.seat === '12A'
          && metas.includes('Coach 7 · Seat 12A'),
        JSON.stringify({ status: createdRes.status(), details: coach?.segments?.[0]?.details, metas }));

      // The Trips list: the trip's card with its pill and its counts by type
      await qPage.goto(`${baseUrl}/admin/trips.html`, { waitUntil: 'networkidle0', timeout: 20000 });
      const tripCard = await qPage.evaluate((name) => {
        const card = [...document.querySelectorAll('#trips-grid .trip-card')].find(c => c.querySelector('.trip-card-name')?.textContent === name);
        if (!card) return null;
        return {
          shown: getComputedStyle(card).display !== 'none',
          status: card.querySelector('.trip-status')?.textContent ?? null,
          counts: [...card.querySelectorAll('.trip-card-counts li')].map(li => li.textContent),
        };
      }, Q_TRIP);
      interact('Trips I20 (q) — the list card shows "Upcoming" and its counts by type',
        tripCard?.shown === true && tripCard.status === 'Upcoming'
          && JSON.stringify(tripCard.counts) === JSON.stringify(['1 Flight', '1 Transport', '1 Stay', '1 Tour']),
        JSON.stringify(tripCard));

      // Deleted, and gone from the list (checked by listing)
      const del = await api('DELETE', `/api/trips/${qTripId}`);
      const listedAfter = await api('GET', '/api/trips');
      const stillListed = (listedAfter.json?.trips || []).some(t => t.id === qTripId);
      interact('Trips I20 (q) — its trip is deleted and no longer listed',
        del.status < 300 && listedAfter.status === 200 && !stillListed, JSON.stringify({ deleted: del.status, listed: listedAfter.status, stillListed }));
      if (listedAfter.status === 200 && !stillListed) qTripId = null;

      const realErrors = qErrors.filter((e) => !e.includes('zlib'));
      interact('Trips I20 (q) — no console errors on these pages', realErrors.length === 0, realErrors.join('; '));
    } catch (e) {
      interact('Trips (I20 q)', false, e.message);
    } finally {
      try {
        if (qTripId) await api('DELETE', `/api/trips/${qTripId}`);
      } catch {}
      await qPage.close().catch(() => {});
    }
  }

  // ── I21 (#772): Settings → Trips email reading ─────────────────────────────
  // The card shows the trips model settings as GET /api/trips/mail/settings
  // answers them, the timeout in seconds; changing the timeout and saving
  // sends only { timeout_ms }, the field then reads "Saved here", and Reset to
  // .env defaults puts every field back to "From .env".
  // The owner's saved settings are never touched. The save and the reset are
  // real (mode "live", with a reload between them) only when the site says it
  // is dev (env exactly 'dev') and nothing is saved before the step, so the
  // reset leaves it as it was. In every other case (something saved, prod, an
  // unknown env) the card's PUT and DELETE are answered here in the page
  // (mode "in-page"), nothing is written, and the reload step is left out.
  // The page goes to Settings before the first api() call: a new page is at
  // about:blank, where a relative fetch('/api/…') throws (final review 2, C1).
  // The model list is read live from Ollama: the step never changes the model.
  console.log('\n🧠 I21 — Trips email reading settings');
  {
    const modelPage = await browser.newPage();
    const modelErrors = [];
    const sent = [];   // PUT/DELETE bodies from the page
    let real = null;
    let live = false;      // true only on dev with nothing saved: the save and reset go to the site
    let leftSaved = false; // live mode saved the timeout and its own reset hasn't cleared it yet
    const api = (method, path, body) => modelPage.evaluate(async ({ method, path, body, token }) => {
      const res = await fetch(path, {
        method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      let json = null;
      try { json = await res.json(); } catch {}
      return { status: res.status, json };
    }, { method, path, body, token: testToken });
    const readCard = () => modelPage.evaluate(() => ({
      timeout: document.getElementById('trips-model-timeout')?.value ?? null,
      ctx: document.getElementById('trips-model-ctx')?.value ?? null,
      model: document.getElementById('trips-model-model')?.value ?? null,
      think: document.getElementById('trips-model-think')?.checked ?? null,
      timeoutHint: document.getElementById('trips-model-timeout-hint')?.textContent ?? '',
      hints: ['model', 'think', 'timeout', 'ctx'].map((f) => document.getElementById(`trips-model-${f}-hint`)?.textContent ?? ''),
      message: document.getElementById('trips-model-message')?.textContent ?? '',
    }));
    const openCard = async () => {
      await modelPage.goto(`${baseUrl}/admin/settings.html`, { waitUntil: 'networkidle0', timeout: 20000 });
      await modelPage.waitForFunction(() => !document.getElementById('trips-model-save-btn')?.disabled, { timeout: 15000 });
    };
    const mode = () => (live ? 'live' : 'in-page');
    try {
      await modelPage.setRequestInterception(true);
      modelPage.on('request', (req) => {
        const url = new URL(req.url());
        if (url.pathname === '/api/debug/errors') return req.respond({ status: 204, body: '' });
        if (url.pathname === '/api/trips/mail/settings' && (req.method() === 'PUT' || req.method() === 'DELETE')) {
          sent.push(`${req.method()} ${req.postData() || ''}`);
          // in-page unless live was decided: nothing reaches the site
          if (!live) {
            if (!real) return req.respond({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'E2E: settings not read yet' }) });
            const answer = req.method() === 'PUT'
              ? { ...real, ...JSON.parse(req.postData() || '{}'), source: { ...real.source, timeout_ms: 'saved' } }
              : { ...real, ...real.defaults, source: { model: 'env', think: 'env', timeout_ms: 'env', ctx: 'env' } };
            return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(answer) });
          }
        }
        req.continue();
      });
      modelPage.on('console', (msg) => { if (msg.type() === 'error') modelErrors.push(msg.text()); });
      modelPage.on('pageerror', (err) => modelErrors.push(err.message));

      // Settings first (see above): api() needs a page on the site's origin
      await openCard();
      const siteEnv = (await api('GET', '/api/deploy/status')).json?.env ?? null;
      const got = await api('GET', '/api/trips/mail/settings');
      real = got.json;
      const nothingSaved = Boolean(real?.source) && ['model', 'think', 'timeout_ms', 'ctx'].every((f) => real.source[f] === 'env');
      live = siteEnv === 'dev' && got.status === 200 && nothingSaved;
      console.log(`   I21 mode: ${mode()} (env=${siteEnv ?? 'unknown'}, ${nothingSaved ? 'nothing saved' : 'settings saved or unread'})`);
      const first = await readCard();
      // (a) the card shows the values in force, the timeout in seconds, and each field's source
      interact(`Trips model I21 (a) [${mode()}] — the card shows the settings in force (timeout in seconds) and each one's source`,
        got.status === 200 && first.timeout === String(Math.round(real.timeout_ms / 1000)) && first.ctx === String(real.ctx)
          && first.model === real.model && first.think === real.think
          && first.hints.every((h) => /^(From \.env\.|Saved here \(\.env: )/.test(h)),
        JSON.stringify({ status: got.status, first, real: real && { ...real, models: Array.isArray(real.models) ? real.models.length : real.models } }));

      // (b) change the timeout (to 123 s, or 124 if that is what it is) and save: only { timeout_ms } is sent
      const secs = Math.round(real.timeout_ms / 1000) === 123 ? 124 : 123;
      const saved = modelPage.waitForResponse((res) => res.request().method() === 'PUT' && res.url().includes('/api/trips/mail/settings'), { timeout: 15000 });
      await modelPage.evaluate((v) => {
        const box = document.getElementById('trips-model-timeout');
        box.value = String(v);
        box.dispatchEvent(new Event('input', { bubbles: true }));
      }, secs);
      await clickCentred(modelPage, '#trips-model-save-btn');
      const putRes = await saved;
      if (live && putRes.status() === 200) leftSaved = true;
      await modelPage.waitForFunction(() => /^Saved: /.test(document.getElementById('trips-model-message')?.textContent ?? ''), { timeout: 15000 }).catch(() => {});
      const after = await readCard();
      interact(`Trips model I21 (b) [${mode()}] — a ${secs} s timeout sends only { timeout_ms: ${secs * 1000} } and reads "Saved here"`,
        sent.length === 1 && sent[0] === `PUT ${JSON.stringify({ timeout_ms: secs * 1000 })}` && putRes.status() === 200
          && after.timeout === String(secs) && after.timeoutHint.startsWith('Saved here') && after.message.startsWith('Saved: timeout'),
        JSON.stringify({ sent, status: putRes.status(), after }));

      // (c) a reload keeps it (live only: the real save)
      if (live) {
        await openCard();
        const reloaded = await readCard();
        const stored = (await api('GET', '/api/trips/mail/settings')).json;
        interact('Trips model I21 (c) [live] — after a reload the saved timeout is kept',
          reloaded.timeout === String(secs) && reloaded.timeoutHint.startsWith('Saved here') && stored?.timeout_ms === secs * 1000 && stored?.source?.timeout_ms === 'saved',
          JSON.stringify({ reloaded, stored: stored && { timeout_ms: stored.timeout_ms, source: stored.source } }));
      }

      // (d) Reset to .env defaults: every field reads "From .env"
      const reset = modelPage.waitForResponse((res) => res.request().method() === 'DELETE' && res.url().includes('/api/trips/mail/settings'), { timeout: 15000 });
      await clickCentred(modelPage, '#trips-model-reset-btn');
      const delRes = await reset;
      if (delRes.status() === 200) leftSaved = false;
      await modelPage.waitForFunction(() => /^Reset: /.test(document.getElementById('trips-model-message')?.textContent ?? ''), { timeout: 15000 }).catch(() => {});
      const cleared = await readCard();
      interact(`Trips model I21 (d) [${mode()}] — Reset to .env defaults: every field reads "From .env", the timeout the .env one`,
        delRes.status() === 200 && cleared.hints.every((h) => h.startsWith('From .env.'))
          && cleared.timeout === String(Math.round(real.defaults.timeout_ms / 1000)) && cleared.message.startsWith('Reset:'),
        JSON.stringify({ status: delRes.status(), cleared }));

      // (d2) live: the site really holds nothing saved again, as before the step
      if (live) {
        const after2 = await api('GET', '/api/trips/mail/settings');
        interact('Trips model I21 (d2) [live] — after the reset nothing is saved, as before the step',
          after2.status === 200 && ['model', 'think', 'timeout_ms', 'ctx'].every((f) => after2.json?.source?.[f] === 'env'),
          JSON.stringify({ status: after2.status, source: after2.json?.source }));
      }

      interact(`Trips model I21 (e) [${mode()}] — no console errors on Settings`, modelErrors.length === 0, modelErrors.join('; '));
    } catch (e) {
      interact(`Trips model (I21) [${mode()}]`, false, e.message);
    } finally {
      // Live mode began with nothing saved, so clearing puts the site back as it was (no Ollama
      // needed); only when the step failed after its save and before its own reset
      try {
        if (live && leftSaved) {
          const cleared = await api('DELETE', '/api/trips/mail/settings');
          interact('Trips model I21 [live] — the timeout this step saved is cleared again (nothing was saved before)',
            cleared.status === 200, JSON.stringify({ status: cleared.status }));
        }
      } catch {}
      await modelPage.close().catch(() => {});
    }
  }

  // ── I20 (j) (#731): an emailed booking becomes a draft, and is accepted ────
  // The mail check runs once here, in this process, against the site's own
  // database, with the test mail source (no mailbox) and a sender allowed only
  // in the env passed to it. The job refuses the test source unless
  // DEPLOY_ENV=dev, so on prod this block is skipped (not failed). Nothing is
  // pushed: `send` is a no-op, and a test-source run records no last run, so
  // dev's Stats "Trips mail" row stays the real check's. Its trip "E2E trip I20 mail" is in 2099, so no
  // other trip matches; `finally` deletes the trip (and the draft with it) and
  // this run's trip_mail_log row by id. Since #768 the email holds two events
  // under one reservation number, so the draft is one booking with two
  // segments (14 and 15 Apr); Check and accept opens it, Shift dates by −1
  // opens it again still in accept mode, and Save and accept confirms both.
  // (k) The same check files a second booking, dated 2097 where no trip is, as
  // an unfiled draft. It has no markup, so it is read by the model path; the
  // model's reply is fixed here (a real local model is slow and its words
  // vary), and gives no city or zone, so the draft's start zone is the
  // fallback and carries a review flag on its segment (migration 014, #768). The Trips page shows
  // "⚠ 1 to check" on it; Check opens it in the booking form with the summary
  // and the zone outlined; Looks right clears the flag (clear_flags); a title
  // fix is saved, and it stays an unfiled draft. Nothing may go to Nominatim
  // while it is open (#731 privacy rule). `finally` deletes it and its
  // trip_mail_log row by id.
  // (k2) A second check with a partly read email (#768): the fixed model reply
  // has an unknown booking type and a bare start time, and the dates question
  // gets '{}'. It is still one unfiled draft (received in 2097): type activity
  // (its segment's kind, flagged type-guessed), start 2097-08-01 with no time
  // (flagged date-missing), each label shown under its field in the form.
  // (o) An email whose body only says the e-ticket is attached (#760): the
  // check downloads the made-up PDF through the real attachment code (the
  // fake source serves it as Graph would), reads it in its child process and
  // gives its text to the model, whose fixed reply reads the flight from it.
  // The draft (dated 2096, where no trip is, so unfiled) has the PDF's
  // made-up flight number. `finally` deletes it and its log row by id, and
  // any draft left from its message.
  // (p) A made-up tour itinerary PDF (#776): four OCR-style 'DAY N' lines and
  // a printed range in the body (2096, so unfiled). The single question's
  // fixed reply reads nothing, so the tour reader asks one question a day
  // (each with num_ctx 4096); the canned day replies name three towns, so
  // the draft is one tour with three stays, not the one-stay fallback.
  // `finally` deletes it and its log row by id, and any draft left from its message.
  // (l) Forwarded emails on the Trips page: the log lists (j)'s email, Read
  // again on it shows Queued, and Check now answers with a result line. (j)'s
  // fake message carries an Outlook link, so its row has "Open email ↗" (new
  // tab, noopener noreferrer); (k)'s carries a non-Outlook one, which the job
  // stores as null, so its row (which must be there) has no link (#767).
  console.log('\n📨 I20 (j) — Trips mail: an emailed draft is checked and accepted');
  if (process.env.DEPLOY_ENV !== 'dev') {
    console.log(`  ⏭ skipped — reason=DEPLOY_ENV=${process.env.DEPLOY_ENV || 'unset'} (the test mail source runs on dev only)`);
  } else {
    const mailPage = await browser.newPage();
    const mailErrors = [];
    const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const MAIL_TRIP = `${TEST_TRIP_PREFIX}I20 mail`;
    // The events' own names; the drafts' titles are built from the fields: "Activity · <name>" (round 3)
    const MAIL_NAME = `E2E mail event ${runId}`;
    const MAIL_EVENT = `Activity · ${MAIL_NAME}`;
    // Its two segments' rows on the timeline: "<title> · <place name>" (#768)
    const MAIL_ROWS = [`${MAIL_EVENT} · E2E Hall`, `${MAIL_EVENT} · E2E Annex`];
    const MAIL_SENDER = 'e2e-sender@example.com';
    const messageId = `<e2e-${runId}@e2e.invalid>`;
    const UNFILED_NAME = `E2E unfiled event ${runId}`;
    const UNFILED_EVENT = `Activity · ${UNFILED_NAME}`;
    const UNFILED_FIXED = `E2E unfiled fixed ${runId}`;
    const unfiledMessageId = `<e2e-unfiled-${runId}@e2e.invalid>`;
    // (k2): a partly read email; "E2E unfiled …" so the sweep below finds it too
    const PARTLY_NAME = `E2E unfiled partly ${runId}`;
    const PARTLY_EVENT = `Activity · ${PARTLY_NAME}`;
    const partlyMessageId = `<e2e-partly-${runId}@e2e.invalid>`;
    let partlyId = null;
    let partlyLogId = null;
    // (o): a made-up flight in a made-up PDF attachment
    const pdfMessageId = `<e2e-pdf-${runId}@e2e.invalid>`;
    let pdfDraftId = null;
    let pdfLogId = null;
    // (p): a made-up tour itinerary in a made-up PDF attachment
    const tourMessageId = `<e2e-tour-${runId}@e2e.invalid>`;
    let tourDraftId = null;
    let tourLogId = null;
    const MAIL_LINK = `https://outlook.live.com/owa/?ItemID=E2E-${runId}&exvsurl=1&viewmodel=ReadMessageItem`;
    const BAD_LINK = `https://e2e.invalid/owa/?ItemID=E2E-${runId}`;
    let unfiledId = null;
    let unfiledLogId = null;
    const nominatimRequests = [];   // (k): every request to the Nominatim host
    const mailDialogs = [];         // (l): confirm() questions, in order
    // (l): the status line while Check now or Read again waits (#776: PDFs and tours take minutes)
    const MAIL_WAIT = 'Checking… this can take a few minutes for PDFs and tours';
    // Records every text #trip-mail-status shows, so a waiting line that is
    // replaced as soon as the reply lands is still seen
    const watchMailStatus = () => mailPage.evaluate(() => {
      window.__mailStatusSeen = [];
      const line = document.getElementById('trip-mail-status');
      window.__mailStatusObserver?.disconnect();
      window.__mailStatusObserver = new MutationObserver(() => window.__mailStatusSeen.push(line.textContent));
      window.__mailStatusObserver.observe(line, { childList: true, characterData: true, subtree: true });
    });
    const mailStatusSeen = () => mailPage.evaluate(() => window.__mailStatusSeen);
    let mailTripId = null;
    let mailLogId = null;
    let db = null;
    const api = (method, path, body) => mailPage.evaluate(async ({ method, path, body, token }) => {
      const res = await fetch(path, {
        method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      let json = null;
      try { json = await res.json(); } catch {}
      return { status: res.status, json };
    }, { method, path, body, token: testToken });
    try {
      await mailPage.setRequestInterception(true);
      mailPage.on('request', (req) => {
        const url = new URL(req.url());
        if (url.pathname === '/api/debug/errors') return req.respond({ status: 204, body: '' });
        if (url.hostname.endsWith('.tile.openstreetmap.org')) return req.respond({ status: 200, contentType: 'image/png', body: BLANK_TILE });
        // The draft has no address, so accepting looks nothing up; answer anything that tries
        if (url.hostname === 'nominatim.openstreetmap.org') {
          nominatimRequests.push(`${req.method()} ${url.pathname}`);
          return req.respond({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' }, body: '[]' });
        }
        req.continue();
      });
      mailPage.on('console', (msg) => { if (msg.type() === 'error') mailErrors.push(msg.text()); });
      mailPage.on('pageerror', (err) => mailErrors.push(err.message));
      mailPage.on('dialog', async (d) => { mailDialogs.push(d.message()); await d.accept(); });

      await mailPage.goto(`${baseUrl}/admin/trips.html`, { waitUntil: 'networkidle0', timeout: 20000 });
      const created = await api('POST', '/api/trips', { name: MAIL_TRIP, start_date: '2099-04-13', end_date: '2099-04-15' });
      if (created.status !== 201) throw new Error(`create trip failed: HTTP ${created.status}`);
      mailTripId = created.json.id;

      // One mail check with a schema.org booking that passes the sender check:
      // two events under one reservation number, so one booking with two segments
      const { runTripMailCheck, fakeMailSource } = await import('../../utils/tripMailJob.js');
      ({ pool: db } = await import('../../db/pool.js'));
      const event = (startDate, place) => ({
        '@context': 'http://schema.org', '@type': 'EventReservation', reservationNumber: `E2E-${runId}`,
        reservationFor: { '@type': 'Event', name: MAIL_NAME, startDate,
          location: { '@type': 'Place', name: place, timeZone: 'Europe/London' } },
      });
      const html = `<html><head><script type="application/ld+json">${JSON.stringify([
        event('2099-04-14T10:00:00+01:00', 'E2E Hall'), event('2099-04-15T11:30:00+01:00', 'E2E Annex'),
      ])}</script></head><body><p>Booked.</p></body></html>`;
      const authHeaders = [{ name: 'Authentication-Results',
        value: 'mx.microsoft.com 1; spf=fail smtp.mailfrom=forwarder.example; dkim=pass (signature was verified) header.d=example.com;dmarc=pass action=none header.from=example.com' }];
      const message = {
        internetMessageId: messageId, receivedDateTime: new Date().toISOString(), from: MAIL_SENDER,
        subject: 'E2E booking', html, text: null, headers: authHeaders, webLink: MAIL_LINK,
      };
      // (k) No markup, so the model path reads it; dated in 2097, where no trip is, so it stays unfiled
      const unfiledHtml = '<html><body><p>Your E2E event on 14 July 2097 at 10:00, E2E Unfiled Hall.</p></body></html>';
      const unfiledMessage = { ...message, internetMessageId: unfiledMessageId, subject: 'E2E unfiled booking', html: unfiledHtml, webLink: BAD_LINK };
      const modelReply = JSON.stringify({ bookings: [{ type: 'activity', title: UNFILED_NAME, reference: `E2E-U-${runId}`, start_local: '2097-07-14T10:00',
        start_place: { name: 'E2E Unfiled Hall', address: 'E2E Unfiled Street, London' } }] });
      const result = await runTripMailCheck({
        source: fakeMailSource([message, unfiledMessage]),
        env: { DEPLOY_ENV: process.env.DEPLOY_ENV, TRIPS_ALLOWED_SENDERS: MAIL_SENDER },
        send: async () => ({ status: 'skipped' }),
        ollama: async () => modelReply,
      });
      const logRow = (await db.query('SELECT id, outcome, booking_id, booking_count FROM trip_mail_log WHERE message_id = $1', [messageId])).rows[0];
      mailLogId = logRow?.id ?? null;
      const unfiledLog = (await db.query('SELECT id, outcome, booking_id FROM trip_mail_log WHERE message_id = $1', [unfiledMessageId])).rows[0];
      unfiledLogId = unfiledLog?.id ?? null;
      unfiledId = unfiledLog?.booking_id ?? null;
      const filed = (await api('GET', `/api/trips/${mailTripId}`)).json?.bookings?.find((b) => b.title === MAIL_EVENT);
      interact('Trips mail I20 (j) — one check files the emailed booking as one draft with two segments on its trip',
        result.result === 'ok' && result.imported === 2 && logRow?.outcome === 'imported' && logRow?.booking_count === 1
          && filed?.status === 'draft' && filed?.source === 'email' && filed?.id === logRow?.booking_id
          && filed?.segments?.map(s => `${s.start_date} ${s.start_time}`).join() === '2099-04-14 10:00,2099-04-15 11:30',
        JSON.stringify({ result, outcome: logRow?.outcome, count: logRow?.booking_count, status: filed?.status, source: filed?.source,
          segments: filed?.segments?.map(s => [s.start_date, s.start_time]) }));

      // The trip page lists it under To check; Check and accept, then Save and accept
      await mailPage.goto(`${baseUrl}/admin/trip.html?id=${mailTripId}`, { waitUntil: 'networkidle0', timeout: 20000 });
      await mailPage.waitForFunction((t) => [...document.querySelectorAll('#trip-draft-list .trip-booking-title')].some((el) => el.textContent === t),
        { timeout: 10000 }, MAIL_EVENT);
      interact('Trips mail I20 (j) — the draft shows under To check', true);
      await clickCentred(mailPage, '#trip-draft-list .trip-draft .trip-draft-actions .btn-primary');
      const draftForm = '#trip-draft-list .trip-editor form';
      const submitReady = () => mailPage.waitForFunction((sel) => {
        const button = document.querySelector(`${sel} > .task-actions button[type=submit]`);
        return button && !button.disabled;
      }, { timeout: 8000 }, draftForm);
      await submitReady();
      // Shift dates −1 in accept mode (#768): the form opens again on the moved draft, still to accept
      await clickCentred(mailPage, `${draftForm} .trip-shift-open`);
      await mailPage.$eval(`${draftForm} [name="shift_days"]`, (input) => {
        input.value = '-1';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const draftPreview = await mailPage.$eval(`${draftForm} .trip-shift-preview`, (p) => p.textContent);
      const shiftCall = mailPage.waitForResponse((r) => r.request().method() === 'POST'
        && new URL(r.url()).pathname === `/api/trips/bookings/${filed?.id}/shift`, { timeout: 10000 });
      await clickCentred(mailPage, `${draftForm} .trip-shift-go`);
      const shiftRes = await shiftCall;
      await mailPage.waitForFunction((t) => document.getElementById('trip-status').textContent === t,
        { timeout: 10000 }, `Moved "${MAIL_EVENT}" 1 day earlier.`);
      await submitReady();
      const reopened = await mailPage.$eval(draftForm, (form) => ({
        save: form.querySelector(':scope > .task-actions button[type=submit]').textContent,
        starts: [...form.querySelectorAll('.trip-segment [name="start_date"]')].map((i) => i.value),
      }));
      interact('Trips mail I20 (j) — Shift dates −1 on the draft moves both segments and reopens it to accept',
        draftPreview === 'New dates: 13–14 Apr 2099 (now 14–15 Apr 2099)' && shiftRes.status() === 200
          && reopened.save === 'Save and accept' && reopened.starts.join() === '2099-04-13,2099-04-14',
        JSON.stringify({ preview: draftPreview, status: shiftRes.status(), ...reopened }));
      const accepted = mailPage.waitForResponse((r) => r.request().method() === 'POST' && /\/api\/trips\/bookings\/[^/]+\/accept$/.test(new URL(r.url()).pathname), { timeout: 10000 });
      await clickCentred(mailPage, `${draftForm} > .task-actions button[type=submit]`);
      const acceptRes = await accepted;
      await mailPage.waitForFunction((rows) => rows.every((t) => [...document.querySelectorAll('#trip-timeline .trip-booking-title')].some((el) => el.textContent === t))
        && document.getElementById('trip-draft-section').hidden, { timeout: 10000 }, MAIL_ROWS);
      const after = (await api('GET', `/api/trips/${mailTripId}`)).json?.bookings?.find((b) => b.title === MAIL_EVENT);
      interact('Trips mail I20 (j) — accepted: both segments confirmed on the timeline (on their shifted dates) and gone from To check',
        acceptRes.status() === 200 && after?.status === 'confirmed' && after?.source === 'email'
          && after?.segments?.map(s => s.start_date).join() === '2099-04-13,2099-04-14',
        JSON.stringify({ status: acceptRes.status(), booking: after?.status, starts: after?.segments?.map(s => s.start_date) }));

      // (k) The unfiled draft: Check opens it in the booking form, a fix is saved, it stays an unfiled draft
      const unfiledBefore = (await api('GET', '/api/trips')).json?.drafts?.find((d) => d.id === unfiledId);
      interact('Trips mail I20 (k) — the 2097 booking is an unfiled draft',
        unfiledLog?.outcome === 'imported' && unfiledBefore?.status === 'draft' && unfiledBefore?.trip_id === null
          && unfiledBefore?.title === UNFILED_EVENT,
        JSON.stringify({ outcome: unfiledLog?.outcome, status: unfiledBefore?.status, trip: unfiledBefore?.trip_id }));
      // Since #768 a time or zone flag is on the segment; the booking's own flags are its title, notes and so on
      const unfiledSegment = unfiledBefore?.segments?.[0];
      const noFlags = (flags) => Array.isArray(flags) && flags.length === 0;
      interact('Trips mail I20 (k) — the model-read draft has a review flag on its segment\'s fallback zone; the markup draft has none',
        JSON.stringify(unfiledSegment?.review_flags) === JSON.stringify([{ field: 'start_tz', reason: 'zone-fallback' }])
          && noFlags(unfiledBefore?.review_flags) && noFlags(filed?.review_flags) && (filed?.segments || []).every((s) => noFlags(s.review_flags)),
        JSON.stringify({ unfiled: unfiledBefore?.review_flags, unfiledSegment: unfiledSegment?.review_flags,
          filed: filed?.review_flags, filedSegments: filed?.segments?.map((s) => s.review_flags) }));
      await mailPage.goto(`${baseUrl}/admin/trips.html`, { waitUntil: 'networkidle0', timeout: 20000 });
      await mailPage.waitForFunction((t) => [...document.querySelectorAll('#draft-list .trip-booking-title')].some((el) => el.textContent === t),
        { timeout: 10000 }, UNFILED_EVENT);
      const badge = await mailPage.evaluate((t) => [...document.querySelectorAll('#draft-list .trip-draft')]
        .find((row) => row.querySelector('.trip-booking-title')?.textContent === t)?.querySelector('.trip-flag-badge')?.textContent || '', UNFILED_EVENT);
      interact('Trips mail I20 (k) — the drafts list shows "⚠ 1 to check" on it', badge === '⚠ 1 to check', JSON.stringify(badge));
      const lookupsBefore = nominatimRequests.length;
      await mailPage.click(`#draft-list button[aria-label="Check ${UNFILED_EVENT}"]`);
      const formSel = '#draft-list .trip-editor form';
      await mailPage.waitForSelector(`${formSel} button[type=submit]`, { timeout: 5000 });
      const shown = await mailPage.$eval(formSel, (form) => ({
        title: form.querySelector('[name="title"]').value,
        cards: form.querySelectorAll('.trip-segment').length,
        start: `${form.querySelector('.trip-segment [name="start_date"]').value}T${form.querySelector('.trip-segment [name="start_time"]').value.slice(0, 5)}`,
        zone: form.querySelector('.trip-segment [name="start_tz"]').value,
        address: form.querySelector('.trip-segment [name="start_address"]').value,
        point: form.querySelector('.trip-segment [data-place="start"] .trip-point').textContent,
        save: form.querySelector(':scope > .task-actions button[type=submit]').textContent,
        hint: form.querySelector('.trip-editor-hint')?.textContent || '',
      }));
      interact('Trips mail I20 (k) — Check shows the draft in the booking form, with no accept',
        shown.title === UNFILED_EVENT && shown.cards === 1 && shown.start === '2097-07-14T10:00' && shown.zone === 'Europe/London'
          && shown.address === 'E2E Unfiled Street, London' && shown.point === 'Not on the map' && shown.save === 'Save changes' && shown.hint === 'Add it to a trip to accept it.',
        JSON.stringify(shown));
      // The flag: the summary, the zone's outline and reason (linked by aria-describedby); Looks right clears it
      const flagShown = await mailPage.$eval(formSel, (form) => {
        const zone = form.querySelector('.trip-segment [name="start_tz"]');
        const box = zone.closest('.field-flag-wrap');
        const note = box?.querySelector('.field-flag');
        return {
          summary: form.querySelector('.field-flag-summary')?.textContent || '',
          live: form.querySelector('.field-flag-summary')?.getAttribute('role') || '',
          outlined: Boolean(box?.classList.contains('field-flagged')),
          reason: note?.querySelector('.field-flag-text')?.textContent || '',
          described: Boolean(note?.id) && (zone.getAttribute('aria-describedby') || '').split(' ').includes(note.id),
          others: form.querySelectorAll('.field-flagged').length,
        };
      });
      interact('Trips mail I20 (k) — Check shows "1 thing to check" and the zone outlined with its reason',
        flagShown.summary === '1 thing to check' && flagShown.live === 'status' && flagShown.outlined && flagShown.others === 1
          && flagShown.reason === 'Time zone not found: check the times' && flagShown.described,
        JSON.stringify(flagShown));
      const cleared = mailPage.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/trips/bookings/${unfiledId}`, { timeout: 10000 });
      await mailPage.click(`${formSel} .field-flag-ok`);
      const clearRes = await cleared;
      const clearBody = JSON.parse(clearRes.request().postData() || '{}');
      await mailPage.waitForFunction((sel) => !document.querySelector(`${sel} .field-flagged`) && document.querySelector(`${sel} .field-flag-summary`).hidden,
        { timeout: 5000 }, formSel);
      const draftAfter = (await api('GET', '/api/trips')).json?.drafts?.find((d) => d.id === unfiledId);
      const flagsAfter = [...(draftAfter?.review_flags ?? ['(no draft)']), ...(draftAfter?.segments ?? []).flatMap((s) => s.review_flags ?? [])];
      interact('Trips mail I20 (k) — Looks right sends only clear_flags for the segment\'s zone, removes the outline and summary, and the server has no flags left',
        clearRes.status() === 200 && JSON.stringify(clearBody) === JSON.stringify({ clear_flags: [`${unfiledSegment?.id}:start_tz`] })
          && flagsAfter.length === 0,
        JSON.stringify({ status: clearRes.status(), body: clearBody, flags: flagsAfter }));
      // Cancel after Looks right: the drafts list redraws with no badge, then Check opens it again
      await mailPage.$$eval(`${formSel} button.btn-secondary`, (buttons) => buttons.find((b) => b.textContent === 'Cancel').click());
      await mailPage.waitForFunction(() => !document.querySelector('#draft-list .trip-editor'), { timeout: 5000 });
      // A draft with no flags left has no badge at all: 'none' passes; 'no row' (draft missing) and badge text fail
      const badgeAfter = await mailPage.evaluate((t) => {
        const row = [...document.querySelectorAll('#draft-list .trip-draft')]
          .find((r) => r.querySelector('.trip-booking-title')?.textContent === t);
        if (!row) return 'no row';
        return row.querySelector('.trip-flag-badge')?.textContent ?? 'none';
      }, UNFILED_EVENT);
      interact('Trips mail I20 (k) — after Looks right and Cancel the drafts list shows no "to check" badge', badgeAfter === 'none',
        JSON.stringify(badgeAfter));
      await mailPage.click(`#draft-list button[aria-label="Check ${UNFILED_EVENT}"]`);
      await mailPage.waitForSelector(`${formSel} button[type=submit]`, { timeout: 5000 });
      await mailPage.$eval(`${formSel} [name="title"]`, (input, v) => {
        input.value = v;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }, UNFILED_FIXED);
      const patched = mailPage.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/trips/bookings/${unfiledId}`, { timeout: 10000 });
      await mailPage.click(`${formSel} button[type=submit]`);
      const patchRes = await patched;
      await mailPage.waitForFunction((t) => [...document.querySelectorAll('#draft-list .trip-booking-title')].some((el) => el.textContent === t)
        && !document.querySelector('#draft-list .trip-editor'), { timeout: 10000 }, UNFILED_FIXED);
      const unfiledAfter = (await api('GET', '/api/trips')).json?.drafts?.find((d) => d.id === unfiledId);
      interact('Trips mail I20 (k) — Save keeps it an unfiled draft with the new title',
        patchRes.status() === 200 && unfiledAfter?.title === UNFILED_FIXED && unfiledAfter?.status === 'draft' && unfiledAfter?.trip_id === null,
        JSON.stringify({ status: patchRes.status(), title: unfiledAfter?.title, draft: unfiledAfter?.status, trip: unfiledAfter?.trip_id }));
      interact('Trips mail I20 (k) — nothing went to Nominatim while the draft was open or saved',
        nominatimRequests.length === lookupsBefore, JSON.stringify(nominatimRequests.slice(lookupsBefore)));

      // (k2) A partly read email (#768): the model's booking type is unknown and its
      // start is a bare time, and the dates question gets no answer. The draft is
      // still saved: the type from its segment's kind (flagged), the start a
      // stand-in date (the day the email arrived, set in 2097 so it stays
      // unfiled), each flag shown with its plain label in the booking form.
      const partlyRun = await runTripMailCheck({
        source: fakeMailSource([{ ...message, internetMessageId: partlyMessageId, subject: 'E2E partly read booking',
          receivedDateTime: '2097-08-01T09:00:00Z', html: '<html><body><p>Your E2E event at 10:00, E2E Partly Hall.</p></body></html>', webLink: BAD_LINK }]),
        env: { DEPLOY_ENV: process.env.DEPLOY_ENV, TRIPS_ALLOWED_SENDERS: MAIL_SENDER },
        send: async () => ({ status: 'skipped' }),
        ollama: async (prompt) => (prompt.startsWith('You find the dates of travel legs') ? '{}'
          : JSON.stringify({ bookings: [{ type: 'event', title: PARTLY_NAME, segments: [{ kind: 'activity', start_local: '10:00', start_place: { name: 'E2E Partly Hall' } }] }] })),
      });
      const partlyLog = (await db.query('SELECT id, outcome, booking_id FROM trip_mail_log WHERE message_id = $1', [partlyMessageId])).rows[0];
      partlyLogId = partlyLog?.id ?? null;
      partlyId = partlyLog?.booking_id ?? null;
      const partly = (await api('GET', '/api/trips')).json?.drafts?.find((d) => d.id === partlyId);
      const partlyFlags = { booking: partly?.review_flags, segment: partly?.segments?.[0]?.review_flags };
      interact('Trips mail I20 (k2) — a partly read email is still a draft: type from its segment, a date-only stand-in start, both flagged',
        partlyRun.imported === 1 && partlyLog?.outcome === 'imported' && partly?.type === 'activity' && partly?.title === PARTLY_EVENT
          && partly?.segments?.length === 1 && partly.segments[0].start_date === '2097-08-01' && partly.segments[0].start_time === null
          && (partlyFlags.booking ?? []).some((f) => f.field === 'type' && f.reason === 'type-guessed')
          && (partlyFlags.segment ?? []).some((f) => f.field === 'start_date' && f.reason === 'date-missing'),
        JSON.stringify({ imported: partlyRun.imported, outcome: partlyLog?.outcome, type: partly?.type, start: partly?.segments?.[0]?.start_date,
          time: partly?.segments?.[0]?.start_time, flags: partlyFlags }));
      await mailPage.goto(`${baseUrl}/admin/trips.html`, { waitUntil: 'networkidle0', timeout: 20000 });
      await mailPage.click(`#draft-list button[aria-label="Check ${PARTLY_EVENT}"]`);
      await mailPage.waitForSelector(`${formSel} button[type=submit]`, { timeout: 5000 });
      const partlyShown = await mailPage.$eval(formSel, (form) => {
        const reason = (input) => input?.closest('.field-flag-wrap')?.querySelector('.field-flag-text')?.textContent || '';
        return {
          type: reason(form.querySelector('[name="type"]')),
          date: reason(form.querySelector('.trip-segment [name="start_date"]')),
          dateValue: form.querySelector('.trip-segment [name="start_date"]').value,
        };
      });
      interact('Trips mail I20 (k2) — the form marks the type "Type guessed from the segments: check it" and the date "Date missing: set it"',
        partlyShown.type === 'Type guessed from the segments: check it' && partlyShown.date === 'Date missing: set it' && partlyShown.dateValue === '2097-08-01',
        JSON.stringify(partlyShown));
      await mailPage.$$eval(`${formSel} button.btn-secondary`, (buttons) => buttons.find((b) => b.textContent === 'Cancel').click());
      await mailPage.waitForFunction(() => !document.querySelector('#draft-list .trip-editor'), { timeout: 5000 });

      // (o) The booking is only in the PDF attachment. A one-page PDF built
      // here (Helvetica text, a correct xref), made up: no real flight.
      const e2ePdf = (lines) => {
        const content = lines.map((t, i) => `BT /F1 12 Tf 60 ${760 - i * 20} Td (${t}) Tj ET`).join('\n');
        const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
          '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
          '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
          `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`];
        let out = '%PDF-1.4\n';
        const offsets = [];
        objs.forEach((o, i) => { offsets.push(Buffer.byteLength(out, 'latin1')); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
        const xref = Buffer.byteLength(out, 'latin1');
        out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}`
          + `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
        return Buffer.from(out, 'latin1');
      };
      const pdfBytes = e2ePdf(['E2E E-TICKET', `Booking reference E2EPDF${runId.slice(-4).toUpperCase()}`,
        'Flight ZZ 123 AAC to AAE', '10 May 2096 departs 09:15 arrives 11:40']);
      let pdfPrompt = '';
      const pdfRun = await runTripMailCheck({
        source: fakeMailSource([{ ...message, internetMessageId: pdfMessageId, subject: 'E2E e-ticket', html: null,
          text: 'Your e-ticket is attached.', webLink: BAD_LINK,
          attachments: [{ name: 'e2e-ticket.pdf', contentType: 'application/pdf', isInline: false, bytes: new Uint8Array(pdfBytes) }] }]),
        env: { DEPLOY_ENV: process.env.DEPLOY_ENV, TRIPS_ALLOWED_SENDERS: MAIL_SENDER },
        send: async () => ({ status: 'skipped' }),
        ollama: async (prompt) => {
          if (!pdfPrompt) pdfPrompt = prompt;
          return JSON.stringify({ bookings: [{ type: 'flight', title: 'Flight ZZ123 AAC to AAE', segments: [{ kind: 'flight',
            start_local: '2096-05-10T09:15', end_local: '2096-05-10T11:40',
            details: { flight_number: 'ZZ123', departure_airport: 'AAC', arrival_airport: 'AAE' } }] }] });
        },
      });
      const pdfLog = (await db.query('SELECT id, outcome, booking_id FROM trip_mail_log WHERE message_id = $1', [pdfMessageId])).rows[0];
      pdfLogId = pdfLog?.id ?? null;
      pdfDraftId = pdfLog?.booking_id ?? null;
      const pdfDraft = (await api('GET', '/api/trips')).json?.drafts?.find((d) => d.id === pdfDraftId);
      interact('Trips mail I20 (o) — an emailed PDF attachment fills the draft',
        pdfRun.imported === 1 && pdfLog?.outcome === 'imported' && pdfPrompt.includes('=== Attachment 1 (PDF, 1 pages) ===')
          && pdfPrompt.includes('Flight ZZ 123 AAC to AAE') && pdfDraft?.type === 'flight'
          && /^ZZ ?123$/.test(pdfDraft?.segments?.[0]?.details?.flight_number ?? ''),
        JSON.stringify({ imported: pdfRun.imported, outcome: pdfLog?.outcome, attachmentInPrompt: pdfPrompt.includes('=== Attachment 1'),
          type: pdfDraft?.type, flight: pdfDraft?.segments?.[0]?.details?.flight_number }));

      // (p) A tour itinerary only in the PDF (#776): read a day at a time
      const TOUR_TOWNS = ['Aaville', 'Aaville', 'Bbtown', 'Cctown'];
      const tourPdf = e2ePdf(['E2E SAMPLE TOUR', 'DAY 1', 'Arrive in Aaville.', 'DAY 2', 'Walk around Aaville.',
        'DAY 3', 'Drive to Bbtown.', 'DAY 4', 'Drive to Cctown.']);
      const dayWindows = [];
      const tourRun = await runTripMailCheck({
        source: fakeMailSource([{ ...message, internetMessageId: tourMessageId, subject: 'E2E tour itinerary', html: null,
          text: 'Trip: E2E Sample Tour\nDates: 3 Mar 2096 - 7 Mar 2096\nYour itinerary is attached.', webLink: BAD_LINK,
          attachments: [{ name: 'e2e-tour.pdf', contentType: 'application/pdf', isInline: false, bytes: new Uint8Array(tourPdf) }] }]),
        env: { DEPLOY_ENV: process.env.DEPLOY_ENV, TRIPS_ALLOWED_SENDERS: MAIL_SENDER },
        send: async () => ({ status: 'skipped' }),
        ollama: async (prompt, opts = {}) => {
          if (!prompt.startsWith('You read one day')) return JSON.stringify({ bookings: [] });
          dayWindows.push(opts.ctx);
          const day = Number(/DAY (\d)/.exec(prompt.slice(prompt.indexOf('<<<EMAIL_START>>>')))?.[1] ?? 0);
          const town = TOUR_TOWNS[day - 1];
          return JSON.stringify(town ? { town, lines: [`Day in ${town}`], travel: [] } : {});
        },
      });
      const tourLog = (await db.query('SELECT id, outcome, booking_id FROM trip_mail_log WHERE message_id = $1', [tourMessageId])).rows[0];
      tourLogId = tourLog?.id ?? null;
      tourDraftId = tourLog?.booking_id ?? null;
      const tourDraft = (await api('GET', '/api/trips')).json?.drafts?.find((d) => d.id === tourDraftId);
      const tourStays = (tourDraft?.segments ?? []).filter((s) => s.kind === 'stay').map((s) => [s.start_place_name ?? null, s.start_date, s.end_date]); // the API's flat place columns
      interact('Trips mail I20 (p) — a tour itinerary PDF is read a day at a time: one tour draft with its three stays',
        tourRun.imported === 1 && tourLog?.outcome === 'imported' && tourDraft?.type === 'tour'
          && dayWindows.length === 4 && dayWindows.every((c) => c === 4096)
          && JSON.stringify(tourStays) === JSON.stringify([['Hotel', '2096-03-03', '2096-03-05'], ['Hotel', '2096-03-05', '2096-03-06'], ['Hotel', '2096-03-06', '2096-03-07']]),
        JSON.stringify({ imported: tourRun.imported, outcome: tourLog?.outcome, type: tourDraft?.type, dayWindows, stays: tourStays }));

      // (l) Forwarded emails: the log lists (j)'s email; Read again queues it (the
      // fake message isn't in the real mailbox, so the server's check leaves it
      // queued); Check now answers with a result line. Both run the server's
      // real check (2 of its 6-a-minute run limit); finally deletes the row by id.
      await mailPage.evaluate(() => { document.getElementById('trip-mail').open = true; });
      const rowSel = `#trip-mail-log li[data-log-id="${mailLogId}"]`;
      await mailPage.waitForSelector(rowSel, { timeout: 10000 });
      const listed = await mailPage.$eval(rowSel, (li) => ({
        link: li.querySelector('.trip-mail-what a')?.textContent || '',
        href: li.querySelector('.trip-mail-what a')?.getAttribute('href') || '',
        badge: li.querySelector('.activity-badge')?.textContent || '',
        button: li.querySelector('.trip-mail-reread')?.textContent || '',
      }));
      interact('Trips mail I20 (l) — Forwarded emails lists the (j) email: its booking linked to its trip, Imported, Read again',
        listed.link === MAIL_EVENT && listed.href === `/admin/trip.html?id=${mailTripId}` && listed.badge === 'Imported' && listed.button === 'Read again',
        JSON.stringify(listed));
      // Open email: null means the row has no link element at all (told apart from a link with the wrong values)
      const opener = await mailPage.$eval(rowSel, (li) => {
        const a = li.querySelector('a.trip-mail-open');
        return a ? { text: a.textContent, href: a.getAttribute('href'), target: a.getAttribute('target'), rel: a.getAttribute('rel') } : null;
      });
      interact('Trips mail I20 (l) — the (j) row has "Open email ↗" to its Outlook link, in a new tab with noopener noreferrer',
        opener !== null && opener.text === 'Open email ↗' && opener.href === MAIL_LINK && opener.target === '_blank' && opener.rel === 'noopener noreferrer',
        JSON.stringify(opener));
      // The (k) row must be listed first, so a missing row is never read as a row without a link
      if (!unfiledLogId) throw new Error('the (k) email has no trip_mail_log row');
      const badRowSel = `#trip-mail-log li[data-log-id="${unfiledLogId}"]`;
      await mailPage.waitForSelector(badRowSel, { timeout: 10000 });
      const badRow = await mailPage.$eval(badRowSel, (li) => ({
        listed: true, links: li.querySelectorAll('a.trip-mail-open').length, anyOutside: [...li.querySelectorAll('a')].some((a) => /e2e\.invalid/.test(a.href)),
      }));
      const storedBad = (await db.query('SELECT web_link FROM trip_mail_log WHERE id = $1', [unfiledLogId])).rows[0];
      interact('Trips mail I20 (l) — the (k) row, whose link is not Outlook\'s, is listed with no Open email link (stored null)',
        badRow.listed === true && badRow.links === 0 && badRow.anyOutside === false && storedBad !== undefined && storedBad.web_link === null,
        JSON.stringify({ badRow, storedBad }));
      const dialogsBefore = mailDialogs.length;
      const reread = mailPage.waitForResponse((r) => r.request().method() === 'POST'
        && new URL(r.url()).pathname === `/api/trips/mail/log/${mailLogId}/reread`, { timeout: 60000 });
      // after Read again the page reloads the drafts and the log (afterRun, mail-log.js); Check now is
      // pressed only once that reload is done, so the list moving can't take the click elsewhere
      const rereadReloaded = mailPage.waitForResponse((r) => r.request().method() === 'GET'
        && new URL(r.url()).pathname === '/api/trips/mail/log', { timeout: 60000 });
      await watchMailStatus();
      await mailPage.click(`${rowSel} .trip-mail-reread`);
      const rereadStarted = Date.now();
      const rereadRes = await reread;
      const rereadMs = Date.now() - rereadStarted;
      await mailPage.waitForFunction((sel) => document.querySelector(`${sel} .trip-mail-queued`)?.textContent === 'Queued', { timeout: 15000 }, rowSel);
      await rereadReloaded;
      const rereadSeen = await mailStatusSeen();
      interact('Trips mail I20 (l) — while Read again waits, the status says PDFs and tours can take a few minutes (#776)',
        rereadSeen.includes(MAIL_WAIT), JSON.stringify(rereadSeen));
      const queuedRow = (await db.query('SELECT outcome, booking_id FROM trip_mail_log WHERE id = $1', [mailLogId])).rows[0];
      const stillHeld = (await api('GET', `/api/trips/${mailTripId}`)).json?.bookings?.some((b) => b.title === MAIL_EVENT);
      interact('Trips mail I20 (l) — Read again asks first, then the row shows Queued; the old booking stays',
        [200, 202].includes(rereadRes.status()) && mailDialogs[dialogsBefore] === 'Read this email again? A new draft is added; the existing one stays.'
          && queuedRow?.outcome === 'requeued' && queuedRow?.booking_id === null && stillHeld === true,
        JSON.stringify({ status: rereadRes.status(), ms: rereadMs, dialog: mailDialogs[dialogsBefore], row: queuedRow, stillHeld }));
      const checked = mailPage.waitForResponse((r) => r.request().method() === 'POST'
        && new URL(r.url()).pathname === '/api/trips/mail/check-now', { timeout: 60000 });
      await watchMailStatus();
      // if the answer never comes, say whether the request went out and how the page stood (#776 deploy)
      const checkSent = [];
      const onCheckRequest = (r) => { if (new URL(r.url()).pathname === '/api/trips/mail/check-now') checkSent.push(r.method()); };
      mailPage.on('request', onCheckRequest);
      const checkState = () => mailPage.evaluate(() => ({
        disabled: document.getElementById('trip-mail-check')?.disabled ?? null,
        status: document.getElementById('trip-mail-status')?.textContent ?? null,
        alert: document.getElementById('trip-mail-alert')?.textContent ?? null,
      })).catch(() => null);
      // pressed on the element itself, not at screen coordinates a re-render could move
      await mailPage.$eval('#trip-mail-check', (b) => b.click());
      const checkRes = await checked.catch(async (e) => {
        throw new Error(`${e.message} — check-now sent=${JSON.stringify(checkSent)} page=${JSON.stringify(await checkState())}`);
      }).finally(() => mailPage.off('request', onCheckRequest));
      const checkBody = await checkRes.json().catch(() => ({}));
      await mailPage.waitForFunction((waiting) => {
        const line = document.getElementById('trip-mail-status').textContent;
        return (line && line !== waiting) || document.getElementById('trip-mail-alert').textContent;
      }, { timeout: 15000 }, MAIL_WAIT);
      const checkSeen = await mailStatusSeen();
      interact('Trips mail I20 (l) — while Check now waits, the status says PDFs and tours can take a few minutes (#776)',
        checkSeen.includes(MAIL_WAIT), JSON.stringify(checkSeen));
      const checkLine = await mailPage.$eval('#trip-mail-status', (p) => p.textContent);
      const checkAlert = await mailPage.$eval('#trip-mail-alert', (p) => p.textContent);
      interact('Trips mail I20 (l) — Check now answers with a result line (ok or not set up on dev; 409 while the timer runs)',
        (checkRes.status() === 200 && ['ok', 'not-configured'].includes(checkBody.result) && /^(Checked|Mail isn't set up yet)/.test(checkLine))
          || (checkRes.status() === 409 && checkAlert === 'A check is already running'),
        JSON.stringify({ status: checkRes.status(), result: checkBody.result, line: checkLine, alert: checkAlert }));

      const realMailErrors = mailErrors.filter((e) => !e.includes('zlib'));
      interact('Trips mail I20 (j) — no console errors on these pages', realMailErrors.length === 0, realMailErrors.join('; '));
    } catch (e) {
      interact('Trips mail (I20 j)', false, e.message);
    } finally {
      try {
        if (mailTripId) await api('DELETE', `/api/trips/${mailTripId}`);
      } catch {}
      try {
        if (unfiledId) await api('DELETE', `/api/trips/bookings/${unfiledId}`);
      } catch {}
      try {
        if (partlyId) await api('DELETE', `/api/trips/bookings/${partlyId}`);
      } catch {}
      try {
        if (pdfDraftId) await api('DELETE', `/api/trips/bookings/${pdfDraftId}`);
      } catch {}
      try {
        if (tourDraftId) await api('DELETE', `/api/trips/bookings/${tourDraftId}`);
      } catch {}
      try {
        for (const id of [mailLogId, unfiledLogId, partlyLogId, pdfLogId, tourLogId].filter(Boolean)) {
          if (!db) break;
          await db.query("DELETE FROM notification_sends WHERE kind = 'trip-mail' AND item_id = $1", [id]);
          await db.query('DELETE FROM trip_mail_log WHERE id = $1', [id]);
        }
      } catch {}
      // (o)'s and (p)'s drafts have flight and tour titles, so the title sweep below misses them: by their messages
      try {
        if (db) await db.query("DELETE FROM trip_bookings WHERE source = 'email' AND status = 'draft' AND source_message_id = ANY($1)", [[pdfMessageId, tourMessageId]]);
      } catch {}
      // A check that threw midway may leave E2E drafts unfiled (no id recorded):
      // sweep them by their title prefix, log rows (and their sends) first, as
      // deleting a booking only nulls its trip_mail_log.booking_id
      try {
        if (db) {
          const { rows: leftover } = await db.query(
            `SELECT id FROM trip_bookings WHERE status = 'draft' AND source = 'email'
               AND (title LIKE 'E2E mail event %' OR title LIKE 'E2E unfiled %'
                    OR title LIKE 'Activity · E2E mail event %' OR title LIKE 'Activity · E2E unfiled %')`);
          const ids = leftover.map((r) => r.id);
          if (ids.length) {
            await db.query(`DELETE FROM notification_sends WHERE kind = 'trip-mail'
              AND item_id IN (SELECT id FROM trip_mail_log WHERE booking_id = ANY($1::uuid[]))`, [ids]);
            await db.query('DELETE FROM trip_mail_log WHERE booking_id = ANY($1::uuid[])', [ids]);
            await db.query('DELETE FROM trip_bookings WHERE id = ANY($1::uuid[])', [ids]);
            console.log(`  🧹 swept ${ids.length} leftover E2E mail draft(s)`);
          }
        }
      } catch (e) {
        console.log(`  ⚠ E2E mail draft sweep failed — ${e.message}`);
      }
      await db?.end().catch(() => {});
      await mailPage.close().catch(() => {});
    }
  }

  // S-final: no unhandled JS exceptions fired during interactions (#397)
  // Uses pageErrorsAtLoad snapshot so errors already reported in S2b aren't double-counted.
  const interactionPageErrors = pageErrors.slice(pageErrorsAtLoad);
  smoke(
    'No unhandled JS exceptions during interactions',
    interactionPageErrors.length === 0,
    interactionPageErrors.join('; '),
  );

} catch (err) {
  console.error('\n💥 Test runner crashed:', err.message);
  failures.push('runner crash: ' + err.message);
} finally {
  // ── Cleanup: delete any [E2E] test data the tests didn't clean up ─────────
  // Best-effort: failures here don't affect the test result.
  if (browser) {
    try {
      await deleteTestData(browser);

      const pages = await browser.pages();
      for (const p of pages) {
        await p.evaluate(() => {
          try { localStorage.removeItem('adminToken'); } catch {}
        }).catch(() => {});
      }
    } catch {}
    await browser.close();
  }
}

// ── Summary ───────────────────────────────────────────────────────────────────

const totalFailed = failures.length;
const status = totalFailed === 0 ? 'OK' : 'FAIL';

console.log('\n' + '='.repeat(60));
if (totalFailed === 0) {
  console.log(`✅ All tests passed — smoke ${smokePass}/${smokeTotal}, interactions ${interactPass}/${interactTotal}`);
} else {
  console.log(`❌ ${totalFailed} failure(s):`);
  failures.forEach(f => console.log(`   • ${f}`));
}
console.log('='.repeat(60));
console.log(
  `[admin-e2e] status=${status} smoke=${smokePass}/${smokeTotal} interactions=${interactPass}/${interactTotal}\n`,
);

process.exit(totalFailed > 0 ? 1 : 0);
