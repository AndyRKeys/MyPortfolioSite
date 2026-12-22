# Workspace Notes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Notes app in the admin Workspace: Markdown notes stored in PostgreSQL, pinned and tagged, replacing the browser-only private notes box.

**Architecture:** One new table, `workspace_notes`, behind `/api/workspace/notes`, built the same way as Tasks (#548) and reusing its shared tags, transaction helper, route chain and page modules. The browser renders Markdown with the already-vendored `marked` and `DOMPurify`.

**Tech Stack:** Node/Express (ES modules), Zod 4, PostgreSQL 16, Vitest, vanilla JS and CSS, Puppeteer for the deploy's browser tests. No new dependencies.

**Spec:** issue #550 (phase 2 of epic #553). Design decisions shared with Tasks: [2026-12-21-workspace-tasks-design.md](../specs/2026-12-21-workspace-tasks-design.md). Pattern to copy: `backend/routes/workspace/tasks.js`, `backend/tests/routes/workspace-tasks.test.js`, `backend/tests/db/tasks.db.test.js`, `resources/js/admin/workspace/tasks.js`.

## Global Constraints

- Branch `feature/issue-550-workspace-notes` from `dev`. Work in an independent clone, never a linked worktree.
- Limits: title 1 to 200 characters after trimming, body up to 50,000 characters, tag names 1 to 40, at most 10 tags per note, search text up to 200 characters.
- Bad input or malformed ID 400, unknown ID 404, no login 401.
- Route chain: `rateLimit(rateLimiterOptions({...}))` created inline in the route file (key type `workspace-notes`), then `resolveUser`, `authenticate`, `noStore` on reads, `validate(Schema)` on writes. Same `WORKSPACE_RATE_*` constants.
- SQL is always parameterised. Titles go in the audit log only. Note bodies go in no log and no audit detail.
- Failures log through the shared logger as `[workspace/notes]`, with the operation and ID, never a title or body.
- Notes never appear on public pages or in `/api/search`. `/api/search` is publicly cached (`publicCache(60)`), so it must not change at all; the Notes page's own `?q=` search is the only search.
- Markdown: `marked` v9 (UMD, global `marked`, `resources/vendor/marked@9.1.6/marked.min.js`) and DOMPurify (ESM, `resources/vendor/dompurify@3.5.1/purify.es.js`). Every rendered string goes through `DOMPurify.sanitize` before it reaches `innerHTML`. Links open with `rel="noopener noreferrer"`. No new vendored files, so no CSP change.
- CSP: no inline scripts or handlers. Database text is written with `textContent` or `escapeHtml`, except sanitised Markdown output.
- Touch areas at least 44px, visible focus, light and dark mode, and no meaning carried by colour alone.
- Code style: 2 spaces in `backend/`, 4 in `resources/js/`. Section comments are `// ── Name`.
- Commit messages are imperative and end with:
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`
- **Running tests from a clone** (there is no Node on the host). `$REPO` is the clone's absolute path. Start the throwaway database once: `docker run -d --name sdd-test-pg -e POSTGRES_PASSWORD=unused -e POSTGRES_DB=workspace_test postgres:16-alpine` (skip if `docker ps` already lists it). Then:
  - All backend tests: `docker run --rm --network container:sdd-test-pg -v $REPO/backend:/app -v /app/node_modules -w /app -e DB_HOST=127.0.0.1 -e DB_PORT=5432 -e DB_NAME=workspace_test -e DB_USER=postgres -e DB_PASSWORD=unused portfolio_dev-backend npx vitest run`. Baseline on `dev`: 415 passed, 2 failed (both in `tests/routes/deploy.test.js`, queue-based trigger; they fail only in this throwaway container). Anything else failing is yours.
  - Real-database tests: the same command ending `npx vitest run --config vitest.db.config.js`. Baseline: 3 files, 26 tests, all pass.
  - Browser text tests: `docker run --rm -v $REPO:/repo -w /repo portfolio_dev-backend node --test scripts/tests/test-workspace-format.mjs`.
  - If `package.json` changes, the image's `node_modules` is stale: say so in the report rather than working around it.
- Never touch `~/MyPortfolioSite-dev` or `~/MyPortfolioSite` (the dev and prod deploy checkouts), never read `.env` files, never deploy, never push to `dev` or `main`.

## Review Focus

1. **Search text with `%`, `_` or `\`:** matches those characters literally, not as wildcards. (Task 1)
2. **A note saved from two tabs:** the second save wins and nothing 500s; deleting a note open in another tab makes that tab's save say it no longer exists, and the typed text stays in the editor. (Tasks 1 and 2)
3. **Hostile Markdown** (`<script>`, `<img src=x onerror=…>`, `[x](javascript:alert(1))`, raw `<iframe>`): the preview shows none of it running, and links that survive open in a new tab with `rel="noopener noreferrer"`. (Tasks 2 and 4)
4. **Leaving with unsaved changes** (another note, the browser's back button, closing the tab): a warning, and Cancel keeps the text. (Task 2)
5. **Importing the old notes twice** (double click, or two tabs): one note, and `localStorage` is cleared only after the server confirms the save. (Task 3)

## Files

| File | Responsibility |
|---|---|
| `backend/db/migrations/005_workspace_notes.sql`, `backend/db/schema.sql` | Table |
| `backend/middleware/validate.js` | `CreateNoteSchema`, `UpdateNoteSchema`, `ListNotesSchema` |
| `backend/routes/workspace/notes.js`, `index.js` | API, and the note count in `/summary` |
| `resources/js/admin/workspace/markdown.js` | `renderMarkdown(md)` |
| `resources/js/admin/workspace/notes.js`, `note-editor.js` | Notes page |
| `resources/js/admin/workspace/import-notes.js` | Import from the old box |
| `resources/js/admin-workspace-notes-page.js`, `admin/workspace/notes.html` | Entry point and page |
| `admin/workspace/index.html`, `resources/js/admin/workspace/hub.js`, `counts.js`, `admin/index.html` | Notes tile and counts |
| `admin/media.html`, `resources/js/admin-media-page.js`, `resources/js/admin/notes.js` (deleted) | Old box removed |

---

### Task 1: Notes table and API

**Files:**
- Create: `backend/db/migrations/005_workspace_notes.sql`, `backend/routes/workspace/notes.js`, `backend/tests/routes/workspace-notes.test.js`, `backend/tests/db/notes.db.test.js`
- Modify: `backend/db/schema.sql`, `backend/middleware/validate.js`, `backend/routes/workspace/index.js`, `backend/tests/db/helpers.js` (truncate `workspace_notes`, add `createNote(body)`), `backend/tests/db/schema.db.test.js` if it lists tables

**Interfaces:**
- Consumes: `withTransaction`, `setItemTags(client, 'note', id, names)`, `clearItemTags`, `requireUuid()`, `logAudit(req, action, type, id, { title })`, `validate`, `validateQuery`.
- Produces, all admin-only under `/api/workspace/notes`. A note is `{ id, title, body_md, pinned, created_at, updated_at, tags: [{ id, name }] }`, tags ordered by lower-case name.
  - `GET /?q=&tag=` → array of notes, pinned first, then `updated_at` newest first, then `id`.
  - `GET /:id`, `POST /` (`{ title, body_md?, pinned?, tags? }` → 201), `PATCH /:id` (any of those fields), `DELETE /:id` → `{ deleted: true }`.
  - `GET /api/workspace/summary` → `{ tasks: {...as now}, notes: { total } }`.
  - Audit actions `workspace.note.create`, `workspace.note.update`, `workspace.note.pin`, `workspace.note.unpin`, `workspace.note.delete`, entity type `note`.

- [ ] **Step 1: Migration.** `workspace_notes`: `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`, `title TEXT NOT NULL`, `body_md TEXT NOT NULL DEFAULT ''`, `pinned BOOLEAN NOT NULL DEFAULT false`, `created_at`/`updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`, index on `(pinned DESC, updated_at DESC)`. `IF NOT EXISTS` throughout. Add the same to `schema.sql` beside the Workspace tables.
- [ ] **Step 2: Schemas** in `validate.js`, reusing the task schemas' `text`, title and tag pieces: `body_md` up to 50,000 (`'Must be 50,000 characters or fewer'`), `pinned` boolean. `UpdateNoteSchema` is the partial and rejects an empty body `{}` as the task one does. `ListNotesSchema`: `q` trimmed, up to 200; `tag` a UUID.
- [ ] **Step 3: Write the failing route tests** in `workspace-notes.test.js` (mocked pool, as `workspace-tasks.test.js`): 401 without a token on all five routes; 400 for missing, empty, spaces-only and 201-character titles, a 50,001-character body, `pinned: 'yes'`, 11 tags, a 41-character tag, a NUL in the title, a 201-character `q`, a non-UUID `tag`, a non-UUID `:id`, and `PATCH {}`.
- [ ] **Step 4: Write the failing database tests** in `notes.db.test.js`: create with tags returns the note and `GET /:id` returns the same; only a title is needed (`body_md: ''`, `pinned: false`, `tags: []`); list order is pinned first, then newest `updated_at`; editing a note moves it to the top of its group; `q` matches title or body case-insensitively; `q` of `50%` matches `50%` but not `500`, and `a_b` doesn't match `axb`; `tag` filters; deleting removes its tag links but keeps the tag; unknown ID gives 404 on get, patch and delete; audit rows hold the title and never the body; pinning writes `workspace.note.pin` and nothing else; `/summary` returns `notes.total`.
- [ ] **Step 5: Run both and see them fail** (commands in Global Constraints).
- [ ] **Step 6: Implement `backend/routes/workspace/notes.js`** on the pattern of `tasks.js` and mount it at `/notes` in `index.js`. Search uses `ILIKE` on `title` and `body_md` with `%`, `_` and `\` escaped in the bound value. A patch that changes only `pinned` logs pin or unpin, not update.
- [ ] **Step 7: Run both suites.** Expected: the baselines plus the new tests, all passing.
- [ ] **Step 8: Commit** `feat: add Workspace notes API (#550)`.

### Task 2: The Notes page

**Files:**
- Create: `admin/workspace/notes.html`, `resources/js/admin-workspace-notes-page.js`, `resources/js/admin/workspace/notes.js`, `resources/js/admin/workspace/note-editor.js`, `resources/js/admin/workspace/markdown.js`
- Modify: `admin/workspace/index.html` (Notes tile), `resources/js/admin/workspace/hub.js` and `counts.js` (note count on the tile, e.g. "3 notes"), `admin/index.html` (Workspace card text "Tasks and notes"), `resources/css/styles.css`, `resources/js/admin/workspace/api.js` (`errorMessage` gets `thing = 'note'` from callers; no new code if it already takes `thing`)

**Interfaces:**
- Consumes: Task 1's API; `api`, `showError` from `api.js`; `buildTagInput(names)` (`{ root, read(), setExisting(tags) }`); `el` from `utils/dom.js`.
- Produces: `renderMarkdown(md: string) → string` (sanitised HTML) in `markdown.js`, exported for Task 4's browser test. DOM ids Task 4 relies on: `#note-search`, `#note-tag-filter`, `#new-note`, `#note-list` (rows have class `note-row`, title in `.note-title`), editor `.note-editor` with title input `.note-editor input[type=text]`, textarea `.note-editor textarea`, buttons named "Edit", "Preview", "Pin"/"Unpin", "Save", "Delete", preview pane `.note-preview`.

- [ ] **Step 1: Page.** `notes.html` copies `tasks.html`'s head, header, nav and footer scripts, adds `<script src="/resources/vendor/marked@9.1.6/marked.min.js"></script>` before the entry module, and holds: a "New note" button, search box, tag filter, alert and status lines, the list, and the editor area.
- [ ] **Step 2: `renderMarkdown(md)`** calls `marked.parse(md)`, then `DOMPurify.sanitize` with a DOMPurify `afterSanitizeAttributes` hook (added once, at module load) that sets `target="_blank"` and `rel="noopener noreferrer"` on every `<a>`.
- [ ] **Step 3: List.** Pinned notes first under "Pinned", then the rest; each row shows title, first 120 characters of the body as plain text, tags and "Edited <date>". Search waits 300 ms after typing and ignores answers to older searches. Empty states: "No notes yet. Write your first one." and "No notes match."
- [ ] **Step 4: Editor.** Opening a note shows title, tag input and Markdown textarea, with Edit / Preview toggle (preview uses `renderMarkdown`), Pin/Unpin, Save, Delete (confirm naming the title) and Close. Save disables itself while in flight. A 404 on save says the note no longer exists and keeps the text. Unsaved changes: opening another note or closing asks first (`confirm`), and `beforeunload` warns while there are unsaved changes.
- [ ] **Step 5: Tile and counts.** The Workspace page gets a Notes tile after Tasks, linking to `/admin/workspace/notes.html`, its description replaced by the count when it loads.
- [ ] **Step 6: Check in a browser is not available to you;** instead run the three test commands (nothing should change) and re-read every place database text reaches the page, confirming it goes through `textContent` or `renderMarkdown`.
- [ ] **Step 7: Commit** `feat: add Notes page (#550)`.

### Task 3: Import the old private notes, remove the old box

**Files:**
- Create: `resources/js/admin/workspace/import-notes.js`
- Modify: `resources/js/admin/workspace/notes.js` (calls it), `admin/media.html` (delete the "Private notes" card), `resources/js/admin-media-page.js` (drop `initNotes`)
- Delete: `resources/js/admin/notes.js`

**Interfaces:**
- Consumes: `api('POST', '/notes', …)`.
- Produces: `offerImport(onImported: (note) => void)`. Shows a banner `#import-notes` only when `localStorage.privateProjectNotes` holds non-blank text.

- [ ] **Step 1:** Banner text "You have notes saved in this browser from the old Media page." with buttons "Import into Notes" and "Discard". Import creates one note titled `Imported private notes` with the old text as `body_md`, disables the button while in flight, removes the `localStorage` key only after a 201, then hides the banner and opens the new note. Discard asks for confirmation, then removes the key. A failed import keeps the key and shows the error.
- [ ] **Step 2:** Remove the old card, its entry-point call and `admin/notes.js`. `grep -rn "private-notes\|privateProjectNotes\|initNotes" admin resources/js` then finds only `import-notes.js`.
- [ ] **Step 3: Run the three test commands.** Expected: unchanged.
- [ ] **Step 4: Commit** `feat: import old private notes into Notes (#550)`.

### Task 4: Activity log, deploy tests and docs

**Files:**
- Modify: `resources/js/admin/activity.js` (class and icon for the five note actions: create success, update and pin/unpin info, delete danger), `backend/scripts/tests/test-admin-e2e.js`, `backend/tests/e2e/public-pages.spec.js` and `backend/scripts/tests/test-public-pages.js` if they list admin pages, `backend/tests/routes/search.test.js`, `docs/DATABASE.md`, `docs/DEPENDENCIES.md`, `docs/CHANGELOG.md`, `docs/TESTING.md`, `docs/ARCHITECTURE.md`, `CLAUDE.md`

- [ ] **Step 1: Search stays public-only.** Add a test to `search.test.js` that the SQL `/api/search` runs never mentions `workspace_`.
- [ ] **Step 2: Deploy browser test.** Add the Notes page to the admin page list (`['Notes page', '/admin/workspace/notes.html', '#note-search']`). Add flow I9 on the I8 pattern, note titled `[E2E] Workspace note`, tag `e2e-test`: create; body `# Heading\n\n<script>window.e2eXss=1</script><img src=x onerror="window.e2eXss=1">[bad](javascript:window.e2eXss=1) [good](https://example.com)`; preview shows an `<h1>`, no `<script>`, no `onerror`, no `javascript:` href, `window.e2eXss` undefined, and the good link has `rel="noopener noreferrer"`; pin and see it under Pinned; search finds it; filter by tag finds it; delete. Extend the existing cleanup to delete notes with that title through the API. Dashboard card count stays 9.
- [ ] **Step 3: Docs.** `DATABASE.md`: the table, index and `note` item type. `DEPENDENCIES.md`: Notes page added to the marked and DOMPurify "used by" rows. `ARCHITECTURE.md` and `CLAUDE.md`: route, page and table (CLAUDE.md's table list and Admin Panel bullets). `TESTING.md`: Notes in the Workspace tests section and the I9 browser flow. `CHANGELOG.md` `Unreleased`: Notes app, import, old box removed.
- [ ] **Step 4: Run the three test commands.** Expected: baselines plus all new tests passing.
- [ ] **Step 5: Commit** `test: cover Notes in deploy tests, document Notes (#550)`.
