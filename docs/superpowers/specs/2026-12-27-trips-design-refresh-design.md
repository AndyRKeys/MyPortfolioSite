# Trips pages: design refresh (#759)

**Status:** draft for owner review, 2026-12-27
**Builds on:** #731 part A (PR #756). Its pages, API and data model are as described in `2026-12-27-trip-tracking-design.md`.
**Mockups (approved by the owner, "All of these look great"):** the Design canvas "Trips pages design ideas" (owner's private artifact; four artboards: phone trip page, phone trips list, desktop trip page, desktop trips list).

## Intent and why

The owner opens a trip in two different situations:

- **On the phone, on the road:** at a station, a gate or a hotel desk. They need what's next: when, where, the reference to show or quote, and how to get there. They need it big and in one tap.
- **On other devices, planning:** at a desk, building the trip. They need the whole trip at once: the timeline and map together, and what's still missing.

Part A's pages are one stacked column for both: the timeline, then the map, then the drafts, with nothing that answers "what's next" and nothing that points out gaps. This refresh gives each situation the layout the mockups show, on the same two pages.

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
- **Phone trips list:**
  1. "Trips" with a New trip button.
  2. "Now": the hero card (dark) with name, "Day 5 of 11", a progress bar, an inner "Next · in 1 h 40 min" box (time, title, place, reference), and "Open trip →".
  3. "Coming up": rows with name, dates, "in 3 months" and booking count.
  4. "Past trips (3)", folded.
  5. A dashed "To check (1)" box for drafts.
- **Desktop trip page:**
  1. "← All trips", the name, then "dates · 11 days · 9 bookings · zone", with Edit trip and Add booking buttons on the right.
  2. A row of gap notices.
  3. Two columns:
     - **Left:** the timeline. Day headings with their zone; each booking a card with time, zone tag, type badge, title, a details line (place, seat, reference) and an Edit button.
     - **Right:** the map card with a legend (flights and trains / stays / activities), then the At a glance box.
- **Desktop trips list:**
  1. "Trips" with New trip.
  2. The drafts strip.
  3. A grid of trip cards: name and status pill, dates, counts by type, and a grey box with the next booking (or "Nothing booked yet").
  4. "Past trips", folded.

The existing draft sections ("To check") keep their place: on the trip page, under the timeline; on the list, above the trips. Their behaviour is unchanged.

## Goals

1. **Phone trip page leads with what's next.** A large card for the next booking shows:
   - its type, title, local start and end times, places, and the details that matter for its type (seat, car or coach, terminal);
   - the reference with a **Copy** button;
   - **Directions** to its start place and a **Details** button (opens the existing booking editor).
   Below the card come a check-in note when one is due, the rest of today, then the rest of the trip as a compact list. The map sits behind a **Show map** button.
2. **Phone trips list** shows the trip in progress (else the next upcoming trip) as a hero card: name, "Day N of M" (or "In N days"), a progress bar and its next booking. Then trips coming up, past trips folded away (`<details>`), and anything to check.
3. **Planning trip page (wider screens)** puts the timeline and map side by side:
   - each booking type has a badge with a text label and a colour;
   - **gaps in the plan** are listed at the top;
   - an **At a glance** box sits under the map.
4. **Planning trips list** shows trips as cards: name, status pill, dates, booking counts by type, and the next booking (or "Nothing booked yet" / "Nothing else booked"). Past trips fold away. Gap rules are not computed for the list, only on the trip page (my call: they need every booking, and the list stays one query). "To check" on both lists means emailed drafts only.
5. **The current behaviour stays:** add, edit and delete trips and bookings; the booking editor, geocoding, zone labels, drafts and accept; deep links (`trip.html?id=`); the Christmas theme.

## Non-goals

- **Offline use on the road.** The service worker never caches admin pages or API replies (#549 rules). Offline trips is #735, later in the epic.
- **Suggesting which trip an emailed draft belongs to** (the mockup's "Add to Edinburgh in spring"). Drafts only exist from part B, so this lands with or after part B. Until then the list keeps today's draft section.
- **New booking types**, sharing a trip, or other people's trips (#732).
- **Drag-and-drop editing of the timeline.**
- **A real-time clock push.** The countdown updates on the page only.

## Anti-goals (a failure even if it works)

- **The phone page needs scrolling or a tap to find the next booking.**
- **Times shown in the wrong zone.** Every time stays local wall-clock in its booking's own zone, as in part A, with the zone label rules unchanged.
- **Gap notices that nag or are wrong.** A false "no stay booked" for a night spent on a flight is worse than no notice.
- **New libraries, a build step, or inline scripts or styles that break the CSP.**
- **Trip data in places part A keeps it out of:** logs, audit details, push payloads, search, the service worker cache.

## Constraints

- Vanilla JS ES modules and plain CSS in `resources/css/styles.css`, using the existing variables, so the Christmas theme recolours it. Leaflet is the only map library, as now.
- **Touch targets ≥ 44 px. Text contrast ≥ 4.5:1.** Type colours always come with a text label, never colour alone. Blue and orange are the two type colours (flights and trains / stays); everything else is grey.
- **Admin modules stay split by concern** (CLAUDE.md): entry points stay thin. New logic goes in `resources/js/admin/trips/` modules, pure helpers in `format.js` or a new `plan.js`, tested by `node --test`.
- **Dev sample data** (docs/AI.md rule): the Tokyo and Kyoto sample's train gets a seat and coach so the new fields show. One unbooked night is added to it so a gap notice shows on dev. The existing safety test keeps holding: nothing may make the samples send pushes.

## Approaches

The owner picked **option 1** of these on 2026-12-27:

1. **A follow-up issue and PR after #756 merges (picked).** #756 merges as reviewed. This refresh is its own design, plan and PR on top of it.
2. **Add it to #756.** The design lands in the first release, but #756 grows, needs a full new review, and its dev testing partly resets.
3. **Fold it into part B.** That mixes two unrelated changes, so it is harder to review and one blocks the other.

Within option 1, the layout approach is my call:

- **(a) One page per situation, responsive** (chosen). `trip.html` and `trips.html` stay single pages. CSS switches layout at a width breakpoint (narrow = phone, on the road; wide = planning). The "what's next" card renders on both but is largest and first on narrow screens.
- **(b) Separate phone pages.** Rejected: two pages to keep in step, and links would have to pick one.
- **(c) A mode toggle.** Rejected: an extra tap on the road, the very thing to avoid.

## How it works (decided)

### What's next (shared helper, `plan.js`)

- **The next booking:** the first confirmed booking whose end (or start, if it has no end) is after now, comparing true instants (local time + its zone).
- **In progress:** a booking that has started and not ended shows as **Now**, with "until 12:18".
- **Countdown text:**
  - under an hour: "in 40 min"
  - under a day: "in 1 h 40 min"
  - under a week: "Tomorrow 10:03" or "Fri 10:03"
  - later: "in 23 days"
- The page refreshes this every minute while open, and again on `visibilitychange` (my call).
- **No next booking:** the trip is over or has no bookings. The card says "Nothing else booked on this trip" with an Add booking button.

### Check-in

- **When it opens:** `details.checkin_opens` (local time in the departure zone) if set; otherwise departure minus the **flight check-in** lead time from Settings (`tripCheckinLeadMin`, 24 h by default). If settings can't be read, 24 h.
- **The phone note** shows for the next flight that hasn't departed, while its check-in opens within 7 days. Once open, it reads "Check-in is open for …".
- **"Check-in open"** in At a glance counts flights whose check-in has opened and that haven't departed.

### Day N of M and "today"

- "Today" for a trip page is the **date in the browser's zone**. On the road, the phone follows local time.
  - My call, over using the server's `currentZone`: the page is what the owner is looking at, so it shows their device's day. The server zone still drives pushes, unchanged.
- **"Later today" on the phone:** the bookings after the next one whose start falls on today's date in the browser's zone (instants converted to the browser zone). It is hidden when the trip hasn't started or has ended; the rest-of-trip list then holds everything.
- **Which trip is the hero on the lists:** a trip in progress; if several overlap, the one whose next booking is soonest. Otherwise the next upcoming trip, earliest start first.
- **Day N of M:** N = days since the trip's start date + 1. M = its length in days. It shows only while today is within the trip's dates; otherwise "In N days" or "Ended".

### Gaps in the plan (`plan.js`, shown on all widths, top of the trip page)

Two rules for now, each a short sentence that names the day or booking. Gaps show only for trips that haven't ended. A trip with no confirmed bookings gets a single "Nothing booked yet" in place of a notice per night.

- **A night with no stay:**
  - The nights run from the trip's start date to the day before its end date. Each night needs a confirmed stay whose local start date ≤ that night < its local end date. A stay with no end covers its start night only.
  - A night is **not** a gap if a confirmed flight or transport is under way over it: its start local date (in its start zone) ≤ that night and its end local date (in its end zone) > that night. Comparing each end's own local date is deliberate: a flight that lands the same evening needs a stay, and one that lands next morning doesn't.
  - A trip shorter than one night has no stay rule.
- **A flight with no seat:** a confirmed flight that hasn't departed and whose `details.seat` is empty.

No dismiss button (my call: the notice goes away when the gap is filled). Drafts never count. More rules can be added later as functions in the same list.

### At a glance (planning width; under the map)

- flights, and how many have check-in open now;
- nights booked out of nights;
- trains and other transport;
- the trip reminder lead times (read from `GET /api/push/settings`; that call is already used by Settings, admin-only and `no-store`). If it fails, the box leaves that line out.

### Booking details: trains get seat and coach

`transport` details gain two optional fields, `seat` and `coach` (≤ 200 characters each, like the flight fields).

- The booking editor shows them for transport.
- Existing rows keep `{}`.
- Validation lives in `validate.js` (`BookingDetailsSchemas.transport`).
- No migration: details is JSONB.

### Copy reference

- **How it copies:** `navigator.clipboard.writeText`, then the button says "Copied" for 2 s.
- **If the clipboard is refused:** the reference text is selected so the owner can copy it themselves.
- **Logging:** the reference is never logged.

### Directions

Reuses part A's `directionsLinks`, which gives `geo:` and OpenStreetMap links, never Google. On the phone the main button uses `geo:`, which opens the phone's map app. The OpenStreetMap link stays in Details.

### Map on the phone

- Hidden until **Show map**, so Leaflet and the tiles load only then.
- On wide screens it shows beside the timeline, as now, and is drawn on first view.

### Trips list data (API, additive)

`GET /api/trips` gains, per trip:

- `type_counts`: confirmed bookings by type;
- `next_booking`: the next confirmed booking's `id`, `type`, `title`, `start_local`, `start_tz`, `end_local`, `end_tz`, `start_place_name`, by the same "next" rule, computed in SQL from now.

The reference is not sent in the list, only on the trip page. Both fields are additive; existing keys don't change.

### Type badges

- flight: "Flight", blue
- transport: "Train" (or "Transport" when the title says nothing, my call), blue
- stay: "Stay", orange
- car: "Car", grey
- activity: "Activity", grey
- other: "Other", grey

The colours are CSS variables, so the Christmas theme can set its own.

### Observability

- **Server:** no new log lines beyond the existing `[trips]` request lines.
- **Client:** a failure to load settings for At a glance, or a refused clipboard, shows on the page and goes to the existing client error reporting only as a kind (`trips-glance-settings`, `trips-copy-refused`), never with trip data.

### Tests

- **`node --test`** (`scripts/tests/test-trips-format.mjs` or a new `test-trips-plan.mjs`):
  - the next-booking rule, including across zones and in progress;
  - countdown text;
  - Day N of M;
  - every gap rule, including an overnight flight covering a night, a stay with no end, and drafts ignored.
- **Vitest:**
  - route tests for the new list fields: counts, next booking, no reference in the list;
  - schema tests for transport `seat` and `coach`.
- **Admin E2E:** I20 is extended:
  - phone width (390 px): the next card shows first with a Copy button and Directions, and the map is hidden until Show map;
  - planning width: the timeline and map side by side, and a gap notice for an unbooked night in the E2E's own trip (I20 creates and deletes its own trip, as now; it does not rely on the dev sample data);
  - no console errors.
- **Admin CSP E2E:** Interaction 4 still loads the map (it clicks Show map on narrow widths).
- **Smoke test** `Test-PR<N>.ps1` for the new list fields.

## Left to the builder

- **Breakpoint:** the exact width (around 700 px), and spacing, sizes and shadows, matching the mockups and the existing admin card styles.
- **Markup structure and class names**, following `docs/STYLE_GUIDE.md`.
- **Countdown wording** beyond the forms above, kept in the same style.
- **Module split:** whether the next card and the gaps live in a new `next.js` or `plan.js` module, or beside the timeline, as long as the entry points stay thin.
