# Trips as trip → booking → segment — design

Issue #768, part of epic #734. Absorbs #762. Status: **draft, waiting for the owner's approval**.

**Builds on:** #731 parts A and B (merged to `dev` in #764). Their design is `2026-12-27-trip-tracking-design.md`; everything there stays true unless this document changes it.

**Release rule:** this lands before the first release that carries trips, so production never holds flat-model trip data. Migrations 011–015 and this one run in order on prod's first deploy, against empty tables.

## Intent and why

Each booking today is one row with one start and one end. Real bookings don't fit that:

- a return or connecting flight is several legs under one reference (#762);
- an organised tour is one purchase lasting about two weeks, with many stops, travel between them and an internal flight.

The owner's decision is a hierarchy: **trip → booking → segment**. A booking is what was bought (reference, provider, status); a segment is one part of it in time and place.

**How tours reach the site (owner, 2026-12-31):** almost always by forwarding the confirmation email, often with the itinerary as a PDF attachment. The owner corrects drafts; they don't build tours by hand. So the editor is for correcting, and the reader carries the weight.

**What a tour day must show (owner, 2026-12-31):** on day 6 of a tour, standing in a new town, the trip page tells them the **town** they're in, the **hotel** they're staying at (if one is named) and **what's planned that day**.

## Goals

1. A booking holds one or more ordered segments. A hotel, car hire or single flight is one segment; a return flight two; a tour many.
2. A segment's start and end are each a local **date with an optional time**, plus an IANA zone. Date-only segments are normal, not errors.
3. A booking can carry **per-day lines** (included activities, meals, practical notes such as a visa rule at a border crossing) for each day of it, including days with no stay (an overnight train, the last day after check-out).
4. The trip timeline shows, under each day heading, everything happening that day across all bookings: the town and hotel for the night, that day's lines, and any timed items.
5. The mail reader returns, per email, **one or more bookings, each with its segments**: legs under one reference become one booking; reservations under different references (a hotel plus a car) become separate bookings. The "(1 of N)" stopgap goes.
6. Reminders, check-in, the zone you're in, trip matching and duplicate checks work per segment or per booking as below, with the existing exactly-once guarantees.
7. Existing (dev-only) bookings migrate to one segment each without losing data or re-sending reminders already sent.

## Non-goals

- **PDF attachments and reading tour itineraries out of them:** #760, designed separately, next. Until #760 lands, a tour email that carries its itinerary only in a PDF still gives one rough draft, as today.
- **A day-by-day tour builder** (add a day, copy the previous day, templates). Owner: tours come from email.
- **A fourth level** (days as rows with their own reminders). Day lines are text on the stay.
- **Suggesting trips from groups of bookings** (#761), **baggage allowances** (#765), **the rest of the airport table** (#766), **live flight status** (#733). This design leaves room for each (segment-level details) but builds none.
- **The design refresh (#759).** Its spec was written for flat bookings and is updated after this lands (see Coordination).

## Anti-goals

- **Reminders or pushes for a date-only segment's invented time.** Today the reader assumes 15:00 for a stay with no check-in time and reminds the owner at 14:00. With optional times, nothing is assumed and nothing is pushed for an untimed segment.
- **Overlaps shown as errors.** A tour that includes hotels also booked separately shows both, calmly.
- **A 13-day tour that pushes before every stop.**
- **Trip data in logs, audit details, push payloads (beyond title, local time and place name), search or the service worker cache:** unchanged from #731.
- **Losing the dev bookings or their sent-reminder claims in the migration.**

## Constraints

- Same stack and patterns as #731: vanilla JS modules in `resources/js/admin/trips/`, thin entry points, Express routes with limiter → `resolveUser` → `authenticate`, `no-store` reads, parameterised SQL, `validate` schemas, `logAudit` with ids and types only, `[trips]` / `[trips/mail]` prefixes.
- Database: **migration `016`** (next free on `dev` today; take the next free one if another lands first) plus the same in `schema.sql`. `schema.sql` is re-applied by every deploy, so it must leave a new database and an already-migrated one in the same final shape (idempotent `CREATE … IF NOT EXISTS`, then the copy-and-drop guarded so it does nothing once done).
- **Security lane:** the mail reader handles untrusted input. #768 declares the trips files (`backend/routes/trips*.js`, `backend/utils/trip*.js`, `backend/utils/trips.js`, the trips schemas in `backend/middleware/validate.js`, `resources/js/admin/trips/`, `admin/trip*.html`, migration 016, the trips parts of `devSeed.js`/`seed-data.js` and the trips E2E section). It touches nothing in the shared security core. #760 also lives in the trip mail files, so it starts after #768 merges (no overlap allowed).
- Dev sample data moves to the new shape in the same PR (docs/AI.md → Dev sample data).
- Tests in the same PR: Vitest (routes, queries on real PostgreSQL, the reader) and the admin E2E trips section.

## Approaches considered (owner picked A, 2026-12-31)

- **A. A new `trip_segments` table under `trip_bookings` — chosen.** Everything time-based moves to segments; reference, status and accept stay on the booking. Every segment has its own id, so exactly-once reminder claims and review flags have something to point at. Touches the most code now (every time-reading query changes), but every fact has one obvious home, and #759, #765, #766 and #733 fit it.
- **B. Segments as a JSON list on the booking row.** One table and a one-row write for the reader, but reminders, zones and duplicates would dig through JSON in SQL, segments would have no ids for the claims, and editing one segment rewrites the list. Ruled out: cheap now, costly in every later feature.
- **C. Flat bookings tied by a group id.** The smallest change, but reference, status and accept repeat on every leg, and a tour stop with day lines would have to pose as an activity. That is the flat model the owner decided against.

## Design

### Data

**`trip_bookings`** keeps the purchase:

- kept: `id`, `trip_id` (NULL only for an unfiled draft), `type`, `status`, `title`, `provider`, `reference`, `notes`, `source`, `source_message_id`, `review_flags` (now only for booking-level fields), `created_at`, `updated_at`;
- new `days` JSONB NULL: `[{ "offset": 0, "lines": ["…", "…"] }, …]`, offset in days from the booking's first segment's start date (offset 0 is day 1). Mostly used by tours, allowed on any booking;
- `type` gains **`tour`**: `flight`, `transport`, `stay`, `car`, `activity`, `tour`, `other`. The booking type labels and colours the booking; segment kinds drive behaviour;
- dropped (moved to segments): `start_local`, `start_tz`, `end_local`, `end_tz`, both places, `details`.

**`trip_segments`** (new):

| Column | Notes |
|---|---|
| `id` UUID PK | |
| `booking_id` UUID NOT NULL → `trip_bookings` ON DELETE CASCADE | indexed |
| `position` INT NOT NULL | order within the booking, from 0; UNIQUE (`booking_id`, `position`) DEFERRABLE so a reorder can swap |
| `kind` TEXT NOT NULL | `flight`, `transport`, `stay`, `car`, `activity`, `other` (the old booking types; a tour stop is a `stay`) |
| `start_date` DATE NOT NULL, `start_time` TIME NULL, `start_tz` TEXT NOT NULL | local wall clock in its zone; a NULL time means "that day, no time known" |
| `end_date` DATE NULL, `end_time` TIME NULL, `end_tz` TEXT NULL | `end_tz` set iff `end_date` set; `end_time` only with `end_date` |
| `start_place_*`, `end_place_*` | `name`, `address`, `city`, `country`, `lat`, `lng` (city and country are new: the tour reader and zone lookups use them, and the stay shows the town) |
| `details` JSONB NOT NULL DEFAULT `{}` | per-kind, as today's per-type schemas (flight number, airline, seat, terminal, airports, `checkin_opens`, fare; room type; pickup instructions) |
| `review_flags` JSONB NULL | `[{ field, reason }]` for this segment's fields, same reasons as today |
| `created_at`, `updated_at` | |

Checks: the end is not before the start in real time, as today. A date-only end compares as the start of that local day, so a stay ending on the day it starts is allowed. At least one segment per booking is enforced by the code that writes bookings (insert and the segment-list replace), not by a trigger. Limits: at most 60 segments per booking, 20 lines per day, 300 characters per line.

**Why day lines live on the booking, keyed by an offset:** an itinerary's lines belong to "Day N" of the tour, not to a hotel. Some days have no stay night (an overnight train, the last day after check-out), and on a changeover day two stays touch the same date. Keyed from the booking's first day, every day has a home, and when the owner fixes the tour's start date (Shift dates, below) the lines move with it. If the first segment itself moves to another date, the lines keep their offsets (they follow the booking's day 1).

**Which nights a stay covers:** from its start date up to the night before its end date (a Mon→Wed stay covers Mon and Tue nights). A stay with no end date covers its start night only.

**The booking's span** is computed from its segments (earliest start, latest end), never stored.

**Migration 016**, in one transaction:

1. Create `trip_segments`.
2. Copy each booking into one segment **with the same id as the booking**, `position` 0, `kind` = the booking's type, the date and time split from `start_local`/`end_local`, the places and `details` as they are. Keeping the id means every `notification_sends` claim already made for that booking (`trip-booking`, `trip-checkin` use the booking id) still matches its segment, so nothing is reminded twice.
3. Move review flags: those on segment fields (`start_local`, `start_tz`, `end_local`, `end_tz`, `start_place`, `end_place`, `details.*`) to the segment, renamed to the new field names (`start_local` → `start_date`/`start_time` as below); the rest (title, provider, reference, notes) stay on the booking.
4. Drop the moved columns from `trip_bookings` and the old end CHECK.
5. `trip_mail_log` gains `booking_count` INT NULL: how many bookings the email's latest read saved (set on each read, including Read again; NULL for rows read before 016, shown as one).

Flags on the old time fields: a `time-assumed` flag on `start_local` means the time was invented; the migration clears that time (it becomes date-only) and drops the flag, matching the anti-goal above. Other reasons on `start_local` move to `start_date`.

### API

The routes and their middleware stay; the bodies change.

- **Reads** (`GET /api/trips`, `GET /api/trips/:id`, the drafts): each booking carries `segments: [...]` in position order, each with `start_utc` / `end_utc` (an untimed side counts from the start of its local day) and its review flags. Bookings are ordered by their first segment.
- **Create** (`POST /api/trips/:id/bookings`): booking fields plus `segments` (1–60). One transaction.
- **Update** (`PATCH /api/trips/bookings/:id`): booking fields, and optionally `segments`, which **replaces the list**: an item with an `id` of this booking's updates that segment, an item without one is inserted, a stored segment not in the list is deleted, and the list order sets `position`. A sent list can't be empty. Keeping ids keeps their reminder claims and flags. `clear_flags` takes booking field names and `<segment id>:<field>` (or `*`).
- **Shift dates** (`POST /api/trips/bookings/:id/shift`, `{ days }`, −366…366, non-zero): moves every segment's start and end date, and a flight segment's `details.checkin_opens`, by the same number of days, times and zones unchanged, and clears `date-check` flags. This is the "the itinerary gave only Day N; set the real start" fix. Audited with the id and the day count.
- **Accept**: unchanged, for the whole booking; it clears the booking's and all its segments' flags.
- **Delete**: the booking and its segments (cascade).
- Audit details: `{ type }` as now, plus `{ segments: N }` on create and update. Never titles, places or day lines.

### Behaviour per segment

- **Reminders (`trip-booking`):** per **timed** segment of a confirmed booking on a trip, **except a `stay` segment inside a `tour` booking**: tour stops never push, even when a check-in time is known (owner, 2026-12-31: on a tour only timed travel and items like the joining meeting push). The lead time comes from the segment's kind (flight lead for `flight`, the other lead for the rest). `item_id` = the segment id. The push title is the segment's own label: the booking title for a one-segment booking, otherwise `<booking title> · <segment label>` cut to fit (e.g. "Flight to Lisbon · return"), with place and local time as today.
- **Check-in (`trip-checkin`):** per timed `flight` segment, from its own `details.checkin_opens` or the default lead.
- **Date-only segments never push.** They appear in the morning summary instead.
- **Morning summary line:** segments starting in the 24 h after the summary (timed), and date-only segments whose start date is today in their zone (shown without a time: "Hotel X check-in"); a tour's own stays are left out of this part. **On each day of a tour booking**, one item `Day 6 · <town> · <hotel> · 3 planned`: the day number counts from the booking's first segment's start date, the town and hotel come from the tour's stay covering that night (left out when none does), and the count from that day's lines (left out when there are none). Town and hotel are place names, already allowed on the lock screen; the lines themselves never go in a push. The summary-off rule is unchanged (the trips line goes on its own at the summary time).
- **`trip-upcoming`:** unchanged (per trip). Its booking count stays per booking.
- **The zone you're in (`currentZone`):** the same three rules, over segments of confirmed bookings instead of bookings. A date-only start counts as 00:00 local on that date; a date-only end as 00:00 local on the end date.
- **Trip matching (mail):** the trip whose dates cover the booking's **first segment's** start date (shortest, then earliest created; never a sample trip), as today with the booking's start.
- **Duplicates (mail):** same non-null reference and same first-segment start date → `duplicate`. A re-read still always adds a draft.
- **Map:** a point per segment place (start and end), coloured by segment kind, and a dashed line from start to end for each segment with both points placed (owner, 2026-12-31: keep the route lines). Separate segments are never joined to each other.

### The timeline

Day headings are local dates as today. Under each day:

1. **Where you're staying that night:** for each stay segment covering that night, one block with the town (place city, else place name), the hotel (place name, when it's a hotel and not just the town) and, for a tour, "Tour · <tour name>, day N of M". For a tour, **that day's lines** (from the booking) show in this block, or on their own under the tour's label on a day with no stay night. A stay booked separately for the same night appears as its own block; neither is marked as a conflict.
2. **Date-only items starting that day** (an activity with no time, a car pickup with no time): "All day" rows.
3. **Timed items** in real-time order, each tagged with its zone when it differs, as today.

A booking with several segments shows its title once per segment row with the segment label after it; tapping any part opens the booking editor at that segment. The 24 h-dated sort and the "a heading repeats when flying west past midnight" rule stay.

Text sketch, day 6 of a tour:

```
Tue 14 Apr                                   Tour · Northern Highlights, day 6 of 13
  📍 Riverton, Examplestan
  🛏 Hotel Example
  • Morning: guided walk of the old town
  • Afternoon: free time
  • Evening: optional boat trip
  ─────────────
  19:30  Dinner reservation · Café Sample          (a separate activity booking)
```

### The booking editor

For correcting, not building:

- Booking fields at the top: type, title, provider, reference, notes, trip.
- Below, the segments as a list of cards in order, each showing kind, dates, places and, folded, its details. Each card can be edited, deleted (not the last one), or moved up or down, and **Add segment** adds one at the end.
- Each side's time is optional: an empty time box means date only (no reminder; the help text says so).
- A booking with day lines (or any `tour`) shows a **Days** section under the segments: one text box per day of the booking (day 1 to its last segment's end date), labelled with the date and "Day N", one line per item.
- **Shift dates…** on the booking: a day count, with a preview of the new first and last date.
- Review flags mark fields on whichever card they belong to; the badge counts flags across the booking. "Looks right" works per field as today.
- Saving sends the whole segment list (the replace above).

### The mail reader

`extractBooking` becomes `extractBookings` and returns `{ method, bookings: [{ booking, segments, flags }], marker }`, each booking a valid create body. The existing path order stays (markup → Aurigny → Booking.com → the model → tour fallback → the plain draft); what changes is the shape each path returns:

- **schema.org markup:** reservations are grouped by `reservationNumber`; each group becomes one booking with one segment per reservation, in time order. Reservations without a number each become their own booking. The booking type is the shared reservation type (else `other`).
- **Aurigny:** all legs, one booking (they already come back as `bookings`; today only the first is saved).
- **Booking.com:** one stay booking, one segment, as now; a missing check-in time stays missing instead of being assumed.
- **The model:** the prompt asks for a `bookings` list, each with its own type, title, provider and reference and a `segments` list (each with the fields one booking has today, minus reference and provider). So a plain-text email with a hotel and a car under two references gives two bookings, as markup does. A reply with one booking object, or today's flat shape, is still read (as one booking, and as one segment). Each segment is repaired and validated as a booking is today; an invalid segment is dropped with a `segment-dropped` count in the log, and the booking survives if one segment does. A reply in today's flat shape is still read, as one segment. Zones, airport reconciliation, human dates and titles work per segment as now.
- **No assumed times:** `assumeTimes` goes; a date without a time stays date-only and the `time-assumed` reason is no longer produced (kept in the schema for old rows until the migration has cleared them, then removed).
- **Tour fallback:** a `tour` booking with one date-only `stay` segment from the printed start to end date, placed by the printed destination, as now but without invented 09:00/18:00 times. #760 replaces this with real stops.
- **Filing,** all in the email's one transaction with one log row:
  - each booking is checked for duplicates on its own; duplicates are skipped and the rest saved;
  - each insert has its own savepoint; a refused booking is dropped (counted as `refused=N` in the log line). Only if every booking is refused does the email fall back to the plain `other` draft (`unreadable`, `insert-refused`), as today;
  - the log row's outcome is `imported` when at least one booking was saved, `duplicate` when every one was a duplicate, `unreadable` as today; `booking_id` is the first saved booking, `booking_count` how many were saved; no new outcome values;
  - one push per email, counting saved bookings only: "Booking to check · <title>, <date>" for one, "3 bookings to check · <first title>, <date>" for more. None when nothing was saved.
  - The Forwarded emails list shows `booking_count` ("3 bookings") when it is more than one.
- Logs gain `bookings=N segments=N` on the extract line and `saved=N duplicate=N refused=N` on the file line; still never content.

### Dev sample data

The sample trips gain a return flight (one booking, two flight segments) and a short sample tour (a `tour` booking: a joining meeting with a time, three stays with day lines, one internal flight, one date-only transfer), dated from the sample trip's start as now. Safe on dev: seeding sends nothing, and dev's trip push switches are off by default, as today.

### Logging

- `[trips] created|updated — trip=… booking=… type=… segments=N`; `[trips] shifted — booking=… days=N`; segment ids only, never titles, places or lines.
- `[trip-reminders]` lines unchanged in shape; `item` is now a segment id.
- `[trips/mail] extract — … bookings=N segments=N segment_dropped=N`.
- Migration 016 reports its counts (bookings, segments, flags moved, times cleared) where the migration runner's output can show them (for example `RAISE NOTICE`, if `db/migrate.js` logs notices; else a one-off check query in the PR's test plan), so the dev run can be checked against the row counts.

### Tests

- Real PostgreSQL: migration 016 on a database with flat bookings of every type (ids kept, places, details and flags moved, `time-assumed` times cleared, sent claims still matching), and on an empty one; `schema.sql` re-applied after it changes nothing.
- Routes: create with segments, the replace (update, insert, delete, reorder, empty list refused, a foreign segment id refused), shift (range, flags cleared, `checkin_opens` moved), accept clearing every flag, `clear_flags` with segment fields, audit shapes.
- Reminders: timed segments only, a tour's stays never, per-segment claims, the summary's tour-day item and date-only lines, a multi-segment push title.
- `currentZone`: date-only starts and ends, a tour crossing a zone line.
- Filing: an email with one duplicate and one new booking, one refused and one saved, all refused; `booking_count` on a first read and a re-read.
- Reader: grouped markup (a return under one reference, a hotel plus a car under two), Aurigny's legs all saved, the model's segment list with one bad segment, a flat reply, no assumed times, one push per email with the count, duplicates per booking.
- Timeline grouping (Node, no DOM): stays covering a night, day lines on the right day, overlaps, date-only rows, flying west.
- Admin E2E trips section: a multi-segment booking created and edited (add, reorder, delete a segment), shift dates, a tour day's lines on the timeline, accept a multi-segment draft, edit a tour's day lines.

### Coordination

- **#759 (design refresh):** its spec's "next" card, gap rules and At a glance assume flat bookings. After #768 merges, update its spec for segments (the next card is the next timed segment; a tour day shows the day block) before building it.
- **#760 (PDFs):** builds on `extractBookings`' shape; its tour reader fills a `tour` booking with stays, day lines and travel segments.
- **#535 PR B (admin E2E to Playwright):** both touch the trips E2E section. #768 goes first (it blocks the release); PR B ports the updated section.

## Calls made for the builder (the owner may overrule)

- Segment kinds reuse the old booking types (a tour stop is a `stay`) rather than a separate stop/travel split; the booking type gains `tour`.
- Dates and times as separate `DATE` + nullable `TIME` columns.
- Day lines on the booking, keyed by day offset from its first day, not on stays (so days with no stay night, and changeover days, have one home). A stay covers its nights: start date to the night before its end date.
- Inside a `tour`, stays never push and are left out of the summary's check-in items; the tour-day item covers them.
- The model returns a list of bookings; mixed emails split by reference on every path.
- Partial filing: duplicates skipped and refused bookings dropped per booking; the whole email falls back only when every booking is refused; `trip_mail_log.booking_count` records how many were saved.
- Shift dates also moves `checkin_opens`.
- Migration keeps each booking's id as its segment's id, and turns assumed times into date-only.
- No reminder for a date-only segment; date-only items go in the morning summary.
- The tour-day summary item: `Day N · town · hotel · N planned`.
- Segment-list replace on save instead of per-segment endpoints; a separate Shift dates action.
- Different references in one email are separate bookings; same reference, one booking.
- Places gain city and country.
- Limits: 60 segments, 20 lines a day, 300 characters a line, shift within a year.
- #768 before #535 PR B; #759's spec updated after #768.

## Left to the builder

- How `schema.sql` guards the copy-and-drop so it is a no-op once done.
- The exact segment label wording for multi-segment push titles and timeline rows.
- Card layout and folding in the editor, within the existing styles and button variants.
- How the timeline decides a stay's place is a hotel rather than just a town (e.g. the reader sets a name only when it read a hotel).
- Query shapes and indexes for the per-segment reminder and zone queries.
