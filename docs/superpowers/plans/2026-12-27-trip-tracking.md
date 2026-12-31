# Trip tracking, reminders and email forwarding Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An admin Trips area (trips, hand-entered bookings on a local-time timeline with a map), push reminders for them, clock-time pushes that follow the zone the owner is in, and booking emails forwarded to the trips forwarding address turned into drafts.

**Architecture:** New tables `trips`, `trip_bookings`, `trip_mail_log` (migration 011); one Express router at `/api/trips`; two admin pages on the Workspace page pattern. Reminders extend the #549 part 3 system (`notification_sends`, the every-minute tick, `pushSettings.js`). The mail check is a node-cron job reading the site mailbox's `Trips` folder through Microsoft Graph.

**Tech Stack:** Node/Express (ES modules), PostgreSQL, zod, node-cron, web-push, Vitest + supertest, Puppeteer admin E2E, vanilla JS + vendored Leaflet 1.9.4, Ollama (local).

**Spec:** `docs/superpowers/specs/2026-12-27-trip-tracking-design.md` (read it first; this plan argues from it).

**Two PRs, in order:**
- **PR A (Tasks 1–8):** trips, hand entry, map, every reminder, the zone change. Ships on its own. `Refs #731`.
- **PR B (Tasks 9–12):** the mail check. **Gate:** do not start Task 10 until the owner has pasted the `Authentication-Results` header of a real forward that arrived in the `Trips` folder. The first forward bounced (2026-12-27). If the Namecheap hop can't pass the check, the spec's plus-address fallback applies (only the RUNBOOK steps change). `Refs #731`.

Work in a scratch clone, never in `~/MyPortfolioSite-dev` (the live dev site's folder). Run Vitest in the backend container with `DEPLOY_ENV=dev`, and rebuild the image after editing `backend/` (`npm test` runs the baked-in code).

## Global Constraints

- Every route: `rateLimit(rateLimiterOptions({ windowMs: TRIPS_RATE_WINDOW_MS, limit: TRIPS_RATE_LIMIT, keyType: 'trips' }))` **first**, then `resolveUser`, `authenticate`, `noStore` on reads (the CodeQL limiter order, as `routes/workspace/tasks.js`).
- Parameterised SQL only; fully literal statements; ids checked with `requireUuid()`.
- Audit (`logAudit`) every write with ids and the booking `type` only, **never** titles, references, addresses, notes or email content.
- Log prefixes: `[trips]`, `[trips/mail]`, `[trip-reminders]`, `[trip-zone]`. Never log titles, references, addresses, subjects, bodies or unmasked senders.
- Trip data never in `/api/search`, never on a public page, never cached by the service worker (`/api/trips` must stay `network-only` in `resources/js/sw-rules.js`; it is, because `trips` isn't in `PUBLIC_API_ROOTS`; don't add it).
- Booking types exactly: `flight`, `transport`, `stay`, `car`, `activity`, `other`. Status exactly `confirmed` | `draft`. Source exactly `manual` | `email`.
- Push payloads carry title, local time and place name only; never reference, address or notes. Tap URL `/admin/trip.html?id=<tripId>` (or `/admin/trips.html` for unfiled drafts).
- No Anthropic call anywhere on email content.
- The trips forwarding address is never written in the repo, issues or PRs. Code doesn't need it.
- New notification kinds exactly: `trip-booking`, `trip-checkin`, `trip-upcoming`, `trip-mail`, `trip-summary`.
- Push settings fields and keys exactly: `tripBookings`/`push_trip_bookings`, `tripCheckin`/`push_trip_checkin`, `tripUpcoming`/`push_trip_upcoming`, `tripMail`/`push_trip_mail`, `tripSummary`/`push_trip_summary` (booleans: on on prod, off on dev); `tripFlightLeadMin`/`push_trip_flight_lead_min` = 180, `tripOtherLeadMin`/`push_trip_other_lead_min` = 60, `tripCheckinLeadMin`/`push_trip_checkin_lead_min` = 1440 (minutes, 5–10080), `tripUpcomingDays`/`push_trip_upcoming_days` = 3 (days, 1–30).
- Mail check: every 5 minutes, reads messages received in the last 30 days, never moves or changes mail; `trip_mail_log` kept 90 days.
- Docs move with the code (README tables, `docs/DATABASE.md`, `docs/SECURITY.md`, `docs/TESTING.md`, `docs/RUNBOOK.md` new §16, `CLAUDE.md` key routes / tables / admin pages, `docs/CHANGELOG.md`).

## Review Focus

1. **A booking that crosses zones or a DST change** (LHR 22:00 Europe/London → JFK 01:10 America/New_York next day; a stay over the last Sunday of March): the timeline orders by real time, shows each local time with its own day heading, and the reminder fires at the right real moment. Test in Task 3 (ordering SQL) and Task 7 (lead time across DST).
2. **A booking edited or deleted after its reminder was claimed, or moved earlier to inside the lead window:** no reminder for a deleted or draft booking; a booking moved to a new day gets one fresh reminder; moving it to now−1 min sends nothing (never after start). Test in Task 7.
3. **Hostile or malformed text** in titles and notes (`<img onerror>`), and later in email and model output: shown as text everywhere (timeline, map popups, pushes), never markup; model output that isn't the booking shape is dropped. Tests in Task 4 (E2E) and Task 11.
4. **The owner abroad with a trip over midnight in a far zone** (summary 07:30, trip in Asia/Tokyo): the summary comes at 07:30 Tokyo, once per Tokyo date, and task reminders follow; outside any trip, UK as before, with every existing reminders test still passing. Test in Task 5.
5. **Dev and prod both reading the mailbox, and a reset dev database:** each imports a message once, a re-read after reset doesn't duplicate, a message already rejected isn't re-checked every 5 minutes. Test in Task 12.

---

## PR A — trips, hand entry, reminders

### Task 1: Tables (migration 011)

**Files:**
- Create: `backend/db/migrations/011_trips.sql`
- Modify: `backend/db/schema.sql` (same SQL, after the push tables)
- Test: `backend/tests/db/trips.db.test.js` (new), `backend/tests/db/schemaParity.db.test.js` (should pass unchanged)

**Interfaces:**
- Produces: tables `trips`, `trip_bookings`, `trip_mail_log`; `notification_sends.kind` accepts the five trip kinds.

- [ ] **Step 1: Write the failing DB test** `trips.db.test.js` using `tests/db/helpers.js`:
  - inserting a trip with `end_date < start_date` fails (CHECK);
  - a booking with `type = 'boat'`, `status = 'pending'` or `source = 'fax'` fails;
  - two bookings with the same non-null `source_message_id` fail; two with null succeed;
  - deleting a trip deletes its bookings (`ON DELETE CASCADE`);
  - deleting a booking sets `trip_mail_log.booking_id` to null;
  - `INSERT INTO notification_sends (kind, for_date, state) VALUES ('trip-booking', CURRENT_DATE, 'queued')` succeeds for each of the five trip kinds, and `'trip-other'` fails;
  - `SELECT (start_local AT TIME ZONE start_tz)` for `'2027-03-28 01:30'`/`'Europe/London'` returns `2027-03-28T01:30:00Z` (pins the SQL conversion the later tasks use).
- [ ] **Step 2: Run it** — `docker compose exec -e DEPLOY_ENV=dev backend npx vitest run tests/db/trips.db.test.js` — Expected: FAIL, relation "trips" does not exist.
- [ ] **Step 3: Write `011_trips.sql`** (idempotent: `IF NOT EXISTS`, constraint drop/add guarded):
  - `trips`: `id UUID PK DEFAULT gen_random_uuid()`, `name TEXT NOT NULL`, `start_date DATE NOT NULL`, `end_date DATE NOT NULL`, `note TEXT`, `created_at`/`updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`, `CHECK (end_date >= start_date)`.
  - `trip_bookings`: `id UUID PK`, `trip_id UUID REFERENCES trips(id) ON DELETE CASCADE` (nullable), `type`, `status` (default `'confirmed'`), `title TEXT NOT NULL`, `provider`, `reference`, `start_local TIMESTAMP NOT NULL`, `start_tz TEXT NOT NULL`, `end_local TIMESTAMP`, `end_tz TEXT`, `start_place_name`, `start_address`, `start_lat DOUBLE PRECISION`, `start_lng DOUBLE PRECISION`, the same four `end_*`, `notes TEXT`, `details JSONB NOT NULL DEFAULT '{}'`, `source TEXT NOT NULL DEFAULT 'manual'`, `source_message_id TEXT UNIQUE`, timestamps; CHECKs on type/status/source; `CHECK ((end_local IS NULL) = (end_tz IS NULL))`; indexes on `(trip_id)` and `(status)`.
  - `trip_mail_log`: `id UUID PK`, `message_id TEXT NOT NULL UNIQUE`, `received_at TIMESTAMPTZ`, `outcome TEXT NOT NULL CHECK (outcome IN ('imported','rejected','unreadable','duplicate'))`, `reason TEXT`, `sender_masked TEXT`, `booking_id UUID REFERENCES trip_bookings(id) ON DELETE SET NULL`, `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`; index on `created_at`.
  - Widen `notification_sends`: `ALTER TABLE notification_sends DROP CONSTRAINT IF EXISTS notification_sends_kind_check;` then `ADD CONSTRAINT notification_sends_kind_check CHECK (kind IN (` the four existing kinds plus the five trip kinds `))`. Check the existing constraint's real name in a psql shell first (`\d notification_sends`); use that name.
- [ ] **Step 4: Copy the same SQL into `schema.sql`; run the DB tests** — `npx vitest run tests/db/trips.db.test.js tests/db/schemaParity.db.test.js tests/db/schema.db.test.js tests/utils/migrate.test.js` — Expected: PASS.
- [ ] **Step 5: Update `docs/DATABASE.md`** (three tables, the widened kinds) **and commit** — `feat(trips): add trips, bookings and mail log tables`.

### Task 2: Validation and time helpers

**Files:**
- Create: `backend/utils/tripTime.js`
- Modify: `backend/middleware/validate.js` (trip schemas), `backend/utils/constants.js` (`TRIPS_RATE_WINDOW_MS = 15 * 60 * 1000`, `TRIPS_RATE_LIMIT = 300`, `TRIP_TITLE_MAX = 200`, `TRIP_NOTES_MAX = 10000`)
- Test: `backend/tests/utils/tripTime.test.js`, `backend/tests/routes/trips.test.js` (validation part, written in Task 3)

**Interfaces:**
- Produces:
  - `isValidZone(zone: string): boolean` (true when `Intl.DateTimeFormat('en-GB', { timeZone: zone })` doesn't throw **and** the zone contains `/` or is `UTC`)
  - `formatLocal(localIso: string, zone: string, { currentZone?: string }): string` → `'14:05'`, or `'14:05 WET'` when `zone !== currentZone` (abbreviation from `Intl.DateTimeFormat(..., { timeZoneName: 'short' })`)
  - zod: `CreateTripSchema`, `UpdateTripSchema` (partial, non-empty), `CreateBookingSchema`, `UpdateBookingSchema` (partial, non-empty, may carry `trip_id: uuid | null`)
  - `BookingDetailsSchemas` keyed by type: flight `{ airline?, flight_number?, seat?, terminal?, checkin_opens? }`, stay `{ room_type? }`, car `{ pickup_instructions? }`, others `{}`; unknown keys stripped. `checkin_opens` is a local `YYYY-MM-DDTHH:MM` in the departure zone.

- [ ] **Step 1: Write failing tests** for `isValidZone` (`'Europe/London'` true, `'Asia/Tokyo'` true, `'UTC'` true, `'GMT+1'` false, `'Mars/Base'` false, `''` false), and `formatLocal('2027-03-12T14:05', 'Europe/Lisbon', { currentZone: 'Europe/Lisbon' })` = `'14:05'`, with `currentZone: 'Asia/Tokyo'` matches `/^14:05 \S+$/`.
- [ ] **Step 2: Run** `npx vitest run tests/utils/tripTime.test.js` — Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `tripTime.js` and the schemas. Booking fields: `type` (enum), `title` (trimmed, 1–200, no NUL), `provider`/`reference` (≤200), `start_local` (`YYYY-MM-DDTHH:MM`, real calendar date), `start_tz` (`isValidZone`), optional `end_local` + `end_tz` (both or neither; end ≥ start is **not** checked here, it depends on zones: the route checks it in SQL), `start_place`/`end_place` `{ name ≤200, address ≤500, lat −90..90, lng −180..180 }` all optional, `notes` ≤10000, `details` per type. Trip: `name` 1–200, `start_date`/`end_date` real dates, end ≥ start, `note` ≤10000. Reuse the existing date/title helpers in `validate.js` where they exist.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** — `feat(trips): add trip validation and local time helpers`.

### Task 3: `/api/trips` routes

**Files:**
- Create: `backend/routes/trips.js`, `backend/utils/trips.js` (queries shared with the mail check)
- Modify: `backend/app.js` (`app.use('/trips', tripsRoutes)` next to `/workspace`)
- Test: `backend/tests/routes/trips.test.js`, `backend/tests/db/trips.db.test.js` (extend), `backend/tests/routes/admin-no-store.test.js` (add the trips reads)

**Interfaces:**
- Consumes: Task 2 schemas.
- Produces (in `utils/trips.js`):
  - `listTrips(db): Promise<Trip[]>`: each `{ id, name, start_date, end_date, note, booking_count, draft_count }`, upcoming and current first (`end_date >= today` by start date), then past by start date descending
  - `getTrip(id, db): Promise<{ trip, bookings: Booking[] } | null>`
  - `listDrafts(db): Promise<Booking[]>` (every `status = 'draft'`, with `trip_name` or null)
  - `insertBooking(client, tripId: string | null, body, { status = 'confirmed', source = 'manual', sourceMessageId = null }): Promise<string>` (id)
  - `matchTrip(db, startLocal: string, startTz: string): Promise<string | null>`: the trip whose `start_date <= local date <= end_date`; if several, the shortest (`end_date - start_date`), then earliest created
  - `Booking` rows carry every column plus `start_utc` / `end_utc` (`(start_local AT TIME ZONE start_tz)`), dates and local times as text (`to_char`, as `tasks.js` does, so pg never shifts them)
- Routes:
  - `GET /trips` → `{ trips: listTrips, drafts: listDrafts }`
  - `POST /trips` (201, trip) · `GET /trips/:id` (`{ trip, bookings }` ordered by `start_utc, created_at, id`) · `PATCH /trips/:id` · `DELETE /trips/:id` → `{ deleted: true, bookings: <count> }`
  - `POST /trips/:id/bookings` (201, booking)
  - `PATCH /trips/bookings/:bookingId` (may move `trip_id`, including to null for a draft only) · `DELETE /trips/bookings/:bookingId`
  - `POST /trips/bookings/:bookingId/accept` → booking with `status: 'confirmed'`; 409 if it is already confirmed; 409 `{ error: 'Add it to a trip first' }` if `trip_id` is null
  - 400 when the end is before the start in real time (`end_local AT TIME ZONE end_tz < start_local AT TIME ZONE start_tz`), checked in the INSERT/UPDATE statement with a `WHERE`/CTE so it is one round trip

- [ ] **Step 1: Write failing route tests** (mocked pool, as `workspace-tasks.test.js`): 401 without a token on every route; 400 on each invalid body from Task 2 (`'GMT+1'` zone, end without zone, 201-char title, `type: 'boat'`, a confirmed booking with `trip_id: null`); 400 on a non-UUID id; `Cache-Control: no-store` on both GETs; `logAudit` called with `'trips.trip.create'` etc. and details `{ type }` only (assert the call's details have no `title`, `reference`, `notes` keys).
- [ ] **Step 2: Write failing DB tests** on real PostgreSQL: the LHR→JFK booking (`2027-06-01T22:00` Europe/London → `2027-06-02T01:10` America/New_York) sorts after a `2027-06-01T21:30` Europe/Paris booking and before a `2027-06-02T08:00` Europe/London one (Paris 21:30 = 19:30Z; LHR 22:00 = 21:00Z; London 08:00 next day = 07:00Z); `matchTrip` picks the shorter of two overlapping trips and returns null outside both; deleting a trip with 3 bookings returns `bookings: 3`; accept moves draft→confirmed once.
- [ ] **Step 3: Run** `npx vitest run tests/routes/trips.test.js tests/db/trips.db.test.js` — Expected: FAIL.
- [ ] **Step 4: Implement** `utils/trips.js` and `routes/trips.js`, with `[trips] created|updated|deleted|accepted — trip=<id> booking=<id> type=<type>` logs and a `fail()` helper like `tasks.js`.
- [ ] **Step 5: Run** — Expected: PASS, plus `npx vitest run tests/routes/admin-no-store.test.js`.
- [ ] **Step 6: Commit** — `feat(trips): add trip and booking routes`.

### Task 4: Admin pages, map and E2E

**Files:**
- Create: `admin/trips.html`, `admin/trip.html`, `resources/js/admin-trips-page.js`, `resources/js/admin-trip-page.js` (thin entry points), `resources/js/admin/trips/list.js`, `resources/js/admin/trips/trip.js`, `resources/js/admin/trips/booking-editor.js`, `resources/js/admin/trips/timeline.js`, `resources/js/admin/trips/map.js`
- Modify: `admin/index.html` (a Trips dashboard card after Workspace, showing "N upcoming · N to check"), `resources/js/admin-subnav.js` (`{ href: '/admin/trips.html', label: 'Trips', icon: '🧳' }`, active on both trip pages), `resources/css/styles.css` (own section), `backend/scripts/tests/test-admin-e2e.js` (I20), `backend/scripts/tests/test-admin-e2e-csp.js` and the error-logger page list if they enumerate admin pages
- Test: E2E I20

**Interfaces:**
- Consumes: Task 3 routes and response shapes.
- Produces: `timeline.js` exports `groupByLocalDay(bookings): Array<{ date: 'YYYY-MM-DD', label: string, bookings: Booking[] }>`, where a booking's day is its own `start_local` date (input already sorted by `start_utc`; a day heading repeats if real-time order goes back a local day, which is correct).

- [ ] **Step 1: Write the failing E2E block I20** (after I18, inside the logged-in section, Puppeteer as the I8 task block does): create a trip "E2E trip I20"; add a flight LHR 22:00 Europe/London → JFK 01:10 America/New_York next day and a stay in Europe/London the day before; the timeline shows the stay first, then the flight under its own day heading with "22:00" and arrival "01:10" and a zone label on the arrival; edit the flight's seat; a booking titled `<img src=x onerror=window.__i20=1>` shows as text and `window.__i20` stays undefined; the map has one marker per placed booking; delete the trip and confirm the dialog names the booking count; no console errors. Run it with `npm run test:admin-e2e` against local Docker — Expected: FAIL (page 404).
- [ ] **Step 2: Build the pages** to the admin's existing look (Workspace pages are the reference). Trips list: drafts waiting at the top (each with "Add to trip ▾", "New trip from this", "Delete"), then trips. Trip page: header with dates and note, "Add booking", the timeline, the map (vendored Leaflet, `/resources/vendor/leaflet@1.9.4/`, OSM tiles as `admin/travel.html` loads them), drafts for this trip with Accept. Drafts only come from email (the API always creates `confirmed`), so their accept flow is tested in Task 12. **Accept** first looks up any draft place that has an address but no coordinates through Nominatim in the browser (spec: drafts are geocoded only when accepted), shows the result in the editor, then `PATCH`es and calls `/accept`. Booking editor: type select that swaps the details fields, start/end local datetime + zone (an `<input list>` over `Intl.supportedValuesOf('timeZone')`, defaulting to the browser's zone), place search via Nominatim **search** (`/search?format=json&q=`; same origin rules as the travel reverse lookup), notes. Every text through `escapeHtml` / `textContent`. Each place with coordinates gets a "Directions" link `geo:<lat>,<lng>?q=<lat>,<lng>` plus "OpenStreetMap" `https://www.openstreetmap.org/directions?route=%3B<lat>%2C<lng>` (no Google: spec anti-goal).
- [ ] **Step 3: Verify in a browser on local Docker** that the map tiles and Nominatim load with no CSP violation (`npm run test:admin-e2e-csp`). If one is blocked, add it to `scripts/config/nginx-security-headers.conf` in this task.
- [ ] **Step 4: Run** `npm run test:admin-e2e` — Expected: I20 PASS, no other block regresses.
- [ ] **Step 5: Commit** — `feat(trips): add trips admin pages with timeline and map`.

### Task 5: Clock-time pushes follow the zone you're in

**Files:**
- Create: `backend/utils/tripZone.js`
- Modify: `backend/utils/reminders.js` (`ukClock` → `localClock`; `sendDueReminders` and `sendMorningSummaryIfDue` take the zone), `backend/utils/remindersJob.js` (works out the zone once per tick, passes it, logs `zone=`)
- Test: `backend/tests/utils/tripZone.test.js`, `backend/tests/db/tripZone.db.test.js`, `backend/tests/utils/reminders.test.js` and `backend/tests/db/reminders.db.test.js` (extend; every existing case must still pass unchanged)

**Interfaces:**
- Produces:
  - `currentZone(now: Date, { db }): Promise<string>` per the spec's three rules; never throws (on a DB error logs `[trip-zone] failed — reason=error` and returns `'Europe/London'`)
  - `localClock(now: Date, zone: string): { date: 'YYYY-MM-DD', time: 'HH:MM' }` (`ukClock(now)` stays as `localClock(now, 'Europe/London')` so other callers don't change)
  - `sendDueReminders(now, { zone = 'Europe/London', ...deps })`, `sendMorningSummaryIfDue(now, { zone = 'Europe/London', ...deps })`
  - `runRemindersTick` calls `currentZone(now)` once and passes `zone` to both senders and (Task 7) the trip senders

- [ ] **Step 1: Write failing tests:**
  - pure `localClock(new Date('2027-06-01T23:30:00Z'), 'Asia/Tokyo')` = `{ date: '2027-06-02', time: '08:30' }`;
  - DB `currentZone`: no trips → `'Europe/London'`; a trip covering today with no started booking → its first booking's `start_tz`; one booking started (flight LHR→NRT, started, not ended) → `'Europe/London'` (start zone); after it ended → `'Asia/Tokyo'`; a draft booking that started is ignored; a trip "covers today" when today's date **in its first booking's zone** (UK if it has none) is within its dates;
  - reminders: summary at 07:30 with zone Asia/Tokyo is `'due'` at `2027-06-01T22:30:00Z` and `for_date` = `'2027-06-02'`; a second tick after the zone changes to Europe/London the same real day sends no second summary for the same `for_date` but may send one for the London date (assert exactly the documented behaviour); a task due `2027-06-02` with reminder 09:00 fires at `2027-06-02T00:00:00Z` with zone Asia/Tokyo.
- [ ] **Step 2: Run** `npx vitest run tests/utils/tripZone.test.js tests/db/tripZone.db.test.js tests/utils/reminders.test.js tests/db/reminders.db.test.js` — Expected: new cases FAIL, old cases PASS.
- [ ] **Step 3: Implement.** `currentZone` in one SQL statement where possible (latest started confirmed booking of a covering trip: `ORDER BY start_local AT TIME ZONE start_tz DESC LIMIT 1`, return `end_tz` when `now() >= end_local AT TIME ZONE end_tz`, else `start_tz`). `summaryDue` takes the zone through `localClock`.
- [ ] **Step 4: Run** — Expected: all PASS.
- [ ] **Step 5: Commit** — `feat(reminders): follow the zone of the trip in progress`.

### Task 6: Trip push settings

**Files:**
- Modify: `backend/utils/pushSettings.js`, `backend/middleware/validate.js` (`PushSettingsSchema`), `backend/routes/push.js` (header comment), `admin/settings.html` (a "Trips" group in the Notifications card), `resources/js/admin/push.js` (number inputs as `[data-push-setting]`, debounced like `summaryTime`, shown in hours/days where the label says so but saved in the stored unit), `backend/scripts/tests/test-admin-e2e.js` (I20 Settings part)
- Test: `backend/tests/db/push.db.test.js`, `backend/tests/routes/push.test.js`

**Interfaces:**
- Produces: `readPushSettings()` returns the Global Constraints fields; `pushDefaults(env)` gives them; `savePushSettings` stores numbers as their decimal string. `NUMBER_FIELDS = { tripFlightLeadMin: [5, 10080], tripOtherLeadMin: [5, 10080], tripCheckinLeadMin: [5, 10080], tripUpcomingDays: [1, 30] }`.

- [ ] **Step 1: Write failing tests:** prod defaults include the five trip switches `true` and the four numbers; dev defaults the switches `false`, the numbers the same; saved `'abc'`, `'4'` (below 5), `'10081'`, `'2.5'` for a minutes key each read back as the default; `PUT /push/settings { tripFlightLeadMin: 4 }` → 400, `{ tripUpcomingDays: 7 }` → 200 with `tripUpcomingDays: 7`; update `PROD_DEFAULTS` in `push.db.test.js`.
- [ ] **Step 2: Run** `npx vitest run tests/db/push.db.test.js tests/routes/push.test.js` — Expected: FAIL.
- [ ] **Step 3: Implement** (`parseSaved` learns `NUMBER_FIELDS`: whole number in range, else undefined).
- [ ] **Step 4: Add to I20:** Settings shows the Trips group with the saved values; changing flight lead to 2 hours sends exactly `{ tripFlightLeadMin: 120 }`; the real value is put back (as I18 (d) does). Run `npm run test:admin-e2e` — Expected: PASS.
- [ ] **Step 5: Commit** — `feat(push): add trip reminder switches and lead times`.

### Task 7: Trip reminders

**Files:**
- Create: `backend/utils/tripReminders.js`
- Modify: `backend/utils/notificationSends.js` (`NOTIFY_KINDS` gains the five kinds), `backend/utils/remindersJob.js` (calls `sendDueTripReminders(now, { zone })` after task reminders), `backend/utils/reminders.js` (summary gets the trips line and folds in `trip-upcoming`)
- Test: `backend/tests/utils/tripReminders.test.js` (message builders, pure), `backend/tests/db/tripReminders.db.test.js`, `backend/tests/utils/remindersJob.test.js`

**Interfaces:**
- Consumes: `currentZone`, `localClock` (Task 5); settings (Task 6); `claimSend`, `finishSends`, `stateFor` (existing); `formatLocal` (Task 2).
- Produces:
  - `sendDueTripReminders(now, { db, env, send, readSettings, zone }): Promise<{ due, sent, failed, skipped }>` — `trip-booking` and `trip-checkin`; never throws
  - `tripsSummaryLine(db, now, zone): Promise<string | null>` — `'Trips: Flight BA123 14:05, Hotel X check-in 15:00'` for confirmed bookings starting in `[now, now + 24 h)`, via `listTitles`
  - `claimUpcomingTrips(db, now, zone, days): Promise<Array<{ rowId, title }>>` — trips starting exactly `days` days after today's local date, claimed as `trip-upcoming` with `item_id` = trip id, `for_date` = today's local date
  - `buildTripMessage(kind, booking, { currentZone }): { title, body, url, tag, kind }` — e.g. `{ title: 'Flight BA123', body: 'Gatwick 14:05', … }`, `{ title: 'Check-in open', body: 'BA123 · tomorrow 14:05' }`; `tag` = `<kind>-<bookingId>`; never includes reference, address or notes
- Rules (from the spec): a reminder is due when `now >= start_utc − lead` and `now < start_utc`; lead is `tripFlightLeadMin` for flights, `tripOtherLeadMin` otherwise; check-in due when `now >= checkin_at` and `now < start_utc`, where `checkin_at` is `details.checkin_opens` in `start_tz` if set, else `start_utc − tripCheckinLeadMin`; only `status = 'confirmed'` with a trip; `for_date` = UTC date of `start_utc` (of `checkin_at` for check-in); claimed with `claimSend` before sending; TTL: `REMINDER_TTL_S`.

- [ ] **Step 1: Write failing tests:**
  - pure: `buildTripMessage('trip-booking', flight, { currentZone: 'Europe/London' })` body has no reference value even when the booking has one; zone label added only when zones differ; hostile title passed through as plain text (the push renders text).
  - DB, with a fake `send`: a flight starting at T sends one `trip-booking` at T−180 min, nothing at T−181, nothing at T+1 (never after start); with `tripFlightLeadMin = 120` it sends at T−120; a train uses 60; a draft, or a booking with `trip_id` null, never sends; two ticks at the same minute send once; a missed tick at T−180 then a tick at T−30 sends late; a booking moved to the next day after sending sends again; check-in at `details.checkin_opens` wins over 24 h; a booking across the DST change (`2027-03-28T09:00` Europe/London) fires at `2027-03-28T05:00:00Z` with the 3 h lead; switch off → `skipped` and no send; summary line lists bookings in the next 24 h in time order; `trip-upcoming` for a trip starting in 3 local days, once per day, folded into the summary when the summary is on and its own push when off.
- [ ] **Step 2: Run** `npx vitest run tests/utils/tripReminders.test.js tests/db/tripReminders.db.test.js tests/utils/remindersJob.test.js tests/utils/reminders.test.js` — Expected: FAIL.
- [ ] **Step 3: Implement**, logging `[trip-reminders] sent|failed|skipped — kind=… count=… zone=…` as `reminders.js` does. Limit per tick: reuse `REMINDERS_PER_TICK`.
- [ ] **Step 4: Run** — Expected: PASS, plus the full reminders suite.
- [ ] **Step 5: Commit** — `feat(trips): push reminders for bookings, check-in and upcoming trips`.

### Task 8: PR A docs, smoke test and PR

**Files:**
- Create: `scripts/tests/Test-PR<NNN>.ps1` (NNN = the PR number, after opening; `curl.exe` checks: `/api/trips` 401 without a token and `no-store` with one, `/admin/trips.html` 200, `GET /api/push/settings` has `tripFlightLeadMin`)
- Modify: `README.md`, `CLAUDE.md` (key routes: `backend/routes/trips.js`; tables list; admin pages list; frontend modules), `docs/SECURITY.md` (trip data: admin only, never public/search/SW; push payload rule), `docs/TESTING.md` (I20, new test files), `docs/RUNBOOK.md` §16 "Trips" (reminders, settings, `[trip-reminders]` and `[trip-zone]` log lines; mail section added in PR B), `docs/CHANGELOG.md`

- [ ] **Step 1:** Run the full suite with `DEPLOY_ENV=dev` in a rebuilt container — Expected: only the known failures, if any, listed in the PR.
- [ ] **Step 2:** Write the docs above; commit `docs(trips): document trips, reminders and settings`.
- [ ] **Step 3:** Push, open PR A to `dev` with the full template (`Refs #731`; on #731 add `awaiting review` and keep `in progress`, because PR B remains), add the smoke test, and give the owner the squash message.

---

## PR B — the mail check (after the gate)

### Task 9: Graph scope and the token script

**Files:**
- Modify: `backend/utils/email.js` (`getGraphAccessToken(scope = 'https://graph.microsoft.com/Mail.Send')`), `scripts/generate-outlook-refresh-token.js` (`SCOPE = 'https://graph.microsoft.com/Mail.Send https://graph.microsoft.com/Mail.Read offline_access'`)
- Test: `backend/tests/utils/email.test.js`

**Interfaces:**
- Produces: `getGraphAccessToken(scope?: string): Promise<string>`; callers that pass nothing behave exactly as today.

- [ ] **Step 1: Failing test:** the token request body carries `scope=https://graph.microsoft.com/Mail.Read` when asked, and `Mail.Send` by default (mock `fetch`).
- [ ] **Step 2: Run** `npx vitest run tests/utils/email.test.js` — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS, and every existing email test.
- [ ] **Step 5: Commit** — `feat(email): let Graph token callers choose a scope`.

### Task 10: The sender check — starts only after the gate

**Files:**
- Create: `backend/utils/tripMailSender.js`, `backend/tests/fixtures/trip-mail/` (header fixtures: the owner's real forward with addresses replaced by `owner@example.com`, plus hand-made pass/fail variants)
- Test: `backend/tests/utils/tripMailSender.test.js`

**Interfaces:**
- Produces: `checkSender({ from: string, headers: Array<{ name, value }> }, { env }): { ok: true } | { ok: false, reason: 'not-owner' | 'auth-failed' }`. `ok` when `from` (case-insensitive) is `ADMIN_EMAIL` or in `TRIPS_ALLOWED_SENDERS` (comma-separated, trimmed) **and** the **first** `Authentication-Results` header (the one Outlook added) shows `dmarc=pass`, or `dkim=pass` with `header.d` equal to, or a parent domain of, the From domain. Earlier hops' headers and `ARC-*` are ignored.

- [ ] **Step 1: Failing tests:** the real fixture passes; From not the owner → `not-owner`; `dmarc=fail dkim=fail` → `auth-failed`; `dkim=pass header.d=evil.example` with From the owner → `auth-failed`; a second, forged `Authentication-Results: dmarc=pass` added further down by the sender with Outlook's saying fail → `auth-failed`; no header → `auth-failed`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** — `feat(trips): verify forwarded booking emails come from the owner`.

### Task 11: Reading the booking

**Files:**
- Create: `backend/utils/tripMailExtract.js`, fixtures `backend/tests/fixtures/trip-mail/*.html` (at least one schema.org email per type from a few providers, made up or scrubbed of personal data)
- Test: `backend/tests/utils/tripMailExtract.test.js`

**Interfaces:**
- Consumes: `CreateBookingSchema` (Task 2).
- Produces: `extractBooking({ subject, html, text }, { ollama = callOllama }): Promise<{ method: 'schema' | 'model' | 'none', booking }>` where `booking` always passes `CreateBookingSchema` (method `none`: `{ type: 'other', title: subject.slice(0, 200) or 'Forwarded booking', start_local: <received time in Europe/London>, start_tz: 'Europe/London' }`). `callOllama(prompt): Promise<string>` posts to `${OLLAMA_HOST}/api/generate` with `OLLAMA_MODEL`, `format: 'json'`, a 60 s timeout; **never** `generateWithAI`.

- [ ] **Step 1: Failing tests:** JSON-LD `FlightReservation` → flight with flight number, departure/arrival airports as places, local times and zones (zone from the ISO offset where no IANA zone is given: map the offset to the departure airport's zone if the email gives it, else `Etc/GMT±N`, documented); microdata `LodgingReservation` → stay; no markup + fake Ollama returning valid JSON → `model`; fake Ollama returning `{"type":"flight","title":"<script>","start_local":"not a date"}` → dropped → `none`; Ollama returning prose with "ignore previous instructions" → `none`; Ollama timing out → `none`; the prompt sent to Ollama wraps the email text as data and contains no instructions taken from the email.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement** (JSON-LD via `<script type="application/ld+json">` blocks parsed with `JSON.parse` in try/catch; microdata with a small attribute scan, no new dependency; text from HTML by stripping tags). **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** — `feat(trips): read bookings from schema.org markup or the local model`.

### Task 12: The mail check job, Stats row, retention, docs

**Files:**
- Create: `backend/utils/tripMailJob.js`
- Modify: `backend/server.js` (`startTripMailJob()` next to the reminders job), `backend/utils/jobStatus.js` (a "Trips mail" row from `app_settings` key `trips_mail_last_run`, stale after 20 minutes, `off` when not configured), `backend/utils/dataRetention.js` (`trip_mail_log: '90 days'` with its literal DELETE on `created_at`), `backend/utils/constants.js` (`TRIPS_MAIL_CRON = '*/5 * * * *'`, `TRIPS_MAIL_LOOKBACK_DAYS = 30`), `.env.example` / `.env.dev-server.example` (`TRIPS_ALLOWED_SENDERS=`, `TRIPS_MAIL_FOLDER=Trips` commented), `backend/scripts/tests/test-admin-e2e.js` (I20 accept-a-draft check using the fake mail source), docs (RUNBOOK §16 mail part: the owner's Namecheap/Outlook steps from the spec **without the address**, re-consent, each log line; SECURITY: `Mail.Read` scope and why; DATABASE; TESTING; CHANGELOG)
- Test: `backend/tests/utils/tripMailJob.test.js`, `backend/tests/db/tripMail.db.test.js`, `backend/tests/utils/dataRetention.test.js`, `backend/tests/routes/stats-jobs.test.js`

**Interfaces:**
- Consumes: Tasks 9–11, `insertBooking`, `matchTrip` (Task 3), `sendToAllDevices`, `claimSend` with `trip-mail` (item = mail log id, `for_date` = today UTC), setting `tripMail`.
- Produces: `runTripMailCheck({ now, db, env, source = graphMailSource, send }): Promise<{ result: 'ok' | 'not-configured' | 'failed', checked, imported, rejected, unreadable, duplicate }>`; `graphMailSource = { list({ since }): Promise<Message[]> }` where `Message = { internetMessageId, receivedDateTime, from, subject, html, text, headers }` (Graph: find the folder by `displayName` = `TRIPS_MAIL_FOLDER` or `Trips` under the mailbox root, then `GET /me/mailFolders/{id}/messages?$filter=receivedDateTime ge <since>&$select=internetMessageId,receivedDateTime,from,subject,body,internetMessageHeaders&$top=50`, paging with `@odata.nextLink`); a `fakeMailSource(messages)` for tests and E2E, selected when `DEPLOY_ENV=dev` and `TRIPS_FAKE_MAIL=1`.
- Rules: skip any `internetMessageId` already in `trip_mail_log`; `checkSender` fails → log row `rejected` + reason, `trip-mail` push "Trips email rejected · sender check failed" (masked sender in the log only, not the push); else `extractBooking`; an existing booking with the same `reference` (non-null) and `start_local` → `duplicate`, no draft; else insert a `draft` booking (`source = 'email'`, `source_message_id`) with `matchTrip`, log `imported` (or `unreadable` when method `none`, still a draft), push "Booking to check · <title>, <local date>". Booking insert and log row in one transaction. Token without `Mail.Read` (Graph 401/403 `ErrorAccessDenied`) → `not-configured`, logged once per boot. Saves `{ at, result, counts }` to `trips_mail_last_run`.

- [ ] **Step 1: Failing tests:** a message is imported once across two runs; a second database (simulate with a cleared `trip_mail_log` and `trip_bookings`) re-imports it once (both environments get it); a reset database re-reading 30 days doesn't duplicate; a rejected message is logged and not re-checked; a duplicate by reference creates no draft; an unreadable email becomes an `other` draft; Graph 403 → `not-configured` and one log line across two runs; a Graph 500 → `failed` with status in the log and no rows; no log line contains the subject, the From address or the reference (capture with `tests/helpers/loggedText.js`); the retention test covers `trip_mail_log`; Stats shows the row `ok`, `fail` when stale.
- [ ] **Step 2: Run** `npx vitest run tests/utils/tripMailJob.test.js tests/db/tripMail.db.test.js tests/utils/dataRetention.test.js tests/routes/stats-jobs.test.js` — FAIL.
- [ ] **Step 3: Implement**, logging `[trips/mail] run — checked=N imported=N rejected=N unreadable=N duplicate=N ms=…`, `[trips/mail] rejected — reason=… sender=<redactEmail>`, `[trips/mail] extract — method=…`, `[trips/mail] graph failed — status=… code=…`.
- [ ] **Step 4: Run** — PASS. Then the I20 accept check with the fake source (`npm run test:admin-e2e`) — PASS.
- [ ] **Step 5: Docs, full suite, commit** — `feat(trips): import forwarded booking emails as drafts`.
- [ ] **Step 6:** Push, open PR B to `dev` (full template, `Refs #731`, label `awaiting review`), `Test-PR<NNN>.ps1`, squash message. The PR body lists the owner's steps: re-run the token script, put the new refresh token in `.env` on dev and prod, restart; and that until then the mail check logs `not configured` and does nothing.
