# Workspace search (#621): design

**Status:** design agreed 2026-12-26. Building waits until #549 part 2 (push, PR #711) merges, because the search-engine header belongs in the shared security headers file, which that lane holds (see "Constraints").

## Intent

Andy keeps his own things in the admin Workspace: tasks, Markdown notes, snippets, bookmarks and routines. Today, finding "that note about the cert" or "the snippet for the backup command" means guessing which app it's in and searching there. Tasks can't be searched at all.

He wants **one search box that finds anything in the Workspace**. He uses it on both the phone (the installed admin app, #549) and the computer.

The public site search (`/api/search`) already covers blog, travel and AI-blog posts and stays as it is. Admin search is **Workspace only** (owner decision; #621's original "posts and drafts" scope was dropped).

## Goals

- One box at the top of the Workspace dashboard (`/admin/workspace/`). Results appear as you type, grouped by app (Tasks, Notes, Snippets, Bookmarks, Routines). Tapping a result opens that item in its own app.
- Works well on a phone: a full-width box, results readable without zooming, large tap targets.
- **Each app's own search and the Workspace search find exactly the same things.** The searched fields for each app are defined once and used by both (DRY audit, owner decision).
- Tasks gets the search box it lacks on its own page, using the same shared definition.
- The admin is kept out of search engines (defence in depth: it's already behind login).

## Non-goals

- Posts of any kind (the public search covers them).
- Ranking beyond a simple, predictable order (below). No full-text stemming, no fuzzy matching.
- Searching inside tags by text. Tags show on results; filtering by tag stays in each app.
- Search from every Workspace page's header. Possible later; the dashboard box comes first (option 3 was considered and set aside, see Approaches).
- The other DRY clean-ups (rate limiter and `fail()` boilerplate, Notes duplicating `item-page.js`, redundant `noStore`). They are #712, which comes after this.

## Anti-goals (a failure even if it works)

- **The query text appears in logs, the audit log, error reports or the address bar history in a readable form a non-admin could reach.** It may name private things. Logs record only its length and the result counts.
- Any Workspace data reaching a logged-out visitor, a cache, or a search engine.
- The public `/api/search` ever touching `workspace_*` tables.
- The Workspace search and an app's own search disagreeing about what matches.
- The dashboard getting slower or busier when nothing is being searched.

## Constraints

- **No build step.** Vanilla ES modules served by nginx; CSP `script-src 'self'`, no inline code. Reuse `resources/js/utils/` and the Workspace modules (`api.js`, `item-format.js`, `task-format.js`, `routine-format.js`).
- **Backend route chain as for every Workspace route:** an inline rate limiter first (CodeQL's detector needs it inline, before `resolveUser`/`authenticate`), then `resolveUser`, `authenticate`, `validateQuery`. Since #704, `authenticate` sets `Cache-Control: no-store` on everything behind the login. `tests/routes/admin-no-store.test.js` picks the new route up automatically. A 429 from the limiter is sent before `authenticate` runs, so the search router also keeps `router.use(noStore)`.
- **Parameterised queries only.** Search terms go through the existing `likePattern()` (`backend/utils/likePattern.js`) so `%`, `_` and `\` match literally.
- **Query length:** trimmed, at most 200 characters, as `ListNotesSchema.q` already does. Extract that rule once and share it across the five apps and the search. Only the search also requires at least 1 character, because an empty `q` means "no search" in the apps.
- **Security core rule (#709):** the `X-Robots-Tag` header goes in `scripts/config/nginx-security-headers.conf` (or alongside it in the shared nginx include), not in per-location blocks. That file is shared security core, so this work starts after PR #711 merges. `robots.txt` is a new static file and isn't core.
- **Docs and tests in the same PR:** Vitest route tests, real-database tests, the admin E2E (a new self-contained block, numbered after the last one on `dev`), `SECURITY.md`, `ARCHITECTURE.md` if it lists routes, `TESTING.md`, `CHANGELOG.md`, and `DATABASE.md` only if the schema changes (it shouldn't).

## Approaches considered

1. **Dashboard box asking each app's existing list endpoint in parallel.** Least new code, but five requests per keystroke pause, no single place to limit or log, and Tasks would still need its own search added. Set aside.
2. **Dashboard box backed by one new endpoint, `GET /api/workspace/search`.** **Chosen** by the owner. One request, grouped results, one place for limits and privacy-safe logging. The shape #621 describes, and reusable later (for example by #549 part 3's morning summary or a future shortcut).
3. **Like 2, with the box in every Workspace page's header.** Search from anywhere, but the header is cramped on a phone and it's six pages of layout work. Set aside for now; easy to add later on top of 2.

## Design (what was decided)

### Shared search definitions (the DRY part)

Each app's searchable fields are defined **once**, in a new backend module (e.g. `backend/utils/workspaceSearch.js`), together with the two other repeated query pieces the audit found:

| App | `item_type` | Table | Searched fields (ILIKE, any of) | Title | Opens at |
|---|---|---|---|---|---|
| Tasks | `task` | `workspace_tasks` | title, details | title | `/admin/workspace/tasks.html?task=<id>` |
| Notes | `note` | `workspace_notes` | title, body_md | title | `/admin/workspace/notes.html?note=<id>` |
| Snippets | `snippet` | `workspace_snippets` | title, body, description, language | title | `/admin/workspace/snippets.html?snippet=<id>` |
| Bookmarks | `bookmark` | `workspace_bookmarks` | title, url, description | title | `/admin/workspace/bookmarks.html?bookmark=<id>` |
| Routines | `routine` | `workspace_routines` | title, details | title | `/admin/workspace/routines.html?routine=<id>` |

The fields for notes, snippets, bookmarks and routines are exactly what each app searches today, so nothing about those apps' search changes. Check the "opens at" parameter names against each page's `openLinked()` before relying on them.

The module provides:
- **the search condition** for an app (the `title ILIKE $n OR …` clause from the table above)
- **the tags subquery** (`COALESCE((SELECT json_agg(…) FROM workspace_item_tags … WHERE l.item_type = '<type>' AND l.item_id = <alias>.id), '[]') AS tags`), now repeated in five route files
- **the has-tag filter** (`($n::uuid IS NULL OR EXISTS (SELECT 1 FROM workspace_item_tags …)))`), also repeated five times

The five Workspace route files switch to these helpers for their list queries, so an app's own search and the Workspace search can't drift apart. The type names and table and column names are fixed strings inside the module, never taken from the request.

### Tasks gets search

`GET /api/workspace/tasks` accepts an optional `q`, with the same validation as the other apps, and uses the shared condition. **When `q` is given, the done-tasks cap (`DONE_TASKS_LIMIT`, 200) no longer applies**, so the Tasks page shows every match and agrees with the Workspace search's `total`. Without `q`, nothing changes. *(My call: search should find everything, and only Tasks had a cap that broke "find exactly the same things".)* The Tasks page gets a search box like the others' (`role="search"`, debounced, `maxlength="200"`, `enterkeyhint="search"`). It combines with the existing status and tag filters.

### The endpoint

`GET /api/workspace/search?q=<text>`
- Mounted in the Workspace router (`backend/routes/workspace/index.js` or a new `search.js` beside it). Admin JWT only. A service token gets 403, as for other Workspace routes; follow whatever `authenticate` allows there today.
- Its own inline rate limiter using the existing Workspace window and limit (`WORKSPACE_RATE_WINDOW_MS`, `WORKSPACE_RATE_LIMIT`, `keyType: 'workspace-search'`).
- `q` is required, trimmed, 1 to 200 characters; otherwise 400 with the usual validation error shape.
- Response, always all five groups in this order, even when empty:
  ```json
  {
    "q_length": 4,
    "groups": [
      { "type": "task", "label": "Tasks", "total": 3, "items": [ … ] },
      { "type": "note", "label": "Notes", "total": 12, "items": [ … ] },
      …
    ]
  }
  ```
  Each item: `id`, `title`, `excerpt`, `tags` (`[{id, name}]`), `updated_at`, `url` (the "opens at" path), plus small per-type extras the result row needs: tasks get `done`, `due_date` and `due_state`; routines get `active`; bookmarks get the bookmark `url` as `link`.
- **Per-group cap: 10 items**, with `total` the full match count, so the UI can say "and 2 more in Notes".
- **Order within a group:** title matches first, then most recently updated, then id. Done tasks come after open tasks.
- **Excerpt:** plain text, at most about 160 characters, taken from the first searched field that matched and centred on the first match. Markdown and code are returned as plain text, never HTML. If only the title matched, the excerpt is the start of the body (or empty).
- One SQL query per group, run in parallel. Fine at this scale: prod has an empty Workspace and dev a few dozen items.
- **Logging:** one `logger.info` with `[workspace/search]`, `q_length` and the per-group totals. Never the query text. No audit-log row: it's a read. pino-http's per-request line logs the URL and query by default, so `q` is redacted from it for `/workspace/` paths. That also covers the apps' own `?q=` searches.

### The dashboard box

- At the top of `/admin/workspace/`, above the app cards (which show the counts), a full-width search field (`role="search"`, `aria-label="Search the Workspace"`, `placeholder="Search tasks, notes, snippets…"`, `maxlength="200"`, `autocomplete="off"`, `enterkeyhint="search"`).
- **As you type:** debounced with the same delay the apps use (`SEARCH_DELAY_MS`), at least 1 character. Results replace the app cards and the Tags card while there's text in the box (Due now lives on `/admin/`, not here); clearing it (✕ button or Escape) brings the dashboard back. A newer request supersedes an older one, so stale results never overwrite fresh ones.
- **Results:** grouped under the app's name and count ("Notes · 12"). Each row shows the title, the excerpt with the matching text highlighted, and tags; plus a done tick or due badge for tasks, a paused badge for routines, and the host name for bookmarks. Empty groups are hidden; "No matches in the Workspace" if all are empty. "Show all 12 in Notes" links to that app with its own search filled in (`?q=` on the app page, which the app reads on load, if that's simple to add; otherwise the link just opens the app).
- **Tapping a row** opens the item in its app via the "opens at" URL. Enter on a focused row does the same.
- **Highlighting** is built with DOM text nodes and `<mark>`, never `innerHTML` with user text. Everything goes through `textContent` and `escapeHtml`.
- **The query is not put in the dashboard's address**, so it doesn't sit in history. The "show all" link carrying `?q=` to an app page is acceptable, because it's the same origin and behind login. The builder may choose not to.
- **Phone:** the box and rows are full width, rows have at least 44 px tap height, and the keyboard's search key closes the keyboard.
- **Errors:** a failed search shows the shared alert message under the box and leaves the dashboard usable. A 401 shows the Workspace pages' existing "Your login has expired. Log in again" link, plus whatever return-to #711 adds.

Text sketch (phone):
```
┌─────────────────────────────┐
│ 🔍 cert                   ✕ │
├─────────────────────────────┤
│ Tasks · 1                   │
│  ☐ Renew cert     due today │
│ Notes · 2                   │
│  TLS cert renewal           │
│  …run certbot renew then…   │
│  #server                    │
│  Router notes               │
│  …the cert on the…          │
│ Snippets · 1                │
│  certbot dry run            │
│  sudo certbot renew --dry…  │
└─────────────────────────────┘
```

### Keeping the admin out of search engines

- **Only `/admin/` and `/api/` get `X-Robots-Tag: noindex, nofollow`. The public pages must stay indexable.** The shared headers file (`scripts/config/nginx-security-headers.conf`) is included at server level and again in every location with its own `add_header`. So a plain header line there would noindex the homepage, blog and travel too, which would be a serious SEO regression.
  - Do it the way `$hsts_header` already works. Add a `map $request_uri $robots_tag { ~^/(admin|api)(/|\?|$) "noindex, nofollow"; default ""; }` (`$request_uri`, not `$uri`: the `/api/` location rewrites `$uri` before headers are sent, so a `$uri` map would miss every API response) to each of the three templates (`nginx-local`, `nginx-dev-server` and `nginx-portfolio`). nginx doesn't allow `map` inside the included snippet.
  - Then add one line, `add_header X-Robots-Tag $robots_tag always;`, to the shared headers file. nginx leaves out a header whose value is empty, so public pages carry none.
  - *(My call: it's "set once" through the shared file, and the map sits beside it in the templates. The shared file is security core, so this still waits for #711.)*
- **Admin JS under `/resources/js/admin/` doesn't get the header.** It's public, data-free script that search engines don't index as pages. *(My call.)*
- **`robots.txt` is served by nginx straight from the templates,** not as a mounted file. Add `location = /robots.txt { default_type text/plain; return 200 "User-agent: *\nDisallow: /admin/\nDisallow: /api/\n"; }`. This avoids changing `docker-compose.yml`, which is high-risk and only mounts named files into the web root today.
  - Its body must be exactly those three lines.
  - Check that the service worker's allow-list (`resources/js/sw-rules.js`) doesn't need changing.
  - *(My call.)*
- **Regression:** `test-regression.sh` checks three things:
  - the header is present on `/admin/` and `/api/posts`
  - the header is **absent** on `/` and `/blog/`
  - `/robots.txt` answers 200 with the `Disallow` lines

## Tests (what must be proved)

- **Vitest, routes:**
  - 401 without login
  - 403 for a service token
  - 400 for empty, whitespace-only or over-200-character `q`
  - 429 from the limiter
  - `no-store` on every response (the sweep covers it automatically; assert it in the route test too)
  - log lines never contain the query text (spy on the logger with a distinctive query)
- **Real database (`*.db.test.js`):**
  - a word present in one item of each app returns five groups with the right items and URLs
  - `%`, `_` and `\` match literally
  - the per-group cap of 10, and `total` above 10
  - title matches order first
  - the excerpt is plain text, centred and capped
  - each app's own list endpoint returns the same matching ids as the search group for the same `q`: the "can't drift" check, run for all five, including the new Tasks `q`
  - the public `/api/search` still never queries `workspace_*` (existing test, or add one)
- **Admin E2E (new block):**
  - type a seeded word on the dashboard, see the groups, tap a note result, and land on that note open in Notes
  - clearing the box restores the dashboard
  - hostile text (`<img src=x onerror=…>`) shows as text, not markup
  - phone-width viewport check
  - Tasks page search
- **nginx:**
  - `curl -sI https://localhost:3001/admin/` and `/api/posts` show `X-Robots-Tag: noindex, nofollow`
  - `/robots.txt` is served
  - `/` has **no** `X-Robots-Tag`
  - add these to `test-regression.sh` so every deploy checks them

## Left to the builder

- The exact module and file names, and whether the search route lives in `index.js` or a new `search.js`.
- The excerpt algorithm details, within the rules above.
- Whether "show all" carries `?q=` into the apps (preferred if each app can read it on load with a few lines).
- Result row styling, within the existing admin look (reuse Workspace list row classes).
- Whether the Tasks page search box sits in the existing filter bar or above it.

## Calls I made (for the owner to check)

- The search-engine header is limited to `/admin/` and `/api/` with a path-based `map` in the three nginx templates plus one line in the shared headers file. Public pages stay indexable.
- Admin JS files under `/resources/js/admin/` don't get the header.
- `robots.txt` is served by nginx from the templates, with no change to `docker-compose.yml`.
- Tasks search drops the 200 done-tasks cap while searching.
- Excerpts are about 160 characters, title matches come first, and each group shows 10 results.

## Owner decisions recorded

- Admin search covers the Workspace only (2026-12-26).
- Building waits for push (#711) to merge; no working around the security-core rule (2026-12-26).
- Used on both phone and computer; the box goes in the Workspace section, on its dashboard (2026-12-26).
- Approach 2, one endpoint (2026-12-26).
- Fold the three search-related duplicates into this work; the rest go in #712 (2026-12-26).
- **nginx's access log keeps the full request line, search text included** (2026-12-26). It's readable only by someone already authenticated on the server: nginx logs to the container's stdout, kept by Docker under `/var/lib/docker/containers` (root only) and shown by `docker logs` to members of the `docker` group (only `modnar3`). The owner wants it kept, because it would help investigate if someone unauthorised ever got in. So "never the query text" applies to the backend's logs (pino and pino-http), the audit log, client error reports and alerts, not to nginx's access log. Don't add a `log_format` that strips it.
