#!/usr/bin/env node
/**
 * Load each public page in a real browser and fail if any unhandled JS
 * exceptions occur. Catches the class of errors (null dereferences, failed
 * imports) that curl-based smoke tests cannot see.
 *
 * Discovered during #389 (jQuery removal): blog and travel pages had JS errors
 * that the HTTP smoke suite did not flag. Only visible once a browser ran the
 * page JS.
 *
 * Usage: node test-public-pages.js <base-url>
 * Example: node test-public-pages.js https://nginx:3001
 *
 * Exits 0 if all pages load without unhandled JS errors.
 * Exits 1 if any page throws an unhandled exception.
 *
 * IMPORTANT: intercepts POST /api/debug/errors so headless-Chromium internal
 * noise ("Couldn't load fs/zlib" etc.) does not write to the live client_errors
 * table and trigger false alert emails.
 */

import puppeteer from 'puppeteer';

const baseUrl = process.argv[2];
if (!baseUrl) {
  console.error('Usage: node test-public-pages.js <base-url>');
  process.exit(1);
}

// Static pages always included — individual content pages added dynamically below.
const STATIC_PAGES = [
    '/', '/blog/', '/travel/', '/login/', '/setup/',
    // Christmas theme forced on (#664): the same pages must load cleanly with snow running
    '/?christmas=1', '/blog/?christmas=1', '/travel/?christmas=1',
    // Admin sub-pages (#378) — unauthenticated load still runs all page JS before the auth redirect
    '/admin/', '/admin/posts.html', '/admin/travel.html', '/admin/deploy.html', '/admin/ai-lab.html',
    '/admin/media.html', '/admin/stats.html', '/admin/settings.html',
    '/admin/workspace/', '/admin/workspace/tasks.html', '/admin/workspace/notes.html',
];

// ── Dynamic slug discovery ────────────────────────────────────────────────────

// Fetch the first item from an API endpoint and return the value of `field`.
// Uses a puppeteer page so the browser's --ignore-certificate-errors flag
// handles the self-signed dev cert — no Node-level TLS bypass needed.
// Returns null if the request fails or no item is found.
async function fetchFirstField(browser, apiPath, field) {
  const page = await browser.newPage();
  try {
    const items = await page.evaluate(async (url) => {
      try {
        const res = await fetch(url);
        return res.ok ? res.json() : null;
      } catch { return null; }
    }, `${baseUrl}${apiPath}`);
    const found = Array.isArray(items) ? items.find((i) => i[field]) : null;
    return found ? found[field] : null;
  } catch {
    return null;
  } finally {
    await page.close();
  }
}

// ── Test runner ───────────────────────────────────────────────────────────────

let browser;
const results = { passed: [], failed: [] };

async function testPage(page, path) {
  const url = `${baseUrl}${path}`;
  const pageErrors = [];

  await page.setRequestInterception(true);
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/api/debug/errors')) {
      req.respond({ status: 200, contentType: 'application/json', body: '{"received":true}' });
      return;
    }
    req.continue();
  });

  page.on('pageerror', (err) => {
    if (!err.message.includes('-extension://')) {
      pageErrors.push(err.message);
    }
  });

  let response;
  try {
    response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
  } catch (err) {
    results.failed.push(`${path} — navigation failed: ${err.message}`);
    console.log(`  ❌ ${path} — navigation failed: ${err.message}`);
    return;
  }

  const status = response ? response.status() : 0;
  // 401 is expected for pages that redirect unauthenticated users — still load the page JS
  if (!response || (status >= 400 && status !== 401)) {
    results.failed.push(`${path} — HTTP ${status}`);
    console.log(`  ❌ ${path} — HTTP ${status}`);
    return;
  }

  // Allow deferred module imports and inline scripts to finish executing
  await new Promise((r) => setTimeout(r, 1500));

  if (pageErrors.length === 0) {
    results.passed.push(path);
    console.log(`  ✅ ${path}`);
  } else {
    results.failed.push(`${path} — ${pageErrors.length} JS error(s): ${pageErrors[0]}`);
    console.log(`  ❌ ${path} — ${pageErrors.length} unhandled JS error(s):`);
    pageErrors.forEach((e) => console.log(`     • ${e}`));
  }
}

// ── Christmas theme (#664) ─────────────────────────────────────────────────────
// ?christmas=1 / ?christmas=0 force the theme on or off, so these pass in any month.
function check(name, ok, detail = '') {
  if (ok) { results.passed.push(`christmas: ${name}`); console.log(`  ✅ ${name}`); }
  else { results.failed.push(`christmas: ${name} — ${detail}`); console.log(`  ❌ ${name} — ${detail}`); }
}

async function openPage(path, setup) {
  const page = await browser.newPage();
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/api/debug/errors')) {
      req.respond({ status: 200, contentType: 'application/json', body: '{"received":true}' });
      return;
    }
    req.continue();
  });
  if (setup) await setup(page);
  await page.goto(`${baseUrl}${path}`, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await new Promise((r) => setTimeout(r, 800));
  return page;
}

async function seasonState(page) {
  return page.evaluate(() => {
    const toggle = document.getElementById('snow-toggle');
    const dark = document.getElementById('dark-mode-toggle');
    return {
      season: document.documentElement.getAttribute('data-season'),
      toggle: !!toggle,
      pressed: toggle ? toggle.getAttribute('aria-pressed') : null,
      canvas: !!document.getElementById('snow-canvas'),
      beforeDark: !!(toggle && dark && (toggle.compareDocumentPosition(dark) & Node.DOCUMENT_POSITION_FOLLOWING)),
      stored: (() => { try { return localStorage.getItem('snow'); } catch { return 'unavailable'; } })(),
    };
  });
}

async function runChristmasChecks() {
  console.log('\n🎄 Christmas theme (#664)');
  let page;
  try {
    // The date rule, edges included, and the URL overrides
    page = await openPage('/?christmas=0');
    const rule = await page.evaluate(() => {
      const f = window.akSeason && window.akSeason.isChristmas;
      if (typeof f !== 'function') return null;
      return {
        nov30: f(new Date(2026, 10, 30, 23, 59), ''),
        dec1: f(new Date(2026, 11, 1, 0, 0), ''),
        dec31: f(new Date(2026, 11, 31, 23, 59), ''),
        jan1: f(new Date(2027, 0, 1, 0, 0), ''),
        forcedOn: f(new Date(2026, 6, 1), '?christmas=1'),
        forcedOff: f(new Date(2026, 11, 10), '?christmas=0'),
        junk: f(new Date(2026, 6, 1), '?christmas=yes'),
      };
    });
    check('date rule: on 1–31 Dec only; ?christmas=1/0 force it; other values ignored',
      rule && !rule.nov30 && rule.dec1 && rule.dec31 && !rule.jan1 && rule.forcedOn && !rule.forcedOff && !rule.junk,
      JSON.stringify(rule));
    const off = await seasonState(page);
    check('?christmas=0: no theme, no snow toggle, no snow', !off.season && !off.toggle && !off.canvas, JSON.stringify(off));
    await page.close();

    page = await openPage('/?christmas=1');
    const on = await seasonState(page);
    check('?christmas=1 on the home page (nav built by nav.js): theme on, ❄ toggle pressed, snow falling',
      on.season === 'christmas' && on.toggle && on.pressed === 'true' && on.canvas, JSON.stringify(on));

    // The toggle stops the snow, is remembered, and starts it again
    await page.click('#snow-toggle');
    const stopped = await seasonState(page);
    check('❄ stops the snow and remembers it', !stopped.canvas && stopped.pressed === 'false' && stopped.stored === 'off', JSON.stringify(stopped));
    await page.goto(`${baseUrl}/?christmas=1`, { waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, 800));
    const reloaded = await seasonState(page);
    check('snow stays off after a reload (decorations stay)', reloaded.season === 'christmas' && !reloaded.canvas && reloaded.pressed === 'false', JSON.stringify(reloaded));
    await page.click('#snow-toggle');
    const restarted = await seasonState(page);
    check('❄ again starts the snow', restarted.canvas && restarted.pressed === 'true' && restarted.stored === null, JSON.stringify(restarted));
    await page.close();

    page = await openPage('/login/?christmas=1');
    const login = await seasonState(page);
    check('login page: ❄ toggle sits before the dark mode button', login.toggle && login.beforeDark, JSON.stringify(login));
    await page.close();

    // localStorage throwing (some private modes) must not break the theme
    page = await openPage('/?christmas=1', (p) => p.evaluateOnNewDocument(() => {
      Object.defineProperty(window, 'localStorage', { get() { throw new Error('blocked'); } });
    }));
    const noStore = await seasonState(page);
    let clicked = false;
    if (noStore.toggle) { await page.click('#snow-toggle'); clicked = !(await seasonState(page)).canvas; }
    check('localStorage blocked: theme, snow and toggle still work', noStore.season === 'christmas' && noStore.canvas && clicked, JSON.stringify({ ...noStore, clicked }));
    await page.close();

    // ── The look (Task 2): header, lights, accents change; body text doesn't
    const look = async (path, theme) => {
      const p = await openPage(path, theme ? (pg) => pg.evaluateOnNewDocument((t) => { try { localStorage.setItem('theme', t); } catch {} }, theme) : null);
      const v = await p.evaluate(() => {
        const header = document.querySelector('body > header');
        const cs = getComputedStyle(header);
        const after = getComputedStyle(header, '::after');
        return {
          headerBg: cs.backgroundImage,
          lights: after.content,
          lightsAnim: after.animationName,
          accent: getComputedStyle(document.documentElement).getPropertyValue('--color-accent').trim(),
          nav: getComputedStyle(document.querySelector('body > nav, nav:not(.admin-subnav)')).backgroundColor,
          text: getComputedStyle(document.body).color,
        };
      });
      await p.close();
      return v;
    };
    for (const theme of ['light', 'dark']) {
      const plain = await look('/?christmas=0', theme);
      const xmas = await look('/?christmas=1', theme);
      check(`${theme}: header, nav and accent colours change`,
        xmas.headerBg !== plain.headerBg && xmas.nav !== plain.nav && xmas.accent !== plain.accent, JSON.stringify({ plain, xmas }));
      check(`${theme}: string of lights under the header`, xmas.lights && xmas.lights !== 'none' && xmas.lights !== 'normal', `content=${xmas.lights}`);
      check(`${theme}: body text colour unchanged`, xmas.text === plain.text, `${plain.text} → ${xmas.text}`);
    }

    // Reduced motion: no snow, no twinkle, no toggle
    page = await openPage('/?christmas=1', (pg) => pg.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]));
    const calm = await page.evaluate(() => ({
      canvas: !!document.getElementById('snow-canvas'),
      toggle: !!document.getElementById('snow-toggle'),
      anim: getComputedStyle(document.querySelector('body > header'), '::after').animationName,
      season: document.documentElement.getAttribute('data-season'),
    }));
    check('reduced motion: decorations stay, no snow, no twinkle, no toggle', calm.season === 'christmas' && !calm.canvas && !calm.toggle && calm.anim === 'none', JSON.stringify(calm));
    await page.close();

    // Snow never catches clicks: a nav link still navigates while it falls
    page = await openPage('/?christmas=1');
    const blogLink = await page.$('ul.nav a[href="/blog/"]');
    const box = blogLink && await blogLink.boundingBox();
    if (!box) await page.evaluate(() => { const t = document.querySelector('.nav-toggle'); if (t && getComputedStyle(t).display !== 'none') t.click(); });
    const target = box || await (await page.$('ul.nav a[href="/blog/"]')).boundingBox();
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 8000 }),
      page.mouse.click(target.x + target.width / 2, target.y + target.height / 2),
    ]);
    check('snow lets clicks through: Blog link navigates', new URL(page.url()).pathname === '/blog/', page.url());
    await page.close();

    // Admin pages redirect to /login/ (public, themed) without a session, so
    // check their HTML instead: none of them loads season.js
    page = await openPage('/?christmas=0');
    const adminPaths = STATIC_PAGES.filter((p) => p.startsWith('/admin/'));
    const withSeason = await page.evaluate(async (base, paths) => {
      const hits = [];
      for (const p of paths) {
        const html = await (await fetch(base + p)).text();
        if (html.includes('season.js')) hits.push(p);
      }
      return hits;
    }, baseUrl, adminPaths);
    check(`admin pages never load the theme (${adminPaths.length} checked)`, withSeason.length === 0, `season.js in: ${withSeason.join(', ')}`);
    await page.close();
    page = null;
  } catch (err) {
    check('Christmas checks ran', false, err.message);
  } finally {
    if (page) await page.close().catch(() => {});
  }
}

async function run() {
  console.log(`\n🧪 Public Pages — JS Runtime Error Check`);
  console.log(`📍 Base URL: ${baseUrl}\n`);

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

    // Discover live content slugs/ids so post pages are exercised too (#397).
    // Done via a browser page so --ignore-certificate-errors covers the self-signed
    // dev cert — no rejectUnauthorized bypass in Node code.
    const seasonOnly = process.env.SEASON_ONLY === '1';
    const [blogSlug, travelId] = seasonOnly ? [null, null] : await Promise.all([
      fetchFirstField(browser, '/api/posts', 'slug'),
      fetchFirstField(browser, '/api/travel', 'id'),
    ]);

    const pages = [...STATIC_PAGES];

    if (blogSlug) {
      pages.push(`/blog/post/?slug=${encodeURIComponent(blogSlug)}`);
      console.log(`  ℹ️  blog post discovered: /blog/post/?slug=${blogSlug}`);
    } else {
      console.log('  ⚠️  no published blog post found — /blog/post/ skipped');
    }

    if (travelId) {
      pages.push(`/travel/post/?id=${encodeURIComponent(travelId)}`);
      console.log(`  ℹ️  travel post discovered: /travel/post/?id=${travelId}`);
    } else {
      console.log('  ⚠️  no travel memory found — /travel/post/ skipped');
    }

    console.log('');

    if (!seasonOnly) {
      for (const path of pages) {
        const page = await browser.newPage();
        await testPage(page, path);
        await page.close();
      }
    }

    await runChristmasChecks();
  } catch (err) {
    results.failed.push(`Test runner crashed: ${err.message}`);
    console.error(`\n❌ Test runner crashed: ${err.message}`);
  } finally {
    if (browser) await browser.close();

    const total = results.passed.length + results.failed.length;
    console.log(`\n${'='.repeat(50)}`);
    console.log(`✅ Passed: ${results.passed.length} / ${total}`);
    if (results.failed.length) {
      console.log(`❌ Failed: ${results.failed.length}`);
      results.failed.forEach((r) => console.log(`   • ${r}`));
    }
    console.log(`${'='.repeat(50)}`);
    const status = results.failed.length > 0 ? 'FAIL' : 'OK';
    console.log(
      `[public-pages] status=${status} passed=${results.passed.length} ` +
        `failed=${results.failed.length} total=${total}\n`,
    );
    process.exit(results.failed.length > 0 ? 1 : 0);
  }
}

run().catch((err) => {
  console.error('Unhandled error:', err);
  process.exit(1);
});
