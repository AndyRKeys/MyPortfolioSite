// Install tags on every page and a valid web app manifest (#549).
// Usage: node --test scripts/tests/test-pwa-pages.mjs   (Node 22 or later, from the repo root)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const SKIP_DIRS = new Set(['backend', 'node_modules', '.git', '.superpowers', 'docs']);

function findPages(dir) {
  const pages = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) pages.push(...findPages(join(dir, entry.name)));
    } else if (entry.name.endsWith('.html')) {
      pages.push(join(dir, entry.name));
    }
  }
  return pages;
}

function headOf(html) {
  const m = html.match(/<head>([\s\S]*?)<\/head>/i);
  return m ? m[1] : '';
}

function readManifest(name = 'manifest.webmanifest') {
  const path = join(ROOT, name);
  assert.ok(existsSync(path), `${name} exists at the site root`);
  return JSON.parse(readFileSync(path, 'utf8'));
}

// PNG: 8-byte signature, then the IHDR chunk; width and height are bytes 16–23.
function pngSize(path) {
  const buf = readFileSync(path);
  assert.equal(buf.subarray(1, 4).toString('latin1'), 'PNG', `${path} is a PNG`);
  return `${buf.readUInt32BE(16)}x${buf.readUInt32BE(20)}`;
}

const pages = findPages(ROOT);

test('finds every site page', () => {
  assert.ok(pages.length >= 27, `expected at least 27 pages, found ${pages.length}`);
});

test('every page links the manifest, theme colour, icons and pwa.js', () => {
  const manifest = readManifest();
  const required = [
    '<link rel="manifest" href="/manifest.webmanifest">',
    `<meta name="theme-color" content="${manifest.theme_color}">`,
    '<link rel="icon" type="image/png" sizes="32x32" href="/resources/img/icons/favicon-32.png">',
    '<link rel="apple-touch-icon" href="/resources/img/icons/apple-touch-icon.png">',
    '<script type="module" src="/resources/js/pwa.js"></script>',
  ];
  const missing = [];
  for (const page of pages) {
    const head = headOf(readFileSync(page, 'utf8'));
    for (const tag of required) {
      if (!head.includes(tag)) missing.push(`${relative(ROOT, page)}: ${tag}`);
    }
  }
  assert.deepEqual(missing, []);
});

test('manifest makes the admin the installed app', () => {
  const m = readManifest();
  assert.equal(m.start_url, '/admin/');
  assert.equal(m.id, '/admin/');
  assert.equal(m.scope, '/');
  assert.equal(m.display, 'standalone');
  assert.ok(typeof m.name === 'string' && m.name.trim().length > 0, 'name is non-empty');
  assert.ok(typeof m.short_name === 'string' && m.short_name.trim().length > 0, 'short_name is non-empty');
  assert.match(m.theme_color, /^#[0-9a-f]{6}$/i);
  assert.match(m.background_color, /^#[0-9a-f]{6}$/i);
});

test('manifest icons exist at their declared sizes', () => {
  const m = readManifest();
  assert.ok(Array.isArray(m.icons), 'icons is an array');
  const has = (sizes, purpose) => m.icons.some((i) => i.sizes === sizes && (i.purpose || 'any').split(' ').includes(purpose));
  assert.ok(has('192x192', 'any'), '192x192 any');
  assert.ok(has('512x512', 'any'), '512x512 any');
  assert.ok(has('512x512', 'maskable'), '512x512 maskable');
  for (const icon of m.icons) {
    assert.match(icon.src, /^\/resources\/img\/icons\/[a-z0-9-]+\.png$/);
    const file = join(ROOT, icon.src);
    assert.ok(existsSync(file), `${icon.src} exists`);
    assert.equal(pngSize(file), icon.sizes, `${icon.src} is ${icon.sizes}`);
  }
});

test('the favicon and apple-touch-icon files are the right size', () => {
  assert.equal(pngSize(join(ROOT, 'resources/img/icons/favicon-32.png')), '32x32');
  assert.equal(pngSize(join(ROOT, 'resources/img/icons/apple-touch-icon.png')), '180x180');
});

// ── The dev site's manifest (#549): an orange "AK dev" app, so it can't be mistaken for prod
test('the dev manifest is the prod one with a dev name, orange theme and dev icons', () => {
  const prod = readManifest();
  const dev = readManifest('manifest.dev.webmanifest');
  for (const field of ['id', 'start_url', 'scope', 'display', 'background_color']) {
    assert.equal(dev[field], prod[field], field);
  }
  assert.equal(dev.short_name, 'AK dev');
  assert.match(dev.name, /dev/);
  assert.doesNotMatch(prod.name + prod.short_name, /dev/i);
  assert.equal(dev.theme_color, '#ff8c00');
  const has = (sizes, purpose) => dev.icons.some((i) => i.sizes === sizes && (i.purpose || 'any').split(' ').includes(purpose));
  assert.ok(has('192x192', 'any') && has('512x512', 'any') && has('512x512', 'maskable'), 'dev icons: 192, 512, maskable 512');
  for (const icon of dev.icons) {
    assert.match(icon.src, /^\/resources\/img\/icons\/icon-dev-[a-z0-9-]+\.png$/);
    const file = join(ROOT, icon.src);
    assert.ok(existsSync(file), `${icon.src} exists`);
    assert.equal(pngSize(file), icon.sizes, `${icon.src} is ${icon.sizes}`);
  }
  assert.equal(pngSize(join(ROOT, 'resources/img/icons/apple-touch-icon-dev.png')), '180x180');
});

// ── Every top-level page folder is served (#717): nginx's web root is a list of
// mounts, so a new page folder missing from it is a 404 on the server only
test('every top-level page folder is mounted into nginx in both compose files', () => {
  const folders = readdirSync(ROOT, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !SKIP_DIRS.has(e.name) && existsSync(join(ROOT, e.name, 'index.html')))
    .map((e) => e.name);
  assert.ok(folders.includes('privacy'), 'the privacy page folder exists');
  for (const file of ['docker-compose.yml', 'docker-compose.local.yml']) {
    const compose = readFileSync(join(ROOT, file), 'utf8');
    const missing = folders.filter((f) => !compose.includes(`- ./${f}:/usr/share/nginx/html/${f}:ro`));
    assert.deepEqual(missing, [], `${file} mounts every page folder`);
  }
});

// ── Privacy link in every footer (#717), and no email address on the site (#719)
test('every page with a footer links to /privacy/', () => {
  const missing = pages
    .map((p) => [relative(ROOT, p), readFileSync(p, 'utf8')])
    .filter(([, html]) => /<footer[\s>]/.test(html))
    .filter(([, html]) => !/<footer[\s\S]*<a href="\/privacy\/">Privacy<\/a>[\s\S]*<\/footer>/.test(html))
    .map(([name]) => name);
  assert.deepEqual(missing, []);
});

test('no page has a mailto: link (contact is through the form, #719)', () => {
  const found = pages.filter((p) => /href=["']mailto:/i.test(readFileSync(p, 'utf8'))).map((p) => relative(ROOT, p));
  assert.deepEqual(found, []);
});

// ── The login page, where people type an email, links to the notice (#717 review)
test('the login page links to /privacy/', () => {
  const html = readFileSync(join(ROOT, 'login', 'index.html'), 'utf8');
  assert.match(html, /<p class="login-privacy"><a href="\/privacy\/">Privacy<\/a>/);
});

// ── The notice holds what Guernsey's data protection law asks for, and no more (#717)
const notice = () => readFileSync(join(ROOT, 'privacy', 'index.html'), 'utf8').replace(/\s+/g, ' ');

test('/privacy/ states the required items', () => {
  const html = notice();
  for (const phrase of [
    'Data Protection (Bailiwick of Guernsey) Law, 2017', // the owner is in Guernsey
    'legitimate interests',                 // lawful basis
    'the page you came from',               // referer in nginx and pino-http lines
    'any email address you enter',          // blocked login-link requests keep it
    'GitHub',                               // homepage fetches api.github.com from the browser
    'email and notification providers',     // recipients, by category
    'outside Guernsey',                     // transfers
    'copies of pages you visited',          // service worker cache (device storage)
    'portable', 'corrected', 'deleted', 'restrict', 'object', // rights
    'complain to me',                       // complaint to the controller
    'https://www.odpa.gg/individuals/make-complaint', // complaint to the regulator
  ]) assert.ok(html.includes(phrase), `missing: ${phrase}`);
  assert.doesNotMatch(html, /UK GDPR|ico\.org\.uk|Information Commission/);
});

test('/privacy/ does not describe how login attempts are handled', () => {
  const main = notice().match(/<main>(.*?)<\/main>/)[1];
  assert.doesNotMatch(main, /alert|push|Home Assistant|Outlook|partly hidden|other than mine|blocked|rate limit|why it failed|update to the site fails/i);
});
