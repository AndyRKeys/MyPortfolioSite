-- 013_trips_mail_reread.sql
-- Read again for forwarded trip emails (#731, #763 pulled into #764).
--
-- Read again turns a trip_mail_log row into `requeued`; the next mail check
-- reads that email once more and adds a new draft beside any it already made,
-- so one email may now be the source of several bookings:
--   - trip_bookings.source_message_id loses its UNIQUE (made inline by
--     migration 011, so PostgreSQL named it trip_bookings_source_message_id_key)
--     and gets a plain index for the "already imported" lookup instead;
--   - trip_mail_log.outcome's CHECK (inline in 011: trip_mail_log_outcome_check)
--     is dropped and re-added with `requeued`. Existing rows all pass it.
-- trip_mail_log.message_id stays UNIQUE: one row per email, updated in place.
-- Re-runnable.
ALTER TABLE trip_bookings DROP CONSTRAINT IF EXISTS trip_bookings_source_message_id_key;
CREATE INDEX IF NOT EXISTS trip_bookings_source_message_id ON trip_bookings (source_message_id);

ALTER TABLE trip_mail_log DROP CONSTRAINT IF EXISTS trip_mail_log_outcome_check;
ALTER TABLE trip_mail_log ADD CONSTRAINT trip_mail_log_outcome_check
  CHECK (outcome IN ('imported', 'rejected', 'unreadable', 'duplicate', 'requeued'));
