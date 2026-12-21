# Workspace and Tasks (phase 1): design

**Date:** 2026-12-21
**Issue:** #548, part of epic #553
**Status:** Awaiting approval

Items marked **(my call)** were not discussed with the owner. They are proposals to check while reading.

## Why

Site and server chores have nowhere durable to live. The only option is the private notes box on the Media page, which saves to one browser. Tasks gives the owner one list that works on any device and puts what's due where they'll see it.

## Goals

- Add a task in seconds, from a phone or a desk.
- See overdue and due-today tasks on opening the admin dashboard, and tick them off there.
- Build tags, the Workspace page and the filters so that Notes, Snippets, Bookmarks and Routines can reuse them.

## Not included

- Notes, Snippets, Bookmarks and Routines (#550 to #552)
- Sending reminders (#549)
- Text search across tasks, drag-and-drop ordering, more than one user
- Longer admin logins. They last an hour, and that stays as it is

## What would make this a failure

- The list is easy to forget, or adding a task feels like filling in a form.
- Losing typed text because the login expired.
- A failed load that looks like "nothing to do".

## Approaches considered

**Where tasks appear**
- *Workspace only:* simpler, but easy to forget to look.
- *Workspace, plus a "Due now" list on the dashboard:* **chosen by the owner** from mockups.

**Opening a task**
- *Its own page:* suits long write-ups, but Notes will cover those.
- *Opens in place, with its own link:* **chosen by the owner**.

**How to build it**
- *Generic add/edit/delete engine first (as #548 says):* less code for later apps, but designed around a single example that has behaviour the others don't.
- *Build Tasks directly and share only what is certain to be shared:* **chosen by the owner**. Smaller to review. The common code is pulled out in #550, when there are two real apps to compare. This replaces #548's "CRUD builder" and its test requirement.

## What the owner sees

### Dashboard
- **Workspace** card, first in the grid, with live counts: "5 open tasks, 1 overdue".
- **Due now** above the cards: overdue tasks, then today's. Each has a checkbox, title, due text, "High priority" where it applies, and tags.
  - Shows up to five. The "All tasks" link shows the full count when there are more. **(my call)**
  - A title opens the Tasks page with that task open.
  - Hidden when nothing is due. If loading fails it says "Couldn't load your tasks", so a failure never looks like an empty list.

### Admin menu
- **Workspace** comes after Dashboard, and is highlighted on every Workspace page.
- With nine items the centred menu pushes "Dashboard" out of reach on narrow windows. Fix with `justify-content: safe center`.

### Workspace page (`/admin/workspace/`)
- One tile per app that exists, with counts. Only Tasks for now.
- **Tags:** every tag and how many items use it, with rename and delete. Deleting asks first, says how many items lose the tag, and never deletes the items. **(my call: tags are managed here, not on the Tasks page)**

### Tasks page (`/admin/workspace/tasks.html`)
- **Adding:** a title box and "Add task". Date, priority, tags and details are tucked underneath.
- **Filters:** Open, Done or All, and by tag.
- **Order:** grouped as Overdue, Today, Later, No date. Within a group: earliest due date, then high priority first, then oldest. #548 sorted by priority first, which would put an undated high-priority task above an overdue one.
- **Done view:** most recently completed first, up to 200. "All" shows the open groups, then Done. **(my call)**
- **Ticking off:** the title is struck through and the row stays put until the list reloads, so a mistaken tap is undone by unticking. **(my call)**
- **Opening a task:** the row expands to a form with title, due date, priority, tags and details, the added and last changed dates, and Save changes, Cancel and Delete.
  - One task is open at a time. Leaving one with unsaved changes asks first.
  - The address becomes `tasks.html?task=<id>`, so it can be linked to. If the task has gone, the page says so and shows the list.
  - Web links in the details are listed under the box as clickable links. Only `http` and `https`, opened in a new tab.
- **Tags** are typed, separated by commas, with suggestions from existing ones. A new name creates the tag.
- **Login expired:** the form keeps its text and shows "Your login has expired" with a link that opens the login page in a new tab. Saving then works without retyping. **(my call)**

The mockups set the look: existing colours, fonts and cards, a coloured left edge for overdue and due today, touch areas of at least 44px, and wording that never relies on colour alone.

## Data

One migration, `004_workspace_tasks.sql`, with the same tables added to `schema.sql`. Both must be safe to run repeatedly, because every deploy re-applies `schema.sql`.

IDs are UUIDs like every other content table. #548 said integers.

**`workspace_tasks`**

| Column | Type |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `title` | `TEXT NOT NULL` |
| `details` | `TEXT` |
| `priority` | `TEXT NOT NULL DEFAULT 'normal'`, one of `low`, `normal`, `high` |
| `due_date` | `DATE` |
| `done` | `BOOLEAN NOT NULL DEFAULT false` |
| `completed_at` | `TIMESTAMPTZ` |
| `created_at`, `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

**`workspace_tags`:** `id` UUID, `name TEXT NOT NULL`, `created_at`, with a unique index on `lower(name)` so "Server" and "server" are one tag. No colour column: nothing uses it yet. **(my call; #548 had one)**

**`workspace_item_tags`:** `tag_id` (foreign key, deleted with the tag), `item_type` (`task`, `note`, `snippet`, `bookmark`, `routine`), `item_id UUID`. Primary key on all three, plus an index on `(item_type, item_id)`. The database can't check `item_id`, because it points at a different table for each type, so deleting an item and its tag rows happens in one transaction.

## API

Everything is under `/api/workspace`, needs an admin login, and is never cached. The rate limiter must be created and placed inline in each route file, before `authenticate`. CodeQL can't follow it through a helper (see `rateLimiter.js`).

| Method and path | Purpose |
|---|---|
| `GET /summary` | `{ tasks: { open, overdue, due_today } }` |
| `GET /tasks?status=open\|done\|all&tag=<id>&due=now` | List. `due=now` returns overdue and due-today open tasks |
| `GET /tasks/:id` | One task |
| `POST /tasks` | Create |
| `PATCH /tasks/:id` | Change only the fields sent. `null` clears the date or details. `tags` replaces the whole set |
| `DELETE /tasks/:id` | Delete the task and its tag links |
| `GET /tags` | Tags with the number of items using each |
| `PATCH /tags/:id` | Rename. 409 if the name is taken |
| `DELETE /tags/:id` | Delete the tag and its links |

Tags are created by naming them in a task's `tags` list, so there is no separate create route. **(my call; #548 had one)**

**Rules**
- Title 1 to 200 characters after trimming, details up to 10,000, tag names 1 to 40, at most 10 tags per item. Priority must be a listed value, and the date a real calendar date.
- Bad input or a malformed ID returns 400, an unknown ID 404, and no login 401.
- Setting `done` to true sets `completed_at`. Setting it to false clears it. Sending the value it already has changes neither.
- If two devices edit the same task, the last save wins.

**Dates**
- "Today" is the date in the UK (`Europe/London`), worked out in SQL. The server runs on UTC, so its own date is an hour behind during summer time.
- `due_date` is returned as `YYYY-MM-DD` text, never as a JavaScript date, which could shift it by a day.
- Each task comes back with `due_state` (`overdue`, `today`, `later` or `none`) and `days_overdue`, so the browser never decides what counts as overdue.

## Code layout

- `backend/routes/workspace/`: `index.js` (mounts the others, and the summary), `tasks.js`, `tags.js`
- `backend/utils/workspaceTags.js`: reads and sets tags for any item type. Shared from day one
- `findDueTasks(date)`: exported for #549 and used by `due=now`, so reminders and the dashboard always agree
- `resources/js/admin/workspace/`: `tasks.js`, `tags.js`, and shared pieces for the task row, tag input and filters. The dashboard's Due now list uses the same row as the Tasks page
- Page entry points follow the existing `admin-<page>-page.js` pattern

Text from the database is written with `textContent` or `escapeHtml`. No inline scripts or handlers, because the CSP blocks them.

## Stylesheet caching: fix first

nginx tells browsers to keep CSS for a year and never recheck it, and the pages link to `styles.css` with no version. Only `.js` links get one. Anyone who has visited before keeps the old styles, so the new pages would look broken until a hard refresh.

Add the same `sub_filter` for `.css"` as for `.js"` in the local, dev and prod nginx templates, and check it in the regression run. It also affects changes already merged, such as the dark mode link colours, so it should be **its own small PR, before this work**.

## Finding problems

- **Audit log:** `workspace.task.create`, `.update`, `.complete`, `.reopen` and `.delete`, and `workspace.tag.rename` and `.delete`. Titles are recorded, details never are. The Activity page gets a Workspace filter.
- **Server log:** `[workspace/tasks]` and `[workspace/tags]` lines for failures, with the operation and ID. Never titles or details.

## Testing

- **Backend (Vitest):** each route's success, 400, 401 and 404 cases; `completed_at` set, cleared and left alone; clearing fields with `null`; tag create, reuse regardless of case, rename clash and delete; deleting a task removes its tag links; summary counts.
- **Against real PostgreSQL:** the migration runs twice without error; ordering; the UK date at 00:30 in summer and in winter.
- **Browser, in the deploy run:** add, tick, untick, edit, tag, filter and delete a task, then clean up; the dashboard list appears and disappears; the new pages join the page-error and CSP checks.
- **By hand:** accessibility review in light and dark mode, by keyboard, and at phone width.

## Documentation

`DATABASE.md`, `CHANGELOG.md`, `ARCHITECTURE.md` and the README's API listing if they cover these areas, and `CLAUDE.md`'s lists of tables and admin pages.

## Left to the builder

Exact SQL, function names, how the tag suggestions work, and how the work is split into commits.
