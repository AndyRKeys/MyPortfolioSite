> Archived: fully shipped (#548, release 2026-12-21-2). Relative links to `../specs/` now resolve under `docs/superpowers/specs/`.

# Workspace and Tasks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Workspace area in the admin console with a Tasks app, shared tags, and a "Due now" list on the dashboard.

**Architecture:** Three PostgreSQL tables behind `/api/workspace` routes in the existing Express app. Vanilla ES modules render the pages, sharing one task row between the dashboard and the Tasks page. The backend alone decides what "today" and "overdue" mean.

**Tech Stack:** Node/Express (ES modules), Zod 4, PostgreSQL 16, Vitest, vanilla JS and CSS, Puppeteer for the deploy's browser tests. No new dependencies.

**Spec:** [2026-12-21-workspace-tasks-design.md](../specs/2026-12-21-workspace-tasks-design.md)

## Global Constraints

- Branch `feature/issue-548-workspace-tasks`. Rebase on `dev` after #613 merges, before opening the PR.
- Limits: title 1 to 200 characters after trimming, details up to 10,000, tag names 1 to 40, at most 10 tags per item, 200 completed tasks listed.
- Bad input or malformed ID 400, unknown ID 404, no login 401, tag name taken 409.
- Route chain: `rateLimit(rateLimiterOptions({...}))` created inline in each route file, then `resolveUser`, `authenticate`, `noStore` on reads, `validate(Schema)` on writes.
- SQL is always parameterised. Titles go in the audit log only. Details go in no log.
- Failures log through the shared logger as `[workspace/tasks]` or `[workspace/tags]`, with the operation and ID, never a title.
- CSP: no inline scripts or handlers. Database text is written with `textContent` or `escapeHtml`.
- Touch areas at least 44px, visible focus, light and dark mode, and no meaning carried by colour alone.
- Code style: 2 spaces in `backend/`, 4 in `resources/js/`. Section comments are `// ── Name`.
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- 17 existing backend tests fail on Windows with or without these changes. Compare against that baseline; the full suite must pass on the dev deploy.

## Review Focus

1. **Double-tapping "Add task" or pressing Enter twice:** one task, not two. (Task 5)
2. **Ticking or saving a task that was deleted on another device:** says it no longer exists, and typed text stays. (Task 5)
3. **A page left open overnight:** yesterday's "Today" becomes "Overdue" when the owner comes back to the tab. (Task 5)
4. **Untidy tag input** such as `Server, server ,, `: one tag, "Server". (Tasks 2 and 5)
5. **Values PostgreSQL rejects** (30 February, year 0001, a NUL character): 400 with a reason, not 500. (Task 2)

## Files

| File | Responsibility |
|---|---|
| `backend/db/migrations/004_workspace_tasks.sql`, `backend/db/schema.sql` | Tables |
| `backend/db/transaction.js` | `withTransaction` |
| `backend/utils/uuid.js`, `backend/utils/ukDate.js` | ID check, UK date |
| `backend/utils/workspaceTags.js` | Tags for any item type |
| `backend/routes/workspace/{index,tasks,tags}.js` | API |
| `resources/js/admin/workspace/` | `api.js`, `task-format.js`, `task-row.js`, `task-editor.js`, `tag-input.js`, `tasks.js`, `due-now.js`, `hub.js` |
| `resources/js/admin-workspace-page.js`, `admin-workspace-tasks-page.js` | Page entry points |
| `admin/workspace/index.html`, `admin/workspace/tasks.html` | Pages |
| `backend/tests/db/`, `backend/vitest.db.config.js`, `scripts/tests/test-workspace-db.sh` | Tests on real PostgreSQL |
| `scripts/tests/test-workspace-format.mjs` | Tests of the browser's text and grouping functions |
| `.github/workflows/workspace.yml` | Runs both on each PR |

---

### Task 1: Tables, and a way to test against real PostgreSQL

**Files:**
- Create: `backend/db/migrations/004_workspace_tasks.sql`, `backend/vitest.db.config.js`, `backend/tests/db/schema.db.test.js`, `scripts/tests/test-workspace-db.sh`, `.github/workflows/workspace.yml`
- Modify: `backend/db/schema.sql`, `backend/vitest.config.js` (exclude `**/tests/db/**`), `docs/DATABASE.md`

**Interfaces:**
- Produces: tables `workspace_tasks`, `workspace_tags`, `workspace_item_tags` with the spec's columns. `bash scripts/tests/test-workspace-db.sh` runs every `backend/tests/db/*.db.test.js`.

- [ ] **Step 1: Write the runner.** `test-workspace-db.sh` sources `lib-postgres.sh`, creates database `workspace_test`, exports `DB_HOST="$PGHOST" DB_NAME=workspace_test DB_USER=postgres`, then runs `npx vitest run --config vitest.db.config.js` in `backend/` and exits with its status. The config keeps `setupFiles` and `env` from the main one, includes only `tests/db/**/*.db.test.js`, and sets `fileParallelism: false`.
- [ ] **Step 2: Write the workflow.** On pull requests that touch `backend/**`, `resources/js/admin/workspace/**`, `scripts/tests/**` or the workflow itself, plus `workflow_dispatch`. Read-only permissions and the action SHAs from `ci.yml`. Node 22, `npm ci` in `backend` with `PUPPETEER_SKIP_DOWNLOAD=1` and `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`, then the script.
- [ ] **Step 3: Write the failing tests** in `schema.db.test.js`, using the real `pool`:
  - `applies schema.sql and all migrations twice without error`: run `schema.sql`, then `runMigrations` as `migrate.js` exports it, then `schema.sql` and `004` again.
  - `rejects a priority outside low, normal, high`: rejects with code `23514`.
  - `treats Server and server as the same tag`: the second insert rejects with code `23505`.
  - `deleting a tag deletes its links`: 0 rows left in `workspace_item_tags`.
- [ ] **Step 4: See it fail.** Push, then `gh workflow run workspace.yml --ref feature/issue-548-workspace-tasks`. GitHub only accepts this once the workflow is on the default branch, so until then open a draft PR and let it trigger. Expected: `relation "workspace_tasks" does not exist`.
- [ ] **Step 5: Write the tables** in both SQL files as the spec's Data section gives them, using `CREATE TABLE IF NOT EXISTS`, `CREATE UNIQUE INDEX IF NOT EXISTS workspace_tags_name_lower ON workspace_tags (lower(name))` and `CREATE INDEX IF NOT EXISTS workspace_item_tags_item ON workspace_item_tags (item_type, item_id)`.
- [ ] **Step 6: See it pass**, add the three tables to `docs/DATABASE.md`, and commit: `feat: add Workspace tables (#548)`.

---

### Task 2: Create and list tasks

**Files:**
- Create: `backend/db/transaction.js`, `backend/utils/uuid.js`, `backend/utils/ukDate.js`, `backend/utils/workspaceTags.js`, `backend/routes/workspace/index.js`, `backend/routes/workspace/tasks.js`
- Modify: `backend/app.js` (mount `/workspace`; add `PATCH` to the CORS methods, which lack it), `backend/middleware/validate.js`, `backend/utils/constants.js`, `backend/routes/cv.js` and `travel.js` (import `UUID_RE` in place of their own copies)
- Test: `backend/tests/utils/ukDate.test.js`, `backend/tests/routes/workspace-tasks.test.js`, `backend/tests/db/tasks.db.test.js`

**Interfaces:**
- Produces:
  - `withTransaction(fn: (client) => Promise<T>): Promise<T>`: commits, or rolls back and rethrows. Always releases the client.
  - `UUID_RE`, and `requireUuid(param = 'id')`: middleware, 400 `{ error: 'Invalid id' }`.
  - `ukDate(at = new Date()): string`: `YYYY-MM-DD` in `Europe/London`, through `Intl.DateTimeFormat`.
  - `setItemTags(client, itemType, itemId, names: string[]): Promise<void>`: replaces the set, reusing tags regardless of case.
  - `clearItemTags(client, itemType, itemId): Promise<void>`.
  - `findDueTasks(date: string): Promise<Task[]>`: open tasks due on or before `date`, exported from `routes/workspace/tasks.js`.
  - `Task` JSON: `{ id, title, details, priority, due_date, done, completed_at, created_at, updated_at, tags: [{ id, name }], due_state, days_overdue }`. Tags sort by name. Done tasks always have `due_state: 'none'` and `days_overdue: 0`.
  - `CreateTaskSchema`, `UpdateTaskSchema`, `TagNameSchema`. Constants `WORKSPACE_RATE_WINDOW_MS = 60 * 1000`, `WORKSPACE_RATE_LIMIT = 120`, `DONE_TASKS_LIMIT = 200`.

- [ ] **Step 1: Write the failing date tests**

```js
expect(ukDate(new Date('2026-07-01T23:30:00Z'))).toBe('2026-07-02'); // 00:30 BST
expect(ukDate(new Date('2026-12-21T23:30:00Z'))).toBe('2026-12-21'); // 23:30 GMT
expect(ukDate(new Date('2026-12-22T00:30:00Z'))).toBe('2026-12-22'); // 00:30 GMT
```

- [ ] **Step 2: Write the failing route tests**, with the pool mocked as in `posts.test.js`:
  - Every route without a token returns 401: `GET` and `POST /workspace/tasks`, and `GET /workspace/tasks/:id`.
  - `POST` returns 400 with no insert for each of: `title: ''`, `title: '   '`, a 201-character title, details of 10,001, `priority: 'urgent'`, `due_date: '2026-02-30'`, `'0001-01-01'` and `'21/12/2026'`, 11 tags, a 41-character tag, a tag containing a comma, and `title: 'a\u0000b'`.
  - `GET /workspace/tasks/not-an-id` returns 400. `?status=maybe`, `?tag=abc`, `?due=later` and `?status=open&status=done` each return 400.
  - An unknown UUID returns 404 `{ error: 'Task not found' }`.
  - Reads send `Cache-Control: no-store`.
  - `OPTIONS /workspace/tasks` from an allowed origin lists `PATCH`.
- [ ] **Step 3: Write the failing database tests**, sending real requests through `createApp()`:
  - `creates a task with tags and returns it`: 201, `due_date` is the exact string sent, and tags are `[{ name: 'server' }, { name: 'site' }]`.
  - `reuses tags regardless of case and spacing`: tags `['Server', 'server ', '']` give one tag, "Server".
  - `lists open tasks in order`: insert undated high, later normal, today low, today high and two overdue. Expect earliest due first, then high before low on the same day, then undated last.
  - `reports due_state and days_overdue`: due two days ago gives `overdue` and 2, today gives `today` and 0.
  - `due=now returns only overdue and today, open only`.
  - `done lists most recently completed first, at most 200`.
  - `filters by tag and still returns all of each task's tags`.
  - `rolls back the task when saving tags fails`: use a trigger that raises on `workspace_item_tags`; expect 500 and no task row.
- [ ] **Step 4: Run and see them fail.** `cd backend && npx vitest run tests/utils/ukDate.test.js tests/routes/workspace-tasks.test.js`. Expected: import errors, then 404s.
- [ ] **Step 5: Implement.** Empty tag names are dropped before validation. `due_date` allows 2000-01-01 to 2099-12-31. Return dates with `to_char(due_date, 'YYYY-MM-DD')`. Pass `ukDate()` in as a parameter. Upsert tags one at a time in name order with `ON CONFLICT (lower(name)) DO UPDATE SET name = workspace_tags.name RETURNING id`, so two saves can't deadlock. `status` defaults to `open`; `all` returns open tasks, then done ones. Creating writes audit action `workspace.task.create` with `{ title }`.
- [ ] **Step 6: See both suites pass**, check that the `cv` and `travel` results match the baseline, and commit: `feat: add task create and list API (#548)`.

---

### Task 3: Change and delete tasks

**Files:** Modify `backend/routes/workspace/tasks.js`. Test in the same two test files.

**Interfaces:**
- Produces: `PATCH /workspace/tasks/:id` returns the updated `Task`. `DELETE` returns `{ deleted: true }`.

- [ ] **Step 1: Write the failing tests**
  - 401 without a token, 400 for a malformed ID, 404 for an unknown one, on both routes.
  - `PATCH` with `{}` or only unknown fields returns 400 `Nothing to change`.
  - `changes only the fields sent`: patch the title, and details, due date, priority and tags are unchanged.
  - `null clears the due date and details`, and `title: null` returns 400.
  - `done: true sets completed_at; false clears it`. Sending `done: true` twice keeps the first `completed_at`.
  - `tags: [] removes all tags`, and leaving out `tags` keeps them.
  - `deleting a task removes its tag links and keeps the tags`.
  - Audit actions: a title change writes `update`; `done` writes `complete` or `reopen`; both at once write both; sending the `done` value it already has writes none. No row contains the details text.
- [ ] **Step 2: Run and see them fail** with 404 from the missing routes.
- [ ] **Step 3: Implement.** In one transaction, select the row `FOR UPDATE`, merge, and update. Write audit rows after the commit.
- [ ] **Step 4: See them pass and commit:** `feat: add task update and delete API (#548)`.

---

### Task 4: Tags and counts

**Files:** Create `backend/routes/workspace/tags.js`. Modify `backend/routes/workspace/index.js`. Test in `backend/tests/routes/workspace-tags.test.js` and `backend/tests/db/tags.db.test.js`.

**Interfaces:**
- Produces: `GET /workspace/tags` returns `[{ id, name, item_count }]` by name. `PATCH /workspace/tags/:id` with `{ name }` returns the tag. `DELETE` returns `{ deleted: true }`. `GET /workspace/summary` returns `{ tasks: { open, overdue, due_today } }` as numbers.

- [ ] **Step 1: Write the failing tests**
  - 401, malformed 400 and unknown 404 on each route.
  - Renaming to another tag's name in different case returns 409 `{ error: 'A tag called "server" already exists' }`. Changing only the case of its own name returns 200.
  - Unused tags are listed with `item_count: 0`.
  - Deleting a tag keeps the tasks.
  - Summary with one overdue, one today, one undated and one done overdue task: `{ open: 3, overdue: 1, due_today: 1 }`. Strictly equal, because PostgreSQL returns counts as strings.
  - Audit rows `workspace.tag.rename` with `{ title: 'old → new' }` and `workspace.tag.delete` with `{ title: name }`. The Activity page displays `title`.
- [ ] **Step 2: See them fail, implement (map error code `23505` to 409), see them pass.**
- [ ] **Step 3: Commit:** `feat: add Workspace tags and summary API (#548)`.

---

### Task 5: The Tasks page

**Files:**
- Create: `admin/workspace/tasks.html` (copy the shell of `admin/activity.html`, title "Tasks | Admin | AK Portfolio"), `resources/js/admin-workspace-tasks-page.js`, and in `resources/js/admin/workspace/`: `api.js`, `task-format.js`, `task-row.js`, `task-editor.js`, `tag-input.js`, `tasks.js`
- Modify: `resources/css/styles.css`, `resources/js/admin-subnav.js`, `.github/workflows/workspace.yml` (run the `.mjs` test)
- Test: `scripts/tests/test-workspace-format.mjs`, run with `node --test`

**Interfaces:**
- Produces:
  - `api(method, path, body?)`: returns parsed JSON, or throws `ApiError { status, message }`. Status is 0 when the network fails.
  - `errorMessage(err): string`, the only place that words errors.
  - `dueText(task)`, `groupTasks(tasks): [{ key, heading, tasks }]` (empty groups left out), `extractLinks(text): string[]`, `parseTags(text): string[]`, `countText({ open, overdue })`.
  - `buildTaskRow(task, { onToggle, onOpen }): HTMLLIElement`. Without `onOpen`, the title is a link to `/admin/workspace/tasks.html?task=<id>`.
  - `initTasks()`.

- [ ] **Step 1: Write the failing format tests**

```js
assert.equal(dueText({ due_state: 'overdue', days_overdue: 1 }), '1 day overdue');
assert.equal(dueText({ due_state: 'overdue', days_overdue: 2 }), '2 days overdue');
assert.equal(dueText({ due_state: 'today' }), 'Due today');
assert.equal(dueText({ due_state: 'later', due_date: '2027-01-08' }), 'Fri 8 Jan 2027');
assert.equal(dueText({ due_state: 'none', due_date: null }), '');
assert.deepEqual(parseTags('Server, server ,, '), ['Server']);
assert.deepEqual(extractLinks('see https://a.test/x. and javascript:alert(1)'), ['https://a.test/x']);
assert.equal(countText({ open: 5, overdue: 1 }), '5 open tasks, 1 overdue');
assert.equal(countText({ open: 1, overdue: 0 }), '1 open task');
assert.equal(countText({ open: 0, overdue: 0 }), 'No open tasks');
```

  Also: `groupTasks` returns Overdue, Today, Later, No date, Done in that order.

- [ ] **Step 2: See them fail, implement `task-format.js`, see them pass.**
- [ ] **Step 3: Write failing browser checks** in the scratchpad: Edge through `playwright-core`, a small static server, and an in-memory stand-in for the API. They're for development only; Task 7 adds the permanent ones. Check that:
  - Adding by Enter shows the task in its group, clears the box and keeps focus in it.
  - Two quick submits send one `POST`.
  - Ticking strikes the row through and keeps it in place; unticking undoes it. If saving fails, the tick goes back and a message appears.
  - Opening a title shows the form and sets `?task=<id>`. Loading that address opens the task, switching to All if it's done.
  - The open form shows "Added 21 Dec 2026, last changed 22 Dec 2026" in UK time, and lists web links from the details, opening in a new tab with `rel="noopener noreferrer"`.
  - Opening another task with unsaved changes asks first. Cancel closes without saving. Leaving the page with unsaved changes triggers the browser's own warning.
  - A 401 on save keeps the text and shows the login link in a new tab. Saving works after the token is replaced.
  - A 404 on save or tick says "This task no longer exists." and keeps the text.
  - Returning to the tab on a later date reloads the list, unless a form is open.
  - A title of `<img src=x onerror=alert(1)>` shows as text.
  - Tag suggestions add and remove a tag in the text box.
- [ ] **Step 4: Implement the page.** Take the look from the approved mockup (`mock-build.js`): `.task`, `.task-check`, `.task-meta`, `.tag-chip`, `.quick`, `.fields`, `.filters`. Use existing colour variables, adding tokens where the mockup had fixed colours. Tag suggestions are buttons under the field. Message areas use `role="status"`, or `role="alert"` for errors. Focus moves to the title field on opening and back to the row's title on closing. Copy:
  - Placeholder "What needs doing?", button "Add task", summary "Add a date, priority, tags or details"
  - Empty: "Nothing to do. Add your first task above." Filtered: "No tasks match these filters."
  - Failed load: "Couldn't load your tasks." with a "Try again" button
  - Delete: `Delete "<title>"? This can't be undone.` Unsaved: "Discard your unsaved changes?"
  - Login: "Your login has expired. Log in again in a new tab, then save."
  - Network: "Couldn't reach the server. Check your connection and try again."
- [ ] **Step 5: Add Workspace to the admin menu** after Dashboard, icon 🗂, active on every path starting `/admin/workspace/`. Add `justify-content: safe center`.
- [ ] **Step 6: Run the browser checks** in light and dark at 1280px and 375px. Expected: all pass, no console errors, no sideways scrolling, and "Dashboard" reachable in the menu at 700px.
- [ ] **Step 7: Commit:** `feat: add Tasks page (#548)`.

---

### Task 6: Dashboard and Workspace page

**Files:**
- Create: `admin/workspace/index.html`, `resources/js/admin-workspace-page.js`, `resources/js/admin/workspace/due-now.js`, `resources/js/admin/workspace/hub.js`
- Modify: `admin/index.html`, `resources/js/admin.js`, `resources/css/styles.css`

**Interfaces:**
- Consumes: `api`, `errorMessage`, `buildTaskRow`, `countText` from Task 5.
- Produces: `initDueNow()`, `initHub()`.

- [ ] **Step 1: Write failing browser checks**, set up as in Task 5:
  - No due tasks: the "Due now" section is hidden. A failed load shows "Couldn't load your tasks."
  - Seven due: five rows, and the link reads "All tasks (7 due)". Up to five due: "All tasks".
  - Ticking a task updates the Workspace card's count.
  - The Workspace card is first and reads "5 open tasks, 1 overdue". If the summary fails it reads "Tasks, with notes and more to come".
  - Workspace page: one Tasks tile with counts. Tags show "Used by 3 items". Renaming to a taken name shows the server's message and keeps the text.
  - Deleting a used tag asks `Delete "server"? It will be removed from 3 items. The items stay.` An unused one asks `Delete "server"?`
  - No tags: "No tags yet. Add them to a task and they'll appear here."
- [ ] **Step 2: See them fail, implement, see them pass** in both themes and widths.
- [ ] **Step 3: Commit:** `feat: add Workspace page and Due now list (#548)`.

---

### Task 7: Activity log, deploy tests, docs and review

**Files:** Modify `admin/activity.html`, `resources/js/admin/activity.js`, `backend/scripts/tests/test-admin-e2e.js`, `backend/tests/e2e/public-pages.spec.js`, `backend/scripts/tests/test-public-pages.js`, `backend/tests/e2e/error-logger-all-pages.spec.js` if it lists pages, `docs/CHANGELOG.md`, `docs/ARCHITECTURE.md`, `docs/TESTING.md`, `README.md`, `CLAUDE.md`

- [ ] **Step 1: Activity.** Add a "Workspace" filter button (`data-activity-filter="workspace"`), and a class and icon for all seven actions: create and complete success, update and rename info, reopen warn, deletes danger.
- [ ] **Step 2: Deploy browser tests.** The existing checks expect 8 menu items and 8 cards, so change both to 9. Without that, the deploy rolls back. Add both pages to the page lists, and add one flow for a task titled `[E2E] Workspace task` due today with tag `e2e-test`: add, see it under Today, see it on the dashboard, tick, untick, edit the title, filter by tag, delete. The `finally` block deletes the task and the tag through the API, touching only that title and tag.
- [ ] **Step 3: Docs.** CHANGELOG entry, new test scripts in TESTING and the README script list, routes and pages in ARCHITECTURE, tables, routes and admin pages in CLAUDE.md.
- [ ] **Step 4: Accessibility review** with `design:accessibility-review`: keyboard only, contrast in both themes, labels, focus order, 375px. Fix what it finds.
- [ ] **Step 5: Run everything.** Backend tests against the Windows baseline, `node --test scripts/tests/test-workspace-format.mjs`, the browser checks, and the Workspace workflow on GitHub.
- [ ] **Step 6: Commit and open the PR to `dev`:** `feat: add Workspace and Tasks to the admin console (#548)`. Fill in the template, include exact test commands, and switch the label to `awaiting review`. After the dev deploy, check that the full backend suite, all browser suites and the CSP scan passed.
