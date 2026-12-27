/**
 * Markdown rendering characterisation (#707, batch 4: marked 9 → 18).
 *
 * A fixed set of Markdown inputs is rendered the two ways the site renders
 * Markdown, and the sanitised HTML is compared with the output recorded in
 * markdown-render.expected.json:
 *
 *   notes — resources/js/admin/workspace/markdown.js (renderMarkdown), the
 *           admin Workspace Notes wrapper: marked, then DOMPurify with the
 *           Notes options and hooks (new-tab links, read-only task boxes).
 *   blog  — the real /blog/post/ page (blog-post.js: marked, then DOMPurify
 *           with its defaults); /ai-blog/post/ runs the same code and is
 *           checked once.
 *
 * The expected file was first recorded against marked 9.1.6, so any change in
 * a later marked shows up here as a diff. Record again (after checking every
 * difference by eye) with:
 *   RECORD_MARKDOWN=1 npx playwright test tests/e2e/markdown-render.spec.js --project=chromium
 *
 * The security cases are also asserted on their own, whatever is recorded:
 * no <script>, no on* attribute and no javascript: link may come out.
 *
 * The Notes page needs a login, so the wrapper is loaded in a small check page
 * served by this spec at /__markdown-check/ with the site's real CSP (read from
 * the page nginx serves). It loads the same vendor <script> tags as
 * admin/workspace/notes.html, then imports the wrapper. Every API call is
 * answered here, never sent, so it runs safely against any environment.
 *
 * Needs a static server for the repo at NGINX_URL / BASE_URL (nginx in the
 * deploy, `python3 -m http.server` in .github/workflows/workspace.yml).
 */
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EXPECTED_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'markdown-render.expected.json');
const RECORD = process.env.RECORD_MARKDOWN === '1';

// The site's policy (scripts/config/nginx-security-headers.conf). Used for the
// check page only when the server in front sends none (a plain static server).
const SITE_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'self'";

// ── Inputs. Names are the keys in markdown-render.expected.json.
const CASES = {
  'empty note': '',
  'whitespace only': '   \n\n  ',
  'headings': '# One\n## Two\n### Three\n#### Four\n##### Five\n###### Six\n\nSetext one\n==========\n\nSetext two\n----------',
  'heading then blank lines': '# Title\n\n\n\nText after three blank lines.',
  'paragraphs and soft break': 'First line\nsecond line of the same paragraph.\n\nSecond paragraph.',
  'hard line breaks': 'Two trailing spaces  \nnext line.\nBackslash\\\nnext line.',
  'emphasis and strikethrough': '*em* _em_ **strong** __strong__ ***both*** ~~struck~~ ~single~ mid**word**bold',
  'escaping text': 'a < b && c > d "quoted" \'single\' &amp; &copy; \\*not em\\*',
  'unordered list': '- one\n- two\n- three',
  'ordered list from 3': '3. three\n4. four\n5. five',
  'nested lists': '- fruit\n  - apple\n  - pear\n    1. conference\n    2. williams\n- veg\n  1. leek\n  2. kale',
  'loose list': '- one\n\n- two\n\n  second paragraph of two\n- three',
  'task list': '- [ ] todo\n- [x] done\n- [X] also done\n  - [ ] nested todo\n- not a task',
  'task list in ordered list': '1. [x] first\n2. [ ] second',
  'inline code': 'Run `npm test` or `` a`b `` and `<b>not bold</b>`.',
  'fenced code with language': '```js\nconst a = 1 < 2 && "x";\nconsole.log(`<b>${a}</b>`);\n```',
  'fenced code no language and tilde': '```\nplain <code>\n```\n\n~~~bash\necho "hi"\n~~~',
  'indented code': '    indented line one\n    indented <two>',
  'links': '[inline](https://example.com/a?b=1&c=2 "Title") and [relative](/blog/) and [ref][r]\n\n[r]: https://example.org/ref "Ref title"',
  'auto-links': '<https://example.com/auto> and bare https://example.com/bare and www.example.net and mail@example.com and <mail@example.com>',
  'javascript link': '[click](javascript:alert(1)) [spaced]( javascript:alert(2) ) [upper](JAVASCRIPT:alert(3)) [encoded](java&#x73;cript:alert(4)) <a href="javascript:alert(5)">raw</a>',
  'images': '![alt text](/resources/img/placeholder-transparent.png "Image title") ![no title](/x.png) ![js](javascript:alert(1))',
  'table': '| Left | Centre | Right | None |\n|:-----|:------:|------:|------|\n| a | **b** | `c` | d |\n| e | f | g | h |',
  'table then blank lines': '| A | B |\n|---|---|\n| 1 | 2 |\n\n\n\nAfter the table.',
  'blockquote': '> quoted\n> still quoted\n>\n> > nested quote\n>\n> - list in quote\n> - item',
  'blockquote then rule': '> quote\n\n\n---\n\n\n***\nafter rules',
  'raw html block and inline': '<div class="box">block <em>html</em></div>\n\nInline <kbd>Ctrl</kbd> and <mark>marked</mark> and <details><summary>More</summary>hidden</details>',
  'raw script': 'Before <script>alert(1)</script> after\n\n<script>\nalert(2)\n</script>',
  'onerror attribute': '<img src="x" onerror="alert(1)"> and <a href="https://example.com" onclick="alert(2)">link</a> and <p onmouseover="alert(3)">p</p>',
  'forbidden tags': '<style>body{display:none}</style><form action="/x"><button>b</button><textarea>t</textarea></form><svg><a href="javascript:alert(1)">s</a></svg><span style="color:red">styled</span>',
  'html comment': 'Visible <!-- hidden comment --> text',
  'every construct': [
    '# Note title', '', 'Some *em*, **strong** and ~~struck~~ text with `code`.', '',
    '- [x] done', '- [ ] todo', '  1. nested ordered', '', '> A quote', '',
    '```js', 'let x = 1;', '```', '', '| A | B |', '|---|---|', '| 1 | 2 |', '',
    '[link](https://example.com) <https://example.org> ![img](/x.png)', '', 'Line one  ', 'line two',
  ].join('\n'),
};

// Inputs whose output must never carry anything that runs
const SECURITY_CASES = ['javascript link', 'images', 'raw script', 'onerror attribute', 'forbidden tags'];

function assertNeutralised(name, html) {
  expect(html, `${name}: no <script>`).not.toMatch(/<script/i);
  expect(html, `${name}: no on* event attribute`).not.toMatch(/\son[a-z]+\s*=/i);
  expect(html, `${name}: no javascript: URL`).not.toMatch(/javascript:/i);
}

function loadExpected() {
  return fs.existsSync(EXPECTED_FILE) ? JSON.parse(fs.readFileSync(EXPECTED_FILE, 'utf8')) : { notes: {}, blog: {} };
}

test.use({ serviceWorkers: 'block' });

let recorded = { notes: {}, blog: {} };
test.afterAll(() => {
  if (!RECORD) return;
  const merged = loadExpected();
  for (const k of ['notes', 'blog']) merged[k] = { ...merged[k], ...recorded[k] };
  fs.writeFileSync(EXPECTED_FILE, JSON.stringify(merged, null, 2) + '\n');
  console.log(`  [markdown-render] recorded ${EXPECTED_FILE}`);
});

async function watchPage(page) {
  const problems = [];
  page.on('pageerror', (err) => problems.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => { if (msg.type() === 'error') problems.push(`console: ${msg.text()}`); });
  await page.addInitScript(() => {
    window.__cspViolations = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      window.__cspViolations.push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  // Nothing reaches a real backend
  await page.route('**/api/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  return problems;
}

// ── Notes wrapper
test('markdown — Notes wrapper renders every input as recorded', async ({ page, request }) => {
  const expected = loadExpected().notes;
  const problems = await watchPage(page);

  // The same vendor scripts the Notes page loads, before the wrapper
  const notesRes = await request.get('/admin/workspace/notes.html');
  expect(notesRes.ok(), 'notes.html served').toBe(true);
  const notesHtml = await notesRes.text();
  const vendorTags = notesHtml.match(/<script[^>]*src="\/resources\/vendor\/[^"]+"[^>]*><\/script>/g) || [];
  const csp = notesRes.headers()['content-security-policy'] || SITE_CSP;
  console.log(`  [markdown-render] Notes vendor scripts: ${vendorTags.join(' ') || '(none)'}; CSP from ${notesRes.headers()['content-security-policy'] ? 'server' : 'spec'}`);

  await page.route('**/__markdown-check/', (route) => route.fulfill({
    status: 200, contentType: 'text/html', headers: { 'Content-Security-Policy': csp },
    body: `<!DOCTYPE html><html><head><title>markdown check</title></head><body>${vendorTags.join('')}<script type="module" src="/__markdown-check/run.js"></script></body></html>`,
  }));
  await page.route('**/__markdown-check/run.js', (route) => route.fulfill({
    status: 200, contentType: 'text/javascript',
    body: "import { renderMarkdown } from '/resources/js/admin/workspace/markdown.js';\nwindow.renderMarkdown = renderMarkdown;\n",
  }));

  await page.goto('/__markdown-check/');
  await page.waitForFunction(() => typeof window.renderMarkdown === 'function');
  const out = await page.evaluate((cases) => {
    const res = {};
    for (const [name, md] of Object.entries(cases)) res[name] = window.renderMarkdown(md);
    res['null note'] = window.renderMarkdown(null);
    return res;
  }, CASES);

  for (const name of SECURITY_CASES) assertNeutralised(`notes ${name}`, out[name]);
  expect(out['null note'], 'a null note renders as nothing').toBe('');

  if (RECORD) recorded.notes = out;
  else {
    for (const name of Object.keys(out)) expect.soft(out[name], `notes: ${name}`).toBe(expected[name]);
    expect(Object.keys(out).sort(), 'every recorded case still exists').toEqual(Object.keys(expected).sort());
  }

  const csps = await page.evaluate(() => window.__cspViolations);
  expect(csps, 'no CSP violations').toEqual([]);
  expect(problems, 'no console errors').toEqual([]);
});

// ── Blog post page (same code as the AI blog post page)
test('markdown — blog post page renders every input as recorded', async ({ page }) => {
  test.setTimeout(120_000);
  const expected = loadExpected().blog;
  await watchPage(page);
  let body = '';
  await page.route('**/api/posts/markdown-check', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ title: 'Markdown check', post_date: '2026-12-26', body_markdown: body }),
  }));
  // Images in the inputs are answered empty; the check is the HTML, not the picture
  await page.route(/\.(png|jpe?g|gif|webp)(\?|$)/, (route) => route.fulfill({ status: 204, body: '' }));

  const out = {};
  for (const [name, md] of Object.entries(CASES)) {
    body = md;
    await page.goto('/blog/post/?slug=markdown-check', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.getElementById('post-loading')?.classList.contains('hidden'));
    await page.waitForTimeout(100);
    out[name] = await page.evaluate(() => document.getElementById('post-markdown').innerHTML);
  }
  for (const name of SECURITY_CASES) assertNeutralised(`blog ${name}`, out[name]);

  if (RECORD) recorded.blog = out;
  else {
    for (const name of Object.keys(out)) expect.soft(out[name], `blog: ${name}`).toBe(expected[name]);
  }
});

test('markdown — AI blog post page renders like the blog page', async ({ page }) => {
  const expected = loadExpected().blog;
  const problems = await watchPage(page);
  await page.route('**/api/ai-blog/markdown-check', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ title: 'Markdown check', post_date: '2026-12-26', body_markdown: CASES['every construct'] }),
  }));
  await page.route(/\.(png|jpe?g|gif|webp)(\?|$)/, (route) => route.fulfill({ status: 204, body: '' }));
  await page.goto('/ai-blog/post/?slug=markdown-check', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.getElementById('post-loading')?.classList.contains('hidden'));
  await page.waitForTimeout(100);
  const html = await page.evaluate(() => document.getElementById('post-markdown').innerHTML);
  if (!RECORD) expect(html).toBe(expected['every construct']);
  const csps = await page.evaluate(() => window.__cspViolations);
  expect(csps, 'no CSP violations').toEqual([]);
  expect(problems.filter((p) => !/favicon/.test(p)), 'no console errors').toEqual([]);
});
