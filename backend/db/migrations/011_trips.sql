-- 011_trips.sql
-- Trip tracking (#731): trips, their bookings and the log of forwarded
-- booking emails, and the five trip push kinds on notification_sends.
--
-- A booking's times are local wall-clock time plus an IANA zone
-- (start_local AT TIME ZONE start_tz gives the instant). trip_id is NULL for
-- an unfiled draft. source_message_id makes each email import at most once;
-- trip_mail_log keeps a row per email read, even after its booking is deleted.
--
-- notification_sends' kind CHECK was created inline by migration 010, so
-- PostgreSQL named it notification_sends_kind_check; it is dropped and re-added
-- wider. Re-runnable.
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

CREATE TABLE IF NOT EXISTS trip_bookings (
  id                UUID             PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id           UUID             REFERENCES trips(id) ON DELETE CASCADE,
  type              TEXT             NOT NULL CHECK (type IN ('flight', 'transport', 'stay', 'car', 'activity', 'other')),
  status            TEXT             NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'draft')),
  title             TEXT             NOT NULL,
  provider          TEXT,
  reference         TEXT,
  start_local       TIMESTAMP        NOT NULL,
  start_tz          TEXT             NOT NULL,
  end_local         TIMESTAMP,
  end_tz            TEXT,
  start_place_name  TEXT,
  start_address     TEXT,
  start_lat         DOUBLE PRECISION,
  start_lng         DOUBLE PRECISION,
  end_place_name    TEXT,
  end_address       TEXT,
  end_lat           DOUBLE PRECISION,
  end_lng           DOUBLE PRECISION,
  notes             TEXT,
  details           JSONB            NOT NULL DEFAULT '{}',
  source            TEXT             NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'email')),
  source_message_id TEXT             UNIQUE,
  created_at        TIMESTAMPTZ      NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ      NOT NULL DEFAULT NOW(),
  CHECK ((end_local IS NULL) = (end_tz IS NULL))
);
CREATE INDEX IF NOT EXISTS trip_bookings_trip_id ON trip_bookings (trip_id);
CREATE INDEX IF NOT EXISTS trip_bookings_status  ON trip_bookings (status);

CREATE TABLE IF NOT EXISTS trip_mail_log (
  id            UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id    TEXT        NOT NULL UNIQUE,
  received_at   TIMESTAMPTZ,
  outcome       TEXT        NOT NULL CHECK (outcome IN ('imported', 'rejected', 'unreadable', 'duplicate')),
  reason        TEXT,
  sender_masked TEXT,
  booking_id    UUID        REFERENCES trip_bookings(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS trip_mail_log_created_at ON trip_mail_log (created_at);

ALTER TABLE notification_sends DROP CONSTRAINT IF EXISTS notification_sends_kind_check;
ALTER TABLE notification_sends ADD CONSTRAINT notification_sends_kind_check CHECK (kind IN (
  'task-reminder', 'morning-summary', 'routine-task', 'task-overdue',
  'trip-booking', 'trip-checkin', 'trip-upcoming', 'trip-mail', 'trip-summary'));
