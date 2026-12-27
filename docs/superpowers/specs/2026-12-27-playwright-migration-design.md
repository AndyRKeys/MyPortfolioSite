# Playwright migration and per-deploy browser choice (#535)

**Status:** design, awaiting the owner's approval. **Issue:** #535 (its file list is out of date; this document replaces it).

## Why

- **One browser tool.** The browser tests are split between Playwright (public pages, error logger on every page, PWA, Christmas theme, post detail pages, Markdown rendering) and Puppeteer (everything else, including the admin E2E that blocks a deploy). Two tools mean two APIs, two browser installs in the image (Playwright's Chromium and Firefox **plus** Debian's system `chromium` for Puppeteer), and new E2E steps written in the older one.
- **Test the browsers people use.** The owner uses **Brave** (Chromium-based) and **sometimes Firefox**. Today the admin panel, the CSP scans and the error-logger contract tests have **never run in Firefox**, and **nothing has ever run in Safari**. The owner wants:
  - **public pages tested on every browser, every deploy**: Chromium, Firefox and Safari's engine (WebKit). Visitors use all three.
  - **everything else on the browsers ticked for that deploy**: Chromium ticked by default, so everyday deploys stay fast; Firefox and/or Safari ticked when it matters.

## Goals

1. Every browser test is a Playwright spec under `backend/tests/e2e/`, run through `backend/scripts/tests/run-e2e.js`. No Puppeteer anywhere.
2. **Public-facing steps always run on Chromium, Firefox and WebKit,** whatever is ticked: `public-pages` (page loads, Christmas theme, post detail pages, PWA/offline) and `error-logger` (logger present on every page).
3. **Deploy option "Browsers":** three tick boxes, **Chromium** (ticked by default), **Firefox**, **Safari (WebKit)**. At least one must stay ticked. It applies to the other browser steps: `error-logger-contracts`, `csp-violations`, `admin-e2e-csp` and `admin-e2e`. Available on **dev and prod**, from the admin Deploy page, `deploy.sh`, the deploy daemon and the PowerShell wrappers.
4. **No lost coverage.** Every assertion in the old scripts has a counterpart in the specs. Each PR carries a mapping table (old step → new test).
5. Puppeteer removed: the `puppeteer` devDependency and its `allowScripts` entry, the Dockerfile's system `chromium` package and `PUPPETEER_*` env vars, and every doc that describes them. The image installs Playwright's Chromium, Firefox **and WebKit**.
6. Each deploy step's line reports Playwright's own counts and the browsers it ran, e.g. `[deploy:admin-e2e] step=30 … status=ok tests=N passed=N failed=0 skipped=N browsers=chromium,firefox`.

## Non-goals

- **Real iPhone/iPad Safari.** Playwright's WebKit on Linux is Safari's engine, not iOS Safari. It can't test installing the site to the home screen or push on iOS. Those stay manual.
- **Fixing Safari problems the new tests find.** If the WebKit public-page run fails (likely the first time something is found), each problem becomes its own issue unless it's a one-line fix. Those steps are warn-only, so a WebKit failure warns and never blocks a deploy.
- **The missing install hint on Safari.** The site's install button relies on `beforeinstallprompt`, which Safari never sends. Adding an "Add to Home Screen" hint is a separate issue.
- Real passkey ceremonies. The admin tests keep faking the passkey endpoints and minting an admin JWT, so a deploy never triggers login alerts.
- Changing **what** is tested. This is a port; new assertions only where a browser difference forces a different way to check the same thing.
- Running browsers at the same time (see "Several browsers").

## Anti-goals (a failure even if it technically works)

- The default (Chromium-only) admin E2E becoming **slower or flakier** than today. Today it takes 2 min 29 s (dev, 2026-12-27 16:35:26–16:37:55) with 45 smoke + 205 interaction checks passing. Target: no slower than about 3 min on Chromium, `retries: 0` (a flake must show, never be retried away).
- An assertion that **silently passes** in a browser because it can't run there. A check that can't run in a browser is `test.skip(browserName === '<name>', '<reason>')`, so it is counted as skipped and its reason is in the output; never an empty pass.
- The option's value **reaching a shell unchecked.** It is untrusted input from a web page.
- **Changed behaviour on a failure.** Today `admin-e2e` **and `admin-e2e-csp`** fail the deploy and roll it back (`check_admin_e2e_csp` calls `_do_rollback`; its "Warn-only" header comment is wrong and should be corrected). The other four steps are warn-only. All of that stays exactly as it is, for every browser that runs: a violation that only shows in a ticked Firefox or WebKit run rolls the deploy back too, prod included.
- A deploy that runs **no browser** for the option-controlled steps: an empty selection is refused at every layer.

## Constraints from the project

- **Secrets:** the admin tests read `JWT_SECRET` from the backend container's own environment. Never pass `-e JWT_SECRET=…` or a bare `-e JWT_SECRET` to `docker compose exec` (#681). Never print the token.
- **Shared files rule** (docs/AI.md): `backend/scripts/tests/test-admin-e2e.js` is named as the shared E2E file that every feature adds to. After the port that role moves to the new admin spec files; update docs/AI.md and CLAUDE.md to name them.
- **Security work rule:** the browser option adds a value that travels from the web page to the daemon's shell. The PR that adds it is labelled `security` and declares its files first. It touches none of the shared security core.
- **Tests run in Docker** (no node on the host); rebuild the image after edits; Vitest with `-e DEPLOY_ENV=dev`.
- **The deploys keep running every suite on prod, as today** (`RUN_ADMIN_E2E=1` etc. for prod in `deploy.sh`). The admin E2E's prod-only branches (I5b's no-branch request, rollback buttons, the `['dry_run']` options, seed 404, and I18's "never save a real setting on prod") are ported and must hold in every browser. Teardown and browser-named test data must be safe on prod's database. **While developing, never run the admin tests by hand against prod:** use the dev site, as every dev deploy already does.
- **WebKit in the image:** `npx playwright install --with-deps chromium firefox webkit` on `node:26-bookworm-slim`. Check that Playwright's WebKit runs on Debian bookworm with the pinned `@playwright/test`; if it doesn't, stop and report rather than changing the base image.
- `fullyParallel: false` today; set `workers: 1` explicitly so browsers and files run one after another.
- Prod has no published blog posts, so tests that wait for a blog card fail there (known, warn-only). Don't make that worse.
- In-flight branches that plan new Puppeteer E2E steps (#699 part 1 plans I19; #621 plans I16) must write them as specs once this lands. Note it on both issues.

## Approaches considered

1. **Port in place:** keep the five Node scripts, swap Puppeteer calls for Playwright's library API. Lowest risk, no runner benefits, and no other browsers without hand-rolling them. Rejected: it can't give the per-deploy browser choice cleanly.
2. **Full port to Playwright specs** with a per-deploy browser choice. **Chosen by the owner** (2026-12-27): one tool, Playwright's runner (per-test results, traces, projects), and every browser available for every step. Costs: a rewrite of the 3,135-line admin E2E, and longer deploys when more browsers are ticked.
3. **Hybrid** (small scripts as specs, admin E2E ported in place, Chromium only). Rejected: it leaves the admin panel untestable in Firefox, which the owner uses.

## The browser option, end to end

Values are a non-empty set of `chromium`, `firefox`, `webkit`. The written form everywhere below the web page is a comma list in that fixed order (`chromium,webkit`), built from known names only.

| Layer | Change |
|---|---|
| `admin/deploy.html` + `resources/js/admin/deploy.js` | A "Browsers" group of three tick boxes, Chromium · Firefox · Safari (WebKit), with **Chromium ticked** by default, on dev and prod. Unticking the last one is prevented (or Deploy is disabled with a short message). The deploy summary text names the ticked browsers. A hint says public pages always run on all three. |
| `backend/routes/deploy.js` + `backend/utils/deployQueue.js` | A new option kind: `browsers`, an array of `z.enum(['chromium','firefox','webkit'])`, 1–3 unique entries; absent means `['chromium']`. Anything else → 400. Written into the trigger JSON as the array. Allowed on dev and prod. |
| `scripts/deploy/deploy-daemon.sh` | Reads `browsers` with `jq` (must be an array of strings). Each entry goes through a `case` that accepts only the three names; anything else, an empty array or a duplicate refuses the trigger with a logged reason, as an unknown option does today. The flag is built from fixed tokens in fixed order (`--browsers chromium,firefox`), never by interpolating the raw value. Added to `FLAGS_NEEDING_SUPPORT` so an older installed `deploy.sh` refuses instead of ignoring it. |
| `scripts/deploy/deploy.sh` (+ `deploy-lib.sh` docs) | `--browsers <list>`, default `chromium`, each name validated, duplicates and empty refused, before anything runs. Sets `DEPLOY_BROWSERS`. The dry run says which browsers it would use for which steps. |
| `scripts/deploy/dev-deploy.ps1`, `prod-deploy.ps1` | `-Browsers chromium,firefox,webkit` (each validated), passed through. |
| `scripts/deploy/deploy-lib-tests.sh` | `_run_browser_test` passes the browsers to the container (`dc exec -T -e E2E_BROWSERS=<list>`; not a secret): the ticked list for option-controlled steps, `chromium,firefox,webkit` for `public-pages` and `error-logger`. Every step's line gets `browsers=`, and step headers say which ran ("(Playwright: Chromium, WebKit)"). |
| `backend/scripts/tests/run-e2e.js` | Reads `E2E_BROWSERS` (default `chromium`) and turns it into `--project` arguments. `package.json` scripts stop hard-coding `--project=…`. An unknown name exits non-zero with a clear message. |
| `backend/playwright.config.js` | Adds a `webkit` project (`devices['Desktop Safari']`). |
| Deploy report, history, push | Show the browsers with the counts. A deploy is "fully checked" (eligible as a rollback target) whatever is ticked, because every suite ran; skip flags keep their current meaning. |

**Prod:** allowed, Chromium by default. Each extra browser ticked on prod runs the admin E2E again against prod (creating and deleting its `[E2E …]` data each time), and a CSP violation in any ticked browser rolls prod back. *(Owner confirmed 2026-12-27.)*

## Several browsers

**Time.** The last full dev deploy (2026-12-27 16:30:08–16:37:59) took 7 min 51 s; its browser steps took 4 min 38 s, of which public pages (Chromium + Firefox) took 1 min 32 s and the error logger 8 s. Estimates, to be measured:
- default (public pages on 3 browsers, the rest on Chromium): about +45 s against today
- all three ticked: the four option-controlled steps (about 3 min per browser in Chromium) run three times, roughly 14–16 min in total

That is near `deployQueue.js`'s 15-minute `MAX_WAIT_MS`. Measure the all-three case in PR 3. If it can get within 2 minutes of the limit, make the limit grow with the number of browsers ticked (for example 15 min + 5 min per extra browser), and say so in the PR. The default case must stay well under the current limit.

**Order.** The projects run one after another (`workers: 1`): one browser's whole run, then the next. They can't overlap: each admin run creates and deletes `[E2E]` data in the same database and flips the same settings (nightly drafts switch, push settings, deploy options). Test data names include the browser (`[E2E chromium] …`, `[E2E webkit] …`) so a crashed run's leftovers can't be mistaken for another browser's, and cleanup removes all of them.

## The specs

- **Small scripts** (`test-error-logger-browser.js` → `error-logger-contracts.spec.js`, `test-csp-violations.js` → `csp-violations.spec.js`, `test-admin-e2e-csp.js` → `admin-csp.spec.js`). `page.setRequestInterception` → `page.route`; `evaluateOnNewDocument` → `addInitScript`; `securitypolicyviolation` listeners keep the same known-noise filter. Each still prints its summary line with its native counts (`pages=`/`violations=`, `interactions=`/`violations=`).
- **Dead scripts deleted:** `test-public-pages.js` and `test-error-logger-all-pages.js` (already replaced by specs). `test-error-logger.js` (`npm run test:error-logger`) isn't run by any deploy or workflow; delete it if `error-logger-all-pages.spec.js` + the contracts spec cover what it checks, else fold the missing checks into those.
- **Admin E2E** → several spec files under `backend/tests/e2e/admin/`, grouped by area (smoke, posts and travel, deploy console, AI blog, AI Lab, search and activity, each Workspace app, PWA and push, header, reminders). The builder chooses the exact split. Within a browser they run in a fixed order (`test.describe.configure({ mode: 'serial' })` where steps depend on each other).
  - **Login:** a setup project or fixture mints the 5-minute admin JWT exactly as today (`sub: 'admin-e2e'`) and puts it in `localStorage.adminToken` via `storageState` or `addInitScript`. Long runs re-mint per file if the 5-minute expiry could bite.
  - **Cleanup:** a global teardown deletes all `[E2E …]` data and always runs, even after a failure, like today's `finally`.
  - **Browser differences** (Firefox and WebKit):
    - clipboard: Chromium grants `clipboard-read`/`clipboard-write` through `context.grantPermissions`. Firefox and WebKit under Playwright don't. Check the copied text another way there, e.g. by stubbing `navigator.clipboard.writeText` with `addInitScript` and reading what was written, or `test.skip` with a reason.
    - service worker: use `navigator.serviceWorker` in the page, which works in all three, instead of Chromium-only context APIs.
    - push subscribe: today's I15 answers the push routes itself. Keep that, and skip with a reason only what a headless browser genuinely can't do.
    - date and time inputs, `matchMedia`, and anything else that differs: assert the same outcome by a route that works in that browser.
  - **Summary:** keep a `[admin-e2e] status=OK|FAIL …` line for humans. The deploy line takes Playwright's counts (as #750 does for public pages).
- **Summary lines:** today each spec prints its line from `afterAll`. With many admin files, a small shared custom reporter that prints `[<suite>] status=… tests= passed= failed= skipped= browsers=` is cleaner. The builder decides, but there must be exactly one summary line per step.

## Delivery

Three PRs, in this order, each with before/after counts and runtimes per browser. **Start after #750 merges**: it rewrites the counting in `_run_browser_test` and `check_public_page_js`, and these PRs build on it.

1. **Browser option + WebKit** (`security`, `ops`, `UI`): WebKit in the image and the config, the option table above, and public pages + error logger on all three browsers. The Puppeteer steps ignore the option until they're ported, and their lines say `browsers=chromium`. Report what the first WebKit public-page run finds; raise issues for real Safari problems (non-goal above).
2. **Small scripts → specs** (`ops`): the three small scripts on the ticked browsers, plus deleting the dead ones.
3. **Admin E2E → specs, Puppeteer removed** (`ops`): the admin specs, removing `puppeteer`, the system `chromium` package and `PUPPETEER_*` from the Dockerfile, and docs. Report the image size before and after (WebKit added, system Chromium removed).

## Testing each PR

- Bash tests for the option in `deploy.sh` and the daemon: unknown name, empty list and duplicates refused with nothing run; each valid set maps to its flag in fixed order; default chromium; an older installed `deploy.sh` refuses. Extend the existing `test-deploy-*.sh` / `test-deploy-daemon.sh` files.
- Vitest for the route and `deployQueue.js`: valid sets, 400 on anything else, default when absent, allowed on dev and prod.
- Specs run against the dev site from a throwaway backend image built from the branch, on **each** browser: pass counts, skipped tests with reasons, runtime. Admin specs: 0 failures and 0 retries on Chromium in 5 consecutive runs before the PR.
- The admin E2E checks the new Browsers tick boxes on the Deploy page: default Chromium, the last box can't be unticked, and the request carries the ticked set (answered by the test, as I5b does today).
- Docs: `docs/TESTING.md` (drop the Puppeteer/Playwright split, how to run specs and pick browsers), `README.md` script tables, `docs/RUNBOOK.md` (deploy options, deploy times per choice), `docs/DEPENDENCIES.md` (Puppeteer gone, WebKit added), `docs/BUILD_STEP_DECISION.md` (migration table), `docs/AI.md` + `CLAUDE.md` (shared E2E file names), `docs/CHANGELOG.md`.

## Left to the builder

- The exact split of the admin E2E into files, fixture vs setup project, and reporter vs `afterAll` summaries.
- How each browser difference is handled, within the anti-goals (no silent passes).
- Test data naming details beyond including the browser.
- Wording and layout of the Browsers tick boxes, as long as Chromium is ticked by default and at least one stays ticked.

## Calls made in writing this up (for the owner to check)

- The tick boxes cover the option-controlled steps only; public pages and the error logger always run on all three, with a hint saying so on the Deploy page.
- Ticking a browser on prod runs the admin E2E there too, as described under "Prod".
- Safari problems the new tests find become separate issues, not part of #535.
- The 15-minute run limit grows with the number of ticked browsers only if measurements show it's needed.
