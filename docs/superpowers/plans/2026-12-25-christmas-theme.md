# Christmas Theme Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Christmas theme (falling snow, red-to-green header with a snow cap, twinkling lights, red and green accents) on every public page that switches itself on from 1 to 31 December by the visitor's date (#664).

**Architecture:** `resources/js/season.js`, a classic script in each public page's `<head>`, sets `data-season="christmas"` on `<html>`; `styles.css` restyles under that attribute; after the DOM loads the script adds a ❄ snow toggle beside the dark mode button and runs snow on one fixed canvas.

**Tech Stack:** vanilla JS (no build step), CSS custom properties, Puppeteer E2E (`backend/scripts/tests/test-public-pages.js`, run on every deploy).

**Spec:** `docs/superpowers/specs/2026-12-25-christmas-theme-design.md`

## Global Constraints

- Public pages only: `index.html`, `blog/index.html`, `blog/post/index.html`, `travel/index.html`, `travel/post/index.html`, `ai-blog/index.html`, `ai-blog/post/index.html`, `github/index.html`, `search/index.html`, `login/index.html`. Not `admin/**`, not `setup/`.
- On when the visitor's local month is December (1–31). `?christmas=1` forces it on, `?christmas=0` forces it off; any other value is ignored.
- CSP is `script-src 'self'`: no inline scripts or handlers, no external resources. Inline `style` via CSSOM is allowed, but prefer classes.
- `prefers-reduced-motion: reduce` → no falling snow and no twinkling.
- Snow choice in `localStorage` key `snow` (`off` or absent), like `theme` for dark mode.
- Snow canvas: `position: fixed; inset: 0; pointer-events: none`, `aria-hidden="true"`, paused while `document.hidden`.
- Body text colours are unchanged in both light and dark.
- Logging: none needed client-side (no failures to diagnose beyond JS errors, which the error logger already reports).

## Review Focus

1. **Date edges:** 30 Nov 23:59 → off; 1 Dec 00:00 → on; 31 Dec 23:59 → on; 1 Jan 00:00 → off. Pinned in Task 1's E2E via `akSeason.isChristmas`.
2. **Snow catching clicks or covering the nav:** a click on a nav link while snow runs still navigates. Task 2's E2E clicks through.
3. **localStorage unavailable** (private mode can throw): the theme still shows and the toggle still works for the visit. Wrap reads and writes in try/catch. Task 1.
4. **Reduced motion:** no canvas and no twinkle animation. Task 2's E2E emulates `prefers-reduced-motion`.
5. **Pages built by JS:** the ❄ button must appear on pages whose nav `nav.js` builds after `season.js` ran. Task 1's E2E checks a JS-built page (`/`) and a page with a static toggle (`/login/`).

---

### Task 1: Season switch, snow and toggle (`season.js`)

**Files:**
- Create: `resources/js/season.js`
- Modify: the ten public pages above: add `<script src="/resources/js/season.js"></script>` in `<head>`, right after the error-logger script tag
- Test: `backend/scripts/tests/test-public-pages.js` (new "Christmas theme" section after the page loop)

**Interfaces:**
- Produces: `window.akSeason = { isChristmas(date: Date, search: string): boolean, active: boolean }`; `<html data-season="christmas">` when active; `<html class="snow-off">` when the visitor turned snow off; `#snow-toggle` button (text `❄`, `aria-pressed="true"` while snow runs, `aria-label` "Stop the snow" / "Start the snow") in its own `<li class="snow-toggle-item">` inserted before the dark mode button's `<li>`; `<canvas id="snow-canvas" aria-hidden="true">` while snow runs.

- [ ] **Step 1: Write the failing E2E section** in `test-public-pages.js`, after the page loop, using its `results`/console pattern. Each check is a pass/fail line:
  - `akSeason.isChristmas` on `new Date(2026,10,30,23,59)` → false, `new Date(2026,11,1,0,0)` → true, `new Date(2026,11,31,23,59)` → true, `new Date(2027,0,1,0,0)` → false; with search `?christmas=1` on 1 July → true; `?christmas=0` on 10 Dec → false; `?christmas=yes` on 1 July → false.
  - `/?christmas=1`: `html[data-season="christmas"]`, `#snow-toggle` present with `aria-pressed="true"`, `#snow-canvas` present.
  - `/login/?christmas=1`: `#snow-toggle` present and placed before `#dark-mode-toggle`.
  - `/?christmas=0`: no `data-season`, no `#snow-toggle`, no `#snow-canvas`.
  - Clicking `#snow-toggle` removes the canvas, sets `aria-pressed="false"` and `localStorage.snow === 'off'`; reloading `/?christmas=1` keeps snow off; clicking again restores it.
  - `/admin/?christmas=1`: no `data-season` (season.js isn't loaded there).
  - Also add `'/?christmas=1'`, `'/blog/?christmas=1'` and `'/travel/?christmas=1'` to the pages checked for JS errors.
- [ ] **Step 2: Run** `docker run --rm -v "$PWD":/w -w /w node:26-bookworm-slim node --check backend/scripts/tests/test-public-pages.js`. Expected: OK. Then run the section against a local static server with the real files (Step 4's command) **before** creating `season.js`. Expected: FAIL (`akSeason` undefined).
- [ ] **Step 3: Implement `season.js`:** an IIFE.
  - `isChristmas(date, search)`: the `christmas` param `'1'` → true, `'0'` → false, else `date.getMonth() === 11`.
  - At load: set `data-season`, and the `snow-off` class if `localStorage.snow === 'off'` (try/catch).
  - On DOMContentLoaded, if active: insert the toggle `<li>` before `#dark-mode-toggle`'s parent `<li>` (or append to `ul.nav` when there is no toggle), and start the snow unless snow is off or reduced motion applies.
  - Snow: one canvas sized to the viewport (resize listener). About `min(90, width/12)` flakes with random size 1.5–4 px, speed and drift, drawn white with 0.8 alpha and a faint dark edge so they show on light backgrounds. `requestAnimationFrame` loop; stop on `visibilitychange` hidden and resume on visible.
  - The toggle flips `snow-off`, stores the choice, starts or stops the snow and updates `aria-pressed`/`aria-label`.
- [ ] **Step 4: Run the E2E section** against the files served by a throwaway nginx container (`docker run --rm -d --name xmas-e2e -p 127.0.0.1:18080:80 -v "$PWD":/usr/share/nginx/html:ro nginx:alpine`, then the test with `https://`→`http://127.0.0.1:18080` and API pages tolerated). If a full public-pages run needs the backend, run only the new section via an env flag `SEASON_ONLY=1` that skips the page loop. Expected: every Christmas check passes.
- [ ] **Step 5: Commit** `feat(ui): Christmas season switch, snow and toggle (#664)`.

### Task 2: Christmas look (`styles.css`)

**Files:**
- Modify: `resources/css/styles.css` (one new section `/* ── Christmas theme (#664) */`, after the dark theme variable blocks)
- Test: `backend/scripts/tests/test-public-pages.js` (extend the Christmas section)

**Interfaces:**
- Consumes: `data-season="christmas"`, `.snow-off`, `#snow-toggle`, `#snow-canvas` from Task 1.

- [ ] **Step 1: Write the failing E2E checks:**
  - On `/?christmas=1`, the computed `background-image` of `body > header` contains `linear-gradient` with a red stop (`rgb(9x` or more red than green at the start; simplest: compare against the value on `/?christmas=0`: they must differ).
  - `body > header::after` has `content` other than `none` (the lights).
  - The computed `--color-accent` differs from `/?christmas=0`.
  - Body text colour is the same as on `/?christmas=0`, in light and in dark (set `localStorage.theme` first).
  - With `page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }])`, there is no `#snow-canvas`, and the lights' `animation-name` is `none`.
  - With snow running, clicking the `✏ Blog` nav link navigates to `/blog/`.
- [ ] **Step 2: Run them.** Expected: FAIL (no Christmas CSS yet).
- [ ] **Step 3: Implement the CSS** under `[data-season="christmas"]`, keeping the mockup C look:
  - `--color-header-bg: linear-gradient(135deg, #5a0f12 0%, #1d3b26 100%)`; `--color-nav-bg: #2a1214`; `--color-accent: #c0392b`, `--color-accent-hover: #a93226`; `--color-button: #1e7a46`; `--color-link` a readable red (light `#a52a2a`, dark `#ff8a80`); `--color-timeline-marker-current: #c0392b`. Add a dark-mode variant block `[data-theme="dark"][data-season="christmas"]` only where a shade needs to differ.
  - `body > header { position: relative; overflow: hidden }`. `::before` is the snow cap: white, 8 px high, scalloped bottom edge via `radial-gradient`. `::after` is the lights: a row of coloured dots from repeating radial gradients along the bottom edge, animated with `@keyframes ak-twinkle` (opacity), all under `prefers-reduced-motion: no-preference`.
  - `#snow-canvas { position: fixed; inset: 0; pointer-events: none; z-index: 98 }`, below the sticky nav (z-index 99).
  - `#snow-toggle` styled exactly like `#dark-mode-toggle` (share the selector), including its mobile rule near line 1570.
- [ ] **Step 4: Run the E2E section** (Task 1's command). Expected: all pass. Also take screenshots of `/?christmas=1` in light and dark, desktop and 390 px wide, and look at them.
- [ ] **Step 5: Commit** `feat(ui): Christmas look for the public pages (#664)`.

### Task 3: Docs

**Files:** `docs/CHANGELOG.md` (Unreleased → Added, #664), `docs/TESTING.md` (the Christmas checks in `test-public-pages.js` and the `?christmas=` overrides), `docs/STYLE_GUIDE.md` (a short "Seasonal theme" note: restyle under `[data-season]`, never change body text colours), `README.md` only if it lists `resources/js` files.

- [ ] **Step 1: Write the docs.** Run `grep -rn "season" docs/` and check that each mention is accurate.
- [ ] **Step 2: Commit** `docs: Christmas theme (#664)`.

## Notes for the PR

- Frontend only. There are no backend changes, so no `Test-PR*.ps1`; the deploy's public-pages E2E carries the checks.
- To see it on dev before merging: deploy the branch. It's December, so the theme shows without `?christmas=1`.
