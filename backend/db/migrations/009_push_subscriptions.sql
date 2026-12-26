-- 009_push_subscriptions.sql
-- Push notifications (#549): one row per device the owner turned notifications
-- on for. endpoint is the push service URL the browser gave us (unique per
-- device); p256dh and auth are the keys the payload is encrypted with. None of
-- the three is ever logged or returned by the API. user_id is NULL for devices
-- added with a token that names no user (the admin E2E's). A 404 or 410 from the
-- push service deletes the row; other failures count in failure_count.
-- Re-runnable.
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
