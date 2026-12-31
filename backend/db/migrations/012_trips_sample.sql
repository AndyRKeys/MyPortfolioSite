-- 012_trips_sample.sql
-- Dev sample data (#616) covers trips (#731): the Deploy page's Remove deletes
-- trips WHERE is_sample, and their bookings go with them (ON DELETE CASCADE).
-- Only the dev seeding code sets it; no request schema has the field. No
-- backfill. Re-runnable.
ALTER TABLE trips ADD COLUMN IF NOT EXISTS is_sample BOOLEAN NOT NULL DEFAULT false;
