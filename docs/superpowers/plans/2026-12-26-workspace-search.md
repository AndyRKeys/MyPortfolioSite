# Workspace search (#621): implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task by task (one agent, every task in order). A fresh reviewer, dispatched by the coordinator, then checks the whole branch. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One search box on the Workspace dashboard that finds tasks, notes, snippets, bookmarks and routines. It is backed by `GET /api/workspace/search`, and the five apps' own searches share one definition of what is searched. Tasks gets a search box of its own, and `/admin/` and `/api/` are kept out of search engines.

**Architecture:**
- **Shared definitions:** a new backend module, `backend/utils/workspaceSearch.js`, holds each app's searched fields, the tags subquery and the has-tag filter.
  - The five list routes and the new search endpoint build their SQL from it, so they can't disagree.
  - The endpoint runs one query per app in parallel and returns five groups.
- **Dashboard:** a new frontend module draws the grouped results in place of the cards while the box has text.
- **nginx:** a path `map` in each template plus one `add_header` line in the shared headers file. `robots.txt` is a `return 200` location.

**Tech Stack:** Express 5 + PostgreSQL (`pg`), zod, pino / pino-http, vanilla ES modules (no build step), Vitest (mocked pool plus real PostgreSQL), `node:test`, Puppeteer admin E2E, and nginx templates (envsubst).

**Spec:** `docs/superpowers/specs/2026-12-26-workspace-search-design.md` (approved; binding). Read it in full before Task 1. Where this plan departs from it, the departure is listed under "Spec issues" at the end, with the reason.

## Precondition (before Task 1)

The build starts only once **PR #711 (#549 part 2, push) has merged to `dev`**, because `scripts/config/nginx-security-headers.conf` is shared security core.

- [ ] `cd /tmp/claude-1000/s/359472852506/scratchpad/laneS && git fetch origin dev && git merge origin/dev` on `feature/issue-621-workspace-search`. Confirm `git log origin/dev --oneline | grep -m1 '#711'` shows the merge.
- [ ] **Check migrations again:** `ls backend/db/migrations | tail -3`. This plan adds none. If #711 added one, nothing changes here, but confirm that no new `workspace_*` column affects the searched fields.
- [ ] **Check the E2E numbering again:** `grep -n '// ── I[0-9]*:' backend/scripts/tests/test-admin-e2e.js | tail -3`. Today's last block is I14, and #711 adds I15, so this plan's block is **I16**. If the number differs, use the last block + 1 everywhere this plan says I16.
- [ ] **Check what #711 changed** in `nginx-security-headers.conf`, `test-nginx-versions.sh` (its pass count), `resources/js/admin/workspace/api.js` (401 handling or return-to) and `test-regression.sh`, and follow those changes in Tasks 4 and 5.

## Global Constraints

- No build step. Vanilla ES modules, CSP `script-src 'self'`, no inline code. No new npm dependency.
- **Backend route chain, in this order:** an inline `rateLimit(rateLimiterOptions({...}))` first (CodeQL's detector), then `resolveUser`, `authenticate`, `validateQuery`. Admin JWT only; both service scopes get 403.
- Parameterised queries only. Search terms go through `likePattern()` (`backend/utils/likePattern.js`). Type, table and column names are fixed strings in the module, never taken from the request.
- **Query `q`:** trimmed, 1 to 200 characters. It has the same base rule as `ListNotesSchema.q`, extracted once and reused.
- **The query text never appears in logs, the audit log or error reports.** Logs carry `q_length` and the per-group totals only. There is no audit row (it's a read).
- Each of these is the same in an app's own search and the Workspace search: the searched fields (spec table), the item types, the "opens at" URLs (`/admin/workspace/<app>.html?<thing>=<id>`, matching each page's `openLinked()`).
- **Response:** `{ q_length, groups: [ { type, label, total, items } ×5 ] }`, always in the order task, note, snippet, bookmark, routine.
  - 10 items per group at most.
  - Order within a group: title matches first, then `updated_at` descending, then `id`. Done tasks come after open ones.
  - The excerpt is plain text of 160 characters at most.
- `X-Robots-Tag: noindex, nofollow` on `/admin/` and `/api/` only. Public pages and `/resources/js/admin/**` carry none.
- `robots.txt` body is exactly `User-agent: *\nDisallow: /admin/\nDisallow: /api/\n`.
- No schema change and no migration (none is needed: the search reads existing columns).
- **Commit footer** on every commit:
  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_01HUDxquvo3aj5HqQddbfnJw
  ```
- **Tests run in throwaway containers** (no node or postgres on the host). Below, `$C` is `/tmp/claude-1000/s/359472852506/scratchpad/laneS`.
  - **VITEST** = `cd $C && docker run --rm -u $(id -u):$(id -g) -e HOME=/tmp -e NO_COLOR=1 -v "$PWD/backend":/w -w /w node:26-bookworm-slim sh -c 'npm ci --ignore-scripts --no-audit --no-fund >/dev/null 2>&1; npx vitest run <files>'; rm -rf backend/node_modules`
    - On a full run (no `<files>`), only the 11 known container failures are allowed: upload.test.js 1, auditLogRetention.test.js 3, migrate.test.js 7.
  - **DBTEST** = `/tmp/claude-1000/s/359472852506/scratchpad/run-dbtest.sh $C <file under backend/>; rm -rf $C/backend/node_modules`
  - **NODETEST** = `cd $C && docker run --rm -u $(id -u):$(id -g) -v "$PWD":/w -w /w node:26-bookworm-slim node --test <file>`

## Declared area

The plan touches these files and no others. If a task needs another file, stop and report.

- **Backend:**
  - `backend/utils/workspaceSearch.js` (new)
  - `backend/routes/workspace/{index,search(new),tasks,notes,snippets,bookmarks,routines}.js`
  - `backend/middleware/validate.js` (Workspace schemas only)
  - `backend/utils/constants.js` (Workspace section)
  - `backend/utils/logger.js` and `backend/app.js` (the request-log serializer only)
- **Backend tests:**
  - `backend/tests/utils/{workspaceSearch,logger}.test.js`
  - `backend/tests/routes/{workspace-search(new),workspace-tasks,service-token-scopes}.test.js`
  - `backend/tests/db/{workspaceSearchFields(new),workspaceSearch(new),tasks}.db.test.js`
- **Frontend:**
  - `resources/js/admin/workspace/{search(new),search-format(new),tasks,item-page,notes}.js`
  - `resources/js/admin-workspace-page.js`
  - `admin/workspace/{index,tasks}.html`
  - `resources/css/styles.css`
- **Script tests:**
  - `scripts/tests/{test-workspace-format.mjs,test-sw-rules.mjs,test-nginx-versions.sh,test-regression.sh}`
  - `backend/scripts/tests/test-admin-e2e.js`
  - `scripts/tests/Test-PR<N>.ps1` (new)
- **nginx:** `scripts/config/nginx-{local,dev-server,portfolio}.conf.template`
- **Shared security core:** `scripts/config/nginx-security-headers.conf`. **Task 5 only, one line plus its comment.**
- **Docs:** `docs/{SECURITY,TESTING,ARCHITECTURE,CHANGELOG}.md`, `CLAUDE.md` (the routes list), and this plan.

## Review Focus

1. **The query text reaching a log by a path other than the route's own logger.**
   - pino-http writes `req.url` and `req.query` for every request at info level, so `?q=cert` would land in the backend log. An error path could also log it.
   - Expected: no backend log line contains the query, on a 200, a 400 or a 500.
   - *Pinned in Task 3: `never writes the query text to any log line` spies on `console.log`, which carries every pino line in tests, including pino-http's.*
2. **Excerpts of non-ASCII text, and matches at the very start or end.** This covers emoji, accented letters and a match that changes length when lower-cased.
   - Expected: the excerpt never splits a character (no lone surrogate), has at most 160 characters, and includes the match. It has no `…` on a side that wasn't cut.
   - *Pinned in Task 3's `buildExcerpt` unit tests.*
3. **Typing faster than the server answers, or clearing the box while a search is in flight.**
   - Expected: an older answer never replaces a newer one, and a cleared box stays cleared with the dashboard back.
   - *Pinned in Task 4's E2E block, with a delayed stubbed response.*
4. **Queries with regex metacharacters, repeated words or mixed case in the highlighting** (`c++`, `(`, `.*`, `[`, `Cert cert CERT`).
   - Expected: no exception. Every occurrence is marked, case-insensitively and literally, and the parts join back to the original text.
   - *Pinned in Task 4's `highlightParts` node tests.*
5. **Long unbroken text on a phone** (a 300-character URL or code line in a title or excerpt).
   - Expected: no sideways scroll at 390 px. Rows stay full width and at least 44 px tall.
   - *Pinned in Task 4's E2E phone check.*

---

### Task 1: Shared search definitions, with the four searchable apps switched to them (no behaviour change)

**Files:**
- Create: `backend/utils/workspaceSearch.js`
- Modify: `backend/routes/workspace/notes.js` (`SELECT_NOTE`, `listNotes`), `snippets.js` (`SELECT_SNIPPET`, `listSnippets`), `bookmarks.js` (`SELECT_BOOKMARK`, `listBookmarks`), `routines.js` (`SELECT_ROUTINE`, `listRoutines`), and `tasks.js` (`SELECT_TASK` tags column, `HAS_TAG`)
- Test: `backend/tests/utils/workspaceSearch.test.js` (create), `backend/tests/db/workspaceSearchFields.db.test.js` (create)

**Interfaces:**
- **Produces**, in `backend/utils/workspaceSearch.js`:
  - `WORKSPACE_APPS`: a frozen array in group order. Each entry is `{ type, label, table, alias, fields, page }`.
    - `task`: Tasks, `workspace_tasks`, alias `t`, fields `['title','details']`, page `tasks.html`
    - `note`: Notes, `workspace_notes`, alias `n`, fields `['title','body_md']`, page `notes.html`
    - `snippet`: Snippets, `workspace_snippets`, alias `s`, fields `['title','body','description','language']`, page `snippets.html`
    - `bookmark`: Bookmarks, `workspace_bookmarks`, alias `b`, fields `['title','url','description']`, page `bookmarks.html`
    - `routine`: Routines, `workspace_routines`, alias `r`, fields `['title','details']`, page `routines.html`
  - `appDef(type: string) → entry`. Throws `Error('[workspaceSearch] unknown item type')` for anything else.
  - `searchCondition(type, ref: '$n') → string`, e.g. `'(n.title ILIKE $1 OR n.body_md ILIKE $1)'`.
  - `tagsColumn(type) → string`: the `COALESCE((SELECT json_agg(json_build_object('id', g.id, 'name', g.name) ORDER BY lower(g.name)) … WHERE l.item_type = '<type>' AND l.item_id = <alias>.id), '[]') AS tags` column, character for character as the routes have it today.
  - `hasTagCondition(type, ref) → string`, e.g. `'($2::uuid IS NULL OR EXISTS (SELECT 1 FROM workspace_item_tags l WHERE l.item_type = 'note' AND l.item_id = n.id AND l.tag_id = $2))'`.
  - `itemUrl(type, id) → '/admin/workspace/<page>?<type>=<encodeURIComponent(id)>'`.
  - `ref` must match `/^\$[1-9]\d*$/`. Anything else throws, so no caller can splice text into SQL.
- Later tasks rely on all of these names.

- [ ] **Step 1: Write the characterisation DB test, which must pass before any change**

`backend/tests/db/workspaceSearchFields.db.test.js`, using `describe.each` over notes, snippets, bookmarks and routines.
- Seed one item per searched field with the word `quokka` in that field only, one item with `quokka` only as a **tag name**, and one unrelated item. Seed through the existing helpers in `tests/db/helpers.js`; copy routine fields from `routines.db.test.js`.
- The snippet language seed is `quokka-lang`, and the bookmark url seed is `https://example.org/quokka`.

```js
it('searches exactly the defined fields, ignoring case', async () => {
  expect(sortedTitles(await api('get', `/workspace/${app}?q=QUOKKA`))).toEqual(fieldTitles.sort());
});
it('does not match on a tag name', ...)            // tag-only item absent from ?q=quokka
it('combines q with the tag filter', ...)          // ?q=quokka&tag=<id> → only the tagged field item
```

- [ ] **Step 2: Run it. It passes against today's code, which proves it pins current behaviour**

Run: `DBTEST tests/db/workspaceSearchFields.db.test.js`
Expected: PASS, 12 tests (4 apps × 3).

- [ ] **Step 3: Write the failing unit test**

`backend/tests/utils/workspaceSearch.test.js`:

```js
it('defines the five apps in group order with the spec fields', () => {
  expect(WORKSPACE_APPS.map(a => [a.type, a.label, a.table, a.fields])).toEqual([
    ['task', 'Tasks', 'workspace_tasks', ['title', 'details']],
    ['note', 'Notes', 'workspace_notes', ['title', 'body_md']],
    ['snippet', 'Snippets', 'workspace_snippets', ['title', 'body', 'description', 'language']],
    ['bookmark', 'Bookmarks', 'workspace_bookmarks', ['title', 'url', 'description']],
    ['routine', 'Routines', 'workspace_routines', ['title', 'details']],
  ]);
  expect(Object.isFrozen(WORKSPACE_APPS)).toBe(true);
});
it('searchCondition ORs every field with the given parameter', () => {
  expect(searchCondition('snippet', '$1')).toBe('(s.title ILIKE $1 OR s.body ILIKE $1 OR s.description ILIKE $1 OR s.language ILIKE $1)');
  expect(searchCondition('task', '$3')).toBe('(t.title ILIKE $3 OR t.details ILIKE $3)');
});
it.each([['post', '$1'], ['note', '1'], ['note', '$0'], ['note', '$1; DROP TABLE x']])(
  'refuses type %s with parameter %s', (type, ref) => expect(() => searchCondition(type, ref)).toThrow());
it('tagsColumn and hasTagCondition name the type, alias and parameter', () => {
  expect(tagsColumn('note')).toContain("l.item_type = 'note' AND l.item_id = n.id");
  expect(tagsColumn('note').trim().endsWith('AS tags')).toBe(true);
  expect(hasTagCondition('routine', '$2')).toMatch(/^\(\$2::uuid IS NULL OR EXISTS \(.*l\.item_type = 'routine' AND l\.item_id = r\.id AND l\.tag_id = \$2\)\)$/s);
});
it('itemUrl builds the opens-at path', () => {
  expect(itemUrl('note', 'abc')).toBe('/admin/workspace/notes.html?note=abc');
  expect(itemUrl('task', 'abc')).toBe('/admin/workspace/tasks.html?task=abc');
  expect(itemUrl('bookmark', 'abc')).toBe('/admin/workspace/bookmarks.html?bookmark=abc');
});
```

- [ ] **Step 4: Run it and see it fail**

Run: `VITEST tests/utils/workspaceSearch.test.js`
Expected: FAIL, because `../../utils/workspaceSearch.js` cannot be found.

- [ ] **Step 5: Implement the module (signatures above)**

The module imports nothing from `routes/`.

- [ ] **Step 6: Run the unit test**

Run: `VITEST tests/utils/workspaceSearch.test.js`
Expected: PASS.

- [ ] **Step 7: Switch the routes**

- **notes, snippets, bookmarks and routines:** each `SELECT_*` uses `${tagsColumn(type)}`. Each list `WHERE` becomes `($1::text IS NULL OR ${searchCondition(type, '$1')}) AND ${hasTagCondition(type, '$2')}`. The `ORDER BY` clauses are unchanged.
- **tasks.js:** `SELECT_TASK` uses `tagsColumn('task')`, and `HAS_TAG` becomes `hasTagCondition('task', '$2')`. Task search itself comes in Task 2.

- [ ] **Step 8: Run the characterisation test and every Workspace test**

Run: `DBTEST tests/db/` and `VITEST tests/routes/workspace- tests/utils/workspaceSearch.test.js`
Expected: every DB file passes, including `workspaceSearchFields` (12) and all existing ones, and every route test passes.

- [ ] **Step 9: Commit**

`refactor: share Workspace search fields (#621)`. The message body says there is no behaviour change and the characterisation test pins it.

---

### Task 2: Tasks accepts `q`; while searching, the done cap is lifted

**Files:**
- Modify:
  - `backend/middleware/validate.js`: add `const searchText = text.trim().max(200, 'Must be 200 characters or fewer');`. `ListNotesSchema.q` becomes `searchText.optional()`, and `ListTasksSchema` gains `q: searchText.optional()`.
  - `backend/routes/workspace/tasks.js`: `listOpen` and `listDone`.
- Test:
  - `backend/tests/routes/workspace-tasks.test.js`
  - `backend/tests/db/workspaceSearchFields.db.test.js` (add `tasks` to the `describe.each`, which lists with `status=all`)
  - `backend/tests/db/tasks.db.test.js`

**Interfaces:**
- **Consumes:** `searchCondition('task', ref)` and `likePattern(q)`.
- **Produces:**
  - `listOpen({ today, tag, dueBy, q })` and `listDone({ tag, q })`.
  - `q` is applied in all three list modes (`status=open|done|all` and `due=now`).
  - `listDone` uses `LIMIT $n` with `q ? null : DONE_TASKS_LIMIT`, because `LIMIT NULL` means no limit in PostgreSQL.
  - An empty `q` after trimming counts as no `q` (as in the other apps), so the cap applies.
  - `searchText` stays module-private and is reused by `WorkspaceSearchSchema` in Task 3.

- [ ] **Step 1: Write the failing tests**

Route test: `it.each(['?q=' + 'a'.repeat(201), '?q=a&q=b', '?q=a%00b'])('rejects %s with 400', …)`. Assert that `mockQuery` was not called.

DB tests (in `tasks.db.test.js`):

```js
it('searches title and details across open and done tasks', ...)
// ?q=quokka&status=open → open matches only; status=done → done only; status=all → both
it('combines q with the tag filter and with due=now', ...)
it('searching lifts the 200 done cap; no search keeps it', async () => {
  await pool.query(`INSERT INTO workspace_tasks (title, details, done, completed_at)
                    SELECT 'done ' || n, 'quokka', true, now() - n * interval '1 minute' FROM generate_series(1, 205) n`);
  expect((await api('get', '/workspace/tasks?q=quokka&status=done')).body).toHaveLength(205);
  expect((await api('get', '/workspace/tasks?status=done')).body).toHaveLength(200);
  expect((await api('get', '/workspace/tasks?q=%20%20&status=done')).body).toHaveLength(200);
});
```

The characterisation file gains a `tasks` row: per-field title and details, tag-name only, and `q` combined with tag.

- [ ] **Step 2: Run the tests and see them fail**

Run: `VITEST tests/routes/workspace-tasks.test.js` and `DBTEST tests/db/tasks.db.test.js` and `DBTEST tests/db/workspaceSearchFields.db.test.js`
Expected:
- All three route cases fail with a 200, because zod drops the unknown `q` key.
- The DB search tests fail, because unfiltered lists come back.

- [ ] **Step 3: Implement**

Add the schema field and wire `q` through `listOpen` and `listDone` (Interfaces above). `searchCondition('task', '$4')`, or whichever parameter number is free in each query.

- [ ] **Step 4: Run the tests again**

Same commands. Expected: PASS, and `notes.db.test.js` still passes (its `q` rule is unchanged).

- [ ] **Step 5: Commit**

`feat: search in Workspace tasks (#621)`

---

### Task 3: `GET /api/workspace/search`

**Files:**
- Create: `backend/routes/workspace/search.js`
- Modify:
  - `backend/routes/workspace/index.js`: `router.use('/search', searchRoutes)`
  - `backend/utils/workspaceSearch.js`
  - `backend/routes/workspace/tasks.js`: `SELECT_TASK` uses `dueStateSql('$1')`
  - `backend/middleware/validate.js`
  - `backend/utils/constants.js`
  - `backend/utils/logger.js` and `backend/app.js` (the pino-http `serializers.req`)
- Test:
  - `backend/tests/utils/workspaceSearch.test.js` and `backend/tests/utils/logger.test.js`
  - `backend/tests/routes/workspace-search.test.js` (create) and `backend/tests/routes/service-token-scopes.test.js` (add `['get', '/workspace/search?q=x']` to the refused list)
  - `backend/tests/db/workspaceSearch.db.test.js` (create)
  - `scripts/tests/test-sw-rules.mjs` (one case: `GET /api/workspace/search?q=x` classifies as `network-only`; no change to `sw-rules.js`)

**Interfaces:**
- **Consumes:** everything from Task 1, and `searchText` from Task 2.
- **Produces:**
  - **constants.js:** `WORKSPACE_SEARCH_GROUP_LIMIT = 10` and `WORKSPACE_SEARCH_EXCERPT_LENGTH = 160`.
  - **validate.js:** `WorkspaceSearchSchema = z.object({ q: searchText.min(1, 'Type something to search for') })`.
  - **workspaceSearch.js:**
    - `dueStateSql(todayRef) → string`: the `CASE … END` due-state expression that `SELECT_TASK` has today, moved here so the task group and the Tasks list share it.
    - `buildExcerpt(fields: Array<string|null>, q: string, max = WORKSPACE_SEARCH_EXCERPT_LENGTH) → string`. `fields` holds the app's searched fields without `title`, in definition order.
      - Whitespace runs collapse to one space, and the text is counted in code points (`Array.from`).
      - **Field choice:** the first field containing `q` case-insensitively is used, with the window centred on the first match. If no field contains it, the start of the first non-empty field is used, or `''`.
      - **Ellipses:** a `…` marks each cut side, and the result including any `…` is at most `max` code points.
      - Markdown and code stay as raw text. Nothing is rendered or stripped.
    - `searchGroup(type, q, { db = pool, today = ukDate() } = {}) → Promise<{ type, label, total, items }>`.
      - It runs one query: the searched fields, `tagsColumn`, `count(*) OVER () AS total` and `LIMIT $2` (`WORKSPACE_SEARCH_GROUP_LIMIT`).
      - It orders by `(done) ASC` (tasks only), then `(title ILIKE $1) DESC`, then `updated_at DESC`, then `id`.
      - **Every item:** `{ id, title, excerpt, tags, updated_at, url }`.
      - **Extras:** tasks add `done`, `due_date` (text `YYYY-MM-DD` or null) and `due_state`. Routines add `active`. Bookmarks add `link` (the bookmark's `url`).
      - Raw field values are never returned beyond these keys.
    - `searchWorkspace(q) → Promise<{ q_length: q.length, groups }>`. It runs `Promise.all` over `WORKSPACE_APPS`.
  - **search.js:**
    - It has its own inline limiter `{ windowMs: WORKSPACE_RATE_WINDOW_MS, limit: WORKSPACE_RATE_LIMIT, keyType: 'workspace-search' }`.
    - It keeps `router.use(noStore)`, because the 429 is sent before `authenticate` sets no-store.
    - The chain is `get('/', limiter, resolveUser, authenticate, validateQuery(WorkspaceSearchSchema), handler)`.
    - **Logs:**
      - `logger.info({ q_length, totals: { task, note, snippet, bookmark, routine } }, '[workspace/search] Searched')`.
      - On failure, `logger.error({ err, q_length }, '[workspace/search] Request failed')`, then `next(err)`.
  - **logger.js:** `redactQueryText(url: string) → string`.
    - For paths starting `/workspace/`, every `q` parameter value becomes `[redacted]`. Other URLs are returned unchanged.
    - `app.js` passes pino-http a `serializers.req` (built with `pino.stdSerializers.wrapRequestSerializer`). It applies `redactQueryText` to `url` and sets `query.q` to `'[redacted]'` when that url was redacted.
    - This also covers the five apps' existing `?q=`.

- [ ] **Step 1: Write the failing tests**

Unit tests (`workspaceSearch.test.js`):

```js
it('returns a short field whole, whitespace collapsed', () =>
  expect(buildExcerpt(['run  certbot\n renew'], 'cert')).toBe('run certbot renew'));
it('centres a match deep in a long field and marks both cuts', () => {
  const r = buildExcerpt(['a '.repeat(300) + 'NEEDLE' + ' b'.repeat(300)], 'needle');
  expect(r.startsWith('…') && r.endsWith('…')).toBe(true);
  expect([...r].length).toBeLessThanOrEqual(160);
  const at = [...r].join('').indexOf('NEEDLE'); expect(at).toBeGreaterThan(60); expect(at).toBeLessThan(100);
});
it('uses the first field that matches, in definition order', () =>
  expect(buildExcerpt(['nothing here', 'has cert'], 'cert')).toBe('has cert'));
it('falls back to the start of the first non-empty field, or empty', () => {
  expect(buildExcerpt([null, '', 'body text'], 'zzz')).toBe('body text');
  expect(buildExcerpt([null], 'x')).toBe('');
});
// Review Focus 2
it('never splits a character, and marks only the cut sides', () => {
  const r = buildExcerpt(['😀'.repeat(400) + 'café' + '😀'.repeat(400)], 'CAFÉ');
  expect(r).toContain('café');
  expect([...r].length).toBeLessThanOrEqual(160);
  expect(r).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  expect(buildExcerpt(['cert ' + 'x'.repeat(400)], 'cert').startsWith('cert')).toBe(true);
  expect(buildExcerpt(['x'.repeat(400) + ' cert'], 'cert').endsWith('cert')).toBe(true);
  expect(buildExcerpt(['İstanbul ' + 'y'.repeat(400) + ' cert'], 'cert')).toContain('cert');
});
```

`logger.test.js`: `redactQueryText('/workspace/search?q=cert&x=1')` returns `'/workspace/search?q=[redacted]&x=1'`, and `/search?q=cert` and `/workspace/tasks?status=open` come back unchanged.

Route tests (`workspace-search.test.js`, pool mocked as in `workspace-notes.test.js`):

```js
it('401 without a token, never cached', ...)                  // no-store
it.each(['test-runner', 'deploy-webhook'])('403 for a %s service token', ...)   // as in service-token-scopes.test.js
it.each([['missing', ''], ['empty', '?q='], ['spaces', '?q=%20%20%20'], ['over 200', `?q=${'a'.repeat(201)}`],
         ['twice', '?q=a&q=b'], ['NUL', '?q=a%00b']])('400 for q %s, no query run, no-store', ...)
it('answers five groups in order, even with no matches', ...) // types and labels exact; total 0, items []
it('runs one parameterised query per app; no SQL text holds the query', ...)
  // mockQuery called 5 times; every call's params[0] === likePattern('quokka'); no sql string includes 'quokka'
it('answers 429 to the 121st request in the window, with no-store', ...)
  // mockQuery → { rows: [{ count: 121, window_start: new Date() }] }, no login
it('logs q_length and totals', ...)                            // logger.info spy: objectContaining({ q_length: 15, totals: {...} }), '[workspace/search] Searched'
// Review Focus 1
it('never writes the query text to any log line', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  await call('get', '/workspace/search?q=SECRET-quokka-7');                          // 200
  await call('get', `/workspace/search?q=SECRET-quokka-${'a'.repeat(200)}`);         // 400
  mockQuery.mockRejectedValueOnce(new Error('db down'));
  await call('get', '/workspace/search?q=SECRET-quokka-7');                          // 500
  expect(log.mock.calls.flat().join('\n')).not.toContain('SECRET-quokka');
  expect(log.mock.calls.flat().join('\n')).toContain('[workspace/search]');          // the spy really saw the logs
});
```

DB tests (`workspaceSearch.db.test.js`, against the real endpoint):

```js
it('finds a word in one item of each app: five groups, right ids and urls', ...)
  // url === `/admin/workspace/notes.html?note=${id}` etc.; tags [{id,name}] present
it('returns each type its extras and nothing more', ...)
  // Object.keys(item).sort() per type, e.g. task: ['done','due_date','due_state','excerpt','id','tags','title','updated_at','url']
it('matches %, _ and \\ literally', ...)                      // same cases as notes.db.test.js
it('caps a group at 10 and reports the full total', ...)      // 12 matching notes → items 10, total 12
it('orders title matches first, then most recently updated, then id; done tasks last', ...)
it('returns excerpts as plain text centred on the match', ...) // body '<b>x</b> **y** cert' → excerpt contains it verbatim
it('cannot drift: each app\'s own search returns exactly the group\'s items', async () => {
  // Seed every searched field of every app, plus done tasks, tag-only items and a '%' title.
  for (const q of ['quokka', 'QUOKKA-lang', 'example.org/quokka', '%']) {
    const { body } = await api('get', `/workspace/search?q=${encodeURIComponent(q)}`);
    for (const g of body.groups) {
      const own = (await api('get', `/workspace/${APP_PATH[g.type]}?q=${encodeURIComponent(q)}${g.type === 'task' ? '&status=all' : ''}`)).body;
      expect(g.total).toBe(own.length);
      expect(g.items.map(i => i.id).sort()).toEqual(own.map(i => i.id).sort());   // seeds keep each group ≤ 10
    }
  }
});
```

`test-sw-rules.mjs`: add one case asserting `classify({ url: '/api/workspace/search?q=x', method: 'GET', mode: 'cors', … })` returns `'network-only'`.

- [ ] **Step 2: Run the tests and see them fail**

Run: `VITEST tests/utils/workspaceSearch.test.js tests/utils/logger.test.js tests/routes/workspace-search.test.js tests/routes/service-token-scopes.test.js` and `DBTEST tests/db/workspaceSearch.db.test.js`
Expected: FAIL. `buildExcerpt` and `redactQueryText` are not exported, and the route answers 404. The sw-rules case already passes (it is a guard, not new behaviour).

- [ ] **Step 3: Implement** the Interfaces above.

- [ ] **Step 4: Run the tests again, then the full suites**

Run:
- The Step 2 commands.
- `VITEST` with no files.
- `DBTEST tests/db/`.
- `NODETEST scripts/tests/test-sw-rules.mjs`.

Expected:
- Everything passes except the 11 known container failures.
- `admin-no-store.test.js` passes and covers the new route automatically.
- `search.test.js`'s "never queries Workspace tables" still passes.

- [ ] **Step 5: Commit**

`feat: add GET /api/workspace/search (#621)`

---

### Task 4: Dashboard search, the Tasks search box, `#q=` on the app pages, and E2E block I16

**Files:**
- Create:
  - `resources/js/admin/workspace/search-format.js` (pure, no DOM)
  - `resources/js/admin/workspace/search.js` (`initWorkspaceSearch()`)
- Modify:
  - `admin/workspace/index.html`: a `<form id="workspace-search" role="search">` above the card grid, holding:
    - an `<input type="search" id="workspace-search-input" aria-label="Search the Workspace" placeholder="Search tasks, notes, snippets…" maxlength="200" autocomplete="off" enterkeyhint="search">`
    - a hidden ✕ `<button type="button" aria-label="Clear search">`
    - `<p id="workspace-search-alert" class="form-error" role="alert">`
    - `<div id="workspace-search-results" hidden>`

    The grid and Tags card are wrapped in `<div id="workspace-home">`.
  - `resources/js/admin-workspace-page.js`: call `initWorkspaceSearch()`.
  - `admin/workspace/tasks.html`: a `<div class="task-search" role="search">` above `.task-filters`, with `<input type="search" id="task-search" aria-label="Search tasks" placeholder="Search tasks" maxlength="200" autocomplete="off" enterkeyhint="search">`.
  - `resources/js/admin/workspace/tasks.js`: `filter.q`, sent as `q`. Typing debounces with `SEARCH_DELAY_MS` and reloads without closing an open task form. The empty text becomes "No tasks match these filters." when `q` is set.
  - `item-page.js` and `notes.js`: import `SEARCH_DELAY_MS` from `search-format.js` instead of their own copies. On load, read `#q=` (below).
  - `resources/css/styles.css`: rows full width, `min-height: 44px`, `overflow-wrap: anywhere` on title and excerpt, `mark` styled for light and dark. Reuse the Workspace list and row classes where they fit.
  - `scripts/tests/test-workspace-format.mjs`
  - `backend/scripts/tests/test-admin-e2e.js`

**Interfaces:**
- **Consumes:** the Task 3 response shape, and `api` / `showError` from `api.js`.
- **Produces** (`search-format.js`):
  - `SEARCH_DELAY_MS = 300`.
  - `highlightParts(text, q) → Array<{ text: string, mark: boolean }>`: case-insensitive, every occurrence, literal (no `RegExp` built from user text). The joined parts always equal `text`.
  - `groupHeading({ label, total }) → 'Notes · 12'`.
  - `showAllText({ label, total, items })` → `''` when `total <= items.length`, else `'Show all 12 in Notes'`.
  - `showAllHref(group, q) → '<items[0].url path>#q=<encodeURIComponent(q)>'`. The app page comes from the item URL, so the frontend holds no copy of the page map.
  - `hostOf(link) → hostname | ''`.
  - `readLinkedQuery(hash) → string`: `q` from a `#q=…` fragment, trimmed and cut to 200 characters. Returns `''` when it's absent or malformed, and never throws.
- **Page behaviour:**
  - **Fragment handling:** the app pages (`item-page.js`, `notes.js`, `tasks.js`) call `readLinkedQuery(location.hash)` before their first load. If it is non-empty, they fill the box, set `filter.q` and remove the fragment with `history.replaceState(null, '', location.pathname + location.search)`.
  - Tasks also sets `filter.status = 'all'`, so the count matches the group's `total`.
  - The fragment never reaches the server or any log.
- **`search.js` behaviour:**
  - **Searching:** input is debounced with `SEARCH_DELAY_MS`. A `latest` counter drops stale answers, and clearing bumps the counter too.
  - **Showing results:** non-empty text hides `#workspace-home` and shows the results. Empty groups are hidden, and "No matches in the Workspace" shows when all groups are empty.
  - **Clearing:** ✕ or Escape empties the box and the results, and shows `#workspace-home` again.
  - **Submitting:** submit (Enter, or the phone's search key) calls `preventDefault`, searches at once and blurs the input.
  - **Rows:** each row is an `<a href=item.url>` holding the title and the excerpt (highlighted with `<mark>` via `el()` and `textContent` only) plus tags.
    - Tasks show a done tick or due badge (reuse `dueText` from `task-format.js`).
    - Routines show "Paused" when `!active`.
    - Bookmarks show `hostOf(link)`.
  - Errors go to `showError(alertBox, err, 'search')`, and the dashboard stays usable.
  - The dashboard's own address is never changed.

- [ ] **Step 1: Write the failing node tests** (`scripts/tests/test-workspace-format.mjs`)

```js
test('highlightParts marks every occurrence, any case, literally', () => {
  const parts = highlightParts('Cert cert CERT', 'cert');
  assert.deepEqual(parts.filter(p => p.mark).map(p => p.text), ['Cert', 'cert', 'CERT']);
  assert.equal(parts.map(p => p.text).join(''), 'Cert cert CERT');
});
// Review Focus 4
test('highlightParts treats regex characters as text and never throws', () => {
  for (const q of ['c++', '(', '.*', '[', '\\', '$&']) {
    const text = `a ${q} b`;
    const parts = highlightParts(text, q);
    assert.equal(parts.map(p => p.text).join(''), text);
    assert.deepEqual(parts.filter(p => p.mark).map(p => p.text), [q]);
  }
  assert.deepEqual(highlightParts('abc', ''), [{ text: 'abc', mark: false }]);
  assert.equal(highlightParts('İstanbul cert', 'cert').map(p => p.text).join(''), 'İstanbul cert');
});
test('group heading and show-all text', () => {
  assert.equal(groupHeading({ label: 'Notes', total: 12 }), 'Notes · 12');
  assert.equal(showAllText({ label: 'Notes', total: 12, items: Array(10) }), 'Show all 12 in Notes');
  assert.equal(showAllText({ label: 'Notes', total: 3, items: Array(3) }), '');
  assert.equal(showAllHref({ items: [{ url: '/admin/workspace/notes.html?note=1' }] }, 'a b&c'),
    '/admin/workspace/notes.html#q=a%20b%26c');
});
test('readLinkedQuery reads #q= safely', () => {
  assert.equal(readLinkedQuery('#q=%20cert%20'), 'cert');
  assert.equal(readLinkedQuery(''), '');
  assert.equal(readLinkedQuery('#q=%E0%A4%A'), readLinkedQuery('#q=%E0%A4%A'));   // no throw
  assert.equal(readLinkedQuery('#q=' + 'a'.repeat(300)).length, 200);
});
test('hostOf', () => { assert.equal(hostOf('https://example.com/x'), 'example.com'); assert.equal(hostOf('nope'), ''); });
```

- [ ] **Step 2: Run them and see them fail**

Run: `NODETEST scripts/tests/test-workspace-format.mjs`
Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `search-format.js`.

- [ ] **Step 3: Implement `search-format.js`, then run the node tests again**

Expected: PASS, with 5 more passing tests than the baseline count in docs/TESTING.md.

- [ ] **Step 4: Write E2E block I16** in `test-admin-e2e.js`, after the last Workspace or #711 block and before Cleanup

Name it `// ── I16: Workspace search (#621)` with the log line `🔎 I16 — Workspace search`.

Seeding (all titles start with `[E2E]`, so the global cleanup catches leftovers):
- Use the API with the test token. Seed one task, note, snippet, bookmark and routine, each holding `WORD = 'qkk' + Date.now().toString(36)`.
- The note's title is `[E2E] <img src=x onerror="window.e2eXss=1"> ${WORD}`.
- The snippet's body is `'x'.repeat(300) + WORD`, and the bookmark's url is `https://example.com/${'y'.repeat(300)}/${WORD}`.

The `interact()` assertions:
1. Typing `WORD` on `/admin/workspace/` shows 5 groups, with headings `Tasks · 1` … `Routines · 1`. `#workspace-home` is hidden, and `location.search === '' && location.hash === ''`.
2. The hostile title shows as text: the row's `textContent` includes `<img`, the results hold no `img`, and `window.e2eXss === undefined`.
3. Every `mark` in the results reads `WORD` (any case).
4. Clicking the note row lands on `notes.html?note=<id>` with the editor open on that title.
5. Back on the dashboard, Escape restores `#workspace-home` and empties the results. The same happens with the ✕ button.
6. **Review Focus 3:**
   - With request interception, the first search (`WORD.slice(0, 4)`) is held for 1500 ms and answered with a stub group titled `STALE`. The full `WORD` is typed straight after and passes through.
   - After 2 s, no `STALE` row exists and the `WORD` results show.
   - Then type, press Escape before a held answer arrives, wait 2 s: the results stay empty and the home stays visible.
7. **Review Focus 5 (phone, 390×844, `isMobile`):**
   - `document.documentElement.scrollWidth <= innerWidth` with results shown.
   - The box width is at least 90 % of `innerWidth`.
   - Every row's `getBoundingClientRect().height >= 44`.
8. **Tasks page:** typing `WORD` in `#task-search` shows only the seeded task.
9. **Fragment:** `notes.html#q=${WORD}` fills `#note-search` with `WORD`, lists the seeded note, and leaves `location.hash === ''`.
10. No console errors during the block.
11. Delete the seeded items through the API at the end of the block.

- [ ] **Step 5: Check the syntax, then run the block locally**

Run: `cd $C && docker run --rm -v "$PWD":/w -w /w node:26-bookworm-slim node --check backend/scripts/tests/test-admin-e2e.js`
Expected: no output, exit 0.

Then:
1. Install the modules: `cd $C && docker run --rm -u $(id -u):$(id -g) -e HOME=/tmp -v "$PWD/backend":/w -w /w node:26-bookworm-slim npm ci --ignore-scripts --no-audit --no-fund`
2. Run the harness, which uses the `portfolio_dev-backend:latest` image read-only and starts and removes its own containers: `bash /tmp/claude-1000/s/359472852506/scratchpad/e2e/run.sh "$C" 2>&1 | tee /tmp/claude-1000/s/359472852506/scratchpad/e2e-621.log`
3. Clean up: `rm -rf backend/node_modules`

Expected:
- Every `Workspace search —` line is ✅.
- Any failures in other blocks also fail on a run of the unchanged `origin/dev` commit. Record both counts in the PR.

- [ ] **Step 6: Implement** `search.js`, the HTML, `tasks.js`, the `#q=` reading in `item-page.js` and `notes.js`, and the CSS. Then rerun Step 5 until the I16 lines all pass. Also run `NODETEST scripts/tests/test-workspace-format.mjs` and `VITEST` (full).

- [ ] **Step 7: Commit**

`feat: Workspace search box and Tasks search (#621)`

---

### Task 5: `X-Robots-Tag` on /admin/ and /api/, plus robots.txt (the only shared-core change)

**Files:**
- Modify:
  - `scripts/config/nginx-local.conf.template`, `nginx-dev-server.conf.template` and `nginx-portfolio.conf.template`:
    - Beside the `$hsts_header` map, add `map $request_uri $robots_tag { "~^/(admin|api)(/|\?|$)" "noindex, nofollow"; default ""; }` with a comment.
    - In the main site server (next to `/manifest.webmanifest`), add `location = /robots.txt { default_type text/plain; return 200 "User-agent: *\nDisallow: /admin/\nDisallow: /api/\n"; }`.
  - `scripts/config/nginx-security-headers.conf` (**shared core**): add one line, `add_header X-Robots-Tag $robots_tag always;`, with a comment in the style of the HSTS one. It says why the value comes from a map in each template, that nginx omits a header whose value is empty, and that it carries #621.
  - `scripts/tests/test-nginx-versions.sh`:
    - Add a `test_robots <base>` function, called for each template.
    - Render with `BACKEND_HOST=127.0.0.1`, so an `/api/` request fails fast as a 502 instead of waiting on DNS. Nothing else in the script calls `/api/`.
  - `scripts/tests/test-regression.sh`: a new section, "Search engines (#621)", after the CSP/HSTS section.

**Interfaces:**
- **Consumes:** nothing from earlier tasks.
- **Produces:** the nginx behaviour below.
- **Why `$request_uri` and not the spec's `$uri`:** the `/api/` location runs `rewrite ^/api/(.*)$ /$1 break;`, so `$uri` is `/posts` by the time headers are sent, and `/api/` would get no header.

- [ ] **Step 1: Write the failing checks in `test-nginx-versions.sh` (`test_robots`)**

For each template:
- `curl -sk -D - -o /dev/null` on these paths prints a header matching `grep -i '^x-robots-tag: noindex, nofollow'`:
  - `/admin/`
  - `/admin/workspace/`
  - `/api/posts` (502 is fine; the header is `always`)
- These paths have **no** `x-robots-tag` header:
  - `/`
  - `/blog/`
  - `/resources/js/admin/workspace/search.js`
- `/robots.txt`:
  - answers 200
  - has `content-type: text/plain`
  - its body is `cmp`-identical to `printf 'User-agent: *\nDisallow: /admin/\nDisallow: /api/\n'`
  - carries `content-security-policy`
  - has no `x-robots-tag`

- [ ] **Step 2: Run it and see it fail**

Run: `cd $C && docker run --rm -v "$PWD":/repo -w /repo nginx:alpine sh -c 'apk add -q bash curl git openssl; git config --global --add safe.directory /repo; bash scripts/tests/test-nginx-versions.sh'`
Expected: the new header and robots checks FAIL for all three templates, and the existing checks still pass.

- [ ] **Step 3: Implement** the map, the location and the shared-file line.

- [ ] **Step 4: Run it again**

Same command. Expected: `Failed: 0`, and `Passed:` equals the baseline plus 7 checks × 3 templates. Record the exact number for TESTING.md.

- [ ] **Step 5: Add the regression checks** (these run after deploy and can't run here)

In `test-regression.sh`:
- `check "X-Robots-Tag on /admin/" HEAD "$BASE_URL/admin/" 200 "X-Robots-Tag: noindex, nofollow" -I`, and the same for `/api/posts`.
- A loop over `/` and `/blog/` that passes only when `curl -sI … | grep -i '^x-robots-tag'` is empty, using the HSTS block's pass/fail style.
- `check "robots.txt disallows /admin/" GET "$BASE_URL/robots.txt" 200 "Disallow: /admin/"`, and the same for `Disallow: /api/`.

Run: `bash -n scripts/tests/test-regression.sh && bash scripts/tests/test-regression-token.sh`
Expected: exit 0, and the token test still passes.

- [ ] **Step 6: Commit**

`feat: keep /admin/ and /api/ out of search engines (#621)`. The message body names the shared-core line.

---

### Task 6: Docs, smoke script, PR

**Files:**
- Modify:
  - `docs/SECURITY.md`:
    - The `/api/workspace/*` row gains `GET /api/workspace/search`: admin only, rate limited, query never logged (length and counts only), request-log `q` redacted.
    - A short "Search engines" note for `X-Robots-Tag` and `robots.txt`.
  - `docs/TESTING.md`:
    - New test files and their case counts, the node-test count, and the `test-nginx-versions.sh` pass count.
    - The "Search engines" regression checks, and the DB file count in the `test-workspace-db.sh` line.
    - An E2E table row for I16.
  - `docs/ARCHITECTURE.md`: the `workspace/` tree line gains search.
  - `docs/CHANGELOG.md`: under `## Unreleased (dev)` → `### Added`, add `- **#621:** …`.
  - `CLAUDE.md`: the `backend/routes/workspace/` bullet gains `search.js` and the shared `utils/workspaceSearch.js`. The Workspace frontend list gains `search.js`.
  - `DATABASE.md`: unchanged (no schema change). State this in the PR checklist.
- Create: `scripts/tests/Test-PR<N>.ps1`, after the PR number is known. Follow `Test-PR710.ps1`'s style, with `-BaseUrl` / `-Insecure`. It checks:
  - 401 on `/api/workspace/search?q=x` without a login
  - `X-Robots-Tag` on `/admin/` and absent on `/`
  - `/robots.txt` body

- [ ] **Step 1: Update the docs.** Then `grep -rn "workspace/search\|X-Robots-Tag\|#621" docs CLAUDE.md` shows each file above.

- [ ] **Step 2: Run everything one last time**

- `VITEST` (full): only the 11 known failures.
- `DBTEST tests/db/`: all pass.
- `NODETEST scripts/tests/test-workspace-format.mjs` and `NODETEST scripts/tests/test-sw-rules.mjs`: all pass.
- The nginx test command from Task 5: `Failed: 0`.
- The `node --check` on the E2E file.

Record the exact counts.

- [ ] **Step 3: Commit the docs, push, and open the PR to `dev`**

- **Commit:** `docs: Workspace search (#621)`, then `git push`.
- **Body:** write `/tmp/claude-1000/s/359472852506/scratchpad/pr-621.md` from `.github/pull_request_template.md`, every section filled.
  - **Test plan:** dev-server commands with a `# comment` above each and the expected output after. Use `curl.exe` from Windows against `https://dev.andykeys.me:3001`, and `docker compose exec backend …` in `~/MyPortfolioSite-dev` for logs, e.g. `docker compose logs backend --since 5m | grep -c 'SECRET'` → `0`.
  - Include `Closes #621` and a "Decisions I made" section, which copies this plan's list below plus anything new.
  - End with a squash message in a fenced block, then the Claude Code footer from lane-rules.
- **Create:** `gh pr create --base dev --title "Workspace search (#621)" --body-file /tmp/claude-1000/s/359472852506/scratchpad/pr-621.md`.
- **Labels:** `gh api -X DELETE "repos/AndyRKeys/MyPortfolioSite/issues/621/labels/in%20progress"; gh api -X POST repos/AndyRKeys/MyPortfolioSite/issues/621/labels -f 'labels[]=awaiting review'`.

- [ ] **Step 4: Write `Test-PR<N>.ps1`**

Parse-check it: `docker run --rm -v "$PWD":/w mcr.microsoft.com/powershell pwsh -NoProfile -Command '$e=$null; [System.Management.Automation.Language.Parser]::ParseFile("/w/scripts/tests/Test-PR<N>.ps1", [ref]$null, [ref]$e) | Out-Null; $e.Count'`. Expected: `0`.

Commit `test: add Test-PR<N>.ps1 for Workspace search (#621)`, push, and add its command to the PR's smoke-test section (`gh pr edit <N> --body-file …`).

---

## Decisions this plan makes beyond the spec

1. **Module and API names:** `backend/utils/workspaceSearch.js` (`WORKSPACE_APPS`, `searchCondition`, `tagsColumn`, `hasTagCondition`, `itemUrl`, `buildExcerpt`, `searchGroup`, `searchWorkspace`, `dueStateSql`) and the route `backend/routes/workspace/search.js`.
2. **The due-state SQL is shared:** `dueStateSql` moves out of `SELECT_TASK`, so the task group and the Tasks list share one due-state expression and no new copy is made.
3. **Task order:** within the task group, open tasks come before done ones, and title matches first within each.
4. **Tasks `q` and the cap:** `q` applies to `due=now` too. An empty `q` after trimming keeps the 200 done cap.
5. **Shared validation:** a shared `searchText` zod base, used by `ListNotesSchema` (so snippets, bookmarks and routines get it through their aliases), `ListTasksSchema` and `WorkspaceSearchSchema`. Only the endpoint requires `min(1)`.
6. **The search route keeps `router.use(noStore)`,** so its 429 is no-store too.
7. **Backend request-log redaction:** `q` is redacted in pino-http's request line for `/workspace/` paths. This also covers the apps' existing `?q=`.
8. **"Show all" uses a `#q=` fragment, not `?q=`.** A fragment never reaches nginx or the backend logs, following the #566 precedent. Each app removes it from the address once read. Tasks opened this way show status "All", so the count matches.
9. **"Show all N in X"** appears only when a group has more than its 10 shown items. Its target page comes from the item URL, so the frontend keeps no copy of the page map.
10. **Excerpts:**
    - Whitespace collapses, and Markdown and code stay raw text.
    - Ellipses count within the 160 code points.
    - The field order is the definition order without `title` (so a title-only bookmark match shows the URL start).
11. **`q_length` is `q.length`** (UTF-16 units, the same measure as zod's `max(200)`). The log key for the counts is `totals`.
12. **Tasks page:** its search box is its own `role="search"` row above the filters. Typing doesn't close an open task form.
13. **Shared constants:**
    - `SEARCH_DELAY_MS` moves to `search-format.js` and is imported by `item-page.js`, `notes.js`, `tasks.js` and `search.js`.
    - `WORKSPACE_SEARCH_GROUP_LIMIT` and `WORKSPACE_SEARCH_EXCERPT_LENGTH` go in `constants.js`.
14. **Extra guards:** `test-sw-rules.mjs` gains a guard that the search endpoint is network-only, and `service-token-scopes.test.js` gains the route.
15. **nginx header test:** `test-nginx-versions.sh` checks the headers and robots.txt for all three templates before deploy. To make `/api/` testable there it renders with `BACKEND_HOST=127.0.0.1`.
16. **Smoke script:** a `Test-PR<N>.ps1` is added after the PR opens. The E2E block is I16, subject to the precondition check.
17. **Task shape:** this follows the suggested shape. Task 1 refactors all five list routes' tags and tag-filter pieces, but Tasks' `q` waits for Task 2.

## Spec issues found (the spec is unchanged; these are for the owner)

1. **`map $uri` misses `/api/`.** The `/api/` location rewrites `$uri` to drop `/api` before headers are sent, so the spec's `map $uri …` would leave every API response without `X-Robots-Tag`. This plan uses `$request_uri` (Task 5).
2. **`ListNotesSchema.q` has no minimum.** It accepts `''` and treats it as no search, so "reuse it" alone can't give the endpoint its 1-character minimum. This plan extracts the shared base and adds `min(1)` for the endpoint only.
3. **The query text does reach logs.**
   - pino-http logs `req.url` and `req.query` at info level, so the spec's "spy on the logger" test would pass while every `?q=` was written to the backend log. This plan redacts it there (Decision 7).
   - **nginx's access log still records `GET /api/workspace/search?q=…`,** as it already does for the apps' own `?q=` searches. That log is only on the host, but the anti-goal's "logs record only its length and the result counts" isn't fully met.
   - Fixing it needs an owner decision: a `log_format` in the three templates that drops query strings for `/api/workspace/`, or the search moved to a POST body. Neither is in this plan.
4. **Due now isn't on this page.** It is on `/admin/` (the admin dashboard), not `/admin/workspace/`, so "above the counts and Due now" can't be followed literally. The Workspace page has the app cards (which show the counts) and the Tags card. The box goes above the cards, and results replace the cards and Tags.
5. **No 401 redirect exists.** The Workspace pages show the shared "Your login has expired. Log in again" link (`showError`) on a 401, so the spec's "normal admin redirect to login" has nothing to follow. The plan uses `showError`, plus whatever #711 changes there (precondition).
6. **`authenticate` doesn't cover a 429.** The spec says `authenticate` sets no-store "on everything behind the login", but a 429 from the limiter is sent before `authenticate` runs. The route keeps `router.use(noStore)` (Decision 6).

## Owner decision after planning (2026-12-26)

nginx's access log keeps the full request line, including `?q=`. It is host-only (Docker stdout; `docker logs` needs the `docker` group, which only `modnar3` is in) and the owner wants it for investigating any break-in. No task strips it, and no reviewer should flag it. The no-query-text rule covers the backend's logs (pino and pino-http), audit, client errors and alerts. Note it in SECURITY.md's Workspace search paragraph in Task 6.
