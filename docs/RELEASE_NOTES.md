# Release Notes

## Release 2026-12-27

**Released:** 2026-12-27  
**Branch:** release/2026-12-27  
**PR:** #744  
**Closes:** #549, #695, #702, #703, #714, #717, #719, #722, #723, #725, #727, #729, #738, #739, #742

### Summary

The site is now an **installable app** with offline pages and **push notifications**: login alerts, task reminders, a morning summary and deploy results. There is a **privacy notice** at `/privacy/`, server logs are kept for 30 days at most, and contact is through the form only. The **AI Lab** shows the right conversation titles, names and primes new sessions, and lists Dependabot alerts. **Deploys** keep `.env` settings an older branch doesn't list, reappear after a page refresh, and can skip slow tests on dev.

### Features

- feat(#549): **Installable app and offline pages** (#704), **push notifications** with device management and login alerts by push (#711), and **task reminders, morning summary and deploy results** by push (#720); migrations `009` and `010`
- feat(#717): **Privacy notice** at `/privacy/`, linked from every footer and the login page (#721)
- feat(#719): the homepage links to the contact form; no email address on the site (#721)
- feat(#714): the header logo and name link to the homepage (#715)
- feat(#695): **Security alerts (Dependabot)** card on the AI Lab page (#710)
- feat(#723, #725): AI Lab sessions are named with the date and a number, and the auto-started session is primed and named (#724)
- feat(#738): a deploy in progress is shown again after a page refresh (#741)
- feat(#742): **skip backend or browser tests** on a dev deploy (#743)

### Security and privacy

- Server logs are kept for at most 30 days: a nightly check recreates containers older than 28 days, with about 30 seconds of downtime, only after 28 days without a deploy (#717, #721)
- A blocked login link request's audit row keeps the full submitted address for review; alerts and logs still mask it (#549, #711)
- deps(#702): Vitest 4.1.12, which clears two Dependabot alerts (#705)

### Bug Fixes

- fix(#739): deploying an older branch no longer drops settings from `.env` (#740)
- fix(#703): Generate with AI runs as a polled job, so slow drafts no longer time out (#706)
- fix(#722, #727): AI Lab shows the right conversation titles, and a conversation that just ended can be resumed straight away (#724)
- Stop Claude says to wait before Wake (interim for #728, which stays open) (#724)

### Ops / Infra

- deps(#707, stays open): Vitest 5.1.2 (#708), marked 18.4.4 (#713), pino 10 and pino-http 11 (#718)
- docs(#729): feature PRs use `Refs`; issues close at release (#730)
- Security work that doesn't overlap may run in parallel (#709)

### Breaking Changes / Deployment Notes

Two migrations (`009_push_subscriptions.sql`, `010_push_reminders.sql`), applied automatically at boot. The image is rebuilt as usual.

1. **Push needs prod's own keys.** Before deploying, run `bash ~/MyPortfolioSite-dev/scripts/setup/vapid-keys.sh ~/MyPortfolioSite/.env` (RUNBOOK §15). Without them the release works, with push off.
2. **After deploying**, install the app and press **Enable notifications** on each device; dev's devices don't carry over. Login alerts by push are on by default in prod.
3. **Deploy with the checks on.** Prod refuses the new skip options. `--skip-regression` still works from the script, but no longer updates the rollback target.
4. **Deploy daemon:** if the deploy log shows `daemon-install … restart=needed`, run `sudo systemctl restart deploy-daemon`.
5. **Rolling back** to release 2026-12-26 works as usual, as the migrations only add to the schema. Its older deploy script can drop the push keys from `.env`; if so, copy them back from the newest `.env.bak-*` (RUNBOOK §0).

---

## Release 2026-12-26

**Released:** 2026-12-26  
**Branch:** release/2026-12-26  
**PR:** #700  
**Closes:** #552, #648, #681, #682, #683, #684, #689, #690, #696, #697

### Summary

**Login alerts:** the owner now hears about failed logins, magic-link requests for other addresses, login rate-limit hits and logins from a new IP or browser (Home Assistant webhook, email fallback), with flood control and a Security row on Stats. Every deploy **emails its full report**. The Workspace gains **Routines** (recurring chores that add tasks). **AI dev blog drafts** get real titles and day numbers, previews in the admin list, commits read from `dev`, and a **Draft now** button. Auth token checks are hardened and secrets are kept off command lines in deploy and regression scripts. The admin browser test's audit rows are fixed and duplicated code is shared.

### Features

- feat(#684): **Login security alerts**: failed logins, blocked magic-link requests (masked address), auth rate-limit hits, and new IP or browser logins; optional `SECURITY_WEBHOOK_URL` (Home Assistant) with email fallback; 15-minute coalescing and an hourly cap; Stats **Security** row; Activity **Security** filter (#698)
- feat(#552): Workspace **Routines**: every N days/weeks/months, lead days, Run now, pause; a daily job adds each due task exactly once; Stats **Workspace routines** row; migration `008` (#691)
- feat(#696): **Draft now** button on the Nightly AI drafts card; **real day numbers** (a dev day is any UK date with a commit on `dev`; the backend sets `Day N` and the slug); every run covers the whole UK day (#685)
- feat(#689): **every dev and prod deploy emails its full report**: COMPLETE, FAILED or ROLLED BACK, with warnings, failures and next steps; `DEPLOY_REPORT_EMAIL=all|failures|off`; replaces the prod-only deploy test email (#694)
- chore(#697): one-off script to fill missing dev days and renumber the AI dev blog series (`backend/scripts/ai-blog-dev-days.js`, dry run by default) (#685)

### Security

- security(#681): one admin-token check and Bearer helper everywhere, HS256 only; `JWT_SECRET` kept off command lines in the deploy tests (#687)
- security(#690): the regression run sends `SERVICE_KEY` and the test-runner token from temporary header files, never on curl's command line (#693)
- security(#684): `redact_env` and the deploy report email now hide any setting with `WEBHOOK` in its name (covers `SECURITY_WEBHOOK_URL` and `ERROR_WEBHOOK_URL`) (#698)

### Bug Fixes

- fix(#682): AI drafts no longer get `---` as a title; the admin AI blog list shows plain-text previews; the nightly job reads commits from `origin/dev` (prod no longer misses dev work); git runs as the repo owner, never root (#685)
- fix(#683): the admin browser test's actions reach the activity log (actor `admin-e2e`) and stop flooding backend warnings (#692)

### Ops / Infra

- refactor(#648): shared post-detail loader for blog, AI blog and travel pages, and shared test helpers; `backend/scripts/seed-blog-posts.js` removed (#692)
- Anthropic fallback for AI generation now has the same timeout as Ollama (`AI_GENERATE_TIMEOUT_MS`, 150 s) (#685)

### Breaking Changes / Deployment Notes

One migration (`008_workspace_routines.sql`), applied automatically at boot. The image is rebuilt as usual.

1. **New optional settings:** `SECURITY_WEBHOOK_URL`, `DEPLOY_REPORT_EMAIL` (default `all`) and `WORKSPACE_ROUTINE_SCHEDULE` (empty = 00:05 UK). The deploy's env sync adds them to the prod `.env` from the template. Nothing needs setting before deploying. Without `SECURITY_WEBHOOK_URL`, login alerts go by email to `ADMIN_EMAIL`.
2. **First login after deploying:** expect one "New login" alert. Older login rows have no browser recorded, so the first login from each browser counts as new once.
3. **Deploy report email (#689):** this prod deploy should end with the report email (`[deploy:report-email] status=ok`). It replaces the old "prod deploy test" email and is still the mail delivery check.
4. **AI dev blog (#697):** the fill-and-renumber fix is **already applied on prod** (2026-12-26, by SQL after a backup). Running `ai-blog-dev-days.js` there now should print "nothing to do". From this release, prod's nightly drafts read `dev`, get real day numbers and cover the whole UK day.
5. **Routines (#552):** the daily job runs at 00:05 UK and once at every backend start. Prod has no routines yet, so it does nothing until one is added. The Stats **Workspace routines** row is grey until its first run.
6. **Stats Security row (#684):** OK by email until a webhook is set; red only if an alert can't be delivered.
7. Roll back as usual.

---

## Release 2026-12-25-2

**Released:** 2026-12-25  
**Branch:** release/2026-12-25-2  
**PR:** #686  
**Closes:** #534, #551, #605, #606, #615, #665, #668, #671, #672, #676, #679, #680 (and stage 1 of #654, which stays open)

### Summary

The admin **Stats** page now shows how the server is doing: scheduled jobs (backups, AI drafts, certificates, deploy daemon, containers, AI Lab, log rotation, env settings), storage and a Server card (CPU, load, memory, swap, uptime), with a dashboard alert when something fails. The Workspace gains **Snippets** and **Bookmarks**. Nightly **AI drafts** are switched on and off and timed from the AI Dev Blog page. The **AI Lab** page lists open GitHub issues and PRs. The regression run uses a **scoped test-runner token** instead of an admin one. Pi-era scripts and the old health monitor are gone, Glances runs again, and the admin dashboard centres a short last row of cards.

### Features

- feat(#606, #534): Stats page **Scheduled jobs**, **Storage** and **Server** cards, dashboard alert on failure; deploys refused (503) while the deploy daemon is down; Settings (env vars) row shows names and set or not set only, never values (#663)
- feat(#551): Workspace **Snippets** (shown as plain text, copy button) and **Bookmarks** (http/https only), shared tags, hub counts, dev sample data; migration `007` (#678)
- feat(#605): **Nightly AI drafts** card on the AI Dev Blog page: on/off and a UK time, applied without a restart, stored in `app_settings`; each run covers activity since the last run (#675)
- feat(#654, stage 1): **GitHub card** on the AI Lab page: open issues and PRs, read-only, optional `GITHUB_READ_TOKEN` (#662)
- feat(#680): a short last row of admin dashboard cards is centred; the dashboard no longer scrolls sideways between ~480 and 620px (#678)

### Security

- security(#615): the regression run mints a **scoped test-runner token** in the backend container (posts and travel only, at most 1 hour, dev only unless `ALLOW_TEST_RUNNER_TOKENS=true`) and no longer signs admin tokens with `JWT_SECRET`. Every protected route goes through one check; service tokens get 403 outside their scope, logged as `[auth/service]` (#677)
- The Settings row and the TLS probe were reviewed for leaks: no env values; the certificate probe now validates like a browser (CodeQL) (#663)

### Bug Fixes

- fix(#679): blog and AI dev blog lists sort by post date everywhere, the same way on every load (#675)
- fix: the GitHub activity route waits for all its requests before answering 502 (a late log line failed a dev deploy) (#675)
- fix(#672): the deploy's public pages check no longer times out with the Christmas pages (#673)
- fix(#668): Glances runs API-only (`--disable-webui`) and setup checks it stays up (#669)

### Ops / Infra

- ops(#665): every installer is accounted for in Install host scripts (#667)
- ops(#671, #676): the old `monitor.sh` health monitor and the last Pi-era scripts are removed; `scripts/infra/debug-network.sh` is rewritten for the Docker server (read-only "why isn't the site loading" report) (#674)
- ops(#606): prod deploys of `main` install the container-status and log-rotation cron lines (`install_ops_crons`)

### Breaking Changes / Deployment Notes

One migration (`007_workspace_snippets_bookmarks.sql`), applied automatically at boot. The image is rebuilt as usual.

1. **`GITHUB_READ_TOKEN` (#654), before deploying:** add it to the prod `.env` (`micro ~/MyPortfolioSite/.env`). The dev token can be reused (fine-grained, this repo only, Issues + Pull requests read-only). Without it the GitHub card still works, unauthenticated, with GitHub's lower rate limit, and the Settings row lists it as optional and unset.
2. **`SERVICE_JWT_SECRET` (#615):** already set on prod. It must differ from `JWT_SECRET`; if it doesn't, the regression run skips its token checks and the Stats Settings row shows `service-secret-reused`. Leave `ALLOW_TEST_RUNNER_TOKENS` unset on prod: the prod regression run then checks that a test-runner token is refused ("not enabled").
3. **Deploy daemon (#606):** the clean prod deploy of `main` refreshes the daemon with the `.daemon-stopped` marker. If the deploy log shows `daemon-install status=installed restart=needed`, run `sudo systemctl restart deploy-daemon` (RUNBOOK §0). Until then a missing heartbeat only warns.
4. **Ops crons (#606):** the deploy installs the container-status and log-rotation cron lines. The log-rotation line already installed by hand on 2026-12-25 is replaced, not duplicated. Check with `crontab -l | grep -E 'container-check|rotate-ops-logs'` (one line each).
5. **AI drafts (#605):** `AI_BLOG_SCHEDULE` is now only the starting value and is read as **UK time** (prod's daily 23:59 is unchanged in winter). Once anything is saved on the AI Dev Blog page, the saved settings win.
6. **Stats page:** some rows show grey "No information" until their first run writes a status file (backup at 02:00, container check, log rotation at 03:17). That's expected, not a failure.
7. Roll back as usual.

---

## Release 2026-12-25

**Released:** 2026-12-25  
**Branch:** release/2026-12-25  
**PR:** #670  
**Closes:** #636, #650, #651, #652, #660, #664

### Summary

Public pages get a **Christmas theme** that switches itself on every December and off on 1 January: a festive header with snow and twinkling lights, red and green accents and falling snow, with a ❄ button to stop it. AI Lab **New session** now starts Claude with superpowers and a project recap. The GitHub page shows true totals past 100. Deploys keep Ollama running, and a dev rollback no longer deletes other containers. The dev Deploy page can install host scripts from a branch.

### Features

- feat(#664): Christmas theme on the public pages from 1 to 31 December, by the visitor's date. Snow can be stopped with ❄ (remembered). Reduced motion gets no snow or twinkle, and admin pages are never themed. `?christmas=1` / `?christmas=0` force it for testing (#666)
- feat(#660): AI Lab **New session** starts Claude with `/superpowers:using-superpowers` and a "familiarise yourself and recap" prompt. `STARTUP_PROMPTS=off` turns it off (#661)
- feat(#652): **Install host scripts** deploy option on the dev Deploy page refreshes the AI Lab launcher and daemon from the deployed branch. Dev only, refused on prod. Both Deploy pages show which branch the host scripts came from (#659)

### Bug Fixes

- fix(#636): the GitHub page's issue, PR and commit counts show true totals instead of stopping at 100 (or 30). Recent commits still lists 30 (#657)
- fix(#650): a dev rollback's last level removes only this project's containers and images, not every stopped container on the server (#658)

### Ops / Infra

- ops(#651): every deploy checks that the `ollama` container is running and starts or recreates it (pinned `ollama/ollama:0.31.2`). Warning only. `server-update.ps1` lists any always-on container that isn't running after an update and spots when the GPU driver needs a reboot (#658)
- chore(#647): DOMPurify 3.5.1 → 3.5.2 (vendored)

### Breaking Changes / Deployment Notes

No manual steps are expected. No migrations. The image is rebuilt as usual, and the new CSS and JS reach browsers straight away (`?v=` cache-busting).

1. **Host scripts:** the clean prod deploy of `main` refreshes the AI Lab launcher and daemon, as before. The Deploy page's "Host scripts" line should then show `main` instead of the feature branch installed during dev testing. If the deploy log shows `restart=needed`, the refresh restarts `claude-lab` itself; no sudo is needed.
2. **Deploy daemon:** it is already running the #659 version (`options=…install_host_scripts`). Only if the deploy log shows `daemon-install status=installed restart=needed`, run `sudo systemctl restart deploy-daemon` (RUNBOOK §0).
3. **Ollama (#651):** the pinned `ollama/ollama:0.31.2` tag already exists on the host. The deploy log should show `[deploy:ollama] status=ok`.
4. **`server-update.ps1` (#651)** runs from your Windows copy of the repo: pull `main` there to get the container and GPU checks.
5. Roll back as usual.

---

## Release 2026-12-24

**Released:** 2026-12-24  
**Branch:** release/2026-12-24  
**PR:** #655  
**Closes:** #550, #587, #588, #608, #616, #618, #622, #626, #627, #631, #632, #633, #634, #635, #638, #640, #641, #642, #645

### Summary

Adds the **AI Lab** admin page, so the server's Claude Code session can be started, resumed, opened and closed from the website. Also adds Workspace **Notes**, sample data and deploy options on the dev Deploy page, and a trusted certificate for the dev site. The backend moves to **Node 26 LTS** and pg-boss 12. Travel media processing and CSV import are fixed, and the deploy dashboard deploys the branch you choose and reports honestly.

### Features

- feat(#642): AI Lab admin page with Wake, New session, Resume, Close window and Stop Claude. It works through a host queue folder and daemon. No prompt, folder or command comes from the browser. Admin-only, rate limited and audited. The daemon obeys only sites listed in `ALLOW_ENVS` (default `prod`) (#643)
- feat(#641): Claude Code comes back after a reboot, in a tmux session running Remote Control (`install-claude-session.sh`, RUNBOOK §9) (#643)
- feat(#550): Notes in the admin Workspace: Markdown with preview, pinned and tagged, stored in PostgreSQL (migration `005`). Replaces the browser-only notes box on the Media page (#630)
- feat(#616): Add and Remove sample data, plus deploy options (add sample data, dry run, skip regression), on the Deploy page. Sample rows are marked `is_sample` (migration `006`) (#637)
- feat(#626): trusted Let's Encrypt certificate for the LAN dev site, so passkeys work on phones and tablets (#628)

### Security

- fix(#587): backups and migration snapshots are readable only by the server user (`600` files, `700` folder), and older backups are tightened (#625)
- fix(#622): pg-boss 12 clears the `cron-parser` advisory GHSA-r9w7-75q6-r884 (#644)
- fix(#588): node-cron v4 clears the `uuid` advisory GHSA-w5hq-g745-h8pq (#623)

### Bug Fixes

- fix(#634): travel uploads no longer stay pending, portrait photos are no longer sideways, and retried videos no longer hang in ffmpeg. New `reprocess-stuck-media.js` fixes uploads already stuck (#644, from #639)
- fix(#635): travel CSV import keeps quoted multi-line notes in one field (#644, from #639)
- fix(#638): `schema.sql` has migration 002's media columns, and a test keeps it in step with the migrations (#644, from #639)
- fix(#645): the mobile hamburger menu opens on admin pages, and admin sections fold into it on phones (#646)
- fix(#608): `www.andykeys.me` and plain HTTP redirect to `https://andykeys.me`, and the certificate check covers both names (#624)

### Ops / Infra

- ops(#640): backend on Node 26 LTS. pg-boss 12 runs in a new `pgboss_v12` schema, and unfinished v10 jobs are carried over on boot (#644)
- fix(#627): the Deploy page deploys the chosen branch at its latest commit. Fetch runs as the repo owner (#629)
- fix(#631): a crashed deploy no longer blocks later deploys: the daemon holds an `flock` (#629)
- fix(#632): the deploy stream follows its own run id and reports failed or rolled-back runs honestly (#629)
- fix(#633): Roll back is shown only on the deploy branch, and self-deploys wait up to 15 minutes for the backend (#629)
- ops: the deploy daemon runs from an installed copy (`install-deploy-daemon.sh`), refreshed by clean prod deploys of `main` (#629)
- ops(#642): clean prod deploys of `main` refresh the installed AI Lab scripts (`install-claude-session.sh --refresh`, no sudo) (#643)
- docs(#618): release steps commit the release notes before the first push (#619)

### Breaking Changes / Deployment Notes

The deploy itself needs no manual steps: the image is rebuilt on Node 26, migrations `005` and `006` run on boot, pg-boss creates `pgboss_v12`, and the deploy daemon and AI Lab scripts are refreshed. After the prod deploy:

1. **Deploy daemon:** if the deploy log shows `daemon-install status=installed restart=needed`, run `sudo systemctl restart deploy-daemon` (RUNBOOK §0).
2. **www certificate (#608):** `bash ~/MyPortfolioSite/scripts/infra/install-certbot-hooks.sh` (needs interactive sudo). It reissues the certificate with `www.andykeys.me` if it's missing.
3. **Stuck media (#634):** in `~/MyPortfolioSite`, run `docker compose exec backend node scripts/reprocess-stuck-media.js --dry-run`, then without `--dry-run` (RUNBOOK §9).
4. **AI Lab prod only:** `bash ~/MyPortfolioSite-dev/scripts/setup/install-claude-session.sh` with no `--allow-envs`, so only prod's page controls the session (it is `prod,dev` while dev testing is on).
5. **Backups (#587):** nothing to do. The next nightly backup tightens existing files.
6. Roll back as usual. The old `pgboss` schema is left untouched for a v10 backend (RUNBOOK §10).

---

## Release 2026-12-21-2

**Released:** 2026-12-21  
**Branch:** release/2026-12-21-2  
**PR:** #617  
**Closes:** #521, #548, #593, #610, #612

### Summary

Adds Workspace to the admin console, starting with Tasks, and fixes three deploy problems: old styles after a deploy, a clean-up that never deleted, and misleading warnings on good deploys.

### Features

- feat(#548): Workspace and Tasks in the admin console. Tasks have due dates, priorities, tags and details, and the dashboard lists what's due now. New tables via migration `004` (#614)
- feat(#521): the homepage's featured projects show TidyAI and Home Assistant Setup Toolkit (#607)

### Security

- fix: the dev seed script no longer prints `JWT_SECRET` when it can't create a token (#614)

### Bug Fixes

- fix(#612): stylesheets carry the deploy version, so returning visitors get new styles without a hard refresh (#613)
- fix(#593): deploys really delete `client_errors` rows older than 30 days (#609)
- fix: links are readable in dark mode (#607)
- fix: AI Blog is in the admin menu (#614)

### Ops / Infra

- fix(#610): good deploys no longer print misleading warnings and errors (#611)
- test(#548): the deploy browser test takes a Workspace task from adding to deleting, and its clean-up of `[E2E]` test data now works, before and after the tests (#614)
- ops(#548): `dev-deploy.ps1 -Seed $true` seeds dev after a clean deploy, without duplicates; `deploy.sh` refuses unknown options (#614)

---

## Release 2026-12-21

**Released:** 2026-12-21  
**Branch:** release/2026-12-21  
**PR:** #602  
**Closes:** #500, #511, #522, #527, #529, #542, #554, #556, #557, #559, #579, #581, #584, #586, #590, #592, #597

### Summary

First full release since 2026-07-06. It upgrades the passkey library, moves the backend image to Debian, and makes deploys, backups and restores fail loudly instead of reporting success. The December hotfixes (#560, #564 to #567) were already on prod.

### Features

- feat(#511): bulk photo and video upload for travel memories, plus photos alongside the CSV import (#523)
- feat(#500): nightly AI dev blog drafts, never published automatically (#524)

### Security and auth

- fix(#556): passkey routes moved to `@simplewebauthn/server` v13. Existing passkeys keep working (#569)
- fix(#581): magic-link send and verify have separate rate limits, so test traffic can't lock the admin out (#582)
- fix(#586): the `@claude` GitHub Action starts only for trusted authors, with a read-only workflow token. All actions are pinned to commit SHAs (#595)

### Bug Fixes

- fix(#592): the nightly backup includes uploaded media. Failed backups are reported, and the latest three are always kept (#596)
- fix(#597): `db-restore.sh` checks the backup and swaps it in only if everything loaded (#601)
- fix(#522): correctness and security fixes across posts, travel, CV, auth, stats, deploy and upload (#538, #539)

### Ops / Infra

- fix(#579, #584): a failed deploy rolls back to the previous good commit, and is reported as rolled back (#580, #585)
- fix(#542): deploys stop if switching branch fails, instead of deploying the wrong code (#543)
- fix(#554): prod TLS renewal is automated, and each prod deploy checks the expiry date (#555)
- ops(#559): deploy and ops logs are rotated (#583)
- ops(#557): `server-update.ps1` installs OS updates from Windows (#558, #594)
- ops(#529): scripts for the 1 TB SSD migration (#531, #533)
- test(#527): browser tests partly moved to Playwright, on Chromium and Firefox (#528)
- refactor(#522): dead code removed, shared rate-limiter builder, settings moved to env vars (#537, #540, #541)

### Deps / Docs

- chore(deps): backend, frontend and GitHub Actions updates, including nodemailer 10 (#526, #544, #546, #547, #571, #598, #599)
- docs(#590): all docs checked against the code and the live server (#591)

### Breaking Changes / Deployment Notes

- **Nightly AI blog drafts start on prod.** The deploy adds `AI_BLOG_SCHEDULE=59 23 * * *` to the prod `.env` from the template. To turn it off, set `AI_BLOG_SCHEDULE=off` and run `docker compose up -d backend` in `~/MyPortfolioSite`. Don't leave it empty: the next deploy fills an empty value back in. `off` logs one "Invalid cron expression" error at each start, which is expected.
- **Other new `.env` keys**, added automatically with working defaults: `GITHUB_REPO`, `ANTHROPIC_MODEL`, `AI_GENERATE_TIMEOUT_MS`.
- **The backend image changes** from Alpine to Debian and now includes Playwright's browsers, so it is larger and takes longer to build.
- **Test passkey login after the deploy.** Email magic links are the way in if it fails.
- **No database migrations.**

---

## 🔥 Hotfix 2026-12-20 (PR #577)

**Released:** 2026-12-20  
**Branch:** hotfix/issue-566-test-env-isolation  
**PR:** #577

### Bug Fixes

- fix(#566): the prod deploy of #575/#576 failed and rolled back at step 19 (backend Vitest). The new magic-link email test ran inside the prod container with the real `OUTLOOK_*` settings, took the Microsoft Graph path, sent a real email to `admin@example.com` from the prod mailbox, and never reached the mocked SMTP transport. A Vitest setup file now removes outbound-messaging credentials and blocks real `fetch` in all tests.
- feat: every successful prod deploy sends a real test email to `ADMIN_EMAIL` (subject `✅ prod deploy OK — <branch>@<commit>`), proving mail delivery end to end. Warn-only; runs after the regression suite.

### Breaking Changes / Deployment Notes

- Redeploy prod to complete the #575 and #576 deploy. **Expect a `✅ prod deploy OK` email** at `ADMIN_EMAIL` at the end. No email means mail delivery is broken; the deploy log's `deploy-email` line says why.

---

## 🔥 Hotfix 2026-12-20 (PR #576)

**Released:** 2026-12-20  
**Branch:** hotfix/issue-565-hsts  
**PR:** #576

### Security

- fix(#565): HSTS on prod (`max-age=300` to start, HTTPS only, no `includeSubDomains`). Browsers now remember to use HTTPS for andykeys.me. Dev and local never send it.

### Breaking Changes / Deployment Notes

- nginx templates only. The deploy runs `nginx -t` before reloading.
- **Follow-up:** after a week with no certificate or HTTPS problems, raise to `max-age=31536000` (see `docs/SECURITY.md`).
## 🔥 Hotfix 2026-12-20 (PR #575)

**Released:** 2026-12-20  
**Branch:** hotfix/issue-566-atomic-magic-link  
**PR:** #575

### Security

- fix(#566): magic-link tokens are consumed atomically, so two concurrent requests with one token can no longer both get a JWT. Verify is POST-only, with the token in the body. Links put the token in the URL fragment, so it never reaches nginx access logs.

### Breaking Changes / Deployment Notes

- `GET /api/auth/email/verify` returns 410. The login page already uses POST, and links emailed before the deploy (`?token=`) still work for their 15-minute lifetime.
- No DB migration. Backend restart only (handled by the deploy).

---

## 🔥 Hotfix 2026-12-20 (PR #573)

**Released:** 2026-12-20  
**Branch:** hotfix/issue-564-csp-headers  
**PR:** #573 (cherry-pick of #570 from `dev`)

### Security

- fix(#564): security headers were never sent. Every nginx location set its own `Cache-Control` `add_header`, which drops the inherited server-level headers, so pages, JS and assets went out with no CSP, `X-Frame-Options`, `nosniff`, `Referrer-Policy` or `Permissions-Policy`. Each such location now re-includes the security-headers snippet.
- fix(#564): third-party frontend libraries (Leaflet, marked, DOMPurify, @simplewebauthn/browser, exifr) are self-hosted under `resources/vendor/`. CSP `script-src` is `'self'` only (unpkg, jsDelivr and esm.sh removed). Added `base-uri 'self'`, `form-action 'self'` and `object-src 'none'`.
- Vendored versions are pinned in `scripts/vendor/package.json`. Dependabot proposes weekly updates, and `vendor-sync.yml` fills in the files.

### Breaking Changes / Deployment Notes

- The CSP is **enforced for the first time**. Anything it blocks has never been seen in prod: check pages in DevTools after the deploy. Images in blog posts hosted on other sites no longer load.
- nginx templates change; the deploy validates them with `nginx -t` before reloading. No backend or DB changes.

---

## 🔥 Hotfix 2026-12-20 (PR #568)

**Released:** 2026-12-20  
**Branch:** hotfix/issue-567-debug-errors-auth  
**PR:** #568

### Security

- fix(#567): `GET /api/debug/errors` requires an admin JWT in every environment. It was open because `NODE_ENV` was never set, so prod ran as dev. Client error and CSP reports no longer store URL query strings, and the magic-link token is cleared from the address bar.

### Breaking Changes / Deployment Notes

- Env sync adds `NODE_ENV=production` to the prod `.env`, and compose defaults to `production`. Backend logs switch to JSON.
- Migration `003_strip_client_error_url_queries.sql` runs on boot (idempotent).

---

## 🔥 Hotfix 2026-12-20 (PR #561)

**Released:** 2026-12-20  
**Branch:** hotfix/issue-560-nginx-public-root  
**PR:** #561

### Security

- fix(#560): nginx served the whole repo, including `.env` and `.git/`. It now mounts only public page directories and keeps fail-closed deny rules; the regression run asserts internal paths return 404. All prod secrets rotated. See `docs/INCIDENTS.md` (2026-12-20).

### Breaking Changes / Deployment Notes

- None beyond the secret rotation already done (`docs/RUNBOOK.md` §8).

---

## Release 2026-07-06

**Released:** 2026-07-06
**Branch:** release/2026-07-06
**PR:** [#TBD](https://github.com/AndyRKeys/MyPortfolioSite/pull/TBD)
**Closes:** #105, #106, #156, #169, #174, #245, #275, #338, #377, #436, #467, #470, #487, #497, #503, #504, #505

### Summary

Major feature release: nine new user-facing features shipped alongside significant ops infrastructure work. Highlights include an AI dev blog, GitHub project history page, travel CSV bulk import, image/video optimisation pipeline, deploy management suite, request metrics, error webhook alerting, a search UI overhaul, and scoped service-account JWTs. Backed by a host-level deploy daemon, deploy-lib refactor, and lightweight schema migration versioning. 26 PRs merged since the 2026-06-15 release.

### Features

- **feat(#106):** AI development blog page — displays AI pair-programming session summaries; admin can generate drafts with one click and publish manually
- **feat(#105):** GitHub project history page — lists repos, recent commits, and contribution activity pulled live from the GitHub API
- **feat(#245):** CSV bulk import for travel memories — upload a CSV of visited locations, auto-geocode missing coordinates via Nominatim, preview before confirming, import as drafts or published
- **feat(#174):** Image and video optimisation pipeline — server-side compression, resizing, and format conversion for uploaded travel media
- **feat(#377):** Deploy management suite — commit browser, deploy log history viewer, and enhanced output controls in the admin deploy panel
- **feat(#338):** Request metrics — error-rate counters and latency percentiles per endpoint, surfaced in the admin stats panel
- **feat(#156):** Error webhook notifications — unhandled 5xx errors trigger a configurable outbound webhook so incidents are caught without polling the admin panel
- **feat(#497):** Deploy page branch selector — drop-down of recent branches with a branch-aware commit browser for selecting what to deploy
- **feat(#470):** Search UI overhaul — pill-style type filters, result cards with post metadata, skeleton loader while searching

### Security

- **security(#275):** Scoped service-account JWTs for deploy routes — deploy endpoints now require a dedicated short-lived token rather than a user JWT, reducing blast radius if a session token is compromised

### Bug Fixes

- **fix(#467):** Audit log rows older than 90 days pruned at startup — prevents unbounded table growth
- **fix(#503, #505):** Deploy page auto-selects the first branch on load; `OLLAMA_MODEL` default aligned between `.env.example` and the backend default
- **fix(#504):** AI blog generate button shows live elapsed time during generation — previously the button appeared frozen for the ~30 s API call

### Ops / Infra

- **ops(#487):** Host-level deploy daemon — a lightweight systemd service that runs outside Docker and can restart the stack if containers go down, closing the gap where Docker itself was healthy but the app was unreachable
- **ops(#436):** `deploy-lib.sh` split into six focused sub-libraries (`deploy-lib-env.sh`, `deploy-lib-docker.sh`, `deploy-lib-health.sh`, `deploy-lib-tests.sh`, `deploy-lib-checks.sh`, `deploy-lib-report.sh`) — easier to navigate and extend
- **chore(#169):** Lightweight SQL migration versioning — numbered migration files in `backend/db/migrations/` applied at startup and tracked in `schema_migrations`; new DB changes go in a new file instead of editing the schema directly

### Deps / Docs

- **chore(deps):** Vite bumped to 8.1.0; four npm workspace dependencies updated
- **docs(#173):** GTX 970 GPU and Ollama installation on `ak-home-server` documented
- **docs(#174):** Image/video optimisation pipeline design spec added to `docs/superpowers/specs/`

### Deployment Notes

- **`ERROR_WEBHOOK_URL`** (optional) — add to `.env` to enable 5xx error webhook delivery (#156); omitting it disables webhooks silently
- **`schema_migrations` table** — created automatically at startup by the migration runner (#169); safe on an existing DB
- **Host-level deploy daemon (#487)** — the systemd service is configured on `ak-home-server` outside this repo; no compose or `.env` change required for the application itself
- No other new required env vars; startup env validation will warn on first boot if anything is missing

---

## Release 2026-06-15

**Released:** 2026-06-15
**Branch:** release/2026-06-15
**PR:** [#477](https://github.com/AndyRKeys/MyPortfolioSite/pull/477)
**Closes:** #475, #469, #466, #468, #465, #464, #438, #371, #429, #432, #435, #185, #455, #453, #450, #426, #430, #424, #447, #425, #445, #427, #431, #379, #248, #418, #420, #433, #434, #150, #376, #111, #158

### Summary

Security hardening, new features, and a large batch of code quality refactors. 29 commits bundled from `dev` since the 2026-05-31-3 release. Highlights: nginx `X-Forwarded-For` spoofing closed (#475), DOMPurify replaces hand-rolled XSS sanitizer (#427), rate-limit counter isolation (#445), embedded search on public pages (#469), audit log UI overhaul (#464, #468), mobile GPS upload button (#466), and a comprehensive code quality sweep.

### Features

- **feat(#469):** Embed search input on blog and travel listing pages — users can filter posts without navigating away
- **feat(#466):** Upload button to trigger GPS coordinate extraction on mobile — restores one-tap GPS import when drag-and-drop is unavailable
- **feat(#468):** Audit log UI improvements — status badges, scrollable feed, colour-coded event types
- **feat(#464):** Audit log table, activity dashboard in admin stats, full-text search route, CV version history, dev seed script, compose file deduplication
- **feat(#248):** Location field normalised to "City, Country" format on geocode — consistent presentation across all travel memories
- **feat(#418):** Authenticated sessions exempted from rate limiting — admin workflows no longer blocked by rate limits
- **fix(#420):** Contact form now delivers to `ADMIN_EMAIL` with structured delivery logging — was silently sending to a hardcoded address

### Security

- **fix(#475):** nginx `X-Forwarded-For` header stripped at the proxy boundary to prevent IP spoofing; search query length capped at 200 chars
- **fix(#427):** Hand-rolled HTML sanitizer replaced with DOMPurify — eliminates entire class of XSS bypass risk
- **fix(#445):** Rate limit counters isolated per endpoint via `key_type` column — prevents one endpoint's burst from consuming another's quota
- **refactor+security(#453):** `next(err)` used in all DB-error catch blocks; rate limiting added to posts, travel, and account management routes

### Bug Fixes

- **fix(#465):** `ERR_ERL_INVALID_HITS` suppressed in test output
- **fix(#371):** Error alert cooldown persisted in DB across container restarts — was reset on every container cycle, allowing repeated alert storms
- **fix(#426):** CV download filename aligned to `Andy_Keys_CV.pdf`
- **fix(#424):** `isAdminSession()` removed from `config.js`
- **fix(#447):** Backup schedule check tightened to prevent false positives
- **fix(#425):** `JWT_EXPIRY` env var now wired through in `auth.js` — was ignored, causing tokens to use the hardcoded default
- **fix(#450):** `docker.sock` privilege escalation risk documented

### Refactoring

- **refactor(#438):** `admin/travel.js` split into focused sub-modules
- **refactor(#455):** `dc()` wrapper added; 37 raw `docker compose` invocations in deploy scripts replaced
- **refactor(#429):** `UPLOADS_DIR`, `wrapMulter`, `findUniqueSlug` extracted as shared backend utilities
- **refactor(#432):** `recordVisit()` extracted with admin-session guard
- **refactor(#430):** Lightbox extracted to `utils/lightbox.js` — shared across blog and travel pages
- **refactor(#431):** `createMessenger` factory extracted for admin modules
- **refactor:** Batch refactors closing #433, #434, #150, #376, #111, #158

### Ops / Docs

- **ops(#435):** Deprecated deploy files deleted; `|| true` on rollback fixed; `server-setup.sh` hardened
- **docs(#185):** Daily backup cron documented in `docs/BACKUP.md`; stale references corrected
- **docs(#379):** `docs/TECH_DEBT.md` added — full codebase tech debt audit

### Deployment Notes

- No breaking changes
- DB schema: `audit_log` table added (`CREATE TABLE IF NOT EXISTS` — safe on existing DB, no data at risk)
- No new required env vars

---

## Release 2026-05-31-3

**Released:** 2026-05-31
**Branch:** release/2026-05-31-3
**PR:** [#415](https://github.com/AndyRKeys/MyPortfolioSite/pull/415)
**Closes:** [#410](https://github.com/AndyRKeys/MyPortfolioSite/issues/410), [#413](https://github.com/AndyRKeys/MyPortfolioSite/issues/413)

### Summary

Second follow-up mini-release to 2026-05-31. Fixes the regression rate-limit reset on prod (the Docker bridge gateway IP was never being cleared, causing 429s in the no-auth baseline despite a reset running), wires `SERVICE_KEY` into `docker-compose.yml` so the service account exemption actually reaches the backend container, and reframes all "bypass" language to "service account exemption" to reflect the correct mental model (rate limiting applies to untrusted callers; authenticated service accounts are simply not in scope).

### Bug Fixes

- **fix(#410):** Regression rate-limit reset now detects the Docker bridge gateway IP (`172.20.x.x`) dynamically via `ip route show default` inside the container and includes it in the targeted DELETE. Previously loopback-only deletes missed the gateway IP that Docker NAT writes when curl connects via loopback, leaving stale counters that caused 429s in the no-auth baseline.
- **fix(#410):** `SERVICE_KEY` added to `docker-compose.yml` backend `environment:` block — it was set in `.env` but never passed through to the container, silently disabling the service account exemption on all Docker-deployed environments.

### Refactoring

- **refactor(#413):** `skipIfServiceKey` renamed to `exemptIfServiceAccount` across all routes, tests, and the regression script. Surrounding comments and log messages updated to reflect the correct model: rate limits protect against untrusted callers; authenticated service accounts are exempt by identity, not by circumventing a control.

### Deployment Notes

- No `.env` changes required — `SERVICE_KEY` was already added in the 2026-05-31-2 deployment.
- No DB schema changes. No new dependencies.

---

## Release 2026-05-31-2

**Released:** 2026-05-31
**Branch:** release/2026-05-31-2
**Closes:** [#406](https://github.com/AndyRKeys/MyPortfolioSite/issues/406)

### Summary

Mini-release following the 2026-05-31 prod rollback. The regression suite caused a false failure by hitting the contact form rate limit during the post-deploy smoke tests, triggering an automatic rollback. This release adds a service account key bypass to all rate limiters and redesigns the regression test order so rate-limit behaviour is tested deliberately (with a clean reset) rather than accidentally. All 2026-05-31 changes are included via the base branch.

### Bug Fixes

- **fix(#406):** `SERVICE_KEY` env var + `X-Service-Key` header bypass added to all four rate limiters (contact, email auth, passkey auth, debug) via shared `skipIfServiceKey()` utility. Regression tests auto-derive the key from the container and send it on baseline contact checks.

### Ops / Testing

- **ops(#406):** Rate-limit test section runs first in the regression suite (no service key, real limiter exercised), followed by a targeted reset that deletes only loopback/runner IP rows — real user counters are never cleared. Previously the reset cleared the entire `rate_limits` table.
- **ops(#406):** `RESOLVE_IP` extracted from `--resolve` so the targeted reset covers the LAN IP used by dev (not just `127.0.0.1`, which only applies to prod).

### Deployment Notes

- **Required:** add `SERVICE_KEY=$(openssl rand -hex 32)` to the prod `.env` before deploying — the regression script warns if it is missing but degrades gracefully.
- No DB schema changes. No new dependencies.

---

## Release 2026-05-31

**Released:** 2026-05-31
**Branch:** release/2026-05-31
**Closes:** [#244](https://github.com/AndyRKeys/MyPortfolioSite/issues/244), [#282](https://github.com/AndyRKeys/MyPortfolioSite/issues/282), [#283](https://github.com/AndyRKeys/MyPortfolioSite/issues/283), [#322](https://github.com/AndyRKeys/MyPortfolioSite/issues/322), [#346](https://github.com/AndyRKeys/MyPortfolioSite/issues/346), [#378](https://github.com/AndyRKeys/MyPortfolioSite/issues/378), [#385](https://github.com/AndyRKeys/MyPortfolioSite/issues/385), [#387](https://github.com/AndyRKeys/MyPortfolioSite/issues/387), [#390](https://github.com/AndyRKeys/MyPortfolioSite/issues/390), [#391](https://github.com/AndyRKeys/MyPortfolioSite/issues/391), [#399](https://github.com/AndyRKeys/MyPortfolioSite/issues/399)

### Summary

Frontend modernisation, admin UX, auth hardening, and deploy reliability release. Removes jQuery from all public pages (87KB, −1,575 lines), refactors the admin panel into dedicated sub-pages with responsive navigation, retires the POST /auth/setup endpoint in favour of magic-link bootstrapping, and adds JS runtime checks for all pages on every deploy. Also reduces public travel coordinate precision to ~1km for privacy, fixes stale JS after deploys, protects dev certs from branch-switch deletions, and corrects a regression-script bug that was rate-locking the admin IP after every deploy.

### Features

**Admin sub-pages with responsive subnav (#378)**

- Monolithic `admin/index.html` replaced with a dashboard and six dedicated sub-pages (posts, travel, deploy, CV, stats, notes/auth/passkeys)
- `admin-subnav.js` injects a shared responsive horizontal navigation bar across all admin pages
- Each page loads only its own JS module entry point — no unrelated code runs on load
- E2E test updated to navigate sub-pages; JS runtime check extended to cover all admin pages

**Puppeteer JS runtime check for all public pages (#390)**

- `test-public-pages.js` added to the deploy pipeline: loads `/`, `/blog/`, `/travel/`, `/login/`, `/setup/`, and dynamically discovered blog/travel post pages after every deploy
- Fails the deploy (warn-only) on any unhandled JS exception on public pages
- `test-admin-e2e.js` extended with `pageerror` tracking during CRUD interactions
- All Puppeteer API calls use browser-page fetch so `--ignore-certificate-errors` covers self-signed dev certs without Node-level overrides

**Travel coordinate privacy (#244)**

- Public endpoints `GET /travel` and `GET /travel/:id` now return coordinates rounded to 2 decimal places (~1km precision)
- Admin endpoints (`GET /travel/all`, `GET /travel/admin/:id`) retain full 6-decimal precision for editing
- Query-layer only via `TRAVEL_COLS_PUBLIC` constant — no schema changes

### Changed

**jQuery removed from all public pages (#385)**

- `script.js`, `blog.js`, `travel.js`, `travel-post.js`, and `utils/dom.js` migrated to vanilla DOM APIs
- `jquery-3.5.1.min.js` (87KB) removed from all public pages — no external JS dependency on the public site
- Net: −1,575 lines; no behaviour change
- Also adds hover lift to timeline cards and improves error logging in blog/travel catch handlers

**Auth setup endpoint retired (#282, #283)**

- `POST /auth/setup` returns 410 Gone; account creation now happens automatically on the first magic-link send via the existing upsert in `POST /api/auth/email/send`
- `setup/index.html` replaces the account-creation form with a redirect to `/login/`
- Deleting the last passkey now shows a warning that magic-link sign-in remains available

### Bug Fixes

- **fix(#391, #346, PR #395):** Three deploy-hygiene fixes: (1) `Cache-Control: no-cache` added for `*.js` in all nginx templates — browsers revalidate JS after every deploy, eliminating stale-module bugs; (2) `scripts/config/certs/` gitignored so `git clean -fd` during branch switches no longer deletes dev certs; (3) leading `~/` in `BACKUP_DIR` now expanded to `$HOME/` in `load_env`, preventing a literal `~/` directory from being created inside the repo
- **fix(#387, PR #388):** Rate-limit reset and JWT generation in the regression test script were silently failing because `node -e` inline scripts were missing `--input-type=module`; rate-limit counters now clear correctly after the smoke suite, preventing admin IP lockout after every deploy
- **fix(#399, PR #400):** Overflow cards (`.projects-grid`, `.ai-dev-points`, `.github-repos-grid`) converted from auto-fit grid to flexbox with `justify-content: center`; consistent hover lift added to `.skill-category`, `.ai-point`, and `.cert-card`
- **fix(#322, PR #401):** `.projects-grid` constrained with `width: 100%` and `padding: 0 1rem` to prevent horizontal overflow inside the column-flex container at narrow viewports

### Breaking Changes / Deployment Notes

- `POST /api/auth/setup` is removed and returns 410 Gone; admin bootstrap now goes through `POST /api/auth/email/send` followed by the magic-link flow at `/login/`
- No DB schema changes required

---

## Release 2026-05-26

**Released:** 2026-05-26
**Branch:** release/2026-05-26
**PR:** #376
**Closes:** [#132](https://github.com/AndyRKeys/MyPortfolioSite/issues/132), [#175](https://github.com/AndyRKeys/MyPortfolioSite/issues/175), [#176](https://github.com/AndyRKeys/MyPortfolioSite/issues/176)

### Summary

Admin panel refactoring release. Deconstructs the 1,173-line `admin.js` monolith into eight focused ES modules, removes jQuery from the admin panel entirely, unifies the travel date field naming throughout the stack, and adds a full CRUD E2E test suite wired into the deploy pipeline as a hard-fail phase.

### Changed

**Admin JS modularised (#175)**

- 1,173-line `admin.js` split into per-feature ES modules under `resources/js/admin/`: `posts.js`, `travel.js`, `deploy.js`, `cv.js`, `auth.js`, `passkeys.js`, `stats.js`, `notes.js`
- `admin.js` is now a thin entry point (~20 lines) that imports and initialises each module
- Agents and maintainers can now target individual modules rather than reasoning about the full monolith

**jQuery removed from admin panel (#176)**

- All admin JS migrated to vanilla DOM APIs and `fetch`
- No behaviour change; eliminates the jQuery/vanilla ambiguity in the admin codebase

**Travel date field unified (#132)**

- `visit_date`/`visitDate` alias removed from `TRAVEL_COLS`
- Field is now consistently `post_date` throughout: backend routes, middleware schemas, frontend JS, utils, and tests

### Added

**Admin CRUD E2E test suite (#175)**

- `test-admin-e2e.js` — Puppeteer script covering authenticated blog create/delete, travel create/delete, and deploy panel smoke
- Wired into `deploy.sh` as a hard-fail phase (triggers rollback on assertion failure)
- Test records prefixed `[E2E]` cleaned up at start and end of each run
- Console error check resets between unauthenticated first load and authenticated reload to avoid false failures

---

## Release 2026-05-25

**Released:** 2026-05-25
**Branch:** release/2026-05-25
**Closes:** [#266](https://github.com/AndyRKeys/MyPortfolioSite/issues/266), [#267](https://github.com/AndyRKeys/MyPortfolioSite/issues/267), [#300](https://github.com/AndyRKeys/MyPortfolioSite/issues/300), [#307](https://github.com/AndyRKeys/MyPortfolioSite/issues/307), [#321](https://github.com/AndyRKeys/MyPortfolioSite/issues/321), [#333](https://github.com/AndyRKeys/MyPortfolioSite/issues/333), [#334](https://github.com/AndyRKeys/MyPortfolioSite/issues/334), [#335](https://github.com/AndyRKeys/MyPortfolioSite/issues/335), [#336](https://github.com/AndyRKeys/MyPortfolioSite/issues/336), [#337](https://github.com/AndyRKeys/MyPortfolioSite/issues/337), [#339](https://github.com/AndyRKeys/MyPortfolioSite/issues/339), [#341](https://github.com/AndyRKeys/MyPortfolioSite/issues/341), [#342](https://github.com/AndyRKeys/MyPortfolioSite/issues/342), [#351](https://github.com/AndyRKeys/MyPortfolioSite/issues/351), [#352](https://github.com/AndyRKeys/MyPortfolioSite/issues/352), [#356](https://github.com/AndyRKeys/MyPortfolioSite/issues/356), [#357](https://github.com/AndyRKeys/MyPortfolioSite/issues/357), [#358](https://github.com/AndyRKeys/MyPortfolioSite/issues/358), [#360](https://github.com/AndyRKeys/MyPortfolioSite/issues/360), [#366](https://github.com/AndyRKeys/MyPortfolioSite/issues/366)

### Summary

Observability and deploy-hardening release. Adds a frontend error logger with alert emails, automated CSP scanning on every deploy, backend startup env validation, and unified bash deploy scripts with normalised test reporting. Fixes travel card 404s caused by relative `media_url` paths, browser-extension noise polluting the error table, and a CORS smoke check that wrote live DB entries on every deploy.

### Features

**Frontend error logger (#333, #334, #336)**

- feat(#333): `error-logger.js` captures uncaught JS errors, resource-load failures, unhandled promise rejections, CSP violations, and `console.error`/`console.warn` calls; reports to `POST /api/debug/errors`, persisted to `client_errors` table, surfaced in admin stats panel
- feat(#333): admin alert email when 20+ frontend errors arrive within 15 minutes (`ERROR_ALERT_THRESHOLD` / `ERROR_ALERT_WINDOW_MS`); in-memory cooldown prevents repeated emails during sustained storms
- feat(#334): failed error sends buffered in `localStorage` and flushed on next page load — delivery resilient across page navigations
- feat(#336): request-ID correlation — `X-Request-Id` links every frontend error report to the exact backend log line for the same page view

**Backend startup env validation (#357)**

- feat(#357): `backend/utils/validateEnv.js` asserts every required env var at startup via `validateEnvOrExit()`; logs each missing var and exits 1, triggering deploy rollback instead of serving traffic with broken config
- feat(#357): CORS smoke check added to regression suite — `GET /api/health` with `Origin: https://<SITE_HOST>` must succeed; catches the case where `SITE_HOST` is absent in the container

**CSP scanning on every deploy (#341, #342)**

- feat(#341): `test-csp-violations.js` loads all served pages (`/`, `/blog/`, `/travel/`, `/login/`, `/admin/`, `/setup/`) in Puppeteer after each deploy, flags any `securitypolicyviolation` event; warn-only with machine-parseable `[csp-violations]` summary line in the deploy report
- feat(#342): `test-admin-e2e-csp.js` mints a JWT, injects it into `localStorage.adminToken`, loads `/admin/`, and drives Nominatim geocode interactions — catches auth-path CSP breaks like the original #330 incident

**Dev hostname redirect (#358)**

- feat(#358): `dev.andykeys.me:443` now redirects to `dev.andykeys.me:3001` via a prod-nginx `server` block, eliminating the port-confusion support burden

**Vitest coverage (#335)**

- feat(#335): upload, cv, and debug route test coverage — auth gating, MIME filtering, size limits, private-info scan warnings, error ingestion/persistence, pagination, sanitisation; posts tests extended with INSERT (201), PUT 404, and DELETE flows
- fix(#335): `cv.js` `MulterError` now correctly returns 400 (was 500) via multer callback pattern

**Unified deploy scripts (#300)**

- feat(#300): `dev-deploy.sh` and `prod-deploy.sh` merged into `deploy.sh --env dev|prod`; env-specific behaviour gated by feature flags; PowerShell wrappers updated to match

**Project structure reorg (#307)**

- feat(#307): HTML pages moved into feature subfolders (`blog/`, `travel/`, `admin/`, `login/`, `setup/`) for clean URLs; `resources/java/` renamed to `resources/js/`; all internal links and magic-link email URL updated; Nginx `try_files` handles directory routing with no config changes

### Bug Fixes

- fix(#266, #267): `buildPublicTravelCard` and `buildPostCard` in `resources/js/utils/dom.js` now normalise any bare relative `media_url` by prepending `/`, preventing a 404 at `/travel/resources/img/placeholder-transparent.png` (resolved relative to the travel page path) that error-logger captured on every travel page load
- fix(#356): browser-extension errors (`chrome-extension://`, `moz-extension://`, `safari-extension://`) filtered before reaching `/api/debug/errors`; deploy-time Puppeteer tests intercept and mock `POST /api/debug/errors` so headless-Chromium noise (`Couldn't load fs/zlib`) never writes to `client_errors` or triggers false alert emails
- fix(#360): `POST /api/debug/csp-violations` handler made `async` for CodeQL rate-limit pattern recognition
- fix(#351): deploy script exits with a clear error if run as `sudo`, preventing file ownership corruption in the repo directory
- fix(#352): deploy creates the backup directory, installs the cron job, and takes an initial DB dump on first provision if none exists

### Security

- security(#337): `Reporting-Endpoints` header and CSP `report-to` directive added alongside deprecated `report-uri` — both present during transition
- security(#337): debug endpoint rate limiting migrated to DB-backed `createRateLimiter`, consistent with auth/contact limiters and surviving container restarts
- security(#321): `qs` dependency bumped — resolves upstream prototype-pollution advisory
- docs(#339): CSP maintenance is now a standing dev-cycle rule — any PR adding/moving an external resource must update `scripts/config/nginx-security-headers.conf` in the same PR; documented in `docs/AI.md`, `CLAUDE.md`, and the PR template checklist

### Deploy Test Reporting (#366)

All five deploy test phases now emit consistent `suite= tests= passed= failed=` counts in the deploy report:

- **vitest** — counts read from json reporter output file (immune to text-summary format drift)
- **error-logger** — Puppeteer page-load checks for `[error-logger] Initializing`
- **error-logger-contracts** — API contract checks for `POST /api/debug/errors` and `GET /api/debug/errors`
- **csp-violations** — browser CSP scan across all public pages
- **regression** — server-side curl smoke suite

DEPLOY COMPLETE banner moved to after the report box so the structured report is the final machine-readable output.

### Documentation

- `docs/INFRASTRUCTURE.md` — server health monitoring section updated to reflect Glances integration is live but HA dashboard/alerting configuration is pending (#370)
- `docs/TESTING.md` — Puppeteer scripts table updated; rule added that new page-loading scripts must intercept and mock `/api/debug/errors` before `page.goto()`; CORS smoke check references `GET /api/health`

### Breaking Changes / Deployment Notes

- `ERROR_ALERT_THRESHOLD` and `ERROR_ALERT_WINDOW_MS` env vars are optional (defaults: 20 errors / 15 min); add to `.env` only to tune
- `deploy.sh --env dev|prod` replaces `dev-deploy.sh` / `prod-deploy.sh`; PowerShell wrappers call the new script automatically
- Clean URL paths for feature subfolders (`/blog/`, `/travel/`, `/admin/`, `/login/`, `/setup/`) require Nginx `try_files` — no Nginx config change needed as existing templates already handle this
- No DB schema changes required

---

## Release 2026-05-11 — Docker CE Migration

**Released:** 2026-05-11
**Branch:** release/2026-05-11
**Closes:** [#221](https://github.com/AndyRKeys/MyPortfolioSite/issues/221), [#213](https://github.com/AndyRKeys/MyPortfolioSite/issues/213)

### Summary

Migrates both the dev and prod servers from snap-based Docker to Docker CE (apt), eliminating the AppArmor `permission denied` errors that caused repeated deploy failures. Aligns the prod deploy script with the dev deploy script via a new shared library, and restructures the infrastructure docs into per-environment files.

### Scripts

- **`scripts/setup/migrate-from-snap-docker.sh`** — guided interactive migration: inventory, env backup, stop stacks, stop snap daemon, install Docker CE, add user to docker group, recreate stacks, optionally remove snap
- **`scripts/setup/docker-migration-inventory.sh`** — non-destructive host inspection; logs snap vs apt Docker, data dirs, conflicting services, port usage
- **`scripts/setup/docker-env-discovery.sh`** — locates dev/prod project roots and `.env` files
- **`scripts/setup/docker-env-backup.sh`** — backs up and restores dev/prod `.env` files to `~/docker-migration-backup/<timestamp>/`
- **`scripts/setup/docker-migration-checklist.sh`** — captures Docker volume/network/container state before migration
- **`scripts/deploy/deploy-lib.sh`** — new shared library used by both `dev-deploy.sh` and `prod-deploy.sh`; provides coloured logging, prerequisite checks, `.env` validation (placeholder detection, length checks), `compose_up_with_rollback`, and `wait_for_health`
- **`scripts/deploy/dev-deploy.sh`** + **`dev-deploy.ps1`** — rewritten to use `deploy-lib.sh`; replaces old `dev-server-deploy.sh`
- **`scripts/deploy/prod-deploy.sh`** — rewritten to use `deploy-lib.sh`; now matches dev deploy in terms of env validation, structured phase logging, and automatic rollback

### Documentation

- **`docs/INFRASTRUCTURE.md`** — slimmed down to host-level concerns only (hardware, Dropbear disk unlock, shared backup strategy, generic troubleshooting); points to per-environment docs
- **`docs/DEV_ENVIRONMENT.md`** *(new)* — dev environment setup, compose file, ports, env vars, deploy entry points, useful commands, troubleshooting
- **`docs/PROD_ENVIRONMENT.md`** *(new)* — production environment setup, compose file, SSL, env vars, deploy entry points, operational commands
- **`docs/DOCKER_MIGRATION.md`** *(new)* — explains the snap vs apt situation, migration script walkthrough, recommended 7-step sequence, and post-migration checks
- **`docs/DEV_SERVER_SETUP.md`** — updated to reflect HTTP-only dev environment (no self-signed cert); references new `DOCKER_MIGRATION.md`

### Migration performed on live server

On 2026-05-11, `ak-home-server` was migrated from snap Docker to Docker CE:

1. Ran `migrate-from-snap-docker.sh` — inventoried host, backed up `.env` files, stopped both stacks, stopped `snap.docker.dockerd`
2. Docker CE 29.4.3 confirmed installed via apt; daemon started via `systemctl start/restart docker.socket docker`
3. Prod stack brought up: `docker compose -f docker-compose.prod.yml up -d --build` ✓
4. Dev stack brought up: `docker compose -f docker-compose.dev-server.yml up -d --build` ✓
5. Both stacks confirmed healthy via `docker ps` and `curl` health checks
6. Duplicate Docker apt source removed; `sudo snap remove --purge docker` completed

| Stack | Health check | Result |
|---|---|---|
| Prod | `curl http://localhost/health` | 301 → HTTPS (expected) ✓ |
| Dev | `curl http://localhost:3001/health` | Security headers returned ✓ |

### Breaking Changes / Deployment Notes

- Deploy scripts renamed: `dev-server-deploy.sh` → `dev-deploy.sh`, `dev-server-deploy.ps1` → `dev-deploy.ps1`
- Docker via snap is no longer supported on this project; use Docker CE (apt) only
- No application code changes; no DB migration required

---

## Release 2026-06-10

**Released:** 2026-06-10  
**Branch:** release/2026-06-10  
**PR:** #206  
**Closes:** #159

### Features

**Dev environment on Ubuntu Server — LAN-only, port 3001 (PR #201)**

- feat(#159): `docker-compose.dev-server.yml` — separate Docker stack running the `dev` branch alongside production; services: `postgres-dev` (`portfolio_dev` DB), `backend-dev` (port 8081 internal), `nginx-dev` (port 3001, LAN-only)
- feat(#159): `scripts/config/nginx-dev-server.conf.template` — HTTP-only nginx on port 3001 with full security headers (CSP, X-Frame-Options, Referrer-Policy, Permissions-Policy)
- feat(#159): `.env.dev-server.example` — env template documenting `LAN_IP`, separate DB and JWT secrets, and WebAuthn origin pointing at `http://<LAN_IP>:3001`
- feat(#159): `scripts/deploy/dev-server-deploy.sh` — unified setup and deploy script; handles first-time clone, `.env` creation and validation (required vars, placeholder detection, JWT length, WebAuthn consistency), UFW check, git update with rollback on failure, Docker build, health polling with auto log-dump, and deploy summary
- feat(#159): `scripts/deploy/dev-server-deploy.ps1` — Windows PowerShell wrapper; SSHes into `ak-home-server` and invokes the bash deploy script (mirrors `prod-deploy.ps1` pattern)
- docs(#159): `docs/DEV_SERVER_SETUP.md` — first-time setup guide: find LAN IP, open UFW port, run the deploy script (3 steps; script handles the rest)
- docs(#159): `docs/INFRASTRUCTURE.md` — new dev server section and updated 3-way environment comparison table (prod / dev-server / local)

### Breaking Changes / Deployment Notes

- No changes to production — the dev stack is fully isolated (separate compose file, DB, ports, and repo directory `~/MyPortfolioSite-dev`)
- No backend restart or DB migration required for the live site
- To start the dev environment on the server for the first time: open UFW port 3001, then run `dev-server-deploy.ps1` from Windows (or the bash script directly on the server)

---

## Release 2026-05-09-2

**Released:** 2026-05-09  
**Branch:** release/2026-05-09-2  
**PR:** #204  
**Closes:** #197

### Bug Fixes

**Content Security Policy fix (PR #198)**

- fix(#197): extract inline scripts to external modules to satisfy CSP (`admin-init.js`, `login-init.js`)
- fix(#197): add `cdn.jsdelivr.net` to CSP `script-src` (Leaflet maps dependency)
- fix(#197): update `API_BASE` handling and add CSP policy headers
- fix(#197): add `.gitattributes` to enforce LF line endings for shell scripts
- fix(#197): normalise `Test-Regression.ps1` line endings in git object
- fix(#197): add security headers check to regression test suite
- fix(#197): pipe security debug script via bash stdin to avoid Windows path issues

### Breaking Changes / Deployment Notes

- None — frontend changes only; no backend restart or DB migration required

---

## Release 2026-05-09-docs

**Released:** 2026-05-09  
**Branch:** release/2026-05-09-docs  
**PR:** #191

### Ops

- ops: expand `scripts/ops/gather-infrastructure-info.sh` with comprehensive system checks — CPU, memory, disk, Docker container status, network interfaces, cron jobs, and service health

### Breaking Changes / Deployment Notes

- None — ops script only; no application changes

---

## Release 2026-05-09

**Released:** 2026-05-09  
**Branch:** release/2026-05-09-docs  
**PR:** #189  
**Closes:** #182, #186

### Docs / Ops

- docs(#182): `docs/DEPLOYMENT_LESSONS_LEARNED.md` — post-migration lessons learned from the 2026-05-07 Docker Compose production migration; pre-deployment checklist with detailed server setup procedures
- ops(#186): `scripts/ops/gather-infrastructure-info.sh` — automated server information gathering script for documentation and diagnostics
- docs(#186): `docs/INFRASTRUCTURE.md` updated with verified server inventory (sensitive details replaced with placeholders)

### Breaking Changes / Deployment Notes

- None — documentation and ops scripts only; no application changes

---

## Release 2026-05-07

**Released:** 2026-05-07  
**Branch:** release/2026-05-07  
**PR:** #180  
**Closes:** #163, #164, #165, #167, #168, #170, #171, #172

### Features & Improvements

**Infrastructure Quick Wins (PR #177)**

- feat(#163): `/api/health` endpoint returns status + DB connectivity + uptime + version
- security: MIME sniffing prevention, clickjacking protection, Referrer-Policy, Permissions-Policy headers
- docs(#167): `docs/INFRASTRUCTURE.md` — server layout, service architecture, operational procedures, troubleshooting, Dropbear remote decryption workflow
- docs(#168): `docs/ARCHITECTURE.md` — system diagram, request flows, file structure, data flow examples

**Docker Compose Production Migration (PR #179)**

- feat(#165): `docker-compose.prod.yml` — production-grade containerization with postgres, backend (prod target), nginx, named volumes, SSL cert mounting
- feat(#165): Production architecture now entirely containerized: postgres 16, Node.js backend, nginx reverse proxy
- feat(#171): `scripts/deploy/server-setup.sh` — one-shot Ubuntu Server LTS initialization script
  - Installs Docker + docker-compose, certbot, rclone, hardens SSH, creates `.env`, provisions SSL cert, starts services, configures cron jobs
  - Includes Dropbear SSH in initramfs for remote disk decryption on reboot
- feat(#164): `scripts/backup/db-backup.sh` — automated daily PostgreSQL backups with 7-day local rotation
- feat(#164): `scripts/backup/db-restore.sh` — interactive database restoration from any backup file
- feat(#172): `scripts/backup/offsite-sync.sh` — Rclone sync to Backblaze B2 with 30-day DB retention
- feat(#172): `scripts/backup/certbot-renew.sh` — SSL certificate renewal without downtime (nginx container management)
- feat(#171): `.env.example` — production environment template for Docker Compose
- feat(#171): Dropbear SSH in initramfs for remote unlocking of LUKS-encrypted disks on server reboot
- fix(#179): `prod-deploy.sh` rewritten for Docker Compose — git fetch/reset, `docker compose up -d --build`, health checks (backend + HTTP + HTTPS)
- fix(#179): SSH deploy target hostname changed from `portfolio-server` to `ak-home-server`
- fix(#152): Nginx template path bug — `scripts/nginx-local.conf.template` → `scripts/config/nginx-local.conf.template` in docker-compose.yml
- chore(#170): `test-results/` directory removed from version control, added to `.gitignore`

### Breaking Changes / Deployment Notes

**⚠️ MAJOR: Docker Compose production deployment**

- Production now runs entirely via Docker Compose instead of PM2 on host
- No more system-level PostgreSQL, Nginx, or Node.js services
- Requires fresh server setup via `scripts/deploy/server-setup.sh` on Ubuntu Server LTS 22.04+
- `.env` file at repo root (loaded by docker-compose) replaces per-service configuration
- Uploads stored in named volume `uploads_data` instead of host directory
- Backups automated via cron: `db-backup.sh` at 02:00 daily, `certbot-renew.sh` monthly
- SSL certificates must be provisioned via Let's Encrypt (certbot) on initial setup
- Rollback syntax unchanged: `bash prod-deploy.sh --rollback <sha>`

### Migration Path

1. Provision fresh Ubuntu Server LTS 22.04+ (or later)
2. Run `scripts/deploy/server-setup.sh` — handles Docker, certbot, rclone, cron, initial deploy
3. For disk encryption on reboot: `ssh -p 2222 root@ak-home-server; cryptroot-unlock; <enter passphrase>`
4. Subsequent deploys via `./prod-deploy.ps1` from Windows (or `bash prod-deploy.sh` on server directly)

---

## 🔥 Hotfix 2026-05-06 (PR #144)

**Released:** 2026-05-06  
**Branch:** hotfix/duplicate-initDeploySection  
**PR:** #144

### Bug Fixes

- fix(#144): remove duplicate `initDeploySection()` declaration in `admin.js` — caused a fatal `SyntaxError` in ES module strict mode, breaking every admin panel section on page load
- Root cause: bad merge conflict resolution in `release/2026-05-05-2` kept both the old and new versions of the function

### Breaking Changes / Deployment Notes

- None — frontend-only fix; no backend restart or DB changes required

---

## 🔥 Hotfix 2026-05-06 (PR #140)

**Released:** 2026-05-06  
**Branch:** hotfix/deploy-section-missing  
**PR:** #140

### Bug Fixes

- fix(#140): restore missing deployment section HTML in `admin.html` — the deployment panel tab content was absent after the `release/2026-05-05-2` merge, making the deploy console inaccessible

### Breaking Changes / Deployment Notes

- None — frontend-only fix; no backend restart or DB changes required

---

## 2026-05-05-2

**Released:** 2026-05-05  
**Branch:** release/2026-05-05-2  
**PR:** #126

### Features

- feat(#129): git fetch button in deployment panel — retrieves latest commits from remote before deploying
- feat(#129): `POST /api/deploy/fetch` endpoint with SSE streaming output
- feat(#100): contact form dev stub — returns `{ success: true }` in local dev when SMTP not configured; returns 503 in production
- chore: `Seed-DevData.ps1` development database seeding script
- chore(#130): `docs/DEPENDENCIES.md` — architectural guidance for adding, updating, and removing packages
- chore(#130): `Test-Regression.ps1` — baseline regression test script extracted from per-PR test harnesses
- chore(#130): all root-level docs consolidated under `docs/`

### Bug Fixes

- fix(#123): deploy script uses `git reset --hard` instead of `git pull` to prevent local change conflicts
- fix(#94): blog and travel admin clear buttons now show confirmation prompt before resetting
- fix(#93, #95): date slicing — travel and blog edit forms now correctly populate date fields
- fix(#108): visit counters missing on admin stats panel
- fix: `$Host` reserved variable error in `prod-deploy.ps1` — renamed to `$Hostname`

### Breaking Changes / Deployment Notes

- None — `npm install` runs automatically in the deploy script if `package.json` changed

---

## 2026-05-05

**Released:** 2026-05-05  
**Branch:** release/2026-05-05  
**PR:** #113

### Features

- feat(#98, #117): admin deployment panel with live status, deploy history, and rollback capability
- feat(#98): `POST /api/deploy/` — SSE-streaming deploy endpoint
- feat(#98): `POST /api/deploy/rollback` — rollback to a previous commit
- feat(#98): `GET /api/deploy/status` — current HEAD vs remote comparison
- feat(#98): `GET /api/deploy/history` — deploy log and recent commits
- chore: `backend/utils/shell.js` — shared spawn utilities for streaming child processes

### Bug Fixes

- fix(#118): unhandled `spawn` error (`ENOENT`) when git not available in dev — backend no longer crashes
- fix(#118): deploy endpoints gracefully degrade when git unavailable rather than returning 500

### Breaking Changes / Deployment Notes

- None — deploy script handles `npm install` automatically

---

## 2026-05-04-2

**Released:** 2026-05-04  
**Branch:** release/2026-05-04-2  
**PR:** #114

### Features

- feat(#97): automated testing — Vitest + Supertest integration suite wired into the backend container (`npm test`)
- feat(#101): CV management — `GET /api/cv/exists`, `GET /api/cv`, `POST /api/cv`, `DELETE /api/cv`; multer PDF-only upload (5 MB cap); pdf-parse private-content scan with warnings modal in admin UI
- feat(#110): CV download button on `index.html` — hidden when no CV present, fetched via blob URL, updates reactively on `visibilitychange` without a page reload

### Bug Fixes

- fix(#93): travel edit form — `visit_date` sliced to `YYYY-MM-DD` before populating the date input
- fix(#95): blog edit form — `loadPostForEdit` converted to `async/await` so `post_date` and `body_markdown` always populate before user interaction; new post defaults date to today

### Process / Docs

- docs(AI.md): documentation hygiene rule — stale paths and added/removed files must be updated in the same commit
- docs(STYLE_GUIDE.md): section-header comment convention (`// ── Label`); stale test script paths corrected
- docs(README.md): AI onboarding prompt section added
- test(Test-PR107.ps1): idempotent CV cleanup step before empty-CV 404 assertion to prevent false failures on repeat runs

### Breaking Changes / Deployment Notes

- `pdf-parse` npm dependency added — run `npm install` inside the backend container after deploy
- CV uploads are stored at `uploads/cv.pdf` on the server — ensure the `uploads/` directory exists and is writable by the Node process

### Known Issues

- #100: contact form returns 500 in dev — SMTP credentials not configured; fails open, no data lost
- #111: CV private-content scanner does not detect phone numbers or home addresses — manual redaction required until resolved

---
