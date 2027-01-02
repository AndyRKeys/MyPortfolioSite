# Trip Mail Focused Passes (PR 2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When the single model question fails on a forwarded booking, read it with small focused questions: a flights pass, an items pass (stays, cars, activities) and a per-day tour reader. Let Check now / Read again wait long enough for them.

**Architecture:** Three new pure-ish modules build each pass's prompt and turn its answer into data:
- `tripMailPassFlights.js` and `tripMailPassItems.js` produce a **model-shaped value** (`{"bookings":[…]}`, the single question's own shape). `extractBookings` feeds that value through the existing `fromModelOutput`, so leg dates, printed-date checks, codes, zones, titles and review flags all apply unchanged.
- `tripMailTour.js` reads one day block per question and assembles a `tour` body with stays, travel and day lines, modelled on today's `fromTour`.

`extractBookings` decides when each pass runs. A nginx location gives `/api/trips/mail/` 900 s.

**Tech Stack:** Node ES modules, Express, Vitest, local Ollama (granite4.2:3b), nginx templates, bash deploy libs.

**Spec:** `docs/superpowers/specs/2027-01-01-trip-mail-pdf-multipass-design.md` → "## PR 2 addendum" (read it first; this plan argues from it).

## Global Constraints

- Local Ollama only, never Anthropic. Every model call goes through the injected `ollama(prompt, opts)` seam.
- Logs carry counts and reasons only: never email, PDF or model text, towns, names, references or dates. Debug line per pass: `[trips/mail] extract — pass=flights|items|tour-day outcome=ok|empty|not-json|model-error legs=N|items=N|day=N ms=N`. The marker gains ` passes=<comma list> filled=N days=N days_read=N`, with each part only when it applies.
- Fixtures are made up: invented places, ZZ flight numbers, far-future dates. Never the owner's real routes, dates, providers or names. The trips forwarding address is never written.
- The single question, the Aurigny/Booking.com layouts and markup run exactly as today. A pass runs only in the cases the addendum lists, and an email that reads today calls the model the same number of times as before.
- Day questions are sent with `num_ctx` **4096**. Everything else uses `TRIPS_OLLAMA_CTX` (4096–32768, default 8192).
- At most **20** day questions per email. The tour reader also stops asking after **600 s** in all (builder's call, within the owner's "more time is fine"); later days keep heading-only lines.
- `location ^~ /api/trips/mail/` has `proxy_read_timeout 900s` and `proxy_send_timeout 900s` in the dev, prod and local nginx templates. Every other API location is unchanged (60 s default).
- PRs use `Refs #776` (and `Refs #760`), never Closes. Commits end `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Bar before merge (checked on dev by the controller after deploy, not by a task): overall above 48.9%; no 98–100% email lower; e-ticket at least 16/20 fields; each tour at least 75% of segments with the right towns.

## Review Focus

1. **A pass answers prose, broken JSON, or JSON of the wrong shape** (a list where an object is expected, numbers for text). Expected: outcome `not-json`/`empty`, nothing thrown, and the email falls through to today's tour fallback or plain draft. *Tests: Tasks 1, 2, 3 (each reader) and Task 4 (wiring).*
2. **The model invents a value** (a town not in the day's text, a flight number or date the email never prints, a hotel name from another day). Expected: that value is dropped and the rest kept. *Tests: Tasks 1, 2, 3.*
3. **OCR day numbering goes wrong** ("DAY 1" read twice, a day missing, days out of order). Expected: days taken in reading order, the printed number used only for counting, and `days=`/`days_read=` tell it apart. *Test: Task 3.*
4. **No date range is printed, or it disagrees with the day count by more than one day.** Expected: the stand-in start flagged `date-missing`, or the start flagged `date-check`. *Test: Task 3.*
5. **An email that reads well today.** Expected: no pass runs, the same model calls, the same bookings and marker, apart from the new parts being absent. *Test: Task 4 (counts `ollama` calls for a layout email and a good model email).*

---

### Task 1: The flights pass

**Files:**
- Modify: `backend/utils/tripMailText.js`: move `EMAIL_START`, `EMAIL_END` and `emailBlock({ subject, text, budget })` here from `tripMailExtract.js`, exported. `tripMailExtract.js` imports and re-exports `EMAIL_START`/`EMAIL_END`, so existing importers keep working. This avoids an import cycle.
- Create: `backend/utils/tripMailPassFlights.js`
- Test: `backend/tests/utils/tripMailPassFlights.test.js`

**Interfaces:**
- Consumes: `printedDates(text, receivedAt) → Set<'YYYY-MM-DD'>`, `parseHumanDate(value, receivedAt) → { date, time, yearInferred, dateCheck } | null`, `parseClockTime(value) → 'HH:MM' | null` (`tripMailDates.js`); `isFlightNumber` (`tripMailFields.js`); `emailBlock`.
- Produces:
  - `FLIGHTS_QUESTION` (string): the instructions from the addendum. One JSON object `{"legs":[{"flight_number","from","to","date","departs","arrives"}]}`, values as printed, a field left out when not printed, untrusted-data sentence as in `INSTRUCTIONS`.
  - `buildFlightsPrompt({ subject, text, budget }) → string`: `FLIGHTS_QUESTION` + `emailBlock`.
  - `flightsValue(raw, { text, receivedAt }) → { outcome: 'ok'|'empty'|'not-json', legs: number, value: { bookings: [ { type: 'flight', segments: [...] } ] } | null }`. Each leg becomes a segment `{ kind: 'flight', start_local, end_local?, start_place: { name: from }, end_place: { name: to }, details: { flight_number?, departure_airport?, arrival_airport? } }`, where:
    - `flight_number` is kept only if `isFlightNumber` passes and it is printed in `text` (spaces ignored, case-insensitive);
    - `from`/`to` go to `departure_airport`/`arrival_airport` as well as the place name when they are exactly three capital letters;
    - a leg's date is used only when `parseHumanDate(date)` gives a date in `printedDates(text, receivedAt)`. Then `start_local = 'YYYY-MM-DDTHH:MM'` (with `departs`, else just the date), and `end_local` likewise with `arrives` (the next day when `arrives` is earlier than `departs`). With no printed date, `start_local`/`end_local` are the bare `'HH:MM'` times, so the existing leg-dates question dates them (flagged `date-check`);
    - a leg with no usable date and no time is dropped. `empty` means there are no legs left.

- [ ] **Step 1: Write the failing tests** (made-up text: an e-ticket-like layout with `ZZ 104`, `Sampleton ✈ Exampleville`, `10:15  11:30`, `Wed, 13 Jan 2031`):
  - a good answer → one segment with `start_local: '2031-01-13T10:15'`, `end_local: '2031-01-13T11:30'` and `flight_number: 'ZZ 104'`;
  - a date not printed in the text → `start_local: '10:15'`;
  - `arrives` earlier than `departs` → end date +1;
  - a flight number not printed → dropped, leg kept;
  - `"from": "AAC"` → `departure_airport: 'AAC'`;
  - prose → `not-json`; `{"legs":[]}` → `empty`; `{"legs":"x"}` → `not-json`; numbers for text → coerced to strings or dropped, never thrown;
  - `buildFlightsPrompt` holds `EMAIL_START` once and the subject;
  - the existing `tripMailExtract.test.js` still passes after the `emailBlock` move.
- [ ] **Step 2: Run** `RUN main tests/utils/tripMailPassFlights.test.js tests/utils/tripMailExtract.test.js`. Expected: the new file FAILs.
- [ ] **Step 3: Implement** per the Interfaces. Header comment: what it asks, what it keeps, never logs.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit and push** (`feat: add the trips flights pass`).

### Task 2: The items pass (stays, cars, activities)

**Files:**
- Create: `backend/utils/tripMailPassItems.js`
- Test: `backend/tests/utils/tripMailPassItems.test.js`

**Interfaces:**
- Consumes: as Task 1, plus `emailBlock`.
- Produces:
  - `ITEMS_QUESTION`: `{"items":[{"kind": "stay"|"car"|"activity", "name", "town", "start_date", "end_date", "start_time", "end_time"}]}`, values as printed.
  - `buildItemsPrompt({ subject, text, budget })`.
  - `itemsValue(raw, { text, receivedAt }) → { outcome, items: number, value: { bookings: [ { type: kind, title?: name, segments: [ { kind, start_local, end_local?, start_place: { name, city: town } } ] } ] } | null }`. One booking per item, where:
    - dates are kept only when printed (as Task 1), and times only through `parseClockTime`;
    - `name` and `town` are kept only if they appear in `text` (case-insensitive);
    - an item with no printed start date is dropped;
    - a stay whose end is not after its start loses its end (never swapped);
    - an unknown kind → dropped.

- [ ] **Step 1: Write the failing tests** (made-up):
  - a prose guesthouse confirmation ("Your room at Hillside Lodge, Sampleton, from 3 March 2031 to 6 March 2031, check-in from 14:00") → one stay, `start_local: '2031-03-03T14:00'`, `end_local: '2031-03-06'`;
  - a car hire with pick-up and drop-off times → a car booking;
  - an activity with a time → an activity booking;
  - an invented town → the town is dropped and the item kept;
  - an unprinted date → the item is dropped;
  - reversed stay dates → the end is dropped;
  - `not-json`/`empty` cases as in Task 1.
- [ ] **Step 2: Run** `RUN main tests/utils/tripMailPassItems.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.** Share the printed-date and printed-text helpers with Task 1 by exporting them from `tripMailPassFlights.js` (`printedDateOf(value, text, receivedAt) → 'YYYY-MM-DD'|null`, `isPrinted(value, text) → boolean`), not by copying them.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit and push** (`feat: add the trips items pass`).

### Task 3: The tour reader

**Files:**
- Create: `backend/utils/tripMailTour.js`
- Test: `backend/tests/utils/tripMailTour.test.js`

**Interfaces:**
- Consumes:
  - from `tripMailPdfFocus.js`: `pdfBlocks(result)`, plus an export of its day test, `isDayBlock(block)`;
  - from `tripMailTemplates.js`: `tourActivity(text) → { name, start, end, destination } | null`;
  - from `airports.js`: `zoneForCity`, `zoneForCountry`, `countryCode`;
  - `CreateBookingSchema` and `DaysSchema` (`middleware/validate.js`), `titleFromFields`, `emailReference`.
- Produces:
  - `dayChunks({ pdfs, bodyText }) → [{ day: number|null, heading: string, text: string }]`. The day blocks of every read PDF in reading order; with no PDF day blocks, the body's lines as one page of non-heading lines run through `pdfBlocks`. `day` is the printed number; chunks stay in reading order whatever it says.
  - `DAY_QUESTION` and `buildDayPrompt(chunk) → string`, using `emailBlock` with the chunk as text. The answer shape is `{"town","country","lodging","lines":[…],"meals","travel":[{"kind":"flight"|"boat"|"bus"|"train"|"transfer","from","to","time"}]}`.
  - `readDay(raw, chunk) → { outcome, day: { town?, country?, lodging?, lines: string[], meals?, travel: [...] } | null }`:
    - `town` and `lodging` are kept only if they appear in `chunk.text` (case-insensitive);
    - `lines` are cut to 300 characters, 4 at most;
    - travel is kept only when both `from` and `to` appear in the chunk.
  - `assembleTour({ chunks, days, text, subject, provider, receivedAt }) → { booking, flags: { booking: [], segments: [...] }, nights: number } | null`, where `days[i]` is the `readDay` result for `chunks[i]` (or null):
    - The start and end come from `tourActivity(text)` when it gives a range. With no range, the start is the received date and the first stay is flagged `date-missing`. When the range and the chunk count differ by more than one day, the first segment's `start_date` is flagged `date-check`.
    - Day *i* is start + *i*. A stay segment covers each run of consecutive days with the same town (case-insensitive). It is named by the run's first `lodging`, else `'Hotel'`, and the last run ends on the range end (else the day after the last day).
    - A date-only `flight` (for `flight`) or `transport` segment is added per travel item on its day, with places `{ name, city }`.
    - Zones come from the town (`zoneForCity(town, country)`), else the country, else `Europe/London`, flagged as today (`ZONE_REASONS`, exported from `tripMailExtract.js` or moved to `tripMailText.js`).
    - Day lines are `{ offset: i, lines: [town, ...lines, meals] }` (only non-empty; a day with none is left out).
    - The title is `tourActivity(text).name`, else the first PDF heading, else the subject. The provider is the given one, and the reference comes from `emailReference`.
    - The result is validated with `CreateBookingSchema` (with `days`); it returns `null` if invalid or no day has a town.

- [ ] **Step 1: Write the failing tests** (made-up, 4 days):
  - OCR-style `DAY 1`…`DAY 4` lines, a body `Dates: 3 Mar 2031 - 7 Mar 2031`, towns Sampleton, Sampleton, Exampleville, Testford, and a boat on day 3 → 3 stays (Sampleton 2 nights, Exampleville, Testford ending 7 Mar), 1 transport and 4 day lines;
  - no range printed → the stand-in start flagged `date-missing`;
  - a 4-day chunk list with a 10-day range → `date-check`;
  - an invented town → dropped, so the day joins no stay run but keeps its lines;
  - `DAY 1` twice → 2 chunks in reading order;
  - `readDay` on prose → `not-json`;
  - `dayChunks` from body lines when there is no PDF;
  - a lodging named in the chunk → used as the stay name.
- [ ] **Step 2: Run** `RUN main tests/utils/tripMailTour.test.js tests/utils/tripMailPdfFocus.test.js`. Expected: the new file FAILs.
- [ ] **Step 3: Implement** per the Interfaces (pure; no model calls here).
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit and push** (`feat: add the trips tour reader`).

### Task 4: Wire the passes into extractBookings

**Files:**
- Modify: `backend/utils/tripMailExtract.js` (`extractBookings`, the default `ollama`, the marker)
- Test: `backend/tests/utils/tripMailExtract.test.js` (new `describe('focused passes')`), and a new step (p) in `backend/scripts/tests/test-admin-e2e.js` I20, following step (o)'s pattern. Step (p) is dev only: a made-up tour PDF through the test mail source with canned model replies gives a tour draft with its stays.

**Interfaces:**
- Consumes: Tasks 1–3.
- Produces:
  - **The `ollama` seam:** `ollama(prompt, { ctx } = {})`. The default passes `ctx` through as an env override to `askOllama`. Fakes in tests may ignore it.
  - **`extractBookings` option `passes = true`:** `false` gives PR 1's behaviour exactly, for the benchmark's `--reader single`.
  - **When the single question gives no booking** (today's path to `fromTour`/`none`):
    1. If `dayChunks` gives 2 or more chunks, run one `buildDayPrompt` per chunk (at most 20 within 600 s, `ctx: 4096`), then `assembleTour`. A result replaces `fromTour` (method `passes`).
    2. Flights pass: when the body or a non-day kept block holds a flight signal (a `flight` or `route` kind from `blockSignals`), ask `buildFlightsPrompt({ subject, text: modelText, budget })` and feed `JSON.stringify(flightsValue(...).value)` to `fromModelOutput`.
    3. Items pass: skipped when the tour gave a booking. Otherwise, when the body or a non-day kept block holds a `word` signal for a stay, car or activity together with a `date`, run it the same way with `itemsValue`.

    All bookings found are returned, in the order tour, flights, items. `method: 'passes'`. With none found, today's `fromTour`/plain draft runs unchanged.
  - **When the single question gives bookings:**
    - If a flight booking has a segment flagged `date-missing` or with no `start_time`, run the flights pass and fill only those empty fields on segments matched by flight number: the date (clearing `date-missing`), the times, and an airport code left empty (the single question's was not printed) when the pass gives one that is printed and in the airport table. That end's zone is then taken from the table and its zone flag cleared. Also run it when a flight segment has an empty code and a fallback zone.
    - If a tour booking has fewer segments than the day chunks with a town, run the tour reader and replace that booking when its result has more segments.

    `filled=N` counts the fields filled.
  - **Marker:** ` passes=…` (the passes run), ` days=N days_read=N` (chunks, days with a town), ` filled=N`. One debug line per pass call (Global Constraints).

- [ ] **Step 1: Write the failing tests** (canned `ollama` answering by prompt prefix):
  - the single question answers `{"bookings":[]}` on a made-up e-ticket PDF → the flights pass makes a flight booking with the printed date, `method: 'passes'` and `passes=flights`;
  - a made-up 4-day OCR tour → a tour booking with 3 stays, `days=4 days_read=4`, and every day prompt's call made with `{ ctx: 4096 }`;
  - a prose guesthouse → an items stay;
  - a passes answer of prose → today's plain draft;
  - `passes: false` → PR 1's output exactly;
  - **Review Focus 5:** an Aurigny email and a good model email → the same `ollama` call count as before, and no ` passes=` in the marker;
  - filling: a single-question flight with a stand-in date plus a flights-pass date → the date filled, `date-missing` cleared, `filled=1`;
  - a single-question tour with 1 segment on a 4-day PDF → replaced;
  - more than 20 chunks → 20 asked, and the rest keep heading-only lines;
  - no log line holds a made-up town or flight number.
- [ ] **Step 2: Run** `RUN main tests/utils/tripMailExtract.test.js`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** Keep `extractBookings` readable by putting the pass runner in a helper inside the file, `runPasses(...)`, or in a new `tripMailPasses.js` if it passes about 150 lines.
- [ ] **Step 4: Run** the same command, then `RUN main`. Expected: PASS, with only the 11 known ECONNREFUSED failures in the full run.
- [ ] **Step 5: Commit and push** (`feat: read failed trip emails with focused passes`).

### Task 5: Benchmark, smoke check and deploy budget

**Files:**
- Modify: `backend/scripts/trip-mail-bench.js` (`--reader single|multipass`, default `multipass`, passed as `passes`), `backend/utils/tripMailBench.js` if needed, `backend/scripts/tests/trip-model-smoke.js` (cases `tour-pdf` and `guesthouse`, plus a per-case `calls`), `scripts/deploy/deploy-lib-tests.sh` (`_trip_smoke_budget_s`)
- Test: `backend/tests/scripts/trip-mail-bench.test.js`, `backend/tests/scripts/trip-model-smoke.test.js`, `scripts/tests/test-deploy-seed.sh`

**Interfaces:**
- **Smoke cases:** each case carries `calls`: flight 2, hotel 2, e-ticket-pdf 4, tour-pdf 6, guesthouse 3. Each email is allowed `calls × timeout + 45 s`.
  - `tour-pdf`: a 4-day made-up OCR-style itinerary PDF built with `makePdf`, a body `Dates: …` range and one boat. Its expectation is type `tour`, 3 stays, and the first stay's town.
  - `guesthouse`: made-up prose. Its expectation is type `stay` and the start date.
- **Deploy budget:** `_trip_smoke_budget_s` = (sum of the cases' calls) × timeout + 45 × cases + 30, at least 300. With the 60 s default: 17 × 60 + 5 × 45 + 30 = **1275**. The comment says so.
- **Benchmark:** `--reader single` gives `passes: false`. The printed lines are unchanged.

- [ ] **Step 1: Write the failing tests:**
  - `--reader single` passes `passes: false`, and an unknown value → usage exit 2;
  - smoke cases `tour-pdf`/`guesthouse` judged pass and miss with a canned reader;
  - per-case allowance = `calls × t + 45`;
  - `test-deploy-seed.sh` budget assertions: 1275 at 60000 ms, the 300 floor at 10000 ms, and the 600000 ms value.
- [ ] **Step 2: Run** `RUN main tests/scripts/trip-mail-bench.test.js tests/scripts/trip-model-smoke.test.js` and `bash scripts/tests/test-deploy-seed.sh`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same. Expected: PASS.
- [ ] **Step 5: Commit and push** (`feat: benchmark and smoke-check the focused passes`).

### Task 6: The longer wait, docs and final checks

**Files:**
- Modify:
  - `scripts/config/nginx-portfolio.conf.template`, `nginx-dev-server.conf.template` and `nginx-local.conf.template`: a `location ^~ /api/trips/mail/` block above `location ^~ /api/`, a copy of its proxy lines plus `proxy_read_timeout 900s; proxy_send_timeout 900s;`, with a comment naming #776;
  - `resources/js/admin/trips/mail-log.js`: while Check now or Read again waits, the status reads "Checking… this can take a few minutes for PDFs and tours";
  - docs: `docs/RUNBOOK.md` §16 (the passes, the marker parts, the debug lines, the longer wait, the smoke budget), `docs/TESTING.md` (new files and counts, step I20 (p), the smoke cases), `docs/CHANGELOG.md` (an Unreleased entry, `Refs #776`), `CLAUDE.md` (the trips-mail paragraph names the three new modules), `docs/DEV_ENVIRONMENT.md`/`PROD_ENVIRONMENT.md` if they list nginx timeouts;
  - the spec: mark the PR 2 addendum's parts as built.
- Test: `scripts/tests/` has an nginx template test if one exists (check `grep -rl nginx scripts/tests`). If there is none, add an assertion to the existing template check (or a small `test-nginx-templates.sh`) that every template has the `/api/trips/mail/` location, with 900 s, before `/api/`. Update `resources/js/admin/trips/mail-log.js`'s test where its status text is asserted (`scripts/tests/test-trips-format.mjs` or the admin E2E).

- [ ] **Step 1: Write the failing template and page-text assertions.**
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement the nginx blocks, the page text and the docs.** Docs must match the code at head.
- [ ] **Step 4: Run** the new assertions, then `RUN main`, `RUN db` for any db test touched, `bash scripts/tests/test-deploy-seed.sh`, and `node --check` on the changed scripts. Expected: PASS (11 known ECONNREFUSED only).
- [ ] **Step 5: Commit and push** (`feat: give trips mail checks 15 minutes; document the passes`).

After Task 6 the coordinator:
- runs the whole-branch review;
- asks the owner to deploy to dev;
- runs the benchmark (`--ctx 8192` and `--reader single` for comparison) against the bar;
- then opens the PR with `Test-PR<N>.ps1` and the benchmark's printed counts.
