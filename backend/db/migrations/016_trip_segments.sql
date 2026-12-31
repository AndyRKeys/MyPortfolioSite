-- 016_trip_segments.sql
-- Trip segments (#768): a booking (the purchase) holds one or more segments
-- (each leg, night or stop), so a tour or a multi-leg flight is one booking.
--
-- trip_segments takes the booking's times, places and details. A segment's
-- start is a local date, an optional local time and an IANA zone; a NULL time
-- means "that day, no time known". trip_segment_times gives each segment's
-- instants (a date-only time counts as the start of that local day).
--
-- Each flat booking is copied into one segment with the same id as the
-- booking, at position 0, its kind the booking's type. Keeping the id means
-- every notification_sends claim already made for the booking (trip-booking,
-- trip-checkin use the booking id) still matches its segment, so nothing is
-- reminded twice. Review flags on segment fields move to the segment
-- (start_local and end_local become start_date and end_date); a time-assumed
-- flag on a time clears that time instead. Flags on the title, provider,
-- reference and notes stay on the booking. Then the moved columns, and the old
-- end CHECK with them, are dropped from trip_bookings.
--
-- trip_bookings.days holds a tour's day lines, keyed by the day offset from
-- the booking's first segment; type gains 'tour' (the inline CHECK from 011 is
-- named trip_bookings_type_check). trip_mail_log.booking_count is how many
-- bookings an email's latest read saved (NULL for rows read before 016).
--
-- Re-runnable: the copy and the drops run only while trip_bookings still has
-- start_local, so a second run, or a database made by schema.sql, skips them.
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

ALTER TABLE trip_bookings ADD COLUMN IF NOT EXISTS days JSONB;
ALTER TABLE trip_bookings DROP CONSTRAINT IF EXISTS trip_bookings_type_check;
ALTER TABLE trip_bookings ADD CONSTRAINT trip_bookings_type_check
  CHECK (type IN ('flight', 'transport', 'stay', 'car', 'activity', 'tour', 'other'));

CREATE OR REPLACE VIEW trip_segment_times AS
SELECT id AS segment_id,
       booking_id,
       (start_date + COALESCE(start_time, '00:00')) AT TIME ZONE start_tz AS start_at,
       (end_date + COALESCE(end_time, '00:00')) AT TIME ZONE end_tz       AS end_at,
       start_time IS NOT NULL                                             AS start_timed,
       end_time IS NOT NULL                                               AS end_timed
  FROM trip_segments;

ALTER TABLE trip_mail_log ADD COLUMN IF NOT EXISTS booking_count INT;
