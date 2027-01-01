# Trips as trip → booking → segment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bookings hold ordered segments with optional times, tours carry day lines, and every time-based feature (reminders, zone, timeline, map, mail reader) works per segment, before trips first reach prod.

**Architecture:** Migration 016 adds `trip_segments` under `trip_bookings` (each existing booking becomes one segment with the same id), a `trip_segment_times` view that every time query reads, and `trip_mail_log.booking_count`. The API nests `segments` in each booking and saves the list by replace. The mail reader returns several bookings with their segments; the mail job files them one by one in the email's transaction.

**Tech Stack:** Node/Express (ES modules), PostgreSQL, zod, Vitest + supertest, the real-PostgreSQL suite (`scripts/tests/test-workspace-db.sh`), Puppeteer admin E2E (`test-admin-e2e.js`), Playwright admin CSP spec, vanilla JS front end, Ollama (local).

**Spec:** `docs/superpowers/specs/2026-12-31-trip-segments-design.md` (approved 2026-12-31; read it first, this plan argues from it). Background: `docs/superpowers/specs/2026-12-27-trip-tracking-design.md`.

**One PR** to `dev`, `Refs #768` and `Refs #762` (never `Closes`). Labels `security`, `feature`, `high priority`.

Work in the scratch clone on `feature/issue-768-trip-segments`, never in `~/MyPortfolioSite-dev`. Commands below run from the clone's root unless they `cd backend`. Unit tests: `cd backend && DEPLOY_ENV=dev npx vitest run <files>` (after `npm ci` once). Real-PostgreSQL tests: `bash scripts/tests/test-workspace-db.sh <files relative to backend/>`. Front-end pure tests: `node scripts/tests/test-trips-format.mjs`.

## Global Constraints

- Booking types exactly: `flight`, `transport`, `stay`, `car`, `activity`, `tour`, `other`. Segment kinds exactly: `flight`, `transport`, `stay`, `car`, `activity`, `other`.
- Limits: at most **60** segments per booking, **20** lines per day, **300** characters per line; shift `days` an integer in **−366…366**, not 0.
- A segment's start: `start_date` DATE, `start_time` TIME or NULL, `start_tz` IANA. End: `end_date`, `end_time`, `end_tz` all NULL, or `end_date` + `end_tz` set (`end_time` optional). An untimed side counts as 00:00 local on its date, for ordering, the end check and the zone.
- A stay covers the nights from `start_date` to the night before `end_date`; with no end date, its start night only.
- Day lines live on the booking: `days` = `[{ offset, lines }]`, offset 0 = the booking's first segment's start date.
- Every route keeps its middleware order: limiter, `resolveUser`, `authenticate`, `noStore` on reads; `requireUuid` on ids. Parameterised SQL only.
- Audit details: `{ type }`, plus `{ segments: N }` on create and update, `{ days: N }` on shift. Logs and audits never carry titles, references, places, notes or day lines.
- Pushes carry title, local time and place name only. A date-only segment never pushes; a `stay` inside a `tour` never pushes.
- No Anthropic call on email content. The trips forwarding address is never written anywhere.
- Migration number **016** (take the next free one if another lands first, and rename every mention).
- Docs move with the code in the task that changes the behaviour: `docs/DATABASE.md`, `docs/TESTING.md`, `docs/CHANGELOG.md`, `CLAUDE.md` (trips lines and the table list), `docs/RUNBOOK.md` (Trips section).

## Review Focus

1. **A date-only stay next to timed travel in another zone** (a flight landing 23:30 local on the night before a date-only Tokyo stay starts): the timeline puts each on its own local day, the stay block shows on the right nights, the zone switches on landing, and the stay never pushes. Tests in Task 5 (zone) and Task 9 (grouping).
2. **A segment-list save with a stale or foreign segment id**, or one that removes a segment whose reminder was already claimed: a foreign id is a 400 with nothing changed; a removed segment's claim is left alone and nothing re-sends for the kept ones. Test in Task 4.
3. **Shift dates across a DST change and onto 29 February:** wall-clock times and zones stay, `checkin_opens` moves the same number of days, and the end can never land before the start. Test in Task 3.
4. **A model reply that is half junk:** a `bookings` list where one booking has no valid segment and another has a segment ending before it starts. The bad parts are dropped, the rest kept, and the email is never lost. Test in Task 7.
5. **The migration on a dev database already in use:** flags on old fields, `time-assumed` times, and `notification_sends` claims for those bookings. After 016 nothing re-sends, `schema.sql` re-applied changes nothing, and a fresh database from `schema.sql` alone matches 001…016. Test in Task 1.

---

### Task 1: Migration 016 and schema.sql

**Files:**
- Create: `backend/db/migrations/016_trip_segments.sql`
- Modify: `backend/db/schema.sql` (the trips block)
- Test: `backend/tests/db/tripSegments.migration.db.test.js` (new), `backend/tests/db/schema.db.test.js`, `backend/tests/db/schemaParity.db.test.js` (should pass unchanged), `backend/tests/db/helpers.js` (`resetWorkspace` also clears `trip_segments`)
- Docs: `docs/DATABASE.md` (trip_bookings, trip_segments, the view, booking_count), `CLAUDE.md` table list

**Interfaces:**
- Produces: table `trip_segments` (columns exactly as the spec's table, places as `start_place_name, start_address, start_city, start_country, start_lat, start_lng` and the same for `end_`), `UNIQUE (booking_id, position) DEFERRABLE INITIALLY IMMEDIATE`, index on `booking_id`; `trip_bookings.days JSONB`, `trip_bookings.type` CHECK with `tour`; moved columns dropped; `trip_mail_log.booking_count INT`; view `trip_segment_times (segment_id, booking_id, start_at timestamptz, end_at timestamptz, start_timed bool, end_timed bool)` where `start_at = (start_date + COALESCE(start_time, '00:00')) AT TIME ZONE start_tz`.
- Segment CHECKs: `(end_date IS NULL) = (end_tz IS NULL)`, `end_time IS NULL OR end_date IS NOT NULL`, `kind IN (…)`, `position >= 0`. The real-time end check stays in the insert/update SQL (Task 3), as today.

- [ ] **Step 1: Write the failing migration test** `tripSegments.migration.db.test.js`. Build a database at 015 (apply `schema.sql` from `git show origin/dev:backend/db/schema.sql`, saved as a fixture `tests/db/fixtures/schema-015.sql`), insert flat bookings of every type, then apply 016 twice and assert:
  - each booking has exactly one segment, `segment.id = booking.id`, `position = 0`, `kind = type`, date and time split (`2027-03-15T14:05` → `2027-03-15`, `14:05`), places, `details` unchanged;
  - flags: `{start_local, zone-model}` → segment `{start_date, zone-model}`; `{start_tz,…}`, `{start_place,…}`, `{details.seat,…}` move with their names; `{title, title-subject}` stays on the booking; `{start_local, time-assumed}` → segment `start_time` NULL and no flag; same for `end_local` → `end_time`;
  - a `notification_sends` row (`kind = 'trip-booking'`, `item_id = <booking id>`) still has a matching segment id;
  - `trip_bookings` no longer has `start_local`, `details` or the place columns; `trip_mail_log.booking_count` exists and old rows are NULL;
  - re-applying `schema.sql` afterwards changes no row (compare `trip_segments` and `trip_bookings` dumps before and after).
- [ ] **Step 2: Run it to see it fail.** Run: `bash scripts/tests/test-workspace-db.sh tests/db/tripSegments.migration.db.test.js`. Expected: FAIL (no migration 016).
- [ ] **Step 3: Write `016_trip_segments.sql`** as one re-runnable script. Guard the copy and the drops with `DO $$ … IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'trip_bookings' AND column_name = 'start_local') THEN … END IF $$`, so a second run and a fresh database do nothing. Header comment in the 011–015 style (what, why, the same-id rule, re-runnable).
- [ ] **Step 4: Update `schema.sql`:** `CREATE TABLE IF NOT EXISTS trip_bookings` in its final shape for a new database, then the same guarded copy-and-drop block for a database that has the old columns, then `trip_segments`, the view (`CREATE OR REPLACE VIEW`) and `booking_count`. Add `trip_segments` to `resetWorkspace` in `helpers.js`.
- [ ] **Step 5: Run the migration test, `schema.db.test.js` (add 016 applied twice next to 015) and `schemaParity.db.test.js`.** Expected: PASS. The other trips DB tests fail from here until Task 3: expected.
- [ ] **Step 6: Commit** `feat: add trip segments table (migration 016)`.

### Task 2: Request schemas

**Files:**
- Modify: `backend/middleware/validate.js` (trips block)
- Test: `backend/tests/utils/tripSchemas.test.js`, `backend/tests/middleware/validate.test.js` (the review flag cases)

**Interfaces:**
- Produces, exported from `validate.js`:
  - `BOOKING_TYPES` (seven), `SEGMENT_KINDS` (six), `SegmentDetailsSchemas` (today's `BookingDetailsSchemas` renamed, keyed by kind; `BookingDetailsSchemas` removed);
  - `SegmentSchema`: `{ kind, start_date, start_time?, start_tz, end_date?, end_time?, end_tz?, start_place?, end_place?, details? }`; dates `YYYY-MM-DD`, times `HH:MM`; places gain `city` and `country` (text, max 100); `details` parsed per kind, as `parseDetails` does today;
  - `SegmentUpdateSchema` = `SegmentSchema` + optional `id` (guid);
  - `DaysSchema`: array of `{ offset: int 0…400, lines: string[] (1–20, each trimmed, 1–300) }`, offsets unique, at most 400 entries; nullable;
  - `CreateBookingSchema`: `{ type, title, provider?, reference?, notes?, days?, segments: SegmentSchema[1…60] }`;
  - `UpdateBookingSchema`: booking fields partial, `trip_id?`, `days?`, `segments?: SegmentUpdateSchema[1…60]`, `clear_flags?`; ids in `segments` unique;
  - `ShiftBookingSchema`: `{ days: int, −366…366, ≠ 0 }`;
  - `BOOKING_REVIEW_FIELDS` (`title`, `provider`, `reference`, `notes`, `days`), `SEGMENT_REVIEW_FIELDS` (`start_date`, `start_time`, `start_tz`, `end_date`, `end_time`, `end_tz`, `start_place`, `end_place`, `details.<every key>`), `flagFitsKind(field, kind)` (replaces `flagFitsType`), `BookingReviewFlagsSchema`, `SegmentReviewFlagsSchema` (both today's `ReviewFlagsSchema` over their field set);
  - `clear_flags` items: a booking field, `<segment uuid>:<segment field>`, or `*`.

- [ ] **Step 1: Write the failing tests** in `tripSchemas.test.js`:
  - a create with no `segments`, with `[]`, or with 61 is refused; with 1 and 60 passes;
  - `type: 'tour'` passes for a booking and is refused as a segment `kind`;
  - `end_time` without `end_date` refused; `end_date` without `end_tz` refused; `start_time: '24:00'` refused; a date-only segment passes;
  - `details.seat` kept on a `flight` segment, stripped on a `stay`;
  - `days`: 21 lines, a 301-character line, a duplicate offset and an empty line list are refused;
  - `ShiftBookingSchema`: 0, 367 and 1.5 refused, −366 passes;
  - `clear_flags: ['title', '<uuid>:start_date', '*']` passes; `'<uuid>:title'` and `'start_date'` alone are refused.
- [ ] **Step 2: Run** `cd backend && DEPLOY_ENV=dev npx vitest run tests/utils/tripSchemas.test.js tests/middleware/validate.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement the schemas** in `validate.js`; the per-kind details parse and the issue paths become `segments.<i>.details.<key>`.
- [ ] **Step 4: Run the same command.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: add trip segment request schemas`.

### Task 3: Queries (`utils/trips.js`)

**Files:**
- Modify: `backend/utils/trips.js`
- Create: `backend/utils/tripSegments.js` (pure helpers, no DB)
- Test: `backend/tests/db/trips.db.test.js`, `backend/tests/utils/tripSegments.test.js` (new)

**Interfaces:**
- Consumes: Task 1 tables and view; Task 2 schemas.
- Produces, in `trips.js`:
  - `getBooking(id, db)`, `getTrip(id, db)`, `listDrafts(db)`: each booking row = `{ id, trip_id, trip_name, type, status, title, provider, reference, notes, days, review_flags, source, source_message_id, created_at, updated_at, start_date, start_utc, end_utc, segments }`, where `start_date` / `start_utc` are the first segment's and `end_utc` the latest end. Each segment = `{ id, booking_id, position, kind, start_date, start_time, start_tz, end_date, end_time, end_tz, start_utc, end_utc, start_place_name, start_address, start_city, start_country, start_lat, start_lng, end_place_name, …, details, review_flags }`, dates as `'YYYY-MM-DD'` and times as `'HH:MI'` text (`to_char`). Bookings in order of `start_utc`, then created, then id. Segments in position order.
  - `insertBooking(client, tripId, body, { status, source, sourceMessageId, reviewFlags = { booking: [], segments: [] } })` → id; inserts the booking, then each segment with `position` = its index; refuses with `TripRequestError(400, END_BEFORE_START)` if any segment ends before it starts.
  - `lockBooking(client, id)` → booking columns + `segments` (locked `FOR UPDATE`), or null.
  - `updateBooking(client, id, c)`: booking columns only (`trip_id, type, title, provider, reference, notes, days, review_flags`).
  - `replaceSegments(client, bookingId, items, stored)`: items with an `id` must be in `stored` (else `TripRequestError(400, 'Segment not found on this booking')`); updates those, inserts the rest, deletes stored ones not listed, sets positions by list order (`SET CONSTRAINTS … DEFERRED` for the swap). Returns `{ inserted, updated, deleted }`.
  - `shiftBooking(client, id, days)` → `true`, or `false` when there's no such booking: moves `start_date`, `end_date` and a valid `details.checkin_opens` of every segment by `days`; removes `date-check` flags from every segment.
  - `matchTrip(db, startDate)`: the date is the first segment's `start_date` (the old signature's `startTz` goes).
  - `flagsAfterEdit` keeps working for booking fields; `segmentFlagsAfterEdit(flags, before, after, clearFields)` for one segment.
- Produces, in `tripSegments.js`: `nightsCovered(segment)` → `['YYYY-MM-DD', …]`; `bookingDayNumber(booking, date)` → 1-based or null; `segmentTitle(booking, segment)` → the booking title when it has one segment, else `` `${title} · ${label}` `` cut to 120 characters, where `label` is `LHR → AUH` for a flight with both airports, else the start place name, else `part N` (position + 1).

- [ ] **Step 1: Write the failing tests.** `tripSegments.test.js`: `nightsCovered` for Mon→Wed (`[Mon, Tue]`), no end (`[start]`), same-day end (`[]`); `bookingDayNumber` on day 1, day 6, before and after; `segmentTitle` for one segment, two flights, a stay with a place, an unnamed segment, and a long title. `trips.db.test.js` (rewrite the booking cases for segments):
  - insert a three-segment booking, read it back through `getTrip`: order, positions, untimed `start_time` null, `start_utc` of an untimed side at local 00:00;
  - a segment ending before it starts in real time (LHR 22:00 Europe/London → 21:00 America/New_York on the same date passes; on the day before, it's refused);
  - `replaceSegments`: reorder two (positions swap without a unique error), update one by id, delete one, insert one; a foreign id refused with nothing changed (Review Focus 2);
  - `shiftBooking` by +1 across the last Sunday of March and by +1 from 2028-02-28 to 29 February: times and zones unchanged, `checkin_opens` moved, `date-check` flags gone, other flags kept (Review Focus 3);
  - `matchTrip` by first segment date; deleting a booking deletes its segments.
- [ ] **Step 2: Run** `bash scripts/tests/test-workspace-db.sh tests/db/trips.db.test.js` and `cd backend && DEPLOY_ENV=dev npx vitest run tests/utils/tripSegments.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** in `trips.js` and `tripSegments.js`. Read times from `trip_segment_times`; one `SELECT_SEGMENTS` reused by all three reads (`json_agg` per booking or a second query keyed by booking ids: builder's choice).
- [ ] **Step 4: Run both commands.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: read and write trip segments`.

### Task 4: Routes

**Files:**
- Modify: `backend/routes/trips.js`, `backend/routes/tripsMail.js` (the log list returns `booking_count`)
- Test: `backend/tests/routes/trips.test.js`, `backend/tests/routes/tripsMail.test.js`, `backend/tests/db/trips.db.test.js` (end-to-end route cases)

**Interfaces:**
- Consumes: Task 2 schemas, Task 3 queries.
- Produces: `POST /api/trips/:id/bookings` (body `CreateBookingSchema`); `PATCH /api/trips/bookings/:bookingId` (`UpdateBookingSchema`; `segments` replaces the list; flags cleared per segment by field change or `clear_flags`); `POST /api/trips/bookings/:bookingId/shift` (`ShiftBookingSchema` → 200 with the booking, 404 when missing); accept clears the booking's and every segment's flags. Log lines `[trips] created|updated — trip=… booking=… type=… segments=N`, `[trips] shifted — booking=… days=N`.

- [ ] **Step 1: Write the failing tests.** `trips.test.js` (mocked DB, as now): shift 401 without login, 400 on `days: 0`, limiter before auth; audit details `{ type, segments: 2 }` and `{ days: 3 }`. `trips.db.test.js` route cases: create with two segments → 201 with `segments.length === 2`; PATCH with a foreign segment id → 400 and the booking unchanged; PATCH removing a segment that has a `notification_sends` claim → 200, the claim row left alone, the kept segment's claim still matching (Review Focus 2); PATCH that edits `segments[0].start_date` clears only that segment's `start_date` flags; `clear_flags: ['<id>:start_tz']` clears one; accept clears all; shift → 200. `tripsMail.test.js`: the log row carries `booking_count`.
- [ ] **Step 2: Run** `cd backend && DEPLOY_ENV=dev npx vitest run tests/routes/trips.test.js tests/routes/tripsMail.test.js` and `bash scripts/tests/test-workspace-db.sh tests/db/trips.db.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** the routes on Task 3's functions, keeping `clientError`/`fail` as they are.
- [ ] **Step 4: Run both commands.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: trip segment routes and shift dates`.

### Task 5: Reminders, summary and the zone you're in

**Files:**
- Modify: `backend/utils/tripReminders.js`, `backend/utils/tripZone.js`
- Test: `backend/tests/utils/tripReminders.test.js`, `backend/tests/db/tripReminders.db.test.js`, `backend/tests/utils/tripZone.test.js`, `backend/tests/db/tripZone.db.test.js`, `backend/tests/db/reminders.db.test.js` (should pass unchanged)
- Docs: `docs/TESTING.md` trip tests block

**Interfaces:**
- Consumes: `trip_segment_times`, `segmentTitle`, `nightsCovered`, `bookingDayNumber` (Task 3).
- Produces: `dueSegments(db, now, { flightLead, otherLead })` and `dueCheckins(db, now, { checkinLead })` return rows `{ id (segment), trip_id, kind, title (segmentTitle), start_place_name, start_date, start_time, start_tz, details, for_date }`; `buildTripMessage(kind, row, opts)` takes that row (`start_local` built as `${start_date}T${start_time}`); `tripsSummaryLine(db, now, zone)` adds date-only items and tour-day items; `tourDayItem({ day, town, hotel, planned })` → `'Day 6 · Riverton · Hotel Example · 3 planned'` (parts left out when null or 0). `findZone` reads segments.
- Rules: `trip-booking` only for segments with `start_time` set, of a confirmed booking on a trip, not (`kind = 'stay'` and booking `type = 'tour'`); `item_id` = segment id. `trip-checkin` only for timed `flight` segments. Summary: timed segments starting in `[now, now + 24 h)`; date-only segments whose `start_date` is today in their zone (`'Hotel X check-in'`, no time); a tour's own stays left out of both; one tour-day item per tour booking covering today (town = the covering stay's `start_city`, else its place name; hotel = its place name when `start_city` is set and differs; planned = that day's line count).

- [ ] **Step 1: Write the failing tests.** Unit: `tourDayItem` with all parts, no hotel, nothing planned; `buildTripMessage` for a second flight segment ('Flight to Lisbon · LIS → LGW'). DB (`tripReminders.db.test.js`):
  - a timed flight segment reminds once at its lead (claim on the segment id); a date-only stay never reminds;
  - a timed stay inside a `tour` never reminds; a timed `activity` inside the tour does (the joining meeting);
  - two flight segments of one booking each get a check-in push;
  - summary on a tour day: one tour-day item, no "check-in" item for the tour's stay, a separately booked hotel the same night still listed;
  - a changeover day: the item names the stay starting that night.
  DB (`tripZone.db.test.js`): a flight segment landing 23:30 Asia/Tokyo then a date-only stay in Asia/Tokyo the next day: zone is Tokyo after landing and stays Tokyo; a tour crossing a zone line on day 4 switches at 00:00 local of day 4 (Review Focus 1).
- [ ] **Step 2: Run** `cd backend && DEPLOY_ENV=dev npx vitest run tests/utils/tripReminders.test.js tests/utils/tripZone.test.js` and `bash scripts/tests/test-workspace-db.sh tests/db/tripReminders.db.test.js tests/db/tripZone.db.test.js tests/db/reminders.db.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** the query and message changes; log lines keep their shape.
- [ ] **Step 4: Run both commands.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: per-segment trip reminders and tour days in the summary`.

### Task 6: Reader shape, markup grouping and templates

**Files:**
- Modify: `backend/utils/tripMailExtract.js`, `backend/utils/tripMailTemplates.js`
- Test: `backend/tests/utils/tripMailExtract.test.js`, `backend/tests/utils/tripMailExtractRound7.test.js`, `backend/tests/utils/tripMailTemplates.test.js`, new made-up fixtures in `backend/tests/fixtures/trip-mail/` (never copied from a real email)

**Interfaces:**
- Produces: `extractBookings({ subject, html, text, receivedAt }, { ollama })` → `{ method, bookings: [{ booking, flags: { booking: [], segments: [[]] } }], marker }`, each `booking` a `CreateBookingSchema` output (Task 2); `extractBooking` removed. `noneBooking(subject, receivedAt)` returns a one-segment `other` booking. Methods unchanged: `schema`, `template:aurigny`, `template:booking`, `template:tour`, `model`, `none`.
- Rules (spec → The mail reader): markup grouped by `reservationNumber` (one booking per number, segments in time order; no number → its own booking; type = the shared reservation type, else `other`); Aurigny → one booking, every leg; Booking.com → one stay, no assumed check-in time; tour fallback → a `tour` booking with one date-only `stay` segment; `assumeTimes` and the `time-assumed` output removed (keep `time-assumed` in `REVIEW_REASONS` with a comment: old rows only); `manyNote` and the "(1 of N)" note removed. Marker gains `bookings=N segments=N`.

- [ ] **Step 1: Write the failing tests** (rewrite the shape assertions throughout):
  - markup with two `FlightReservation`s under one number → one flight booking, two segments in time order;
  - a `LodgingReservation` and a `RentalCarReservation` under two numbers → two bookings;
  - an Aurigny return → one booking with two segments;
  - a Booking.com stay without a printed check-in time → `start_time` null and no `time-assumed` flag;
  - the tour fallback → `type: 'tour'`, one `stay` segment, both times null;
  - the plain draft → one `other` segment; the marker ends with `bookings=1 segments=1`;
  - every log line still carries no subject, reference, place or code (the existing log assertions, kept).
- [ ] **Step 2: Run** `cd backend && DEPLOY_ENV=dev npx vitest run tests/utils/tripMailExtract.test.js tests/utils/tripMailExtractRound7.test.js tests/utils/tripMailTemplates.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.** The per-booking repair, zones, airports, dates and titles now run per segment; booking-level fields (title, provider, reference) are read once per booking.
- [ ] **Step 4: Run the same command.** Expected: PASS (the model cases may still use the old prompt until Task 7; mark them `.todo` only if they can't pass with the new shape yet, and Task 7 removes every `.todo`).
- [ ] **Step 5: Commit** `feat: trip mail reader returns bookings with segments`.

### Task 7: The model asks for a list of bookings

**Files:**
- Modify: `backend/utils/tripMailExtract.js` (`INSTRUCTIONS`, `fromModelOutput`, `fromValue`), `backend/scripts/tests/trip-model-smoke.js`
- Test: `backend/tests/utils/tripMailExtract.test.js`, `backend/tests/scripts/trip-model-smoke.test.js`

**Interfaces:**
- Consumes: Task 6's `extractBookings` shape.
- Produces: the prompt asks for `{ "bookings": [ { "type", "title", "provider", "reference", "notes", "segments": [ { "kind", "start_local", "end_local", "start_place", "end_place", "details" } ] } ] }` (the model still writes `start_local` as date or date-time; the code splits it into date and optional time). Also read: one booking object without `bookings`, and today's flat booking (as one segment). An invalid segment is dropped (`segment_dropped=N` on the marker); a booking with no valid segment is dropped; no valid booking → the tour fallback, then the plain draft, as now.

- [ ] **Step 1: Write the failing tests** with canned model replies:
  - a hotel and a car under two references → two bookings;
  - a list where booking 1 has no valid segment and booking 2 has one good segment and one ending before it starts → one booking, one segment, `segment_dropped=1` (Review Focus 4);
  - a single booking object, and today's flat shape → one booking, one segment;
  - a date-only `start_local` → `start_time` null, no flag;
  - the hostile reply cases already in the file still give no booking content from instructions in the email.
  `trip-model-smoke.test.js`: the smoke check reads the first booking's first segment.
- [ ] **Step 2: Run** `cd backend && DEPLOY_ENV=dev npx vitest run tests/utils/tripMailExtract.test.js tests/scripts/trip-model-smoke.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** the prompt and the list reader; remove every `.todo` left by Task 6.
- [ ] **Step 4: Run the same command, then the whole unit suite** `cd backend && DEPLOY_ENV=dev npx vitest run`. Expected: PASS except the mail job tests (Task 8).
- [ ] **Step 5: Commit** `feat: ask the local model for bookings with segments`.

### Task 8: Filing several bookings per email

**Files:**
- Modify: `backend/utils/tripMailJob.js`
- Test: `backend/tests/utils/tripMailJob.test.js`, `backend/tests/db/tripMail.db.test.js`, `backend/tests/db/tripsMail.db.test.js`
- Docs: `docs/RUNBOOK.md` Trips section (the file line, `booking_count`), `docs/TESTING.md`

**Interfaces:**
- Consumes: `extractBookings` (Tasks 6–7), `insertBooking`, `matchTrip` (Task 3).
- Produces: `fileMessage` returns `{ outcome, logId, saved: [{ id, tripId, booking }], counts: { saved, duplicate, refused } }`. Rules (spec → Filing): duplicate per booking (same non-null reference and same first-segment `start_date`; the already-imported check stays per message); one savepoint per insert; every booking refused → the plain draft (`unreadable`, `insert-refused`); outcome `imported` / `duplicate` / `unreadable`; `booking_id` = first saved, `booking_count` = saved count, also on a re-read. Push: none when nothing saved; one saved → `'Booking to check'` / `'<title>, <day>'`; N saved → `'N bookings to check'` / `'<first title>, <day>'`, tap URL the first saved booking's trip (or the trips list). Log `[trips/mail] filed — saved=N duplicate=N refused=N`.

- [ ] **Step 1: Write the failing tests.** `tripMail.db.test.js` (test mail source): an email with a hotel already imported and a new car → the car saved, outcome `imported`, `booking_count = 1`, push '1'; every booking a duplicate → `duplicate`, no push; one refused and one saved → `saved=1 refused=1`; all refused → the plain draft, `unreadable`; a re-read → `booking_count` set again on the same row; a two-booking email → one push "2 bookings to check". `tripMailJob.test.js`: the push text, the log line, no content in either.
- [ ] **Step 2: Run** `cd backend && DEPLOY_ENV=dev npx vitest run tests/utils/tripMailJob.test.js` and `bash scripts/tests/test-workspace-db.sh tests/db/tripMail.db.test.js tests/db/tripsMail.db.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** the loop in `fileMessage` and the push in `checkMessage`.
- [ ] **Step 4: Run both commands, then the whole real-PostgreSQL suite** `bash scripts/tests/test-workspace-db.sh`. Expected: PASS except `devSeed.db.test.js` (Task 11).
- [ ] **Step 5: Commit** `feat: file every booking a trip email holds`.

### Task 9: Timeline and map

**Files:**
- Modify: `resources/js/admin/trips/timeline.js`, `resources/js/admin/trips/format.js`, `resources/js/admin/trips/map.js`, `resources/css/styles.css` (own trips section only)
- Create: `resources/js/admin/trips/days.js` (pure, no DOM)
- Test: `scripts/tests/test-trips-format.mjs`

**Interfaces:**
- Consumes: the booking rows of Task 3 (with `segments`).
- Produces, in `days.js`: `nightsCovered(segment)` and `bookingDayNumber(booking, date)` (same rules as the backend helpers); `buildDays(bookings)` → `[{ date, label, stays: [{ booking, segment, tourDay: { day, of } | null, lines }], tourLines: [{ booking, day, lines }], allDay: [{ booking, segment }], timed: [{ booking, segment }] }]` in date order. A tour's day lines go on its stay block when one covers that night, else in `tourLines`. `timed` keeps real-time order, and a date heading repeats when the order goes back a local day (the existing west-past-midnight rule). In `timeline.js`: `buildTimeline(bookings, rowFor)` renders those blocks: stay blocks first, then "All day" rows, then timed rows. Every text through `textContent`. `map.js`: a marker per segment place, coloured by kind.

- [ ] **Step 1: Write the failing tests** in `test-trips-format.mjs`:
  - a three-night tour stay with lines on offsets 4 and 5 → blocks on its three nights, lines on the right days, "day 5 of 13";
  - a tour day with no stay night (overnight train) → its lines in `tourLines`;
  - a separately booked hotel on the same night → two stay blocks, neither flagged;
  - a date-only car pickup → `allDay`;
  - Review Focus 1: a flight landing 23:30 Asia/Tokyo, then a date-only Tokyo stay starting the next day → the flight on its landing day's list, the stay block from the next day;
  - flying west past midnight still repeats the heading.
- [ ] **Step 2: Run** `node scripts/tests/test-trips-format.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** `days.js`, then the rendering and map changes.
- [ ] **Step 4: Run the same command.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: show trip days with stays, day lines and segments`.

### Task 10: Booking editor, shift dates, lists

**Files:**
- Modify: `resources/js/admin/trips/booking-editor.js` (booking fields, the segment list, days section, save), `resources/js/admin/trips/trip.js`, `resources/js/admin/trips/list.js` (drafts use `start_date`), `resources/js/admin/trips/mail-log.js` (`booking_count`), `resources/js/admin/trips/format.js` (flag helpers by segment), `resources/css/styles.css`
- Create: `resources/js/admin/trips/segment-editor.js` (one segment card: kind, dates, optional times, zones, places, details; the place and details builders move here from `booking-editor.js`)
- Test: `scripts/tests/test-trips-format.mjs` (pure helpers), the admin E2E (Task 12)

**Interfaces:**
- Consumes: Task 4 API, Task 9 `bookingDayNumber`.
- Produces: `buildSegmentCard(segment, { kind, flags, onLooksRight, onRemove, onMove })` → `{ element, read() }` where `read()` returns a `SegmentUpdateSchema` body (with `id` when the segment exists); `buildBookingEditor(booking, opts)` keeps its signature. Save sends the whole list. "Shift dates…" on an existing booking: a day count with a preview of the new first and last dates, `POST …/shift`. The Days section lists day 1 to the last segment's end date, one textarea per day (one line per item); shown for `tour` bookings and any booking with `days`. Help text under an empty time box: "No time: no reminder". Flags marked on the card they belong to; the badge counts all.
- Pure helpers in `format.js`, tested: `flagsForSegment(booking, segmentId)`, `flagCount(booking)`, `shiftPreview(booking, days)` → `{ first, last }`.

- [ ] **Step 1: Write the failing tests** for the three pure helpers in `test-trips-format.mjs` (a shift across a month end, flags split between booking and two segments).
- [ ] **Step 2: Run** `node scripts/tests/test-trips-format.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** the helpers, `segment-editor.js`, the editor and page changes, with buttons in the existing variants (`.btn-small`, `.btn-danger`).
- [ ] **Step 4: Run** `node scripts/tests/test-trips-format.mjs`, then `node --check` on every changed module. Expected: PASS, no syntax errors.
- [ ] **Step 5: Commit** `feat: edit trip segments, day lines and shift dates`.

### Task 11: Dev sample data

**Files:**
- Modify: `backend/scripts/seed-data.js` (trip samples), `backend/utils/devSeed.js` (`sampleBookingBodies`, `saveSampleTrip`), `resources/js/admin/sample-data.js` (counts if wording changes)
- Test: `backend/tests/scripts/seed-data.test.js`, `backend/tests/db/devSeed.db.test.js`

**Interfaces:**
- Consumes: `CreateBookingSchema`, `insertBooking` (Tasks 2–3).
- Produces: `sampleBookingBodies(sample, tripStart)` → `CreateBookingSchema` bodies with `segments` (each sample booking lists its segments with `day`, optional `time`, zone, place). New samples on the future sample trip: a return flight (one booking, two flight segments with numbers, seats, check-in) and a short `tour` (a timed joining meeting `activity`, three `stay` segments with city and hotel, day lines on several days, one internal timed `flight`, one date-only `transport` transfer). The existing emailed draft keeps its flags, now in `{ booking, segments }` form.

- [ ] **Step 1: Write the failing tests.** `seed-data.test.js`: every sample booking passes `CreateBookingSchema` with nothing stripped; the tour's stays cover consecutive nights; its day-line offsets fall inside the booking; the dev safety rule still holds for every **segment** (no trip covers today or tomorrow; every timed segment start and check-in past or over 30 days ahead). `devSeed.db.test.js`: samples added once with all segments, removed with their trip.
- [ ] **Step 2: Run** `cd backend && DEPLOY_ENV=dev npx vitest run tests/scripts/seed-data.test.js` and `bash scripts/tests/test-workspace-db.sh tests/db/devSeed.db.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** the samples and the body builder.
- [ ] **Step 4: Run both commands, then both whole suites** (`cd backend && DEPLOY_ENV=dev npx vitest run`, `bash scripts/tests/test-workspace-db.sh`). Expected: PASS.
- [ ] **Step 5: Commit** `feat: sample return flight and tour for trips`.

### Task 12: Admin E2E, smoke test, docs, PR

**Files:**
- Modify: `backend/scripts/tests/test-admin-e2e.js` (I20), `backend/tests/e2e/admin-csp.spec.js` (any booking it creates), `docs/TESTING.md` (I20 text, counts), `docs/CHANGELOG.md`, `CLAUDE.md` (Trips lines: segments, `days.js`, `segment-editor.js`, the shift route), `README.md` if it lists trips files
- Create: `scripts/tests/Test-PR<number>.ps1` once the PR number is known

**Interfaces:**
- Consumes: everything above.

- [ ] **Step 1: Update I20** so it: creates a booking with two segments; edits it (adds a third, moves it up, deletes one) and reads the result back through the API; shifts it by +2 days and checks both dates; adds day lines to a sample-style `tour` it creates and sees them on the timeline under the right date; accepts a two-segment emailed draft (dev test mail source) and sees both segments confirmed. All E2E bookings stay on "E2E trip …" trips. Update `admin-csp.spec.js`'s booking body to the new shape.
- [ ] **Step 2: Check syntax** `node --check backend/scripts/tests/test-admin-e2e.js` and `cd backend && npx playwright test --list tests/e2e/admin-csp.spec.js`. Expected: no errors, the spec listed. (The full E2E runs on the owner's dev deploy.)
- [ ] **Step 3: Write the docs** listed above, each describing behaviour, not implementation. `docs/RUNBOOK.md` gains the check query for the migration: `SELECT (SELECT count(*) FROM trip_bookings) AS bookings, (SELECT count(*) FROM trip_segments) AS segments;` (after 016 on dev: segments ≥ bookings, and equal before any new multi-segment booking).
- [ ] **Step 4: Run both whole suites and the front-end tests one last time.** Expected: PASS.
- [ ] **Step 5: Commit** `test: trip segments in the admin E2E; docs`, push, open the PR to `dev` with the template filled in (test plan with exact commands for the dev server, including the migration check query and a multi-segment email through the test mail source), `Refs #768`, `Refs #762`. Switch #768 to `awaiting review`. Write `Test-PR<number>.ps1` (create, edit, shift, delete a multi-segment booking on dev through the API; check `booking_count` on the mail log) and commit it to the same branch. Give the owner a squash message.
