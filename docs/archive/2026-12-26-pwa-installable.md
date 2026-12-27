# Installable app and offline (#549 PR 1): implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make andykeys.me an installable app (Android first) with a deploy-versioned service worker that never caches authenticated or admin content, caches allow-listed public reads for offline, and shows an offline page.

**Architecture:**
- **Install:** a static manifest, icons, and head tags on every page.
- **Service worker:** a classic (non-module) `sw.js` at the root.
  - Its cache name carries the deploy version, which nginx substitutes into `sw.js` the same way it already adds `?v=<sha>` to HTML.
  - All cache decisions live in one pure, testable rules file, `resources/js/sw-rules.js`, loaded by the worker with `importScripts`.
- **Registration:** one shared module, `resources/js/pwa.js`, on every page. It registers the worker and owns the install-prompt rules.

**Tech Stack:**
- vanilla JS, no build step
- nginx templates (envsubst + `sub_filter`)
- `node:test` for the rules
- Playwright for the browser specs (Chromium + Firefox), Puppeteer for the admin E2E
- `test-regression.sh` with curl

**Spec:** `docs/superpowers/specs/2026-12-26-pwa-push-design.md`. This plan implements its "Part 1" plus decisions D1, D8 and D9. Parts 2 and 3 are later plans.

## Global Constraints

- No build step, no Workbox, no new npm dependency in this PR. `sharp` is only used once, in a throwaway container, to make the icons.
- Scope `/`; `start_url: /admin/`; `display: standalone` (D1, D9).
- **Never cached:**
  - any `/admin/` page
  - any request with an `Authorization` header
  - any non-GET
  - any cross-origin request
  - any `Range` request
  - any response that isn't a full `200`
  - every `/api/` request except the allow-list (D8)
- **Allow-list (D8):** exact paths only.
  - `GET /api/posts`, `GET /api/travel`, `GET /api/ai-blog` (lists, any query string)
  - `GET /api/posts/<key>`, `GET /api/travel/<key>`, `GET /api/ai-blog/<key>`, where `<key>` matches `^[A-Za-z0-9-]+$` and is not one of `all`, `admin`, `schedule`, `generate`
  - `GET /uploads/<path>`

  Allowed `/api` reads are network-first, with the cached copy used only when the network fails.
- **Static assets** (`/resources/**`, `/manifest.webmanifest`, icons): stale-while-revalidate.
- **Public HTML:** network-first, then the cache, then `/offline.html`.
- **Admin navigation:** network only. When offline it gets `/offline.html?admin=1`, which shows the admin offline message. A cached admin page is never served.
- **Cache name:** `portfolio-<DEPLOY_VERSION>`. On `activate`, delete every cache starting `portfolio-` with another name, then `clients.claim()`.
- **Install prompt:** public pages call `preventDefault()` on `beforeinstallprompt` and never prompt. The admin shows an "Install app" button only when a saved prompt event exists and the app isn't running standalone (D9).
- **Logs:** greppable prefixes. Client: `[pwa] …` through `console.error`/`console.warn` for registration failures (the existing error logger captures them). The worker logs nothing about requests.
- **Commit footer** (every commit):
  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_01HUDxquvo3aj5HqQddbfnJw
  ```
- **Branch:** `feature/issue-549-pwa` (it already holds the design commit). The PR targets `dev`.
- **Tests:** the project has no node or browser on the host. Use the throwaway-container commands in `/tmp/claude-1000/s/359472852506/scratchpad/lane-rules.md`. Playwright and Puppeteer only run inside the backend image or during a dev deploy.

## Review Focus

1. **Allow-listed paths with a trailing slash, a query string, encoded characters or a reserved key** (`/api/posts/`, `/api/posts?limit=5`, `/api/ai-blog/all`, `/api/ai-blog/schedule`, `/api/travel/admin/1`, `/api/posts/a%2Fb`). Only the documented shapes are cacheable; everything else is network-only. *Pinned in Task 2's tests.*
2. **Cross-origin requests the pages make** (Google Fonts, OpenStreetMap tiles, `api.github.com`, Nominatim). The worker must not touch them at all (no `respondWith`), so maps and fonts behave exactly as today. *Task 2 test plus Task 3 browser check.*
3. **Video and image uploads served with `Range`/`206`.** These are never cached, and playback still works with the worker active. *Task 2 test (Range refused, 206 not stored) plus Task 3 browser check of a cached image.*
4. **Navigating offline to a public page never visited.** It gets `/offline.html` (status 200, the site's look), not the browser's dino page. *Task 3 browser test.*
5. **Logging out, then reopening the admin offline.** It shows the admin offline message and no admin data; the caches never contain `/admin/` or non-allow-listed `/api/` entries. *Task 3 browser test plus Task 4 admin E2E sweep.*

---

### Task 1: Manifest, icons and head tags on every page

**Files:**
- Create:
  - `manifest.webmanifest`
  - `resources/img/icons/icon-192.png`
  - `resources/img/icons/icon-512.png`
  - `resources/img/icons/icon-maskable-512.png`
  - `resources/img/icons/apple-touch-icon.png` (180×180)
  - `resources/img/icons/favicon-32.png`
- Modify:
  - every public and admin `*.html` page: 27 files, found with `find . -name '*.html' -not -path './backend/*' -not -path './node_modules/*'`
  - the three nginx templates in `scripts/config/` (`nginx-portfolio.conf.template`, `nginx-dev-server.conf.template`, `nginx-local.conf.template`)
- Test: `scripts/tests/test-pwa-pages.mjs` (new)

**Interfaces:**
- Produces:
  - the manifest at `/manifest.webmanifest`
  - icon URLs under `/resources/img/icons/`
  - the head block every page carries (below)
  - a `<script type="module" src="/resources/js/pwa.js"></script>` tag on every page. The file itself arrives in Task 4: until then the tag 404s. **Builder's call:** add the tag in Task 4 instead, if keeping each commit clean matters more.

- [ ] **Step 1: Write the failing test** `scripts/tests/test-pwa-pages.mjs` (`node --test`). It covers two things.

  For every page found as above, assert its `<head>` contains:
  - `<link rel="manifest" href="/manifest.webmanifest">`
  - `<meta name="theme-color" content="#…">` (the same value on every page, equal to the manifest's `theme_color`)
  - `<link rel="icon" … href="/resources/img/icons/favicon-32.png">`
  - `<link rel="apple-touch-icon" href="/resources/img/icons/apple-touch-icon.png">`
  - `<script type="module" src="/resources/js/pwa.js"></script>`

  Then parse `manifest.webmanifest` as JSON and assert:
  - `start_url === '/admin/'`, `scope === '/'`, `display === 'standalone'`
  - `name` and `short_name` are non-empty
  - `theme_color` and `background_color` are `#rrggbb`
  - the `icons` array has entries `192x192` and `512x512` with `purpose` `any`, plus a `512x512` with `purpose` `maskable`
  - each icon `src` file exists on disk, and its PNG header width and height equal the declared size (read bytes 16–23 of the file)

- [ ] **Step 2: Run it and confirm it fails.**

  Run: `docker run --rm -v "$PWD":/w -w /w node:26-bookworm-slim node --test scripts/tests/test-pwa-pages.mjs`

  Expected: FAIL on the missing manifest and missing head tags.

- [ ] **Step 3: Make the icons from `resources/img/AK.jpg`** (the site's existing mark) with `sharp` in a throwaway container.
  - The maskable icon puts the mark inside the central 80% safe zone, on the manifest `background_color`.
  - Pick `theme_color`/`background_color` from the site palette in the main stylesheet (the dark header or accent colour). **Builder's call** which, but they must be one value, used everywhere.
  - Commit only the PNGs. Record the one-off command in the PR's "Decisions I made".

- [ ] **Step 4: Write `manifest.webmanifest`.**
  - `name`: "Andy Keys"; `short_name`: "Andy Keys"
  - `start_url: "/admin/"`, `scope: "/"`, `display: "standalone"`
  - the colours from Step 3, and the icons
  - `id: "/admin/"`

  Add the head block to all 27 pages, next to the existing `<meta name="viewport">`. One identical block, so the test is a plain string match.

- [ ] **Step 5: nginx: serve the manifest with the right type,** in all three templates. Add `location = /manifest.webmanifest`:
  - `default_type application/manifest+json`
  - `add_header Cache-Control "no-cache"`
  - include `security-headers.conf` (every location that sets `add_header` must re-include it; see the template comment, #564)
  - `try_files $uri =404`

  Place it above the regex locations, like the other exact-match locations.

- [ ] **Step 6: Run the test and confirm it passes.** Same command as Step 2. Expected: PASS.

- [ ] **Step 7: Commit**

  ```bash
  git add manifest.webmanifest resources/img/icons scripts/tests/test-pwa-pages.mjs scripts/config/*.template $(git ls-files -m '*.html')
  git commit -m "feat: web app manifest, icons and head tags (#549)"
  ```

### Task 2: Cache rules, a pure module

**Files:**
- Create: `resources/js/sw-rules.js`
- Test:
  - `scripts/tests/test-sw-rules.mjs` (new)
  - a new workflow `.github/workflows/pwa.yml` (on push/PR for `resources/js/**`, `sw.js`, `manifest.webmanifest`, `*.html`, `scripts/tests/test-sw-rules.mjs`, `scripts/tests/test-pwa-pages.mjs`, `scripts/config/**`). It runs both `node --test` files on Node 26, pinning actions by SHA like `.github/workflows/workspace.yml`.

**Interfaces:**
- Produces: `sw-rules.js` is a classic script with no `import`/`export`. It assigns `globalThis.PortfolioSw` (so `importScripts` in the worker and a side-effect `import` in node:test both work) with:
  - `CACHE_PREFIX = 'portfolio-'`
  - `cacheNameFor(version: string) -> string`: `'portfolio-' + version`
  - `cachesToDelete(names: string[], current: string) -> string[]`: names starting with `CACHE_PREFIX` other than `current`; others untouched
  - `classify(req: { method: string, url: string, origin: string, mode?: string, hasAuthorization?: boolean, hasRange?: boolean }) -> 'bypass' | 'network-only' | 'public-api' | 'static' | 'public-page' | 'admin-page'`
    - `bypass` means cross-origin: the worker doesn't call `respondWith` at all.
    - `network-only` covers everything never cached: non-GET, Authorization, Range, non-allow-listed `/api/`, anything else unknown.
    - `admin-page` is a navigation under `/admin/`.
    - `public-page` is any other same-origin navigation.
    - `public-api` is the allow-list.
    - `static` is `/resources/`, `/manifest.webmanifest` and `/uploads/`.
  - `isCacheableResponse(res: { status: number, type: string }) -> boolean`: true only for `status === 200 && type === 'basic'`

- [ ] **Step 1: Write the failing tests** `scripts/tests/test-sw-rules.mjs`.

  Start with `import '../../resources/js/sw-rules.js'; const R = globalThis.PortfolioSw;`, and use origin `https://andykeys.me` throughout. One `test()` per group, with every case below as an assertion:

  | Input | Expected |
  |---|---|
  | `GET /api/posts`, `/api/posts?limit=5`, `/api/travel`, `/api/ai-blog` | `public-api` |
  | `GET /api/posts/my-first-post`, `/api/travel/123e4567-e89b-12d3-a456-426614174000`, `/api/ai-blog/ai-dev-day-41-2026-12-26` | `public-api` |
  | `GET /api/posts/all`, `/api/ai-blog/all`, `/api/ai-blog/schedule`, `/api/travel/admin/5`, `/api/posts/admin/5`, `/api/posts/`, `/api/posts/a%2Fb`, `/api/posts/a.b` | `network-only` |
  | `GET /api/auth/setup/status`, `/api/stats/jobs`, `/api/search?q=x`, `/api/workspace/tasks`, `/api/github/activity`, `/api/debug/client-errors` | `network-only` |
  | `POST /api/posts`; `GET /api/posts` with `hasAuthorization: true` | `network-only` |
  | `GET /uploads/x.mp4` with `hasRange: true` | `network-only` |
  | `GET /uploads/abc.webp`, `/resources/css/style.css?v=abc123`, `/manifest.webmanifest` | `static` |
  | navigation `/admin/`, `/admin/posts.html`, `/admin/workspace/tasks.html` | `admin-page` |
  | navigation `/`, `/blog/`, `/blog/post.html?slug=x`, `/offline.html` | `public-page` |
  | `https://fonts.googleapis.com/css2?…`, `https://a.tile.openstreetmap.org/1/1/1.png`, `https://api.github.com/…` | `bypass` |

  Plus:
  - `cacheNameFor('abc1234') === 'portfolio-abc1234'`
  - `cachesToDelete(['portfolio-old', 'portfolio-abc1234', 'other-app'], 'portfolio-abc1234')` deep-equals `['portfolio-old']`
  - `isCacheableResponse` is true only for `{200, 'basic'}`; false for `{206, 'basic'}`, `{404, 'basic'}`, `{500, 'basic'}`, `{0, 'opaque'}`, `{200, 'cors'}`

- [ ] **Step 2: Run them and confirm they fail.**

  Run: `docker run --rm -v "$PWD":/w -w /w node:26-bookworm-slim node --test scripts/tests/test-sw-rules.mjs`

  Expected: FAIL (`PortfolioSw` undefined).

- [ ] **Step 3: Implement `resources/js/sw-rules.js`** to the interface above. Parse with `new URL(url, origin)`. Match on the decoded-safe raw `pathname`: test the key against `^[A-Za-z0-9-]+$` before any decoding, so `%2F` and `.` fail. Reserved keys: `all`, `admin`, `schedule`, `generate`.

- [ ] **Step 4: Run them and confirm they pass.** Same command. Expected: PASS, every case.

- [ ] **Step 5:** Add `.github/workflows/pwa.yml` running both `node --test` files.

- [ ] **Step 6: Commit**

  ```bash
  git add resources/js/sw-rules.js scripts/tests/test-sw-rules.mjs .github/workflows/pwa.yml
  git commit -m "feat: service worker cache rules with tests (#549)"
  ```

### Task 3: Service worker, offline page and deploy versioning

**Files:**
- Create:
  - `sw.js` (site root)
  - `offline.html` (site root)
  - `backend/tests/e2e/pwa.spec.js`
- Modify:
  - the three nginx templates in `scripts/config/`
  - `backend/package.json`: add `tests/e2e/pwa.spec.js` to the `test:public-pages` script's spec list
  - `scripts/tests/test-regression.sh`: two new checks, plus the same total updates in the regression-total assertions of `scripts/tests/test-regression-token.sh` / `test-deploy-no-secret-argv.sh` if they pin a total

**Interfaces:**
- Consumes: `globalThis.PortfolioSw` from Task 2, loaded with `importScripts('/resources/js/sw-rules.js')`.
- Produces:
  - `/sw.js`, whose first line declares `const DEPLOY_VERSION = '__DEPLOY_VERSION__';`. nginx replaces the placeholder with the deploy's short SHA (`dev` locally, where nothing substitutes).
  - `/offline.html`
  - the cache `portfolio-<DEPLOY_VERSION>`

- [ ] **Step 1: Check the deploy browser can register a service worker.**
  - The deploy runs Playwright against `https://nginx`, with a certificate for the real host name, and the Playwright config sets `ignoreHTTPSErrors: true`.
  - Chromium may refuse service workers on a certificate error.
  - Check it with a 10-line throwaway spec inside the backend image against the dev stack (as the lane rules describe), registering a trivial worker.
  - **If it fails,** pick the first that works and record it in the PR:
    - (a) launch Chromium for `pwa.spec.js` with `--ignore-certificate-errors`
    - (b) map the real host name to the nginx container (`--host-resolver-rules="MAP <host> nginx"`) and use the real host name in the spec
    - (c) run the service worker tests only in the admin E2E (Puppeteer), which already launches with its own flags
  - Firefox in Playwright: service worker tests may be skipped there (`test.skip(browserName !== 'chromium', …)`); the page tests still run. Say which in the PR.

- [ ] **Step 2: Write the failing browser spec** `backend/tests/e2e/pwa.spec.js`. Each test starts from a fresh context, the service worker tests run in Chromium, and the spec asserts every condition below.
  - **"registers a root-scoped worker whose cache carries the deploy version":**
    - Load `/`.
    - Wait for `navigator.serviceWorker.ready`.
    - Read `?v=` from the page's own `/resources/js/pwa.js?v=…` script tag (nginx adds it).
    - Assert `caches.keys()` includes `'portfolio-' + thatVersion`, and no other key starts with `portfolio-`.
  - **"never caches admin pages or non-allow-listed API responses":**
    - Load `/`, `/blog/`, `/travel/`, `/ai-blog/` and `/admin/` (which redirects to login).
    - Call `fetch('/api/auth/setup/status')`.
    - Assert that no request URL in the cache has a path starting `/admin/` or `/api/auth`, and that every cached `/api/` URL matches the allow-list (call `PortfolioSw.classify` after injecting `/resources/js/sw-rules.js` into the page).
  - **"offline, a visited public page shows its cached content":**
    - Visit `/blog/` online and wait for the list to render.
    - `context.setOffline(true)`, then reload.
    - Assert the list still shows at least one post title.
  - **"offline, an unvisited public page shows the offline page":**
    - Visit `/` online.
    - Go offline and navigate to `/travel/` (unvisited in this context).
    - Assert a 200 response, the offline page's heading, and the site stylesheet applied.
  - **"offline, admin shows the admin offline message and no admin content":**
    - Visit `/admin/` online.
    - Go offline and navigate to `/admin/posts.html`.
    - Assert the admin offline message is visible and no `.admin-` element of the real page exists.
  - **"cross-origin requests are left alone":**
    - Load `/travel/` (it loads OpenStreetMap tiles).
    - Assert no cache key has a non-same origin.
  - **"a cached upload image still loads offline; video Range requests are not cached":**
    - Use any `/uploads/` image on the travel page after one online visit.
    - Assert no cached entry has a `206` status: compare `caches.match` results against `isCacheableResponse`.

- [ ] **Step 3: Run the spec and confirm it fails.**

  Run (inside the backend image against the dev stack, per the lane rules): `npx playwright test tests/e2e/pwa.spec.js --project=chromium`

  Expected: FAIL (no `/sw.js`).

- [ ] **Step 4: Implement `sw.js`.** It's a classic worker.
  - `importScripts('/resources/js/sw-rules.js')`.
  - **`install`:** cache `/offline.html` and the stylesheet(s) it uses, then `skipWaiting()`.
  - **`activate`:** delete `cachesToDelete(await caches.keys(), cacheNameFor(DEPLOY_VERSION))`, then `clients.claim()`.
  - **`fetch`**, by `classify(…)`. Pass `hasAuthorization` from `request.headers.has('Authorization')`, `hasRange` from `request.headers.has('Range')`, and navigation from `request.mode === 'navigate'`:

    | Class | Behaviour |
    |---|---|
    | `bypass` | return without `respondWith` |
    | `network-only` | `respondWith(fetch(request))` |
    | `public-api` | network-first; store only if `isCacheableResponse`; on network failure, the cached copy or a `503` JSON `{"error":"offline"}` |
    | `static` | stale-while-revalidate, storing only cacheable responses |
    | `public-page` | network-first with store; else the cache; else `/offline.html` |
    | `admin-page` | network only; on failure `/offline.html?admin=1` from the cache; never store |

  - **`offline.html`:**
    - the site look: shared stylesheet, header, no scripts beyond the shared ones
    - "You're offline" plus a short line
    - a link back to `/`
    - when the URL has `?admin=1`, it shows "The admin needs a connection. Nothing is shown offline, to keep your data safe." This is toggled by a tiny inline-free script, `resources/js/offline.js` (CSP: no inline scripts).
    - it carries the Task 1 head block

- [ ] **Step 5: nginx: serve `/sw.js` with the version substituted,** in all three templates. Add an exact-match `location = /sw.js` above the regex locations:
  - `sub_filter '__DEPLOY_VERSION__' '${DEPLOY_VERSION}'`
  - `sub_filter_types application/javascript text/javascript`
  - `sub_filter_once on`
  - `add_header Cache-Control "no-cache"`
  - include `security-headers.conf`
  - `try_files $uri =404`

  `DEPLOY_VERSION` is already exported by `deploy-lib-docker.sh` and passed to the nginx container (`docker-compose.yml`). Check that it's in each template's envsubst variable list (the header comment says it is).

- [ ] **Step 6: Regression checks,** in `test-regression.sh`, next to the other static checks. They run on every dev and prod deploy.
  - `GET /sw.js` is 200, has `Cache-Control: no-cache`, and its body does **not** contain `__DEPLOY_VERSION__`. The site's version is the `?v=` value in the homepage HTML, and the body contains that value.
  - `GET /manifest.webmanifest` is 200 with `Content-Type: application/manifest+json`, and the body parses with `start_url` `/admin/`.

  Update any test that pins the regression total (48 → 50 on dev; prod's total and skip count move the same way). Check `scripts/tests/test-deploy-no-secret-argv.sh` and `test-regression-token.sh`.

- [ ] **Step 7: Run the spec and confirm it passes.** Same command as Step 3, plus `bash scripts/tests/test-regression-token.sh` and `bash scripts/tests/test-deploy-no-secret-argv.sh`.

  Expected: every `pwa.spec.js` test passes; both shell tests pass with the new totals.

- [ ] **Step 8: Commit**

  ```bash
  git add sw.js offline.html resources/js/offline.js backend/tests/e2e/pwa.spec.js backend/package.json scripts/config/*.template scripts/tests/test-regression.sh scripts/tests/*.sh
  git commit -m "feat: deploy-versioned service worker and offline page (#549)"
  ```

### Task 4: Registration module, install button and admin E2E sweep

**Files:**
- Create: `resources/js/pwa.js`
- Modify:
  - `admin/index.html`: an `Install app` button, `id="install-app-btn"`, class `btn-small`, `hidden` by default, in the dashboard header area (**builder's call** on exact placement)
  - `backend/scripts/tests/test-admin-e2e.js`: a new block `I13`
- Test: the Puppeteer admin E2E (runs on deploy), and `node --check` on the files

**Interfaces:**
- Consumes: `/sw.js` (Task 3).
- Produces: `resources/js/pwa.js`, an ES module with no exports, loaded on every page by Task 1's tag. It:
  - registers `/sw.js` with `{ scope: '/' }` when `'serviceWorker' in navigator` and `window.isSecureContext`. On failure it logs `console.warn('[pwa] service worker registration failed — ' + err.message)`.
  - listens for `beforeinstallprompt`:
    - on pages outside `/admin/`, it calls `event.preventDefault()` and does nothing else
    - on `/admin/` pages, it calls `preventDefault()`, keeps the event, and shows `#install-app-btn` if present. A click calls `event.prompt()`, then hides the button.
  - keeps the button hidden when `matchMedia('(display-mode: standalone)').matches`, and hides it on `appinstalled`.

- [ ] **Step 1: Write the failing E2E block `I13`** in `test-admin-e2e.js`, following the file's existing `interact(...)` style. After the existing admin page visits, assert:
  - (a) `navigator.serviceWorker.controller` is set on an admin page
  - (b) every cache key starts `portfolio-`, and there is exactly one
  - (c) no cached request URL has a path under `/admin/`, and every cached `/api/` URL is allow-listed (inject `/resources/js/sw-rules.js` and use `PortfolioSw.classify`, treating `public-api` as the only acceptable class for `/api/`)
  - (d) `#install-app-btn` exists and is hidden (headless Chrome fires no `beforeinstallprompt`)
  - (e) no console errors on the admin pages visited

  Add a row `I13` to `docs/TESTING.md`'s E2E table.

- [ ] **Step 2: Syntax-check, and confirm `I13` would fail.**

  Run: `docker run --rm -v "$PWD":/w -w /w node:26-bookworm-slim sh -c 'node --check backend/scripts/tests/test-admin-e2e.js'`

  Expected: OK. `I13` fails until `pwa.js` exists: (a) has no controller. This is confirmed on the dev deploy, or locally with the backend image's Chromium, as the lane rules describe.

- [ ] **Step 3: Implement `resources/js/pwa.js`** to the interface above, and add the button to `admin/index.html`.

- [ ] **Step 4: Verify.**
  - `node --check resources/js/pwa.js`
  - re-run Task 1's `test-pwa-pages.mjs` (expected: PASS)
  - Task 3's spec, if a local browser run is possible (expected: PASS)
  - `I13` is confirmed on the dev deploy

- [ ] **Step 5: Commit**

  ```bash
  git add resources/js/pwa.js admin/index.html backend/scripts/tests/test-admin-e2e.js docs/TESTING.md
  git commit -m "feat: register the service worker, admin install button (#549)"
  ```

### Task 5: Docs, PR and labels

**Files:**
- Modify:
  - `docs/CHANGELOG.md`: Unreleased → Added, a `#549` entry for "Installable app and offline (part 1 of 3)"
  - `docs/SECURITY.md`: the service worker's cache rules and the allow-list (D8), why admin and authenticated responses are never cached, and the CSP note (`worker-src`/`manifest-src` fall back to `default-src 'self'`)
  - `docs/RUNBOOK.md`: installing on Android, checking the worker version (`curl -s https://andykeys.me/sw.js | head -1`), and clearing a stuck worker (Chrome site settings → clear data); after a deploy, the next load activates the new worker
  - `docs/TESTING.md`: the new node tests, `pwa.spec.js` and the regression checks
  - `docs/ARCHITECTURE.md` and `README.md`: the new files
  - `CLAUDE.md`: add `pwa.js` / `sw.js` / `sw-rules.js` to the frontend structure list
- Test: none new. Run the full set once.

- [ ] **Step 1: Write the docs.**

- [ ] **Step 2: Run the full set, recording the exact counts.**
  - `node --test scripts/tests/test-sw-rules.mjs scripts/tests/test-pwa-pages.mjs`
  - the full backend Vitest in the throwaway container (expect no change, plus the 11 known container failures)
  - `bash scripts/tests/test-regression-token.sh`
  - `bash scripts/tests/test-deploy-no-secret-argv.sh`
  - `bash scripts/tests/test-deploy-dry-run.sh`

- [ ] **Step 3: Commit, push, and open the PR** to `dev`, using the full template.
  - `Closes` nothing: #549 stays open for parts 2 and 3. Write `Part of #549`.
  - Include a test plan for dev:
    - install on Android from the admin, and check that it opens on `/admin/`
    - airplane mode: blog list shown, an unvisited page shows the offline page, admin shows the offline message
    - after a second deploy, `curl /sw.js` shows the new version, and Chrome DevTools → Application shows a single `portfolio-<new sha>` cache
    - CSP: 0 violations in the deploy line
  - Include "Decisions I made", including the Step 1 outcome of Task 3, and the squash message.
  - Move #549's label from `in progress` to `awaiting review`.

  ```bash
  git add docs CLAUDE.md README.md
  git commit -m "docs: installable app and offline (#549)"
  git push -u origin feature/issue-549-pwa
  ```
