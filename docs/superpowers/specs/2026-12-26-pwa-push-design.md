# Installable app and push notifications: design (#549)

Date: 2026-12-26. Status: draft for owner approval (builder-check questions answered 2026-12-26). Amended 2026-12-26: deploy results join Part 3 (owner scope change on #549). Issue: #549. Builds on #684 (login alerts), #548 (Tasks) and #552 (Routines).

## Intent

The owner wants andykeys.me installed on his Android phone as an app, so the admin is a tap away. He also wants that app's **push notifications to be his main way of hearing about things**:

- **Login alerts**, which today go to a Home Assistant webhook or email (#684). Home Assistant isn't set up yet. The owner sees it as **redundancy only**: push is the primary channel.
- **Workspace reminders**:
  - a morning summary
  - individual reminders for tasks and routines at a time he sets

Everything is **optional and controllable**.

Long term the owner may move off self-hosting. This doesn't change the no-build frontend: static files are served as-is on any host. It does argue for keeping scheduled work as plain functions called by one tick (see Constraints).

## Goals

1. **Installable:** the whole site (`scope: /`) passes Chrome's installability check and installs on Android (primary) and Windows (Edge/Chrome). iOS is not a target.
2. **Deploys are picked up:** a new deploy is used on the next load, and old caches are removed. Stale code after deploy has bitten this project before (#253).
3. **Offline:**
   - Public pages show cached content or an offline page.
   - Admin pages show a clear offline message.
   - Authenticated data is never served from cache.
4. **Push to the owner's devices:**
   - Subscribe and unsubscribe per device from the admin.
   - The admin lists his devices, with Remove and Send test.
   - Expired subscriptions are removed automatically.
5. **Login alerts over push**, with the same events, flood control, content rules and "never slows a login" guarantee as #684.
6. **Workspace reminders:**
   - a daily morning summary
   - individual task reminders at an optional time
   - two optional event notifications
   - a push for every deploy's result, dev and prod (Part 3, owner scope change 2026-12-26)
7. **One Notifications settings section** controls all of it.
8. **Works on dev** with dev's own keys, for testing. Dev's certificate is CA-issued now, so phones trust it.

## Non-goals

- Push to public visitors (no "new post" alerts).
- Background sync or offline editing of admin content.
- App-store packaging.
- Contact-form or health-check notifications. Possible follow-ups, not in v1. (Deploy results were moved into Part 3 by the owner on 2026-12-26.)
- Notifications from Notes, Snippets or Bookmarks.
- iOS support.

## Anti-goals (a failure even if it "works")

- **A cached admin page or authenticated `/api` response ever shown,** including after logout. The service worker caches only the allow-listed public read requests (D8).
- **A deploy that leaves phones on old code** for more than one reload.
- **Login alerts that slow or change the login flow,** or an attacker able to flood the phone. Coalescing is the same as #684.
- **A login attempt going completely silent because one switch was off.** Turning push login alerts off affects push only. Home Assistant and email keep their own behaviour.
- **Duplicate reminders** after a restart, a double tick or two backend instances. Each reminder goes out at most once.
- **Secrets or personal data in logs or notification payloads:** VAPID private key, subscription keys, tokens, full email addresses.

## Constraints

- **No build step.** Vanilla ES modules served by nginx; no bundler, no Workbox. The service worker is hand-written.
- **CSP** (`scripts/config/nginx-security-headers.conf`): `default-src 'self'`, no `worker-src`/`manifest-src`. A same-origin `sw.js` and manifest should fall back to `default-src`. This must be verified in a browser, and the CSP checks run on every deploy.
- **nginx:**
  - `.js` is served `Cache-Control: no-cache` (dev template). `sw.js` must be served so the browser always checks it: no long-lived caching, and the `Service-Worker-Allowed` header isn't needed at root scope.
  - The prod template (`nginx-portfolio.conf.template`) must match.
  - The `.webmanifest` type must be served correctly.
- **Dependencies:** one new backend dependency, `web-push`, reviewed against `docs/DEPENDENCIES.md`.
- **Schema:** each DB change goes in a new numbered migration **and** in `schema.sql` (the schemaParity test enforces it).
- **High-risk file:** `backend/routes/auth.js`. Wiring push into login alerts should need **no** auth.js changes: #684's hooks call `securityAlerts.js`, and push becomes a channel there.
- **Portability (owner's hosting question):**
  - The reminder sender and summary builder are plain, testable functions: "send what's due at time T".
  - A single scheduler tick calls them. In-process node-cron today, like `scheduler.js` and `routinesJob.js`. An outside scheduler could call the same functions later.
- **Single user.** One admin. Settings are global, not per device or per user.
- **Security label:** #549 is `security`. It takes the security slot; #695 waits.

## Approaches considered

1. **Standard Web Push from the installed app (chosen).**
   - The backend signs with a VAPID key pair (one for dev, one for prod) using `web-push`, and the browser's push service (Google's on Android Chrome) delivers it.
   - Payloads are encrypted end to end, so the push service can't read them.
   - A once-a-minute backend tick sends due reminders, with a database record making each one exactly-once.
   - No extra app, no third party reading alerts, and it uses the PWA the owner wants anyway.
   - Cost: one dependency; Android battery saving can occasionally delay delivery.
2. **A push app (ntfy, Pushover).**
   - Less code and very dependable delivery.
   - But it's a separate app, a hosted service sees every alert (or self-hosted ntfy is another service to run), and notifications stay separate from the installed admin. Rejected.
3. **Web Push without the library (hand-written VAPID signing and aes128gcm encryption).**
   - No dependency, but the project would own crypto code. Rejected.

The owner chose approach 1.

## Decisions made with the owner

| # | Decision |
|---|---|
| D1 | Install scope is the whole site (`/`). Android is the target; Windows should work; iOS not required. (From #549.) |
| D2 | **Push is the primary channel for login alerts.** Home Assistant is redundancy, email is the last resort. |
| D3 | Every notification type is optional, with its own switch. |
| D4 | **A morning summary**, on/off, at a chosen time. |
| D5 | **Individual task reminders at an optional time:** tasks and routines get an optional reminder time (option 1 of the brainstorm). |
| D7 | **Logging in again after an hour is accepted for v1.** The admin JWT lasts 1 hour, so opening the app or tapping a notification usually lands on the login page first. Longer, revocable sessions for the owner's devices are #699, out of scope here; no `auth.js` changes. |
| D8 | **Public read requests are cached for offline, on an allow-list only.** See Part 1. Nothing with an `Authorization` header and nothing admin is ever cached. |
| D9 | **The app is for the owner.** `start_url` is `/admin/`. The site never shows visitors an install prompt (suppress `beforeinstallprompt` on public pages); it stays installable from the browser menu (scope `/`, D1). The admin's "Install app" button is the only prompt. |
| D10 | **The two event notifications wait for the morning summary time.** "Routine added a task" and "Task now overdue" are queued and sent at the summary time, folded into the summary when it's on, or as their own notifications at that time when it's off. No quiet-hours setting. |
| D6 | **Three PRs, in order:** (1) installable + offline; (2) push, devices, Notifications settings, login alerts over push; (3) reminders (reminder times, morning summary, events) and deploy results. Each is tested on dev on its own. |

## Design

### Part 1: installable and offline (PR 1; not push)

- `manifest.webmanifest` at the root:
  - name, short name, `start_url`, `scope: /`, `display: standalone`
  - theme and background colours from the site palette
  - icons: 192, 512, and maskable 512
  - plus an `apple-touch-icon` (harmless, though iOS isn't a target)
- **Icons:** the repo has none yet. **Builder's call:** derive them from the site's existing mark and colours. The owner can swap the image later.
- `<link rel="manifest">` and `theme-color` on every page, public and admin. Prefer one shared include or module over repeating tags, following the project's DRY rule.
- **`sw.js` at the root**, registered from one shared module on every page.
  - **Cache name includes the deployed commit.** The deploy writes the version into a file or into `sw.js` itself; it changes on every deploy. On `activate`, every cache with another name is deleted, and clients are claimed.
  - **Never cached:** any `/admin/` page, any request with an `Authorization` header, any non-GET, anything cross-origin, and every `/api/` request **except** the allow-list below.
  - **Allow-listed public reads (D8):** network-first, cached copy only when offline. The list is short and exact:
    - the public blog, travel and AI blog lists
    - single public posts by slug
    - `/uploads/` images those pages show

    The builder confirms the exact paths from `resources/js/blog.js`, `travel.js` and the post pages. Anything not on the list is never cached. The classifier is a pure function with tests for every allowed and every refused case (admin `/all` routes, `/api/auth/*`, `/api/stats`, anything with `Authorization`).
  - **Static assets** (`/resources/**`, fonts, icons): stale-while-revalidate.
  - **Public HTML:** network-first, falling back to the cached copy, then `/offline.html`.
  - **Admin navigation while offline:** a clear offline page (it can be the same `offline.html` with an admin message). It never serves a cached admin page.
- **Install prompt (D9):** `start_url: /admin/`. On public pages the shared module calls `preventDefault()` on `beforeinstallprompt` and never shows a prompt. The admin has an "Install app" button that uses the saved event; it's hidden when that isn't supported or the app is already installed.
- **Update behaviour:** the new worker activates on the next load. **Builder's call:** whether to show a small "Updated, reload" note.
- **Observability:**
  - The service worker logs nothing sensitive. Client registration failures go to the existing client-error reporter (`/api/debug`), as other front-end errors do.
  - The deploy logs the cache version it wrote (`[deploy:sw] version=<sha>`).
- **Tests:**
  - Unit-testable pieces (the request classifier that decides "cache or not", and version handling) in Vitest where possible.
  - Playwright or Puppeteer checks:
    - the manifest is valid and linked
    - the worker registers
    - `/api` and admin are never served from cache
    - after a version change, old caches are gone
    - offline shows the offline page
  - The CSP checks must still show 0 violations.

### Part 2: push, devices, settings, login alerts over push (PR 2)

- **Keys:** `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` (a `mailto:` or `https:` contact), separate for dev and prod.
  - Add them to both env templates, `docker-compose.yml`, the startup env validation (warn, don't exit, when unset: push is optional), and the Stats env-status optional list.
  - The private key is never logged or sent to the client.
  - It must be covered by `redact_env` (check that the key names match its patterns, as #684 did for `WEBHOOK`).
  - RUNBOOK covers generating the keys and rotating them. Rotating means every device re-subscribes.
- **DB, new migration: `push_subscriptions`**

  | Column | Notes |
  |---|---|
  | `id` | |
  | `user_id` | FK to users, cascade |
  | `endpoint` | UNIQUE |
  | `p256dh`, `auth` | the subscription keys |
  | `label` | the device label, e.g. "Chrome on Android" |
  | `created_at`, `last_success_at`, `last_failure_at`, `failure_count` | |
- **DB: notification settings** live in `app_settings`, like the AI drafts settings.
  - A single small settings helper reads and writes them with defaults (like `utils/aiDraftsSettings.js`).
  - The switches and their defaults are listed below.
- **API** (admin JWT, rate limited, `no-store`, parameterised queries, audited without keys or endpoints):

  | Route | Purpose |
  |---|---|
  | `GET /api/push/public-key` | |
  | `POST /api/push/subscribe` | Validates the subscription shape. The endpoint must be https, from a known push service host or any https host (**builder's call**: allow-list or https-only, documented). Upserts by endpoint. |
  | `DELETE /api/push/subscribe` | Removes this device. |
  | `GET /api/push/devices` | Lists devices. |
  | `DELETE /api/push/devices/:id` | Removes a device. |
  | `POST /api/push/test` | Sends a test notification to every device and returns per-device results. |
  | `GET` / `PUT /api/push/settings` | Reads and saves the switches and the summary time. |
- **Sender, `backend/utils/push.js`:** `sendToAllDevices(payload)`.
  - It uses `web-push` with a short timeout and sends to each device in parallel.
  - On 404 or 410 from the push service it deletes that subscription. Other errors count as failures.
  - It returns `{ sent, failed, removed }`.
  - Logs: `[push] sent|failed|removed — kind=… host=<push service host>`. It never logs the full endpoint or any keys.
- **Payload:** a small JSON object: `title`, `body`, `url` (same-origin path only), `tag` (so a newer notification of the same kind replaces an older one), and a `kind`. No tokens, emails or challenge data.
- **Service worker:**
  - The `push` handler shows the notification.
  - `notificationclick` focuses an open window or opens the payload's same-origin `url`, and ignores anything else.
- **Admin UI, a new "Notifications" section** (its page placement is the **builder's call**, e.g. on Settings):
  - This device: Enable / Disable (asks for notification permission), plus a status line.
  - Devices: a list with label, added date, last success, failures, and Remove.
  - Send test.
  - The switches below, with the summary time.
  - It explains that the switches apply to all devices.
- **Login alerts over push:** add push as a channel in `backend/utils/securityAlerts.js`, where the `TODO(#549)` is.
  - **Delivery becomes:** push and the webhook **in parallel**, then email **only if neither** delivered. If push alerts are switched off or there are no devices, push is skipped and the rest behaves as today.
  - **Same alert:** the same formatted text, the same flood control, coalescing and summary timer. Push gets one notification per alert or summary, with a `tag` so a burst updates rather than stacks.
  - **The Stats Security row:**
    - It turns red when push was attempted and failed, even if the webhook or email delivered, the same rule #684 uses for the webhook.
    - It shows which channels delivered.
    - The last-send record (`security_alerts_last_send`) gains per-channel results.
  - **No `auth.js` changes** are expected.

### Part 3: reminders (PR 3)

- **Schema, new migration:**
  - `workspace_tasks.reminder_time` (TIME, nullable)
  - `workspace_routines.reminder_time` (TIME, nullable)

  Routines copy `reminder_time` onto each task they create.
- **Forms:** the task and routine editors get an optional time field. The Tasks and Routines lists show the time next to the due date when set.
- **The tick:** one scheduler job every minute (UK time, `Europe/London`) calls `sendDueReminders(now)` and `sendMorningSummaryIfDue(now)`. These are plain functions; the tick is thin.
- **Exactly once:** a new table, e.g. `notification_sends`, with a unique key per item:
  - `(kind, item_id, for_date)` for task reminders
  - `(kind, for_date)` for the summary
  - `(kind, item_id, for_date)` for events

  The send is claimed with `INSERT … ON CONFLICT DO NOTHING` before sending, the same pattern as Routines' exactly-once tasks. So a double tick, a restart or two instances never send twice.

  **Builder's call:** whether a failed push releases the claim for a retry on the next tick, capped.
- **Task reminder:** for each task that's not done, with `due_date = today` and `reminder_time <= now`, not yet sent today. Title = the task title; body = details (trimmed) or "Due today"; url = the Tasks page.
- **Catch-up:** a reminder missed because the server was down sends once when it comes back, the same day only. **Builder's call:** the exact rule; document it.
- **Morning summary:** at the summary time, if switched on and anything is due today or overdue (not done). Body like "4 tasks today, 1 overdue", with the first few titles; url = the Tasks page. Nothing is sent on an empty day.
- **Events** (each off by default; D10, held until the summary time):
  - **"Routine added a task":** recorded when `routinesJob.js` creates a task, where its `TODO(#549)` is. Nothing is sent then.
  - **"Task now overdue":** for tasks still not done the morning after the due date.
  - **When they're sent:** at the summary time. If the summary is on, they're folded into it ("New from routines: …", "Overdue: …"). If it's off, each switched-on event goes out as its own notification at that time.
  - Never sent at midnight or at a restart.
- **Never notify:** done tasks and paused routines.
- **Logs:** `[reminders] tick|sent|skipped|failed — kind=… count=…`, never titles.

#### Deploy results (owner scope change, 2026-12-26)

- **A push for every deploy, on dev and prod:** complete, failed or rolled back. Dry runs send nothing, as they send no email.
- **Content:** a title like `Deploy COMPLETE — prod` (or `FAILED`, `ROLLED BACK`), and a body with the short sha, the branch and the main counts (Vitest and regression passed/failed). A rollback names `<from> → <to>`. url = the Deploy page.
- **Never in the push:** secrets, `.env` values, or failing test output beyond counts. Test names and the report's warning lines stay in the email.
- **Sent from the deploy's report step** (`scripts/deploy/deploy-lib-report.sh`, #689), from inside the backend container with the report on stdin (never argv), using the same sender as login alerts (`sendToAllDevices`). **The email report is unchanged.**
- **Each site notifies its own devices:** the backend container reads its own database, so dev deploys go to devices subscribed on dev and prod deploys to prod's.
- **If the backend can't be reached after a bad deploy** (no running container, or its database is down), the push is skipped and logged as `[deploy:report-push] status=skipped|failed reason=…`; the email is still attempted on its own, exactly as today.
- **Warn-only:** a push problem never changes the deploy's verdict or exit code, and is bounded by a timeout so it can't hold the deploy lock.
- **The "Deploy results" switch** in Settings → Notifications turns it off. Defaults below.
- **Tests:** the report step sends exactly one push per deploy and never a real one; the switch off means no push; the backend down means email only.

### Dev and logout (Claude's calls after the builder check)

- **Dev notifications** are titled with a `[dev]` prefix. On dev every switch defaults to **off**, so a subscribed dev install doesn't send a second morning summary. Prod keeps the defaults below. **Exception:** Deploy results defaults to **on** on dev too (owner confirmed 2026-12-26): the owner deploys dev far more than prod, so dev deploy pushes are likely the most wanted. It's one constant, so changing it is a one-line edit.
- **Logging out does not unsubscribe the device.** Push is the primary alert channel, and logging out must not silence it. Removing a device from the list, or Disable on the device, are the explicit ways.

### Notification settings and defaults

Prod defaults (on dev everything defaults to off, except Deploy results):

| Switch | Default | Notes |
|---|---|---|
| Login alerts on push | on | Push only; webhook and email unaffected (anti-goal) |
| Morning summary | on, 07:30 UK | Time editable |
| Task reminders (timed tasks) | on | Only tasks with a reminder time |
| Routine added a task | off | Avoids repeating the summary |
| Task now overdue | off | Same |
| Deploy results | on (dev: on, owner confirmed) | One push per deploy, complete, failed or rolled back. Email report unaffected |

## Left to the builder

- **Icons and colours:** derive them from the existing site look.
- **Where the Notifications section sits** in the admin.
- **The update note** after a new service worker activates.
- **Push endpoint validation:** an allow-list of push service hosts, or https-only.
- **Retry policy** for a failed reminder push, and the exact catch-up rule after downtime.
- **Testing push without a real phone:** what Vitest mocks around `web-push`, since push services can't be faked end to end. The E2E must never send real pushes or need real keys.
- **Splitting work within each PR,** and the test plans.
- **For each PR, the docs:** CHANGELOG, SECURITY (VAPID keys, subscription data, service worker cache rules), DATABASE, RUNBOOK (keys, rotation, testing push on dev and on the phone), DEPENDENCIES, TESTING, ARCHITECTURE, and the env templates.
