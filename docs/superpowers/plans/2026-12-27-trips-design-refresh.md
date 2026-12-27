# Trips pages design refresh Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On the phone, the Trips pages lead with what's next; on wider screens, they become a planning view. This follows the approved mockups (#759).

**Architecture:** The same two pages (`admin/trips.html`, `admin/trip.html`) switch layout at a CSS width breakpoint.
- **Pure helpers:** a new `resources/js/admin/trips/plan.js` decides the next booking, countdown, day N of M, check-in, "later today" and plan gaps. They are tested with `node --test`.
- **Rendering:** thin new modules render the next card, the gaps and the at-a-glance box.
- **Backend:** `GET /api/trips` gains per-trip `type_counts` and `next_booking`, and transport details gain `seat` and `coach`.

**Tech Stack:** Vanilla JS ES modules, plain CSS (`resources/css/styles.css` variables), Leaflet (existing), Node/Express, PostgreSQL, zod, Vitest, `node --test`, Puppeteer admin E2E.

**Spec:** `docs/superpowers/specs/2026-12-27-trips-design-refresh-design.md`, approved. Read it first; its "The mockups, in words" section is the visual reference.

**Starts after:** #756 merges to dev. Before Task 1, merge `origin/dev` into this branch.

## Global Constraints

- **No new libraries, no build step, no inline scripts or styles that break the CSP.** Admin entry points stay thin; logic lives in `resources/js/admin/trips/` modules.
- **Times:** every time is local wall-clock in its booking's own zone. Comparisons between bookings and "now" use true instants (local time + IANA zone).
- **"Today" on these pages:** the date in the browser's zone. Pushes keep using the server's `currentZone`, unchanged.
- **Accessibility:** touch targets ≥ 44 px and text contrast ≥ 4.5:1.
- **Type badges:** each type badge has a text label and a colour:
  - flight "Flight", transport "Train", stay "Stay", car "Car", activity "Activity", other "Other";
  - blue for flight and transport, orange for stay, grey for the rest;
  - the colours are CSS variables, so the Christmas theme can override them.
- **Breakpoint:** about 700 px. Below it is the phone layout (on the road); above it is planning.
- **Privacy:** the trips list never carries `reference`, `notes` or addresses. References are never logged. Client error reports carry only the kinds `trips-glance-settings` and `trips-copy-refused`, never trip data.
- **Gap rules** (exact):
  - **Night with no stay:** nights run from `start_date` to `end_date − 1`. A night D is covered by a confirmed stay with local start date ≤ D < local end date. A stay with no end covers its start night only. D is also covered by a confirmed flight or transport whose start local date ≤ D and whose end local date (in its end zone) > D.
  - **Flight with no seat:** a confirmed flight that hasn't departed and has an empty `details.seat`.
  - **Scope:** gaps show only for trips that haven't ended. Drafts never count. With no confirmed bookings, show one "Nothing booked yet" in place of per-night notices. A trip of one day has no stay rule.
- **Check-in opens at:** `details.checkin_opens` (in the start zone) if set; otherwise departure − `tripCheckinLeadMin` (1440 when settings can't be read).
  - **Phone note:** shown for the next not-yet-departed flight while its check-in opens within 7 days. Once open, it reads "Check-in is open for …".
- **Next booking:** the first confirmed booking whose end (or start, if it has no end) is after now. It counts as "Now" if it has started and not ended.
  - **Countdown:** under 1 h, "in 40 min"; under 1 day, "in 1 h 40 min"; under 7 days, "Tomorrow 10:03" or "Fri 10:03"; else "in 23 days".
  - **Refresh:** every 60 s and on `visibilitychange`.
- **Which trip leads the lists:** a trip in progress. If several are, the one whose next booking is soonest. Otherwise the next upcoming trip, earliest start first.
- **Dev sample data:** the Tokyo and Kyoto sample train gets `details.seat` and `details.coach`, and the sample trip gets one unbooked night. The existing "is safe on dev" test must still pass.
- **E2E:** I20 creates and deletes its own trips and never relies on the sample data.
- **Commits:** imperative messages, `Refs #759`, footer `Co-Authored-By: <model> <noreply@anthropic.com>`. Never write the trips forwarding address.

## Review Focus

1. **Phone abroad, booking in another zone:** a phone in Tokyo looking at a London booking. "Next", the countdown and "Later today" must use instants, not compare wall-clock strings. Test: `plan.js` with now = 2027-02-12T01:00Z, browser zone Asia/Tokyo, and a London booking at 2027-02-12T00:30 local London (00:30Z, already past) is not "next" (Task 2).
2. **The overnight flight that lands the same evening versus the next morning:** a false "no stay" notice is the worst failure. Test:
   - LHR 2027-02-08T21:30 London → HND 2027-02-09T18:45 Tokyo covers the night of the 8th;
   - a 09:00 → 20:00 same-day flight covers nothing (Task 2).
3. **A trip with only drafts, or no bookings:** a single "Nothing booked yet", no per-night spam, and no next card error. Test in Task 2 (gaps), plus a render check in Task 3.
4. **Clipboard refused** (an older browser, or the permission denied): the reference becomes selected text, the button says nothing wrong, and no reference reaches the logs. Test: the E2E stubs `navigator.clipboard.writeText` to reject and checks the selection (Task 5).
5. **A trip whose last booking has ended but whose end date is today:** the card says "Nothing else booked on this trip" and the gaps stay hidden only once the trip has ended. Test in Task 2.

---

### Task 1: Backend: trips list fields, transport seat and coach, sample data

**Files:**
- Modify: `backend/middleware/validate.js` (transport details), `backend/utils/trips.js` (`SELECT_TRIP` / `listTrips`), `backend/scripts/seed-data.js` (Tokyo and Kyoto sample), `docs/DATABASE.md` (details keys), `docs/RUNBOOK.md` §16 (list fields)
- Test: `backend/tests/utils/tripSchemas.test.js`, `backend/tests/routes/trips.test.js`, `backend/tests/db/trips.db.test.js`, `backend/tests/scripts/seed-data.test.js`

**Interfaces:**
- Produces:
  - `BookingDetailsSchemas.transport = z.object({ seat: detailText, coach: detailText })`.
  - Each trip in `GET /api/trips` → `trips[]` gains:
    - `type_counts: { flight, transport, stay, car, activity, other }`: confirmed bookings only, integers, 0 when none;
    - `next_booking: null | { id, type, title, start_local, start_tz, end_local, end_tz, start_place_name }`: the next confirmed booking by the Global Constraints rule, computed in SQL from `now()`.

- [ ] **Step 1: Write failing tests.**
  - **tripSchemas:** transport keeps `seat: '12A'` and `coach: '7'`, refuses either over 200 characters, and strips unknown keys.
  - **trips.db** (real PG, `listTrips`):
    - `type_counts` counts confirmed bookings only;
    - `next_booking` is the in-progress booking when one has started but not ended;
    - `next_booking` is otherwise the earliest future one across zones (a Tokyo booking at 09:00 local is before a London one at 08:00 local the same day);
    - `next_booking` is `null` when every booking has ended;
    - the list never contains the keys `reference`, `notes`, `start_address` or `end_address`.
  - **trips route test:** the response shape has both new keys.
  - **seed-data:** the sample train has `seat` and `coach`. The Tokyo sample has exactly one night with no stay and no overnight travel, computed with the same rule. "Is safe on dev" still passes.
- [ ] **Step 2: Run and see them fail.** Use the runner in the SDD workspace's `context.md` (`run-tests.sh main …` and `db …`).
- [ ] **Step 3: Implement.**
  - **List fields:** `type_counts` via one grouped subquery (`jsonb_object_agg`, with the missing types filled with 0 in JS). `next_booking` via a `LATERAL (… ORDER BY start instant LIMIT 1)`, using `start_local AT TIME ZONE start_tz` and `COALESCE(end_local AT TIME ZONE end_tz, start_local AT TIME ZONE start_tz) > now()`.
  - **Sample data:** add `details: { seat: '12A', coach: '7' }` to the train. To leave one night open, shorten the first hotel stay by a night.
- [ ] **Step 4: Run the tests and see them pass.** Then run the full DB suite.
- [ ] **Step 5: Commit:** `feat(trips): add next booking and type counts to the trips list`.

### Task 2: `plan.js`: the pure planning helpers

**Files:**
- Create: `resources/js/admin/trips/plan.js`, `scripts/tests/test-trips-plan.mjs`
- Modify: `.github/workflows/workspace.yml` (run the new test next to `test-trips-format.mjs`, line 49), `docs/TESTING.md`

**Interfaces:**
- Consumes: the booking shape from `GET /api/trips/:id` (`start_local`, `start_tz`, `end_local`, `end_tz`, `type`, `status`, `details`).
- Produces (all pure; `now` is a `Date`, `zone` an IANA string):
  - `instantOf(local, tz) -> Date`: wall-clock plus zone to an instant (Intl offset lookup; correct across DST).
  - `nextBooking(bookings, now) -> { booking, inProgress: boolean } | null`
  - `countdownText(target: Date, now: Date, zone) -> string`: the forms in Global Constraints.
  - `todayIn(zone, now) -> 'YYYY-MM-DD'`
  - `tripDay(trip, today) -> { kind: 'during', n, m } | { kind: 'before', days } | { kind: 'after' }`
  - `laterToday(bookings, next, now, zone) -> booking[]`
  - `checkinOpensAt(flight, leadMin) -> Date`
  - `checkinNote(bookings, now, leadMin) -> { flight, opensAt, open: boolean } | null`
  - `findGaps(trip, bookings, now) -> Array<{ kind: 'night', date } | { kind: 'seat', booking } | { kind: 'empty' }>`
  - `heroTrip(trips, today, now) -> trip | null`: uses `next_booking` from Task 1.

- [ ] **Step 1: Write failing tests** in `test-trips-plan.mjs`, with these exact cases:
  - `instantOf('2027-01-15T12:00', 'Europe/London')` → 2027-01-15T12:00Z and `instantOf('2027-07-01T12:00', 'Europe/London')` → 2027-07-01T11:00Z (never use 01:00–02:00 London on 2027-03-28: it doesn't exist).
  - **Review Focus 1** (a London booking already past is not next for a phone in Tokyo).
  - In progress: started at 10:03 Tokyo, ends 12:18 Tokyo, now 11:00 Tokyo → `{ inProgress: true }`.
  - **Countdown:**
    - +40 min → `in 40 min`
    - +100 min → `in 1 h 40 min`
    - next day 10:03 → `Tomorrow 10:03`
    - +3 days → weekday and time (`Fri 10:03`)
    - +23 days → `in 23 days`
  - **tripDay:** 8–18 Feb on 12 Feb → `{ during, 5, 11 }`; on 5 Feb → `{ before, 3 }`; on 19 Feb → `{ after }`.
  - **Review Focus 2** (an overnight flight covers the night; a same-day flight doesn't).
  - **Gaps:**
    - a stay with no end covers its start night only;
    - drafts are ignored;
    - a 1-day trip has no night rule;
    - no confirmed bookings gives `[{ kind: 'empty' }]`;
    - a departed flight with no seat gives no gap;
    - an ended trip gives `[]`.
  - **Review Focus 5** (last booking ended, end date today → `nextBooking` null and the gaps still evaluated).
  - **checkinNote:** a flight in 5 days with no `checkin_opens` and lead 1440 → opens 4 days ahead, `open: false`. With `checkin_opens` already past → `open: true`. A departed flight → null.
  - **heroTrip:** two overlapping in-progress trips → the sooner `next_booking`. No trip in progress → the earliest upcoming.
- [ ] **Step 2:** `node --test scripts/tests/test-trips-plan.mjs` fails because the module is missing.
- [ ] **Step 3: Implement `plan.js`.** No DOM. Reuse `localDate` and `localTime` from `format.js`.
- [ ] **Step 4:** both node test files pass.
- [ ] **Step 5: Commit:** `feat(trips): add planning helpers for next, countdown and gaps`.

### Task 3: Trip page: next card, gaps, at a glance, responsive layout

**Files:**
- Create: `resources/js/admin/trips/next-card.js` (the phone next card, check-in note, later today, rest of trip), `resources/js/admin/trips/glance.js` (gaps row and at-a-glance box)
- Modify:
  - `admin/trip.html`: new containers in the order of the spec's mockup description, plus a `#trip-show-map` button;
  - `resources/js/admin/trips/trip.js`: wire it up, the 60 s refresh, `visibilitychange`;
  - `resources/js/admin/trips/timeline.js`: type badge with label;
  - `resources/js/admin/trips/map.js`: lazy first draw;
  - `resources/js/admin/trips/format.js`: badge labels;
  - `resources/js/admin/trips/booking-editor.js`: transport `seat` and `coach` fields;
  - `resources/css/styles.css`: the Trips section, at the breakpoint.

**Interfaces:**
- Consumes: Task 2 helpers; `directionsLinks` and `zoneLabel` from `format.js`; `buildBookingEditor` for Details; `GET /api/push/settings` (`tripCheckinLeadMin`, `tripFlightLeadMin`, `tripOtherLeadMin`).
- Produces:
  - `renderNextCard(container, { bookings, now, zone, leadMin, onDetails }) -> void`
  - `renderGaps(container, gaps) -> void`
  - `renderGlance(container, { bookings, trip, now, settings }) -> void`
  - DOM ids: `#trip-next`, `#trip-gaps`, `#trip-glance`, `#trip-show-map`, `.trip-copy-ref`, `.trip-type-badge`.

- [ ] **Step 1:** add the containers to `trip.html`. Phone order is: header, next label and card, check-in note, later today, rest of trip, Show map / Add booking. Wide order is: header, gaps, two columns (timeline | map, glance).
- [ ] **Step 2:** `next-card.js`.
  - The card shows type badge, title, big times, places, chips (flight: seat, terminal; transport: coach, seat), the reference with **Copy**, **Directions** (first `geo:` link from `directionsLinks`) and **Details** (opens the editor).
  - **Copy:** `navigator.clipboard.writeText`, then "Copied" for 2 s. If it is refused, select the reference text and report `trips-copy-refused` through the existing client error reporter.
  - **No next booking:** "Nothing else booked on this trip" plus Add booking.
  - **Rows open the editor:** each "Later today" and "Rest of the trip" row is a `<button>` that opens the booking editor, so editing still works on the phone, where the timeline is hidden.
- [ ] **Step 3:** `glance.js` gap sentences. Write them exactly:
  - `No stay booked for the night of Thu 11 Feb`
  - `<title> has no seat yet`
  - `Nothing booked yet`
  - **At a glance** lines: flights (check-in open count), nights booked "9 of 10", trains and other transport, and the reminder lead times. If settings fail, omit that line and report `trips-glance-settings`.
- [ ] **Step 4:** in `trip.js`:
  - Fetch settings once.
  - Render the next card, gaps and glance on every load.
  - Re-render the next card every 60 s and on `visibilitychange`.
  - Draw the map on wide screens at load. On narrow screens, draw it only after `#trip-show-map` (Leaflet and tiles load then).
- [ ] **Step 5: CSS.**
  - Phone below ~700 px: the next card is first and large, the timeline is hidden in favour of the rest-of-trip list, and the map is hidden until shown.
  - Wide: a two-column flex-wrap (timeline `flex: 999 1 560px`, side `flex: 1 1 380px`).
  - Badge colour variables are defined in `:root` and the Christmas theme block.
- [ ] **Step 6:** `node --check` each changed file and run the node tests. The browser checks come in Task 5 (they run on a dev deploy).
- [ ] **Step 7: Commit:** `feat(trips): lead the trip page with what's next, flag gaps`.

### Task 4: Trips list: hero, cards and folded past trips

**Files:**
- Modify: `admin/trips.html`, `resources/js/admin/trips/list.js`, `resources/js/admin/trips/format.js`, `resources/css/styles.css`

**Interfaces:**
- Consumes: Task 1's `type_counts` and `next_booking`; Task 2's `heroTrip`, `tripDay`, `countdownText`, `todayIn`.
- Produces: DOM ids `#trips-hero`, `#trips-grid`, `#trips-past` (a `<details>`). Each card links to `tripUrl(id)`.

- [ ] **Step 1:**
  - **Hero card** (`heroTrip`): name, "Day N of M" or "In N days", a progress bar (n / m), the next booking (time, title, place; no reference: the list doesn't carry it) and "Open trip →".
  - **Cards:** name, status pill ("Day 5 of 11", "In 3 months", "Ended"), dates, counts by type (from `type_counts`), and the next booking or "Nothing booked yet" / "Nothing else booked".
  - **Past trips:** in the `<details>`, newest first, with counts.
  - **Drafts:** the section stays where it is now, unchanged.
- [ ] **Step 2:** CSS: hero dark (use the header-bg variable), cards in `grid-template-columns: repeat(auto-fill, minmax(320px, 1fr))`, one column on the phone.
- [ ] **Step 3:** `node --check`, and the node tests pass.
- [ ] **Step 4: Commit:** `feat(trips): show trips as cards with the current trip first`.

### Task 5: E2E, smoke test and docs

**Files:**
- Modify: `backend/scripts/tests/test-admin-e2e.js` (I20), `backend/scripts/tests/test-admin-e2e-csp.js` (Interaction 4 clicks Show map when narrow), `docs/TESTING.md`, `docs/RUNBOOK.md` §16, `docs/CHANGELOG.md` (Unreleased, `Refs #759` style: "#759:"), `README.md` / `CLAUDE.md` if they list trip modules
- Create: `scripts/tests/Test-PR<N>.ps1` (use a placeholder name until the PR exists, as in #756)

- [ ] **Step 1: I20 additions,** on its own new trip with an unbooked night and a flight with no seat, deleted in `finally`:
  - **Phone width (390 × 844):** `#trip-next` is the first card, has `.trip-copy-ref` and a `geo:` Directions link, and `#trip-map` is hidden until `#trip-show-map`.
  - **Clipboard rejected** (stub `navigator.clipboard.writeText` to reject): the reference text is selected, and no console error appears.
  - **Wide (1280 × 900):** timeline and map side by side (the map box's left > the timeline's right), `#trip-gaps` contains `No stay booked for the night of` and `has no seat yet`, and `#trip-glance` is visible.
  - **Trips list:** the new trip's card shows its counts. On phone width, `#trips-past` is a `<details>`.
  - No console errors (no in-page 404 probes: check by listing).
- [ ] **Step 2:** CSP Interaction 4 keeps `interactions=3` behaviour (#758). It clicks `#trip-show-map` if the map is hidden, so tiles still load.
- [ ] **Step 3: Smoke test.**
  - `GET /api/trips` has `type_counts` and `next_booking` on each trip, and no `reference` key anywhere in the list.
  - The pages answer 200 with the CSP.
  - Logged out, the API answers 401.
  - Check it parses with pwsh (context.md).
- [ ] **Step 4: Docs.**
  - **TESTING:** the new node test, the I20 checks, and the counts.
  - **RUNBOOK §16:** the phone and planning layouts, the gap rules in plain words, and the list fields.
  - **CHANGELOG** entry.
- [ ] **Step 5:** full main and DB suites, the node tests, `test-deploy-seed.sh`.
- [ ] **Step 6: Commit:** `test(trips): cover the refreshed Trips pages`.
