/**
 * Christmas theme on the public pages (#664).
 *
 * season.js marks public pages with data-season="christmas" from 1 to 31
 * December. ?christmas=1 / ?christmas=0 force it on or off, so every check
 * here passes in any month. Runs on Chromium and Firefox with the public
 * pages check (npm run test:public-pages).
 *
 * Read-only: POST /api/debug/errors is answered here, never sent.
 */
import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.route('**/api/debug/errors', (route) => {
    if (route.request().method() === 'POST') {
      route.fulfill({ status: 200, contentType: 'application/json', body: '{"received":true}' });
    } else {
      route.continue();
    }
  });
});

// What the theme put on the page
function seasonState(page) {
  return page.evaluate(() => {
    const toggle = document.getElementById('snow-toggle');
    const dark = document.getElementById('dark-mode-toggle');
    let stored;
    try { stored = localStorage.getItem('snow'); } catch { stored = 'unavailable'; }
    return {
      season: document.documentElement.getAttribute('data-season'),
      toggle: !!toggle,
      pressed: toggle ? toggle.getAttribute('aria-pressed') : null,
      canvas: !!document.getElementById('snow-canvas'),
      beforeDark: !!(toggle && dark && (toggle.compareDocumentPosition(dark) & Node.DOCUMENT_POSITION_FOLLOWING)),
      stored,
    };
  });
}

async function open(page, path) {
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.readyState !== 'loading');
}

// Opening the mobile menu first when the nav is collapsed (phone-sized projects)
async function clickToggle(page) {
  const toggle = page.locator('#snow-toggle');
  if (!(await toggle.isVisible())) await page.locator('.nav-toggle').click();
  await toggle.click();
}

test('date rule: on 1–31 December only; ?christmas=1/0 force it; other values ignored', async ({ page }) => {
  await open(page, '/?christmas=0');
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
  expect(rule).toEqual({ nov30: false, dec1: true, dec31: true, jan1: false, forcedOn: true, forcedOff: false, junk: false });
});

test('?christmas=0: no theme, no snow toggle, no snow', async ({ page }) => {
  await open(page, '/?christmas=0');
  expect(await seasonState(page)).toMatchObject({ season: null, toggle: false, canvas: false });
});

test('home page (nav built by nav.js): theme on, ❄ pressed, snow falling', async ({ page }) => {
  await open(page, '/?christmas=1');
  expect(await seasonState(page)).toMatchObject({ season: 'christmas', toggle: true, pressed: 'true', canvas: true });
});

test('❄ stops the snow, is remembered across a reload, and starts it again', async ({ page }) => {
  await open(page, '/?christmas=1');
  await clickToggle(page);
  expect(await seasonState(page)).toMatchObject({ canvas: false, pressed: 'false', stored: 'off' });

  await open(page, '/?christmas=1');
  expect(await seasonState(page)).toMatchObject({ season: 'christmas', canvas: false, pressed: 'false' });

  await clickToggle(page);
  expect(await seasonState(page)).toMatchObject({ canvas: true, pressed: 'true', stored: null });
});

test('login page (static nav markup): ❄ sits before the dark mode button', async ({ page }) => {
  await open(page, '/login/?christmas=1');
  expect(await seasonState(page)).toMatchObject({ toggle: true, beforeDark: true });
});

test('localStorage blocked: theme, snow and toggle still work', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', { get() { throw new Error('blocked'); } });
  });
  await open(page, '/?christmas=1');
  expect(await seasonState(page)).toMatchObject({ season: 'christmas', canvas: true });
  await clickToggle(page);
  expect(await seasonState(page)).toMatchObject({ canvas: false, pressed: 'false' });
});

test('admin pages never load the theme', async ({ page, request }) => {
  // Without a session they redirect to the public, themed /login/, so read their HTML
  const paths = ['/admin/', '/admin/posts.html', '/admin/travel.html', '/admin/deploy.html', '/admin/ai-lab.html',
    '/admin/media.html', '/admin/stats.html', '/admin/settings.html',
    '/admin/workspace/', '/admin/workspace/tasks.html', '/admin/workspace/notes.html',
    '/admin/workspace/snippets.html', '/admin/workspace/bookmarks.html', '/admin/workspace/routines.html',
    '/admin/trips.html', '/admin/trip.html'];
  const withSeason = [];
  for (const p of paths) {
    const html = await (await request.get(p)).text();
    if (html.includes('season.js')) withSeason.push(p);
  }
  expect(withSeason).toEqual([]);
  await open(page, '/?christmas=0'); // keeps the page fixture used
});

// The look: header, nav and accents change; body text doesn't
async function look(page, path, theme) {
  await page.addInitScript((t) => { try { localStorage.setItem('theme', t); } catch { /* blocked */ } }, theme);
  await open(page, path);
  // body fades its colours over 0.3s when dark mode applies: read them once settled
  await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a instanceof CSSTransition).map((a) => a.finished.catch(() => {}))));
  return page.evaluate(() => {
    const header = document.querySelector('body > header');
    const after = getComputedStyle(header, '::after');
    return {
      headerBg: getComputedStyle(header).backgroundImage,
      lights: after.content,
      lightsAnim: after.animationName,
      accent: getComputedStyle(document.documentElement).getPropertyValue('--color-accent').trim(),
      nav: getComputedStyle(document.querySelector('nav:not(.admin-subnav)')).backgroundColor,
      text: getComputedStyle(document.body).color,
    };
  });
}

for (const theme of ['light', 'dark']) {
  test(`${theme}: header, nav and accent change, lights shown, body text unchanged`, async ({ browser }) => {
    const plainPage = await browser.newPage();
    const plain = await look(plainPage, '/?christmas=0', theme);
    await plainPage.close();
    const xmasPage = await browser.newPage();
    const xmas = await look(xmasPage, '/?christmas=1', theme);
    await xmasPage.close();
    expect(xmas.headerBg).not.toBe(plain.headerBg);
    expect(xmas.nav).not.toBe(plain.nav);
    expect(xmas.accent).not.toBe(plain.accent);
    expect(['none', 'normal', '']).not.toContain(xmas.lights);
    expect(xmas.text).toBe(plain.text);
  });
}

// Every public-page rule that uses the accent as a TEXT colour, measured on a
// real element: in dark mode it must reach WCAG AA (4.5:1) on the dark page
test('dark: red text (accent used as a text colour) is readable — AA 4.5:1', async ({ page }) => {
  await page.addInitScript(() => { try { localStorage.setItem('theme', 'dark'); } catch { /* blocked */ } });
  await open(page, '/?christmas=1');
  await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a instanceof CSSTransition).map((a) => a.finished.catch(() => {}))));
  const results = await page.evaluate(() => {
    const rgb = (c) => c.match(/[\d.]+/g).slice(0, 3).map(Number);
    const lum = ([r, g, b]) => {
      const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
    const bg = rgb(getComputedStyle(document.body).backgroundColor);
    // One probe per rule that colours text with the accent (styles.css)
    const probes = ['contact-info', 'footer-links', 'stat-count', 'timeline-link', 'post-markdown'];
    const host = document.createElement('div');
    host.innerHTML = '<div class="contact-info"><a href="#">x</a></div><div class="footer-links"><a href="#">x</a></div>'
      + '<span class="stat-count">1</span><a class="timeline-link" href="#">x</a><div class="post-markdown"><a href="#">x</a></div>';
    document.querySelector('main, body').appendChild(host);
    const els = [host.querySelector('.contact-info a'), host.querySelector('.footer-links a'),
      host.querySelector('.stat-count'), host.querySelector('.timeline-link'), host.querySelector('.post-markdown a')];
    const out = els.map((el, i) => ({ rule: probes[i], color: getComputedStyle(el).color, ratio: +ratio(rgb(getComputedStyle(el).color), bg).toFixed(2) }));
    host.remove();
    return out;
  });
  const failing = results.filter((r) => r.ratio < 4.5);
  expect(failing, JSON.stringify(results)).toEqual([]);
});

test('reduced motion: decorations stay; no snow, no twinkle, no toggle', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open(page, '/?christmas=1');
  const calm = await page.evaluate(() => ({
    canvas: !!document.getElementById('snow-canvas'),
    toggle: !!document.getElementById('snow-toggle'),
    anim: getComputedStyle(document.querySelector('body > header'), '::after').animationName,
    season: document.documentElement.getAttribute('data-season'),
  }));
  expect(calm).toEqual({ canvas: false, toggle: false, anim: 'none', season: 'christmas' });
});

test('snow never catches clicks: the Blog link navigates while it falls', async ({ page }) => {
  await open(page, '/?christmas=1');
  await expect(page.locator('#snow-canvas')).toHaveCount(1);
  const link = page.locator('ul.nav a[href="/blog/"]');
  if (!(await link.isVisible())) await page.locator('.nav-toggle').click();
  // Playwright's click waits for the link to stop moving and fails if anything
  // else (the snow canvas) would receive the click at its centre
  await Promise.all([page.waitForURL('**/blog/'), link.click()]);
  expect(new URL(page.url()).pathname).toBe('/blog/');
});
