# Trip tracking and email forwarding — design

Issue #731, phase 1 of epic #734. Status: approved by the owner (2026-12-27), with push reminders added the same day.

**Build order (owner, 2026-12-27):** trips, hand-entered bookings, the map and every push reminder first; the email mail check last. The first real forward through the Namecheap alias bounced, so the mail-check stage starts only once a forward arrives and its `Authentication-Results` confirm the sender check (DMARC or aligned DKIM pass). If the Namecheap hop can't pass it, the fallback is forwarding to the site mailbox's plus-address (`<mailbox>+trips@…`), with the Outlook rule matching that address; the sender check is unchanged.

## Intent

The owner wants everything about a trip in one place instead of spread across emails and apps: bookings and addresses on one day-by-day timeline. They like TripIt's party trick, forwarding a booking confirmation email and having it appear on the trip, and want it in this phase alongside entering bookings by hand.

This phase is also what later phases build on: encrypted documents (#736) attach to trips and bookings, the friends-and-family area (#732) shows trips, live flight status (#733) updates flight bookings, and offline access (#735) stores trips on the phone.

## Goals

- Create, edit and delete trips; each trip has a name, dates and an optional note.
- Add bookings to a trip by hand: flights, trains and other transport, stays, car hire, activities and anything else, each with times, places, addresses, booking reference, provider and notes.
- See a trip as a day-by-day timeline in the trip's local times, and its places on a map, with each address opening directions on the phone.
- Forward a confirmation email to **the trips forwarding address** (an alias on andykeys.me) and, within a few minutes, see it as a draft booking on the matching trip, to check and accept.
- Get push reminders on the phone: before each booking, when flight check-in opens, a few days before a trip, today's bookings in the morning summary, and when a forwarded email has become a draft (or was rejected).

## Non-goals (this phase)

- Documents and email attachments (#736)
- Sharing with anyone (#732), flight status (#733), offline access (#735)
- Turning a trip into a public travel memory

## Anti-goals

- Booking emails or trip data reaching any third party beyond Outlook (where the mail already is) and OpenStreetMap (map tiles and place search the admin already uses). No email content to an external AI.
- Anyone but the owner adding to a trip: mail claiming to be from the owner but not provably so must never create anything.
- A forwarded email changing a trip without the owner's say: every email booking is a draft until accepted.
- Trip data on any public page, in public search, in the service worker cache or in logs.
- The forwarding address on GitHub (owner, 2026-12-27): it is never written in the repo, issues or PRs, so it isn't harvested for spam or used to probe the sender check. Code doesn't need it (the backend reads the `Trips` folder); docs say "the trips forwarding address" and the owner keeps the address itself.

## Constraints

- Stack and patterns as the rest of the admin: vanilla JS ES modules, Express routes with `resolveUser` + `authenticate` + a rate limiter, parameterised SQL, `validate` schemas, `audit()` on writes, `[trips]` / `[trips/mail]` log prefixes, `Cache-Control: no-store` (already set by `authenticate`).
- Database: migration `011` (the next free number on `dev` today; take the next free one if another lands first) plus the same SQL in `schema.sql`.
- CSP: map tiles and Nominatim are already allowed; Graph calls are server-side, so no CSP change is expected. Verify in the browser.
- This is a **security lane** (untrusted inbound mail, a new Graph permission, refresh token handling in `backend/utils/email.js`). Under docs/AI.md it must not overlap another lane touching the security core; #736 and #732 come after it. Today no other security lane is being built (#684 closed; #699 part 1 not started), so it can start now. It declares as its own: `backend/utils/email.js` (scope parameter only), `scripts/generate-outlook-refresh-token.js`, and the new trips files. #699 doesn't touch them, but if #699 starts while this is open, the two dev deploys and merges stay one at a time. #707 batches 6–7 wait until this merges.
- Online only (owner, 2026-12-27).

## Approaches considered (email forwarding)

1. **Poll a folder of the site's existing Outlook mailbox through Microsoft Graph** — chosen by the owner. No new service or cost; mail stays in Outlook. Needs `Mail.Read` (one re-consent) and drafts arrive within minutes, not instantly.

Running our own mail server on `ak-home-server` was also raised and ruled out: a home IP address can't send reliably (blocklists, no reverse DNS, ISP port blocks), receiving needs port 25 open on a changing IP, and an outage loses mail. The domain already uses Namecheap's free email forwarding (MX `eforward*.registrar-servers.com`), which gives the address without running anything.
2. A mail-forwarding service (Mailgun, Cloudflare Email Routing) posting each email to a webhook. Instant and a tidy address, but booking emails pass through another company, it adds an account, a public inbound endpoint and DNS changes.
3. Paste or share the email text into the trip page instead of forwarding. Simplest and safest, but not forwarding and clumsier from a phone. Could be added later; it would reuse the same extraction.

## Design

### Where it lives

A **Trips** card on the admin dashboard opening `admin/trips.html` (trip list, with drafts waiting to be checked shown at the top) and `admin/trip.html?id=…` (one trip: timeline, map, its drafts). Entry points stay thin (`resources/js/admin-trips-page.js`, `admin-trip-page.js`); logic in `resources/js/admin/trips/`. API under `/api/trips`.

### Data

One table for trips and one for bookings of every type (owner approved the shape):

- `trips`: id, name, start_date, end_date, note, created_at, updated_at.
- `trip_bookings`: id, trip_id (nullable: a draft that matched no trip), type (`flight`, `transport`, `stay`, `car`, `activity`, `other`), status (`confirmed` or `draft`), title, provider, reference, start and end as local date-time plus IANA time zone each (a flight leaves in one zone and lands in another), start and end place (name, address, lat, lng), notes, `details` JSONB for type-specific fields (flight number, airline, seat, terminal; room type; car pickup instructions), source (`manual` or `email`), source_message_id (unique when set, so the same email is never imported twice), created_at, updated_at.
- `trip_mail_log`: id (UUID, so it fits `notification_sends.item_id` for `trip-mail`), message id, received time, outcome (`imported`, `rejected`, `unreadable`, `duplicate`), reason, sender masked, booking id if any. No subject or body. Kept 90 days by the hourly retention job (#717 pattern).

The timeline sorts by start in UTC but shows each time in its own zone, with a day heading per local date.

### Email forwarding

**Path** (owner, 2026-12-27): the owner forwards a confirmation to the trips forwarding address, a Namecheap email-forwarding alias on andykeys.me, which passes it to the site's Outlook mailbox (`OUTLOOK_EMAIL`, used primarily by the site). An Outlook rule moves mail sent to that alias into a `Trips` folder; the backend reads only that folder. `Mail.Read` technically covers the whole mailbox; the owner accepted that because the mailbox is the site's own.

- **Receiving:** the backend checks the mailbox every 5 minutes (node-cron, `noOverlap`, registered from `server.js` like the other jobs) through Graph with `Mail.Read`, reading only the `Trips` folder. **Dev and prod both read it and both import every booking** (owner, 2026-12-27: both having the trip is fine). So neither server moves or changes mail: each reads messages received in the last 30 days and skips any whose message id is already in its own `trip_mail_log` (the same id is unique on `trip_bookings.source_message_id`). A fresh or reset database re-reads up to 30 days, which is harmless. Dev's push switches are off by default, so the owner isn't pushed twice. The folder is never emptied by the site; the owner can tidy it by hand.
- **Who may send:** a message is accepted only if it was forwarded by the owner: the `From` address is `ADMIN_EMAIL` or one listed in `TRIPS_ALLOWED_SENDERS` (optional, comma-separated) **and** Outlook's `Authentication-Results` header shows DMARC pass (or DKIM pass aligned with the From domain). SPF will fail after the Namecheap hop, so it is not used; DKIM normally survives forwarding. The builder confirms this with a real forward through the alias early, before building on it. Anything else is logged with the masked sender and the reason, recorded in `trip_mail_log` as `rejected` (so it isn't re-checked) and never read further.
- **Reading the booking**, in order:
  1. schema.org markup in the email HTML (JSON-LD or microdata: `FlightReservation`, `LodgingReservation`, `TrainReservation`, `RentalCarReservation`, `EventReservation` …), which many airlines, hotels and agents include.
  2. The local Ollama model (`OLLAMA_HOST` / `OLLAMA_MODEL`, as `aiGenerate.js` uses) with the email's text, asked for JSON in the booking shape; output validated against the same schema as hand entry, with anything invalid dropped. **No Anthropic fallback** for email content: `generateWithAI()` in `aiGenerate.js` falls back to Anthropic by itself, so the extractor calls Ollama directly (sharing only the host/model settings), never through that function.
  3. Neither works: a draft with the email's subject as its title and type `other`, for the owner to fill in.
- **Untrusted input:** the email text goes to the model as data in a fixed prompt; the model's output is only ever parsed as JSON and validated, never followed. Links from emails are stored as plain text and never fetched by the server.
- **Matching a trip:** the draft joins the trip whose dates cover the booking's start (if more than one, the shortest); otherwise it waits in the unfiled drafts list, where the owner can add it to a trip or start a new trip from it.
- **Accepting:** the owner checks a draft, edits anything wrong, and accepts it (status becomes `confirmed`) or deletes it.

### Push reminders

Owner, 2026-12-27: all five kinds below, each with its own switch, and every lead time configurable with these defaults. They build on the #549 part 3 reminder system rather than a new one:

| Kind (`notification_sends.kind`) | When | Push says (example) | Default lead |
|---|---|---|---|
| `trip-booking` | lead time before each **confirmed** booking's start | "Flight BA123 · Gatwick 14:05" | flights 3 h, everything else 1 h |
| `trip-checkin` | when check-in opens for each confirmed flight | "Check-in open · BA123 tomorrow 14:05" | 24 h before departure, unless the flight has its own check-in time |
| `trip-upcoming` | at the morning summary time, N days before a trip's start date | "Lisbon in 3 days · 2 bookings" | 3 days |
| `trip-mail` | as soon as the mail check imports a draft, or rejects an email | "Booking to check · Hotel X, 12 Mar" / "Trips email rejected · sender check failed" | none (immediate) |
| morning summary line | in the existing summary | "Trips: Flight BA123 14:05, Hotel X check-in" | bookings starting in the 24 h after the summary |

- **Where it runs:** the existing every-minute tick (`utils/remindersJob.js`) gains `sendDueTripReminders(now)` in a new `utils/tripReminders.js`, following `utils/reminders.js`: plain functions, never throw, `[trip-reminders] sent|skipped|failed — kind=… count=… reason=…` logs with no titles. `trip-mail` is sent by the mail check itself, right after it files a message. The summary line is added in `buildSummaryMessage`; `trip-upcoming` goes at the summary time through the same path (folded into the summary when the summary is on, its own push when it is off, as held events are today).
- **Exactly once:** each send is claimed in `notification_sends` first (`claimSend`); migration 011 widens the `kind` CHECK. `item_id` is the booking id (trip id for `trip-upcoming`, booking or mail-log id for `trip-mail`); `for_date` is the UTC date of the moment the reminder is for. Editing a booking to a different day therefore gives a fresh reminder; a change within the same day doesn't resend one already sent.
- **The zone you're in** (owner, 2026-12-27: in this phase): every clock-time push (the morning summary, `trip-upcoming`, and the existing task reminders at their reminder time) follows the zone the owner is in, not always UK time. A new `currentZone(now)` in `utils/tripZone.js` decides it, in order:
  1. within a trip whose dates cover today: the zone of the latest confirmed booking that has started (its end zone once it has ended, so landing in Tokyo switches to Tokyo);
  2. that trip has no started booking yet: the start zone of its first booking;
  3. otherwise `Europe/London`.
  `ukClock` in `reminders.js` becomes `localClock(now, zone)`, and `for_date` for the summary and task reminders is the local date in that zone. The summary still goes at most once per `for_date`. Crossing zones can make one day's summary come early or late, or skip a day when flying east past midnight; at most one per local date is the guarantee, and a lost summary beats a duplicate. A task's due date and reminder time are read in the current zone (a 09:00 reminder rings at 09:00 where the owner is). Logs gain `zone=<IANA>` on each run.
- **Times in pushes** show the booking's local time, with its zone abbreviation when that zone isn't the current zone ("14:05 WET").
- **Catch-up:** a reminder missed by a tick (restart, deploy) is sent late as long as the booking hasn't started; never after its start. Drafts never get reminders. Lead times are compared in UTC (each booking has its own zone).
- **Settings:** on the admin Settings page next to the existing push switches, saved in `app_settings` through `utils/pushSettings.js` (`[data-push-setting]` controls, as now):
  - switches `push_trip_bookings`, `push_trip_checkin`, `push_trip_upcoming`, `push_trip_mail`, `push_trip_summary`: on by default on prod, off on dev (the existing rule, so a dev install doesn't double the owner's alerts);
  - lead times `push_trip_flight_lead_min` (default 180), `push_trip_other_lead_min` (60), `push_trip_checkin_lead_min` (1440), `push_trip_upcoming_days` (3). `pushSettings.js` learns whole-number values with a range check (minutes 5–10080, days 1–30); a junk value reads as its default, like the other keys.
- **Check-in time per flight:** an optional `checkin_opens` in the flight's `details` (local time in the departure zone), filled from the email when it says (`checkinUrl`/`checkinTime` in schema.org, or the model) or by hand; when set it wins over the default lead.
- **Privacy:** the payload is end-to-end encrypted, but it shows on the lock screen, so it carries the title, local time and place name only, never the booking reference, address or notes. Tapping opens `admin/trip.html?id=…`. The tap URL goes through the existing same-site check (`safe-path.js`).

### Map and addresses

Places use the admin's existing Leaflet map and Nominatim search (as `admin/travel.js` does). Hand-entered addresses can be looked up to a map point; email bookings are geocoded when accepted, not on import, so nothing about a draft leaves the server before the owner has seen it. Each address has a "Directions" link (a `geo:` / maps URL on the phone).

### Logging and audit

- `[trips] created|updated|deleted — trip=<id>` and the same for bookings; `audit()` on every write (ids and types, never titles, references or addresses).
- `[trips/mail] run — checked=N imported=N rejected=N unreadable=N duplicate=N ms=…` every run; `[trips/mail] rejected — reason=not-owner|auth-failed sender=<masked>`; `[trips/mail] extract — method=schema|model|none`; Graph errors with status and reason. Never subjects, bodies, references or addresses.
- A Stats page row for the mail check (last run, last result), like the other jobs.

### Setup

Owner steps, once (RUNBOOK): add the `trips` alias in Namecheap's email forwarding for andykeys.me, pointing at `OUTLOOK_EMAIL`; add the Outlook rule (sent to the alias → `Trips` folder); re-run the token script below. The owner's step-by-step instructions for the Namecheap alias, the Outlook rule and the header check go in the RUNBOOK section, without the address itself.

- `scripts/generate-outlook-refresh-token.js` asks for `Mail.Read` as well as `Mail.Send` and `offline_access`; the owner runs it once and puts the new refresh token in `.env` on dev and prod. `getGraphAccessToken()` takes the scope it needs. Until the token has `Mail.Read`, the mail check logs `[trips/mail] not configured — reason=no-mail-read` once per boot and does nothing; trips still work by hand.
- RUNBOOK section: forwarding address, the folders, re-consent, what each log line means.

### Tests

Vitest for the routes (auth, validation, `no-store`, audit), the sender check (headers that pass and fail), schema.org parsing on saved sample emails, model output validation (including hostile output), trip matching and duplicate handling; trip reminders (each kind due/not due/catch-up/never after start/drafts skipped, exactly-once on a double tick, custom lead times, the per-flight check-in time, junk settings falling back to defaults, payload never carries the reference); `currentZone()` (before, during, after a trip, multi-zone trips) and the summary and task reminders firing at local time abroad, including a zone change mid-day; dev and prod both importing the same message, and a reset database not duplicating; a DB test on the new tables; admin E2E for trip and booking CRUD and accepting a draft (with a fake mail source, no real mailbox), plus saving a lead time on Settings; `scripts/tests/Test-PRNNN.ps1`.

## Calls made for the builder (owner may overrule)

- `currentZone()` rules (latest started booking, then the trip's first booking, then UK), and that task reminders follow it too.
- `for_date` and the catch-up rule for trip reminders, and the range limits on lead times (minutes 5–10080, days 1–30).
- Trip reminder text: title, local time and place, never the reference.
- With the morning summary off, the trips summary line goes out on its own at the summary time, the same path as `trip-upcoming` and today's held events.
- Booking types: flight, transport (train, coach, ferry), stay, car, activity, other.
- Check every 5 minutes, reading the last 30 days; mail is never moved or deleted by the site.
- Mail log keeps outcomes only, 90 days; no email content is stored by the site.
- Drafts are geocoded only when accepted.
- Allowed senders: `ADMIN_EMAIL`, plus an optional `TRIPS_ALLOWED_SENDERS` list for other addresses the owner forwards from.

## Left to the builder

Page layout and styling within the admin's existing look; exact JSON shape of `details` per type; the model prompt; how many sample emails to test with (aim for at least one per type from a few providers).

