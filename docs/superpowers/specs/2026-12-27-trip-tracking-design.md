# Trip tracking and email forwarding — design

Issue #731, phase 1 of epic #734. Status: draft for the owner's approval (2026-12-27).

## Intent

The owner wants everything about a trip in one place instead of spread across emails and apps: bookings and addresses on one day-by-day timeline. They like TripIt's party trick, forwarding a booking confirmation email and having it appear on the trip, and want it in this phase alongside entering bookings by hand.

This phase is also what later phases build on: encrypted documents (#736) attach to trips and bookings, the friends-and-family area (#732) shows trips, live flight status (#733) updates flight bookings, and offline access (#735) stores trips on the phone.

## Goals

- Create, edit and delete trips; each trip has a name, dates and an optional note.
- Add bookings to a trip by hand: flights, trains and other transport, stays, car hire, activities and anything else, each with times, places, addresses, booking reference, provider and notes.
- See a trip as a day-by-day timeline in the trip's local times, and its places on a map, with each address opening directions on the phone.
- Forward a confirmation email to **the trips forwarding address** (an alias on andykeys.me) and, within a few minutes, see it as a draft booking on the matching trip, to check and accept.

## Non-goals (this phase)

- Documents and email attachments (#736)
- Sharing with anyone (#732), flight status (#733), offline access (#735)
- Push reminders before departures and check-ins: a follow-up once #549 part 3 (#720) is merged (builder's call, see below)
- Turning a trip into a public travel memory

## Anti-goals

- Booking emails or trip data reaching any third party beyond Outlook (where the mail already is) and OpenStreetMap (map tiles and place search the admin already uses). No email content to an external AI.
- Anyone but the owner adding to a trip: mail claiming to be from the owner but not provably so must never create anything.
- A forwarded email changing a trip without the owner's say: every email booking is a draft until accepted.
- Trip data on any public page, in public search, in the service worker cache or in logs.
- The forwarding address on GitHub (owner, 2026-12-27): it is never written in the repo, issues or PRs, so it isn't harvested for spam or used to probe the sender check. Code doesn't need it (the backend reads the `Trips` folder); docs say "the trips forwarding address" and the owner keeps the address itself.

## Constraints

- Stack and patterns as the rest of the admin: vanilla JS ES modules, Express routes with `resolveUser` + `authenticate` + a rate limiter, parameterised SQL, `validate` schemas, `audit()` on writes, `[trips]` / `[trips/mail]` log prefixes, `Cache-Control: no-store` (already set by `authenticate`).
- Database: a new numbered migration (010 is taken by #720; use the next free number at build time) plus the same SQL in `schema.sql`.
- CSP: map tiles and Nominatim are already allowed; Graph calls are server-side, so no CSP change is expected. Verify in the browser.
- This is a **security lane** (untrusted inbound mail, a new Graph permission, refresh token handling in `backend/utils/email.js`). Under docs/AI.md it must not overlap another lane touching the security core; #736 and #732 come after it.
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
- `trip_mail_log`: message id, received time, outcome (`imported`, `rejected`, `unreadable`, `duplicate`), reason, sender masked, booking id if any. No subject or body. Kept 90 days by the hourly retention job (#717 pattern).

The timeline sorts by start in UTC but shows each time in its own zone, with a day heading per local date.

### Email forwarding

**Path** (owner, 2026-12-27): the owner forwards a confirmation to the trips forwarding address, a Namecheap email-forwarding alias on andykeys.me, which passes it to the site's Outlook mailbox (`OUTLOOK_EMAIL`, used primarily by the site). An Outlook rule moves mail sent to that alias into a `Trips` folder; the backend reads only that folder. `Mail.Read` technically covers the whole mailbox; the owner accepted that because the mailbox is the site's own.

- **Receiving:** the backend checks the mailbox every 5 minutes (node-cron, `noOverlap`, registered from `server.js` like the other jobs) through Graph with `Mail.Read`, reading only the `Trips` folder. Messages it has handled are moved to a `Trips/Processed` folder, so the folder only holds new mail.
- **Who may send:** a message is accepted only if it was forwarded by the owner: the `From` address is `ADMIN_EMAIL` or one listed in `TRIPS_ALLOWED_SENDERS` (optional, comma-separated) **and** Outlook's `Authentication-Results` header shows DMARC pass (or DKIM pass aligned with the From domain). SPF will fail after the Namecheap hop, so it is not used; DKIM normally survives forwarding. The builder confirms this with a real forward through the alias early, before building on it. Anything else is moved to `Trips/Rejected`, logged with the masked sender and the reason, and never read further.
- **Reading the booking**, in order:
  1. schema.org markup in the email HTML (JSON-LD or microdata: `FlightReservation`, `LodgingReservation`, `TrainReservation`, `RentalCarReservation`, `EventReservation` …), which many airlines, hotels and agents include.
  2. The local Ollama model (`OLLAMA_HOST` / `OLLAMA_MODEL`, as `aiGenerate.js` uses) with the email's text, asked for JSON in the booking shape; output validated against the same schema as hand entry, with anything invalid dropped. **No Anthropic fallback** for email content.
  3. Neither works: a draft with the email's subject as its title and type `other`, for the owner to fill in.
- **Untrusted input:** the email text goes to the model as data in a fixed prompt; the model's output is only ever parsed as JSON and validated, never followed. Links from emails are stored as plain text and never fetched by the server.
- **Matching a trip:** the draft joins the trip whose dates cover the booking's start (if more than one, the shortest); otherwise it waits in the unfiled drafts list, where the owner can add it to a trip or start a new trip from it.
- **Accepting:** the owner checks a draft, edits anything wrong, and accepts it (status becomes `confirmed`) or deletes it.

### Map and addresses

Places use the admin's existing Leaflet map and Nominatim search (as `admin/travel.js` does). Hand-entered addresses can be looked up to a map point; email bookings are geocoded when accepted, not on import, so nothing about a draft leaves the server before the owner has seen it. Each address has a "Directions" link (a `geo:` / maps URL on the phone).

### Logging and audit

- `[trips] created|updated|deleted — trip=<id>` and the same for bookings; `audit()` on every write (ids and types, never titles, references or addresses).
- `[trips/mail] run — checked=N imported=N rejected=N unreadable=N duplicate=N ms=…` every run; `[trips/mail] rejected — reason=not-owner|auth-failed sender=<masked>`; `[trips/mail] extract — method=schema|model|none`; Graph errors with status and reason. Never subjects, bodies, references or addresses.
- A Stats page row for the mail check (last run, last result), like the other jobs.

### Setup

Owner steps, once (RUNBOOK): add the `trips` alias in Namecheap's email forwarding for andykeys.me, pointing at `OUTLOOK_EMAIL`; add the Outlook rule (sent to the alias → `Trips` folder); create `Trips/Processed` and `Trips/Rejected` (or let the backend create them, builder's call); re-run the token script below.

- `scripts/generate-outlook-refresh-token.js` asks for `Mail.Read` as well as `Mail.Send` and `offline_access`; the owner runs it once and puts the new refresh token in `.env` on dev and prod. `getGraphAccessToken()` takes the scope it needs. Until the token has `Mail.Read`, the mail check logs `[trips/mail] not configured — reason=no-mail-read` once per boot and does nothing; trips still work by hand.
- RUNBOOK section: forwarding address, the folders, re-consent, what each log line means.

### Tests

Vitest for the routes (auth, validation, `no-store`, audit), the sender check (headers that pass and fail), schema.org parsing on saved sample emails, model output validation (including hostile output), trip matching and duplicate handling; a DB test on the new tables; admin E2E for trip and booking CRUD and accepting a draft (with a fake mail source, no real mailbox); `scripts/tests/Test-PRNNN.ps1`.

## Calls made for the builder (owner may overrule)

- Push reminders are a follow-up after #720 merges, to keep this phase smaller.
- Booking types: flight, transport (train, coach, ferry), stay, car, activity, other.
- Check every 5 minutes; processed and rejected mail moved to folders rather than deleted.
- Mail log keeps outcomes only, 90 days; no email content is stored by the site.
- Drafts are geocoded only when accepted.
- Allowed senders: `ADMIN_EMAIL`, plus an optional `TRIPS_ALLOWED_SENDERS` list for other addresses the owner forwards from.

## Left to the builder

Page layout and styling within the admin's existing look; exact JSON shape of `details` per type; the model prompt; how many sample emails to test with (aim for at least one per type from a few providers).

