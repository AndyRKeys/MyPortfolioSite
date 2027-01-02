# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

---

## Quick Orientation (2 minutes)

**What is this?** A personal portfolio site at andykeys.me — blog, travel posts, admin console for managing content, and AI lab experiments. Self-hosted on an Ubuntu Server (`ak-home-server`, a repurposed gaming PC); the original Raspberry Pi has been retired. See `docs/TERMINOLOGY.md` for canonical names.

**Tech stack:**

- Frontend: vanilla JS/HTML/CSS (no build step); jQuery was fully removed in #389
- Backend: Node.js/Express (ES modules), WebAuthn + JWT auth
- Database: PostgreSQL
- Web server: Nginx (reverse proxy + static files)
- Dev: Docker Compose (backend + postgres + nginx all containerised)
- AI pair programmer: Claude Sonnet via Anthropic API

**Key files:**

- `backend/server.js` — startup (env validation, migrations, listen); `backend/app.js` — Express app, middleware, route registration
- `backend/routes/` — API endpoints (auth, posts, travel, deploy, etc.)
- `backend/db/schema.sql` — PostgreSQL schema (idempotent, uses IF NOT EXISTS)
- `resources/js/` — frontend ES modules (one per feature: script.js, blog.js, travel.js, admin.js, etc.)
- `docs/AI.md` — your working instructions (scope, commits, documentation, code style)
- `docker-compose.yml` — local dev setup; prod uses same file with .env.prod overrides

---

## Before You Start

1. **Read the onboarding docs in this order:**
   - README.md — architecture, local setup, branching, deployment
   - docs/AI.md — working instructions, scope discipline, commit conventions
   - docs/STYLE_GUIDE.md — naming, code patterns, button variants
   - docs/TESTING.md — test suite, how to run, PR smoke tests
   - docs/DATABASE.md — schema reference
   - docs/SECURITY.md — auth model, JWT, threat model
   - docs/DEPENDENCIES.md — dependency rules
   - docs/TERMINOLOGY.md — canonical names (host, environments, services, branches)

2. **Project orientation:**
   - Branching: `main` (prod) ← `dev` (integration) ← `feature/issue-N-*` (your work)
   - Code style: ES modules on frontend, parameterised queries always, imperative commit messages
   - No build step — frontend is vanilla JS with imports; Nginx serves directly
   - All tests run in Docker: `docker compose exec backend npm test` or use dev-local.ps1

3. **Current state:** See `docs/PROJECT_ASSESSMENT.md` and `docs/ROADMAP.md` for what's working, what's fragile, and what's planned.

---

## Common Commands

### Local Development (Docker — Recommended)

```powershell
# Start all services (backend, postgres, nginx)
. scripts\dev\dev-local.ps1 up

# Run tests
. scripts\dev\dev-local.ps1 test

# Stop services (DB persists)
. scripts\dev\dev-local.ps1 down

# Full reset (wipes local DB)
. scripts\dev\dev-local.ps1 reset

# View backend logs
. scripts\dev\dev-local.ps1 logs

# Open psql shell into dev DB
. scripts\dev\dev-local.ps1 db

# Run tests with coverage
. scripts\dev\dev-local.ps1 test:coverage
```

### Testing

```bash
# Inside the running backend container:
npm test                          # Full suite
npm test -- tests/routes/posts    # Single file
npm test -- --reporter=verbose    # Verbose output

# From Windows (runs inside container):
. scripts\dev\dev-local.ps1 test

# Smoke tests for a PR (regression runs automatically post-deploy; run PR-specific tests from Windows):
.\scripts\tests\Test-PR581.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure
# Note: dev.andykeys.me resolves from Windows/external only. On the server itself use https://localhost:3001 -k
```

### Git Workflow

```bash
# Start new work
git checkout dev
git pull origin dev
git checkout -b fix/issue-N-short-description

# Commit (follow style: imperative, short summary, Co-Authored-By footer)
git add <files>
git commit -m "fix: correct nginx template path

The volume mount in docker-compose.yml pointed to a non-existent path.
Files moved to scripts/config/ in #130 but compose file wasn't updated.

Co-Authored-By: <actual model name> <noreply@anthropic.com>"

# SECURITY work may run in parallel only when it doesn't overlap:
# each security branch declares its files and behaviour up front;
# no two share a file (except adding own sections to docs, styles.css,
# test-admin-e2e.js), and only one at a time may touch the shared
# security core (routes/auth.js, middleware/authenticate.js,
# utils/serviceToken.js, JWT/session/passkey handling, rate limiters,
# nginx-security-headers.conf, .env/secret handling). Dev deploys and
# merges of security PRs stay one at a time: each later one is updated
# from the new dev and re-tested before it merges. Full rule: docs/AI.md.
# Ops/infra and other work may parallelise freely.

# Push and create PR
# PR creation is the DEFAULT: once the branch is pushed and the work is
# complete, open the PR to dev automatically — do not ask first. You still
# never merge it (owner reviews + merges). Skip only if explicitly told to,
# or the work is incomplete/experimental (and say so).
git push -u origin fix/issue-N-short-description
gh pr create --base dev --title "Title" --body "Description. Refs #N"
# Use Refs, never Closes/Fixes/Resolves (PR body or squash message): dev is
# the default branch, so a closing keyword closes the issue on merge, before
# the release. Only the release commit, the release PR's squash message and
# the post-release main → dev sync PR carry Closes lines, so issues close
# when the release reaches dev (#729; docs/AI.md → Release to Production).

# After opening the PR, also recommend a ready-to-copy squash commit
# message (fenced code block: imperative ≤50-char summary, blank line,
# short why/what body, Co-Authored-By footer). Repo squash-merges, so
# this becomes the permanent history entry — owner pastes it on merge.

# After review, merge to dev (user does this, not you)
# User will then create a release PR: dev → main for deploy
```

**Every PR must use and fully fill in the template at `.github/pull_request_template.md`** — summary, changes, detailed test plan, smoke test section, and documentation checklist (including ops docs). Treat any unchecked or "N/A" box as a deliberate decision that needs to be correct.

**Issue labelling (AI-managed):**

- **State labels**
  - When starting work on an issue: apply the `in progress` label.
  - When opening a PR to `dev` for that issue: switch the label to `awaiting review`.
  - After the PR is merged to `dev` but before it is released to `main`: switch the label to `awaiting release`.
  - After the change is deployed to production (release PR merged to `main`): switch the label to `released`. The post-release sync PR's `Closes` lines close it; close it by hand if it is still open.
- **Type labels** (add all that apply)
  - `bug` / `feature` — based on the issue template or description.
  - `security`, `auth` — auth, WebAuthn, JWT, token, crypto, or sensitive data handling changes.
  - `ops` — deployment scripts, Docker/Compose, CI/test pipeline, server/infra changes.
  - `documentation` — docs-only or docs-heavy work (CHANGELOG, SECURITY, AI/CLAUDE, TESTING, RUNBOOK, etc.).
  - `workflow`, `meta` — process, templates, automation, AI instructions.
  - `high priority` — issues explicitly called out as urgent or blocking.
  - `regression` — re-breaks of previously fixed behaviour, or bugs primarily caught by regression tests.
  - `UI` — CSS/HTML/JS changes that primarily affect layout, styling, or interaction.

### Deployment (From Windows)

```powershell
# (Not for agents — user triggers this, we just ensure code is ready)
.\scripts\deploy\prod-deploy.ps1
```

---

## Architecture & Key Concepts

### Frontend Architecture

No build step. HTML pages load ES modules directly via `<script type="module">`.

**Frontend JS structure:**

- `resources/js/config.js` — exports `API_BASE` (`'/api'` in all environments; nginx proxies to the backend)
- `resources/js/script.js` — homepage only: GitHub widget, contact form, home visit counter
- `resources/js/blog.js` — blog listing page
- `resources/js/travel.js` — travel listing page (map, cards, timeline, lightbox)
- `resources/js/admin.js` — entry point for the admin dashboard (`admin/index.html`); each other admin page has its own `resources/js/admin-<page>-page.js`
- `resources/js/admin/` — feature modules used by those entry points: `posts.js`, `travel.js`, `ai-blog.js`, `ai-drafts.js` (nightly AI drafts card and Draft now button, #605, #696), `deploy.js`, `ai-lab.js`, `cv.js`, `activity.js`, `auth.js`, `passkeys.js`, `push.js` (push notifications on Settings, #549), `trips-model-settings.js` (the Trips email reading card on Settings, #772), `stats.js`, `api-request.js` (the fetch-with-JWT helper shared by Workspace and Trips); Workspace modules in `admin/workspace/`; Trips modules in `admin/trips/` (#731: `list.js`, `trip.js`, `timeline.js`, `map.js`, `booking-editor.js`, `segment-editor.js` (one segment's card in the booking form, #768), `days.js` (bookings as days: stay nights, day lines, all-day and timed rows; no DOM, #768), `plan.js` (what matters now: moments, the lead card's rules, gaps, At a glance counts, the list's hero; no DOM, #759), `next-card.js` (draws the lead card, Later today and Rest of the trip, #759), `glance.js` (draws the gap notices and At a glance, #759), `format.js`, `api.js`, `mail-log.js` for Forwarded emails)
- `resources/js/utils/` — shared utilities (escapeHtml, formatVisitDate, buildTimelineItem, etc.)
- `resources/js/pwa.js` — on every page: registers the service worker, owns the install prompt (#549); `sw.js` (root) is the worker, `resources/js/sw-rules.js` decides what it may cache (never admin or authenticated responses), `resources/js/sw-push.js` shows pushes and opens their page on a tap (#549), `resources/js/safe-path.js` is the one same-site check for taps and the login page's `?next=`, `offline.html` + `resources/js/offline.js` the offline page

**Key pattern:** vanilla DOM APIs and fetch throughout — jQuery was fully removed in #389.

**Shared utilities are intentional tech debt paydown** — they exist because earlier sessions paid down this debt. Reuse them.

### Backend Architecture

`backend/app.js` builds the Express app (middleware, route registration); `backend/server.js` validates env, runs migrations and starts it. Routes are well-separated by concern.

**Key routes:**

- `backend/routes/auth.js` (21KB) — WebAuthn registration/auth, JWT issuance, email magic links, passkey verification. Highest-risk route to modify.
- `backend/routes/posts.js` — blog CRUD
- `backend/routes/travel.js` — travel CRUD, bulk photo upload, import
- `backend/routes/deploy.js` — deployment triggers (gated by auth), rollback, status
- `backend/routes/upload.js` — photo/video upload; `backend/routes/cv.js` — CV upload and versions
- `backend/routes/push.js` — push notifications (#549): VAPID public key, subscribe/unsubscribe, devices, test, the Login alerts switch (admin JWT, rate limited, `no-store`, audited with label and host only; the sender and endpoint allow-list are `utils/push.js`)
- `backend/routes/ai-lab.js` — admin AI Lab (#642): wake/new/resume/close/kill the host's Claude session through the `~/ai-lab-queue` folder (admin JWT, rate limited, audited; titles never logged)
- `backend/routes/ai-blog.js` — AI dev blog CRUD, Generate with AI (`POST /generate` answers 202 `{ jobId }` and the page polls `GET /generate/:jobId`, jobs in memory via `utils/aiGenerateJobs.js`, #703), `GET`/`PUT /schedule` for the nightly drafts switch and time (#605) and `POST /schedule/run-now` for the Draft now button (#696; the job itself is `backend/scheduler.js`, settings in `app_settings` via `utils/aiDraftsSettings.js`, commits and real dev-day numbers from `origin/dev` via `utils/aiDraftsCommits.js`)
- `search.js`, `github.js`, `stats.js`, `audit.js`, `debug.js` — search, GitHub activity, stats, audit log, client error reports
- `backend/routes/workspace/` — admin Workspace (#548): `tasks.js`, `notes.js` (#550, Markdown notes; never in `/api/search`), `snippets.js` and `bookmarks.js` (#551; bookmark links http/https only, never fetched by the server), `routines.js` (#552; recurring chores that make tasks, plus `run-now`; the daily job is `utils/routinesJob.js`, registered via `scheduler.js`), `tags.js` (tags shared by every Workspace app), counts in `index.js`
- `backend/routes/trips.js` — admin Trips (#731): trips and their bookings (flight, transport, stay, car, activity, tour, other), each booking a list of 1–60 segments (#768: a flight leg, a night's stay, a tour stop), each segment's start and end a local date, an optional local time and an IANA zone, and a booking's day lines (`days`) on the booking; drafts, `POST /bookings/:id/accept` and `POST /bookings/:id/shift` (Shift dates: every segment moves by ±1–366 days). Admin JWT, rate limited, `no-store` reads, audited with ids, the booking type and counts only; never in `/api/search`, never cached by the service worker. Queries in `utils/trips.js` (bookings with their segments, #768: the segment-list replace and Shift dates), segment helpers (nights a stay covers, day numbers, segment titles) in `utils/tripSegments.js`, local-time helpers in `utils/tripTime.js`, the airport table (IATA code → zone and map point, vendored in `backend/data/`) in `utils/airports.js`. `backend/routes/tripsMail.js` (mounted at `/api/trips/mail`, before `/trips`): the Forwarded emails list (`GET /log`, 30 days), `POST /check-now` and `POST /log/:id/reread` (Read again: the row becomes `requeued` and the next check adds a new draft), the last two under their own 6-a-minute limit that applies to the admin JWT; `GET`/`PUT`/`DELETE /settings` the trips model settings (#772: model, thinking, timeout, window; Settings → Trips email reading, `resources/js/admin/trips-model-settings.js`; stored in `app_settings` by `utils/tripsModelSettings.js`, the `TRIPS_OLLAMA_*` env values only the defaults, read once per mail check and by the bench, the viewer and the model smoke check)
- Push reminders (#549 part 3): `utils/reminders.js` (task reminders at their time on the due date, the morning summary and held routine/overdue events) run by the every-minute `utils/remindersJob.js` (registered via `scheduler.js`); each send is claimed once in `notification_sends` (`utils/notificationSends.js`); switches in `utils/pushSettings.js`
- Trips mail check (#731 part B): `utils/tripMailJob.js` (`runTripMailCheck`, every 5 minutes via `startTripMailJob()` in `server.js`) reads the Outlook Trips folder inside Inbox through Graph with `Mail.Read` (`utils/tripMailGraph.js`), checks the sender (`utils/tripMailSender.js`: `ADMIN_EMAIL` or `TRIPS_ALLOWED_SENDERS`, plus Outlook's DMARC/aligned DKIM result), reads the booking (`utils/tripMailExtract.js`: schema.org markup, else local Ollama, never Anthropic; `utils/tripMailAirports.js` reads airport codes from the email and reconciles them with the model's, `utils/tripMailDates.js` reads human-style dates, `utils/tripMailLegDates.js` asks the model once more for the dates of segments it gave only times for (each must be a date the email prints, flagged `date-check`; each leg judged on its own), a segment whose start date still can't be read is kept on a stand-in date flagged `date-missing`, a bad booking type is repaired from the segments (`type-guessed`), and a plain draft keeps what the model read that passes the checks (`model-unchecked`), `utils/tripMailTitle.js` builds titles from the fields, `utils/tripMailLink.js` is the Outlook link allow-list; #760: PDF attachments, fetched only after the sender check, are read in memory by `utils/tripMailPdf.js`, one sandboxed child process per PDF running `utils/tripMailPdfWorker.js` (pdfjs, Tesseract OCR for scans via `utils/tripMailOcr.js`), lines and headings rebuilt by `utils/tripMailPdfLines.js`, body and PDF text fitted to `TRIPS_OLLAMA_CTX` by `utils/tripMailText.js`, and the model given each PDF's travel blocks by `utils/tripMailPdfFocus.js`; #776: when the single question gives no booking (or fails), `utils/tripMailPasses.js` asks small focused questions instead: the tour reader `utils/tripMailTour.js` (one question per Day block at num_ctx 4096, at most 20 and 600 s, one tour booking), the flights pass `utils/tripMailPassFlights.js` (when its answer gives no legs, e-ticket flight blocks read in code by `utils/tripMailFlightBlocks.js`) and the items pass `utils/tripMailPassItems.js` (stays, cars, activities), each answer checked in code; on a read booking it only re-reads a short tour or fills a flight leg's empty date, time or code; the first pass call that throws stops the remaining passes and the email falls back as before) and saves each booking in it as a draft (#768: one email can hold several bookings, each with its segments), logged in `trip_mail_log` (90 days, `booking_count` drafts per email) with a `trip-mail` push. Never changes mail; `[trips/mail]` logs never carry a subject, reference or full sender; the test mail source is refused unless `DEPLOY_ENV=dev`. Dev-only scripts that read the real emails (guard shared in `backend/scripts/devOnly.js`): the redacted viewer `scripts/trip-mail-view.js` and the benchmark `scripts/trip-mail-bench.js` (#760: re-reads the emails of accepted bookings and scores the reader against them, counts only; matching and scoring in `utils/tripMailBench.js`)
- Trip reminders (#731): `utils/tripReminders.js` (a push before each timed segment of a confirmed booking, #768: never for a date-only segment or a stay inside a tour; check-in open for flights; trip lines, the tour day and "trip in N days" in the morning summary), run in the same every-minute tick; the tick asks `utils/tripZone.js` (`currentZone`) once for the zone the owner is in (the trip in progress, else Europe/London), and clock-time pushes (task reminders, the summary) follow it. `utils/reminderCommon.js` holds the parts both reminder files share (local clock, guarded send, outcome log lines)
- Deploy push (#549 part 3): `backend/scripts/send-deploy-push.js` (logic in `utils/deployReportPush.js`) is run by `send_deploy_report_push` in `scripts/deploy/deploy-lib-report.sh` right after the deploy email, report on stdin
- `backend/routes/contact.js` — contact form with nodemailer

**Middleware:**

- `backend/middleware/errorHandler.js` — catches and formats errors
- `backend/middleware/validate.js` — schema validation for request bodies
- JWT auth check: routes check for valid JWT before running

**Database:**

- `schema.sql` is the canonical schema reference: it initialises a new DB and is re-applied by every deploy. The backend itself applies only `db/migrations/`, so put each change in **both**
- Tables: users, passkeys, email_tokens, webauthn_challenges, posts (blog, travel and AI blog), post_media, cvs, page_visits, rate_limits, client_errors, app_settings, audit_log, push_subscriptions, notification_sends, trips, trip_bookings, trip_segments (+ view trip_segment_times), trip_mail_log, workspace_tasks, workspace_notes, workspace_snippets, workspace_bookmarks, workspace_routines, workspace_tags, workspace_item_tags, schema_migrations
- Migration runner: `db/migrate.js` applies numbered SQL files from `db/migrations/` on every boot; tracks applied files in `schema_migrations`; new DB changes go in a new numbered file

### Request Flow

1. **Public page load** → Nginx serves static HTML/CSS/JS → Browser runs ES module
2. **API call (public)** → Browser fetch → Nginx reverse-proxies `/api/*` to backend (port 8080 in docker-compose)
3. **API call (auth)** → Browser includes JWT in Authorization header → Backend validates JWT → Route executes

### Auth Model

- **First login:** No signup page (`/setup/` is retired, #282). Request a magic link for `ADMIN_EMAIL`, which creates the account → log in → register a passkey from the admin dashboard
- **Login:** User visits `/login/` → chooses passkey or email magic link → WebAuthn ceremony or email click → JWT issued
- **Protected routes:** Check `Authorization: Bearer <JWT>` header; JWT identifies the admin user

**JWT structure:**

- Signed with `JWT_SECRET` (backend only)
- 1-hour expiry by default (`JWT_EXPIRY`)
- Contains `id`, `email` and `username`
- Verified on every protected route

**Email magic links:**

- User requests link at `/api/auth/email/send`
- Backend generates random token, stores bcrypt hash in email_tokens table
- Email contains `/login/#token=<raw-token>` — in the URL fragment, so it never reaches server logs (#566)
- On click: `login.js` POSTs the token to `/api/auth/email/verify`; one atomic `UPDATE` matches it via `crypt(raw, stored_hash) = stored_hash` and marks it used
- Returns a JWT. Links last 15 minutes

### Admin Panel

One page per area under `admin/` (`index`, `posts`, `travel`, `ai-blog`, `media`, `deploy`, `ai-lab`, `stats`, `activity`, `settings`, `trips`, `trip`) plus `admin/workspace/` (`index`, `tasks`, `notes`, `snippets`, `bookmarks`, `routines`), with JS split across ES modules. Handles:

- Blog post CRUD (`admin/posts.js`)
- Travel memory CRUD (`admin/travel.js`)
- AI dev blog (`admin/ai-blog.js`)
- CV upload + file browser (`admin/cv.js`)
- Deployment console (`admin/deploy.js`)
- Stats and activity log (`admin/stats.js`, `admin/activity.js`)
- Auth / passkey management (`admin/auth.js`, `admin/passkeys.js`)
- Settings: passkeys, this device and push notifications (`admin/push.js`), and Trips email reading, the trips model settings (`admin/trips-model-settings.js`, #772)
- Workspace: tasks, Markdown notes (`notes.js`, `note-editor.js`, `markdown.js`), snippets, bookmarks and routines (`snippets.js`, `bookmarks.js`, `routines.js` on the shared `item-page.js` / `item-editor.js`), shared tags and the dashboard's Due now list (`admin/workspace/`)
- Trips (#731): the trip list with unfiled drafts (`trips.html`; #759: trip cards with status pills, the current trip as a hero on the phone), one trip's lead card, gaps and At a glance (#759; a phone layout below 700px), timeline (per segment, with stay nights and a tour's day lines), map (a marker per placed segment end, a dashed line per segment placed at both ends) and booking editor with its segment cards, Days and Shift dates (`trip.html`), modules in `admin/trips/`

`admin.js` and the `admin-*-page.js` files are thin entry points. **When modifying admin features, edit the relevant module file** — do not add logic to the entry points. Test CRUD flows for blog + travel after any admin change.

---

## Common Patterns & Conventions

### Code style

**Naming:**

- Camel case for JS variables and functions
- Kebab case for HTML IDs, CSS classes
- Underscore case for database columns (post_date, user_id, etc.)

**Button variants (CSS):**

- `.btn-primary` — large blue (0.8rem padding, 1.5rem horizontal)
- `.btn-secondary` — large outlined (same padding, transparent bg, border)
- `.btn-small` — compact dark (0.35rem padding, 0.85rem horizontal)
- `.btn-danger` — red modifier (use with size class: `class="btn-small btn-danger"`)

**Section headers (JS comments):**

```js
// ── Section name (two em-dashes, space, label, NO trailing fill)
function doSomething() { ... }
```

**Database:** Always parameterised queries. Never string concatenation.

```js
// Good
const result = await pool.query('SELECT * FROM posts WHERE id = $1', [postId]);
// Never
const result = await pool.query(`SELECT * FROM posts WHERE id = ${postId}`);
```

**DRY principle (Don't Repeat Yourself):**

- **Frontend:** Reuse utility functions from `resources/js/utils/`. Don't duplicate escapeHtml, formatDate, buildDOM patterns across modules.
- **Backend:** Extract common logic into middleware or route helpers. Don't repeat validation, error handling, or CORS logic.
- **Deployment scripts:** Shared helpers live in `scripts/deploy/deploy-lib.sh` (thin aggregator) and six sub-libraries (`deploy-lib-env.sh`, `deploy-lib-docker.sh`, `deploy-lib-health.sh`, `deploy-lib-tests.sh`, `deploy-lib-checks.sh`, `deploy-lib-report.sh`). Add new functions to whichever sub-lib matches their concern. Each `*-deploy.sh` focuses on environment-specific logic only. PowerShell wrappers (`.ps1`) are thin — mostly SSH + arg passing.
- **Configuration:** Use single source of truth for CSP headers (nginx-security-headers.conf), environment templates (.env.*.example), and docker-compose settings.
- **When you find the same code in two places, extract it into a shared location.** Examples:
  - Same validation logic → create a validator utility
  - Same nginx headers → consolidate into a snippet
  - Same deploy step → move to the appropriate deploy-lib-*.sh sub-library
  - Same HTML structure → extract to a shared template or builder function

### .env files

**Never read `.env` files directly.** A `permissions.deny` rule hard-blocks direct reads; a PreToolUse hook provides a fallback message. Both live in `.claude/settings.json`.

To inspect `.env` contents safely, use `redact_env` from `scripts/deploy/deploy-lib.sh` — keys matching `SECRET|TOKEN|PASS|KEY|REFRESH|CREDENTIAL|EMAIL|_ID` are shown as `[redacted]`, everything else passes through:

```bash
# Dev .env
bash -c 'source /home/modnar3/MyPortfolioSite-dev/scripts/deploy/deploy-lib.sh && redact_env /home/modnar3/MyPortfolioSite-dev/.env'

# Prod .env (even more sensitive — never read directly)
bash -c 'source /home/modnar3/MyPortfolioSite-dev/scripts/deploy/deploy-lib.sh && redact_env /home/modnar3/MyPortfolioSite/.env'
```

`.env.example` and `.env.dev-server.example` files are templates with no real secrets and can be read freely.

### Trip emails (owner's real bookings)

AI helpers may read forwarded trip emails **only** to debug trip extraction, **only** when the owner has asked for a problem to be looked into, and **only** through `backend/scripts/trip-mail-view.js` on dev (`docker compose exec backend node scripts/trip-mail-view.js <trip_mail_log id> [--extract] [--pdf]`). It is dev-only and print-only, and masks email addresses, phone numbers, card and account numbers and link query strings; names and booking references stay visible by the owner's choice. The one exception to "only when asked": while working on the trip mail reader, an AI helper may run the benchmark `backend/scripts/trip-mail-bench.js` on dev (`docker compose exec backend node scripts/trip-mail-bench.js [--ctx …] [--no-pdf] [--no-focus]`) without asking each time, because it prints scores and counts only (never a subject, value, reference, place, date or log id); the viewer still needs the owner's ask. Never read the mailbox any other way (no direct Graph calls, no other scripts), and never copy anything from an email into the repo, issues, PRs, commits, logs, memory or test fixtures: fixtures are made up in the same layout, and findings are described as patterns, not content. Full rule: [docs/AI.md](docs/AI.md) → Security.

### Debugging & Logging

**Build observability into every change — it is part of the implementation, not a follow-up.** Deployment bugs and blind debugging have been the biggest recent time sink (ops-first priority — `docs/ROADMAP.md` §3.5).

- Add structured log lines at meaningful decision points (entry, external-call outcomes, branch taken, failure reasons) — not just the happy path. Use a unique, greppable `[area] message — context` prefix.
- Log the *why* of a failure (error + relevant inputs + expectation), never secrets (`.env`, tokens, JWTs, hashes).
- A change isn't done until you can answer: "if this breaks in prod, how would we diagnose it from logs alone?" If you can't, add the logging before the PR.
- Deploy/infra changes: fail loud, not silent — surface orphan/port/env warnings as hard failures.
- Full rule: see **[docs/AI.md](docs/AI.md) → Debugging & Logging**.

### Testing

**Vitest suite:**

- `tests/` folder mirrors `backend/` structure
- Tests for middleware, validators, route handlers
- Run via `npm test` inside the backend container
- Coverage tracked; aim for routes and middleware, not 100% everywhere

**Dev sample data (per feature):** a feature that adds a new kind of owner-created content (a new items table) also adds samples to the dev seed (`backend/scripts/seed-data.js` + `SAMPLE_KINDS` in `backend/utils/devSeed.js`, `is_sample` column) in the same PR, safe on dev (nothing that sets off pushes or changes behaviour by itself), tested in `tests/db/devSeed.db.test.js`. Full rule: **[docs/AI.md](docs/AI.md) → Dev sample data for new features**.

**Smoke tests (per-PR):**

- `scripts/tests/test-regression.sh` — baseline (all basic flows); runs automatically post-deploy on the server
- `scripts/tests/Test-PRNNN.ps1` — specific PR tests (created as needed); run from Windows against dev server

**PR test plan rules (every PR that touches backend code):**

- Every step must include the **exact copy-paste command** — no assumed knowledge, no "run the usual command"
- Add a `# comment` above every command explaining what it verifies and why it matters for this PR
- State the **expected output** after each command so the tester knows pass vs fail at a glance
- Use correct compose file + service for the target env: dev server → `docker-compose.yml` in `~/MyPortfolioSite-dev`, services `backend` / `postgres`, DB `portfolio_dev`; local Docker → `docker-compose.local.yml`, services `backend` / `postgres`
- Where a step requires waiting (e.g. token expiry), provide a DB command to simulate it instead
- HTTP requests from Windows: use `curl.exe` PowerShell syntax; from inside a container or the server: plain `curl`
- Full rule: see **[docs/AI.md](docs/AI.md) → PR test plans must include**

### Documentation

**Docs must move in lockstep with code.** Keeping them accurate is part of the change, not a later clean-up.

**When to update docs (same PR):**

- Scripts are added, removed, or renamed
- Deploy / testing / operational workflows change (e.g. adding deploy-time Vitest or regression steps)
- Routes, APIs, or env vars are added or changed
- Any behaviour change that affects how someone develops, deploys, tests, or debugs the system

**What to update:**

- `README.md` — top-level workflow, script tables, command examples, directory trees
- `docs/AI.md` — working rules for AI helpers (scope, branching, testing expectations, documentation hygiene)
- `docs/TESTING.md` — test commands, deploy-time checks, regression scripts, PR smoke tests
- Ops docs — `docs/RUNBOOK.md`, `docs/BACKUP.md`, `docs/INCIDENTS.md`, `docs/INFRASTRUCTURE.md`, `docs/DEV_ENVIRONMENT.md`, `docs/PROD_ENVIRONMENT.md`

**How to avoid drift:**

- Treat the documentation checklist in the PR template as mandatory. If no docs change is needed, explicitly state why (`N/A: behaviour and operator docs already match`).
- When code and docs disagree, fix both in the same PR so history stays coherent.
- Prefer small, incremental doc edits tied to each behavioural change over broad "docs tidy-up" PRs.
- For detailed rules, follow **[docs/AI.md](docs/AI.md) → Documentation Hygiene**; this section is a summary, not a replacement.

**When NOT to add extra docs:**

- Generic "what this function does" explanations — prefer clear naming
- Obvious patterns that match the existing style
- Implementation details that don't affect future work or operator behaviour

**Commit messages:**

- Imperative present tense: "fix", "add", "refactor", not "fixed", "added", "refactored"
- Short summary (50 chars), blank line, optional explanation
- Always include a `Co-Authored-By: <actual model name> <noreply@anthropic.com>` footer, naming the model that did the work (e.g. `Claude Opus 5.5`)

---

## High-Risk Areas

| File | Why | Mitigation |
|------|-----|----------|
| `backend/routes/auth.js` (21KB) | WebAuthn state machine is complex; JWT + magic links state must be correct | High test coverage; read full file; don't eyeball auth logic |
| `resources/js/admin/travel.js` | Largest admin module (~950 lines); travel CRUD, geocoding, EXIF, map | Read the full module before editing; test travel CRUD + map flows |
| `resources/js/admin/posts.js` | Blog post CRUD with draft/publish state | Test create, edit, publish, delete flows after changes |
| `docker-compose.yml` | Volume mounts, env vars, networking — errors break the entire dev environment | Test `docker compose up/down/reset` after changes |
| `backend/db/migrate.js` + `backend/db/migrations/` | Migration runner runs at boot — a bad migration file kills startup | Write idempotent SQL (IF NOT EXISTS / ADD COLUMN IF NOT EXISTS); test on a clean DB; never edit applied migration files |
| `scripts/config/nginx-security-headers.conf` (CSP) | One directive line governs a whole class of resources; a missing allowlist entry breaks a feature in prod only (enforced CSP) and is invisible to Vitest | When adding/moving any external resource (script, style, font, image, API origin) or inline script, update the allowlist in the same PR and verify it loads in a browser |

---

## Fragile / Incomplete Areas (from docs/PROJECT_ASSESSMENT.md)

- **Local backups, no offsite:** `scripts/backup/db-backup.sh` runs daily at 02:00 via cron — `pg_dump` of `portfolio_prod` plus an archive of the uploads Docker volume, 7-day rotation (always keeping the latest three of each), written to `~/backups/prod/`. Uploads archives made before release 2026-12-21 are empty (#592). Failures log `[db-backup] ERROR` and exit 1. Offsite sync to B2 is scaffolded (`offsite-sync.sh`) but not configured — local-only is the deliberate current state. See [docs/BACKUP.md](docs/BACKUP.md) and #185.
- **Structured logging (resolved):** backend uses `pino` + `pino-http` via `backend/utils/logger.js` — severity levels, per-request context, `LOG_LEVEL`, secret redaction. No bare `console.log` in runtime code; use the shared logger. (#153)
- **Admin JS modularised (#175):** admin panel JS is split into per-feature modules under `resources/js/admin/`, with a thin entry point per page.
- **Schema migration runner (resolved #169):** `db/migrate.js` applies numbered SQL files from `db/migrations/` on every boot; tracks applied files in `schema_migrations`. Add new DB changes as a numbered file — never edit applied migrations.
- **Manual, script-driven deploys:** prod and dev both run Docker Compose (PM2 retired, #165/#179), but deploys are still script-driven and have caused orphan-container/stale-code incidents. (#253; docs/ROADMAP.md §3.5)

---

## What's Not Here (But Is Documented Elsewhere)

- **Full test suite guide** → `docs/TESTING.md`
- **Database schema** → `docs/DATABASE.md`
- **Auth deep-dive** → `docs/SECURITY.md`
- **Naming & code patterns** → `docs/STYLE_GUIDE.md`
- **Canonical names (host, environments, services)** → `docs/TERMINOLOGY.md`
- **Branching rules** → README.md
- **Dependency rules** → `docs/DEPENDENCIES.md`
- **AI working instructions** → `docs/AI.md` (scope discipline, commit hygiene, workflow)

---

## Server Administration

### Text Editor

**micro** is the standard text editor for server-side work. It's modern, lightweight, and uses familiar shortcuts:

- **Install:** `sudo apt install micro`
- **Edit a file:** `micro ~/MyPortfolioSite-dev/.env`
- **Key shortcuts:**
  - `Ctrl+S` — save
  - `Ctrl+Q` — quit
  - `Ctrl+X/C/V` — cut/copy/paste
  - `Ctrl+F` — find & replace
  - `Ctrl+Z/Y` — undo/redo
  - Mouse support for selection and clicking

Set as your default editor:

```bash
echo 'export EDITOR=micro' >> ~/.bashrc
source ~/.bashrc
```

---

## Questions to Clarify Before Starting

- **Branching:** Are you working from `dev`? (Always. Only hotfix/* branches from main.)
- **Scope:** Is this a small bug fix, a feature, or refactoring? (Affects test strategy and commit style.)
- **Downtime:** Is some downtime acceptable? (For hobby project, yes. Affects deployment approach.)
- **Data:** Is any existing data being migrated, or is this a fresh setup? (Affects schema/backup concerns.)

---

## TL;DR — Just Starting Work?

1. Pull latest `dev`: `git fetch origin dev && git checkout dev && git pull`
2. Create branch: `git checkout -b fix/issue-N-short-desc`
3. Start Docker: `. scripts\dev\dev-local.ps1 up`
4. Make changes, test: `. scripts\dev\dev-local.ps1 test`
5. Commit: `git commit -m "imperative summary" && git add Co-Authored-By line`
6. Push and PR: `git push -u origin fix/issue-N-...` then `gh pr create --base dev`
   - Add `Refs #N` in PR body (never `Closes`: it would close the issue before release)
   - Apply `awaiting review` tag to the issue
   - After merge to dev: apply `awaiting release` tag to the issue

Ask if anything is unclear.
