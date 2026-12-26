# Changelog

All notable changes to andykeys.me are documented here.

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) — entries are grouped as `Added`, `Fixed`, `Changed`, `Removed` per release. Unreleased work on `dev` is listed at the top.



---

## Unreleased (dev)

### Added

- **#549:** **Installable app and offline (part 1 of 3).** The site installs as an app on Android (and desktop Chrome/Edge): `manifest.webmanifest` (`start_url` `/admin/`, scope `/`, standalone), icons drawn from the A|K mark, and one head block on every page. A service worker (`sw.js`, rules in `resources/js/sw-rules.js`) keeps visited public pages, the public blog/travel/AI blog lists and posts, and uploads readable offline; an unvisited page shows `offline.html`, and admin pages show an admin offline message. It never caches admin pages, anything sent with a login, non-GET, `Range` or cross-origin requests, or any other `/api/` path. Its cache is named after the deploy commit (nginx writes it into `sw.js`), and older caches are deleted on the next load. Only `?v=` files are served from the cache while online; unversioned module imports, images and uploads are fetched first, so a deploy never mixes old and new code. A page whose address carries a `token`, and `/login/` and `/search/`, are never stored. After a rollback past this change the worker removes itself (and `scripts/config/sw-tombstone.js` can be served at `/sw.js`, RUNBOOK §14). On the dev site the app installs as **AK dev** with an orange icon (`manifest.dev.webmanifest`, served by the dev and local nginx templates), so it can't be mistaken for prod. Public pages never prompt to install; the admin's **Settings → This device** card shows whether the app is installed and has an **Install app** button while the browser offers it. Tests: `test-sw-rules.mjs`, `test-pwa-pages.mjs` and `test-sw-tombstone.mjs` (new `PWA` workflow), `pwa.spec.js` in the deploy's public-pages run, admin E2E I13, manifest and `sw.js` checks in `test-nginx-versions.sh`, and two regression checks (dev total 50, prod 51). Push notifications follow in parts 2 and 3. Every response behind the admin login, and every refusal, now sends `Cache-Control: no-store`: set once in the bearer check (`middleware/authenticate.js`), because 17 admin GET routes (deploy status and history, CV history, upload jobs, visit stats, audit, passkeys and others) sent no cache header; `tests/routes/admin-no-store.test.js` finds every GET route and fails if an admin one lacks it.

### Fixed

- **#703:** **Generate with AI no longer times out (504) while the draft is still being made.** The route waited for the whole generation (a `git fetch` of `dev` up to 30 s, then Ollama up to `AI_GENERATE_TIMEOUT_MS`, 150 s by default, then the Anthropic fallback up to the same again), but nginx gives up on a proxied request after 60 s, so a slow draft showed an error and the backend threw the result away. Now `POST /api/ai-blog/generate` starts a job and answers **202** `{ jobId }` at once, and the new admin route `GET /api/ai-blog/generate/:jobId` says `running`, `done` (with `title`, `body_markdown`, `dayNumber`, `provider`) or `failed` (with `reason` and `code`: 503 no provider, 502 provider error, 500 unexpected, 504 given up after 10 minutes). The page shows **Generating…** on the button, polls every 3 s, fills the form when done, shows the reason when it fails and gives up after 6 minutes. One generation at a time: a second request while one runs gets **409** with the running `jobId` (the page follows that job). Jobs are kept in memory (`backend/utils/aiGenerateJobs.js`) for 15 minutes after they finish; a backend restart forgets them (the page says so on 404). Both routes need the admin login, are rate limited and `no-store`; starting a job is audited as `ai_blog.generate` (whether there was context, never the text). nginx timeouts are unchanged. Logs: `[ai-blog/generate] started|finished|failed|refused — jobId=… provider=… ms=…` (never the prompt). The existing "Draft generated successfully" log now records only the context length (`contextLength`), not the text. Tested by `tests/routes/ai-blog-generate.test.js`, `tests/utils/aiGenerateJobs.test.js` and the admin E2E (I5l).

### Changed

- **#702:** **Vitest 4.1.11 → 4.1.12** (`vitest` and `@vitest/coverage-v8` in `backend/package.json`, lockfile regenerated in a `node:26-bookworm-slim` container). This brings in `@vitest/mocker` 4.1.12, which fixes the two moderate Dependabot alerts on it (#79, code injection via unauthenticated manual mock registration; #106, Windows backslash traversal of the mocker's redirect allowlist). Test tooling only: it is never run by the live site. The rest of the vitest tree moved with it (vite 8.4.4 → 8.4.6, rolldown 1.5.1 → 1.6.0 and its platform bindings, `@oxc-project/types`, es-module-lexer, expect-type, obug, std-env, tinyexec, tinyrainbow; fdir and picomatch hoisted), all dev-only. Same results as before: full Vitest 1498 passed, 11 known container-only failures, 13 skipped; `tests/db` 173 passed.

- **#707 (batch 1):** **Vitest 4.1.12 → 5.1.2** (`vitest` and `@vitest/coverage-v8` in `backend/package.json`, lockfile regenerated in a `node:26-bookworm-slim` container). Test tooling only; no test or config changes were needed. Two Vitest 5 defaults now apply to every test file: mock call history is cleared before each test (`clearMocks: true`, so assert on calls made inside the test, not in `beforeAll` or at module top level), and `vi.mock`/`vi.hoisted` must be at the top level of the file (nested calls now throw). The deploy's `[deploy:vitest]` counts still come from the json reporter with an explicit `--outputFile.json`, which Vitest 5 still honours. Only dev dependencies moved: the vitest tree (`@vitest/mocker`, `@vitest/spy`; `@vitest/expect`, `runner`, `snapshot`, `utils`, `pretty-format` folded into `vitest`), coverage (`istanbul-lib-*` replaced by `@vitest/istanbul-lib-*`, `ast-v8-to-istanbul` 1.0.0 → 1.1.1, `magicast`, `magic-string` 0.30 → 1.5, `@babel/*` parser patches), `tinybench` 2 → 6, `why-is-node-running` 2 → 3, `obug` 2 → 3; vite stays 8.4.6. Same results as before: full Vitest 1498 passed, 11 known container-only failures, 13 skipped; `tests/db` 173 passed; coverage lines/branches/functions unchanged (statements 79.72% → 79.65%: the same lines, counted slightly differently by the new v8 remapper).

- **Workflow:** **Security work can run in parallel when it doesn't overlap.** It replaces "one security branch at a time". Each security branch declares its files up front; no two share a file; only one at a time may touch the shared security core (`routes/auth.js`, `middleware/authenticate.js`, `utils/serviceToken.js`, JWT/session/passkey handling, rate limiters, the CSP file, `.env`/secrets); dev deploys and merges stay one at a time, with a re-test from the new `dev` before each later merge. No fixed limit on how many. Rule text: `docs/AI.md` (Critical guardrails) and `CLAUDE.md`.

---

## Release 2026-12-26

### Added

- **#684:** **Login security alerts.** The owner now hears about login attempts on the admin console: every failed login (`auth.login_failed`); a magic-link request for an email that isn't `ADMIN_EMAIL`, now audited as **`auth.login_blocked`** with a masked email only (`j***@g***.com`; the visitor still gets the same answer); the first block per client per window on an `/api/auth/*` rate limiter, audited as **`auth.rate_limited`**; and a successful login from an IP address or browser that user hasn't used in the last 90 days (looked up in `audit_log`; `auth.login` rows now carry a short browser such as `Chrome on Windows`, so the first login after deploy alerts once). Alerts go to the new optional **`SECURITY_WEBHOOK_URL`** (a Home Assistant webhook → phone notification; https, or http only for a LAN host; never logged) with a 5-second timeout, and by email to `ADMIN_EMAIL` when it's unset, invalid or fails. Each has the UK time, event, method, reason, IP, short browser and a link to `/admin/activity.html`, never tokens, passkey data, JWTs, hashes or full emails, and no geo-IP lookup. **Flood control:** the first failure in a quiet period alerts at once, further failures in the next 15 minutes go into one summary (count, methods, reasons, distinct IPs), at most 6 failure alerts an hour (the rest carried into the next summary); new-login alerts are never held back. Sending never waits in or breaks the login route. The Stats page gains a **Security (login alerts)** row (24-hour counts, the last attempt, which channel; red when the last alert couldn't be sent, the webhook failed, the URL is invalid or nothing can send) and the Activity page a **Security** filter (`GET /api/audit?type=security`) showing method, reason, masked email, limiter and IP. New app setting `security_alerts_last_send`; no table changes. `redact_env` and the deploy report now also redact keys containing `WEBHOOK`. Startup warns about an unusable `SECURITY_WEBHOOK_URL`. Logs: `[security-alert] sent|summarised|suppressed|failed — event=… channel=…` (no IP, email or URL). Push notifications are a later channel (#549, `TODO(#549)`). Setup and testing: RUNBOOK §13; details: SECURITY.md → Login security alerts. Tested by `tests/utils/securityAlerts.test.js`, `tests/routes/auth-security-alerts.test.js`, `tests/db/securityAlerts.db.test.js` (real PostgreSQL), `tests/routes/audit.test.js` and the admin E2E (I5h Security row, I7c Activity filter).

- **#696:** **Draft now button, and real day numbers for AI dev blog drafts.** (1) The **Nightly AI drafts** card on the admin AI Dev Blog page has a **Draft now** button that runs the nightly job straight away: it fetches `dev`, collects the commits on `origin/dev` and the merged PRs for the whole UK day it runs on (plus anything older a missed or failed run left out), generates a draft and saves it unpublished. It runs even when the nightly switch is off (the switch controls the schedule, not the button). Every run, nightly or Draft now, now covers the whole UK day from midnight, so deleting a day's draft and pressing Draft now redoes that day, and the nightly run still covers the full day after an earlier Draft now; the card says so. One run at a time across the timer and the button: a second request gets 409. Generation can take minutes, longer than nginx waits, so the new admin route `POST /api/ai-blog/schedule/run-now` starts the run and answers 202 at once; the card polls `GET /api/ai-blog/schedule` (which now has `running`) every 5 s and shows the result: draft saved with an **Edit draft** button, skipped for no activity, or failed with the reason. Rate limited, `no-store`, audited as `ai_blog.draft_now`. The Anthropic fallback now has the same timeout as Ollama (`AI_GENERATE_TIMEOUT_MS`, 150 s by default), so a hung call can't hold a run (and the button) forever. Logs: `[ai-drafts] run started — trigger=button|schedule`, `draft now started by admin`, `draft now finished — result=…`, `draft now refused — a run is already in progress`, `switched off, but Draft now runs anyway`. (2) **Day N is now the real dev-day number, set by the backend, never by the model.** A dev day is any UK date (Europe/London, committer date) with a commit on `dev`; Day N is the number of distinct dev days on `origin/dev` up to and including the day the post covers (2026-12-26 is Day 41). Nothing is stored: it is read from git each time (`readDevDays` in `backend/utils/aiDraftsCommits.js`, git as the repo owner as in #627), so dev and prod always agree. The prompt tells the model the number and asks only for a short description; any `Day N` it adds anyway is dropped. Nightly and Draft now drafts are titled `Day N — <description>` with slug `ai-dev-day-N-<YYYY-MM-DD>`, numbered for the latest dev day in the run's window (normally the run's own date, which is also the post date). **Generate with AI** uses today's number. A day with one or two commits gets a short "small day" prompt. If git can't be read, or the day has no commit on `dev`, the title has no `Day N` at all. Log: `[ai-drafts] day number — N=… source=origin/dev|local|none`. Tested by `tests/routes/ai-blog-draft-now.test.js` (the real scheduler behind the route: saved, skipped, failed, 409, 401, audited, runs while off), `tests/utils/aiDraftTitle.test.js`, `tests/utils/aiDraftsDevDays.git.test.js` (real git: UK midnight in summer and winter, committer over author date, a merge-only day, the fallback), `tests/utils/aiDraftsCommits.test.js`, `tests/utils/scheduler.test.js`, `tests/routes/ai-blog.test.js`, the admin E2E (I5k) and `scripts/tests/Test-PR685.ps1`.

- **#697:** **One-off script to fill the missing dev days and renumber the AI dev blog series:** `backend/scripts/ai-blog-dev-days.js` (run in the backend container, RUNBOOK §11). The regenerated series skipped five commit days (2026-05-26, 07-02, 07-12, 07-16, 07-29), so every post from 2026-05-27 is numbered too low. Dry run by default: it prints the planned inserts and renames (old → new title and slug). With `--apply` it writes an unpublished small-day draft for each dev day between the first and last series post that has none, from that day's commits (the normal AI path, Ollama first), and renumbers the title's `Day N` and the slug of series posts (`ai-dev-day-<N>-<YYYY-MM-DD>` only) to the real numbers from #696. Other AI blog posts are never touched. All drafts are generated before anything is written, then everything goes in one transaction, re-checked under row locks. If any post it would change is published, or two series posts share a date, or a slug is taken, it writes nothing, lists them and exits 1; it refuses to run on anything but `origin/dev` (exit 2). A second run plans nothing. Tested by `tests/db/aiBlogDevDays.db.test.js` (real PostgreSQL: gap dates, renumbering, published rows blocking, non-series slugs untouched, conflicts, idempotent second run).

- **#552:** **Routines** in the admin Workspace: recurring chores that add a task when they come due. A routine has a title, details, tags, an interval (every N days, weeks or months), a next due date and optional lead days (add the task that many days early). A daily job (00:05 UK time, and once at every backend start so a day the server was down is caught up) adds a task for each active routine that has come due, with the routine's title, details and tags and a **↻ Routine** badge in Tasks that links back to it. **Exactly once:** the database allows one task per routine per due date (a unique index on the new `workspace_tasks.routine_id` / `routine_due` columns, filled by one `INSERT … ON CONFLICT DO NOTHING`), so the job running twice, two runs at once or a restart half way through never makes a second task; editing the task's own due date doesn't either. **Ticking the task** moves the routine's next due date on by the interval from the due date (not the day it was done, so it doesn't drift), skipping dates already gone by; months clamp to the month's end (31 Jan + 1 month = 28 Feb, 29 in a leap year). Paused routines make nothing; **Run now** adds the task straight away (never a second one for the same date). New page `/admin/workspace/routines.html` (list with interval, next due date, lead days, paused state, Run now, Pause/Resume, Open task) and a fifth tile with a count on the Workspace page (a short last row of tiles stays centred). New table `workspace_routines` (UUID ids like the other Workspace tables; migration `008`), admin-only routes `/api/workspace/routines` (CRUD, `?q=` and `?tag=`) and `POST /api/workspace/routines/:id/run-now`; rate limited, `Cache-Control: no-store`, never in site search; audited with the title only (`workspace.routine.create|update|pause|resume|run|delete`, and `workspace.routine.task` with actor `routines-job` for each task the job makes). `/api/workspace/summary` gains `routines: { active, paused }`. New optional env var `WORKSPACE_ROUTINE_SCHEDULE` (a once-a-day cron `M H * * *`, UK time; empty = 00:05; `off` = no daily job). The Stats page gains a **Workspace routines** row (last run, tasks made, red when it failed or hasn't run for 26 hours). Logs: `[scheduler/routines] job scheduled|run started|task created|run finished|run failed`, `[workspace/routines] …`. The dev sample data adds four routines (one paused). **No push reminders yet:** they come with #549 (marked `TODO(#549)` in `backend/utils/routinesJob.js`). Tested by `tests/utils/routineSchedule.test.js` (day/week/month arithmetic incl. month ends and leap years), `tests/utils/routinesJob.test.js` (job with the database mocked), `tests/routes/workspace-routines.test.js`, `tests/db/routines.db.test.js` (exactly-once on real PostgreSQL: twice, at once, after a rolled-back run), the admin E2E (I12: create → Run now → task in Tasks → tick → next due a month on → pause/resume → delete) and `scripts/tests/test-workspace-format.mjs`.

### Fixed

- **#682:** **AI dev blog drafts: no more `---` titles, previews in the admin list, and prod drafts see the day's `dev` commits.** (1) A model reply that opened with a `---` line before `TITLE:` gave the draft the title `---` (two old drafts on dev). `parseAiResponse` now skips leading `---` and blank lines and never returns a dashes-only title; the other formats work as before. (2) The admin AI Dev Blog list showed only titles, so drafts looked empty; each row now shows a two-line plain-text preview of the excerpt `GET /api/ai-blog/all` already returned (Markdown stripped, rendered with `textContent`). (3) The nightly job ran `git log` in the site's own checkout, which on prod is `main`, so commits made on `dev` before a release were missed. It now fetches `dev` (`git fetch --quiet --no-tags origin +refs/heads/dev:refs/remotes/origin/dev`, 30 s timeout, as the repo's owner like the Deploy page) and reads `origin/dev`; it never checks out, resets or changes the working tree. If that fails it logs `[ai-drafts] could not read origin/dev — falling back to the local checkout` with the step and reason and uses the local log. `[ai-drafts] activity collected` now says the source (`origin/dev`, `local` or `none`) and the commit count. Tested by `tests/utils/parseAiResponse.test.js`, `tests/utils/aiDraftsCommits.test.js` (git faked), `tests/utils/aiDraftsCommits.git.test.js` (real git against a temp bare "origin", incl. nothing root-owned left in `.git`), `tests/utils/scheduler.test.js` and the admin E2E (I5j).

- **#683:** **The admin browser test's actions reach the activity log, and stop flooding the backend warnings.** The test signed its token with `{ userId: 'e2e-test' }`, and `audit_log.user_id` is a UUID column, so every audited action it took failed to insert and logged `[audit] Failed to write audit log row — invalid input syntax for type uuid` (nearly all of prod's recent backend warnings). The test now signs `{ sub: 'admin-e2e' }`, like the database tests, so its rows have no user and `detail.actor` `admin-e2e`. `backend/utils/audit.js` is also safe in itself: a user id that isn't a UUID is stored as NULL and kept as `detail.actor`, with one debug line (`[audit] user id is not a UUID — stored as detail.actor …`) instead of a failed insert. The Activity page already shows `detail.actor` for a row with no user (#615). `test-admin-e2e-csp.js` signs the same way. Tested in Vitest (`tests/utils/audit.test.js`), on real PostgreSQL (`tests/db/audit.db.test.js`) and by the admin E2E (I7a: the test's own post row names `admin-e2e`).

- **#690:** **The regression run no longer puts `SERVICE_KEY` or the test-runner token on a command line.** `scripts/tests/test-regression.sh` passed both to `curl` as `-H` arguments on every dev and prod deploy, where any process on the server could read them through `ps` or `/proc/<pid>/cmdline`. `SERVICE_KEY` matters most: it never expires and skips every rate limit. Both now reach curl as `-H @file` (curl 7.55+; the server has 8.18), from files written with the `printf` builtin under `umask 077` in a `mktemp -d` folder (0700) that the script's `EXIT` trap removes, also on HUP, INT and TERM. Every test, count (dev 48, prod 49), status line and message is unchanged, and neither secret is printed. `scripts/tests/test-deploy-no-secret-argv.sh` now runs the real script with every command it starts logged and fails if a sentinel key or token appears in any argument (it failed 6 of 16 new checks on the old script). The same fix for the admin JWT in `Test-PR511.ps1` and `Test-PR640.ps1` (curl.exe on Windows). `docs/SECURITY.md` gains the rule: no secrets on command lines, files or stdin only.

### Changed

- **#689:** **Every dev and prod deploy emails its full report, whether it passed, failed or rolled back.** This replaces the prod-only deploy test email (#566), which went out only after a clean prod deploy and carried just the branch, commit and time (`send_deploy_test_email`, `backend/scripts/send-deploy-email.js` and `sendDeployTestEmail` are gone). Subject `✅ <env> deploy COMPLETE — <branch>@<sha>`, `❌ <env> deploy FAILED — <branch>@<sha>` or `↩️ <env> deploy ROLLED BACK <from> → <to>`; the body has the verdict, start and finish time (UK), duration, every `[deploy:…]` line of the report box, the run's warnings and failures (`[WARN]` / `[ERROR]` / `[FAIL]` lines and failed test names, which the report box leaves out; first 100, each cut at 300 characters) and next steps the deploy already prints (e.g. `sudo systemctl restart deploy-daemon`). Text and HTML parts; every value is HTML-escaped (branch names come from git) and emails, JWTs, Bearer tokens and secret-looking `KEY=value` are redacted. It goes out once, from `print_deploy_status`, which every verdict passes through, including early failures that end in the EXIT trap. It is sent from inside the backend container as before (no mail credentials on the host), with the report on stdin, never argv (`backend/scripts/send-deploy-report.js`, `backend/utils/deployReport.js`). Warn-only: it never changes the verdict or exit code, and gives up after 120 s. Status line `[deploy:report-email] status=ok|skipped|failed reason=…`; with no running backend it is `status=skipped reason=no-backend`. On prod it is still the mail delivery check. New `DEPLOY_REPORT_EMAIL=all|failures|off` (default `all` on both, added to both env templates and the Stats page's optional settings); dry runs never mail. Tested by `backend/tests/utils/deployReport.test.js`, `backend/tests/scripts/send-deploy-report.test.js` and `scripts/tests/test-deploy-report-email.sh` (stub `docker`, every verdict path, on the deploy-scripts workflow).

- **#648:** **Less duplicated code (DRY audit findings 1, 2 and 4).** The blog, AI blog and travel post pages share one loader, `resources/js/utils/postDetailPage.js` (read the id from the URL, fetch, show the post or "not found", set the titles); the two blog pages use `formatPostDate` from `utils/date.js` instead of their own copy, and `formatPostDate` now returns an empty string for an unreadable date, as those copies did, rather than "Invalid Date". Nothing on the pages changes: the new Playwright spec `tests/e2e/post-detail-pages.spec.js` (15 cases, Chromium + Firefox, every API call answered by the test) was recorded before the change and gives identical results after; a render failure is now also logged as `[post-detail] render failed — …`. The `pass`/`fail` counters and the `Passed: N  Failed: N` line, copied into 19 shell tests and `lib-postgres.sh`, now come from `scripts/tests/lib-common.sh` (`test_summary` prints the line and sets the exit status); every script gives the same counts as before. The two `formatDate()` helpers in `admin/cv.js` and `search.js` stay: they share only a falsy check and an `en-GB` locale. Finding 3 (Bearer token extraction) is #681.

### Removed

- **#648:** **`backend/scripts/seed-blog-posts.js` is gone.** It inserted the development-journey blog posts of #202 once; those posts are in the database, and nothing ran or referenced the script.

---

## Release 2026-12-25-2

### Added

- **#605:** **Nightly AI drafts are switched on and off, and timed, from the admin portal.** A new **Nightly AI drafts** card at the top of the AI Dev Blog page has a switch, a daily time in UK time (no cron syntax), the next run, and how the last one ended (draft saved, skipped for no activity, skipped while off, or failed with the reason). Saving takes effect straight away: the backend reschedules its one cron job in-process (the old job is stopped and destroyed first, so there are never two) and runs it in `Europe/London`, so summer time is handled. The settings live in `app_settings` (`ai_blog_schedule_enabled`, `ai_blog_schedule_time`), so they survive restarts and deploys and dev and prod are set separately; no migration. `AI_BLOG_SCHEDULE` is now only the starting value until something is saved in the portal; after that the saved settings always win. A once-a-day value (`M H * * *`) starts on at that time; `off`, empty, invalid or any other pattern starts off. Each run re-reads the settings before calling git, GitHub or the AI model: when off it makes no calls and logs `[ai-drafts] run skipped — switched off`; if the settings can't be read it skips and logs why. A run now covers the activity since the last successful run (24 hours on the first run, at most 7 days) instead of since midnight UTC, so moving the time never misses or repeats activity; a failed run's activity is retried next time. The last result is stored (`ai_blog_last_run`, `ai_blog_covered_until`) and the Stats page **AI blog drafts** row now shows it: OK for a saved draft or no activity, Failed for a failed run, Off when switched off in the portal (not from the env var alone). New admin routes `GET` / `PUT /api/ai-blog/schedule` (400 for a bad time; audited as `ai_blog.schedule_update`). Generate with AI is unaffected. Logs: `[ai-drafts] schedule loaded from db|env`, `job scheduled`, `rescheduled`, `setting changed by admin`, `run started`, `run finished`, `run skipped`, `run failed`. Tested by `tests/utils/aiDraftsSettings.test.js`, `tests/utils/scheduler.test.js` (incl. the real node-cron in winter and summer), `tests/routes/ai-blog-schedule.test.js`, `tests/utils/jobStatus.test.js`, the admin E2E (I5i) and `scripts/tests/Test-PR675.ps1`.
- **#679:** **Blog and AI dev blog lists are in post date order everywhere, the same way on every load.** The admin lists (`GET /api/posts/all`, `GET /api/ai-blog/all`) sorted by `created_at` only, so posts inserted in one transaction (the 35 regenerated AI dev blog posts seeded on 2026-12-25 share one `created_at`) came back in any order. All four list queries, public and admin, now use one shared `POST_LIST_ORDER` (`utils/constants.js`): post date (falling back to the publish date, then the created date) newest first, then `created_at`, then `id` as tiebreakers. The public order is unchanged apart from the tiebreaker. Tested on real PostgreSQL in `backend/tests/db/postOrder.db.test.js`: rows sharing `created_at`, drafts in the admin list, same-date posts stable across loads, and undated posts.
- **GitHub card: no more log lines after a 502.** `GET /api/github/activity` sent its 8 GitHub requests with `Promise.all`, so a failed list request answered 502 while the six count requests were still running and logging. On dev this failed a deploy: Vitest caught a log line written after `tests/routes/github.test.js` had finished (`EnvironmentTeardownError … onUserConsoleLog`) and failed the run with 0 failed tests. It now uses `Promise.allSettled` and answers only after every request has finished. New test: "waits for every GitHub request to settle before answering 502" (7 requests were still running before the fix).
- **#551:** **Snippets and Bookmarks** in the admin Workspace. **Snippets** keep the commands and code you reuse (title, the text, an optional language such as `bash` or `sql`, a description and tags) with a one-click **Copy** that puts the exact text on the clipboard and says "Copied". A snippet is shown as text in a monospace box, so HTML in it is shown literally, never run or rendered. Filter by tag or language, or search title, text, description and language. **Bookmarks** keep links to dashboards, docs and tools, grouped by tag on the page, and open in a new tab with `rel="noopener noreferrer"`. Only `http://` and `https://` links can be saved: anything else (`javascript:`, `data:`, `file:` …) is refused with 400, and the page checks again before making a link. The server never fetches a bookmarked page (no previews or icons). Both use the shared Workspace tags, have a tile with a count on the Workspace page, and are admin-only, rate-limited and never cached (`Cache-Control: no-store`); neither appears on public pages or in site search. Adding, editing and deleting appear in the activity log with the title only. New tables `workspace_snippets` and `workspace_bookmarks` (migration `007`) and `/api/workspace/snippets` and `/api/workspace/bookmarks` routes; `/api/workspace/summary` gains `snippets.total` and `bookmarks.total`. The dev sample data adds six of each. The admin browser tests take a snippet (including Copy and HTML shown literally) and a bookmark (including a refused `javascript:` link) from adding to deleting on every deploy.
- **#680:** **A short last row of admin dashboard cards is centred.** `.admin-dashboard-grid` (admin home and Workspace hub) was a CSS grid, which always fills from the left, so the admin home's 10th card sat alone against the left edge. It is now a wrapping flex row with `justify-content: center`. Cards keep the widths the grid gave: three per row while each gets about 180px (a container query on the grid's own width), else two. Between about 480px and 620px wide the old grid kept three 190px cards and made the dashboard scroll sideways; it now switches to two per row there and fits. New admin E2E check S4a: the short last row's centre is within 2px of the grid's centre.
- **#654:** **The AI Lab page lists open GitHub issues and pull requests.** A new GitHub card on `/admin/ai-lab.html` shows open issues (number, title, labels, assignee, last update) and open pull requests (number, title, branch, checks, review, merge state, last update), each linked to its GitHub page. Checks, reviews and merge state are shown for the 10 most recently updated PRs. The data comes from `GET /api/ai-lab/github` (admin login), which reads `GITHUB_REPO` live from GitHub with no input from the browser, stores nothing, and holds the view in memory for 60 seconds with `GITHUB_READ_TOKEN` (a read-only fine-grained token, RUNBOOK) or 10 minutes without one (or when GitHub refused a detail call for the rate limit); concurrent requests share one fetch. The card says when no token is set: the anonymous 60 requests an hour are shared with the public homepage GitHub widget, so set the token on dev and prod. A PR that branch protection blocks reads Blocked, and a full page of issues reads Open issues (latest 50). If GitHub is unreachable or rate limited the route answers 502 and the card shows why, while the rest of the page keeps working. Titles, labels and branch names are escaped on the page and never logged; the backend logs `[ai-lab/github] served` (cached, authenticated) and `[ai-lab/github] GitHub unavailable` (status, rateLimited, error message). Read-only for now: actions are a later stage. Tested by `tests/utils/githubLab.test.js`, `tests/routes/ai-lab-github.test.js`, the admin E2E (I5f) and `scripts/tests/Test-PR662.ps1`.
- **#606:** **Scheduled jobs on the admin Stats page.** A new card shows whether the prod backup, the AI blog drafts setting, the served TLS certificate (validated like a browser would: expired, wrong host or untrusted is red), the deploy daemon, the containers (every always-on container on the server, running and healthy, checked every 5 minutes by `container-check.sh status-file`), the AI Lab daemon, the nightly ops log rotation and (on dev) the dev certificate renewal last ran and worked: `OK`, `Failed`, `No information` or `Off`, with the reason in words. A job that stopped running turns red too (backup over 26 hours old, certificate under 14 days, daemon silent for 5 minutes). A missing or unreadable status is never shown as OK. `db-backup.sh`, `dev-cert.sh renew`, `rotate-ops-logs.sh` and the new `container-check.sh status-file` write small status files to `~/logs` for it (the backend still has no Docker access). A clean prod deploy of `main` installs the container check (every 5 minutes) and log rotation (03:17) cron lines (`[deploy:ops-crons] status=ok|skipped|failed`, never fatal); the log rotation line had never been installed on the server. When any job fails, the admin dashboard shows "Something needs attention" with a link to Stats. New route `GET /api/stats/jobs` (admin).
- **#606:** **Deploys are refused while the deploy daemon is down.** `POST /api/deploy` and `/api/deploy/rollback` answer 503 `Deploy daemon not running: nothing would process this deploy` and queue nothing when the daemon's heartbeat is over 5 minutes old (it crashed) or the daemon stopped cleanly (it now leaves `~/deploy-queue/.daemon-stopped` on exit and removes it on start), instead of leaving the page to wait 30 minutes. The Deploy page shows the reason with Deploy disabled. With no heartbeat file and no marker (the daemon is running but can't write its file, or never started), plain deploys and rollback still queue with a warning on the page and in the log, so a write failure can't block recovery; the Stats row is red (`no-heartbeat`). `GET /api/deploy/status` gains `daemon`.
- **#534:** **Storage on the admin Stats page:** server disk use (with a meter), the database size, the uploads folder's size and file count, and the prod backups' size, count, latest time and the free space beside them. New route `GET /api/stats/storage` (admin, cached 5 minutes; each part shows or fails on its own).
- **#534:** **Server card on the admin Stats page:** CPU use, load averages, memory (with a meter), swap, uptime and when the server last booted (a boot in the last 24 hours is highlighted). Read from `/proc`, which containers share with the host, so the figures are the whole server's; no mounts or host script. The dashboard's "Something needs attention" now also lists Server memory (90% used), Server swap (50%) and Server load (5-minute load of 2 per core). An on-site copy of what Glances and Home Assistant watch remotely (#348).
- **#606:** **Settings (env vars) row** in Scheduled jobs: checks the backend container's own environment, so a var set in `.env` but not passed through `docker-compose.yml` shows too (#357). Red when a required var is missing, no email login is set (login links can't be sent), a group is half set (some Outlook vars, or an SMTP user without a password), or `SERVICE_JWT_SECRET` equals `JWT_SECRET`. Unset optional vars (`ERROR_WEBHOOK_URL`, `SERVICE_KEY`, `SERVICE_JWT_SECRET`, `ANTHROPIC_API_KEY`, `GITHUB_TOKEN`, `GITHUB_READ_TOKEN`) are listed but stay green. Names and set / not set only, never a value, length or prefix, and only names from fixed lists. New route `GET /api/stats/system` (admin, not cached; logs `[stats/system] alert` when a limit is passed).
- **#665:** **Every installer is accounted for in Install host scripts.** Each `scripts/**/install-*.sh` must now be on the allowlist `HOST_SCRIPT_INSTALLERS` (refreshes without sudo) or on the new `HOST_SCRIPT_EXCLUDED` in `deploy-lib-checks.sh` with a reason (`needs-root` or `dev-or-main-only`); `test-deploy-host-scripts.sh` fails for one on neither list, so a new sudo-free installer can't be left out of the dev deploy option unnoticed. The deploy-scripts workflow now runs for any installer change. The PR template asks about new installers. What the option installs is unchanged.

### Changed

- **#615:** **The regression run uses a scoped service token instead of an admin one.** `test-regression.sh` no longer signs an admin JWT with `JWT_SECRET`: it runs the new `backend/scripts/mint-test-token.js` in the backend container, which mints a 30-minute **test-runner** service token from `SERVICE_JWT_SECRET` (shared helper `backend/utils/serviceToken.js`). That token works only on the blog post and travel memory routes (list with drafts, read one, create, edit, delete) and only on the dev site unless the new optional `ALLOW_TEST_RUNNER_TOKENS=true` is set; every other protected route answers it 403, and so does the backend for any test-runner token living over an hour. The regression run now also checks the token is refused on stats, deploy and passkeys, and on prod (tokens off) checks `POST /api/posts` refuses it instead of running the auth checks. All protected routes share one middleware (`authenticate` / `authenticateAllowing(scope)`; `authenticateDeploy` is now `authenticateAllowing('deploy-webhook')`): HS256 only, `exp` required for service tokens, service claims signed with `JWT_SECRET` refused everywhere, and a deploy-webhook token on a non-deploy route is now 403 (was 401). Service actions are audited with no user and `actor: service:<scope>`, which the Activity page now shows in its User column. Logs: `[auth/service] service token accepted|rejected — scope=… route=… reason=…`, never the token. The admin browser tests (`test-admin-e2e.js`, `test-admin-e2e-csp.js`) keep a 5-minute admin JWT because they drive admin-only pages; this exception is recorded in `docs/SECURITY.md` → Service tokens. Service tokens are not exempt from rate limits. New `scripts/tests/test-regression-token.sh` (CI) and Vitest `tests/middleware/authenticate.test.js`, `tests/utils/serviceToken.test.js`, `tests/routes/service-token-scopes.test.js`.

### Fixed

- **#681:** **Security follow-ups from #615: no secret on a deploy command line, one admin-token check, one Bearer reader.** The admin browser tests were started with `docker compose exec -e "JWT_SECRET=$JWT_SECRET"`, which put the secret in the host's process list (`ps`, `/proc/*/cmdline`) while they ran. The flag is gone: a process started with `docker compose exec` already inherits the backend container's environment, including `JWT_SECRET` (a bare `-e JWT_SECRET` would have replaced it with the deploy shell's value, or with an empty string when unset). New `scripts/tests/test-deploy-no-secret-argv.sh` (in the Deploy scripts workflow) fails if any `scripts/deploy/*.sh` passes `-e`/`--env` for a `SECRET`/`TOKEN`/`PASS`/`KEY` name, and runs the real admin E2E steps with a stub `docker` to check the value never reaches its arguments. `resolveUser` and the rate limiters' owner exemption (`exemptIfTrusted`) called `jwt.verify` without pinning the algorithm, so an HS512 token or a token with service claims signed with `JWT_SECRET` set `req.user` and skipped the posts/travel/Workspace rate limits, although `authenticate` refused it. All three now use one shared check, `verifyAdminToken` in `backend/utils/adminToken.js` (HS256 only, not expired, no `role: 'service'`), and one `extractBearerToken(req)` instead of three copies of `startsWith('Bearer ')`/`slice(7)`. Status codes and `authenticate`'s `[auth]` / `[auth/service]` log lines are unchanged; refusals in the other two are logged at debug as `[auth/resolveUser] bearer token not used — reason=…` and `[auth/rate-limit] no rate-limit exemption for bearer token — reason=…`, never with the token. Tested by `tests/utils/adminToken.test.js`, `tests/utils/serviceKey.test.js` and `tests/middleware/resolveUser.test.js` (`alg: none`, HS512 signed with the secret, expired and service-claims tokens).
- **#672:** **The deploy's public pages check no longer times out or blames JS errors for it.** It loads every page in one Playwright test with a 1.5 s settle wait each, under the default 30 s timeout; the three `?christmas=1` pages from #664 pushed it over, so every deploy since showed `[deploy:public-pages] … status=failed … failed=0` and "JS runtime errors detected on public pages" with no errors. The test's timeout now grows with the page list (2 s a page, including the two discovered post pages, plus 30 s headroom, per browser) and is printed as `[public-pages] timeout=…ms`. When Playwright does report a timeout and no page failed, the deploy now says `status=timeout` and "Public pages check timed out before every page was checked (no JS errors seen)"; a page that throws is still `status=failed`. Error detection is unchanged. Tested in `scripts/tests/test-deploy-seed.sh`.
- **#668:** **Glances runs again after the upgrade to 4.x.** Since the 2026-12-20 `apt upgrade` (Glances 3.4 → 4.3.3) the service had crash-looped about 26,000 times, because Ubuntu's package leaves out the built web UI that `glances -w` serves, so Home Assistant had no server metrics. `setup-glances-monitoring.sh` now runs `glances -w --disable-webui` (the API Home Assistant uses), then checks that the service stays active and `/api/4/status` answers. If not, it exits 1 with `[setup-glances-monitoring] check status=failed reason=…` and the journal, so a crash loop can't go unnoticed again. `migration-restore.sh` warns and carries on if that check fails. Tested by `scripts/tests/test-glances-setup.sh` (CI).

### Removed

- **#671:** **The old server health monitor is gone.** `scripts/monitoring/monitor.sh`, `install-monitor.sh` and `watch-logs.sh` targeted the pre-Docker setup (PM2, host `postgresql` and `nginx` units, `npm` cache clean-up, a sudoers rule) and pointed at a path that no longer existed; they were never installed on `ak-home-server`. Host health now comes from the admin Stats page (Server, Storage and Containers rows, #534, #606), Glances with Home Assistant (#348), Docker's restart policy and the deploy and `server-update.ps1` container checks (#651). `install-monitor.sh` is off `HOST_SCRIPT_EXCLUDED`, `rotate-ops-logs.sh` no longer lists `~/logs/monitor.log`, and the README, RUNBOOK, INFRASTRUCTURE and PROJECT_ASSESSMENT no longer describe the monitor.
- **#676:** **The last Pi-era scripts are gone, and the network debug script is rewritten for the server.** `scripts/infra/setup-ssl.ps1` and `setup-nginx-ssl.ps1` (already marked deprecated) used PM2 and host `nginx` units that don't exist on `ak-home-server`; TLS is handled by `install-certbot-hooks.sh` (prod) and `dev-cert.sh` (dev). `scripts/infra/debug-network.sh` is rewritten for Docker: read-only, no sudo, never reads `.env`. It checks the network link first (kernel link-down events, the 2026-12 splitter outage), then public IP against DNS (dev on a home-network address is expected), containers and their health, listening ports, local requests through nginx, served certificates, `nginx -t`, the deploy daemon and Glances, and recent prod warnings and errors (ordinary request lines, which carry visitor IPs, are left out). It ends with a list of likely problems and exits 1 if there are any. New `scripts/tests/test-debug-network.sh` (27 checks, in the Deploy scripts workflow). No script outside `scripts/archive/` refers to PM2 or host nginx/PostgreSQL any more.

---

## Release 2026-12-25

First release since 2026-12-24 (#655).

### Added

- **#664:** **Christmas theme on the public pages, every December.** From 1 to 31 December (by the visitor's own date) every public page gets a red-to-green header with snow settled on top, a string of twinkling lights, a dark red nav bar, red and green accents, and gently falling snow; on 1 January it goes back automatically, no deploy needed. Light and dark mode both work and text colours don't change. A ❄ button beside the dark mode button stops or starts the snow and is remembered (`localStorage` key `snow`); with reduced motion on there is no snow, no twinkling and no ❄ button. Admin pages are never themed. `?christmas=1` / `?christmas=0` force it on or off for testing. New `resources/js/season.js`, loaded in the `<head>` of the ten public pages; styles under `[data-season="christmas"]` in `styles.css`. Tested by the new Playwright spec `tests/e2e/christmas-theme.spec.js` (Chromium + Firefox), which runs with the deploy's public pages check; three themed pages were added to `public-pages.spec.js`.
- **#660:** **New AI Lab sessions start with superpowers and a project recap.** **New session** (launcher `--new`) now starts Claude with `/superpowers:using-superpowers` followed by `Familiarise yourself with the project and its key documents and recap`, sent as claude's one initial prompt, so the session is ready with a recap by the time you open it. Resume and the `main` window are unchanged. The text is fixed in the installed launcher; `STARTUP_PROMPTS=off` in `~/.config/claude-session/config` (or installer/launcher `--startup-prompts off`) turns it off; a config without the key means on. Logs say `startup-prompts=2|off`, never the text. The launcher also stops warning about the daemon's `ALLOW_ENVS` key in the shared config.
- **#652:** **Install host scripts** deploy option on the dev Deploy page (`--install-host-scripts`, dev only). After a clean deploy it refreshes the AI Lab launcher and daemon copies from the deployed branch (`install-claude-session.sh --refresh`, sudo-free, from the allowlist `HOST_SCRIPT_INSTALLERS` in `deploy-lib-checks.sh`), so an unmerged host-side change can be tried without SSH. A failure is a WARN, never a rollback, and a dry run only reports what it would run. The deploy log shows `[deploy:host-scripts] installer=… branch=… sha=… status=…`. The installer now records where its copies came from (`~/.local/lib/claude-session/INSTALLED`, copied to `~/deploy-queue/.host-scripts`), and both Deploy pages show "Host scripts: installed from `<branch>` @ `<sha>`", as a warning while that isn't `main`. The deploy daemon lists the options it applies in its features file (`options=`): an older daemon greys out only this toggle, and the backend answers 409. Before switching, the daemon checks that the branch's `deploy.sh` supports the flag, so a branch from before #652 is refused without switching the checkout. A `deploy.sh` that fails without an end banner now gets a `DEPLOY FAILED` banner from the daemon, so the dashboard stream ends. A refresh that stops part-way is recorded as `state=partial` and shown as a warning.
- **#651:** **Ollama and other always-on containers are checked after updates and deploys.** Every dev and prod deploy runs `ensure_ollama` after compose up: a stopped `ollama` is started, a missing one is recreated from the pinned settings in the new `scripts/config/ollama.sh` (`ollama/ollama:0.31.2`, loopback + docker0 bindings, models volume reused, `--pull never`), and a running one is checked with `GET /api/version` and warned about if published on any other address. A GPU failure is reported as `reason=gpu` with "reboot needed" and the last error. It logs `[deploy:ollama] status=ok|started|recreated|failed reason=…`, is warning only (never fails or rolls back a deploy), never pulls, and `OLLAMA_ENSURE=0` turns it off. `server-update.ps1` now runs `scripts/ops/container-check.sh` after the upgrade (and after a reboot, once SSH is back): any `always` / `unless-stopped` container that isn't running is listed as `[server-update] container-check FAIL name=… state=… error=…` and the script exits non-zero. A reboot is recognised only from the script's own exit code or a changed boot ID, so a dropped SSH connection is reported as a failure, not success. If the NVIDIA kernel module and driver versions differ, or the nvidia-persistenced socket is missing while the service is enabled or running, it says a reboot is needed for GPU containers and reboots unless `-Reboot:$false`. New RUNBOOK entry "GPU container won't start after a driver update"; `docs/INFRASTRUCTURE.md` covers the deploy check and updating Ollama. Tested by `scripts/tests/test-ollama-container-safety.sh` (CI).

### Fixed

- **#650:** **A dev rollback no longer deletes other containers on the server.** The rollback's level 3 ran `docker system prune -f`, which removes every stopped container on the host, plus unused networks and build cache; it most likely deleted the stopped `ollama` container after the 2026-12-18 NVIDIA driver update. Level 3 now removes only the dev Compose project's own containers and the images Compose built for it (`com.docker.compose.project=portfolio_dev` label), and logs them first: `[deploy:rollback-prune] project=… removing=<containers> images=<images>`. Without a project name it prunes nothing. Prod still stops at level 2. The Ollama commands in `docs/INFRASTRUCTURE.md`, `migration-restore.sh` and `migration-capture.sh` now publish the API only on `127.0.0.1` and the docker0 address `172.17.0.1`, not on all interfaces (#649), and the disk-space tips no longer suggest `docker system prune`. RUNBOOK "Rolling back a bad deploy" lists the levels.
- **#636:** **The GitHub page shows true totals.** The Repository Overview counted the items on one page of GitHub results, so issue and PR counts stopped at 100 (and closed issues lost the PRs on that page) and Commits always showed 30. `/api/github/activity` now takes issue, merged-PR and total-PR counts from the Search API's `total_count`, and the commit total (on `main`) and open PRs from the `Link` header's last page with `per_page=1`. A refresh makes 4 core and 4 search requests (was 5 core), within the unauthenticated limits, and is still cached for 10 minutes. The response adds `commitStats: { total, recent }`; the card reads **Commits**. A count GitHub refuses comes back `null` and shows **—**, while the rest of the page loads; such a result is cached for 1 minute, not 10. Each failure logs `[github] GitHub API request failed` with status, path, GitHub's message and rate-limit headers, or `[github] count unavailable` with the count's name.

### Changed

- **#647:** Vendored DOMPurify (sanitises rendered Markdown in posts and Workspace notes) updated from 3.5.1 to 3.5.2 (Dependabot).

---

## Release 2026-12-24

First release since 2026-12-21-2 (#617).

### Added

- **#641:** **Claude Code on the server comes back after a reboot.** `scripts/setup/install-claude-session.sh` installs a user-level systemd service (with linger) that starts Claude Code in a tmux session named `claude` once the disk is unlocked. By default it runs Remote Control (`claude remote-control --permission-mode auto --spawn same-dir`), so the session can be used from claude.ai/code or the Claude app without SSH. `--mode terminal` runs `claude --continue` for SSH use instead. In tmux, a dropped SSH connection only detaches the session. Starting or resuming never kills or replaces a running session (a new `--kill` flag added for #642 below stops one on request, never on its own); the launcher also refuses `bypassPermissions`, always passes `--spawn` (otherwise Remote Control waits at a first-run prompt), and logs every start, skip, stop and exit to `journalctl -t claude-session`. `scripts/ops/claude-session.ps1` attaches from Windows, starting the session if needed. Tested in CI by `scripts/tests/test-claude-session.sh`. RUNBOOK §9. The first step towards the AI lab; the admin page for it is #642 below.

- **#642:** **AI Lab admin page: Wake, New session, Resume, Close window and Stop Claude.** `/admin/ai-lab.html` (dashboard card and sub-nav) shows whether the server's Claude session is running, whether Remote Control is on, and the 10 most recent conversations. **Wake** starts the session if it isn't running; **New session** opens a fresh conversation in the configured folder in its own tmux window `n-<MMDD-HHMMSS>` (`claude-session-launch.sh --new`), starting the session if needed; **Resume** opens a listed conversation in its own tmux window (`claude --resume <id>`); an **Open windows** list closes one window at a time (`/api/ai-lab/close` with its tmux window id, `claude-session-launch.sh --close-window @<n>`, confirm first; the others keep running); Wake reopens the `main` Remote Control window if the session is running without one; the daemon obeys only the sites in `ALLOW_ENVS` (installer `--allow-envs`, default `prod`), since dev and prod share the queue folder; trigger files carry the run id so two requests in one millisecond can't overwrite each other; **Stop Claude** is a kill switch — it asks to confirm, then stops the whole tmux session and every window in it (`claude-session-launch.sh --kill`), and is enabled only while the session is running. Nothing restarts a stopped session on its own: Wake, or the next boot. The backend (`/api/ai-lab/status`, `/wake`, `/new`, `/resume`, `/close`, `/kill`, `/runs/:runId`) writes trigger files into `~/ai-lab-queue`, mounted into the backend container; a new host daemon, `scripts/setup/ai-lab-daemon.sh` run by the user unit `claude-lab.service`, validates them again and runs the #641 launcher. No prompt text, folder or command ever comes from the browser, the session id must be in the daemon's own list, an already-open conversation is refused, and titles are shown on the admin page only (never logged, audited or searchable). Admin login, rate limits (reads 60/min, wake, new, resume, close and kill 10 per 10 min combined) and audit entries `ai_lab.wake` / `ai_lab.new` / `ai_lab.resume` / `ai_lab.close` / `ai_lab.kill`. `install-claude-session.sh` installs the daemon and unit (`--no-lab` skips them); the deploy pre-creates `~/ai-lab-queue` as the deploying user. Prod deploys of `main` keep the installed launcher and daemon up to date (`install-claude-session.sh --refresh`, `[deploy:claude-session]` line; no sudo, settings untouched). Tested by `test-ai-lab-daemon.sh`, `test-claude-session.sh` (now with `--resume`, `--new` and `--kill`), backend tests, the deploy-message tests and the admin E2E (`I5f`). RUNBOOK §9, SECURITY.md.

- **#550:** **Notes** in the admin Workspace. Write Markdown notes with an Edit/Preview switch, pin them to the top, tag them with the shared Workspace tags, and search titles and text or filter by tag. Notes are stored in PostgreSQL, so they follow you to any device. Previews go through DOMPurify and links open with `rel="noopener noreferrer"`. The Workspace page shows the note count. New table `workspace_notes` (migration `005`) and `/api/workspace/notes` routes, behind the admin login and never cached (`Cache-Control: no-store`). Notes never appear on public pages or in site search. Creating, editing, pinning, unpinning and deleting a note appear in the activity log with the note's title only, never its text. The admin browser tests take a note from writing to deleting on every deploy, and check that a hostile note's preview runs no script. The dev seed (`seed-dev-data.sh`, or `-Seed $true` on a dev deploy) now adds six sample notes, two pinned, with Markdown that shows off the preview; it skips any already there and fails if one is missing, doubled, or added with the wrong tags or pinned state.
- **#616:** **Sample data** on the dev Deploy page. **Add sample data** adds the sample blog posts, travel memories, Workspace tasks and notes (skipping any already there) and says what it did; **Remove sample data** asks first, with the counts, then deletes only what seeding added. Your own items stay, even with a sample's title. Seeded rows are marked with a new `is_sample` column on `posts`, `workspace_tasks`, `workspace_notes` and `workspace_tags` (migration `006`, no backfill); the normal APIs can't set it. Items seeded before this aren't marked, so a one-time **older copies** step lists them and deletes the ones you confirm. New routes `/api/dev/seed` are 404 anywhere but dev, admin-only, rate-limited and audited (`seed.add`, `seed.remove`). The page, `seed-dev-data.sh` / `Seed-DevData.ps1` and `deploy.sh --seed` all add from one list (`backend/scripts/seed-data.js`) through the same code, replacing `seed-workspace.js` and `seed-workspace-notes.js`.
- **#616:** **Deploy options** on the Deploy page: *Add sample data after deploying* (`--seed`, dev), *Dry run* (`--dry-run`, dev and prod) and *Skip regression tests* (`--skip-regression`, dev). The backend and the deploy daemon each accept only these names as `true`/`false`, and only where allowed; the daemon passes fixed flags and logs them (`[deploy-daemon] deploy … flags=…`). A dry run never switches the checkout (nginx serves the frontend straight from it): it fetches the branch, logs current → target commit with commits behind and files changed, runs the pre-flight checks on the current checkout and ends with "Dry run complete — the branch was fetched; the site, checkout, .env, containers and database were not changed". `deploy.sh --dry-run` is now read-only apart from its log: no `.env` rebuild, migration or backup, no `LAN_IP` write, no cert generation, no stale-stack teardown, no rollback, and no `FAILED` banner after `DRY RUN`; `dev-deploy.ps1` / `prod-deploy.ps1 -DryRun` fetch instead of switching too. The toggles need the new daemon: until it is installed and restarted they are greyed out with a note, and the backend refuses options (409) rather than let an older daemon ignore them. The daemon's `.daemon-features` file is replaced at each start, removed on exit, stamped with a per-start instance id and kept fresh by a 10-second heartbeat; the backend accepts it only when under a minute old, so a later-installed older daemon (e.g. from a prod deploy of an older `main`) or a killed one is never sent options. Triggers with options go to `<ts>-<env>.opts`, which a pre-#616 daemon never reads; plain deploys stay `.json` and work with any daemon. An `.opts` trigger older than 30 minutes is refused. Deploys without options work as before. **After this is on `dev`:** `bash ~/MyPortfolioSite-dev/scripts/deploy/install-deploy-daemon.sh` (checkout on `dev`), then `sudo systemctl restart deploy-daemon` (RUNBOOK §0).
- **#626:** Trusted Let's Encrypt certificate for the LAN dev site, so phones and tablets get no certificate warning and passkeys work there. `scripts/infra/dev-cert.sh` gets it through the DNS-01 challenge with acme-dns, using one Namecheap CNAME and no Namecheap API. certbot runs in Docker as the normal user, with its own state in `~/dev-certs/`, separate from prod's certbot and its nginx-stopping hooks. A daily cron job renews it, installs it and reloads dev nginx only on change, then checks what nginx serves; it logs to `~/logs/dev-cert-renew.log`. `generate-dev-certs.sh` no longer replaces a CA-issued certificate, and each dev deploy warns when the certificate has under 21 days left. `docs/DEV_ENVIRONMENT.md` now covers the public `dev` A record and router address reservation.

### Security

- **#587:** Backups are readable only by the server user. The nightly backup writes dumps and uploads archives as `600` in a `700` folder, and tightens older backups it finds there. The migration snapshot script does the same for the dev dump and the `/etc/letsencrypt/` archive (which holds the TLS private keys), and reminds you to delete that archive afterwards. The deploy's first-backup fallback writes its dump as `600` too. `docs/BACKUP.md` §Permissions.

### Changed

- **#640:** The backend runs on **Node 26 LTS** (`node:26-bookworm-slim`); Node 20 reached end of life in April 2026. `backend/package.json` declares `engines.node >=26`, and the GitHub workflows use Node 26. **pg-boss** (the media queue) is upgraded from 10 to 12, which clears the moderate `cron-parser` advisory GHSA-r9w7-75q6-r884 (#622); `npm audit --omit=dev` is clean. pg-boss can't migrate its v10 schema, and the v10 backend can't use a newer one, so pg-boss 12 creates its own schema, `pgboss_v12`, on the first boot and the old `pgboss` schema is left untouched for rollbacks. Each boot copies v10 jobs that never finished into the new queue, keeping their ids so none is queued twice, so uploads queued just before the deploy are still processed. The backend logs the pg-boss version, the Node version and the schema outcome (`[boss] pg-boss started — schema pgboss_v12 created|migrated|up to date …`), and a graceful stop waits up to 8 s for a running job (`[boss] pg-boss stopped`). No manual step on deploy; RUNBOOK §10 covers the log lines, rollback and dropping the old schema later. New tests: `tests/utils/boss.test.js` and, on real PostgreSQL with pg-boss 10's own schema SQL, `tests/db/boss.db.test.js`.
- **#588:** Upgrade `node-cron` from v3 to v4 for the nightly AI blog drafts. Clears the moderate `uuid` advisory (GHSA-w5hq-g745-h8pq) that `npm audit --omit=dev` reported through it. No change to how the schedule is set or runs. New tests check the real package's `validate` and `schedule`.

### Fixed

- **#645:** The mobile hamburger menu didn't open on any logged-in `/admin/*` page — the icon was visible but tapping it did nothing. `nav.js` bailed out of its whole init (including the toggle click listener) on every admin path, meant only to skip building the public nav item list, since admin pages render their own static nav. The toggle/close wiring now runs unconditionally; only the public item-building step is skipped on admin pages. Once open, the admin section bar (Dashboard/Workspace/Posts/...) below it only fit ~4 of its 10 items on a phone screen with no indication it scrolled — those sections now fold into the hamburger menu itself on mobile instead, under an "Admin" heading, so the full menu is visible there the same way it is on public pages; the always-visible horizontal bar is unchanged on desktop. New Puppeteer admin-E2E check opens the mobile viewport and confirms `.nav-toggle` opens `ul.nav`.
- **#634:** Travel photos and videos are processed reliably again.
  - A file added in the travel editor no longer stays **pending** for good when processing finished before the memory was saved (a photo takes about a second). After each save, any of the memory's pending uploads whose resized copies are already on disk are marked ready. The worker logs `[media] update matched 0 rows — media_url=…` when it finishes before the row exists.
  - Portrait phone photos are no longer sideways: the EXIF orientation is applied before resizing.
  - A retried video no longer hangs at ffmpeg's "Overwrite?" prompt until the job expires: ffmpeg now overwrites, never reads input, and is stopped after 2 minutes (`FFMPEG_TIMEOUT_MS`).
  - New `backend/scripts/reprocess-stuck-media.js` fixes uploads already stuck pending (marks them ready from disk, processes them again, or marks them `error` if the original is gone). It is safe to run again and has a `--dry-run`. **After this is deployed, run it once on dev, then on prod** (RUNBOOK §9). Photos already processed sideways aren't changed: remove and re-add them.
- **#635:** Travel CSV import keeps a note with line breaks (as Excel and Google Sheets export it) as one field of one memory. It used to import the rest of the note as a separate memory. CRLF, escaped quotes (`""`), blank lines and a UTF-8 byte-order mark are handled too. A file with a quote that's never closed is now refused, with the line it opened on, instead of being imported wrongly.
- **#638:** `schema.sql` now has migration `002`'s media columns (`full_url`, `thumb_url`, `media_status` on `posts` and `post_media`), so a database built from it alone matches a real one. A new real-DB test compares `schema.sql` with the migrations column by column, so they can't drift apart again. Nothing changes on dev or prod, where the migration already added them.
- **#627:** The admin Deploy button now deploys the branch chosen in the dropdown, at its latest commit on GitHub. It used to ignore the selection, never pull, and abort whenever the server folder was on another branch. The backend checks the name and that the branch is on GitHub (400, nothing queued, if not) and records it in the audit log. The deploy daemon runs `switch-branch.sh` before `deploy.sh`, as `dev-deploy.ps1` does. If the switch fails, nothing is built and the dashboard shows why. Prod always deploys `main`. Triggers without a branch, and rollbacks, work as before. The backend now runs every git command, including Fetch, as the repo's owner instead of root, so Fetch no longer leaves root-owned files in `.git`. Fetch, the daemon and `switch-branch.sh` stop and print the exact `sudo chown` fix if they find such files. Restart the daemon after this is deployed (`sudo systemctl restart deploy-daemon`). New tests: `test-deploy-daemon.sh` and Vitest suites for branch validation and Fetch.
- **#631:** A crash, OOM kill or power cut during a deploy no longer stops dashboard deploys for good. The deploy daemon used to keep a plain lock file that only a clean exit removed. It now holds an `flock` on it for as long as it runs, and the kernel releases that when the process dies. A second copy of the daemon waits and says so in the journal. It never runs triggers alongside the first. The old `rm ~/.deploy-daemon.lock` workaround is no longer needed.
- **#632:** The deploy dashboard no longer reports success for a deploy that didn't run or wasn't its own. Every request carries a run ID, and the stream follows only the output after that run's marker in the deploy log. A deploy queued while another runs waits its turn and reports its own result. A 15-minute tail timeout is now an error, not "done". The end event carries the run's status, so a failed or rolled-back deploy says so. The daemon writes its refusals to the deploy log with start and `DEPLOY FAILED` banners: a trigger it can't delete, an unsafe branch, a foreign-owned `.git`. A queue folder the backend can't write to returns a plain error, and no `deploy.start` audit row is written. Same for rollbacks. Restart the daemon after this is deployed.
- **#627 / #632 review follow-ups (PR #629):**
  - The deploy daemon now runs from an installed copy in `~/.local/lib/deploy-daemon/`, not from `~/MyPortfolioSite-dev`, which it switches between branches. A reboot can no longer start a feature branch's daemon code, and that daemon also runs prod deploys. New `scripts/deploy/install-deploy-daemon.sh` installs it only from `dev` or `main`, atomically, and logs the commit. A clean prod deploy of `main` refreshes it. **One-time migration:** run the installer, install the new unit and restart the daemon (RUNBOOK §0).
  - A rollback first switches the repo to the deploy branch if it is on another one, so a dev commit is never forced onto a feature branch.
  - A dashboard deploy queued behind another one is no longer timed out while it waits: waiting (30 min) and running (15 min from its start) have separate limits, and the error names the one hit.
  - The run marker can't be lost to a log rotation. `deploy.sh` skips its own rotation when the daemon has already rotated, and the stream also looks in `<log>.1`.
  - On dev, if the branch list can't be loaded, the Deploy page still shows `dev`'s commits and history.
- **#633:** The Deploy page shows **Roll back** buttons only for commits on the branch the environment deploys from (`dev` / `main`), with a note on other branches. The page still opens on the most recently committed branch. After a self-deploy, the page waits up to 15 minutes for the backend to come back, not 60 s. If it gives up, it says "Still deploying — refresh the page…" instead of an error.
- **#608:** `www.andykeys.me` showed a certificate warning, because the certificate named only `andykeys.me`. Three changes:
  - `install-certbot-hooks.sh` now checks the certificate names both, and reissues it with both if not (renewals then keep them).
  - `www` and plain HTTP now redirect to `https://andykeys.me` in one hop, keeping the path. `www` never fully worked anyway: the backend's CORS check and passkeys only accept `andykeys.me`.
  - The prod deploy warns when the certificate misses a name (`[deploy:ssl-cert-names]`); it only checked the expiry date before.

  New tests `test-ssl-cert-names.sh` and `test-certbot-hooks.sh`, and redirect checks in `test-nginx-versions.sh`.

### Removed

- **#550:** The private notes box on the Media page, which saved to one browser only. Notes replaces it. Nothing in it was imported: the owner confirmed none of it was worth keeping.

---

## Release 2026-12-21-2

Second release on 2026-12-21, after release 2026-12-21 (#602).

### Added

- **#548:** Workspace area in the admin console, starting with **Tasks**. Add tasks with a due date, priority, tags and details, tick them off, edit them in place, and filter by status or tag. The dashboard lists overdue and due-today tasks under "Due now" and shows the counts on a new Workspace card. Tags are shared by later Workspace apps and are managed on the Workspace page. New tables `workspace_tasks`, `workspace_tags` and `workspace_item_tags` (migration `004`), and new `/api/workspace` routes, all behind the admin login. Changes appear in the activity log under a Workspace filter. "Today" follows the UK date, not the server's UTC one.
- **#548:** The dev seed script (`scripts/dev/seed-dev-data.sh`) also adds 14 sample Workspace tasks dated from today, then checks each is where it should be.
- **#548:** `dev-deploy.ps1 -Seed $true` (`deploy.sh --seed`) seeds dev once every deploy check has passed; a seeding failure is reported but never rolls back, and prod refuses the option. The seed script now skips posts and travel memories that are already there, instead of adding copies with new slugs. `deploy.sh` now refuses unknown options instead of ignoring them.

### Security

- **Dev seed script printed `JWT_SECRET`:** when `seed-dev-data.sh` couldn't create its login token, its troubleshooting step printed the backend's `JWT_SECRET` to the terminal. It now says only whether it is set.

### Changed

- **#521:** homepage Featured Projects shows TidyAI and Home Assistant Setup Toolkit in place of the VS Code SAS Extension, and the Personal Portfolio Site card links to its GitHub repo. The grid is now at most two cards wide, so the four cards sit 2×2 on desktop.

### Fixed

- **AI Blog missing from the admin menu:** the AI Dev Blog page could only be reached from its dashboard card. It's now in the menu after Travel, and the deploy browser test expects 10 menu items.
- **#612:** styles update after a deploy without a hard refresh. Browsers keep stylesheets for a year, and only script links carried the deploy version, so returning visitors kept the old styles. nginx now adds `?v=<commit>` to stylesheet links too, and the regression run checks it. Also fixes local Docker, where nginx could not start because `docker-compose.local.yml` never set `DEPLOY_VERSION`. New `scripts/tests/test-nginx-versions.sh`.
- **Links unreadable in dark mode:** `reset.css` made every link black unless another rule overrode it, so plain links nearly vanished in dark mode on the homepage, login, post and admin pages. Links now default to a new `--color-link` token, set for each theme. The post "back" links and GitHub links use it too, because the accent blue was faint in light mode.
- **#593:** deploys now really delete `client_errors` rows older than 30 days. An invalid second statement (`SELECT ROW_COUNT()`) undid the delete every time while the log still said `DELETE 11`. A failed clean-up now logs a warning with the database error instead of hiding it, and every deploy shows a `[deploy:client-errors]` line, including quiet dev ones. New `scripts/tests/test-prune-client-errors.sh`.
- **#610:** successful deploys no longer print misleading warnings and errors. Backend tests show their log output only when they fail, the "SSL verification disabled" message appears only when that is true (it was wrong on prod) and is no longer a warning, and "already exists" database notices are hidden. The regression run finds the Docker gateway again, so its rate-limit reset clears every counter it creates; that lookup had failed since the backend image moved to Debian. The schema step now warns, with the database error, when a statement in `schema.sql` fails; it used to report success. `backend/package-lock.json` includes Playwright again, so `npm ci` works.

---

## Release 2026-12-21

Some entries were already on prod before this release: #560, #564, #565, #566 and #567 as hotfixes, and #169, #174 and #245 in release 2026-07-06.

### Security

- **#586:** hardened the Claude Code GitHub Action (`.github/workflows/claude.yml`). The job starts only when the author of the `@claude` comment, review or issue is the owner, a member or a collaborator; before, anyone could start it and the action rejected them only after fetching a write token. The workflow's `GITHUB_TOKEN` is now read-only, because Claude writes with its GitHub App token, and checkout no longer leaves behind a credential that git would use instead of that token. All workflows pin actions to commit SHAs, and Dependabot checks for updates every weekday, skipping releases less than 3 days old. See `docs/SECURITY.md` for when to use `@claude`.
- **#581:** magic-link **send** and **verify** now have separate rate limits: send stays at 5/hour/IP, verify gets 20/hour/IP (`keyType` `email-verify`). They shared one 5/hour budget, so post-deploy regression probes of `/email/verify` (which on prod come from the home connection's IP) plus a few link clicks locked the admin out of requesting a link for up to an hour. Every rate-limit block now logs which limiter fired (`[rateLimit] Blocked — <keyType> …`) without the IP. New `tests/routes/auth-email-rate-limits.test.js`.
- **#566 follow-up:** backend tests no longer reach real external services. Deploy-time Vitest runs inside the deployed container with the real `.env`, so the magic-link email test took the Outlook/Graph path with prod credentials, sent a real email, and failed the prod deploy (which rolled back). A Vitest setup file now removes `OUTLOOK_*`, `SMTP_*` and `ERROR_WEBHOOK_URL` and blocks real `fetch` in tests. Instead, **every successful prod deploy now sends a real test email to `ADMIN_EMAIL`** (`backend/scripts/send-deploy-email.js`, deploy step `send_deploy_test_email`). It is warn-only and runs after regression passes.
- **#565:** prod sends `Strict-Transport-Security: max-age=300` on HTTPS, starting short. Raise it to a year once verified; see `docs/SECURITY.md`. Dev and local never send it, because dev uses a self-signed certificate. The value comes from a per-template nginx `map`, and the regression run asserts the header is present on prod and absent on dev.
- **#566:** magic-link login tokens are found and consumed by a single atomic `UPDATE … WHERE used = FALSE … RETURNING`. Before, a SELECT then a separate UPDATE let two concurrent requests both get a JWT. Verify is now `POST /auth/email/verify` with the token in the body, and `GET` returns 410. Emailed links carry the token in the URL fragment (`/login/#token=…`), so it never reaches nginx access logs. Links sent before this change (`?token=`) still work for their 15-minute lifetime. Regression run checks that the GET route returns 410.
- **#564:** third-party frontend libraries are self-hosted under `resources/vendor/<lib>@<version>/`: Leaflet 1.9.4, marked 9.1.6 (was the floating `@9`), DOMPurify 3.4.7, @simplewebauthn/browser 7.4.0 and exifr 7.1.3. They were loaded from unpkg, jsDelivr and esm.sh. Each file was checked against the npm tarball and the published SRI hashes. CSP `script-src` is now `'self'` only, unpkg is gone from `style-src` and `img-src`, and `base-uri 'self'`, `form-action 'self'` and `object-src 'none'` were added. Versions are pinned in `scripts/vendor/package.json`. Dependabot proposes updates weekly, `.github/workflows/vendor-sync.yml` copies the new files into its PR, and `sync-vendor.mjs --check` fails PRs (and a weekly run on `dev`) on any drift. See `docs/DEPENDENCIES.md`.
- **#564:** security headers (CSP, `X-Frame-Options`, `nosniff`, `Referrer-Policy`, `Permissions-Policy`) were **never actually sent** on pages, JS or assets. Each nginx location set its own `Cache-Control` `add_header`, and that silently drops inherited server-level headers. Every such location in the three templates now re-includes the security-headers snippet, and the regression run asserts the CSP on `/`.
- **#567:** `GET /api/debug/errors` now requires an admin JWT in every environment. It was open whenever `NODE_ENV` wasn't `production`, and `NODE_ENV` was never set, so prod ran as dev. The backend now gets `NODE_ENV` from compose (default `production`; `.env.example` sets `production`, `.env.dev-server.example` sets `development`), and dev-only debug endpoints need an explicit `development`. Client error reports and CSP reports no longer include URL query strings or fragments, `login.js` clears the magic-link token from the address bar on load, and migration `003` strips queries from already-stored error URLs. Regression run checks anonymous `GET /api/debug/errors` → 401.

### Added

- `scripts/ops/server-update.ps1` — install Ubuntu package updates on `ak-home-server` from Windows over SSH: lists pending updates, upgrades, removes unused packages, warns before Docker engine upgrades, reboots if required, and logs to `~/logs/server-update.log`. Runs unattended by default; opt out with `-Yes:$false`, `-Autoremove:$false` or `-Reboot:$false`. `-DryRun` lists only.
- `scripts/ops/migration-restore.sh` — Phase 3/4 completion script for the 1 TB SSD migration (#529): extends the root LV to use the full disk, installs Docker CE/UFW/Dropbear/Glances/ddclient, restores crontabs, rsyncs SSL certs and Docker volumes from the old disk, and starts both Compose stacks. Idempotent — safe to re-run.
- Lightweight SQL migration runner (`backend/db/migrate.js`) — tracks applied migrations in `schema_migrations` table, applies numbered files from `backend/db/migrations/` on startup; no new npm packages (#169)
- CSV bulk import for travel memories — `POST /travel/import` (auth-gated, 1 MB cap, per-row error tracking) with admin UI in the Travel page (#245)
- Travel CSV bulk-import now accepts photos alongside the CSV: `extract_geo_loc.py`'s export stage adds a `photos` column, and the admin panel's Bulk import UI gains a folder picker to attach them to each newly-created memory in one step (#511)
- Image & video optimisation pipeline (#174): new uploaded images are automatically resized (≤2400px) and converted to WebP (quality 85) with a 400px square thumbnail generated alongside; video uploads (MP4, WebM, QuickTime) get a JPEG thumbnail extracted from the first frame via ffmpeg. Processing runs as a background pg-boss job — upload responses are immediate regardless of file size. File size limit raised from 20 MB to 1 GB to support DJI Osmo 4K footage. Three new DB columns (`full_url`, `thumb_url`, `media_status`) on `posts` and `post_media` tables; existing entries unaffected (columns nullable, frontend falls back to `media_url`). Admin travel section shows a processing queue panel with per-job status, age, and a Retry button for failed jobs. Public travel page uses `thumb_url` for cards/timeline and `full_url` for lightbox, falling back to `media_url`.
- Bulk photo/video upload for travel memories — new `POST /api/travel/:id/photos/bulk` endpoint accepts up to 20 files per request, applies the same MIME and size validation as single-file upload, inserts rows into `post_media`, enqueues background processing jobs, and updates the primary `media_url` if not already set. Admin travel editor gains a **Bulk upload photos / videos** section (visible only when editing a saved memory) that refreshes the media list and job queue after each batch. No schema changes; no effect on single-file upload or CSV import flows (#511).

### Changed

- **AI instructions aligned:** `docs/AI.md` now matches `CLAUDE.md` and the code: one-branch-at-a-time applies to security work only, backend logging uses the shared Pino logger, and prod deploys use `docker-compose.yml`. Commit footers name the model that did the work instead of a fixed `Claude Sonnet 4.6`, in `CLAUDE.md`, `README.md`, `docs/AI.md` and the PR template.
- Dead-code cleanup from the #522 code review (part of #522): removed the unused `resources/js/admin/travel/` directory (superseded by `resources/js/admin/travel.js`), the retired `SetupSchema` validator and its tests, the unused `body-parser` and `nodemon` dependencies, and dead code in `resources/js/config.js` (`isDev`, commented-out block, deprecated `API` alias). Merged `backend/utils/auditLog.js` into `backend/utils/audit.js` (both `logAudit` and `pruneAuditLog` now live in one module). Renamed `healthRouter` → `healthHandler` and dropped its unused query result binding. Simplified `buildPostCard` to blog-only (travel cards use `buildPublicTravelCard`); `travel-post.js` now uses the shared `formatVisitDate`. `login.js` no longer reads a non-existent `message` field from the magic-link response. Fixed docs drift: CLAUDE.md no longer claims jQuery is in use (removed in #389) and seed blog content now correctly says the admin JWT lives in `localStorage`.

### Fixed

- **#597:** `db-restore.sh` no longer reports success after a failed restore. It dropped the live database first, ignored damaged backups and SQL errors, and then printed "Restore complete". It now checks the backup, loads it into a temporary database while the site stays up, and swaps it in only if everything loaded. The previous database is kept under a new name. It also lists backups from the right folder, accepts relative paths, and can target dev with `REPO_DIR`. New `scripts/tests/test-restore.sh` runs it against real PostgreSQL in CI.
- **#592:** the nightly backup now includes uploaded media. It archived the repo's empty `uploads/` folder instead of the Docker volume, and still said "Backup complete". `db-backup.sh` now archives `/app/uploads` from inside the backend container. It also checks both the database dump and the uploads archive before saving them: a failed `pg_dump` used to leave a 20-byte file reported as success. Failures log `[db-backup] ERROR`, exit 1, keep whichever part worked, and skip deleting old backups. Rotation always keeps the latest three dumps and the latest three uploads archives, whatever their age: after the server was off from July to December 2026, the first backup deleted every older one. `offsite-sync.sh` (not configured yet) ships the uploads archives and uses `rclone copy` with 30-day pruning instead of `rclone sync`, which would have deleted offsite copies once they rotated out locally. New `scripts/tests/test-backup.sh` runs in the deploy-scripts workflow. See `docs/BACKUP.md`.
- **#590:** full documentation audit against the code and the live server. Highlights: commands no longer use compose files deleted in #316; `BACKUP.md` says uploaded media is not in the nightly backup (#592) and gives a tested manual backup and restore; the checklist no longer recommends `server-setup.sh --check-only`, which never existed and would have started the real setup; auth docs match the code (1-hour sessions, passkey routes, no cookie auth, rate limits); `DATABASE.md` covers every table; dev setup uses a hostname over HTTPS, not an IP over HTTP; `RUNBOOK.md` has a real manual rollback recipe. Historical docs are marked as such, and `BACKEND_TROUBLESHOOTING.md` (PR #118) moved to `docs/archive/`.
- **#584:** deploys that rolled back are no longer reported as FAILED or missing from history. The deploy-history parser recognised only `DEPLOY COMPLETE` / `DEPLOY FAILED`, so rolled-back runs (and dry runs) were dropped. It now matches the banner text and reports `rolled_back` / `dry_run`, shown as ↩️ / 🧪 in the admin console. When a check failed and the rollback succeeded, the EXIT trap printed `DEPLOY FAILED`. So did a successful manual `--rollback <sha>`. Both now print `ROLLED BACK <from> → <to>` through a shared `print_rolled_back_verdict`, and exit codes are unchanged.
- **#559:** deploy and ops logs on the server are now rotated. They grew forever (`dev-deploy.log` reached 4.8 MB), and deploy history read the whole file on every request. New `scripts/ops/rotate-log.sh` rotates above 5 MB and keeps 5 old copies (`.1` plain, older ones gzipped). Deploy logs rotate at the start of each deploy (`deploy.sh` and the `.ps1` wrappers) and never mid-run. Ops logs (monitor, server-update, backup, offsite) rotate from a daily 03:17 cron (`rotate-ops-logs.sh --install-cron`, also installed by `server-setup.sh`). The admin console's live deploy stream (`tailLogFile`) now follows a rotated or truncated log instead of hanging. Deploy history reads only the last 2 MB of the log, plus `.1` after a rotation. New `test-log-rotate.sh` (in the deploy-scripts workflow) and `tests/utils/deployLogRotation.test.js`.
- **#579:** a deploy that failed after its health check (Vitest, browser checks, regression) "rolled back" to the same commit that had just failed. The last-good state was saved as soon as health passed, and the pre-deploy commit was never recorded. Now `mark_deploy_good` saves last-good only at the end of a fully passing deploy, `switch-branch.sh` records the previously deployed commit in `.git/pre-deploy-sha` for the previous-commit fallback, and `_do_rollback` skips any target equal to the failing commit. If nothing differs it reports `status=no-rollback-available` and the deploy is FAILED, not "ROLLED BACK". The report shows `ROLLED BACK <failed> → <target>`. `_restore_last_good_state` now parses the state file rather than sourcing it, which overwrote the global `BRANCH`. New `scripts/tests/test-deploy-rollback.sh` runs in a new `deploy-scripts.yml` workflow. See `docs/RUNBOOK.md` → Rolling Back a Bad Deploy.
- **#556:** passkey routes migrated to the `@simplewebauthn/server` v13 API. A grouped Dependabot bump had moved the library 7 → 13 while `auth.js` still used v7 field names, so registering a new passkey failed and login passed the wrong argument shape. The stored format is unchanged, so existing passkeys keep working. New `tests/routes/auth-passkey-v13.test.js`. `.github/dependabot.yml` now gives major bumps their own PR. Also checked the `nodemailer` 8→10 upgrade: no code changes needed.
- **Security (#560):** nginx no longer serves non-public repo files. The container mounted the whole repo as its web root with no deny rules, so `/.env`, `/.git/` and source were reachable over HTTPS. It now mounts only `index.html` and the public page directories, keeps fail-closed deny rules as a backstop (`/api/` is now `^~`), and the post-deploy regression run asserts internal paths return 404. All prod secrets were rotated. Incident logged in `docs/INCIDENTS.md`; secret rotation procedure added to `docs/RUNBOOK.md` §8.
- Prod TLS cert auto-renewal (#554): renewal had never worked on `ak-home-server` and the cert expired 2026-08-05. New `scripts/infra/install-certbot-hooks.sh` installs certbot (snap, with its systemd renewal timer) and pre/post hooks that stop/start the prod nginx container so the standalone authenticator can bind port 80; `server-setup.sh` and `migration-restore.sh` now call it. Prod deploys run a new warn-only `check_ssl_cert_health` (served-cert days left, timer, hooks). Incident logged in `docs/INCIDENTS.md`.
- Deploy scripts (`dev-deploy.ps1`, `prod-deploy.ps1`) no longer silently deploy the wrong branch when `switch-branch.sh` fails — the deploy now aborts and logs the failure to the server-side deploy log; `deploy.sh` independently verifies the checked-out branch before building (#542)
- `scripts/ops/migration-restore.sh` (#529) — Ollama container existence check used `docker inspect ollama`, which matches any Docker object by that name (including the `ollama` volume left over from an earlier attempt), so it silently skipped starting the container when only the volume existed. Now checks `docker inspect --type container ollama`; the CPU-only fallback also removes any stale container left behind by a failed `--gpus all` attempt before retrying.

### Removed

- `scripts/backup/certbot-renew.sh` and its cron entry — superseded by the certbot snap timer + renewal hooks (#554). It could never have worked unattended: it calls `sudo certbot` from cron, where sudo can't prompt.

---

## Release 2026-06-15

### Added

- Audit log table, activity dashboard in admin stats, full-text search route, CV version history, dev seed script, compose file deduplication (#464)
- Embedded search input on public blog and travel listing pages (#469)
- Upload button to trigger GPS extraction on mobile (#466)
- Audit log UI improvements — status badges, scrollable feed, colour-coded event types (#468)
- Location field normalised to "City, Country" on geocode (#248)
- `docs/TECH_DEBT.md` — full codebase tech debt audit (#379)

### Fixed

- `ERR_ERL_INVALID_HITS` suppressed in test output (#465)
- Error alert cooldown persisted in DB across container restarts — was reset on every container cycle, allowing repeated alert storms (#371)
- CV download filename aligned to `Andy_Keys_CV.pdf` (#426)
- `isAdminSession()` removed from `config.js` (#424)
- Backup schedule check tightened to prevent false positives (#447)
- `JWT_EXPIRY` env var now wired through in `auth.js` — was ignored, causing tokens to use the hardcoded default (#425)
- Contact form now sends to `ADMIN_EMAIL` with structured delivery logging (#420)
- `docker.sock` privilege escalation risk documented (#450)
- Daily backup cron documented in `docs/BACKUP.md`; stale references corrected (#185)

### Security

- nginx `X-Forwarded-For` header stripped at proxy boundary to prevent IP spoofing; search query length capped at 200 chars (#475)
- Hand-rolled HTML sanitizer replaced with DOMPurify — eliminates entire class of XSS bypass risk (#427)
- Rate limit counters isolated per endpoint via `key_type` column — prevents one endpoint's burst from consuming another's quota (#445)
- `next(err)` used in all DB-error catch blocks; rate limiting added to posts, travel, and account routes (#453)
- Authenticated sessions exempted from rate limiting (#418)

### Changed

- `admin/travel.js` split into focused sub-modules (#438)
- `dc()` wrapper added; 37 raw `docker compose` invocations in deploy scripts replaced (#455)
- `UPLOADS_DIR`, `wrapMulter`, `findUniqueSlug` extracted as shared backend utilities (#429)
- `recordVisit()` extracted with admin-session guard (#432)
- Lightbox extracted to `utils/lightbox.js` — shared across blog and travel pages (#430)
- `createMessenger` factory extracted for admin modules (#431)
- Batch refactors: #433, #434, #150, #376, #111, #158
- Deprecated deploy files deleted; rollback hardened; `server-setup.sh` improved (#435)

---

## Release 2026-05-25

### Added

- Frontend error logger (#333, #336): `error-logger.js` captures uncaught JS errors, resource-load failures, unhandled promise rejections, CSP violations, and explicit `console.error`/`console.warn` calls. Reports delivered to `POST /api/debug/errors`, persisted to `client_errors` table, and surfaced in the admin stats panel. Resilient delivery: failed sends buffered in `localStorage` and flushed on next page load (#334). Request-ID correlation (#336) groups all errors from the same page view and links frontend reports to the exact backend log line via `X-Request-Id`.
- Error alert emails (#333): admin receives an email when 20+ frontend errors arrive within a 15-minute window (configurable via `ERROR_ALERT_THRESHOLD` / `ERROR_ALERT_WINDOW_MS`). In-memory cooldown prevents repeated emails during sustained storms. Top error types/messages included in the alert body.
- Backend startup env validation (#357): `backend/utils/validateEnv.js` asserts every required env var (`PORT`, `DB_*`, `JWT_SECRET`, `WEBAUTHN_*`, `FRONTEND_URL`, `SITE_HOST`, `ADMIN_EMAIL`) is present and non-empty at startup via `validateEnvOrExit()`. A var defined in `.env` but not bridged into the compose `environment:` block resolves to empty in the container — the backend logs each missing var and exits 1, so the deploy rolls back instead of serving traffic with broken config.
- CSP maintenance is now a standing dev-cycle rule (#339): adding or moving any external resource (script/style/font/image source, inline script, or a `fetch` to a new origin) must update `scripts/config/nginx-security-headers.conf` in the same PR. Documented in `docs/AI.md`, `CLAUDE.md`, and a new PR-template checklist item.
- Automated browser CSP violation scan on every deploy (#341): `test-csp-violations.js` loads all served pages in Puppeteer and flags any `securitypolicyviolation` event. Warn-only; machine-parseable `[csp-violations]` summary line in the deploy report.
- Authenticated admin E2E CSP scan on every deploy (#342): `test-admin-e2e-csp.js` mints a JWT, loads `/admin/`, and drives Nominatim geocode interactions. Any CSP violation during authenticated flows fails the check.
- Dev hostname redirect (#358): `dev.andykeys.me:443` redirects to `:3001` via a prod-nginx `server` block — eliminates the port-confusion support burden.
- Vitest test coverage for upload, cv, and debug routes (#335): auth gating, MIME filtering, size limits, private-info scan warnings, error ingestion/persistence, pagination, and sanitisation. `posts` tests extended with happy-path INSERT (201), PUT 404, and DELETE flows. Bug fix: `cv.js` `MulterError` now correctly returns 400 (was 500) via callback pattern.

### Fixed

- Browser-extension errors filtered from error-logger (#356): uncaught errors and resource-load failures originating from `chrome-extension://`, `moz-extension://`, or `safari-extension://` URLs are discarded before reaching `/api/debug/errors`. Deploy-time Puppeteer tests now intercept and mock `POST /api/debug/errors` to prevent headless-Chromium noise (`Couldn't load fs/zlib`) from writing to `client_errors` and triggering false alert emails.
- CORS smoke check added to regression suite (#357): `GET /api/health` with `Origin: https://<SITE_HOST>` (port omitted, as browsers send it) must succeed — catches the case where `SITE_HOST` is missing in the container and every site-origin request returns 500.
- CSP violations handler made `async` (#360): `POST /api/debug/csp-violations` handler is now correctly `async` for CodeQL rate-limit pattern recognition.
- Relative media URLs in travel cards (#266, #267): `buildPublicTravelCard` and `buildPostCard` now normalise any bare relative `media_url` from the API by prepending `/`, preventing a 404 for `/travel/resources/img/...` (resolved relative to the page path) that was captured by error-logger on every travel page load.
- Deploy script exits with a clear error if run as sudo (#351): prevents file ownership corruption in the repo directory.
- Backup bootstrap on deploy (#352): deploy now creates the backup directory, installs the cron job, and takes an initial DB dump if none exists — ensures the backup schedule is active immediately after a fresh provision.

### Security

- CSP `report-to` added alongside deprecated `report-uri` (#337): `Reporting-Endpoints` header names `/api/debug/csp-violations`; both directives present during transition.
- Debug endpoint rate limiting migrated to DB-backed `createRateLimiter` (#337): limits survive container restarts and are consistent with auth/contact limiters.
- `qs` dependency bumped (#321): resolves upstream prototype-pollution advisory.

### Changed

- Deploy test-suite reporting normalised (#366): all five test phases (`vitest`, `error-logger`, `error-logger-contracts`, `csp-violations`, `regression`) now emit consistent `suite= tests= passed= failed=` counts in the deploy report. Backend Vitest counts read from the json reporter (immune to text-summary format drift). Deploy-time Puppeteer tests use `setRequestInterception` to mock `POST /api/debug/errors` so test sessions never write to `client_errors`. DEPLOY COMPLETE banner moved to after the report box.
- Unified bash deploy scripts (#300): `dev-deploy.sh` and `prod-deploy.sh` replaced by a single `deploy.sh --env dev|prod`.
- Project structure reorg (#307): HTML pages moved into feature subfolders (`blog/`, `travel/`, `admin/`, `login/`, `setup/`) giving clean URLs. `resources/java/` renamed to `resources/js/`. All internal links and the magic link email URL updated.

---

## Release 2026-05-26

### Added

- Admin CRUD E2E test suite (#175): `test-admin-e2e.js` runs full authenticated Puppeteer CRUD flows (blog create/delete, travel create/delete, deploy panel smoke) on every deploy. Hard-fail on assertion error (triggers rollback); warn-only if Puppeteer fails to launch. Test records prefixed `[E2E]` are cleaned up at start and end of each run.

### Changed

- Admin JS modularised (#175): 1,173-line `admin.js` monolith split into eight focused modules under `resources/js/admin/` (`posts.js`, `travel.js`, `deploy.js`, `cv.js`, `auth.js`, `passkeys.js`, `stats.js`, `notes.js`). `admin.js` is now a thin entry point that imports and initialises each module.
- jQuery removed from admin panel (#176): all admin JS migrated to vanilla DOM APIs and `fetch`. No behaviour change.
- Travel date field unified (#132): `visit_date`/`visitDate` alias removed from `TRAVEL_COLS`; field is now consistently `post_date` throughout the stack (backend routes, middleware schemas, frontend JS, utils, tests).

---

## Release 2026-05-25

### Added

- Frontend error logger (#333, #336): `error-logger.js` captures uncaught JS errors, resource-load failures, unhandled promise rejections, CSP violations, and explicit `console.error`/`console.warn` calls. Reports delivered to `POST /api/debug/errors`, persisted to `client_errors` table, and surfaced in the admin stats panel. Resilient delivery: failed sends buffered in `localStorage` and flushed on next page load (#334). Request-ID correlation (#336) groups all errors from the same page view and links frontend reports to the exact backend log line via `X-Request-Id`.
- Error alert emails (#333): admin receives an email when 20+ frontend errors arrive within a 15-minute window (configurable via `ERROR_ALERT_THRESHOLD` / `ERROR_ALERT_WINDOW_MS`). In-memory cooldown prevents repeated emails during sustained storms. Top error types/messages included in the alert body.
- Backend startup env validation (#357): `backend/utils/validateEnv.js` asserts every required env var (`PORT`, `DB_*`, `JWT_SECRET`, `WEBAUTHN_*`, `FRONTEND_URL`, `SITE_HOST`, `ADMIN_EMAIL`) is present and non-empty at startup via `validateEnvOrExit()`. A var defined in `.env` but not bridged into the compose `environment:` block resolves to empty in the container — the backend logs each missing var and exits 1, so the deploy rolls back instead of serving traffic with broken config.
- CSP maintenance is now a standing dev-cycle rule (#339): adding or moving any external resource (script/style/font/image source, inline script, or a `fetch` to a new origin) must update `scripts/config/nginx-security-headers.conf` in the same PR. Documented in `docs/AI.md`, `CLAUDE.md`, and a new PR-template checklist item.
- Automated browser CSP violation scan on every deploy (#341): `test-csp-violations.js` loads all served pages in Puppeteer and flags any `securitypolicyviolation` event. Warn-only; machine-parseable `[csp-violations]` summary line in the deploy report.
- Authenticated admin E2E CSP scan on every deploy (#342): `test-admin-e2e-csp.js` mints a JWT, loads `/admin/`, and drives Nominatim geocode interactions. Any CSP violation during authenticated flows fails the check.
- Dev hostname redirect (#358): `dev.andykeys.me:443` redirects to `:3001` via a prod-nginx `server` block — eliminates the port-confusion support burden.
- Vitest test coverage for upload, cv, and debug routes (#335): auth gating, MIME filtering, size limits, private-info scan warnings, error ingestion/persistence, pagination, and sanitisation. `posts` tests extended with happy-path INSERT (201), PUT 404, and DELETE flows. Bug fix: `cv.js` `MulterError` now correctly returns 400 (was 500) via callback pattern.

### Fixed

- Browser-extension errors filtered from error-logger (#356): uncaught errors and resource-load failures originating from `chrome-extension://`, `moz-extension://`, or `safari-extension://` URLs are discarded before reaching `/api/debug/errors`. Deploy-time Puppeteer tests now intercept and mock `POST /api/debug/errors` to prevent headless-Chromium noise (`Couldn't load fs/zlib`) from writing to `client_errors` and triggering false alert emails.
- CORS smoke check added to regression suite (#357): `GET /api/health` with `Origin: https://<SITE_HOST>` (port omitted, as browsers send it) must succeed — catches the case where `SITE_HOST` is missing in the container and every site-origin request returns 500.
- CSP violations handler made `async` (#360): `POST /api/debug/csp-violations` handler is now correctly `async` for CodeQL rate-limit pattern recognition.
- Relative media URLs in travel cards (#266, #267): `buildPublicTravelCard` and `buildPostCard` now normalise any bare relative `media_url` from the API by prepending `/`, preventing a 404 for `/travel/resources/img/...` (resolved relative to the page path) that was captured by error-logger on every travel page load.
- Deploy script exits with a clear error if run as sudo (#351): prevents file ownership corruption in the repo directory.
- Backup bootstrap on deploy (#352): deploy now creates the backup directory, installs the cron job, and takes an initial DB dump if none exists — ensures the backup schedule is active immediately after a fresh provision.

### Security

- CSP `report-to` added alongside deprecated `report-uri` (#337): `Reporting-Endpoints` header names `/api/debug/csp-violations`; both directives present during transition.
- Debug endpoint rate limiting migrated to DB-backed `createRateLimiter` (#337): limits survive container restarts and are consistent with auth/contact limiters.
- `qs` dependency bumped (#321): resolves upstream prototype-pollution advisory.

### Changed

- Deploy test-suite reporting normalised (#366): all five test phases (`vitest`, `error-logger`, `error-logger-contracts`, `csp-violations`, `regression`) now emit consistent `suite= tests= passed= failed=` counts in the deploy report. Backend Vitest counts read from the json reporter (immune to text-summary format drift). Deploy-time Puppeteer tests use `setRequestInterception` to mock `POST /api/debug/errors` so test sessions never write to `client_errors`. DEPLOY COMPLETE banner moved to after the report box.
- Unified bash deploy scripts (#300): `dev-deploy.sh` and `prod-deploy.sh` replaced by a single `deploy.sh --env dev|prod`.
- Project structure reorg (#307): HTML pages moved into feature subfolders (`blog/`, `travel/`, `admin/`, `login/`, `setup/`) giving clean URLs. `resources/java/` renamed to `resources/js/`. All internal links and the magic link email URL updated.

---

## Release 2026-05-18

### Added

- Deployment hardening (#263 A+B+C, #270): `check_disk_space`, `prompt_missing_vars`, `auto_detect_lan_ip`, `log_deploy_summary`, and `run_deploy_tests` (Vitest in the live container post-health-check; failure triggers rollback). Non-blocking backend startup preflight (DB + Outlook OAuth2) in `server.js` — warns, never crashes
- `scripts/tests/test-regression.sh` — server-side bash regression smoke suite, run as the final step of every deploy; JWT generated from the running container so it matches the server's `JWT_SECRET`. Covers public baseline, auth gating (deploy/upload/posts/travel must 401 without a token), and (dev only) rate-limit enforcement
- Machine-readable deploy output (#276): `[deploy:<phase>]` checkpoint lines at every decision point plus a final AI-readable deploy-report box aggregating the current run's checkpoints; `-Quiet` mode suppresses verbose noise while keeping checkpoints, warnings, errors, and the report
- Dev-only rate-limit reset before/after the regression run (via the backend container's own pool), so repeated deploys within the rate-limit window don't false-fail contact checks; prod deliberately excluded
- Outlook OAuth2 email via Microsoft Graph API (`/v1.0/me/sendMail`); `scripts/generate-outlook-refresh-token.js` captures a long-lived refresh token (delegated `Mail.Send`, personal-account `/consumers/` endpoint) (#241)
- Rate limiting on auth endpoints: `/auth/email/send` (5/hr/IP), passkey register/login (10/hr/IP) (#237)
- Magic-link recipient gate: tokens only sent to `ADMIN_EMAIL`; other addresses get the same success response with no email (anti-enumeration) (#241)
- `OUTLOOK_*` env vars wired through all three compose files and documented in every `.env*.example`
- `docs/TERMINOLOGY.md` — canonical names for host, hostnames, environments, services, and branches; wired into the onboarding doc lists
- Structured backend logging via `pino` + `pino-http` (#153): severity levels, per-request HTTP log line (method/path/status/latency), `LOG_LEVEL` env var (default `info`), and centralised secret redaction (auth headers, tokens, passwords, refresh tokens). Shared logger at `backend/utils/logger.js`
- Docker `json-file` log rotation on all services in all three compose files: `10m / 3 files` (local dev), `20m / 5 files` (prod + dev-server) — prevents unbounded disk growth from structured log output
- Server-side admin guard on `POST /auth/setup` (#274): registration now requires `ADMIN_EMAIL` to be configured and the submitted email to match; wrong-email and not-configured both fail with a generic 403 to avoid enumeration. Registration remains a one-time operation and still refuses if any user already exists; covered by unit tests in `backend/tests/routes/auth.test.js`
- `/health` endpoint made internal-only (#279): nginx no longer proxies the path; reachable only on the backend's direct port (localhost-bound in all compose files). Deploy health checks updated to use the direct port; `/api/health` alias removed

### Security

- `POST /auth/setup` now enforces `ADMIN_EMAIL` server-side — wrong email and unconfigured server both return a generic 403; guard runs before any DB access (#274)
- `/health` removed from public nginx routing — version, uptime, and DB status no longer exposed to the internet (#279)

### Changed

- Regression tests moved server-side: `scripts/tests/Test-Regression.ps1` replaced by `test-regression.sh`; `dev-deploy.ps1` / `prod-deploy.ps1` stripped to thin SSH wrappers. Deploy scripts reach the running site via curl `--resolve` (server can't route to its own public DNS name); regression failure now always prints the report and exits non-zero rather than aborting silently
- GitHub Actions CI disabled (`workflow_dispatch` only) — tests run in the deployed container instead (#270)
- `docs/TESTING.md`, `docs/AI.md`, `CLAUDE.md` — updated for deploy-time Vitest + regression, `-SkipRegression`/`-Quiet`, the report box, and `test-regression.sh` replacing `Test-Regression.ps1`
- Email transport: SMTP basic auth → Outlook OAuth2 (Graph API). Microsoft disabled SMTP basic auth; `nodemailer` SMTP retained only as a fallback for non-Outlook providers
- Documentation: replaced stale "Raspberry Pi" / `portfolio-server` host references with the canonical "Ubuntu Server (`ak-home-server`)" across README, CLAUDE.md, ROADMAP, PROJECT_ASSESSMENT, AI.md, and deploy/monitor script comments (#171)
- `.env*.example`: OAuth2 promoted to the primary email method, SMTP demoted to documented fallback
- `PROJECT_ASSESSMENT.md`: post-migration reassessment — corrected stale PM2/performance statements and removed the resolved SSH-from-Windows pain point
- Working instructions (`docs/AI.md`, `CLAUDE.md`): after opening a PR, recommend a ready-to-copy squash commit message for the owner to apply on merge
- Backend: all runtime `console.*` calls replaced with the structured logger (routes, middleware, utils, server/app entry); test/CLI scripts left as-is (#153)

### Removed

- `docker/.env.example` — duplicate of root `.env.example`; README updated to reference the canonical file

---

## Release 2026-05-07

### Added

- `/api/health` endpoint for deploy verification and uptime monitoring (#163)
- Security headers to Nginx reverse proxy configuration (X-Frame-Options, X-Content-Type-Options, Referrer-Policy, Permissions-Policy)
- `docs/INFRASTRUCTURE.md` — comprehensive server layout, service architecture, operational procedures, troubleshooting guide (#167)
- `docs/ARCHITECTURE.md` — system design diagrams, request flow examples, data flow walkthrough (#168)
- `docker-compose.prod.yml` — standalone production Docker Compose file with SSL support, no source code mounts (#165)
- `scripts/deploy/server-setup.sh` — one-shot Ubuntu Server initial setup script (Docker, SSH hardening, SSL, crons) (#171)
- `scripts/backup/db-backup.sh` — daily PostgreSQL backup with 7-day local rotation (#164)
- `scripts/backup/db-restore.sh` — restore from any backup file (#164)
- `scripts/backup/offsite-sync.sh` — rclone sync to Backblaze B2 for offsite backup (#172)
- `scripts/backup/certbot-renew.sh` — SSL certificate renewal with nginx container management (#172)
- `.env.example` — root-level production environment template for Docker Compose (#171)
- Dropbear SSH in initramfs for remote disk decryption on server reboot (#171)

### Fixed

- Nginx template path bug in `docker-compose.yml` (was `scripts/nginx-*.conf.template`, now `scripts/config/nginx-*.conf.template`) (#152 merged)
- SSH deploy target hostname changed from `portfolio-server` to `ak-home-server` (#179)

### Changed

- Production architecture: from PM2 on host to Docker Compose containerized services (#165)
- Nginx now reverse-proxies from Docker instead of system service (#165)
- PostgreSQL now containerized with persistent volumes (#165)
- Deploy script (`prod-deploy.sh`) rewritten for Docker Compose instead of PM2 (#179)
- `.env` now loaded by Docker Compose at repo root instead of per-service (#171)

### Removed

- `test-results/` directory from version control; added to `.gitignore` (#170)

---

## Release 2026-05-06

### Fixed

- Admin page completely non-functional — `initDeploySection()` declared twice in `admin.js` causing a `SyntaxError` that prevented the entire file from parsing (#144)
- Root cause: bad merge conflict resolution in `release/2026-05-05-2` kept both the old and new versions of the function; `type="module"` strict mode made this fatal in browsers

---

## Release 2026-05-05-2

### Added

- Git fetch button in deployment panel — retrieves latest commits from remote before deploying (#129)
- `POST /api/deploy/fetch` endpoint with SSE streaming output (#129)
- Contact form dev stub — returns success in local dev when SMTP not configured; returns 503 in production with no SMTP (#100)
- Seed-DevData.ps1 — development database seeding script with realistic test data
- docs/DEPENDENCIES.md — architectural guidance for adding, updating and removing packages
- Test-Regression.ps1 — baseline regression test script extracted from per-PR test harnesses (#130)
- All root-level docs consolidated under `docs/` (#130)

### Fixed

- Deploy script uses `git reset --hard` instead of `git pull` to prevent local change conflicts (#123)
- Blog and travel admin clear buttons now show confirmation prompt before resetting (#94)
- Date slicing — travel and blog edit forms now correctly populate date fields (#93, #95)
- Visit counters missing on stats panel (#108)
- `$Host` reserved variable error in `prod-deploy.ps1` — renamed to `$Hostname`

### Changed

- Scripts reorganised into logical subdirectories: `deploy/`, `dev/`, `infra/`, `monitoring/`, `config/`, `tests/`
- All cross-references in docs updated to new `docs/` paths (#130)
- PR template updated with smoke test and documentation checklist (#130)

---

## Release 2026-05-05

### Added

- Admin deployment panel with live status, deploy history, and rollback capability (#98, #117)
- `POST /api/deploy/` — SSE-streaming deploy endpoint
- `POST /api/deploy/rollback` — rollback to a previous commit
- `GET /api/deploy/status` — current HEAD vs remote comparison
- `GET /api/deploy/history` — deploy log and recent commits
- `backend/utils/shell.js` — shared spawn utilities for streaming child processes

### Fixed

- Unhandled `spawn` error (`ENOENT`) when git not available in dev — backend no longer crashes (#118)
- Deploy endpoints gracefully degrade when git unavailable rather than returning 500

---

## [Unreleased] — on `dev`, not yet in production

### Changed

- Extracted hard-coded values into env vars/named constants: `GITHUB_REPO` (backend + scheduler), `ANTHROPIC_MODEL` and `AI_GENERATE_TIMEOUT_MS` for AI generation, `CV_PUBLIC_FILENAME`, and rate-limit windows/limits for deploy/debug/stats/search/audit routes. WebAuthn challenge and magic-link TTL SQL now bind the interval as a query parameter instead of string-interpolating it. Consolidated dev-environment detection (hostname + port) into a single `isDev` export in `config.js` (#522)
- Deduplicated ~15 near-identical rate-limiter config blocks into a shared `rateLimiterOptions()` options builder in `backend/middleware/rateLimiter.js` (posts, travel, ai-blog, auth ×3, cv, upload, contact, stats, search, audit, debug, deploy ×2). Preserves the inline `rateLimit(rateLimiterOptions({...}))` call shape at every site so CodeQL's `js/missing-rate-limiting` detector still traces each route correctly (#522)
- `TRAVEL_COLS`/`TRAVEL_COLS_PUBLIC` in `backend/routes/travel.js` are now generated from a single `travelCols({ publicCoords })` template function instead of two duplicated 20-line SQL fragments (#522)

### Fixed

- Admin publish/unpublish toggle could silently erase the post body — backend UPDATE now `COALESCE`s `body_markdown` instead of overwriting with an empty string on a partial PUT (#522)
- `PUT /travel/:id` left an open transaction on the pool when returning 404 — now rolls back before returning (#522)
- `WEBAUTHN_RP_NAME` is now validated at startup like the other WebAuthn env vars (#522)
- CV version pruning could delete the version just made current if it wasn't among the 5 newest uploads — now excludes the current version (#522)
- `POST /stats/visit` had no rate limiter, the only unauthenticated write endpoint without one (#522)
- Contact form's dev-fallback log no longer writes raw name/email/message — uses redaction like the rest of the app (#522)
- `errorHandler` now forwards post-headers-sent errors to `next(err)` instead of silently swallowing them (#522)
- Travel media-delete endpoint now runs its two queries in a transaction and writes an audit log entry, matching every other travel mutation (#522)
- AI Blog page visits were never recorded — `ai-blog` was missing from the stats route's page whitelist (#522)
- Admin deploy branch selector could show a stale branch list right after a successful fetch — cache is now cleared on `/fetch` (#522)
- Media upload retry no longer silently burns retries against a deleted original file — returns 404 with a clear message instead (#522)
- Delete button size/shape inconsistency — add `.btn-danger` variant to button system; `.travel-delete-btn` now composes from it, removing `!important` overrides (#137)

### Added

- Travel post detail page (`travel-post.html`) with media gallery, Leaflet map, and lightbox (#78)
- Public `GET /api/travel/:id` route for individual travel memories (#78)
- Visit counter — tracks page visits per route, displayed in footer (#14)
- CV download button in About section (#4)
- Travel timeline view on `travel.html` (#25)
- EXIF GPS geocoding — reads GPS coords from uploaded photos and reverse-geocodes to a location name (#26)
- Multi-media support for travel posts — multiple photos/videos per memory, ordered gallery (#30)
- DB-backed rate limiting for contact form (#79)
- Database indexes on hot query columns (`post_type`, `published_at`, `post_date`, `post_type + published_at + post_date`) (#79)
- Shared backend utilities: `backend/utils/html.js` (escapeHtml), `backend/utils/slugify.js` (#79)
- Shared frontend utilities: `resources/java/utils/html.js`, `utils/date.js`, `utils/dom.js` (#79)
- Input validation middleware `backend/middleware/validate.js` (#79)
- Centralised error handler `backend/middleware/errorHandler.js` (#79)
- `stats` route `GET /api/stats` for admin page visit counts (#79)
- ES module migration for all frontend JavaScript (#79)
- Local Nginx dev template without SSL (`scripts/nginx-local.conf.template`) (#77)
- docs/AI.md — AI pair programmer instructions and workflow (#90)
- docs/STYLE_GUIDE.md — coding style and naming conventions
- docs/DATABASE.md — schema reference (this release)
- docs/SECURITY.md — auth model and threat model (this release)
- GitHub issue and PR templates (this release)
- All root-level docs consolidated under `docs/` — `AI.md`, `CHANGELOG.md`, `DATABASE.md`, `SECURITY.md`, `STYLE_GUIDE.md` moved from repo root (#130)
- `docs/DEPENDENCIES.md` added to AI onboarding prompt in README and When in Doubt list in `docs/AI.md` (#130)
- `.github/pull_request_template.md` — Smoke Test and Documentation checklist sections added (#130)

### Fixed

- Blog post 404 errors — corrected `API_BASE` in `blog-post.js` to always use `/api` (#81)
- Lightbox close/escape/arrow key handlers rewritten using native `addEventListener` (#82)
- Map rendering on travel detail page — initialise Leaflet after `post-body` is visible (#78)
- Travel card and timeline click targets now navigate to detail page instead of opening lightbox (#78)
- Duplicate `isAdminSession` function removed, extracted to shared `auth-utils.js` (#79)
- `header` CSS selector scoped to `body > header` to prevent gradient bleeding into post article headers (#91)
- `npm test` in `docs/DEPENDENCIES.md` replaced with Docker wrapper command — aligns with project-wide rule (#130)

### Changed

- Blog and travel post detail pages unified with consistent `.post-meta` date styling
- Travel post section order changed to: map → gallery → notes
- All cross-references in docs updated to new `docs/` paths (#130)
- Extract travel listing logic from `script.js` into dedicated `travel.js` (#133); fixes travel page visit counter not firing

---

## v 2026-05-04 — Production baseline

> This is the state of `main` as of the initial CHANGELOG creation. Releases prior to this point are documented via git history.

### Fixed

- API_BASE set correctly for prod vs localhost environments (#69, #70)
- Nginx SSL template and deploy script reliability (#65, #67, #68)
- npm install always runs in deploy script
