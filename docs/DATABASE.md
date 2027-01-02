# Database Reference

PostgreSQL schema for andykeys.me. All migrations are idempotent — safe to re-run on an existing database.

---

## Migration System (#169)

Schema changes are managed by a lightweight migration runner (`backend/db/migrate.js`) — no external packages required.

**How it works:**

- On every server boot, `runMigrations(pool)` runs before `app.listen()`.
- It creates a `schema_migrations` table (if absent) to track applied migrations.
- Numbered `*.sql` files in `backend/db/migrations/` are applied in order; already-recorded files are skipped.
- Each migration runs inside a transaction — a failure rolls back and terminates the boot with a fatal log and `exit(1)`.

**Adding a new migration:**

1. Create `backend/db/migrations/<NNN>_short_description.sql` (e.g. `002_add_notes_table.sql`).
2. Write idempotent SQL (`IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, etc.).
3. Make the same change in `backend/db/schema.sql`, so new databases match. `backend/tests/db/schemaParity.db.test.js` builds a database from each and fails if their columns differ (#638; migration `002` was once missing from `schema.sql`).
4. Deploy — the runner picks it up automatically on the next boot.

**Reference files:**

- `backend/db/schema.sql` — canonical schema reference (full picture). Postgres runs it when creating a new database, and every deploy re-applies it (`apply_schema` in `deploy-lib-docker.sh`). The backend itself never runs it.
- `backend/db/migrations/001_initial_schema.sql` — baseline migration (all tables as of #169).
- `backend/db/migrations/002_media_processing_columns.sql` — media processing columns (#174).
- `backend/db/migrations/003_strip_client_error_url_queries.sql` — strips query strings from stored error URLs (#567).
- `backend/db/migrations/004_workspace_tasks.sql` — Workspace tasks, shared tags and item-tag links (#548).
- `backend/db/migrations/005_workspace_notes.sql` — Workspace notes table (#550).
- `backend/db/migrations/006_sample_data_flag.sql` — `is_sample` on `posts`, `workspace_tasks`, `workspace_notes` and `workspace_tags` (#616). No backfill.
- `backend/db/migrations/007_workspace_snippets_bookmarks.sql` — Workspace snippets and bookmarks tables, each with `is_sample` from the start (#551).
- `backend/db/migrations/008_workspace_routines.sql` — Workspace routines table (with `is_sample`), and `routine_id` / `routine_due` on `workspace_tasks` with the unique (`routine_id`, `routine_due`) index (#552).
- `backend/db/migrations/009_push_subscriptions.sql` — `push_subscriptions`, one row per device with push notifications on (#549).
- `backend/db/migrations/010_push_reminders.sql` — `notification_sends`, and `reminder_time` on `workspace_tasks` and `workspace_routines` (#549 part 3).
- `backend/db/migrations/011_trips.sql` — trip tracking tables `trips`, `trip_bookings` and `trip_mail_log`, and the five trip kinds on `notification_sends.kind` (#731).
- `backend/db/migrations/012_trips_sample.sql` — `trips.is_sample`, so trips join the dev sample data (#616, #731).
- `backend/db/migrations/013_trips_mail_reread.sql` — Read again (#731, #763): drops the UNIQUE on `trip_bookings.source_message_id` (`trip_bookings_source_message_id_key`, replaced by the plain index `trip_bookings_source_message_id`) and re-adds `trip_mail_log_outcome_check` with `requeued`. Re-runnable; `schema.sql` does the same after its `CREATE TABLE`s, so a database made before 013 converges when it is re-applied.
- `backend/db/migrations/014_trips_review_flags.sql` — review flags (#731): the nullable `trip_bookings.review_flags` JSONB. Re-runnable; `schema.sql` adds it the same way (`ADD COLUMN IF NOT EXISTS`).
- `backend/db/migrations/015_trips_mail_web_link.sql` — the link to each forwarded email (#731, #767 pulled into #764): the nullable `trip_mail_log.web_link` TEXT. Re-runnable; `schema.sql` adds it the same way (`ADD COLUMN IF NOT EXISTS`).
- `backend/db/migrations/016_trip_segments.sql` — trip segments (#768): the new `trip_segments` table and `trip_segment_times` view; each flat booking copied into one segment with the booking's id (review flags on segment fields moved with it), then `trip_bookings`' times, places and `details` dropped; `trip_bookings.days`, `tour` on `trip_bookings_type_check`, and `trip_mail_log.booking_count`. Re-runnable: the copy and drops run only while `trip_bookings.start_local` exists; `schema.sql` holds the same guarded block, so a database made before 016 converges when it is re-applied.
- `backend/db/migrate.js` — migration runner; call `runMigrations(pool)` on startup.
- `backend/tests/utils/migrate.test.js` — Vitest suite for the runner.

---

## Conventions

- **Primary keys:** UUID, generated with `gen_random_uuid()` (requires `pgcrypto` extension)
- **Timestamps:** `TIMESTAMPTZ` (timezone-aware), defaulting to `NOW()`
- **Column naming:** `snake_case` throughout
- **Migrations:** numbered SQL files in `backend/db/migrations/`; tracked in `schema_migrations` table
- **Slugs:** `VARCHAR(255) UNIQUE NOT NULL` — uniqueness enforced at DB level; application retries with `-N` suffix on conflict

---

## Tables

### `users`

Single admin user. The site is single-user by design.

| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID PK` | `gen_random_uuid()` |
| `email` | `VARCHAR(255) UNIQUE NOT NULL` | Admin email, used for magic links |
| `username` | `VARCHAR(100) UNIQUE NOT NULL` | Display name |
| `created_at` | `TIMESTAMPTZ` | |

---

### `passkeys`

WebAuthn/FIDO2 passkey credentials registered to the admin user.

| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID PK` | |
| `user_id` | `UUID FK → users(id)` | `ON DELETE CASCADE` |
| `credential_id` | `TEXT UNIQUE NOT NULL` | Base64url-encoded WebAuthn credential ID |
| `public_key` | `TEXT NOT NULL` | COSE-encoded public key |
| `counter` | `BIGINT DEFAULT 0` | Signature counter, incremented on each use |
| `device_type` | `VARCHAR(32)` | e.g. `singleDevice`, `multiDevice` |
| `backed_up` | `BOOLEAN DEFAULT FALSE` | Whether credential is backed up to cloud |
| `transports` | `TEXT[]` | e.g. `{internal,hybrid}` |
| `name` | `VARCHAR(100) DEFAULT 'My passkey'` | User-visible label |
| `created_at` | `TIMESTAMPTZ` | |

---

### `email_tokens`

Short-lived tokens for email magic-link authentication.

| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID PK` | |
| `user_id` | `UUID FK → users(id)` | `ON DELETE CASCADE` |
| `token` | `VARCHAR(255) UNIQUE NOT NULL` | Bcrypt hash of the secure random token (stored via `crypt(raw_token, gen_salt('bf'))`); the raw token is sent in the email link only — see `docs/SECURITY.md` (#134) |
| `expires_at` | `TIMESTAMPTZ NOT NULL` | Checked on use; expired tokens are rejected |
| `used` | `BOOLEAN DEFAULT FALSE` | Tokens are single-use |
| `created_at` | `TIMESTAMPTZ` | |

---

### `webauthn_challenges`

Ephemeral WebAuthn challenges. Created during registration/authentication, consumed on completion.

| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID PK` | |
| `session_key` | `TEXT UNIQUE NOT NULL` | Session identifier linking challenge to browser session |
| `challenge` | `TEXT NOT NULL` | Base64url-encoded challenge bytes |
| `user_id` | `UUID FK → users(id)` | Nullable — null during registration before user is known |
| `expires_at` | `TIMESTAMPTZ NOT NULL` | Short-lived (typically 5 minutes) |
| `created_at` | `TIMESTAMPTZ` | |

---

### `posts`

Unified table for blog posts, travel memories and AI blog posts. Discriminated by `post_type`.

| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID PK` | |
| `post_type` | `VARCHAR(20) NOT NULL DEFAULT 'blog'` | `'blog'`, `'travel'` or `'ai-blog'` |
| `title` | `VARCHAR(255) NOT NULL` | |
| `slug` | `VARCHAR(255) UNIQUE NOT NULL` | URL-safe, kebab-case, max 90 chars; generated from title |
| `body_markdown` | `TEXT NOT NULL DEFAULT ''` | Blog content (markdown) or travel notes (plain text) |
| `post_date` | `DATE` | Blog: display date. Travel: visit date |
| `location` | `VARCHAR(255)` | Travel only |
| `media_url` | `TEXT` | Synced to first `post_media` row (denormalised for convenience) |
| `media_type` | `VARCHAR(100)` | MIME type of `media_url` |
| `lat` | `DECIMAL(9,6)` | Travel only — 6dp precision |
| `lng` | `DECIMAL(9,6)` | Travel only |
| `location_estimated` | `BOOLEAN DEFAULT FALSE` | Travel only — shows `~` prefix in UI when true |
| `published_at` | `TIMESTAMPTZ` | `NULL` = draft. Set to `NOW()` to publish |
| `created_at` | `TIMESTAMPTZ` | |
| `updated_at` | `TIMESTAMPTZ` | Updated on every edit |
| `search_vector` | `TSVECTOR` (generated) | Full-text search index source (#157) |
| `full_url` | `TEXT` | Processed full-size version (#174) |
| `thumb_url` | `TEXT` | Processed thumbnail (#174) |
| `media_status` | `TEXT` | Background processing state (#174): `NULL` (not an upload), `pending`, `ready` or `error` |
| `is_sample` | `BOOLEAN NOT NULL DEFAULT false` | Dev sample data (#616) — see [Sample data flag](#sample-data-flag-is_sample) |

**Slug generation:** `slugify(title)` → lowercase, strip non-alphanumeric, collapse spaces to `-`, truncate at 90 chars. On UNIQUE conflict, retry with `-1`, `-2` … `-100`.

**Draft vs published:** `published_at IS NULL` = draft (hidden from public routes). Public API routes add `AND published_at IS NOT NULL` to all queries.

**Migration note — search_vector column:** Adding a `GENERATED ALWAYS AS ... STORED` column rewrites
every existing row under an `ACCESS EXCLUSIVE` lock. On first deploy to a populated database this
is automatic (schema.sql uses `ADD COLUMN IF NOT EXISTS`) but takes a moment proportional to post
count. The site has few posts so this completes in milliseconds; no manual step is needed.

---

### `post_media`

One-to-many media items for posts. Travel posts may have multiple photos/videos.

| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID PK` | |
| `post_id` | `UUID FK → posts(id)` | `ON DELETE CASCADE` — deleting a post removes all media |
| `media_url` | `TEXT NOT NULL` | |
| `media_type` | `VARCHAR(100)` | MIME type (e.g. `image/jpeg`, `video/mp4`) |
| `order_index` | `INTEGER NOT NULL DEFAULT 0` | Display order; lower = first |
| `created_at` | `TIMESTAMPTZ` | |
| `full_url` | `TEXT` | Processed full-size version (#174) |
| `thumb_url` | `TEXT` | Processed thumbnail (#174) |
| `media_status` | `TEXT` | Background processing state (#174) |

**Sync:** `posts.media_url` and `posts.media_type` are kept in sync with the first `post_media` row (ordered by `order_index`, then `created_at`). This denormalisation supports older API consumers.

---

### `page_visits`

Simple visit counter per page. One row per page slug; the row is upserted on each visit.

| Column | Type | Notes |
|--------|------|-------|
| `page` | `VARCHAR(100) PK` | Page identifier, e.g. `'blog'`, `'travel'` |
| `count` | `BIGINT NOT NULL DEFAULT 0` | Incremented on each non-admin visit |
| `last_visited_at` | `TIMESTAMPTZ` | Updated on each increment |

---

### `rate_limits`

DB-backed rate limiting for the API (`backend/middleware/postgresStore.js`). One row per IP address and limiter, so using up one limit does not affect another (#445).

| Column | Type | Notes |
|--------|------|-------|
| `ip` | `VARCHAR(45)` | IPv4 or IPv6 address. Primary key with `key_type` |
| `key_type` | `VARCHAR(64) NOT NULL` | Which limiter, e.g. `contact`, `email`, `passkey` |
| `count` | `INTEGER NOT NULL DEFAULT 1` | Requests in the current window |
| `window_start` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | Start of the current rate-limit window |

**Logic:** Each request runs one upsert: it increments `count`, or resets it to 1 if the window has expired. The request is rejected once `count` passes the limit. If the database query fails, the request is allowed and the error is logged.

**Retention (#717):** the limiter never deletes a row, so the hourly `[retention]` job (`backend/utils/dataRetention.js`) deletes rows whose `window_start` is over 2 hours old (the longest window is 1 hour, so no live window is touched; a deleted row just means the next request starts a new window, as it would anyway). An IP stays for about 3 hours at most.

---

## Indexes

| Index | Table | Columns | Purpose |
|-------|-------|---------|---------|
| *(implicit UNIQUE)* | `posts` | `slug` | Slug uniqueness |
| `idx_posts_post_type` | `posts` | `post_type` | Filter by type |
| `idx_posts_published_at` | `posts` | `published_at DESC NULLS LAST` | Sort/filter published |
| `idx_posts_post_date` | `posts` | `post_date DESC NULLS LAST` | Sort by display date |
| `idx_posts_created_at` | `posts` | `created_at DESC` | Sort by creation |
| `idx_posts_type_published_date` | `posts` | `(post_type, published_at DESC, post_date DESC)` | Primary public list query |
| `idx_post_media_post_id` | `post_media` | `post_id` | Media lookups by post |
| `idx_client_errors_received_at` | `client_errors` | `received_at DESC` | Recent-first error queries |
| `posts_search_vector_idx` | `posts` | `search_vector` (GIN) | Full-text search (#157) |
| `audit_log_created_at` | `audit_log` | `created_at DESC` | Recent-first audit queries (#154) |
| `audit_log_user_id` | `audit_log` | `user_id` | Audit queries by user (#154) |
| `workspace_tags_name_lower` | `workspace_tags` | `lower(name)` UNIQUE | One tag per name, whatever the case (#548) |
| `workspace_item_tags_item` | `workspace_item_tags` | `item_type, item_id` | Find an item's tags (#548) |
| `workspace_notes_order` | `workspace_notes` | `pinned DESC, updated_at DESC` | Pinned notes first, then most recently changed (#550) |
| `cvs_one_current` | `cvs` | `is_current` WHERE true (partial unique) | Enforce one current CV (#109) |

---

## Tables (continued)

### `audit_log`

Records admin actions with user, timestamp, action type, and structured context. Powers the admin activity dashboard (#155). Rows older than 90 days are deleted at startup and by the hourly `[retention]` job (`backend/utils/dataRetention.js`, #717), as `/privacy/` states. Sensitive fields (tokens, passwords, hashes) are never stored in `detail`.

| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID PK` | |
| `user_id` | `UUID FK → users(id)` | `ON DELETE SET NULL` — preserved if user deleted. NULL for tokens with no user (service and test tokens): their `sub`, or a user id that isn't a UUID, goes in `detail.actor` instead (#683) |
| `action` | `TEXT NOT NULL` | Dot-namespaced, e.g. `post.publish`, `auth.login`, `deploy.start` |
| `entity_type` | `TEXT` | e.g. `post`, `travel`, `cv`, `deploy` |
| `entity_id` | `TEXT` | ID of the affected record |
| `detail` | `JSONB` | Structured context (title, method, sha, env), plus `actor` when there is no user. Never secrets. |
| `ip` | `TEXT` | Client IP from `x-forwarded-for` or socket |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | |

**Login security actions (#684):** `auth.login` (detail `{ method, browser }`, browser a short form like `Chrome on Windows`, used by the login alerts' "seen before" check), `auth.login_failed` (`{ method, reason }`), `auth.login_blocked` (a magic-link request for an email that isn't `ADMIN_EMAIL`: `{ method, reason: 'not_admin_email', email }`, the email masked as `j***@g***.com`; since #549 part 2 the full submitted address is also kept in `detail.email_full` for the owner's review; `/privacy/` says that any email address entered is kept) and `auth.rate_limited` (`{ limiter, method, path }`, the first block per client per window on an `/api/auth/*` limiter). No schema change: the "seen before" lookup uses the `audit_log_user_id` index.

**API:** `GET /api/audit?limit=50&type=<prefix|all|security>` — auth required. `security` returns the three login security actions above (`auth.login_failed`, `auth.login_blocked`, `auth.rate_limited`), not a prefix (#684).

---

### `cvs`

Tracks every uploaded CV version with a timestamp. Only one row may have `is_current = TRUE` at a time (partial unique index). The public download endpoint always serves the current version. Older versions are kept for archival; uploads beyond 5 prune the oldest automatically (#109).

| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID PK` | |
| `filename` | `TEXT NOT NULL` | Stored filename, e.g. `cv-20260604-120000.pdf` |
| `uploaded_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | |
| `is_current` | `BOOLEAN NOT NULL DEFAULT FALSE` | Only one row may be TRUE (partial unique index) |

**Endpoints:**
- `GET /api/cv` — public download (serves current)
- `GET /api/cv/exists` — public, returns `{ exists: bool }`
- `GET /api/cv/history` — auth, lists all versions
- `POST /api/cv` — auth, uploads a PDF (max 5 MB)
- `POST /api/cv/:id/confirm` — auth, confirms an upload that needed review
- `PUT /api/cv/:id/set-current` — auth, promotes a version
- `DELETE /api/cv/:id` — auth, removes a non-current version

---

### `client_errors`

Browser errors reported by `error-logger.js`. Query strings are stripped from URLs before storing (#567). Every deploy deletes rows older than 30 days (`prune_client_errors`) and logs how many, or warns with the database error if it fails; the hourly `[retention]` job does the same between deploys (#717).

| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID PK` | |
| `type` | `VARCHAR(50) NOT NULL` | Error category |
| `message` | `TEXT NOT NULL` | |
| `url` / `filename` | `TEXT` | Page and script, without query strings |
| `lineno` / `colno` | `INTEGER` | |
| `stack` | `TEXT` | |
| `session_id` | `UUID` | Groups errors from one browser session |
| `request_id` | `UUID` | Links to the backend log line (#336) |
| `received_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | |

---

### `app_settings`

Key–value store for small pieces of application state.

| Column | Type | Notes |
|--------|------|-------|
| `key` | `TEXT PK` | |
| `value` | `TEXT NOT NULL` | |
| `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | |

Keys in use:

| Key | Value | Written by |
|-----|-------|------------|
| `last_error_alert_at` | ISO time of the last client-error alert email (#371) | `routes/debug.js` |
| `ai_blog_schedule_enabled` | `true` / `false`: nightly AI drafts on or off (#605) | `PUT /api/ai-blog/schedule` |
| `ai_blog_schedule_time` | `HH:MM`, UK time (Europe/London), the daily run (#605) | `PUT /api/ai-blog/schedule` |
| `ai_blog_last_run` | JSON `{ result, at, draftId?, error? }`; result is `saved`, `no-activity`, `off`, `failed` or `settings-unreadable` (#605) | `scheduler.js` |
| `ai_blog_covered_until` | ISO time the last saved-or-empty run covered activity up to; the next run starts here (#605). A Draft now run (#696) moves it too | `scheduler.js` |
| `workspace_routines_last_run` | JSON `{ result, trigger, at, checked?, due?, created?, error? }`; result `ok` or `failed`, trigger `schedule` or `boot` (#552) | `utils/routinesJob.js` |
| `trips_mail_last_run` | JSON `{ at, result, counts: { checked, imported, rejected, unreadable, duplicate } }`; result `ok`, `failed` or `not-configured`. Each Trips mail check run, for the Stats Trips mail row (#731) | `utils/tripMailJob.js` |
| `security_alerts_last_send` | JSON `{ result, channel, event, at, webhookError?, reason?, error? }`; result `sent` or `failed`, channel `webhook`, `email` or `null`. The last login alert's outcome, for the Stats Security row (#684) | `utils/securityAlerts.js` |
| `push_login_alerts` | `true` / `false`: login alerts on push (#549). Push only; the webhook and email are not affected. Unsaved: on in prod, off on dev | `PUT /api/push/settings` |
| `push_morning_summary` | `true` / `false`: the morning summary push (#549 part 3). Unsaved: on in prod, off on dev | `PUT /api/push/settings` |
| `push_summary_time` | `HH:MM`, UK time: the summary's time; held events go then too. Unsaved or invalid: `07:30` | `PUT /api/push/settings` |
| `push_task_reminders` | `true` / `false`: a push at each timed task's reminder time. Unsaved: on in prod, off on dev | `PUT /api/push/settings` |
| `push_event_routine_task` | `true` / `false`: "routine added a task", held until the summary time. Unsaved: off | `PUT /api/push/settings` |
| `push_event_task_overdue` | `true` / `false`: "task now overdue", held until the summary time. Unsaved: off | `PUT /api/push/settings` |
| `push_deploy_results` | `true` / `false`: one push per deploy (complete, failed or rolled back). Unsaved: on in prod **and on dev** (owner decision; `DEPLOY_RESULTS_ON_DEV` in `utils/pushSettings.js`) | `PUT /api/push/settings` |
| `push_trip_bookings` | `true` / `false`: a push before each confirmed booking starts (#731). Unsaved: on in prod, off on dev | `PUT /api/push/settings` |
| `push_trip_checkin` | `true` / `false`: "check-in open" for each confirmed flight. Unsaved: on in prod, off on dev | `PUT /api/push/settings` |
| `push_trip_upcoming` | `true` / `false`: "trip in N days", at the summary time. Unsaved: on in prod, off on dev | `PUT /api/push/settings` |
| `push_trip_mail` | `true` / `false`: a booking email became a draft, or was rejected. Unsaved: on in prod, off on dev | `PUT /api/push/settings` |
| `push_trip_summary` | `true` / `false`: trip lines in the morning summary. Unsaved: on in prod, off on dev | `PUT /api/push/settings` |
| `push_trip_flight_lead_min` | Whole minutes, 5–10080: the booking reminder before a flight. Unsaved or invalid: `180` (Settings shows hours) | `PUT /api/push/settings` |
| `push_trip_other_lead_min` | Whole minutes, 5–10080: the booking reminder before any other booking. Unsaved or invalid: `60` | `PUT /api/push/settings` |
| `push_trip_checkin_lead_min` | Whole minutes, 5–10080: check-in reminder before a flight with no check-in time of its own. Unsaved or invalid: `1440` (Settings shows hours) | `PUT /api/push/settings` |
| `push_trip_upcoming_days` | Whole days, 1–30: how long before a trip "trip in N days" goes. Unsaved or invalid: `3` | `PUT /api/push/settings` |

Until `ai_blog_schedule_enabled` / `ai_blog_schedule_time` are saved, the nightly drafts follow `AI_BLOG_SCHEDULE` from `.env`.

---

### `workspace_tasks`

Tasks in the admin Workspace (#548).

| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID PK` | |
| `title` | `TEXT NOT NULL` | Up to 200 characters, checked by the API |
| `details` | `TEXT` | Up to 10,000 characters, checked by the API |
| `priority` | `TEXT NOT NULL DEFAULT 'normal'` | `low`, `normal` or `high` |
| `due_date` | `DATE` | The API returns it as `YYYY-MM-DD` text |
| `done` | `BOOLEAN NOT NULL DEFAULT false` | |
| `completed_at` | `TIMESTAMPTZ` | Set when done, cleared when reopened |
| `created_at` / `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | |
| `is_sample` | `BOOLEAN NOT NULL DEFAULT false` | Dev sample data (#616) |
| `routine_id` | `UUID FK → workspace_routines(id)` | The routine that made the task (#552). `ON DELETE SET NULL`: deleting the routine keeps its tasks |
| `routine_due` | `DATE` | The routine due date the task was made for. Stays put if the task's own `due_date` is edited |
| `reminder_time` | `TIME` | Optional push reminder time, UK local time (#549, migration `010`). Sent on the due date only; ignored when there's no due date. The API takes and returns `HH:MM` |

Unique index `workspace_tasks_routine_due` on (`routine_id`, `routine_due`): one task per routine per due date, enforced by the database, so the daily job can run any number of times (or twice at once, or be cut off by a restart) without making a second task. Tasks not made by a routine have `NULL` in both, which the index allows any number of.

---

### `workspace_notes`

Markdown notes in the admin Workspace (#550). Admin-only: they never appear on public pages or in `/api/search`.

| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID PK` | |
| `title` | `TEXT NOT NULL` | Up to 200 characters, checked by the API. The only part of a note written to the audit log |
| `body_md` | `TEXT NOT NULL DEFAULT ''` | Markdown, up to 50,000 characters, checked by the API. Never logged |
| `pinned` | `BOOLEAN NOT NULL DEFAULT false` | Pinned notes are listed first |
| `created_at` / `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | |
| `is_sample` | `BOOLEAN NOT NULL DEFAULT false` | Dev sample data (#616) |

---

### `workspace_snippets`

Commands and code to copy, in the admin Workspace (#551). Admin-only: never on public pages or in `/api/search`. Listed by title (ignoring case); `?q=` searches title, body, description and language.

| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID PK` | |
| `title` | `TEXT NOT NULL` | Up to 200 characters, checked by the API. The only part of a snippet written to the audit log |
| `body` | `TEXT NOT NULL` | Up to 20,000 characters and not blank, checked by the API. Saved exactly as typed (spaces, tabs, HTML); shown as text, never run or rendered. Never logged |
| `language` | `TEXT` | e.g. `bash`, `sql`. Lower-cased and trimmed by the API, up to 30 characters; blank is saved as `NULL` |
| `description` | `TEXT` | Up to 2,000 characters, checked by the API. Never logged |
| `is_sample` | `BOOLEAN NOT NULL DEFAULT false` | Dev sample data (#616) |
| `created_at` / `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | |

---

### `workspace_bookmarks`

Saved links in the admin Workspace (#551). Admin-only: never on public pages or in `/api/search`. Listed by title (ignoring case); `?q=` searches title, link and description. The server never fetches a bookmarked link (no previews, favicons or link checks).

| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID PK` | |
| `title` | `TEXT NOT NULL` | Up to 200 characters, checked by the API. The only part of a bookmark written to the audit log |
| `url` | `TEXT NOT NULL` | Up to 2,000 characters. The API saves it only if it parses as a URL with scheme `http:` or `https:` (no `javascript:`, `data:`, `file:` …); the page checks again before making it a link. Trimmed, otherwise as typed. Never logged (a link can hold a token) |
| `description` | `TEXT` | Up to 2,000 characters, checked by the API. Never logged |
| `is_sample` | `BOOLEAN NOT NULL DEFAULT false` | Dev sample data (#616) |
| `created_at` / `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | |

---

### `workspace_routines`

Recurring chores in the admin Workspace (#552). Each one makes a task when it comes due; ticking that task moves the routine on. Admin-only: never on public pages or in `/api/search`. Listed active first, then by `next_due`.

| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID PK` | UUID like every Workspace table (the issue's sketch said `INT`) |
| `title` | `TEXT NOT NULL` | Up to 200 characters, checked by the API. Copied to each task. The only part of a routine written to the audit log |
| `details` | `TEXT` | Up to 10,000 characters, checked by the API. Copied to each task. Never logged |
| `interval_unit` | `TEXT NOT NULL` | `day`, `week` or `month` (CHECK) |
| `interval_count` | `INT NOT NULL` | `> 0` (CHECK); the API allows 1 to 365 |
| `next_due` | `DATE NOT NULL` | The due date of the next task. Returned as `YYYY-MM-DD` text |
| `lead_days` | `INT NOT NULL DEFAULT 0` | `>= 0` (CHECK); the API allows 0 to 90. The task is made this many days before `next_due` |
| `active` | `BOOLEAN NOT NULL DEFAULT true` | Paused routines (`false`) make no tasks on their own; Run now still works |
| `last_done_at` | `TIMESTAMPTZ` | When its task was last ticked |
| `reminder_time` | `TIME` | Optional; copied onto each task the routine makes (#549, migration `010`). `HH:MM` in the API |
| `is_sample` | `BOOLEAN NOT NULL DEFAULT false` | Dev sample data (#616); the tasks a sample routine makes are flagged too |
| `created_at` / `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | |

**Next due date.** Ticking the task for the current `next_due` moves it on by the interval from that due date, not from the day it was ticked, so the schedule doesn't drift. Months keep the day of the month, clamped to the month's end (31 Jan + 1 month = 28 Feb, or 29 in a leap year; the next step counts from that date, so it then stays on the 28th). If the new date has already gone by (the task was done late), it moves on again until it is after today, so a late chore doesn't leave a string of overdue tasks. Reopening and ticking the task again does not move it twice. The arithmetic is in `backend/utils/routineSchedule.js`.

---

### `push_subscriptions`

Devices the owner turned push notifications on for (#549, migration `009`). Admin-only. Managed on Settings → This device and the Notifications card.

| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID PK` | |
| `user_id` | `UUID` | `REFERENCES users(id) ON DELETE CASCADE`. NULL for a device added with a token that names no user (the admin E2E's stub device) |
| `endpoint` | `TEXT NOT NULL UNIQUE` | The push service URL the browser gave. Upserted on: subscribing again replaces the keys. Never logged or returned by the API (the device list gives a 16-character SHA-256 `endpointHash` instead) |
| `p256dh`, `auth` | `TEXT NOT NULL` | The browser's keys the payload is encrypted with. Never logged or returned |
| `label` | `TEXT NOT NULL` | "Chrome on Android", from the subscribing request's User-Agent |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | |
| `last_success_at` / `last_failure_at` | `TIMESTAMPTZ` | The last push the service accepted / refused |
| `failure_count` | `INT NOT NULL DEFAULT 0` | Failures since the last success. A 404 or 410 from the push service deletes the row instead |

---

### `notification_sends`

One row per push reminder, summary or event (#549 part 3, migration `010`). It makes each one go out at most once: the reminders tick claims a send by inserting (or, for a failed one, re-claiming) its row in one statement **before** the push, so a double tick, a restart or a second backend instance never sends twice. It is also the record to read when a reminder didn't arrive (RUNBOOK §15).

| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID PK` | |
| `kind` | `TEXT NOT NULL` | `task-reminder`, `morning-summary`, `routine-task` (a routine made a task) or `task-overdue`; since #731 (migration `011`) also `trip-booking`, `trip-checkin`, `trip-upcoming`, `trip-mail` and `trip-summary` (CHECK `notification_sends_kind_check`) |
| `item_id` | `UUID` | The task; for `trip-booking` and `trip-checkin` the segment (`trip_segments.id`, #768; migration 016 gave each migrated booking's segment the booking's id, so earlier claims still match), for `trip-upcoming` the trip, for `trip-mail` the `trip_mail_log` row. `NULL` for the summary and `trip-summary`. No foreign key: an item can be deleted after its send |
| `for_date` | `DATE NOT NULL` | The local day the send belongs to, in the zone the owner is in (Europe/London unless a trip is in progress, #731; RUNBOOK §16); for `routine-task`, the day the event was queued; for `trip-booking` and `trip-checkin`, the UTC date of the reminder's moment, so a segment moved to another day is reminded again |
| `state` | `TEXT NOT NULL` | `queued` (an event waiting for the summary time), `claimed` (being sent, or cut off by a crash: never retried), `sent`, `failed` (no device took it: re-claimed on a later tick, 3 attempts in all) or `skipped` (switched off, empty, or no devices: final) |
| `attempts` | `INT NOT NULL DEFAULT 0` | Claims so far |
| `created_at` / `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | |

Constraint `notification_sends_once`: `UNIQUE NULLS NOT DISTINCT (kind, item_id, for_date)` (PostgreSQL 15+), so the summary's `NULL` item is still one per day. Index on (`kind`, `state`).

---

### `trips`

A trip in the admin Trips area (#731, migration `011`). Admin only: never in `/api/search` or on a public page.

| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID PK` | |
| `name` | `TEXT NOT NULL` | |
| `start_date` / `end_date` | `DATE NOT NULL` | CHECK `end_date >= start_date` (a one-day trip has both the same) |
| `note` | `TEXT` | |
| `created_at` / `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | |
| `is_sample` | `BOOLEAN NOT NULL DEFAULT false` | Dev sample data (#616, migration `012`); a sample trip's bookings, and their segments, go with it (`ON DELETE CASCADE`), so bookings and segments have no flag |

---

### `trip_bookings`

A booking: the purchase, such as a flight, transport, stay, car, activity, tour or other booking (#731, migration `011`; reshaped by migration `016`, #768). Its times, places and details live on its segments (`trip_segments`, below): one for most bookings, several for a multi-leg flight or a tour. Its span is computed from its segments (earliest start, latest end), never stored.

| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID PK` | |
| `trip_id` | `UUID FK → trips(id)` | `ON DELETE CASCADE`. `NULL` for an unfiled draft |
| `type` | `TEXT NOT NULL` | `flight`, `transport`, `stay`, `car`, `activity`, `tour` or `other` (CHECK `trip_bookings_type_check`; `tour` since migration 016). Labels and colours the booking; its segments' kinds drive behaviour |
| `status` | `TEXT NOT NULL DEFAULT 'confirmed'` | `confirmed` or `draft` (CHECK); email imports start as `draft` |
| `title` | `TEXT NOT NULL` | |
| `provider` / `reference` | `TEXT` | Airline, hotel etc., and the booking reference. Never logged or audited |
| `notes` | `TEXT` | |
| `days` | `JSONB` | Migration 016. A tour's day lines: `[{ "offset": 0, "lines": ["…"] }, …]`, `offset` in days from the booking's first segment's start date (offset 0 is day 1), so the lines move with the tour when its dates shift. Mostly for tours, allowed on any booking. `NULL` when there are none. Never logged |
| `source` | `TEXT NOT NULL DEFAULT 'manual'` | `manual` or `email` (CHECK) |
| `source_message_id` | `TEXT` | The email's Message-ID for an imported booking. `NULL` for manual bookings. Not unique since migration 013: Read again adds a new draft beside the first, so one email can be the source of several. The mail check's "already imported" lookup uses it (indexed) |
| `review_flags` | `JSONB` | Migration 014. The values read from a forwarded email that the owner should check, each on its field: an array of `{ "field", "reason" }`, e.g. `{ "field": "title", "reason": "title-subject" }`. `NULL` (or `[]`) means nothing to check; reads return `[]`. Since migration 016 only the booking's own fields: `type` (#768), `title`, `provider`, `reference`, `notes`, `days`; flags on times, zones, places and details are on the segment. Reasons: `zone-fallback`, `zone-country`, `zone-model`, `zone-offset`, `time-assumed`, `time-unknown`, `date-check`, `title-subject`, `title-default`, `code-unprinted`, `code-mismatch`, `code-from-city`, `flightno-email`, `dropped`, `date-missing`, `type-guessed`, `model-unchecked` (#768; RUNBOOK §16), `layout-read` (#776: a flight leg read in code from an e-ticket's layout). Set only by the mail check for `source = 'email'` drafts, checked by `BookingReviewFlagsSchema` (known fields and reasons, at most 40, each field and reason once; a segment's by `SegmentReviewFlagsSchema`). A request can only clear flags: a PATCH that changes a field's value clears that field's, `clear_flags` clears named fields (a booking field, or `<segment id>:<field>` for a segment's; `["*"]` all), and accepting clears all |
| `created_at` / `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | |

Indexes on `trip_id`, `status` and `source_message_id`.

Before migration 016 a booking held its own times (`start_local`/`end_local` `TIMESTAMP` plus `start_tz`/`end_tz`), places and `details`. Migration 016 (and `schema.sql`, re-applied to a database made before it) copied each booking into one segment **with the booking's id**, so the `trip-booking` and `trip-checkin` claims already in `notification_sends` still match; then dropped those columns and their end CHECK.

---

### `trip_segments`

One leg, night or stop of a booking (#768, migration `016`), in order. Times are the local wall-clock date and time plus the IANA zone where they happen, so a 09:30 flight from Lisbon stays 09:30 wherever the viewer is; `trip_segment_times` (below) gives the instants. Admin only, like the rest of Trips.

| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID PK` | A segment copied by migration 016 has its booking's id |
| `booking_id` | `UUID NOT NULL FK → trip_bookings(id)` | `ON DELETE CASCADE`; indexed. Every booking has at least one segment, kept by the code that writes bookings (no trigger) |
| `position` | `INT NOT NULL` | Order within the booking, from 0 (CHECK `>= 0`). UNIQUE (`booking_id`, `position`) as `trip_segments_booking_position`, `DEFERRABLE INITIALLY IMMEDIATE` so a reorder can swap two in one transaction |
| `kind` | `TEXT NOT NULL` | `flight`, `transport`, `stay`, `car`, `activity` or `other` (CHECK; a tour stop is a `stay`) |
| `start_date` / `start_time` / `start_tz` | `DATE NOT NULL` / `TIME` / `TEXT NOT NULL` | Local start date, time and its IANA zone, e.g. `Europe/London`. A `NULL` time means "that day, no time known" |
| `end_date` / `end_time` / `end_tz` | `DATE` / `TIME` / `TEXT` | Optional; CHECK `end_tz` set exactly when `end_date` is, and `end_time` only with `end_date`. The end is not before the start: checked by the insert, update and Shift dates SQL, not a CHECK. A timed end is compared in real time (a date-only start counting from 00:00 local); a date-only end only needs `end_date >= start_date`, whatever the zones, so a stay ending on its start day, or a date-only London → Paris train, is allowed |
| `start_place_name`, `start_address`, `start_city`, `start_country`, `start_lat`, `start_lng` | `TEXT` ×4, `DOUBLE PRECISION` ×2 | Where it starts. City and country are new in 016 (`NULL` on migrated segments). Addresses are never logged |
| `end_place_name`, `end_address`, `end_city`, `end_country`, `end_lat`, `end_lng` | as above | Where it ends (flights, transport, car drop-off, a stay's town) |
| `details` | `JSONB NOT NULL DEFAULT '{}'` | Kind-specific fields, checked by the API per kind: flight `airline`, `flight_number`, `seat`, `terminal`, `checkin_opens` (local time in the start zone), `departure_airport` and `arrival_airport` (IATA codes, three upper-case letters; looked up in the airport table, `backend/data/airports.json`, whose places have addresses like `City, CC`, the ISO country code, or just `CC` with no city), `fare` (the fare type or cabin, such as "Economy Smart", up to 60 characters; PR #764); stay `room_type`; transport `seat` and `coach` (#759); car `pickup_instructions`. A new key needs no migration |
| `review_flags` | `JSONB` | As on `trip_bookings`, for this segment's fields: `start_date`, `start_time`, `end_date`, `end_time`, `start_tz`, `end_tz`, `start_place`, `end_place`, `details.<key>`. Migration 016 moved each booking's flags on these fields here, `start_local` and `end_local` renamed `start_date` and `end_date`; a `time-assumed` flag cleared its time instead (the segment became date-only) and was dropped |
| `created_at` / `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | Copied from the booking by migration 016 |

### `trip_segment_times` (view)

Each segment's instants, for reminders and ordering (#768, migration `016`; `CREATE OR REPLACE VIEW` in both files).

| Column | Type | Notes |
|--------|------|-------|
| `segment_id` / `booking_id` | `UUID` | |
| `start_at` | `TIMESTAMPTZ` | `(start_date + COALESCE(start_time, '00:00')) AT TIME ZONE start_tz`: a date-only start counts as the start of that local day |
| `end_at` | `TIMESTAMPTZ` | The same for the end; `NULL` with no end |
| `start_timed` / `end_timed` | `BOOLEAN` | Whether that time is known (`start_time` / `end_time` not `NULL`) |

---

### `trip_mail_log`

One row per forwarded booking email the mail check (`backend/utils/tripMailJob.js`) has read (#731, migration `011`): what happened to it, so a missing import can be diagnosed. Each server keeps its own, so dev and prod each import a message once, and a message in it is never read again unless **Read again** (Trips page → Forwarded emails, `routes/tripsMail.js`) marks its row `requeued`: the next check reads it once more, adds a new draft and updates the same row (one row per email). A draft and its row are written in one transaction. Kept 90 days by the hourly `[retention]` job (`backend/utils/dataRetention.js`). No subject, body or full sender is stored.

| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID PK` | Also the `item_id` of its `trip-mail` push in `notification_sends` |
| `message_id` | `TEXT NOT NULL UNIQUE` | The email's Message-ID |
| `received_at` | `TIMESTAMPTZ` | When the mailbox received it |
| `outcome` | `TEXT NOT NULL` | `imported`, `rejected`, `unreadable`, `duplicate` or `requeued` (CHECK `trip_mail_log_outcome_check`; `requeued` since migration 013: waiting to be read again, `booking_id` cleared) |
| `reason` | `TEXT` | Why: `not-owner` or `auth-failed` for `rejected`, `insert-refused` for an `unreadable` draft the database refused as read (kept as an `other` draft), `already-imported` for a `duplicate` of a message imported before (its log row deleted by hand while its booking was still held) |
| `sender_masked` | `TEXT` | The sender with most of the address masked, at most 120 characters |
| `booking_id` | `UUID FK → trip_bookings(id)` | The draft made (`imported`, `unreadable`) or the booking it duplicates (`duplicate`); `NULL` while `requeued` (the old draft is kept, just no longer pointed to). `ON DELETE SET NULL`: the log row outlives its booking |
| `web_link` | `TEXT` | Migration 015. The email's link in Outlook on the web (Graph's `webLink`), for **Open email ↗** in Forwarded emails. Kept only when it is Outlook's own: https, host exactly `outlook.live.com`, `outlook.office.com`, `outlook.office365.com` or `outlook.office365.us`, no user or port, at most 2,048 characters (`utils/tripMailLink.js`); anything else is `NULL`, as are rows read before 015. Set on every outcome when the row is written, and again on a re-read (so Read again fills it in for an older row). Never logged, audited or pushed |
| `booking_count` | `INT` | Migration 016. How many bookings the email's latest read saved (the plain draft counts when every booking was refused; 0 for a duplicate), set on each read including Read again. `NULL` for a rejected email and for rows read before 016 (shown as one) |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | |

Index on `created_at` (for the 90-day clean-up).

---

### `workspace_tags`

Tags shared by every Workspace app. A unique index on `lower(name)` makes "Server" and "server" one tag.

| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID PK` | |
| `name` | `TEXT NOT NULL` | Up to 40 characters, no commas, checked by the API |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | |
| `is_sample` | `BOOLEAN NOT NULL DEFAULT false` | Set only on a tag the dev seeding **created** (#616); a tag that already existed keeps `false` |

---

### Sample data flag (`is_sample`)

Marks the dev sample data (#616), so **Remove sample data** on the dev Deploy page deletes exactly what seeding added. On `posts` (blog, travel and AI blog), `workspace_tasks`, `workspace_notes`, `workspace_snippets`, `workspace_bookmarks`, `workspace_routines`, `workspace_tags` and `trips` (migration `012`; a trip's bookings are removed with it).

- **Only the seeding code sets it:** `backend/utils/devSeed.js`, which saves each item from the sample list (`backend/scripts/seed-data.js`) with the route's own insert function and `{ isSample: true }`. No create or update schema in `middleware/validate.js` has the field, so the normal API can't set or clear it.
- **Remove** deletes `WHERE is_sample` (and those items' tag links), so your own items stay, even one with a sample's title. A sample tag is deleted only once no other item uses it.
- **No backfill:** migration `006` also runs on prod, where marking rows by title could catch real posts. Items seeded before #616 have `false`; the Deploy page's one-time **older copies** step lists unflagged items with a sample title and deletes the ones you confirm.
- Always `false` on prod: the seeding routes are 404 there and `seed-dev.js` refuses to run.

---

### `workspace_item_tags`

Which items have which tags. `item_id` points at a different table for each `item_type`, so the database can't check it: routes delete an item and its rows here in one transaction.

| Column | Type | Notes |
|--------|------|-------|
| `tag_id` | `UUID FK → workspace_tags(id)` | `ON DELETE CASCADE` |
| `item_type` | `TEXT NOT NULL` | `task`, `note`, `snippet`, `bookmark` or `routine` (#552). A routine's tags are copied to each task it makes |
| `item_id` | `UUID NOT NULL` | |

Primary key on all three columns.

---

### `schema_migrations`

Migrations already applied. Managed by `migrate.js`; do not edit by hand.

| Column | Type | Notes |
|--------|------|-------|
| `id` | `SERIAL PK` | |
| `filename` | `TEXT UNIQUE NOT NULL` | |
| `applied_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | |

The `pg-boss` job queue keeps its own tables in a separate schema, which pg-boss creates and migrates itself on start: `pgboss_v12` since the pg-boss 12 upgrade (#640). The old `pgboss` schema is pg-boss 10's. It is left untouched so a rollback to a pre-#640 build still works, and the backend copies its unfinished jobs into `pgboss_v12` on boot. It can be dropped later (RUNBOOK §10). Both are in the nightly `pg_dump`.

---

## Migration Strategy

All schema changes use `IF NOT EXISTS` / `IF EXISTS` guards so the schema file can be re-run safely against an existing database:

- New tables: `CREATE TABLE IF NOT EXISTS`
- New columns: `ALTER TABLE … ADD COLUMN IF NOT EXISTS`
- New indexes: `CREATE INDEX IF NOT EXISTS`
- Conditional data migrations: wrapped in `DO $$ BEGIN IF EXISTS … END $$`

**Never** use destructive DDL (`DROP TABLE`, `DROP COLUMN`, `TRUNCATE`) outside of a guarded migration block.
