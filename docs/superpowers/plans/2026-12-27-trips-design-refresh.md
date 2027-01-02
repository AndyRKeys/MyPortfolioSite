# Trips pages design refresh Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On the phone, the Trips pages lead with what matters now: the next segment, or today's tour day. On wider screens they become a planning view with gaps flagged. This follows the approved mockups and the spec's segments pass (#759).

**Architecture:** The same two pages (`admin/trips.html`, `admin/trip.html`) switch layout at a CSS width breakpoint.
- **Pure rules:** a new `resources/js/admin/trips/plan.js` (no DOM) turns a trip's confirmed bookings and their segments into *moments*. It chooses the lead card and builds the rest-of-trip rows, check-in, gaps and At a glance. It is tested with `node --test`.
- **Drawing:** two thin new modules draw the rules' results.
- **Backend:** `GET /api/trips` gains `type_counts` and `next_segment`, and transport segment details gain `seat` and `coach`.

**Tech Stack:** Vanilla JS ES modules, plain CSS (`resources/css/styles.css` variables), Leaflet (existing), Node/Express, PostgreSQL 16, zod, Vitest, `node --test`, the Puppeteer admin E2E (`backend/scripts/tests/test-admin-e2e.js`), the Playwright admin CSP spec.

**Spec:** `docs/superpowers/specs/2026-12-27-trips-design-refresh-design.md` (approved 2026-12-27; segments pass approved 2027-01-02). Read it first. "The mockups, in words" and "How it works (decided)" are the reference. The mockups' sources are the owner's private Design canvas "Trips pages design ideas" (`project/*.dc.html`), readable through the artifact tools in the owner's session; match their sizes, colours and styles.

**Branch:** `feature/issue-759-trips-pages`, from `dev` at 167ecb0. Work in a scratch clone, never in `~/MyPortfolioSite-dev`.

## Test runner

The host has no Node. Run everything in containers, from the clone's root (`$R`):

```bash
# once: install backend deps into the clone
docker run --rm -v "$R":/repo -w /repo/backend node:26-bookworm-slim npm ci
# unit tests (Vitest main config)
docker run --rm -v "$R":/repo -w /repo/backend node:26-bookworm-slim npx vitest run <files>
# node --test helpers
docker run --rm -v "$R":/repo -w /repo node:26-bookworm-slim node --test scripts/tests/test-trips-plan.mjs scripts/tests/test-trips-format.mjs
# DB tests: a throwaway PostgreSQL 16 on its own network, removed afterwards
docker network create t759 && docker run -d --rm --name t759-pg --network t759 -e POSTGRES_HOST_AUTH_METHOD=trust postgres:16
docker exec t759-pg sh -c 'until pg_isready -U postgres; do sleep 1; done; createdb -U postgres trips_test'
docker run --rm --network t759 -v "$R":/repo -w /repo/backend -e DB_HOST=t759-pg -e DB_PORT=5432 -e DB_NAME=trips_test \
  -e DB_USER=postgres -e DB_PASSWORD=unused node:26-bookworm-slim npx vitest run --config vitest.db.config.js <files>
docker stop t759-pg && docker network rm t759
```

Browser checks (E2E and CSP) run on a dev deploy of the branch, which the owner triggers from the Deploy page. Never run them against prod.

## Global Constraints

- **Dependencies and CSP:** no new libraries, no build step, no inline scripts or styles that break the CSP.
- **Thin entry points:** logic lives in `resources/js/admin/trips/` modules, and `admin-trip-page.js` / `admin-trips-page.js` stay thin.
- **Confirmed only:** drafts never count for next, check-in, gaps, At a glance or the list's `next_segment`.
- **Instants:** every comparison with "now" uses the segment's `start_utc` / `end_utc` from the API, never wall-clock strings. An untimed side's `*_utc` is 00:00 local on its date, as `trip_segment_times` gives it.
- **Date-only moments** never show a clock time or a countdown: "Today", "Tomorrow" or "Fri 14 Mar", with "All day".
- **"Today"** is the date in the browser's zone (`browserZone()` from `format.js`). Pushes are unchanged.
- **The 3-hour rule:** `LEAD_WINDOW_MIN = 180`. A timed moment takes the lead within 180 minutes of its start (at 180 it does, at 181 it doesn't).
- **Countdown forms** (exact):
  - under 60 min: `in 40 min`;
  - under 24 h: `in 1 h 40 min`;
  - under 7 days: `Tomorrow 10:03` or `Fri 10:03`;
  - else: `in 23 days`.
- **Refresh:** every 60 s and on `visibilitychange`.
- **Accessibility:** touch targets ≥ 44 px and text contrast ≥ 4.5:1. A colour always comes with a text label.
- **Badges:** labels come from `BOOKING_TYPES` in `format.js` ("Flight", "Transport", "Stay", "Tour", "Car hire", "Activity", "Other"). Colours:
  - `--trip-travel` (blue) for flight and transport;
  - `--trip-stay` (orange) for stay and tour;
  - `--trip-other` (grey) for the rest;
  - each colour is set in `:root` and in the Christmas theme block.
- **Breakpoint:** `700px`. Below it is the phone layout; at or above it is planning.
- **Privacy:**
  - The trips list never carries `reference`, `notes` or addresses.
  - References are never logged.
  - Client error reports carry only the kinds `trips-glance-settings` and `trips-copy-refused`.
  - Never write the trips forwarding address anywhere.
- **No copying:** never copy anything from a real trip email into code, tests or fixtures. Fixtures are made up.
- **Shared helpers:** reuse `nightsCovered`, `bookingDayNumber` and `bookingLastDate` (`days.js`), and `stayPlace`, `bookingSpan`, `dayLabel`, `zoneLabel`, `directionsLinks`, `browserZone`, `typeInfo` and `addDays` (`format.js`). Don't copy them. Don't change the backend twins in `backend/utils/tripSegments.js`.
- **Commits:** imperative messages, `Refs #759` in the body, footer `Co-Authored-By: <actual model name> <noreply@anthropic.com>`. No session links.

## Review Focus

1. **A phone abroad, a segment in another zone:** a phone in Tokyo with a London segment that has already started in UTC terms must not treat it as next. Test in Task 2: now 2027-02-12T01:00Z, browser zone Asia/Tokyo, a London activity starting 2027-02-12 00:30 local (00:30Z) and ending 02:00 local shows as `now`; one that ended at 00:45Z isn't a candidate.
2. **A segment outside the trip's dates:** the outbound flight the evening before `start_date`. Before the trip starts, the lead card is still that flight (within 3 h), `tripDay` says `{ kind: 'before', days: 1 }`, and the gap rule ignores the night before the trip. Test in Task 2.
3. **A tour's last day, with no stay tonight:** the tour day card leaves the town and hotel out and leads with that day's lines; `tourDayInfo(...).town === null`. Test in Task 2.
4. **A trip with only drafts:** `leadCard` gives `{ kind: 'none' }`, `findGaps` gives `[{ kind: 'empty' }]`, the list's `next_segment` is `null`, and nothing throws. Tests in Task 1 (DB) and Task 2.
5. **A car hire with a timed pick-up and a date-only drop-off:** the pick-up is a timed `start` moment, the drop-off a date-only `end` moment, and neither is ever `now`. Test in Task 2.

---

### Task 1: Backend: transport seat and coach, list fields, sample data

**Files:**
- Modify:
  - `backend/middleware/validate.js`: `SegmentDetailsSchemas.transport`, and the `anySegmentDetails` extend;
  - `backend/utils/trips.js`: `SELECT_TRIP` / `listTrips`;
  - `backend/scripts/seed-data.js`: the "Tokyo and Kyoto" sample;
  - `docs/DATABASE.md`: details keys;
  - `docs/RUNBOOK.md`: the trips section's list fields.
- Test:
  - `backend/tests/utils/tripSchemas.test.js`;
  - `backend/tests/db/trips.db.test.js`;
  - `backend/tests/routes/trips.test.js`;
  - `backend/tests/scripts/seed-data.test.js`;
  - `backend/tests/db/devSeed.db.test.js` (must still pass).

**Interfaces:**
- Produces:
  - `SegmentDetailsSchemas.transport = z.object({ seat: detailText, coach: detailText })`, both optional, ≤ 200 characters, unknown keys stripped as for the other kinds. `flagFitsKind('transport', 'details.seat')` is now true.
  - Each trip in `GET /api/trips` → `trips[]` gains:
    - `type_counts: { flight, transport, stay, car, activity, tour, other }`: confirmed bookings, integers, 0 when none;
    - `next_segment: null | { booking_id, booking_type, booking_title, kind, start_date, start_time, start_tz, end_date, end_time, end_tz, start_place_name }`: dates as `'YYYY-MM-DD'`, times as `'HH:MM'` or `null`.
  - The `next_segment` rule, in SQL from `now()` over `trip_segment_times`: the confirmed segment with the earliest `start_at` among those with `start_at > now()`, **or** of kind flight, transport, activity or other with `start_timed AND end_timed AND start_at <= now() AND end_at > now()`. An under-way segment comes before any future one. Ties go by booking `created_at`, then segment `position`.

- [ ] **Step 1: Write failing tests.**
  - **tripSchemas:**
    - a transport segment keeps `{ seat: '12A', coach: '7' }`;
    - either value over 200 characters is refused;
    - an unknown key is stripped;
    - a stay segment still strips `seat` and `coach`;
    - `flagFitsKind('transport','details.coach') === true`.
  - **trips.db** (`listTrips`), each case its own made-up trip:
    - `type_counts` counts confirmed bookings by type, tour included, and a draft flight adds nothing;
    - an under-way flight (started 1 h ago, lands in 1 h) is `next_segment` ahead of a stay check-in in 2 h;
    - across zones: a Tokyo segment at 09:00 local (00:00Z) is next ahead of a London one at 08:00 local the same date (08:00Z);
    - a date-only stay starting tomorrow is next when nothing timed is sooner, with `start_time: null`;
    - a stay under way over several nights is never next (its check-out isn't considered);
    - all segments ended → `null`;
    - only drafts → `null` (Review Focus 4);
    - no trip row contains the keys `reference`, `notes`, `start_address` or `end_address`.
  - **trips route:** `GET /api/trips` passes `type_counts` and `next_segment` through unchanged (mocked `listTrips`).
  - **seed-data:**
    - the "Airport train to Kansai" transport segment has `details: { seat: '12A', coach: '7' }`;
    - the "Hotel in Shinjuku" stay ends on day 3;
    - counting with the spec's night rule, the Tokyo sample has exactly one uncovered night, day 3.
- [ ] **Step 2: Run and see them fail.** Use the Test runner: unit `tests/utils/tripSchemas.test.js tests/routes/trips.test.js tests/scripts/seed-data.test.js`, DB `tests/db/trips.db.test.js`.
- [ ] **Step 3: Implement.**
  - **`type_counts`:** one grouped subquery, with the missing types filled with 0 in `listTrips` (a `TYPE_KEYS` list from `BOOKING_TYPES`).
  - **`next_segment`:** a `LEFT JOIN LATERAL (… ORDER BY under_way DESC, st.start_at, b.created_at, s.position LIMIT 1)`, returned as a nested object through `json_build_object` (null when no row). Times via `to_char(…, 'HH24:MI')`.
  - **Samples:** the train details, and the Shinjuku `end.day` from 4 to 3. Keep the seed comment's safety note true.
- [ ] **Step 4: Run and see them pass.** Run the same commands, then the whole DB suite and `tests/db/devSeed.db.test.js`.
- [ ] **Step 5: Docs.** `docs/DATABASE.md` lists transport `seat` / `coach`. The RUNBOOK trips section names the two list fields and says the list never carries references.
- [ ] **Step 6: Commit:** `feat(trips): add next segment and type counts to the trips list`.

### Task 2: `plan.js`: the rules

**Files:**
- Create: `resources/js/admin/trips/plan.js`, `scripts/tests/test-trips-plan.mjs`
- Modify:
  - `.github/workflows/workspace.yml`: run `node --test scripts/tests/test-trips-plan.mjs` after line 49;
  - `docs/TESTING.md`: the new file and its count, next to `test-trips-format.mjs` at lines 396 and 796.

**Interfaces:**
- Consumes: bookings in the `GET /api/trips/:id` shape (each with `type`, `status`, `title`, `reference`, `days`, `start_date` and `segments[]`, where a segment has `kind`, `start_date`, `start_time`, `start_tz`, `end_date`, `end_time`, `end_tz`, `start_utc`, `end_utc`, place fields and `details`). The test file reuses `test-trips-format.mjs`'s `seg` / `bk` fixture style.
- Produces. All pure. `now` is a `Date`, `zone` an IANA string, `today` a `'YYYY-MM-DD'`.
  - `LEAD_WINDOW_MIN = 180`
  - `todayIn(zone, now) -> string`
  - `buildMoments(bookings) -> Moment[]`, sorted by `at`, then booking and segment order. Each `Moment` is `{ booking, segment, role, timed, date, tz, at, until, inTour }`:
    - `role`: `'span'` for flight, transport, activity and other; `'start'` and `'end'` for a stay or car (an `end` only when the segment has an `end_date`). There are no moments for a stay segment inside a tour booking.
    - `timed`: that side has a time.
    - `date` and `tz`: that side's local date and zone.
    - `at`: that side's `*_utc` as a `Date`.
    - `until`: spans only. It is `end_utc` when there's an `end_time`, `end_utc` + 24 h when there's only an `end_date`, else `null`.
    - `inTour`: `booking.type === 'tour'`.
  - `tourDayInfo(booking, date) -> { booking, day, of, town, hotel, stay, lines } | null`. `town` and `hotel` come from `stayPlace` of the booking's latest-placed stay segment whose `nightsCovered` includes `date`, else `null`. `lines` are that day's `days[].lines`, or `[]`.
  - `activeTour(bookings, date) -> booking | null`: a confirmed booking with day lines (`type === 'tour'` or any non-empty `days`) whose `bookingDayNumber(booking, date)` is not null. If several, the one with a stay covering `date`, then the earliest `start_date`.
  - `leadCard(bookings, now, today) -> { lead, tourToday, nextTimed }`:
    - `lead` is one of `{ kind: 'now', moment }`, `{ kind: 'next', moment }`, `{ kind: 'tour', info }` or `{ kind: 'none' }`, chosen by the spec's five rules in order;
    - `tourToday` is `tourDayInfo(activeTour(...), today)` when `lead` is `now` or `next` and today is a tour day, else `null`;
    - `nextTimed` is the next timed moment after now, whatever the lead.
  - `countdownText(target, now, zone) -> string`: the Global Constraints forms.
  - `whenText(moment, now, zone) -> string`: the countdown for a timed moment, else "Today", "Tomorrow" or `dayLabel`'s short form ("Fri 14 Mar").
  - `tripDay(trip, today) -> { kind: 'during', n, m } | { kind: 'before', days } | { kind: 'after' }`
  - `laterToday(moments, lead, now, today, zone) -> Moment[]`: moments after the lead's moment (or after now for a tour lead) whose `at` falls on `today` in `zone`. It returns `[]` unless `tripDay` is `during`.
  - `restRows(bookings, moments, lead, later, now, today) -> { heading, rows, after }`:
    - `heading` is `'Rest of the tour'` while a tour is still to come or under way and today is inside it, else `'Rest of the trip'`;
    - each row is `{ kind: 'moment', moment }` or `{ kind: 'tour-day', booking, day, date, town, hotel, firstLine, items }`, where `items` holds every moment from any booking on that date;
    - `after` holds the moments after the tour's last day when `heading` is `'Rest of the tour'`, else `[]`;
    - the lead, the compact tour block's day and `later` are never repeated.
  - `checkinOpensAt(segment, leadMin) -> Date`: `details.checkin_opens` read as local time in `start_tz` when it matches `YYYY-MM-DDTHH:MM`, else `start_utc` minus `leadMin`. Use `leadMin ?? 1440`.
  - `checkinNote(bookings, now, leadMin) -> { segment, booking, opensAt, open } | null`: the next timed flight segment that hasn't departed, when its check-in opens within 7 days of now (or is open).
  - `findGaps(trip, bookings, now, today) -> Gap[]`, where a `Gap` is `{ kind: 'night', date }`, `{ kind: 'seat', booking, segment }` or `{ kind: 'empty' }`. The spec's rules: tour flights are skipped, `[]` once the trip has ended, and `[{ kind: 'empty' }]` with no confirmed bookings.
  - `nightsBooked(trip, bookings) -> { booked, total }`: the same night rule as `findGaps`.
  - `glanceCounts(trip, bookings, now, leadMin, today) -> { flights, checkinOpen, nights, transport, tour }`:
    - `flights` and `transport` count segments, tour flights included;
    - `nights` is `nightsBooked`;
    - `tour` is `{ booking, day, of }` while one is under way, `{ booking }` otherwise when the trip has one, else `null`.
  - `tripStatus(trip, today) -> 'in-progress' | 'upcoming' | 'ended'`
  - `heroTrip(trips, today, now) -> trip | null`: uses `next_segment` from Task 1, whose instant is worked out from its local date, time and zone, the same way as `zoneLabel`'s offset lookup (Intl).

- [ ] **Step 1: Write failing tests** in `test-trips-plan.mjs`. All fixtures are made up. Cases, with exact values:
  - **Moments:**
    - a flight gives one `span`;
    - a stay gives a `start` and an `end`;
    - a car hire with no end gives only a `start`;
    - a tour's stay gives none, and its flight gives a `span` with `inTour: true`;
    - a date-only activity gives `timed: false`.
  - **Lead rules, in order:**
    - under way: an activity 10:00–13:00 London with now 11:00 London gives `now`;
    - within 3 h: a flight at now + 180 min gives `next`;
    - at now + 181 min on a tour day, the lead is `tour`;
    - a date-only next (nothing timed, no tour) gives `next` with a date-only moment;
    - only ended segments give `none`;
    - a `next` lead on a tour day gives `tourToday.day === 6`.
  - **Never "Now":** a 5-night stay started yesterday isn't `now`; a 3-day car hire picked up yesterday isn't `now`. Review Focus 5: a timed pick-up with a date-only drop-off.
  - **Review Focus 1** (Tokyo phone, London segment), **2** (a flight the evening before the trip), **3** (a tour's last day, no stay), **4** (drafts only).
  - **Countdown:**
    - +40 min: `in 40 min`;
    - +100 min: `in 1 h 40 min`;
    - next day 10:03: `Tomorrow 10:03`;
    - +3 days 10:03: `Fri 10:03` (pick a `now` that makes it a Friday);
    - +23 days: `in 23 days`.
  - **whenText:** a date-only moment today reads `Today`, tomorrow `Tomorrow`, and on 2027-03-19 `Fri 19 Mar`.
  - **tripDay:** 8–18 Feb on 12 Feb gives `{ during, 5, 11 }`; on 5 Feb `{ before, 3 }`; on 19 Feb `{ after }`.
  - **Tour day:** a 13-day tour whose first segment is on 2027-04-09, on 2027-04-14, gives `day 6, of 13`, the town and hotel of the stay covering that night, and that day's lines.
  - **restRows:**
    - during a tour: heading `Rest of the tour`, one `tour-day` row per remaining day, a separate car hire on day 7 inside that day's `items`, and the flight home in `after`;
    - outside a tour: heading `Rest of the trip`, and no moment repeated from the lead or `later`.
  - **Gaps:**
    - an overnight flight LHR 2027-02-08 21:30 London → HND 2027-02-09 18:45 Tokyo covers the night of the 8th;
    - a 09:00 → 20:00 same-day flight covers nothing;
    - a stay with no end covers its start night only;
    - tour stays cover their nights;
    - a tour flight with no seat gives no gap;
    - a departed flight with no seat gives no gap;
    - drafts are ignored;
    - a trip under one night has no night rule;
    - an ended trip gives `[]`.
  - **Check-in:**
    - a flight in 5 days, with no `checkin_opens` and lead 1440, opens 4 days ahead with `open: false`;
    - a past `checkin_opens` gives `open: true`;
    - `leadMin` undefined uses 1440;
    - a departed flight gives `null`.
  - **glanceCounts** on the Tokyo-shaped fixture: `flights 3` (two legs plus the tour flight), `nights { booked: 9, total: 10 }` (with the one-night gap), `transport 2`.
  - **tripStatus and heroTrip:** two overlapping in-progress trips give the sooner `next_segment`; with none in progress, the earliest upcoming trip.
- [ ] **Step 2: Run and see it fail** (`node --test scripts/tests/test-trips-plan.mjs`): the module is missing.
- [ ] **Step 3: Implement `plan.js`.** No DOM. Import from `days.js` and `format.js`; don't copy them. One moment list feeds every function.
- [ ] **Step 4: Run and see both node test files pass.**
- [ ] **Step 5: Commit:** `feat(trips): add plan rules for the lead card, gaps and check-in`.

### Task 3: Trip page: lead card, gaps, At a glance, layout

**Files:**
- Create:
  - `resources/js/admin/trips/next-card.js`: the lead card (next / now / tour day), the compact tour block, the check-in note, Later today and the rest rows;
  - `resources/js/admin/trips/glance.js`: gap notices and the At a glance box.
- Modify:
  - `admin/trip.html`: containers and `#trip-show-map`;
  - `resources/js/admin/trips/trip.js`: wiring, settings, refresh;
  - `resources/js/admin/trips/timeline.js`: the type badge, and transport `Coach 7 · Seat 12A` in `metaParts`;
  - `resources/js/admin/trips/map.js`: lazy first draw;
  - `resources/js/admin/trips/segment-editor.js`: `seat` / `coach` inputs for the transport kind;
  - `resources/css/styles.css`: the Trips block.

**Interfaces:**
- Consumes: Task 2's exports; `directionsLinks`, `zoneLabel`, `typeInfo`, `browserZone`; `GET /api/push/settings` (`tripCheckinLeadMin`, `tripFlightLeadMin`, `tripOtherLeadMin`); the existing editor opener `open(booking, 'edit', at)` in `trip.js`, where `at` is a segment id or `'days'`.
- Produces:
  - `renderLead(container, { bookings, now, today, zone, leadMin, onDetails }) -> void`, where `onDetails(booking, at)` is called;
  - `renderGaps(container, gaps) -> void`;
  - `renderGlance(container, { trip, bookings, now, today, settings }) -> void`, where `settings` is `null` when it couldn't be read;
  - DOM ids and classes: `#trip-lead`, `#trip-gaps`, `#trip-glance`, `#trip-show-map`, `.trip-copy-ref`, `.trip-type-badge`, `.trip-tour-today`, `.trip-rest`.

- [ ] **Step 1: `trip.html`.** Add the containers:
  - phone order: header, `#trip-lead` (the card, then `.trip-tour-today`, the check-in note, Later today, `.trip-rest`), then the Show map / Add booking row;
  - wide order: header, `#trip-gaps`, then two columns (`#trip-timeline` | `#trip-map` over `#trip-glance`);
  - the drafts section and the Forwarded emails list stay where they are.
- [ ] **Step 2: `next-card.js`.**
  - **Next / now card:**
    - kind badge, booking title, big local times (or `All day`) and places;
    - chips: flight number, seat and terminal for a flight; coach and seat for transport;
    - the booking reference with **Copy**, labelled `Tour reference` when `inTour`;
    - **Directions**: the first `geo:` link for the segment's start place (for an `end` moment, the stay or car's start place), hidden with no point;
    - **Details**: `onDetails(booking, segment.id)`;
    - the label reads `<Kind> · part of your tour` when `inTour`.
  - **Tour card:**
    - `Today · Tour day N of M`, the booking title, the town in large type, `Tonight: <hotel>` and the lines;
    - `Tour reference` with **Copy**;
    - **To the hotel**: a `geo:` link to the stay, hidden with no point;
    - **Details**: `onDetails(booking, 'days')`;
    - then the `Next timed · <when>` line, left out when `nextTimed` is null.
  - **None:** `Nothing else booked on this trip` plus Add booking.
  - **Copy:** `navigator.clipboard.writeText`, then "Copied" for 2 s. If it is refused, select the reference text and report `trips-copy-refused` through the existing client error reporter.
  - **Rows open the editor:** every Later today and rest row is a `<button>` that opens the editor at its segment (a tour-day row opens Days). On the phone the timeline is hidden, so this is how editing still works there.
- [ ] **Step 3: `glance.js`.** Gap sentences, written exactly:
  - `No stay booked for the night of Thu 11 Feb`
  - `<booking title> has no seat yet` (with the leg `A → B` when the booking has several flight segments)
  - `Nothing booked yet`

  At a glance lines: `Flights: 3 · check-in open for 1`, `Nights booked: 9 of 10`, `Transport: 2`, the tour line (`<title> · day 6 of 13`, or its dates), and the reminder lead times. If settings failed, leave that line out and report `trips-glance-settings`.
- [ ] **Step 4: `trip.js`.**
  - Fetch the settings once (failure gives `null`).
  - On every load, render the lead, gaps and glance.
  - Re-render the lead every 60 s and on `visibilitychange`, working out `today` again each time.
  - The map draws at load when the window is ≥ 700 px wide; otherwise only after `#trip-show-map` (Leaflet and the tiles load then).
- [ ] **Step 5: Editor and timeline.**
  - `segment-editor.js` shows `Seat` and `Coach` inputs for the transport kind (the same input pattern as the flight's seat).
  - `timeline.js` shows the badge (`.trip-type-badge`, the segment's kind label) and the transport meta.
- [ ] **Step 6: CSS.**
  - Below 700 px: `#trip-lead` first and large, `#trip-timeline` hidden, and `#trip-map` hidden until shown.
  - At ≥ 700 px: two columns via flex-wrap (timeline `flex: 999 1 560px`, side `flex: 1 1 380px`), with `#trip-lead` above the timeline at normal size.
  - The badge variables in `:root` and the Christmas block.
  - Match the canvas's artboards: the dark header, the card's coloured top border, pill chips and the orange check-in note.
- [ ] **Step 7: Check.** Run `node --check` on each changed file, the node tests, and the unit suite for the segment schema. The browser checks run in Task 5.
- [ ] **Step 8: Commit:** `feat(trips): lead the trip page with what's next or today's tour day`.

### Task 4: Trips list: hero, cards, past trips folded

**Files:**
- Modify: `admin/trips.html`, `resources/js/admin/trips/list.js`, `resources/css/styles.css`

**Interfaces:**
- Consumes: Task 1's `type_counts` and `next_segment`; Task 2's `heroTrip`, `tripDay`, `tripStatus`, `countdownText`, `todayIn`; `typeInfo`.
- Produces: DOM ids `#trips-hero`, `#trips-grid`, `#trips-past` (a `<details>`). Each card links to `tripUrl(id)`.

- [ ] **Step 1: Markup and drawing.**
  - **Hero card** (`heroTrip`): name, `Day N of M` or `In N days`, a progress bar (`n / m`, with an `aria-label`), and an inner next box (the segment's time or `All day`, the booking title, the place; no reference) with its countdown. Then `Open trip →`.
  - **Cards:**
    - name;
    - the status pill from `tripStatus`: `In progress`, `Upcoming` or `Ended`, with its own text colour and a label, never colour alone;
    - dates;
    - counts by type, skipping zeros, each with its label (`2 Flight · 1 Tour`);
    - the next segment, or `Nothing booked yet` (no confirmed bookings) or `Nothing else booked`.
  - **Past trips:** in the `<details>`, newest first.
  - **Drafts** ("To check") and **Forwarded emails** stay where they are, unchanged.
- [ ] **Step 2: CSS.** The hero is dark, using the header background variable. Cards sit in `grid-template-columns: repeat(auto-fill, minmax(320px, 1fr))`, one column below 700 px.
- [ ] **Step 3: Check.** `node --check` passes, and so do the node tests.
- [ ] **Step 4: Commit:** `feat(trips): show trips as cards with the current trip first`.

### Task 5: E2E, CSP check, smoke test and docs

**Files:**
- Modify:
  - `backend/scripts/tests/test-admin-e2e.js`: I20, a new step group `I20 (q)` after the existing ones (the block starts near line 3122);
  - `backend/tests/e2e/admin-csp.spec.js`: Interaction 4 clicks `#trip-show-map` when the map is hidden;
  - `docs/TESTING.md`, `docs/RUNBOOK.md` (the trips section), `docs/CHANGELOG.md` (Unreleased, `#759:`);
  - `CLAUDE.md` and `README.md`, which list the trips modules: add `plan.js`, `next-card.js` and `glance.js`.
- Create: `scripts/tests/Test-PR<N>.ps1`. Name it after the PR number once the PR exists, as with earlier PRs.

- [ ] **Step 1: I20 (q).** Use its own new trip, deleted in `finally`, with dates 2099-05-10 to 2099-05-14:
  - a flight on 10 May 21:00 London to 11 May 08:00 Tokyo, no seat;
  - a stay for 11–12 May;
  - a tour from 12 to 14 May with day lines and one date-only stay, 12–13 May;
  - the night of 13 May left open.

  Checks:
  - **Phone width (390 × 844):** `#trip-lead` is the first card, with `.trip-copy-ref` and a `geo:` link; `#trip-map` is hidden until `#trip-show-map` is clicked, then visible.
  - **Clipboard rejected** (stub `navigator.clipboard.writeText` to reject): the reference text is selected, and there's no console error.
  - **Wide (1280 × 900):**
    - the map box's left edge is to the right of the timeline's right edge;
    - `#trip-gaps` contains `No stay booked for the night of Wed 13 May` and `has no seat yet`;
    - `#trip-glance` is visible with `Nights booked: 3 of 4`.
  - **Transport fields:** add a transport booking with seat `12A` and coach `7` through the editor; the timeline shows `Coach 7 · Seat 12A`.
  - **Trips list:** the trip's card shows `Upcoming` and its counts; at phone width `#trips-past` is a `<details>`.
  - No console errors. Check by listing, with no in-page 404 probes.

  If #535 PR B has already moved I20 to Playwright, add these as steps in its spec instead.
- [ ] **Step 2: CSP Interaction 4.** It clicks `#trip-show-map` when the map is hidden, so the tiles still load. The healthy count stays `interactions=4`.
- [ ] **Step 3: Smoke test `Test-PR<N>.ps1`.**
  - `GET /api/trips` has `type_counts` (seven keys) and `next_segment` on each trip, and no `reference` key anywhere in the response;
  - `PUT` on a throwaway trip's transport booking with seat and coach reads back the same;
  - `/admin/trips.html` and `/admin/trip.html` answer 200 with the CSP header;
  - logged out, the API answers 401.

  Use the `-BaseUrl` / `-Insecure` style of `Test-PR780.ps1`, and check that it parses with `pwsh`.
- [ ] **Step 4: Docs.**
  - **TESTING:** the new node test and count, the I20 (q) checks, the Interaction 4 change, and updated counts.
  - **RUNBOOK:** the phone and planning layouts, the lead rules and the 3-hour rule in plain words, the gap rules, and the list fields.
  - **CHANGELOG** entry.
  - The module lists in **CLAUDE.md** and **README.md**.
- [ ] **Step 5: Full check.** The full unit and DB suites and both node tests.
- [ ] **Step 6: Commit:** `test(trips): cover the refreshed Trips pages`.
- [ ] **Step 7: Push and open the PR to `dev`.** Use the full PR template, with `Refs #759` and never a closing keyword. Switch #759's label to `awaiting review` and give the owner a squash message. The owner deploys the branch to dev, where I20 (q) and the CSP spec run. Go through what they report before merging.
