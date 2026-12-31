-- This file is the canonical schema reference. Incremental changes go in db/migrations/.
-- For fresh installs, the migration runner in db/migrate.js applies db/migrations/ in order.

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email VARCHAR(255) UNIQUE NOT NULL,
  username VARCHAR(100) UNIQUE NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS passkeys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_id TEXT UNIQUE NOT NULL,
  public_key TEXT NOT NULL,
  counter BIGINT NOT NULL DEFAULT 0,
  device_type VARCHAR(32),
  backed_up BOOLEAN DEFAULT FALSE,
  transports TEXT[],
  name VARCHAR(100) DEFAULT 'My passkey',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS email_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token VARCHAR(255) UNIQUE NOT NULL, -- bcrypt hash via crypt(raw_token, gen_salt('bf')); raw token sent in email link only (#134)
  expires_at TIMESTAMPTZ NOT NULL,
  used BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- One-time, idempotent cleanup: purge legacy plaintext tokens left over from
-- before #134. Any non-bcrypt row (token not starting with '$2') is a stale
-- pre-hash token — already useless for login — and would make crypt() raise
-- "invalid salt" during verification. Safe to run on every boot.
DELETE FROM email_tokens WHERE token NOT LIKE '$2%';

CREATE TABLE IF NOT EXISTS webauthn_challenges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_key TEXT UNIQUE NOT NULL,
  challenge TEXT NOT NULL,
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Unified posts table — covers both blog posts and travel memories.
-- post_type: 'blog' | 'travel'
-- post_date: display/visit date (travel uses this as visit date, blog as display date)
-- location, media_url, media_type, lat, lng, location_estimated: travel-specific (optional for blog)
-- published_at NULL = draft for both types
CREATE TABLE IF NOT EXISTS posts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  post_type VARCHAR(20) NOT NULL DEFAULT 'blog',
  title VARCHAR(255) NOT NULL,
  slug VARCHAR(255) UNIQUE NOT NULL,
  body_markdown TEXT NOT NULL DEFAULT '',
  post_date DATE,
  location VARCHAR(255),
  media_url TEXT,
  media_type VARCHAR(100),
  lat DECIMAL(9,6),
  lng DECIMAL(9,6),
  location_estimated BOOLEAN DEFAULT FALSE,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Migrations: add unified fields to existing posts tables
ALTER TABLE posts ADD COLUMN IF NOT EXISTS post_type VARCHAR(20) NOT NULL DEFAULT 'blog';
ALTER TABLE posts ADD COLUMN IF NOT EXISTS post_date DATE;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS location VARCHAR(255);
ALTER TABLE posts ADD COLUMN IF NOT EXISTS media_url TEXT;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS media_type VARCHAR(100);
ALTER TABLE posts ADD COLUMN IF NOT EXISTS lat DECIMAL(9,6);
ALTER TABLE posts ADD COLUMN IF NOT EXISTS lng DECIMAL(9,6);
ALTER TABLE posts ADD COLUMN IF NOT EXISTS location_estimated BOOLEAN DEFAULT FALSE;

-- Migrate travel_memories into posts (idempotent: only runs if table still exists)
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'travel_memories'
  ) THEN
    INSERT INTO posts (
      post_type, title, slug, body_markdown, post_date, published_at,
      location, media_url, media_type, lat, lng, created_at, updated_at
    )
    SELECT
      'travel',
      title,
      lower(
        regexp_replace(
          regexp_replace(
            regexp_replace(trim(title), '[^a-zA-Z0-9\s-]', '', 'g'),
            '\s+', '-', 'g'
          ),
          '-+', '-', 'g'
        )
      ) || '-' || substr(id::text, 1, 8),
      COALESCE(notes, ''),
      visit_date,
      created_at,
      location,
      media_url,
      media_type,
      lat,
      lng,
      created_at,
      created_at
    FROM travel_memories
    ON CONFLICT (slug) DO NOTHING;

    DROP TABLE travel_memories;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS page_visits (
  page VARCHAR(100) PRIMARY KEY,
  count BIGINT NOT NULL DEFAULT 0,
  last_visited_at TIMESTAMPTZ DEFAULT NOW()
);

-- One-to-many media for travel posts (#30)
CREATE TABLE IF NOT EXISTS post_media (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id UUID NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  media_url TEXT NOT NULL,
  media_type VARCHAR(100),
  order_index INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Migrate existing single-media travel posts into post_media (idempotent)
INSERT INTO post_media (post_id, media_url, media_type, order_index)
SELECT id, media_url, media_type, 0
FROM posts
WHERE post_type = 'travel'
  AND media_url IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM post_media pm WHERE pm.post_id = posts.id
  );

-- Background media processing (#174, migration 002; mirrored here in #638).
-- full_url / thumb_url: the worker's WebP (or video .jpg thumb) derivatives.
-- media_status: NULL (not processed) | 'pending' | 'ready' | 'error'.
ALTER TABLE posts
  ADD COLUMN IF NOT EXISTS full_url    TEXT,
  ADD COLUMN IF NOT EXISTS thumb_url   TEXT,
  ADD COLUMN IF NOT EXISTS media_status TEXT;

ALTER TABLE post_media
  ADD COLUMN IF NOT EXISTS full_url    TEXT,
  ADD COLUMN IF NOT EXISTS thumb_url   TEXT,
  ADD COLUMN IF NOT EXISTS media_status TEXT;

-- DB-backed rate limiting for contact form (#79)
-- One row per IP; window_start resets when the window expires.
CREATE TABLE IF NOT EXISTS rate_limits (
  ip VARCHAR(45) NOT NULL,
  key_type VARCHAR(64) NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  window_start TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (ip, key_type)
);

-- Idempotent migration: add key_type to existing single-column PK installs (#445)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'rate_limits' AND column_name = 'key_type'
  ) THEN
    ALTER TABLE rate_limits ADD COLUMN key_type VARCHAR(64) NOT NULL DEFAULT 'legacy';
    ALTER TABLE rate_limits DROP CONSTRAINT rate_limits_pkey;
    ALTER TABLE rate_limits ADD PRIMARY KEY (ip, key_type);
  END IF;
END $$;

-- ── Indexes on hot query columns (#79) ───────────────────────────────────────
-- slug is already covered by the UNIQUE constraint (implicit index).
-- These cover the ORDER BY / WHERE clauses used by the public and admin list routes.

CREATE INDEX IF NOT EXISTS idx_posts_post_type
  ON posts (post_type);

CREATE INDEX IF NOT EXISTS idx_posts_published_at
  ON posts (published_at DESC NULLS LAST);

CREATE INDEX IF NOT EXISTS idx_posts_post_date
  ON posts (post_date DESC NULLS LAST);

CREATE INDEX IF NOT EXISTS idx_posts_created_at
  ON posts (created_at DESC);

-- Composite index for the most common public query pattern:
-- WHERE post_type = ? AND published_at IS NOT NULL ORDER BY post_date DESC
CREATE INDEX IF NOT EXISTS idx_posts_type_published_date
  ON posts (post_type, published_at DESC NULLS LAST, post_date DESC NULLS LAST);

-- post_media is always queried by post_id
CREATE INDEX IF NOT EXISTS idx_post_media_post_id
  ON post_media (post_id);

-- ── Client error persistence (#333) ──────────────────────────────────────────
-- Stores frontend error reports forwarded by error-logger.js via /debug/errors.
-- Retention is bounded: every deploy removes rows older than 30 days
-- (prune_client_errors in deploy-lib-checks.sh).
CREATE TABLE IF NOT EXISTS client_errors (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  type        VARCHAR(50) NOT NULL,
  message     TEXT        NOT NULL,
  url         TEXT,
  filename    TEXT,
  lineno      INTEGER,
  colno       INTEGER,
  stack       TEXT,
  session_id  UUID,
  request_id  UUID,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_client_errors_received_at
  ON client_errors (received_at DESC);

-- ── App settings (#371) ──────────────────────────────────────────────────────
-- Persistent key/value store for small pieces of runtime state that must
-- survive container restarts. First user: `last_error_alert_at` — the
-- timestamp of the most recent /debug/errors alert email, so the cooldown
-- in routes/debug.js is honoured across deploys. Also the nightly AI draft
-- switch, time and last run (#605, keys ai_blog_*; see docs/DATABASE.md).
-- Values are stored as TEXT; callers parse to the type they need. Not for secrets.
CREATE TABLE IF NOT EXISTS app_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ── Push notifications (#549, migration 009) ────────────────────────────────
-- One row per device with notifications on. endpoint, p256dh and auth are never
-- logged or returned by the API. user_id is NULL for devices added with a token
-- that names no user (the admin E2E's).
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID        REFERENCES users(id) ON DELETE CASCADE,
  endpoint        TEXT        NOT NULL UNIQUE,
  p256dh          TEXT        NOT NULL,
  auth            TEXT        NOT NULL,
  label           TEXT        NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_success_at TIMESTAMPTZ,
  last_failure_at TIMESTAMPTZ,
  failure_count   INT         NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS push_subscriptions_created ON push_subscriptions (created_at);

-- ── Audit log (#154) ─────────────────────────────────────────────────────────
-- Records admin actions with user, timestamp, action type, and structured detail.
-- Provides a security trail and powers the admin activity dashboard (#155).
-- Retention: rows older than 90 days are pruned at server startup via pruneAuditLog() (#467).
-- IPs from unauthenticated events (e.g. auth.login_failed) are subject to this policy.
CREATE TABLE IF NOT EXISTS audit_log (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID        REFERENCES users(id) ON DELETE SET NULL,
  action      TEXT        NOT NULL,   -- e.g. 'post.publish', 'cv.upload', 'auth.login'
  entity_type TEXT,                   -- e.g. 'post', 'travel', 'cv', 'deploy'
  entity_id   TEXT,                   -- id of the affected record (if applicable)
  detail      JSONB,                  -- structured context; NEVER include secrets/tokens
  ip          TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS audit_log_created_at
  ON audit_log (created_at DESC);

CREATE INDEX IF NOT EXISTS audit_log_user_id
  ON audit_log (user_id);

-- ── Full-text search (#157) ───────────────────────────────────────────────────
-- Generated tsvector column with GIN index for fast full-text search across
-- blog and travel posts. Weighted: title (A) > excerpt (B) > body (C).
-- The column is STORED so search is a pure index scan — no re-computation.
ALTER TABLE posts
  ADD COLUMN IF NOT EXISTS search_vector tsvector
    GENERATED ALWAYS AS (
      setweight(to_tsvector('english', coalesce(title, '')),         'A') ||
      setweight(to_tsvector('english', coalesce(location, '')),      'B') ||
      setweight(to_tsvector('english', coalesce(body_markdown, '')), 'C')
    ) STORED;

CREATE INDEX IF NOT EXISTS posts_search_vector_idx
  ON posts USING GIN (search_vector);

-- ── CV version history (#109) ─────────────────────────────────────────────────
-- Tracks every uploaded CV with a timestamp. Only one row may have is_current=TRUE
-- at a time (enforced by the partial unique index below). The public download
-- endpoint serves whichever file has is_current=TRUE; older versions are kept for
-- archival. Maximum 5 versions are retained — the oldest is pruned on each upload
-- once the limit is exceeded.
CREATE TABLE IF NOT EXISTS cvs (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  filename    TEXT        NOT NULL,           -- stored filename, e.g. cv-20260604-120000.pdf
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  is_current  BOOLEAN     NOT NULL DEFAULT FALSE
);

-- Only one current CV at a time
CREATE UNIQUE INDEX IF NOT EXISTS cvs_one_current
  ON cvs (is_current) WHERE is_current = TRUE;

-- Workspace: tasks, and tags shared by every Workspace app (#548)
CREATE TABLE IF NOT EXISTS workspace_tasks (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  title        TEXT        NOT NULL,
  details      TEXT,
  priority     TEXT        NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high')),
  due_date     DATE,
  done         BOOLEAN     NOT NULL DEFAULT false,
  completed_at TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS workspace_tags (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  name       TEXT        NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS workspace_tags_name_lower ON workspace_tags (lower(name));

-- item_id points at a different table for each item_type, so it can't be a
-- foreign key: deleting an item must delete its rows here in the same transaction.
CREATE TABLE IF NOT EXISTS workspace_item_tags (
  tag_id    UUID NOT NULL REFERENCES workspace_tags(id) ON DELETE CASCADE,
  item_type TEXT NOT NULL CHECK (item_type IN ('task', 'note', 'snippet', 'bookmark', 'routine')),
  item_id   UUID NOT NULL,
  PRIMARY KEY (tag_id, item_type, item_id)
);
CREATE INDEX IF NOT EXISTS workspace_item_tags_item ON workspace_item_tags (item_type, item_id);

-- Workspace notes: Markdown, tagged with the shared tags (#550)
CREATE TABLE IF NOT EXISTS workspace_notes (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  title      TEXT        NOT NULL,
  body_md    TEXT        NOT NULL DEFAULT '',
  pinned     BOOLEAN     NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS workspace_notes_order ON workspace_notes (pinned DESC, updated_at DESC);

-- Dev sample data flag (#616): set only by the dev seeding code, never by the
-- create/update APIs. The Deploy page's Remove deletes WHERE is_sample.
ALTER TABLE posts           ADD COLUMN IF NOT EXISTS is_sample BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE workspace_tasks ADD COLUMN IF NOT EXISTS is_sample BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE workspace_notes ADD COLUMN IF NOT EXISTS is_sample BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE workspace_tags  ADD COLUMN IF NOT EXISTS is_sample BOOLEAN NOT NULL DEFAULT false;

-- Workspace snippets and bookmarks, tagged with the shared tags (#551).
-- Bookmark links are http or https only (checked by the API).
CREATE TABLE IF NOT EXISTS workspace_snippets (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  title       TEXT        NOT NULL,
  body        TEXT        NOT NULL,
  language    TEXT,
  description TEXT,
  is_sample   BOOLEAN     NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS workspace_bookmarks (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  title       TEXT        NOT NULL,
  url         TEXT        NOT NULL,
  description TEXT,
  is_sample   BOOLEAN     NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Workspace routines: recurring chores that create a task when they come due
-- (#552). routine_due is the due date a routine's task was made for; the
-- unique index allows one task per routine per due date, however many times
-- the daily job runs.
CREATE TABLE IF NOT EXISTS workspace_routines (
  id             UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  title          TEXT        NOT NULL,
  details        TEXT,
  interval_unit  TEXT        NOT NULL CHECK (interval_unit IN ('day', 'week', 'month')),
  interval_count INT         NOT NULL CHECK (interval_count > 0),
  next_due       DATE        NOT NULL,
  lead_days      INT         NOT NULL DEFAULT 0 CHECK (lead_days >= 0),
  active         BOOLEAN     NOT NULL DEFAULT true,
  last_done_at   TIMESTAMPTZ,
  is_sample      BOOLEAN     NOT NULL DEFAULT false,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE workspace_tasks ADD COLUMN IF NOT EXISTS routine_id  UUID REFERENCES workspace_routines(id) ON DELETE SET NULL;
ALTER TABLE workspace_tasks ADD COLUMN IF NOT EXISTS routine_due DATE;
CREATE UNIQUE INDEX IF NOT EXISTS workspace_tasks_routine_due ON workspace_tasks (routine_id, routine_due);

-- Push reminders (#549, part 3): reminder times, and notification_sends, whose
-- unique (kind, item_id, for_date) key makes each reminder go out at most once.
-- Routine events wait there as 'queued' until the morning summary time.
ALTER TABLE workspace_tasks    ADD COLUMN IF NOT EXISTS reminder_time TIME;
ALTER TABLE workspace_routines ADD COLUMN IF NOT EXISTS reminder_time TIME;

CREATE TABLE IF NOT EXISTS notification_sends (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  kind       TEXT        NOT NULL CHECK (kind IN (
               'task-reminder', 'morning-summary', 'routine-task', 'task-overdue',
               'trip-booking', 'trip-checkin', 'trip-upcoming', 'trip-mail', 'trip-summary')),
  item_id    UUID,
  for_date   DATE        NOT NULL,
  state      TEXT        NOT NULL CHECK (state IN ('queued', 'claimed', 'sent', 'failed', 'skipped')),
  attempts   INT         NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT notification_sends_once UNIQUE NULLS NOT DISTINCT (kind, item_id, for_date)
);
CREATE INDEX IF NOT EXISTS notification_sends_kind_state ON notification_sends (kind, state);

-- Trip tracking (#731): trips, bookings (local time + IANA zone; trip_id NULL
-- for an unfiled draft) and the forwarded-email log. The kind CHECK above is
-- re-added here too so a database made before #731 gets the trip kinds when
-- this file is re-applied (migration 011 does the same).
CREATE TABLE IF NOT EXISTS trips (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  name       TEXT        NOT NULL,
  start_date DATE        NOT NULL,
  end_date   DATE        NOT NULL,
  note       TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (end_date >= start_date)
);
-- Dev sample data flag (#616, migration 012): set only by the dev seeding
-- code. A sample trip's bookings are removed with it (ON DELETE CASCADE).
ALTER TABLE trips ADD COLUMN IF NOT EXISTS is_sample BOOLEAN NOT NULL DEFAULT false;

-- Its final shape since migration 016 (#768): the times, places and details
-- live on trip_segments below. A database made before 016 still has the old
-- columns; the guarded block after trip_segments moves them.
CREATE TABLE IF NOT EXISTS trip_bookings (
  id                UUID             PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id           UUID             REFERENCES trips(id) ON DELETE CASCADE,
  type              TEXT             NOT NULL CHECK (type IN ('flight', 'transport', 'stay', 'car', 'activity', 'tour', 'other')),
  status            TEXT             NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'draft')),
  title             TEXT             NOT NULL,
  provider          TEXT,
  reference         TEXT,
  notes             TEXT,
  days              JSONB,
  source            TEXT             NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'email')),
  source_message_id TEXT,
  review_flags      JSONB,
  created_at        TIMESTAMPTZ      NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ      NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS trip_bookings_trip_id ON trip_bookings (trip_id);
CREATE INDEX IF NOT EXISTS trip_bookings_status  ON trip_bookings (status);
-- Read again (migration 013): one email may be the source of several drafts.
-- A database made before 013 has the old inline UNIQUE; drop it by its name.
ALTER TABLE trip_bookings DROP CONSTRAINT IF EXISTS trip_bookings_source_message_id_key;
CREATE INDEX IF NOT EXISTS trip_bookings_source_message_id ON trip_bookings (source_message_id);
-- Field review flags (migration 014): [{ field, reason }] for the values an
-- emailed draft's owner should check; NULL or [] when there are none. Set
-- only by the mail check for email drafts; requests can only clear them.
ALTER TABLE trip_bookings ADD COLUMN IF NOT EXISTS review_flags JSONB;
-- Day lines (migration 016): [{ offset, lines }] keyed by the day offset from
-- the booking's first segment's start date; mostly for tours. 'tour' re-added
-- by name so a database made before 016 allows it.
ALTER TABLE trip_bookings ADD COLUMN IF NOT EXISTS days JSONB;
ALTER TABLE trip_bookings DROP CONSTRAINT IF EXISTS trip_bookings_type_check;
ALTER TABLE trip_bookings ADD CONSTRAINT trip_bookings_type_check
  CHECK (type IN ('flight', 'transport', 'stay', 'car', 'activity', 'tour', 'other'));

-- Trip segments (#768, migration 016): each leg, night or stop of a booking,
-- in order from position 0. Local date, optional local time (NULL: that day,
-- no time known) and IANA zone at each end. review_flags as on the booking,
-- for this segment's fields.
CREATE TABLE IF NOT EXISTS trip_segments (
  id               UUID             PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id       UUID             NOT NULL REFERENCES trip_bookings(id) ON DELETE CASCADE,
  position         INT              NOT NULL CHECK (position >= 0),
  kind             TEXT             NOT NULL CHECK (kind IN ('flight', 'transport', 'stay', 'car', 'activity', 'other')),
  start_date       DATE             NOT NULL,
  start_time       TIME,
  start_tz         TEXT             NOT NULL,
  end_date         DATE,
  end_time         TIME,
  end_tz           TEXT,
  start_place_name TEXT,
  start_address    TEXT,
  start_city       TEXT,
  start_country    TEXT,
  start_lat        DOUBLE PRECISION,
  start_lng        DOUBLE PRECISION,
  end_place_name   TEXT,
  end_address      TEXT,
  end_city         TEXT,
  end_country      TEXT,
  end_lat          DOUBLE PRECISION,
  end_lng          DOUBLE PRECISION,
  details          JSONB            NOT NULL DEFAULT '{}',
  review_flags     JSONB,
  created_at       TIMESTAMPTZ      NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ      NOT NULL DEFAULT NOW(),
  CONSTRAINT trip_segments_booking_position UNIQUE (booking_id, position) DEFERRABLE INITIALLY IMMEDIATE,
  CHECK ((end_date IS NULL) = (end_tz IS NULL)),
  CHECK (end_time IS NULL OR end_date IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS trip_segments_booking_id ON trip_segments (booking_id);

-- A database made before 016: copy each flat booking into one segment with
-- the booking's id (so notification_sends claims still match), move the
-- segment-field review flags (start_local/end_local become start_date/end_date;
-- a time-assumed flag clears that time instead), then drop the moved columns.
-- The same block as migration 016; skipped once start_local is gone.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'trip_bookings' AND column_name = 'start_local') THEN
    INSERT INTO trip_segments (id, booking_id, position, kind, start_date, start_time, start_tz, end_date, end_time, end_tz,
                               start_place_name, start_address, start_lat, start_lng,
                               end_place_name, end_address, end_lat, end_lng, details, review_flags, created_at, updated_at)
    SELECT b.id, b.id, 0, b.type,
           b.start_local::date,
           CASE WHEN b.review_flags @> '[{"field": "start_local", "reason": "time-assumed"}]' THEN NULL ELSE b.start_local::time END,
           b.start_tz,
           b.end_local::date,
           CASE WHEN b.review_flags @> '[{"field": "end_local", "reason": "time-assumed"}]' THEN NULL ELSE b.end_local::time END,
           b.end_tz,
           b.start_place_name, b.start_address, b.start_lat, b.start_lng,
           b.end_place_name, b.end_address, b.end_lat, b.end_lng, b.details,
           (SELECT jsonb_agg(CASE f->>'field'
                               WHEN 'start_local' THEN jsonb_set(f, '{field}', '"start_date"')
                               WHEN 'end_local'   THEN jsonb_set(f, '{field}', '"end_date"')
                               ELSE f END ORDER BY n)
              FROM jsonb_array_elements(CASE WHEN jsonb_typeof(b.review_flags) = 'array' THEN b.review_flags END)
                   WITH ORDINALITY AS e(f, n)
             WHERE (f->>'field' IN ('start_local', 'end_local') AND f->>'reason' <> 'time-assumed')
                OR f->>'field' IN ('start_tz', 'end_tz', 'start_place', 'end_place')
                OR f->>'field' LIKE 'details.%'),
           b.created_at, b.updated_at
      FROM trip_bookings b;

    UPDATE trip_bookings b
       SET review_flags = (SELECT jsonb_agg(f ORDER BY n)
                             FROM jsonb_array_elements(b.review_flags) WITH ORDINALITY AS e(f, n)
                            WHERE f->>'field' NOT IN ('start_local', 'end_local', 'start_tz', 'end_tz', 'start_place', 'end_place')
                              AND f->>'field' NOT LIKE 'details.%')
     WHERE jsonb_typeof(b.review_flags) = 'array';

    ALTER TABLE trip_bookings
      DROP CONSTRAINT IF EXISTS trip_bookings_check,
      DROP COLUMN start_local, DROP COLUMN start_tz, DROP COLUMN end_local, DROP COLUMN end_tz,
      DROP COLUMN start_place_name, DROP COLUMN start_address, DROP COLUMN start_lat, DROP COLUMN start_lng,
      DROP COLUMN end_place_name, DROP COLUMN end_address, DROP COLUMN end_lat, DROP COLUMN end_lng,
      DROP COLUMN details;
  END IF;
END $$;

-- Each segment's instants: a date-only time counts as the start of that local day
CREATE OR REPLACE VIEW trip_segment_times AS
SELECT id AS segment_id,
       booking_id,
       (start_date + COALESCE(start_time, '00:00')) AT TIME ZONE start_tz AS start_at,
       (end_date + COALESCE(end_time, '00:00')) AT TIME ZONE end_tz       AS end_at,
       start_time IS NOT NULL                                             AS start_timed,
       end_time IS NOT NULL                                               AS end_timed
  FROM trip_segments;

CREATE TABLE IF NOT EXISTS trip_mail_log (
  id            UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id    TEXT        NOT NULL UNIQUE,
  received_at   TIMESTAMPTZ,
  outcome       TEXT        NOT NULL CHECK (outcome IN ('imported', 'rejected', 'unreadable', 'duplicate', 'requeued')),
  reason        TEXT,
  sender_masked TEXT,
  booking_id    UUID        REFERENCES trip_bookings(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS trip_mail_log_created_at ON trip_mail_log (created_at);
-- web_link (migration 015): the email's Outlook on the web link, Outlook's own
-- hosts only (utils/tripMailLink.js), else NULL; never logged
ALTER TABLE trip_mail_log ADD COLUMN IF NOT EXISTS web_link TEXT;
-- booking_count (migration 016): how many bookings the email's latest read
-- saved; NULL for rows read before 016
ALTER TABLE trip_mail_log ADD COLUMN IF NOT EXISTS booking_count INT;
-- `requeued` (Read again, migration 013): re-added so a database made before
-- 013 allows it when this file is re-applied (the inline CHECK keeps its name)
ALTER TABLE trip_mail_log DROP CONSTRAINT IF EXISTS trip_mail_log_outcome_check;
ALTER TABLE trip_mail_log ADD CONSTRAINT trip_mail_log_outcome_check
  CHECK (outcome IN ('imported', 'rejected', 'unreadable', 'duplicate', 'requeued'));

ALTER TABLE notification_sends DROP CONSTRAINT IF EXISTS notification_sends_kind_check;
ALTER TABLE notification_sends ADD CONSTRAINT notification_sends_kind_check CHECK (kind IN (
  'task-reminder', 'morning-summary', 'routine-task', 'task-overdue',
  'trip-booking', 'trip-checkin', 'trip-upcoming', 'trip-mail', 'trip-summary'));
