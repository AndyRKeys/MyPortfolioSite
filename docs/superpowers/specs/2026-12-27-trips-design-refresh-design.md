# Trips pages: design refresh (#759)

**Status:** approved by the owner, 2026-12-27. **Segments pass approved by the owner, 2027-01-02.**
**Builds on:** `dev` after #768 (trip → booking → segment, `2026-12-31-trip-segments-design.md`), #760 and #776 (PDFs and focused passes) and #772 (trips model settings). Part A (#756) was never merged alone; it reached `dev` inside #764.
**Mockups (approved by the owner, "All of these look great"):** the Design canvas "Trips pages design ideas" (owner's private artifact). Four artboards from 2026-12-27 (phone trip page, phone trips list, desktop trip page, desktop trips list), plus two added on 2027-01-02 for tour days: **A** (a tour day with nothing timed soon) and **B** (a tour day with a timed leg coming up). All six use made-up sample data.

### What the segments pass changed

The 2026-12-27 spec was written for flat bookings, one time span each. Since then every booking has become a list of 1–60 segments, each with its own local dates, an optional time and a zone, and a tour is one booking holding stays, travel and day lines. This pass:

- reads "what's next", check-in, gaps and At a glance from **segments**, while the reference, status and title still come from the **booking**;
- adds **tour days**: a lead card for today's tour day (artboard A), and the 3-hour rule for when a timed segment takes over (artboard B);
- handles **date-only segments**, which get no countdown and no invented time;
- moves train `seat` and `coach` to **transport segment details**;
- changes the list API's `next_booking` to `next_segment`;
- adds a **Tour** badge;
- moves the "Add to …" suggestion for drafts out, to **#761** (owner's choice, 2027-01-02).

Sections that change are marked *(segments pass)*.

## Intent and why

The owner opens a trip in two different situations:

- **On the phone, on the road:** at a station, a gate or a hotel desk. They need what's next: when, where, the reference to show or quote, and how to get there. They need it big and in one tap. On a tour, most days have nothing timed; what they need then is today's town, tonight's hotel and what the day holds.
- **On other devices, planning:** at a desk, building the trip. They need the whole trip at once: the timeline and map together, and what's still missing.

Today's pages are one stacked column for both: the timeline, then the map, then the drafts, with nothing that answers "what's next" and nothing that points out gaps. This refresh gives each situation the layout the mockups show, on the same two pages.

## The mockups, in words

The canvas is private to the owner, so this is what each artboard shows, top to bottom.

- **Phone trip page:**
  1. A dark header with "All trips", the trip name, and "Day 5 of 11 · Times in Kyoto time (GMT+9)".
  2. A "Next · in 1 h 40 min" label.
  3. The next card: type icon and label (Train), title, big start → end times, from → to places, chips for car and seat, the reference with Copy, and Directions (filled) and Details (outline) buttons.
  4. An orange note: "Check-in for <flight> home opens in 5 days, Wed 21:55 Tokyo time".
  5. "Later today": rows with time, a coloured dot, title and a place or reference line.
  6. "Rest of the trip": rows with day and time, dot and title.
  7. Two buttons: Show map and Add booking.
- **Phone, tour day, nothing timed soon (A)** *(segments pass)*:
  1. The same header; its day count is the **trip's** ("Day 7 of 15").
  2. A "Today · Tour day 6 of 13" label. This count is the **tour's**.
  3. The tour day card: Tour icon and label, the booking title, the town in big type, "Tonight: <hotel>", the day's lines as a list, "Tour reference" with Copy, and "To the hotel" (filled) and Details buttons.
  4. One "Next timed" line: the next timed segment, its day and time, and "in 2 days".
  5. "Rest of the tour": a row per remaining tour day (day number and weekday, town, hotel or first line). Later days may fold into one row ("Days 10–13 · 4 more days").
  6. "After the tour": the trip's segments after the tour ends.
  7. Show map and Add booking.
- **Phone, tour day, timed leg coming up (B)** *(segments pass)*:
  1. The same header.
  2. "Next · in 1 h 10 min", then the usual next card for the tour's internal flight, labelled "Flight · part of your tour", with the tour's reference.
  3. "Today on the tour · Day 8 of 13": a compact day block with town, tonight's hotel and the day's lines.
  4. "Rest of the trip", then the two buttons.
- **Phone trips list:**
  1. "Trips" with a New trip button.
  2. "Now": the hero card (dark) with name, "Day 5 of 11", a progress bar, an inner "Next · in 1 h 40 min" box (time, title, place, reference), and "Open trip →". *(Segments pass: the list carries no reference, see "Trips list data"; the inner box shows time, title and place.)*
  3. "Coming up": rows with name, dates, "in 3 months" and booking count.
  4. "Past trips (3)", folded.
  5. A dashed "To check (1)" box for drafts.
- **Desktop trip page:**
  1. "← All trips", the name, then "dates · 11 days · 9 bookings · zone", with Edit trip and Add booking buttons on the right.
  2. A row of gap notices.
  3. Two columns:
     - **Left:** the timeline. Day headings with their zone, and a card per row with time, zone tag, type badge, title, a details line (place, seat, reference) and an Edit button. *(Segments pass: rows are today's per-segment rows from `buildDays`, with stay nights and a tour's day lines, restyled.)*
     - **Right:** the map card with a legend (flights and trains / stays / activities), then the At a glance box.
- **Desktop trips list:**
  1. "Trips" with New trip.
  2. The drafts strip.
  3. A grid of trip cards: name and status pill, dates, counts by type, and a grey box with the next segment (or "Nothing booked yet").
  4. "Past trips", folded.

The draft sections ("To check", with review flags and the Check view) and the Forwarded emails section keep their place and behaviour: on the trip page under the timeline, on the list above the trips. The refresh restyles their container only.

## Goals

1. **The phone trip page leads with what matters now.** The lead card is chosen by the rule in "The lead card" below. It is one of:
   - a **next card** for a segment, showing its kind, the booking title, local start and end times (or "All day"), places, the details that matter for its kind (flight number, seat, terminal; coach and seat), the booking's reference with **Copy**, **Directions** to its start place and **Details** (opens the booking editor at that segment);
   - a **tour day card** for today's tour day.

   Below it come a check-in note when one is due, the rest of today, then the rest of the trip as a compact list. The map sits behind a **Show map** button.
2. **The phone trips list** shows the trip in progress (else the next upcoming trip) as a hero card: name, "Day N of M" (or "In N days"), a progress bar and its next segment. Then trips coming up, past trips folded away (`<details>`), and anything to check.
3. **The planning trip page (wider screens)** puts the timeline and map side by side:
   - each type has a badge with a text label and a colour;
   - **gaps in the plan** are listed at the top;
   - an **At a glance** box sits under the map.
4. **The planning trips list** shows trips as cards: name, a status pill worked out from the dates (In progress, Upcoming or Ended, with no new column; my call), dates, confirmed booking counts by type, and the next segment (or "Nothing booked yet" / "Nothing else booked"). Past trips fold away. Gap rules are not computed for the list, only on the trip page (my call: they need every segment, and the list stays one query). "To check" on both lists means emailed drafts only.
5. **Current behaviour stays:**
   - add, edit and delete trips and bookings;
   - the booking editor with its segment cards, Days and Shift dates;
   - geocoding, zone labels, drafts, review flags and Accept;
   - Forwarded emails, Check now and Read again;
   - deep links (`trip.html?id=`) and the Christmas theme.

## Non-goals

- **Offline use on the road.** The service worker never caches admin pages or API replies (#549 rules). Offline trips is #735.
- **Suggesting which trip a draft belongs to** (the mockup's "Add to Edinburgh in spring"), and grouping bookings into trips. That is #761 (owner's choice, 2027-01-02). The list keeps today's draft section and its "New trip from this" and "Add to trip".
- **Baggage allowances** (#765), **live flight status** (#733), **hotel details from Booking.com layouts** (#771).
- **New booking types or segment kinds**, sharing a trip, or other people's trips (#732).
- **Drag-and-drop editing of the timeline.**
- **A real-time clock push.** The countdown updates on the page only.
- **Changes to the mail reader.** It doesn't start reading train seat or coach in this issue (my call; a small follow-up if wanted).

## Anti-goals (a failure even if it works)

- **The phone page needs scrolling or a tap to find what's next,** or on a tour day, today's town and hotel.
- **Times shown in the wrong zone,** or a time shown for a date-only segment. Every time stays local wall-clock in its segment's own zone, with the zone label rules unchanged.
- **Gap notices that nag or are wrong.** A false "no stay booked" for a night spent on a flight, or a "no seat" for a tour's group flight, is worse than no notice.
- **A multi-day stay or car hire that sits as "Now" for days** and hides everything else.
- **New libraries, a build step, or inline scripts or styles that break the CSP.**
- **Trip data where the trips pages keep it out:** logs, audit details, push payloads, search, the service worker cache.

## Constraints

- Vanilla JS ES modules and plain CSS in `resources/css/styles.css`, using the existing variables, so the Christmas theme recolours it. Leaflet is the only map library, as now.
- **Touch targets ≥ 44 px. Text contrast ≥ 4.5:1.** Type colours always come with a text label, never colour alone. Blue marks travel (flights and transport), orange marks stays and tours, and everything else is grey.
- **Admin modules stay split by concern** (CLAUDE.md), and entry points stay thin. New logic goes in `resources/js/admin/trips/` modules:
  - pure helpers go in a new `plan.js` (no DOM), tested by `node --test`;
  - it reuses `days.js` (`nightsCovered`, `bookingDayNumber`, `bookingLastDate`) and `format.js` (`stayPlace`, `bookingSpan`, `zoneLabel`, `directionsLinks`) and doesn't copy them.
- **The backend twins stay in step.** `nightsCovered` and `bookingDayNumber` have twins in `backend/utils/tripSegments.js`. This refresh doesn't change either; if the builder has to, both change together.
- **Dev sample data** (docs/AI.md rule), all in the "Tokyo and Kyoto" sample:
  - the transport segment "Airport train to Kansai" gets a seat and coach, so the new fields show;
  - the "Hotel in Shinjuku" stay ends one day earlier (day 3, not day 4), so night 3 is unbooked and a gap notice shows on dev;
  - the sample already has a tour with day lines, a timed joining meeting and an internal flight with no seat, so tour days and the "no seat" exception show;
  - the existing safety test keeps holding: nothing may make the samples send pushes.

## Approaches

The owner picked **option 1** of these on 2026-12-27:

1. **A follow-up issue and PR after part A merges (picked).** This refresh is its own design, plan and PR.
2. **Add it to part A.** Rejected: it grows a reviewed PR and resets its dev testing.
3. **Fold it into part B.** Rejected: it mixes two unrelated changes.

Within option 1, the layout approach is my call:

- **(a) One page per situation, responsive** (chosen). `trip.html` and `trips.html` stay single pages, and CSS switches the layout at a width breakpoint: narrow is the phone on the road, wide is planning. The lead card renders on both widths but is largest and first on narrow screens.
- **(b) Separate phone pages.** Rejected: two pages to keep in step, and links would have to pick one.
- **(c) A mode toggle.** Rejected: an extra tap on the road, the very thing to avoid.

*(Segments pass.)* Segments change what the helpers read, not the approach. One sensible way remains: compute everything on the trip page from `GET /api/trips/:id`, which already returns each booking with its segments and their UTC instants, and compute the list's next segment in SQL.

## How it works (decided)

### Moments *(segments pass)*

`plan.js` turns a trip's **confirmed** bookings into **moments**, the things that can be "next". Drafts never count.

- **Flight, transport, activity and other segments** are one moment each. The moment has a span from its start to its end, so it can be **under way**.
- **Stay and car segments** are **two moments**: check-in and check-out, or pick-up and drop-off. Neither has a span. A stay or car hire is never "Now": that would sit on screen for days (anti-goal). This matches the mockup's "Check in: …" and "Check out: …" rows. A stay segment inside a tour adds no moments of its own, because the tour day card covers it.
- **Timed or date-only:** a moment is *timed* when its segment has that time (`start_time`, or `end_time` for check-out and drop-off). Its instant comes from the segment's `start_utc` / `end_utc`. A *date-only* moment has a local date and no instant. For ordering, it sorts at the start of that local date in its zone. It never gets a countdown or a clock time.
- **An end instant** (for "under way") exists only when the segment has an `end_time`. A timed start with a date-only end is under way until the end of its end date. With no end at all, the segment is a point in time and is never under way.

### The lead card *(segments pass; the 3-hour rule is the owner's pick, 2027-01-02)*

In order, the first rule that applies:

1. **Under way:** a timed moment with a span has started and not ended. It shows as a next card labelled **Now**, with "until 12:18". *(Ruling 23, 2027-01-02.)* A span under way for more than 24 hours comes after rule 2 instead: a timed moment within 3 hours leads (on a tour day too, with the compact tour block), the span stays in the rows, and it leads as Now only when nothing timed is that close.
2. **Within 3 hours:** the next timed moment starts within 3 hours (`LEAD_WINDOW_MIN = 180` in `plan.js`). It shows as a next card, "Next · in 1 h 10 min".
3. **Tour day:** today falls inside a confirmed booking that has day lines (a tour, or any booking with `days`), by `bookingDayNumber(booking, today)`. It shows as a tour day card (artboard A). With two such bookings (rare), the one with a stay covering tonight wins, then the earlier start.
4. **Otherwise** the next moment, timed or date-only, shows as a next card. A date-only moment reads "Today", "Tomorrow" or "Fri 14 Mar", with "All day" in place of times.
5. **Nothing left:** the card says "Nothing else booked on this trip", with an Add booking button.

**"Later today" shows under every lead card, the tour day card included** (my call, so nothing booked today is hidden). It holds today's later moments from every booking: the tour's timed travel and any separate booking that falls inside the tour, such as a day's car hire.

When rule 1 or 2 applies and today is also a tour day, a compact **"Today on the tour · Day N of M"** block follows the card (artboard B). A next card for a segment inside a tour is labelled "<Kind> · part of your tour".

**The tour day card** shows:
- the booking title;
- the town and hotel from `stayPlace` of the tour's stay covering tonight (the latest-placed one, as `buildDays` does);
- that day's lines;
- the booking's reference, labelled "Tour reference";
- **To the hotel**: directions to that stay's place, hidden with no map point;
- **Details**: opens the editor at Days.

With no stay tonight, the town line is left out and the day's lines lead. A "Next timed" line follows the card with the next timed moment of the whole trip, its day and time, and a countdown ("in 2 days"). The line is left out when there is none.

**The countdown text** is unchanged:
- under an hour: "in 40 min";
- under a day: "in 1 h 40 min";
- under a week: "Tomorrow 10:03" or "Fri 10:03";
- later: "in 23 days" (and "in 7 days" a week less an hour ahead, which is today's weekday again).

The page works out the lead card again every minute while open, and on `visibilitychange` (my call).

### Check-in *(segments pass)*

- **Which flights:** timed flight segments of confirmed bookings, tour flights included. This is the same set the check-in push uses (`dueCheckins` in `backend/utils/tripReminders.js`).
- **When check-in opens:** `details.checkin_opens` (local time in the departure zone) if set and valid. Otherwise departure minus the **flight check-in** lead time from Settings (`tripCheckinLeadMin`, default 1440 minutes). If settings can't be read, 24 h.
- **The phone note** shows for the next flight segment that hasn't departed, while its check-in opens within 7 days. Once open, it reads "Check-in is open for …".
- **"Check-in open" in At a glance** counts flight segments whose check-in has opened and that haven't departed.

### Day N of M and "today"

- **"Today"** for a trip page is the **date in the browser's zone**, so on the road the phone follows local time. My call, over using the server's `currentZone`: the page is what the owner is looking at. The server zone still drives pushes, unchanged.
- **"Later today" on the phone:** the moments after the lead card whose local date, converted to the browser zone, is today. It is hidden when the trip hasn't started or has ended; the rest-of-trip list then holds everything.
- **"Rest of the trip":** the remaining moments in order. *(Segments pass.)* While a tour is still to come or under way, its remaining days show as rows ("Day 7 · Wed · Isle of Skye · <hotel>"), in place of its individual moments. Timed travel inside the tour shows in its day's row ("07:40 flight to Kirkwall · <hotel>"). During a tour the section reads "Rest of the tour", and the moments after it sit under "After the tour" (artboard A). A separate booking that falls on a tour day (the sample's "Car hire for a day in Nara") is listed in that day's row, after the tour's own items, with its time and title (my call: one row per day keeps the list short, and nothing is dropped). The builder may fold a long run of later days into one row, as the mockup does, but only days with nothing from other bookings.
- **Which trip is the hero on the lists:** a trip in progress; if several overlap, the one whose next segment is soonest. Otherwise the next upcoming trip, earliest start first.
- **Day N of M (the trip):** N is days since the trip's start date plus 1, and M is its length in days. It shows only while today is within the trip's dates; otherwise "In N days" or "Ended".
- **Tour day N of M** *(segments pass)*: `bookingDayNumber(booking, today)` of `bookingDayNumber(booking, bookingLastDate(booking))`, the count the timeline already uses (`tourDayText`).

### Gaps in the plan *(segments pass; `plan.js`, on all widths, at the top of the trip page)*

Two rules for now, each a short sentence that names the day or the segment. Gaps show only for trips that haven't ended. A trip with no confirmed bookings gets a single "Nothing booked yet" in place of a notice per night.

- **A night with no stay:**
  - The nights run from the trip's start date to the day before its end date.
  - A night is covered when any confirmed booking has a stay segment whose `nightsCovered` includes it. Tour stays count.
  - A night is also covered when a confirmed **flight or transport segment** is under way over it: its local `start_date` ≤ that night < its local `end_date`, each date in its own end's zone, as stored. A segment with no `end_date` covers no night. Comparing each end's own local date is deliberate: a flight that lands the same evening needs a stay, and one that lands next morning doesn't.
  - A trip shorter than one night has no stay rule.
- **A flight with no seat:** a timed flight segment of a confirmed booking that hasn't departed and whose `details.seat` is empty. **Flight segments inside a tour booking are skipped** (my call: a tour's group flight often has no seat to choose, and a wrong nag is an anti-goal).

There's no dismiss button (my call): the notice goes away when the gap is filled. Drafts never count. More rules can be added later as functions in the same list.

### At a glance *(segments pass; planning width, under the map)*

- flights (flight segments, tour flights included), and how many have check-in open now;
- nights booked out of nights (covered by the gap rule's definition);
- transport segments;
- tours: "<title> · day N of M" while one is under way, else its dates;
- the trip reminder lead times, read from `GET /api/push/settings`. That call is already used by Settings, is admin-only and is `no-store`. If it fails, the box leaves that line out.

### Transport segments get seat and coach *(segments pass)*

- `SegmentDetailsSchemas.transport` in `backend/middleware/validate.js` gains two optional fields, `seat` and `coach`, up to 200 characters each like the flight fields. The combined `anySegmentDetails` shape (used for review-flag field names) picks them up.
- The segment card in `segment-editor.js` shows them for the transport kind.
- The timeline's details line shows them as "Coach 7 · Seat 12A".
- Existing rows keep `{}`. No migration: details is JSONB.

### Copy reference

- `navigator.clipboard.writeText` copies the reference, and the button then says "Copied" for 2 s.
- If the clipboard is refused, the reference text is selected so the owner can copy it by hand.
- The reference is never logged.
- The reference is the **booking's** *(segments pass)*, so every segment of a booking shows the same one.

### Directions

Reuses `directionsLinks`, which gives `geo:` and OpenStreetMap links, never Google. On the phone the main button uses `geo:`, which opens the phone's map app, and the OpenStreetMap link stays in Details. *(Segments pass.)* A next card points to the segment's start place. For check-out or drop-off, it points to the stay or car's start place (the hotel, the hire desk). The tour day card points to tonight's stay. The button is hidden when there's no map point.

### Map on the phone

- Hidden until **Show map**, so Leaflet and the tiles load only then.
- On wide screens it shows beside the timeline, as now, and is drawn on first view.
- Markers and dashed route lines stay per segment, as #768 made them.

### Trips list data *(segments pass; API, additive)*

`GET /api/trips` gains, per trip:

- `type_counts`: confirmed bookings by **booking** type, `tour` included;
- `next_segment`: computed in SQL from now over `trip_segment_times`, by a simpler rule than the trip page's. It takes the first segment of a confirmed booking that either:
  - starts after now (a date-only start counts from the start of its local date, in its zone); or
  - is a flight, transport, activity or other segment under way (a timed start ≤ now < a timed end).

  One under way for 24 hours or less comes first, then a timed start within 3 hours, then the rest by start (Ruling 23, as rule 1 above).

  It returns the booking's `id`, `type` and `title`, and the segment's `kind`, `start_date`, `start_time`, `start_tz`, `end_date`, `end_time`, `end_tz`, `start_place_name`, `start_utc` and `end_utc` (the instants; `end_utc` null with no end). The list fetches it again once a shown one has passed; until then it never reads "Now" for a stay or car hire, nor after its end. Check-out and drop-off are not considered on the list (my call: the list is a summary, and the trip page has the full rule).

The reference is not sent in the list, only on the trip page. Both fields are additive, and existing keys don't change. `booking_count` and `draft_count` stay.

### Type badges *(segments pass)*

The labels come from `BOOKING_TYPES` in `format.js`, so badges and the editor agree:

- flight: "Flight", blue
- transport: "Transport", blue (my call: the 2026-12-27 spec said "Train", but the app now calls this kind Transport everywhere, and a coach or ferry is also transport)
- stay: "Stay", orange
- tour: "Tour", orange
- car: "Car hire", grey
- activity: "Activity", grey
- other: "Other", grey

A row shows its **segment's** kind. A booking card, such as a draft or a list count, shows its **booking's** type. The colours are CSS variables, so the Christmas theme can set its own.

### Observability

- **Server:** no new log lines beyond the existing `[trips]` request lines. The list query's failure path is the existing `list` failure log.
- **Client:** a failure to load settings for At a glance, or a refused clipboard, shows on the page. It goes to the existing client error reporting only as a kind (`trips-glance-settings`, `trips-copy-refused`), never with trip data. So does a failed background fetch (`trip-refresh` on the trip page, which also says so in its status line; `trips-list-refresh` on the list, which keeps its cards).

### Tests

- **`node --test`** in a new `scripts/tests/test-trips-plan.mjs`, beside `test-trips-format.mjs`:
  - moments: one per travel or activity segment, two per stay or car, none for a tour's stays, date-only kept date-only;
  - the lead card rules in order: under way; within 3 hours (and at 3 h 1 min it is not); a tour day; a date-only next; nothing left; a compact tour block after a timed card;
  - a multi-day stay and a multi-day car hire are never "Now";
  - the countdown text;
  - trip Day N of M, and tour day N of M;
  - every gap rule, including: an overnight flight covering a night; a same-evening flight not covering one; a stay with no end; tour stays covering nights; a tour flight with no seat skipped; drafts ignored; a trip under one night;
  - check-in from `checkin_opens`, from the lead time, and with settings missing.
- **Vitest:**
  - route tests for the new list fields: counts by type (tour included), the next segment across zones, date-only, under way, a draft never picked, no reference in the list;
  - schema tests for transport `seat` and `coach`, and that a stay still refuses them;
  - dev seed tests (`tests/db/devSeed.db.test.js`) still pass with the changed Tokyo sample.
- **Admin E2E** (`backend/scripts/tests/test-admin-e2e.js`, I20, extended):
  - at phone width (390 px): the lead card shows first with a Copy button and Directions, and the map is hidden until Show map;
  - at planning width: the timeline and map sit side by side, and a gap notice appears for an unbooked night in the E2E's own trip (I20 creates and deletes its own trip, as now, and doesn't rely on the dev samples);
  - no console errors.

  If #535 PR B has moved I20 to Playwright first, the new steps go into its spec instead.
- **Admin CSP E2E** (`backend/tests/e2e/admin-csp.spec.js`, Interaction 4): it still loads the map, clicking Show map at narrow widths.
- **Smoke test** `Test-PR<N>.ps1` for the new list fields and the transport fields.

## Coordination *(segments pass)*

- **#535 PR B** ports the admin E2E to Playwright. Both touch I20. Whichever merges second ports or rebases the other's steps.
- **#761** (suggest trips) builds on this page's draft section later. This refresh leaves the draft section's behaviour alone so #761 has a stable base.
- **#774** (refused bookings from a multi-booking email) and **#778** (a live progress view for the mail check) touch the Forwarded emails section, not the layouts here.
- **The old plan** (`docs/superpowers/plans/2026-12-27-trips-design-refresh.md`) predates segments. It is rewritten from this spec before building.

## Left to the builder

**The mockups are readable by the builder.** The canvas is private to the owner, but the owner's Claude sessions can read its artboard sources (`project/*.dc.html` on "Trips pages design ideas") through the artifact tools. The sizes, colours, chip, notice and header styles to match are in those files.


- **Breakpoint:** the exact width (around 700 px), plus spacing, sizes and shadows, matching the mockups and the existing admin card styles.
- **Markup structure and class names,** following `docs/STYLE_GUIDE.md`.
- **Countdown and row wording** beyond the forms above, kept in the same style.
- **Module split:** `plan.js` for the rules; whether the lead card and gap notices are drawn in a new `next.js` or beside the timeline, as long as the entry points stay thin.
- **Folding later tour days** in "Rest of the tour": when and how many.
