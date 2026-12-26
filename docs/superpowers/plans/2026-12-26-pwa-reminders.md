# Reminders, morning summary, events and deploy results (#549 PR 3): implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Push the owner a reminder for each timed task, a morning summary, the two held events and the result of every dev and prod deploy, each behind its own switch in Settings → Notifications.

**Architecture:**
- **Times:** `workspace_tasks.reminder_time` and `workspace_routines.reminder_time` (TIME, nullable). Routines copy theirs onto each task they make.
- **Exactly once:** a new `notification_sends` table. Each send is claimed by one atomic statement before it goes out (the Routines pattern). The same table holds the "routine added a task" events, queued until the summary time (D10).
- **Reminders:** plain functions in `backend/utils/reminders.js`, `sendDueReminders(now)` and `sendMorningSummaryIfDue(now)`. A thin once-a-minute node-cron tick (`backend/utils/remindersJob.js`, Europe/London) calls them. Both send with part 2's `sendToAllDevices`.
- **Switches:** part 2's `pushSettings.js` grows from one key to six switches plus the summary time. `PUT /api/push/settings` takes partial updates. The Notifications card gets one generic switch handler.
- **Deploy results:** a new `backend/scripts/send-deploy-push.js`, run by a new `send_deploy_report_push` in `deploy-lib-report.sh` right after the existing email. It uses the same report on stdin and `sendToAllDevices`. The email path is unchanged.

**Tech Stack:**
- Node 26 / Express (ES modules), PostgreSQL 16 (`UNIQUE NULLS NOT DISTINCT`), node-cron, `web-push` (already there from part 2)
- vanilla JS, no build step
- Vitest (unit, and real PostgreSQL through `run-dbtest.sh`), `node:test` for the Workspace format helpers, bash tests for the deploy step, Puppeteer admin E2E

**Spec:** `docs/superpowers/specs/2026-12-26-pwa-push-design.md` (amended in this branch's first commit: Deploy results). This plan implements **Part 3** with its **Deploy results** subsection, the Part 3 parts of **Dev and logout**, and **Notification settings and defaults**. It builds on part 2 (PR #711): `backend/utils/push.js`, `pushSettings.js`, `securityAlerts.js`, `routes/push.js`, `resources/js/admin/push.js` and `admin/settings.html`.

## Rulings (decisions beyond the spec; copy each into the PR's "Decisions I made")

- **R1 Deploy results default on dev: on (owner confirmed 2026-12-26).** One constant, `DEPLOY_RESULTS_ON_DEV = true` in `pushSettings.js`. Flipping it is a one-line edit. Every other switch is off on dev.
- **R2 Retry (spec "Builder's call"):** a push that reached no device (`status: 'failed'`) releases its claim. The next tick may try again, up to `REMINDER_MAX_ATTEMPTS = 3` attempts in total.
  - A `skipped` result (no devices, VAPID unset or invalid) is final, so adding a device later never sets off a backlog.
  - A claim left in `claimed` by a crash mid-send is never retried. The anti-goal ranks duplicates worse than a lost reminder.
- **R3 Catch-up (spec "Builder's call"):**
  - **Task reminders** go out on any tick later the same UK day (`reminder_time <= now`, `due_date = today`). Never the next day.
  - **The summary and held events** go out on the first tick at or after the summary time, up to `SUMMARY_CATCH_UP_MS = 4 h` later, the same UK day. Past that window the day's summary is skipped (logged `reason=too-late`).
  - **What a skipped summary leaves:** queued "routine added a task" events stay queued for the next summary. "Task now overdue" for that day is not sent later; those tasks still count in the next summary's overdue number.
  - This also settles the spec's "never at a restart": a restart sends only what is still inside its window.
- **R4 Events with the summary off:** one notification **per event kind**, not per task. It lists up to `SUMMARY_TITLES_MAX = 3` titles, then "and N more".
- **R5 Which routine tasks count as events:** only tasks made by the daily or boot run of `routinesJob.js`, as the spec's `TODO(#549)` says. **Run now** queues no event, because the owner pressed it.
- **R6 Queued events are drained at every summary time,** even when their switch is off (marked `skipped`), so turning a switch on never releases a backlog.
  - Events for a task that is done or deleted by then are dropped.
  - So are events from a routine that is paused by then (spec "never notify paused routines").
  - Tasks that already exist still get their own reminders.
- **R7 A reminder time with no due date** is saved but never sent, and the list doesn't show it. The editor hint says "Sent on the due date."
- **R8 Task reminders switched on during the day:** no claim is made while the switch is off. So switching it on later sends that day's past-time reminders on the next tick. They are today's open tasks, so this is wanted.
- **R9 An empty summary** (nothing due today, nothing overdue, no events to fold in) claims the day as `skipped` and sends nothing. A task added later that morning doesn't trigger a late summary.
- **R10 Deploy push is its own script and its own `docker compose exec`** (`send-deploy-push.js`), not part of `send-deploy-report.js`.
  - The email path and its tests stay byte-for-byte the same.
  - A rollback to a pre-part-3 image (no push script) can't change email behaviour. Its push logs `status=skipped reason=no-status-line`.
  - `DEPLOY_REPORT_EMAIL` governs the email only; the Deploy results switch governs the push.
  - Cost: one extra container exec per deploy, about a second.
- **R11 Backend unreachable after a bad deploy:**
  - **No running backend container:** the push is skipped (`reason=no-backend`). The email is skipped too, exactly as today, because it is sent from that same container. See Spec problems.
  - **Container up but its database down:** the push fails with `reason=db` inside `DEPLOY_PUSH_TIMEOUT_MS`, and the email is unaffected.
- **R12 Payload text:** task titles go in push titles and bodies (encrypted end to end, part 2) but never in logs. Deploy pushes carry the verdict, env, branch (redacted, one line), short sha and two counts. They never carry problem lines or test names.
- **R13 Limits and tags:**
  - **Limits:** `REMINDERS_PER_TICK = 20` task reminders per tick; the rest go on the next tick. Summary titles are listed overdue first, then today, by priority, at most 3.
  - **TTLs:** reminders `3600` s; the summary and events `14400` s; deploy `3600` s. Urgency is always `normal`.
  - **Tags:** `task-<id>`, `morning-summary`, `routine-task`, `task-overdue`, `deploy`.
- **R14 Settings API:** `PUT /api/push/settings` takes any non-empty subset of the keys, saves only those and returns them all. `source` is `'db'` when any key is saved. Part 2's `{ loginAlerts }` body still works unchanged (I15 relies on it).
- **R15 Tick logging:**
  - A tick with nothing due logs at `debug`. Sends, skips and failures log at `info`/`warn` with counts.
  - `notification_sends` is the durable record; RUNBOOK §15 gets the query.
  - No Stats-page row: a possible follow-up, not in scope.
- **R16 Admin E2E saves only one real setting:** the Deploy results switch, restored in `finally`. Every other switch and time save in I18 is intercepted, so the E2E can never cause a real reminder push on dev.

## Declared area

The build creates or modifies only these files. Anything else means STOP and report (lane rules, security section).

- **Shared security core:** untouched. No rate limiter, JWT/session/passkey code, `middleware/authenticate.js`, `routes/auth.js`, `utils/serviceToken.js`, CSP or `.env` handling changes. `routes/push.js` keeps its existing limiter and auth chain; only the settings handlers' body changes.
- **#621 (Workspace search, planned, not building):** it overlaps here on `backend/routes/workspace/tasks.js`, `routines.js`, `backend/middleware/validate.js` and the Workspace pages and modules. Part 3 goes first; #621 rebases after it.
- **PR #715 (header links, open):** it touches every HTML page's header only. This plan edits `admin/settings.html` inside the Notifications card only, so a merge is mechanical. #715 adds E2E block I17, so this plan's block is **I18** (I16 is reserved by #621's plan).

**Create**
- `backend/db/migrations/010_push_reminders.sql`
- `backend/utils/notificationSends.js`, `backend/utils/reminders.js`, `backend/utils/remindersJob.js`, `backend/utils/deployReportPush.js`
- `backend/scripts/send-deploy-push.js`
- `backend/tests/db/reminders.db.test.js`, `backend/tests/utils/reminders.test.js`, `backend/tests/utils/remindersJob.test.js`, `backend/tests/utils/deployReportPush.test.js`, `backend/tests/scripts/send-deploy-push.test.js`

**Modify**
- Backend:
  - `backend/db/schema.sql`
  - `backend/utils/pushSettings.js`, `backend/utils/constants.js`
  - `backend/middleware/validate.js` (task, routine and push settings schemas only)
  - `backend/routes/push.js` (settings handlers only), `backend/routes/workspace/tasks.js`, `backend/routes/workspace/routines.js`
  - `backend/utils/workspaceRoutines.js`, `backend/utils/routinesJob.js`
  - `backend/scheduler.js` (re-export only), `backend/server.js` (one start call)
- Backend tests:
  - `backend/tests/db/schema.db.test.js`, `backend/tests/db/push.db.test.js`, `backend/tests/db/tasks.db.test.js`, `backend/tests/db/routines.db.test.js`
  - `backend/tests/routes/push.test.js`, `backend/tests/routes/workspace-tasks.test.js`, `backend/tests/routes/workspace-routines.test.js`, `backend/tests/middleware/validate.test.js`
  - `backend/tests/utils/routinesJob.test.js`
- Deploy: `scripts/deploy/deploy-lib-report.sh`
- Deploy tests: `scripts/tests/test-deploy-report-email.sh`, `scripts/tests/test-deploy-no-secret-argv.sh`
- Frontend:
  - `admin/settings.html` (Notifications card only), `resources/js/admin/push.js`
  - `resources/js/admin/workspace/task-editor.js`, `item-editor.js`, `routines.js`, `task-row.js`, `task-format.js`, `routine-format.js`
  - `resources/css/styles.css` *(own section only)*
- Frontend tests: `scripts/tests/test-workspace-format.mjs`, `backend/scripts/tests/test-admin-e2e.js` *(new block I18 only)*
- Docs *(own sections only)*: `docs/CHANGELOG.md`, `docs/DATABASE.md`, `docs/RUNBOOK.md` (§15), `docs/TESTING.md`, `docs/ARCHITECTURE.md`, `docs/SECURITY.md`, `CLAUDE.md`

## Global Constraints

- **Branch** `feature/issue-549-reminders` from a freshly fetched `origin/dev`, which contains `35d26da` (part 2). Before handing over: `git fetch origin` and merge `origin/dev` if it moved, then re-run the tests (lane rules). The PR says `Part of #549`, and its last line is `Closes #549`, since this is the final part.
- **Migration `010_push_reminders.sql`**, re-runnable, with the same SQL in `schema.sql` (schemaParity):
  - `ALTER TABLE workspace_tasks ADD COLUMN IF NOT EXISTS reminder_time TIME;`
  - `ALTER TABLE workspace_routines ADD COLUMN IF NOT EXISTS reminder_time TIME;`
  - `notification_sends`:
    - `id UUID PK DEFAULT gen_random_uuid()`
    - `kind TEXT NOT NULL CHECK (kind IN ('task-reminder','morning-summary','routine-task','task-overdue'))`
    - `item_id UUID` (nullable, no FK: tasks can be deleted)
    - `for_date DATE NOT NULL`
    - `state TEXT NOT NULL CHECK (state IN ('queued','claimed','sent','failed','skipped'))`
    - `attempts INT NOT NULL DEFAULT 0`
    - `created_at`, `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
    - `CONSTRAINT notification_sends_once UNIQUE NULLS NOT DISTINCT (kind, item_id, for_date)`
    - an index on `(kind, state)`
- **Keys are unique per day:** `(task-reminder, task id, UK date)`, `(morning-summary, NULL, UK date)`, `(task-overdue, task id, UK date)`, `(routine-task, task id, UK date queued)`.
- **Settings keys** (`app_settings`, `'true' | 'false'`, the time `HH:MM`):

  | Field | Key | Prod | Dev |
  |---|---|---|---|
  | `loginAlerts` | `push_login_alerts` | on | off |
  | `morningSummary` | `push_morning_summary` | on | off |
  | `summaryTime` | `push_summary_time` | `07:30` | `07:30` |
  | `taskReminders` | `push_task_reminders` | on | off |
  | `routineEvents` | `push_event_routine_task` | off | off |
  | `overdueEvents` | `push_event_task_overdue` | off | off |
  | `deployResults` | `push_deploy_results` | on | `DEPLOY_RESULTS_ON_DEV` (= on, owner confirmed) |
- **Time format:** `HH:MM`, 24-hour, validated with `isValidTime` from `utils/aiDraftsSettings.js` (DRY). The API returns times with `to_char(…, 'HH24:MI')`. The client sends `input.value.slice(0, 5)` or `null`.
- **Clock:** every "now" is UK time (`Europe/London`). The date comes from `ukDate()` (`utils/ukDate.js`). The time comes from one helper, `ukClock(now)`. The server's UTC clock is never compared with a stored TIME.
- **No real push, anywhere.**
  - Vitest sends only to the loopback fake push service (`tests/helpers/fakePushService.js`) or an injected `send`.
  - The admin E2E creates tasks only with due dates in 2099. It intercepts every settings PUT except Deploy results (R16).
  - Deploy shell tests stub `docker`.
- **No secret on a command line:** the deploy push runs as `docker compose -f <file> exec -T backend node scripts/send-deploy-push.js` and nothing else, with the report on stdin. `test-deploy-no-secret-argv.sh` covers it.
- **Vitest runs with `DEPLOY_ENV=dev`** (lane rules): every test that relies on a switch saves it explicitly, or passes `env: { DEPLOY_ENV: 'prod' }`. `run-dbtest.sh` passes no `DEPLOY_ENV`, so DB tests pass `env` explicitly too.
- **Logs** never contain a task title, task details, endpoint, key or email:
  - `[reminders] tick|sent|skipped|failed — kind=… count=… reason=…`
  - `[reminders/job] …` for registration and overlap
  - `[deploy-report-push] status=sent|skipped|failed reason=… devices=N` (script stdout)
  - `[deploy:report-push] status=… reason=…` (deploy log)
- **Copy (exact):**
  - Summary title `Morning summary`
  - Headline: `N task(s) today`, `, N overdue`, or `Nothing due today` (events only)
  - Folded lines `New from routines: …` and `Overdue: …`
  - Event titles `New from routines` and `Now overdue`
  - Reminder body: the details, trimmed, else `Due today`
  - Deploy title `Deploy <VERDICT> — <env>`
- **Push urls:** tasks pages `/admin/workspace/tasks.html`; deploy `/admin/deploy.html`.
- **Tests:** use the exact commands in each task. Unit Vitest has 11 known container failures (upload 1, auditLogRetention 3, migrate 7). Anything else failing is ours.
- **Commit footer** (every commit):
  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_01HUDxquvo3aj5HqQddbfnJw
  ```

**Test commands** (run from the clone root):
- **Unit Vitest:** `docker run --rm -u $(id -u):$(id -g) -e HOME=/tmp -e NO_COLOR=1 -e DEPLOY_ENV=dev -v "$PWD/backend":/w -w /w node:26-bookworm-slim sh -c 'npm ci --ignore-scripts --no-audit --no-fund >/dev/null 2>&1; npx vitest run <files>'`, then `rm -rf backend/node_modules`. Leave out `<files>` for the full suite.
- **Real-DB Vitest:** `/tmp/claude-1000/s/359472852506/scratchpad/run-dbtest.sh "$PWD" <tests/db/files>`
- **node:test:** `docker run --rm -v "$PWD":/w -w /w node:26-bookworm-slim node --test <file>`
- **Shell:** `bash scripts/tests/<name>.sh`
- **E2E syntax:** `docker run --rm -v "$PWD":/w -w /w node:26-bookworm-slim node --check backend/scripts/tests/test-admin-e2e.js`

## Review Focus

1. **Clock-change days.**
   - On the spring-forward day a 01:30 reminder goes once, on the first tick at or after 02:00 BST.
   - On the fall-back day a 01:30 reminder goes once, not twice.
   - The summary keeps to 07:30 UK local time on both days.
   - *Pinned in Task 4* (`ukClock` unit cases, and a DB test calling `sendDueReminders` at both 01:30s).
2. **The server was down at the reminder or summary time.**
   - Back the same day: the reminder goes once; the summary goes once if still within 4 hours.
   - Back the next day: yesterday's reminder never goes.
   - A summary past its window is skipped, and its queued routine events wait for the next one.
   - *Pinned in Task 4.*
3. **A task changes around its reminder.**
   - Ticked done before the time: no push.
   - Reminder moved later after today's was sent: no second push.
   - Due date moved to tomorrow: it reminds tomorrow.
   - Deleted while its routine event waits: the event is dropped, and an otherwise empty summary is not sent.
   - *Pinned in Task 4* (DB tests), plus Task 5 for the Run now and paused-routine cases.
4. **Devices fail, or there are none.**
   - Every device failing: retried on the following ticks, 3 attempts in total, never a 4th.
   - No devices, or VAPID unset: marked skipped and never retried, so enabling a phone later doesn't release a backlog.
   - Two ticks at once (two instances): exactly one request reaches the push service.
   - *Pinned in Task 4* (fake push service `/error/` and `/ok/` devices, concurrent calls).
5. **A deploy report that is hostile, or a backend that isn't there.**
   - A branch name with control characters, `JWT_SECRET=x` or an email address; a problems section full of JWTs and failing test names. The push holds only the verdict, env, redacted branch, sha and digit counts.
   - Rolled back to an image without the push script: `status=skipped reason=no-status-line`.
   - Database down: `status=failed reason=db` within the timeout.
   - No container: `reason=no-backend`.
   - In every case the email line and the deploy's exit code are unchanged.
   - *Pinned in Task 6* (`deployReportPush.test.js`, `send-deploy-push.test.js`, `test-deploy-report-email.sh`).

---

### Task 1: Schema: reminder times and `notification_sends`

**Files:**
- Create: `backend/db/migrations/010_push_reminders.sql`
- Modify:
  - `backend/db/schema.sql`: the same SQL; the columns after the `workspace_routines` block, and the table after `push_subscriptions`
  - `backend/tests/db/schema.db.test.js`: apply `010`, and again, next to `009`
  - `docs/DATABASE.md`: both columns, the table and its states

**Interfaces:**
- Produces: the columns and table from Global Constraints. Later tasks rely on the constraint name `notification_sends_once`.

- [ ] **Step 1: Write the failing tests** in a new `backend/tests/db/reminders.db.test.js` (`describe('schema')`). In `beforeEach`, run `resetWorkspace()`, then `TRUNCATE notification_sends`.
  - "010 is re-runnable": apply the file twice.
  - "reminder_time is a nullable TIME on tasks and routines": check `information_schema.columns` for `data_type = 'time without time zone'` and `is_nullable = 'YES'`.
  - "one row per (kind, item, day), also when item_id is null": a second `('morning-summary', NULL, '2027-01-04')` raises `23505`; so does a second `('task-reminder', <id>, same day)`; the same task on another day is accepted.
  - "kind and state are checked": `kind = 'other'` and `state = 'done'` raise `23514`.
- [ ] **Step 2: Run them and confirm they fail.** Run `run-dbtest.sh "$PWD" tests/db/reminders.db.test.js tests/db/schema.db.test.js tests/db/schemaParity.db.test.js`. Expected: FAIL (no column, no table).
- [ ] **Step 3: Write the migration** (header comment in `009`'s style, saying what the claim is for) **and the same SQL in `schema.sql`**, then update `schema.db.test.js` and `DATABASE.md`.
- [ ] **Step 4: Run them and confirm they pass.** Same command. Expected: PASS, schemaParity included.
- [ ] **Step 5: Commit** `feat: reminder times and notification_sends (#549)`.

### Task 2: Notification switches and the summary time

**Files:**
- Modify:
  - `backend/utils/pushSettings.js`
  - `backend/middleware/validate.js` (`PushSettingsSchema`)
  - `backend/routes/push.js` (`GET`/`PUT /settings` handlers and the header comment)
  - Tests: `backend/tests/db/push.db.test.js`, `backend/tests/routes/push.test.js`, `backend/tests/middleware/validate.test.js`

**Interfaces:**
- Consumes: `isValidTime(t)` from `utils/aiDraftsSettings.js`.
- Produces, in `pushSettings.js`:
  - `PUSH_SETTINGS_KEYS`: the seven fields → keys from Global Constraints
  - `DEFAULT_SUMMARY_TIME = '07:30'`
  - `DEPLOY_RESULTS_ON_DEV = true`, with a comment saying "on dev too (owner decision 2026-12-26)"
  - `pushDefaults(env = process.env) -> { loginAlerts, morningSummary, summaryTime, taskReminders, routineEvents, overdueEvents, deployResults }`
  - `readPushSettings({ env, db } = {}) -> Promise<{ …all seven…, source: 'db' | 'default' }>`. Each key falls back to its default on its own: a junk boolean, or a time failing `isValidTime`, counts as unsaved. Throws on a DB error.
  - `savePushSettings(changes, { db } = {}) -> Promise<void>`: upserts only the keys present, in one statement. Throws on an unknown field. Logs `[push-settings] saved — <field>=<value> …` (booleans and the time only).
- `PushSettingsSchema`: every field optional (six `z.boolean()`, plus `summaryTime` matching `/^([01]\d|2[0-3]):[0-5]\d$/`), `.strict()`, refined to at least one key (`'Nothing to change'`).
- Routes:
  - `PUT /api/push/settings` saves the subset and answers `200` with the full `readPushSettings()` result. The audit `push.settings_updated` detail is the subset.
  - `GET /api/push/settings` is unchanged in shape apart from the extra fields.

- [ ] **Step 1: Write the failing tests.**
  - **DB, `push.db.test.js`** (`beforeEach` deletes every `PUSH_SETTINGS_KEYS` value, not just `loginAlerts`):
    - "prod defaults": `readPushSettings({ env: { DEPLOY_ENV: 'prod' } })` `toEqual` `{ loginAlerts: true, morningSummary: true, summaryTime: '07:30', taskReminders: true, routineEvents: false, overdueEvents: false, deployResults: true, source: 'default' }`
    - "dev defaults: all off except Deploy results": `DEPLOY_ENV: 'dev'` gives every boolean `false` except `deployResults === DEPLOY_RESULTS_ON_DEV` (currently `true`), with `summaryTime: '07:30'`
    - "a partial save changes only those keys": `savePushSettings({ routineEvents: true, summaryTime: '06:45' })` → those two read back and the rest keep their defaults; `source: 'db'`
    - "a junk saved time falls back to 07:30": insert `push_summary_time = '25:00'` directly
    - part 2's "saved settings win" and "junk value" tests are updated to `toMatchObject`
  - **Route, `push.test.js`** (mocked pool):
    - `PUT { summaryTime: '7:30' }` → 400; `{ summaryTime: '24:00' }` → 400; `{}` → 400; `{ loginAlerts: true, extra: 1 }` → 400 (part 2's test kept)
    - `{ deployResults: false }` → 200, with one upsert whose parameters hold only `push_deploy_results` / `'false'`
    - `{ loginAlerts: true }` alone is still accepted (I15 depends on it)
  - **`validate.test.js`:** `PushSettingsSchema` accepts `{ summaryTime: '00:00' }` and `{ summaryTime: '23:59' }`, and refuses `'12:60'`.
- [ ] **Step 2: Run them and confirm they fail.**
  - DB: `run-dbtest.sh "$PWD" tests/db/push.db.test.js`
  - Unit: the unit Vitest command with `tests/routes/push.test.js tests/middleware/validate.test.js tests/utils/securityAlerts.test.js`

  Expected: FAIL on the new cases.
- [ ] **Step 3: Implement** the helper, the schema and the two handlers. `pushAlert` in `securityAlerts.js` needs no change: it reads `loginAlerts` only. Confirm with the unchanged `securityAlerts.test.js`.
- [ ] **Step 4: Run them and confirm they pass.** Same commands. Expected: PASS.
- [ ] **Step 5: Commit** `feat: reminder and deploy switches in push settings (#549)`.

### Task 3: Reminder time on tasks and routines (API)

**Files:**
- Modify:
  - `backend/middleware/validate.js` (`taskFields`, `routineFields`)
  - `backend/routes/workspace/tasks.js`: `SELECT_TASK`, the insert, the `FOR UPDATE` read and the update
  - `backend/routes/workspace/routines.js`: `SELECT_ROUTINE`, `insertRoutine`, the update
  - `backend/utils/workspaceRoutines.js` (`makeTasksSql`: copy `reminder_time`)
  - Tests: `backend/tests/db/tasks.db.test.js`, `backend/tests/db/routines.db.test.js`, `backend/tests/routes/workspace-tasks.test.js`, `backend/tests/routes/workspace-routines.test.js`, `backend/tests/middleware/validate.test.js`

**Interfaces:**
- Produces: tasks and routines take and return `reminder_time: 'HH:MM' | null`.
  - In both schemas: `reminder_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Must be a time, as HH:MM').nullable().optional()`. Define it once as a `const reminderTime`.
  - Returned with `to_char(x.reminder_time, 'HH24:MI') AS reminder_time`.
  - PATCH merges as the other fields do: only a sent key changes, and `null` clears it.
  - Every routine task (daily job and Run now) copies the routine's `reminder_time`.

- [ ] **Step 1: Write the failing tests.**
  - **`tasks.db.test.js`:**
    - "saves and returns a reminder time": create with `reminder_time: '09:15'` → GET returns `'09:15'`
    - "PATCH changes or clears it and leaves other fields alone": `{ reminder_time: null }` → `null`, while title and due date are unchanged
    - "a task without a due date can keep a reminder time" (R7)
  - **`routines.db.test.js`:**
    - "a routine's task copies its reminder time": `makeDueTasks` and `makeTaskNow` both produce tasks with `'07:00'`
    - "a routine with no reminder time makes tasks with none"
  - **`validate.test.js`:** `'9:15'`, `'09:15:00'`, `'24:00'` and `''` are refused; `null` and `'23:59'` are accepted. Same for routines.
  - **Route unit tests:** a bad `reminder_time` gives a 400 with the message `Must be a time, as HH:MM`.
- [ ] **Step 2: Run them and confirm they fail.**
  - DB: `run-dbtest.sh "$PWD" tests/db/tasks.db.test.js tests/db/routines.db.test.js`
  - Unit: the unit Vitest command with `tests/middleware/validate.test.js tests/routes/workspace-tasks.test.js tests/routes/workspace-routines.test.js`
- [ ] **Step 3: Implement.** No change to ordering, `due_state` or the audit details: titles are already audited, and times are not added.
- [ ] **Step 4: Run them and confirm they pass.** Same commands, plus `tests/db/devSeed.db.test.js` (the seed inserts tasks and routines).
- [ ] **Step 5: Commit** `feat: optional reminder time on tasks and routines (#549)`.

### Task 4: Exactly-once sends: task reminders and the morning summary

**Files:**
- Create:
  - `backend/utils/notificationSends.js`
  - `backend/utils/reminders.js`
  - `backend/tests/utils/reminders.test.js` (pure functions)
- Modify:
  - `backend/utils/constants.js`
  - `backend/tests/db/reminders.db.test.js` (from Task 1)

**Interfaces:**
- **Constants:**

  ```
  REMINDER_MAX_ATTEMPTS = 3      REMINDERS_PER_TICK = 20
  SUMMARY_CATCH_UP_MS = 4h       SUMMARY_TITLES_MAX = 3
  REMINDER_TTL_S = 3600          SUMMARY_TTL_S = 14400
  ```
- **`notificationSends.js`** (every function takes `db` first; parameterised SQL):
  - `NOTIFY_KINDS = Object.freeze({ taskReminder: 'task-reminder', summary: 'morning-summary', routineTask: 'routine-task', taskOverdue: 'task-overdue' })`
  - `claimSend(db, { kind, itemId = null, forDate, maxAttempts = REMINDER_MAX_ATTEMPTS }) -> Promise<string | null>`. Returns the row id when this caller owns the send. One statement:

    ```sql
    INSERT INTO notification_sends (kind, item_id, for_date, state, attempts) VALUES ($1, $2, $3, 'claimed', 1)
    ON CONFLICT ON CONSTRAINT notification_sends_once DO UPDATE
      SET state = 'claimed', attempts = notification_sends.attempts + 1, updated_at = NOW()
      WHERE notification_sends.state IN ('failed', 'queued') AND notification_sends.attempts < $4
    RETURNING id
    ```
  - `queueEvent(db, { kind, itemId, forDate }) -> Promise<boolean>`: inserts state `queued`, `ON CONFLICT DO NOTHING`.
  - `claimQueued(db, kind, { maxAttempts = REMINDER_MAX_ATTEMPTS } = {}) -> Promise<Array<{ id, itemId }>>`: one `UPDATE … SET state = 'claimed', attempts = attempts + 1 WHERE kind = $1 AND (state = 'queued' OR (state = 'failed' AND attempts < $2)) RETURNING id, item_id`.
  - `finishSends(db, ids, state) -> Promise<void>`, where `state` is `'sent' | 'failed' | 'skipped'`. An empty `ids` is a no-op.
  - `stateFor(result) -> 'sent' | 'failed' | 'skipped'` maps a `sendToAllDevices` result: `sent` → sent, `failed` → failed, anything else → skipped.
- **`reminders.js`:**
  - Pure:
    - `ukClock(now: Date) -> { date: 'YYYY-MM-DD', time: 'HH:MM' }` (Europe/London, `hourCycle: 'h23'`)
    - `summaryDue(summaryTime, now) -> 'not-yet' | 'due' | 'too-late'`: `due` from the summary time until `SUMMARY_CATCH_UP_MS` later, the same UK date only
    - `listTitles(titles, max = SUMMARY_TITLES_MAX) -> string`: `'A, B, C and 2 more'`
    - `buildReminderMessage({ id, title, details }) -> { title, body, url, tag: 'task-<id>', kind: 'task-reminder' }`
    - `buildSummaryMessage({ todayCount, overdueCount, titles, routineTitles = [], overdueTitles = [] }) -> message | null`: `null` when everything is empty; tag and kind `morning-summary`
    - `buildEventMessage(kind, titles) -> message`: title `New from routines` or `Now overdue`; tag = kind
  - Senders. `deps = { db = pool, env = process.env, send = sendToAllDevices, readSettings = readPushSettings }`. Neither throws.
    - `sendDueReminders(now, deps) -> Promise<{ due, sent, failed, skipped }>`
      - Returns zeros if `taskReminders` is off.
      - Selects open tasks with `due_date = $date AND reminder_time IS NOT NULL AND reminder_time <= $time::time`, ordered by `reminder_time, id`, `LIMIT REMINDERS_PER_TICK`. Leaves out any task with a `task-reminder` row for today in state `sent`/`claimed`/`skipped`, or `failed` at max attempts.
      - Claims each with `claimSend`, sends with `{ ttl: REMINDER_TTL_S }` and finishes with `stateFor`.
    - `sendMorningSummaryIfDue(now, deps) -> Promise<{ result: 'not-yet' | 'too-late' | 'already' | 'empty' | 'sent' | 'failed' | 'skipped' | 'error' }>`
      1. `summaryDue` gives `not-yet` or `too-late` → return it, with no claim. Log at debug: the tick asks every minute.
      2. `claimSend(summary, null, today)`; `null` → `already`.
      3. Drain events: `claimQueued(routineTask)` joined to open tasks whose routine is active (R6). Claim `task-overdue` for open tasks with `due_date = today - 1`, but only when `overdueEvents` is on.
      4. Build:
         - **Summary on:** one `buildSummaryMessage` with the switched-on events folded in.
         - **Summary off:** one `buildEventMessage` per switched-on kind with titles. The summary claim is finished `skipped`.
      5. Nothing to send → finish everything `skipped` → `empty`.
      6. Send, then finish the summary row and its event rows with the same `stateFor` (R2, R6).
  - Logs: `[reminders] sent|skipped|failed — kind=… count=… reason=…`. Never a title.

- [ ] **Step 1: Write the failing pure tests** in `tests/utils/reminders.test.js`:
  - `ukClock`:
    - `2027-07-01T23:30Z` → `{ date: '2027-07-02', time: '00:30' }`
    - `2027-03-28T01:00Z` (spring forward) → `'02:00'`
    - `2027-10-31T00:30Z` and `01:30Z` (fall back) → both `'01:30'`
  - `summaryDue('07:30', …)`: 07:29 → `not-yet`; 07:30 → `due`; 11:29 → `due`; 11:30 → `too-late`. `'22:00'` at 01:00 the next day → `not-yet` (same day only).
  - `buildSummaryMessage`:
    - `{ todayCount: 4, overdueCount: 1, titles: ['A','B','C','D'] }` → body starts `4 tasks today, 1 overdue` and contains `A, B, C and 1 more`
    - `{ todayCount: 1, overdueCount: 0, … }` → `1 task today`
    - all empty → `null`
    - events only → starts `Nothing due today` and contains `New from routines: X`
  - `buildReminderMessage({ details: '  ' })` → body `Due today`
- [ ] **Step 2: Write the failing DB tests** in `reminders.db.test.js`.
  - **Setup:** real sender, fake push service; VAPID keys from `generateVAPIDKeys()` in `env`, as `push.db.test.js` does; devices inserted directly with `newTestSubscription(fake.url, 'ok' | 'error')`. Switches saved explicitly; `env: { DEPLOY_ENV: 'prod' }`.
  - **Reminders:**
    - "sends a due timed task once, with its title": a task due 2027-01-04 at 09:00; `sendDueReminders` at 09:00 UK → one fake request whose decrypted payload has `title: <task title>`, `url: '/admin/workspace/tasks.html'`, `tag: 'task-<id>'`; a second call → no new request
    - "two ticks at once send once": `Promise.all` of two calls → exactly one request
    - "not before its time, not done tasks, not tomorrow's, not untimed ones"
    - "switch off: nothing claimed" (no row), then switched on → sends (R8)
    - "moved later after sending: no second push"; "due date moved to tomorrow: reminds tomorrow"
    - "same day catch-up, never the next day": a 09:00 reminder, first call at 15:00 → sent; another task, first call the next day → nothing
    - "fall-back day sends once": calls at `2027-10-31T00:30Z` and `01:30Z` for a 01:30 task → one request
    - "a failing device is retried, 3 attempts in all": only an `/error/` device; four calls → three requests, row `failed`, `attempts = 3`
    - "no devices: skipped, never retried": row `skipped` after one call; a device added afterwards → no request on the next call
  - **Summary:**
    - "summary sent once at its time, with counts": two tasks today, one overdue; at 07:30 → body `2 tasks today, 1 overdue`; at 07:31 → `already`
    - "empty day: nothing sent, day claimed" → `empty`, no request; a task added at 08:00 → still nothing that day
    - "catch-up window": the first call at 11:00 → sent; on another day the first call at 11:31 → `too-late`, nothing sent, queued routine events still `queued`
    - "events folded in when the summary is on": two queued `routine-task` events (one task since done, one task deleted) plus `overdueEvents` on with a task due yesterday → body has `New from routines: <the open one>` and `Overdue: <yesterday's>`; both done/deleted events end `skipped`
    - "events alone when the summary is off": `morningSummary` off, both event switches on → two requests (tags `routine-task`, `task-overdue`); summary row `skipped`
    - "events switched off are drained, not sent" (R6)
    - "a routine paused before summary time drops its event"
    - "a failed summary releases it and its events for the next tick": an `/error/` device → `failed`; the next call within the window claims the summary again and re-claims the events
- [ ] **Step 3: Run them and confirm they fail.**
  - Unit: the unit Vitest command with `tests/utils/reminders.test.js`
  - DB: `run-dbtest.sh "$PWD" tests/db/reminders.db.test.js`

  Expected: FAIL (no modules).
- [ ] **Step 4: Implement** `notificationSends.js`, `reminders.js` and the constants.
- [ ] **Step 5: Run them and confirm they pass.** Same commands. Expected: PASS.
- [ ] **Step 6: Commit** `feat: task reminders and morning summary, sent once (#549)`.

### Task 5: Routine events and the once-a-minute tick

**Files:**
- Create: `backend/utils/remindersJob.js`, `backend/tests/utils/remindersJob.test.js`
- Modify:
  - `backend/utils/routinesJob.js` (the `TODO(#549)` and the header comment)
  - `backend/scheduler.js` (re-export `startRemindersJob`)
  - `backend/server.js` (call `startRemindersJob()` after `startRoutinesJob()`)
  - `backend/tests/utils/routinesJob.test.js`, `backend/tests/db/reminders.db.test.js`

**Interfaces:**
- Consumes: `queueEvent`, `NOTIFY_KINDS` (Task 4); `sendDueReminders`, `sendMorningSummaryIfDue` (Task 4).
- Produces:
  - In `routinesJob.js`: for each created task, `queueEvent(db, { kind: NOTIFY_KINDS.routineTask, itemId: task.id, forDate: today })`, in its own try/catch.
    - A failure logs `[scheduler/routines] could not queue the routine event — taskId=…` at warn. The run's result is unchanged.
    - `makeTaskNow` (Run now) queues nothing (R5).
  - In `remindersJob.js`:
    - `REMINDERS_CRON = '* * * * *'`, timezone `Europe/London`, `name: 'push-reminders'`, `noOverlap: true`
    - `runRemindersTick({ now = new Date(), ...deps } = {}) -> Promise<{ result: 'ok' | 'overlap' | 'failed', reminders?, summary? }>`
      - Calls the two senders in order. A module-level `running` flag refuses overlap.
      - Never throws.
      - Logs `[reminders] tick — …` at debug, and at info only when something was sent, skipped or failed.
    - `startRemindersJob() -> cron task | null`: stops any earlier task first. Logs `[reminders/job] scheduled — every minute, Europe/London`, or `[reminders/job] could not register — no reminders will be sent` at error. There is no boot run: the first tick comes within a minute.

- [ ] **Step 1: Write the failing tests.**
  - **`routinesJob.test.js`** (mocked pool, as today):
    - "queues a routine-task event for each task it makes": the mocked query receives an `INSERT INTO notification_sends` with `'routine-task'` and the task id
    - "a failed queue insert is logged, and the run is still ok"
  - **`remindersJob.test.js`** (mock `node-cron` as `routinesJob.test.js` does, and inject the senders):
    - "registers one every-minute job in UK time"
    - "the cron callback runs a tick"
    - "a second tick while one runs is refused"
    - "a sender that throws gives result failed, never a throw"
  - **`reminders.db.test.js`:** "a routine task made by the daily job reaches the next summary; Run now's never does". Use the real `runRoutinesJob` with `db: pool`, then `sendMorningSummaryIfDue`.
- [ ] **Step 2: Run them and confirm they fail.**
  - Unit: the unit Vitest command with `tests/utils/routinesJob.test.js tests/utils/remindersJob.test.js tests/utils/scheduler.test.js`
  - DB: `run-dbtest.sh "$PWD" tests/db/reminders.db.test.js tests/db/routines.db.test.js`
- [ ] **Step 3: Implement**, and update `routinesJob.js`'s header ("Push reminders … see the TODO") to describe the queued event.
- [ ] **Step 4: Run them and confirm they pass.** Same commands. Expected: PASS.
- [ ] **Step 5: Commit** `feat: routine events and the reminders tick (#549)`.

### Task 6: Deploy results by push

**Files:**
- Create:
  - `backend/utils/deployReportPush.js`
  - `backend/scripts/send-deploy-push.js`
  - `backend/tests/utils/deployReportPush.test.js`
  - `backend/tests/scripts/send-deploy-push.test.js`
- Modify:
  - `backend/utils/constants.js`
  - `scripts/deploy/deploy-lib-report.sh`
  - `scripts/tests/test-deploy-report-email.sh`
  - `scripts/tests/test-deploy-no-secret-argv.sh`

**Interfaces:**
- Consumes:
  - `parseDeployReport`, `redactReportLine`, `MAX_INPUT_BYTES` from `utils/deployReport.js` (unchanged)
  - `sendToAllDevices`, `readPushSettings`, `checkVapidEnv`
- Constants: `DEPLOY_PUSH_TIMEOUT_MS = 20_000`, `DEPLOY_PUSH_TTL_S = 3600`.
- **`deployReportPush.js`:**
  - `deployCounts(reportLines) -> { vitest?: { passed, failed }, regression?: { passed, failed } }`
    - Taken only from lines starting `[deploy:vitest]` / `[deploy:regression]`, from `passed=<digits>` / `failed=<digits>`.
    - Anything not digits is ignored.
    - The last line of each kind wins.
  - `buildDeployPush(report) -> { title, body, url: '/admin/deploy.html', tag: 'deploy', kind: 'deploy' }`
    - Title: `Deploy ${verdict} — ${env}`.
    - Body for COMPLETE and FAILED: `${branch}@${sha7}`. For ROLLED BACK: `ROLLED BACK ${from7} → ${to7}`. Then one line per count present, e.g. `Vitest 812 passed, 0 failed` and `Regression 45 passed, 0 failed`.
    - The branch goes through the same one-line + `redactReportLine` + clip as the email (export a small `cleanReportValue` from `deployReport.js` if needed, without changing its output).
    - `report.problems` is never read.
  - `runDeployReportPush({ input, env = process.env, readSettings = readPushSettings, send = sendToAllDevices, timeoutMs = DEPLOY_PUSH_TIMEOUT_MS }) -> Promise<{ status: 'sent' | 'skipped' | 'failed', reason, devices }>`. Never throws. In order:
    1. VAPID not ok → skipped `unset | invalid`
    2. unparsable → skipped `bad-report`
    3. settings read throws → failed `db`
    4. `deployResults` off → skipped `off`
    5. send with `{ ttl: DEPLOY_PUSH_TTL_S }` inside a `timeoutMs` race → `timeout`
    6. map the result: `no-devices` → skipped; a devices read failure → failed `db`; `all-failed` → failed; `sent` → sent with `devices = sent`
- **`send-deploy-push.js`:**
  - Reads stdin (capped like `send-deploy-report.js`), runs `runDeployReportPush`.
  - Prints exactly one line, `[deploy-report-push] status=<s> reason=<r> devices=<n>`, then `await pool.end()` in `finally`.
  - Always exits 0.
  - Its header comment matches `send-deploy-report.js`'s.
- **`deploy-lib-report.sh`:**
  - New `send_deploy_report_push <verdict>`, called from `print_deploy_status` straight after `send_deploy_report_email "$status" || true`, also `|| true`.
  - Once per deploy (`_DEPLOY_REPORT_PUSHED`).
  - Dry run → `dstatus report-push status=skipped reason=dry-run`, no docker call.
  - No running backend → `status=skipped reason=no-backend`, plus `dwarn`.
  - Otherwise it writes the same report as the email:
    - Factor the `{ echo …; _deploy_report_lines; echo "@@problems"; _deploy_problem_lines; }` block into `_write_deploy_report <verdict> <file>`, used by both. The email's stdin is unchanged.
    - Then runs `timeout "${DEPLOY_REPORT_PUSH_TIMEOUT:-30}" docker compose -f "$COMPOSE_FILE" exec -T "$svc" node scripts/send-deploy-push.js < "$report"`.
  - Parses the line into `dstatus report-push status=… reason=… devices=…`. No line → `status=skipped reason=no-status-line` (R10); exit 124 → `status=failed reason=timeout`.
  - Never changes the verdict or exit code.

- [ ] **Step 1: Write the failing Vitest tests.**
  - **`deployReportPush.test.js`:**
    - "COMPLETE: title, branch@sha and both counts": the report has `[deploy:vitest] … passed=812 failed=0` and `[deploy:regression] … passed=45 failed=0` → title `Deploy COMPLETE — prod`; body `dev@1234abc`, `Vitest 812 passed, 0 failed`, `Regression 45 passed, 0 failed`
    - "ROLLED BACK names from → to"
    - "FAILED early: no counts, still a push"
    - **Hostile input:** the branch `"x\r\nJWT_SECRET=abc owner@example.com"`, and a problems section with `eyJhbGciOi.x.y`, `FAIL tests/routes/posts.test.js > creates a draft` and `SMTP_PASS=hunter2`. `JSON.stringify(buildDeployPush(r))` contains none of `abc`, `owner@example.com`, `eyJ`, `posts.test.js`, `hunter2`, and no `\n` inside the title.
    - **`runDeployReportPush`:**
      - VAPID unset → `skipped/unset`, with no `readSettings` call
      - switch off → `skipped/off`, with no `send` call
      - `readSettings` throws → `failed/db`
      - `send` never resolves with `timeoutMs: 50` → `failed/timeout`
      - `send` → `{ status: 'sent', sent: 2 }` gives `devices: 2`, and `send` was called exactly once with `kind: 'deploy'`
  - **`send-deploy-push.test.js`** (spawned like `send-deploy-report.test.js`):
    - no VAPID → stdout has `[deploy-report-push] status=skipped reason=unset devices=0`, exit 0
    - empty stdin with fake VAPID keys → `reason=bad-report`
    - fake VAPID keys plus `DB_HOST=127.0.0.1 DB_PORT=1` → `status=failed reason=db`, exit 0, within the spawn timeout
    - stdout and stderr never contain the fake private key
  - **DB, `reminders.db.test.js`:** "one deploy push reaches the fake push service". Real `runDeployReportPush` with the real sender and one `/ok/` device → one request; its decrypted payload title is `Deploy COMPLETE — dev` with the `[dev] ` prefix when `env.DEPLOY_ENV = 'dev'`. With `deployResults` saved `false` → no request.
- [ ] **Step 2: Write the failing shell tests.**
  - **`test-deploy-report-email.sh`:**
    - **The stub:** it saves stdin per script, so `stdin.email.N` and `stdin.push.N`, and the existing `$SENDS` counts email calls only. A new `$PUSHES` counts push calls.
    - **A new switch file `push-noline`:** the push call prints nothing (pre-part-3 image).
    - **Push assertions for each existing verdict case:** `PUSHES = 1`; argv matches `^docker compose -f [^ ]+ exec -T backend node scripts/send-deploy-push.js$`; the push stdin equals the email stdin; `[deploy:report-push] step=N status=sent` is in the log.
    - **New cases:**
      - `DEPLOY_REPORT_EMAIL=off` → emails 0, pushes 1. Update the existing "no docker call at all" assertion to "no email call".
      - Dry run → pushes 0 and `report-push status=skipped reason=dry-run`.
      - No backend → pushes 0 and `report-push status=skipped reason=no-backend`.
      - `push-noline` → `status=skipped reason=no-status-line`, with the email still `status=ok` and the exit code unchanged.
      - A hanging push with `DEPLOY_REPORT_PUSH_TIMEOUT=2` → `status=failed reason=timeout`, exit unchanged.
    - The real `deploy.sh` early-failure case also pushes exactly once.
  - **`test-deploy-no-secret-argv.sh`:** a new check 4. Run the real `send_deploy_report_push COMPLETE` with a stub `docker` that records argv, and sentinel `VAPID_PRIVATE_KEY`, `JWT_SECRET` and `DB_PASSWORD` in the environment. No sentinel appears in any recorded argv, and the call still runs in the backend service.
- [ ] **Step 3: Run them all and confirm they fail.**
  - Unit: the unit Vitest command with `tests/utils/deployReportPush.test.js tests/scripts/send-deploy-push.test.js tests/utils/deployReport.test.js tests/scripts/send-deploy-report.test.js`
  - DB: `run-dbtest.sh "$PWD" tests/db/reminders.db.test.js`
  - Shell: `bash scripts/tests/test-deploy-report-email.sh` and `bash scripts/tests/test-deploy-no-secret-argv.sh`
- [ ] **Step 4: Implement** the module, the script and the bash function.
- [ ] **Step 5: Run them all and confirm they pass,** plus the other deploy shell tests that source `deploy-lib-report.sh`: `bash scripts/tests/test-deploy-rollback.sh`, `bash scripts/tests/test-deploy-messages.sh` and `bash scripts/tests/test-deploy-dry-run.sh`. Expected: every `Passed: N  Failed: 0`. The email assertions are unchanged.
- [ ] **Step 6: Commit** `feat: push every deploy's result (#549)`.

### Task 7: Admin UI: reminder time fields, list times, the switches; admin E2E I18

**Files:**
- Modify:
  - `resources/js/admin/workspace/task-format.js`, `routine-format.js`, `task-row.js`, `task-editor.js`, `item-editor.js`, `routines.js`
  - `admin/settings.html` (Notifications card), `resources/js/admin/push.js`
  - `resources/css/styles.css` *(own section)*
  - Tests: `scripts/tests/test-workspace-format.mjs`, `backend/scripts/tests/test-admin-e2e.js` (block I18)

**Interfaces:**
- **Format helpers:**
  - `task-format.js`: `reminderText({ reminder_time, due_date }) -> string`. Returns `'Reminder 09:15'` when both are set, else `''` (R7).
  - `routine-format.js`: `routineReminderText({ reminder_time }) -> string`, giving `'Reminder 07:00'` or `''`.
- **List rows:**
  - `task-row.js` appends `el('span', { className: 'task-reminder', textContent: reminderText(task) })` after `.task-due`, when it's non-empty.
  - `routines.js` adds the routine text to its schedule line, like `leadText`.
- **Editors:**
  - `task-editor.js` `buildTaskFields`: a `Reminder time` field, `<input type="time">`, after Due. `read()` gives `reminder_time: value ? value.slice(0, 5) : null`. Hint: `Sent on the due date.`
  - `item-editor.js` supports `type: 'time'`: `<input type="time">`; an empty box reads as `null`; a value is cut to `HH:MM`.
  - The routines page's `FIELDS` gets `{ key: 'reminder_time', label: 'Reminder time', type: 'time', hint: 'Copied into each task. Sent on the due date.' }`.
- **Settings card:** the Notifications card gets, after Login alerts and before Devices:
  - checkboxes `#push-morning-summary`, `#push-task-reminders`, `#push-routine-events`, `#push-overdue-events`, `#push-deploy-results`
  - a time input `#push-summary-time`
  - each control has `data-push-setting="<field>"`; the existing `#push-login-alerts` gains `data-push-setting="loginAlerts"`
  - labels: `Morning summary` (with `at` and the time box), `Task reminders`, `Routine added a task`, `Task now overdue`, `Deploy results`
  - hints:
    - `Tasks due today and overdue, at this time. Events below are held until then.`
    - `Only tasks with a reminder time.`
    - `Every dev and prod deploy: complete, failed or rolled back. The deploy email is unchanged.`
- **`push.js`:** `initSwitch` becomes `initSwitches()`:
  - One GET.
  - Each `[data-push-setting]` control is filled from it, and on `change` PUTs `{ [field]: value }`.
  - The control is disabled while saving. On failure it is put back and the error shown in `#notifications-message`.
  - On success it is set from `res.body[field]`, so part 2's I15 stub reply `{ loginAlerts, source }` still works.
  - Messages: Login alerts keeps its exact part 2 copy (`Login alerts will be pushed.` / `… will not be pushed.`); every other control says `Saved.`

- [ ] **Step 1: Write the failing node:test cases** in `test-workspace-format.mjs`:
  - `reminderText({ reminder_time: '09:15', due_date: '2027-01-08' })` → `'Reminder 09:15'`
  - with `due_date: null` → `''`
  - `reminderText({ reminder_time: null, due_date: '2027-01-08' })` → `''`
  - `routineReminderText({ reminder_time: '07:00' })` → `'Reminder 07:00'`
- [ ] **Step 2: Run it and confirm it fails.** `docker run --rm -v "$PWD":/w -w /w node:26-bookworm-slim node --test scripts/tests/test-workspace-format.mjs`. Expected: FAIL (not exported).
- [ ] **Step 3: Write E2E block I18.**
  - **Placement:** after I15 (and after I17 once #715 is merged), before the closing `catch`/`finally`. It uses the shared logged-in `page`.
  - **Header comment:** say it never saves a real switch except Deploy results, and that its tasks are due in 2099, so no reminder can fire.
  - **Assertions**, each an `interact('Reminders I18 (x) — …')`:
    - **(a) Task form.** On `/admin/workspace/tasks.html`, add a task with due `2099-12-31` and reminder time `09:15`. The row shows `.task-reminder` with text `Reminder 09:15`. `GET /api/workspace/tasks/<id>` returns `reminder_time: '09:15'`. Clearing the time in the edit form and saving returns `null`.
    - **(b) Routine form.** On `/admin/workspace/routines.html`, add a routine with next due `2099-12-31` and reminder `07:00`. Its card shows `Reminder 07:00`.
    - **(c) Settings.** On `/admin/settings.html`, each of the six new controls shows the value from `GET /api/push/settings`.
    - **(d) Intercepted saves.** With PUTs to `/api/push/settings` intercepted (reply `{ [field]: value, source: 'db' }`), clicking `#push-task-reminders` sends exactly `{"taskReminders":<flipped>}`. Setting `#push-summary-time` to `06:45` and dispatching `change` sends exactly `{"summaryTime":"06:45"}`.
    - **(e) Real save.** Without interception, flipping `#push-deploy-results` saves for real. A reload shows the flipped value, and `finally` PUTs the original back and asserts it.
    - **(f)** No console errors on these pages.
  - **Cleanup in `finally`:** delete the task and the routine through the API.
- [ ] **Step 4: Check the E2E syntax.** Run the E2E syntax command; expected: no output, exit 0.

  If `docker network ls` shows the `pwa549` harness, also build the trimmed file (opening section, I18, closing `catch`/`finally`, per lane rules) and run it with `/tmp/claude-1000/s/359472852506/scratchpad/run-admin-e2e.sh`. Otherwise say in the report that I18 runs first on the owner's dev deploy.
- [ ] **Step 5: Implement** the helpers, the editors, the rows, the card and `initSwitches`. Use the existing `.push-switch` and `.hint` styles; add CSS only for the inline time box and `.task-reminder`.
- [ ] **Step 6: Run and confirm passing.**
  - `node --test scripts/tests/test-workspace-format.mjs` and `node --test scripts/tests/test-push-client.mjs`, both through the node:test command
  - the E2E syntax check
  - Expected: every test passes.
- [ ] **Step 7: Commit** `feat: reminder times and notification switches in the admin (#549)`.

### Task 8: Docs, full run, push

**Files:**
- Modify:
  - `docs/CHANGELOG.md`: `[Unreleased]` `- **#549:** …` part 3 entry
  - `docs/RUNBOOK.md` §15: the new switches and their dev defaults (Deploy results is on on dev too, by owner decision); how reminders, the summary, catch-up and retry behave (R2, R3); testing on dev; and:
    - the log lines
    - a `notification_sends` diagnosis query, e.g. `SELECT kind, for_date, state, attempts, updated_at FROM notification_sends ORDER BY updated_at DESC LIMIT 20;`
    - the `[deploy:report-push]` reasons and what each means
  - `docs/TESTING.md`: the new tests and expected counts, and I18
  - `docs/ARCHITECTURE.md`: the reminders tick, and the deploy push in the report step
  - `docs/SECURITY.md`: titles in encrypted payloads but never in logs; the deploy push carries no secrets, problem lines or test names
  - `CLAUDE.md`: one line each in "Key routes"/"Backend Architecture" for `utils/reminders.js` + `remindersJob.js`, and the deploy push script
  - `docs/DATABASE.md` was done in Task 1

- [ ] **Step 1: Update the docs above.**
- [ ] **Step 2: Full runs.**
  - The unit Vitest command, no files. Expected: only the 11 known failures.
  - `run-dbtest.sh "$PWD"` (all DB tests). Expected: all pass.
  - Every `scripts/tests/test-deploy-*.sh`. Expected: `Failed: 0` each.
  - The node:test files from Task 7, and the E2E syntax check.
  - Then `rm -rf backend/node_modules`.
- [ ] **Step 3: Merge `origin/dev` if it moved** (`git fetch origin && git merge origin/dev`). Re-run Step 2 after any merge.
- [ ] **Step 4: Commit** `docs: reminders, summary and deploy push (#549)` and `git push -u origin feature/issue-549-reminders`.
- [ ] **Step 5: Report back** to the coordinator: commits, exact test counts, Rulings R1 to R16 as "Decisions I made", and anything not done. The coordinator runs the fresh review and the fix pass. Open the PR (lane rules template, labels) only when the coordinator asks.

---

## Self-review notes

- **Spec coverage:**

  | Spec item | Task |
  |---|---|
  | Schema columns | 1, 3 |
  | Routine copies its time | 3 |
  | Forms and lists | 7 |
  | The tick | 5 |
  | Exactly once (`notification_sends`) | 1, 4 |
  | Claim-release on a failed push (R2) | 4 |
  | Task reminder content | 4 |
  | Catch-up (R3) | 4 |
  | Morning summary and its empty rule | 4 |
  | Events, held to summary time and folded or alone (D10) | 4, 5 |
  | "Never notify done tasks or paused routines" | 4 (R6) |
  | Logs | 4, 5 |
  | `[dev]` prefix | part 2's `buildPayload`, asserted in Task 6's DB test |
  | Dev defaults, with the Deploy results exception | 2 |
  | Logout doesn't unsubscribe | part 2, untouched |
  | The settings table | 2, 7 |
  | Deploy results, every bullet of the amended subsection | 6 |
  | Docs | 8 |
- **Types:**
  - `NOTIFY_KINDS` values match the migration's CHECK list.
  - `claimSend` / `claimQueued` / `finishSends` / `stateFor` are named the same in Tasks 4 to 6.
  - `PUSH_SETTINGS_KEYS` fields match the route schema, the card's `data-push-setting` values and E2E I18.
  - `sendToAllDevices` returns `{ status, reason, sent, failed, removed }`, as in part 2.
- **Proportion:** signatures, SQL only for the claim (the one algorithm a signature doesn't settle), test names and assertions.

## Owner decisions after planning (2026-12-26)

- **Deploy results is on by default on dev too.** R1 is confirmed, and there's no "to confirm" left.
- **Pausing a routine keeps reminders on the tasks it already made**, as R6 says: a paused routine only stops new routine events. Making it easy to pause the tasks a routine generated is a separate follow-up issue, out of scope here.
