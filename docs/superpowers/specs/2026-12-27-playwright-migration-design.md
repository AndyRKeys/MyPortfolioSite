# Playwright migration and per-deploy browser choice (#535)

**Status:** approved by the owner 2026-12-27 (Safari left out). **Issue:** #535 (its file list is out of date; this document replaces it).

## Why

- **One browser tool.** The browser tests are split between Playwright (public pages, error logger on every page, PWA, Christmas theme, post detail pages, Markdown rendering) and Puppeteer (everything else, including the admin E2E that blocks a deploy). Two tools mean two APIs, two browser installs in the image (Playwright's Chromium and Firefox **plus** Debian's system `chromium` for Puppeteer), and new E2E steps written in the older one.
- **Test the browsers people use.** The owner uses **Brave** (Chromium-based) and **sometimes Firefox**. Today the admin panel, the CSP scans and the error-logger contract tests have **never run in Firefox**. The owner wants:
  - **public pages tested on Chromium and Firefox every deploy**, as today.
  - **everything else on the browsers ticked for that deploy**: Chromium ticked by default, so everyday deploys stay fast; Firefox ticked when it matters.

## Goals

1. Every browser test is a Playwright spec under `backend/tests/e2e/`, run through `backend/scripts/tests/run-e2e.js`. No Puppeteer anywhere.
2. **Public-facing steps always run on Chromium and Firefox,** whatever is ticked (as today): `public-pages` (page loads, Christmas theme, post detail pages, PWA/offline) and `error-logger` (logger present on every page).
3. **Deploy option "Browsers":** two tick boxes, **Chromium** (ticked by default) and **Firefox**. At least one must stay ticked. It applies to the other browser steps: `error-logger-contracts`, `csp-violations`, `admin-e2e-csp` and `admin-e2e`. Available on **dev and prod**, from the admin Deploy page, `deploy.sh`, the deploy daemon and the PowerShell wrappers.
4. **No lost coverage.** Every assertion in the old scripts has a counterpart in the specs. Each PR carries a mapping table (old step → new test).
5. Puppeteer removed: the `puppeteer` devDependency and its `allowScripts` entry, the Dockerfile's system `chromium` package and `PUPPETEER_*` env vars, and every doc that describes them. The image keeps Playwright's Chromium and Firefox only.
6. Each deploy step's line reports Playwright's own counts and the browsers it ran, e.g. `[deploy:admin-e2e] step=30 … status=ok tests=N passed=N failed=0 skipped=N browsers=chromium,firefox`.

## Non-goals

- **Safari / WebKit.** Left out for now (owner, 2026-12-27). Keep the option's values a set of names so `webkit` can be added later without a redesign.
- Real passkey ceremonies. The admin tests keep faking the passkey endpoints and minting an admin JWT, so a deploy never triggers login alerts.
- Changing **what** is tested. This is a port; new assertions only where a browser difference forces a different way to check the same thing.
- Running browsers at the same time (see "Several browsers").

## Anti-goals (a failure even if it technically works)

- The default (Chromium-only) admin E2E becoming **slower or flakier** than today. Today it takes 2 min 29 s (dev, 2026-12-27 16:35:26–16:37:55) with 45 smoke + 205 interaction checks passing. Target: no slower than about 3 min on Chromium, `retries: 0` (a flake must show, never be retried away).
- An assertion that **silently passes** in a browser because it can't run there. A check that can't run in a browser is `test.skip(browserName === '<name>', '<reason>')`, so it is counted as skipped and its reason is in the output; never an empty pass.
- The option's value **reaching a shell unchecked.** It is untrusted input from a web page.
- **Changed behaviour on a failure.** Today `admin-e2e` **and `admin-e2e-csp`** fail the deploy and roll it back (`check_admin_e2e_csp` calls `_do_rollback`; its "Warn-only" header comment is wrong and should be corrected). The other four steps are warn-only. All of that stays exactly as it is, for every browser that runs: a violation that only shows in a ticked Firefox run rolls the deploy back too, prod included.
- A deploy that runs **no browser** for the option-controlled steps: an empty selection is refused at every layer.

## Constraints from the project

- **Secrets:** the admin tests read `JWT_SECRET` from the backend container's own environment. Never pass `-e JWT_SECRET=…` or a bare `-e JWT_SECRET` to `docker compose exec` (#681). Never print the token.
- **Shared files rule** (docs/AI.md): `backend/scripts/tests/test-admin-e2e.js` is named as the shared E2E file that every feature adds to. After the port that role moves to the new admin spec files; update docs/AI.md and CLAUDE.md to name them.
- **Security work rule:** the browser option adds a value that travels from the web page to the daemon's shell. The PR that adds it is labelled `security` and declares its files first. It touches none of the shared security core.
- **Tests run in Docker** (no node on the host); rebuild the image after edits; Vitest with `-e DEPLOY_ENV=dev`.
- **The deploys keep running every suite on prod, as today** (`RUN_ADMIN_E2E=1` etc. for prod in `deploy.sh`). The admin E2E's prod-only branches (I5b's no-branch request, rollback buttons, the `['dry_run']` options, seed 404, and I18's "never save a real setting on prod") are ported and must hold in every browser. Teardown and browser-named test data must be safe on prod's database. **While developing, never run the admin tests by hand against prod:** use the dev site, as every dev deploy already does.
- `fullyParallel: false` today; set `workers: 1` explicitly so browsers and files run one after another.
- Prod has no published blog posts, so tests that wait for a blog card fail there (known, warn-only). Don't make that worse.
- In-flight branches that plan new Puppeteer E2E steps (#699 part 1 plans I19; #621 plans I16) must write them as specs once this lands. Note it on both issues.

## Approaches considered

1. **Port in place:** keep the five Node scripts, swap Puppeteer calls for Playwright's library API. Lowest risk, no runner benefits, and no other browsers without hand-rolling them. Rejected: it can't give the per-deploy browser choice cleanly.
2. **Full port to Playwright specs** with a per-deploy browser choice. **Chosen by the owner** (2026-12-27): one tool, Playwright's runner (per-test results, traces, projects), and Firefox available for every step. Costs: a rewrite of the 3,135-line admin E2E, and longer deploys when more browsers are ticked.
3. **Hybrid** (small scripts as specs, admin E2E ported in place, Chromium only). Rejected: it leaves the admin panel untestable in Firefox, which the owner uses.

## The browser option, end to end

The browsers are two on/off deploy options, `browser_chromium` and `browser_firefox`, in the existing `DEPLOY_OPTIONS` table. They reuse every safety the options already have: known names only, true/false only, the backend and the daemon each mapping a name to its own fixed flag, the `.opts` trigger and the daemon-version checks. No new kind of option carries a value. **Chromium alone is the default and sends no option**, so a default deploy stays a plain trigger that any daemon runs.

| Layer | Change |
|---|---|
| `admin/deploy.html` + `resources/js/admin/deploy.js` | A "Browsers" group with two tick boxes, Chromium · Firefox, **Chromium ticked** by default, on dev and prod. The page sends `browser_*` options only when the ticks differ from the default (Firefox ticked, or Chromium unticked). With none ticked, Deploy is refused on the page with a short message. After a deploy the boxes go back to the default, like the other options. The confirm text names the browsers. A hint says public pages always run on both. |
| `backend/utils/deployQueue.js` (+ route comment in `backend/routes/deploy.js`) | `browser_chromium: { flag: '--browser-chromium', envs: ['dev','prod'] }`, `browser_firefox: { flag: '--browser-firefox', envs: ['dev','prod'] }`. `parseDeployOptions` adds one rule: `browser_chromium: false` without `browser_firefox: true` → error "Tick at least one browser". |
| `scripts/deploy/deploy-daemon.sh` | Both names in `DAEMON_OPTIONS` and the `case` (fixed flags). The "dev only" rule becomes an allow-list for prod: `dry_run`, `browser_chromium`, `browser_firefox`. Both flags join `FLAGS_NEEDING_SUPPORT`, so an older `deploy.sh` refuses instead of ignoring them. |
| `scripts/deploy/deploy.sh` (+ `deploy-lib.sh` docs) | `--browser-chromium` / `--browser-firefox` (allowed on dev and prod). Sets `DEPLOY_BROWSERS` (comma list in fixed order `chromium,firefox`); no browser flag means `chromium`. The dry run says which browsers it would use for which steps. |
| `scripts/deploy/dev-deploy.ps1`, `prod-deploy.ps1` | `-Firefox $true` and `-NoChromium $true` switches, mapping to the two flags. |
| `scripts/deploy/deploy-lib-tests.sh` | `_run_browser_test` passes `-e E2E_BROWSERS=$DEPLOY_BROWSERS` to the option-controlled steps (not a secret). Every step's line gets `browsers=`, and step headers say which ran. |
| `backend/scripts/tests/run-e2e.js` | If the arguments have no `--project`, adds one per name in `E2E_BROWSERS` (default `chromium`). An unknown name, an empty list or a duplicate exits non-zero with a clear message. The public steps' npm scripts keep their explicit `--project=chromium --project=firefox`, so they always run on both. |
| Deploy report, history, push | Show the browsers with the counts. A deploy is "fully checked" (eligible as a rollback target) whatever is ticked, because every suite ran; skip flags keep their current meaning. |

**Prod:** allowed, Chromium by default. Each extra browser ticked on prod runs the admin E2E again against prod (creating and deleting its `[E2E …]` data each time), and a CSP violation in any ticked browser rolls prod back. *(Owner confirmed 2026-12-27.)*

## Both browsers

**Time.** The last full dev deploy (2026-12-27 16:30:08–16:37:59) took 7 min 51 s; its browser steps took 4 min 38 s, of which public pages (Chromium + Firefox) took 1 min 32 s and the error logger 8 s. Estimates, to be measured:
- default (public pages on both, the rest on Chromium): about the same as today
- both ticked: the four option-controlled steps (about 3 min in Chromium) run again in Firefox, roughly 11–12 min in total

That is inside `deployQueue.js`'s 15-minute `MAX_WAIT_MS`. Measure the both-ticked case in PR 3; raise the limit (for both ticked only) only if a measured run gets within 2 minutes of it, and say so in the PR.

**Order.** The projects run one after another (`workers: 1`): one browser's whole run, then the next. They can't overlap: each admin run creates and deletes `[E2E]` data in the same database and flips the same settings (nightly drafts switch, push settings, deploy options). Test data names include the browser (`[E2E chromium] …`, `[E2E firefox] …`) so a crashed run's leftovers can't be mistaken for another browser's, and cleanup removes all of them.

## The specs

- **Small scripts** (`test-error-logger-browser.js` → `error-logger-contracts.spec.js`, `test-csp-violations.js` → `csp-violations.spec.js`, `test-admin-e2e-csp.js` → `admin-csp.spec.js`). `page.setRequestInterception` → `page.route`; `evaluateOnNewDocument` → `addInitScript`; `securitypolicyviolation` listeners keep the same known-noise filter. Each still prints its summary line with its native counts (`pages=`/`violations=`, `interactions=`/`violations=`).
- **Dead scripts deleted:** `test-public-pages.js` and `test-error-logger-all-pages.js` (already replaced by specs). `test-error-logger.js` (`npm run test:error-logger`) isn't run by any deploy or workflow; delete it if `error-logger-all-pages.spec.js` + the contracts spec cover what it checks, else fold the missing checks into those.
- **Admin E2E** → several spec files under `backend/tests/e2e/admin/`, grouped by area (smoke, posts and travel, deploy console, AI blog, AI Lab, search and activity, each Workspace app, PWA and push, header, reminders). The builder chooses the exact split. Within a browser they run in a fixed order (`test.describe.configure({ mode: 'serial' })` where steps depend on each other).
  - **Login:** a setup project or fixture mints the 5-minute admin JWT exactly as today (`sub: 'admin-e2e'`) and puts it in `localStorage.adminToken` via `storageState` or `addInitScript`. Long runs re-mint per file if the 5-minute expiry could bite.
  - **Cleanup:** a global teardown deletes all `[E2E …]` data and always runs, even after a failure, like today's `finally`.
  - **Browser differences** (Firefox):
    - clipboard: Chromium grants `clipboard-read`/`clipboard-write` through `context.grantPermissions`. Firefox under Playwright doesn't. Check the copied text another way there, e.g. by stubbing `navigator.clipboard.writeText` with `addInitScript` and reading what was written, or `test.skip` with a reason.
    - service worker: use `navigator.serviceWorker` in the page, which works in both, instead of Chromium-only context APIs.
    - push subscribe: today's I15 answers the push routes itself. Keep that, and skip with a reason only what a headless browser genuinely can't do.
    - date and time inputs, `matchMedia`, and anything else that differs: assert the same outcome by a route that works in that browser.
  - **Summary:** keep a `[admin-e2e] status=OK|FAIL …` line for humans. The deploy line takes Playwright's counts (as #750 does for public pages).
- **Summary lines:** today each spec prints its line from `afterAll`. With many admin files, a small shared custom reporter that prints `[<suite>] status=… tests= passed= failed= skipped= browsers=` is cleaner. The builder decides, but there must be exactly one summary line per step.

## Delivery

Three PRs, each with before/after counts and runtimes per browser. The order puts the work that doesn't touch the deploy scripts' counting first, because #750 is rewriting that counting:

1. **Small scripts → specs** (`ops`): `run-e2e.js` browser selection, the three small scripts as specs (Chromium by default), the shared admin-login helper, deleting the dead scripts. The deploy steps keep calling the same npm scripts.
2. **Admin E2E → specs, Puppeteer removed** (`ops`): the admin specs, then switching the deploy step to them (with #750's Playwright counts, **so this step waits for #750**), removing `puppeteer`, the system `chromium` package and `PUPPETEER_*`, and docs. Report the image size before and after.
3. **Browser option** (`security`, `ops`, `UI`): the table above. Needs #750 merged.

## Testing each PR

- Bash tests for the option in `deploy.sh` and the daemon: each browser option maps to its fixed flag; both allowed on prod while `seed` etc. stay refused there; no flag means chromium; an older `deploy.sh` refuses. Extend the existing `test-deploy-*.sh` / `test-deploy-daemon.sh` files.
- Vitest for `deployQueue.js` and the route: both options allowed on dev and prod, "Tick at least one browser" on `browser_chromium: false` alone, a default deploy queues a plain trigger.
- Specs run against the dev site from a throwaway backend image built from the branch, on **each** browser: pass counts, skipped tests with reasons, runtime. Admin specs: 0 failures and 0 retries on Chromium in 5 consecutive runs before the PR.
- The admin E2E checks the new Browsers tick boxes on the Deploy page: default Chromium, the last box can't be unticked, and the request carries the ticked set (answered by the test, as I5b does today).
- Docs: `docs/TESTING.md` (drop the Puppeteer/Playwright split, how to run specs and pick browsers), `README.md` script tables, `docs/RUNBOOK.md` (deploy options, deploy times per choice), `docs/DEPENDENCIES.md` (Puppeteer gone), `docs/BUILD_STEP_DECISION.md` (migration table), `docs/AI.md` + `CLAUDE.md` (shared E2E file names), `docs/CHANGELOG.md`.

## Left to the builder

- The exact split of the admin E2E into files, fixture vs setup project, and reporter vs `afterAll` summaries.
- How each browser difference is handled, within the anti-goals (no silent passes).
- Test data naming details beyond including the browser.
- Wording and layout of the Browsers tick boxes, as long as Chromium is ticked by default and at least one stays ticked.

## Calls made in writing this up (for the owner to check)

- The tick boxes cover the option-controlled steps only; public pages and the error logger always run on both, with a hint saying so on the Deploy page.
- Ticking a browser on prod runs the admin E2E there too, as described under "Prod".
- The 15-minute run limit grows with the number of ticked browsers only if measurements show it's needed.
