# Playwright Migration and Browser Choice Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace every Puppeteer browser test with Playwright specs, remove Puppeteer, and add a per-deploy Browsers choice (Chromium by default, Firefox optional) for the non-public browser steps.

**Architecture:** Specs live under `backend/tests/e2e/` and run through `backend/scripts/tests/run-e2e.js`, which picks Playwright projects from `E2E_BROWSERS` unless the npm script names them. The admin E2E becomes ordered spec files under `backend/tests/e2e/admin/` with a shared login fixture and a cleanup teardown. The browser choice is two on/off deploy options flowing page → `deployQueue.js` → daemon → `deploy.sh` → `DEPLOY_BROWSERS` → `E2E_BROWSERS`.

**Tech Stack:** Node 26 ES modules, `@playwright/test` (Chromium + Firefox projects), Vitest, bash deploy scripts, vanilla JS admin page.

**Status:** approved by the owner 2026-12-27; execution deferred (trips planner first). Execute with superpowers:subagent-driven-development, Opus implementers.

**Spec:** `docs/superpowers/specs/2026-12-27-playwright-migration-design.md`. Read it first; this plan argues from it.

## Global Constraints

- Work in an independent clone, never in `~/MyPortfolioSite-dev` or `~/MyPortfolioSite`; no linked worktrees. Never read any `.env` file.
- Never pass `-e JWT_SECRET=…` or a bare `-e JWT_SECRET` to `docker compose exec` (#681); never print a token.
- No node/npm on the host: Vitest runs in a backend image built from the branch, `docker run --rm -e DEPLOY_ENV=dev <img> npx vitest run …`; rebuild after editing `backend/`. The known container failures are 11 (`auditLogRetention` 3, `migrate` 8).
- **Running specs against the dev site** (the only target while developing; never prod): copy the branch's `backend/tests/e2e`, `backend/playwright.config.js` and any helper into `/tmp/e2e-535/` inside the running dev backend container (`cd ~/MyPortfolioSite-dev && docker compose cp …`), `ln -sfn /app/node_modules /tmp/e2e-535/node_modules`, then `docker compose exec -T -w /tmp/e2e-535 -e NGINX_URL=https://nginx:3001 backend npx playwright test <files> --project=<browser>`. Its own environment supplies `JWT_SECRET`. Before a run, check no deploy is running (`tail -3 ~/logs/dev-deploy.log` ends with a DEPLOY banner and `~/deploy-queue` has no trigger files). Remove `/tmp/e2e-535` afterwards.
- `retries: 0` everywhere. A check that can't run in a browser is `test.skip(browserName === 'firefox', '<reason>')`, never an empty pass.
- Test data names: `[E2E <browserName>] <label>`. Cleanup also removes legacy `[E2E] ` items.
- Failure behaviour unchanged: `admin-e2e` and `admin-e2e-csp` fail the deploy and roll back; `error-logger`, `error-logger-contracts`, `public-pages`, `csp-violations` warn only.
- Public steps (`public-pages`, `error-logger`) always run `--project=chromium --project=firefox`.
- Commits: imperative ≤50-char summary, why in the body, footer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. No Claude-Session trailers or claude.ai URLs anywhere.
- PRs: base `dev`, the full `.github/pull_request_template.md`, `Refs #535` (never Closes/Fixes/Resolves, not even quoted), a ready-to-copy squash message, body ending `🤖 Generated with [Claude Code](https://claude.com/claude-code)`. Never merge. Each PR carries a mapping table (old step → new test) and before/after counts and runtimes per browser.
- Comments use the `// ── Section` style; keep existing comments that still explain a why.

## Review Focus

1. **A default deploy must stay a plain trigger.** Chromium ticked alone sends no `options`, so `<ts>-<env>.json` is written and an older daemon still deploys. Test in Task 13 (backend) and Task 15 (page).
2. **Firefox-only on prod.** The daemon must accept `browser_firefox`/`browser_chromium` on prod while still refusing `seed`, `skip_*` and `install_host_scripts` there. Test in Task 14.
3. **A run that crashes half way** (browser crash, timeout, killed container) must still clean up both browsers' `[E2E …]` data and legacy `[E2E] ` data, and the deploy step must report failure, not `failed=0`. Tests in Tasks 6 and 12.
4. **The 5-minute admin token expiring in a long serial run** (two browsers ≈ 6+ min): the fixture mints per test file, so a late file never sees a 401. Test in Task 6.
5. **Prod-only branches running in Firefox** (I5b no branch, rollback buttons, `['dry_run']` options, seed 404, I18 never saving a real setting on prod): ported with the same `DEPLOY_ENV` conditions as the old script. They can't run against dev, so each task's reviewer compares every prod branch line by line with the old script, and `MAPPING.md` marks those tests "prod only". Tasks 7, 8 and 11.

---

## PR A: small scripts → specs (branch `feature/issue-535-playwright`)

### Task 1: Browser selection in run-e2e.js

**Files:**
- Create: `backend/scripts/tests/e2e-browsers.js`
- Modify: `backend/scripts/tests/run-e2e.js`, `backend/playwright.config.js` (add `workers: 1`, `retries: 0`)
- Test: `backend/tests/scripts/e2e-browsers.test.js`

**Interfaces:**
- Produces: `export const E2E_BROWSER_NAMES = ['chromium', 'firefox']`; `export function projectArgs(args: string[], envValue: string | undefined): string[]` returns the args with `--project=<name>` appended per browser when `args` has no `--project…` entry; throws `Error` whose message starts with `[run-e2e]` for an unknown name, an empty list (`''` or `','`) or a duplicate.

- [ ] **Step 1: Write the failing tests**

```js
expect(projectArgs(['tests/e2e/x.spec.js'], undefined)).toEqual(['tests/e2e/x.spec.js', '--project=chromium']);
expect(projectArgs([], 'chromium,firefox')).toEqual(['--project=chromium', '--project=firefox']);
expect(projectArgs([], 'firefox')).toEqual(['--project=firefox']);
expect(projectArgs(['a.spec.js', '--project=chromium', '--project=firefox'], 'firefox'))
  .toEqual(['a.spec.js', '--project=chromium', '--project=firefox']);   // explicit wins
for (const bad of ['webkit', 'chrome', '', ',', 'chromium,chromium', 'chromium;rm'])
  expect(() => projectArgs([], bad)).toThrow(/^\[run-e2e\]/);
```

- [ ] **Step 2: Run them, expect FAIL** (module missing): `docker run --rm -e DEPLOY_ENV=dev lane535 npx vitest run tests/scripts/e2e-browsers.test.js`
- [ ] **Step 3: Implement `projectArgs`;** `run-e2e.js` calls it after stripping the URL, prints the error and exits 2 on throw, and logs `[run-e2e] browsers=<list> args=<n>` before running.
- [ ] **Step 4: Rebuild the image, run the tests, expect PASS** (6 cases).
- [ ] **Step 5: Commit** `test: pick Playwright browsers from E2E_BROWSERS`.

### Task 2: error-logger contracts spec

**Files:**
- Create: `backend/tests/e2e/error-logger-contracts.spec.js`
- Modify: `backend/package.json` (`test:error-logger:browser` → `node ./scripts/tests/run-e2e.js tests/e2e/error-logger-contracts.spec.js`), `scripts/deploy/deploy-lib-tests.sh` (`test_error_logger_contracts`: section title and `engine=playwright`; header comment says Playwright and request routing)
- Delete: `backend/scripts/tests/test-error-logger-browser.js`

**Interfaces:**
- Consumes: Task 1's `run-e2e.js`.
- Produces: the summary line `[error-logger-browser] status=OK|FAIL passed=N failed=N` (the deploy step greps the `error-logger-browser` prefix), printed once per run from `afterAll`.

- [ ] **Step 1: List every check in the old script** (resource-load capture #332, no runtime-error duplication, buffering + drain when the backend is unreachable #334, recursion safety #331) as one `test()` each, in the mapping table.
- [ ] **Step 2: Port each:** `setRequestInterception` → `page.route('**/api/debug/**', …)`, `evaluateOnNewDocument` → `page.addInitScript`. Same assertions and values as the old script.
- [ ] **Step 3: Run against dev on Chromium and on Firefox** (Global Constraints). Expected: all pass on Chromium (10 checks today); Firefox passes or skips with a reason.
- [ ] **Step 4: Commit** `test: port error-logger contracts to Playwright`.

### Task 3: CSP violations spec

**Files:**
- Create: `backend/tests/e2e/csp-violations.spec.js`
- Modify: `backend/package.json` (`test:csp-violations` → run-e2e.js with the spec), `scripts/deploy/deploy-lib-tests.sh` (`check_csp_violations`: title, `engine=playwright`, comment)
- Delete: `backend/scripts/tests/test-csp-violations.js`

**Interfaces:**
- Produces: `[csp-violations] status=OK|FAIL pages=N violations=N` once per run (the deploy reads `pages`/`violations`).

- [ ] **Step 1: Port the page list, the ISP-noise filter and the first-party rule exactly;** one `test()` per page so a failure names the page; `securitypolicyviolation` captured via `addInitScript`.
- [ ] **Step 2: Add a test that a deliberately injected first-party violation is caught** (an inline `<script>` added via `page.evaluate` on one page counts as a violation; the test asserts the collector sees it and does not count it in the summary).
- [ ] **Step 3: Run against dev on both browsers.** Expected: 9 pages, 0 violations on Chromium; Firefox's result reported (a Firefox-only violation is a real finding: report it, don't filter it).
- [ ] **Step 4: Commit** `test: port the CSP violation scan to Playwright`.

### Task 4: Admin login helper and admin CSP spec

**Files:**
- Create: `backend/tests/e2e/helpers/adminAuth.js`, `backend/tests/e2e/admin-csp.spec.js`
- Modify: `backend/package.json` (`test:admin-e2e-csp`), `scripts/deploy/deploy-lib-tests.sh` (`check_admin_e2e_csp`: title, `engine=playwright`, and correct its header: it rolls back, not warn-only)
- Delete: `backend/scripts/tests/test-admin-e2e-csp.js`
- Test: `backend/tests/scripts/adminAuth.test.js`

**Interfaces:**
- Produces: `export function mintAdminToken(secret = process.env.JWT_SECRET): string` (HS256, `{ sub: 'admin-e2e' }`, `expiresIn: '5m'`, throws `[admin-e2e] JWT_SECRET not set` when missing); `export async function signInAdmin(context: BrowserContext): Promise<void>` (adds an init script setting `localStorage.adminToken` to a freshly minted token). Summary line `[admin-e2e-csp] status=OK|FAIL interactions=N violations=N`.

- [ ] **Step 1: Vitest:** `mintAdminToken('s')` verifies with `jwt.verify(t, 's')` to `sub === 'admin-e2e'` and `exp - iat === 300`; `mintAdminToken('')` throws `/JWT_SECRET not set/`.
- [ ] **Step 2: Run, expect FAIL; implement; rebuild; expect PASS.**
- [ ] **Step 3: Port the admin CSP spec** (the Nominatim forward/reverse interactions and the violation collector) using `signInAdmin`. With no `JWT_SECRET`, print `[admin-e2e-csp] status=SKIP interactions=0 violations=0` and skip, as the old script did.
- [ ] **Step 4: Run against dev on both browsers.** Expected: 2 interactions, 0 violations on Chromium.
- [ ] **Step 5: Commit** `test: port the admin CSP scan to Playwright`.

### Task 5: Dead scripts, docs, PR A

**Files:**
- Delete: `backend/scripts/tests/test-public-pages.js`, `backend/scripts/tests/test-error-logger-all-pages.js`; `backend/scripts/tests/test-error-logger.js` and its `test:error-logger` script **only if** every check it makes is in `error-logger-all-pages.spec.js` or `error-logger-contracts.spec.js` (else move the missing check into the contracts spec first)
- Modify: `docs/TESTING.md`, `docs/BUILD_STEP_DECISION.md` (migration table: three more migrated, two deleted), `docs/CHANGELOG.md` (Unreleased → Changed), `README.md` (script table)

- [ ] **Step 1: `git grep -n "test-public-pages.js\|test-error-logger-all-pages.js\|test-error-logger.js\|test-csp-violations.js\|test-admin-e2e-csp.js\|test-error-logger-browser.js"`** outside CHANGELOG/RELEASE_NOTES/archive: expected no hits after the doc edits.
- [ ] **Step 2: Full Vitest in the rebuilt image** (expect the 11 known failures only) and `bash scripts/tests/test-deploy-dry-run.sh`, `test-deploy-skip-tests.sh` (expect all pass).
- [ ] **Step 3: Commit, push, open PR A** (`ops`), switch #535's label to `awaiting review`.

---

## PR B: admin E2E → specs, Puppeteer removed (branch `feature/issue-535-admin-specs`, from PR A's branch; rebase on `dev` after PR A merges)

The old `backend/scripts/tests/test-admin-e2e.js` stays the deploy's admin step until Task 12. Each of Tasks 6–11 ports its numbered steps (I-numbers from the old file's `// ── I…` headers) one `test()` per old step or sub-step, keeping every assertion and value, and adds its rows to the mapping table in `backend/tests/e2e/admin/MAPPING.md` (old line range → spec file → test title).

### Task 6: Admin spec foundation and smoke

**Files:**
- Create: `backend/tests/e2e/admin/fixtures.js`, `backend/tests/e2e/admin/cleanup.js`, `backend/tests/e2e/admin/smoke.spec.js`, `backend/tests/e2e/admin/MAPPING.md`
- Modify: `backend/playwright.config.js` (global teardown `./tests/e2e/admin/cleanup.js` applies only when admin specs run: use a separate `backend/playwright.admin.config.js` that extends the base config, and point the admin npm script at it), `backend/package.json` (`test:admin-e2e:specs` → run-e2e.js `--config=playwright.admin.config.js`)

**Interfaces:**
- Consumes: Task 4's `mintAdminToken`, `signInAdmin`.
- Produces: `fixtures.js` exports `test` (extends Playwright's with an auto fixture that calls `signInAdmin` per test file and sets `test.describe.configure({ mode: 'serial' })` defaults) and `expect`, plus `export function e2eName(label: string, browserName: string): string` → `` `[E2E ${browserName}] ${label}` ``. `cleanup.js` default-exports the teardown; also exports `async function deleteE2EData(baseUrl: string, token: string): Promise<{ deleted: number, failed: number }>` deleting every post, travel memory, task, note, snippet, bookmark, routine and tag whose title starts with `[E2E` via the API, logging `[admin-e2e] cleanup deleted=N failed=N`.

- [ ] **Step 1: Port the authenticated page-load smoke section** (old lines ~471–606: each admin page loads authed, sections present, no console errors) into `smoke.spec.js`, one test per page.
- [ ] **Step 2: Token-expiry test:** a test in `smoke.spec.js` that sets the clock with `page.clock.install()` six minutes ahead after sign-in and checks a fresh file still loads authed (the per-file mint).
- [ ] **Step 3: Cleanup test:** create one `[E2E chromium] cleanup probe` task and one legacy `[E2E] cleanup probe` note via the API, call `deleteE2EData`, assert both gone and `deleted >= 2`.
- [ ] **Step 4: Run against dev on both browsers.** Expected: 45 smoke checks' worth of tests pass on Chromium.
- [ ] **Step 5: Commit** `test: admin E2E specs foundation and smoke`.

### Task 7: Posts, travel and the deploy console

**Files:** Create `backend/tests/e2e/admin/content.spec.js` (I1–I4), `backend/tests/e2e/admin/deploy-console.spec.js` (I5, I5b, I5c, I5r, I5d, I5e, I5g, I5h). Modify `MAPPING.md`.

**Interfaces:** Consumes Task 6's `test`, `expect`, `e2eName`.

- [ ] **Step 1: Port I1–I4** with `e2eName` titles.
- [ ] **Step 2: Port the deploy console steps.** Every `POST /api/deploy*` request is answered by the test with `page.route`, as the old script does; no real deploy is ever queued. Keep the prod branches (no branch sent, rollback buttons, options `['dry_run']`, seed 404) behind the same `DEPLOY_ENV` check the old script uses.
- [ ] **Step 3: Run against dev on both browsers;** confirm `~/deploy-queue` stayed empty during the run.
- [ ] **Step 4: Commit** `test: port admin content and deploy console E2E`.

### Task 8: AI blog and AI Lab

**Files:** Create `backend/tests/e2e/admin/ai-blog.spec.js` (I5i, I5k, I5l, I5j), `backend/tests/e2e/admin/ai-lab.spec.js` (I5f, I14). Modify `MAPPING.md`.

- [ ] **Step 1: Port I5i/I5k/I5l/I5j,** keeping "never save the real switch on prod" checks and the routed Generate job polling.
- [ ] **Step 2: Port I5f and I14,** with every AI Lab action request answered by the test (no write to `~/ai-lab-queue`).
- [ ] **Step 3: Run against dev on both browsers;** confirm `~/ai-lab-queue` has no new files.
- [ ] **Step 4: Commit** `test: port AI blog and AI Lab E2E`.

### Task 9: Search and activity

**Files:** Create `backend/tests/e2e/admin/search-activity.spec.js` (I6, I7a, I7, I7b, I7c). Modify `MAPPING.md`.

- [ ] **Step 1: Port,** keeping I7a's check that the run's own audited actions show actor `admin-e2e`. I7 depends on content created in Task 7's file: create its own `e2eName` post in a `beforeAll` instead of relying on another file's order.
- [ ] **Step 2: Run against dev on both browsers. Step 3: Commit** `test: port search and activity E2E`.

### Task 10: Workspace apps

**Files:** Create `backend/tests/e2e/admin/workspace-tasks.spec.js` (I8), `workspace-notes.spec.js` (I9), `workspace-snippets-bookmarks.spec.js` (shared setup, I10, I11), `workspace-routines.spec.js` (I12). Modify `MAPPING.md`.

- [ ] **Step 1: Port I8–I12** with the hostile Markdown/snippet bodies and the `window.e2eXss` checks unchanged.
- [ ] **Step 2: Clipboard (I10 copy):** Chromium uses `context.grantPermissions(['clipboard-read','clipboard-write'])` and reads the clipboard; Firefox stubs `navigator.clipboard.writeText` via `addInitScript` to record the argument and asserts the recorded text equals the snippet body exactly (leading spaces, tab, HTML).
- [ ] **Step 3: Run against dev on both browsers. Step 4: Commit** `test: port Workspace E2E`.

### Task 11: PWA, push, header and reminders

**Files:** Create `backend/tests/e2e/admin/pwa-push.spec.js` (I13, I15), `header.spec.js` (I17), `reminders.spec.js` (I18). Modify `MAPPING.md`.

- [ ] **Step 1: Port I13** using `navigator.serviceWorker` in the page (both browsers).
- [ ] **Step 2: Port I15** in its own context with the push routes answered by the test; skip with a reason only what headless Firefox can't do (e.g. a real `pushManager.subscribe`), and say which in `MAPPING.md`.
- [ ] **Step 3: Port I17 and I18,** keeping I18(e)'s prod guard (never save a real setting on prod).
- [ ] **Step 4: Run against dev on both browsers. Step 5: Commit** `test: port PWA, push, header and reminders E2E`.

### Task 12: Switch the deploy step, remove Puppeteer, PR B

**Precondition:** #750 is merged into `dev` and this branch is rebased on it (it provides Playwright summary counting in `_run_browser_test` and the `_pw_count` helper).

**Files:**
- Modify: `backend/package.json` (`test:admin-e2e` → the admin specs config; drop `test:admin-e2e:specs`; remove `puppeteer` from devDependencies and from `allowScripts`), `backend/package-lock.json` (regenerated in `node:26-bookworm-slim` with `npm install --package-lock-only`), `backend/Dockerfile` (drop `chromium` from apt, the `PUPPETEER_*` env and the comments about them), `scripts/deploy/deploy-lib-tests.sh` (`check_admin_e2e`: Playwright counts via `_pw_count`, `engine=playwright`, still `_do_rollback` + `ddie` on failure, `reason=no-playwright-summary` treated as failure), `docs/TESTING.md`, `docs/DEPENDENCIES.md`, `docs/BUILD_STEP_DECISION.md`, `docs/AI.md` and `CLAUDE.md` (shared E2E file is now `backend/tests/e2e/admin/*.spec.js`), `README.md`, `docs/CHANGELOG.md`
- Delete: `backend/scripts/tests/test-admin-e2e.js`
- Test: extend `scripts/tests/test-deploy-seed.sh` (or whichever test already stubs `_run_browser_test` output for public pages) with `check_admin_e2e` cases

- [ ] **Step 1: Bash tests:** stubbed Playwright output with 1 failed → `status=failed` and rollback called; output with no summary line → `status=failed reason=no-playwright-summary` and rollback called; all passed → `status=ok tests=N passed=N failed=0`.
- [ ] **Step 2: Run them, expect FAIL; implement; expect PASS.**
- [ ] **Step 3: `git grep -n -i puppeteer`** outside CHANGELOG/RELEASE_NOTES/archive/plans: no hits.
- [ ] **Step 4: Image:** build before/after, record `docker image inspect -f '{{.Size}}'` for both; confirm `npx playwright --version` and both browsers launch in the new image.
- [ ] **Step 5: Reliability:** the whole admin suite against dev, Chromium, 5 consecutive runs: 0 failures, runtime each (target ≤ about 3 min); then one Firefox run with its skips listed.
- [ ] **Step 6: Full Vitest (11 known failures only) and every touched `scripts/tests/test-deploy-*.sh`.**
- [ ] **Step 7: Commit, push, open PR B** (`ops`), with `MAPPING.md`'s table in the PR body. Comment on #699 and #621 that new admin E2E steps are now written as specs under `backend/tests/e2e/admin/`.

---

## PR C: Browsers deploy option (branch `feature/issue-535-browser-option`, from `dev` after PR B merges; label `security`, `ops`, `UI`; declare these files in the PR's first lines)

### Task 13: Backend options

**Files:** Modify `backend/utils/deployQueue.js`, `backend/routes/deploy.js` (body comment). Test: the existing deploy queue/route Vitest files (`backend/tests/utils/deployQueue*.test.js`, `backend/tests/routes/deploy*.test.js`).

**Interfaces:**
- Produces: `DEPLOY_OPTIONS.browser_chromium = { flag: '--browser-chromium', envs: ['dev','prod'] }`, `DEPLOY_OPTIONS.browser_firefox = { flag: '--browser-firefox', envs: ['dev','prod'] }`; `parseDeployOptions` returns `{ error: 'Tick at least one browser' }` when `raw.browser_chromium === false && raw.browser_firefox !== true`.

- [ ] **Step 1: Failing tests:**

```js
expect(parseDeployOptions({ browser_firefox: true }, 'prod')).toEqual({ options: ['browser_firefox'] });
expect(parseDeployOptions({ browser_chromium: true, browser_firefox: true }, 'dev').options).toEqual(['browser_chromium', 'browser_firefox']);
expect(parseDeployOptions({ browser_chromium: false }, 'dev')).toEqual({ error: 'Tick at least one browser' });
expect(parseDeployOptions({ browser_chromium: false, browser_firefox: false }, 'prod')).toEqual({ error: 'Tick at least one browser' });
expect(parseDeployOptions({ seed: true }, 'prod').error).toMatch(/not available on prod/);
expect(deployOptionsFor('prod')).toEqual(['dry_run', 'browser_chromium', 'browser_firefox']);
// writeQueueTrigger with options [] writes <ts>-dev.json with no "options" key (default deploy stays plain)
```

- [ ] **Step 2: FAIL; implement; rebuild; PASS. Step 3: Commit** `feat: browser choice deploy options in the backend`.

### Task 14: Daemon, deploy.sh, wrappers and the test steps

**Files:** Modify `scripts/deploy/deploy-daemon.sh`, `scripts/deploy/deploy.sh`, `scripts/deploy/deploy-lib.sh` (header docs), `scripts/deploy/deploy-lib-tests.sh`, `scripts/deploy/dev-deploy.ps1`, `scripts/deploy/prod-deploy.ps1`. Test: `scripts/tests/test-deploy-daemon.sh`, `scripts/tests/test-deploy-skip-tests.sh`, `scripts/tests/test-deploy-dry-run.sh`.

**Interfaces:**
- Consumes: Task 13's option names.
- Produces: `deploy.sh` flags `--browser-chromium`, `--browser-firefox` (case lines in that exact form, for `missing_deploy_flag`); exported `DEPLOY_BROWSERS` = `chromium` | `firefox` | `chromium,firefox`. Daemon: `DAEMON_OPTIONS` gains both names; prod allow-list `PROD_OPTIONS=(dry_run browser_chromium browser_firefox)`; both flags in `FLAGS_NEEDING_SUPPORT`.

- [ ] **Step 1: Failing bash tests:**
  - daemon `{"browser_firefox":true}` on prod → `OPTION_FLAGS=(--browser-firefox)`
  - `{"seed":true}` on prod → refused
  - `{"browser_firefox":"yes"}` → refused, not true/false
  - an old `deploy.sh` without `--browser-firefox)` → refused before any switch
  - `deploy.sh` with no browser flag → `DEPLOY_BROWSERS=chromium`; with `--browser-firefox` → `firefox`; with both → `chromium,firefox`
  - dry run prints `browsers: chromium,firefox (admin, CSP, error-logger contracts); public pages: chromium,firefox`
  - option-controlled steps run `dc exec -T -e E2E_BROWSERS=<DEPLOY_BROWSERS>` and their lines carry `browsers=`; public steps carry `browsers=chromium,firefox`
  - the deploy report box repeats each step line with its `browsers=` (the report and Deploy history read lines as `key=value`, so no parser change; check `backend/utils/deployLogParser.js` tests still pass)
- [ ] **Step 2: FAIL; implement (wrappers: `-Firefox $true` → `--browser-firefox`, `-NoChromium $true` without `-Firefox` → error); PASS.**
- [ ] **Step 3: Commit** `feat: pass the browser choice through deploys`.

### Task 15: Deploy page, docs, PR C

**Files:** Modify `admin/deploy.html`, `resources/js/admin/deploy.js`, `resources/css/styles.css` (only if the group needs its own layout), `backend/tests/e2e/admin/deploy-console.spec.js`, `docs/RUNBOOK.md` (deploy options; times: default ≈ today, both ≈ 11–12 min), `docs/TESTING.md`, `docs/CHANGELOG.md`, `README.md`.

**Interfaces:**
- Consumes: Task 13's names (from `GET /deploy/status` `deploy_options`).
- Produces: `selectedOptions()` omits `browser_*` when only Chromium is ticked; returns `{ browser_chromium: false, browser_firefox: true }` for Firefox only and both `true` for both.

- [ ] **Step 1: Spec tests in `deploy-console.spec.js`** (requests answered by the test): Chromium ticked on load; Deploy with defaults sends a body with no `options`; Firefox ticked sends `browser_chromium: true, browser_firefox: true`; Chromium unticked + Firefox ticked sends `{ browser_chromium: false, browser_firefox: true }`; both unticked shows "Tick at least one browser" and sends nothing; after a deploy the boxes are back to Chromium only; on prod the group is shown next to Dry run.
- [ ] **Step 2: FAIL; implement; PASS on both browsers against dev.**
- [ ] **Step 3: Measure** a dev deploy with both ticked (owner runs it, or the implementer reads the timings from the owner's next run); if it ends within 2 min of the 15-min `MAX_WAIT_MS`, raise the limit for runs with both ticked and say so in the PR.
- [ ] **Step 4: Full Vitest, all touched bash tests, commit, push, open PR C** (`security`, `ops`, `UI`).
