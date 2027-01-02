# Trip emails: PDF attachments and focused multi-pass reading — design

Issues #760 and #776, part of epic #734. Status: **approved by the owner, 2027-01-01**. **PR 1 is built** (branch `feature/issue-760-pdf-attachments`): PDF fetch and sandboxed reading, the combined text and `TRIPS_OLLAMA_CTX`, the viewer's `--pdf`, the benchmark, travel blocks, OCR and the smoke case, as written below with the addendum's changes. PR 2 (passes and tours) is not built; it is detailed in an addendum after PR 1's benchmark.

**Builds on:** #731 (the mail check, `2026-12-27-trip-tracking-design.md`) and #768 (trip → booking → segment, `2026-12-31-trip-segments-design.md`, merged as #773). Everything there stays true unless this document changes it.

**Release rule (owner, 2027-01-01):** both parts are needed before trips are released to prod. #776 already blocked the release; #760 now does too.

## Intent and why

Two kinds of real forwarded email still give poor drafts:

- **An airline e-ticket whose flights are only in the attached PDF.** The body is boilerplate, so the reader makes a bare "Forwarded booking" draft.
- **A tour itinerary** (about two weeks, "Day N" headings, date-only stops, hotels, daily activities, an internal flight), usually a PDF. It lands as one undated `tour` stay from the tour fallback.

#768 gave the data model for both (segments, date-only times, a tour's day lines). What's missing is the reading: the PDF's text never reaches the reader, and the reader asks the small local model one big question per email, which fails in a new way on every new layout (#776's findings: legs split or merged, a whole-journey segment added, dates on a separate line dropped, places muddled).

The owner expects the PDF text alone to fix the e-ticket, and multi-pass reading to be needed for tours. So the work is built in two PRs under this one design:

- **PR 1 — PDF text and the first benchmark (#760, the start of #776).** Attachments are fetched and read; their text joins the email for the existing reader; the model gets a bigger window; a dev-only benchmark scores the reader against the owner's confirmed bookings. This gives the first numbers.
- **PR 2 — Focused passes and the tour reader (#776).** The one big question becomes small checked questions, and tours are read day by day from the PDF's structure. It is switched on only if the benchmark scores it higher. Its outline is here; the detail is settled in a short addendum to this document once PR 1's numbers are in (see PR 2).

## Goals

1. A forwarded email that passed the sender check has its PDF attachments read, in memory, within firm limits, and their text is read with the body.
2. The PDF reader returns **structure**, not one block: pages, lines in reading order, each line's text size and whether it looks like a heading, so PR 2 can cut a tour into days.
3. A hostile PDF can't hang the backend, exhaust its memory, run code, or make a network request.
4. The model's context window is set explicitly and the text budget follows it, so nothing is silently cut by Ollama.
5. A dev-only benchmark scores any reader configuration against the bookings the owner confirmed, printing counts only.
6. The dev viewer can show a PDF's text and structure (redacted), to debug real layouts and plan PR 2's chunking.
7. (PR 2) The reader asks focused, checked questions; a tour email becomes a `tour` booking with its stays, its travel and each day's lines.

## Non-goals

- ~~OCR for scanned PDFs~~: now in scope (owner, 2027-01-01, after a real tour itinerary turned out to be a scan). See the addendum below.
- **Storing attachments.** PDFs are never written to disk, the database or logs. Storing documents stays with #736. A Read again fetches them again from Outlook.
- **Other attachment types:** images, `.ics`, `.eml` / forwarded-as-attachment (#770), Office files.
- **Showing the PDF on the Trips page** or linking to it (the Open email link, #767, already reaches the message in Outlook).
- **Machine-learning layout tools** (Docling, Marker, Unstructured): Python, a second runtime, and they'd compete with Ollama for the 4 GB GPU. Rule-based chunking of pdfjs's structure is enough for these documents (owner, 2027-01-01).
- **Anthropic or any other remote AI.** Local Ollama only.
- **Settings-page model options (#772),** the timeout work for Check now (#769): out of scope, but see Risks.

## Anti-goals

- **PDF content in logs, audit details, pushes, `trip_mail_log` or the repo.** Logs carry counts, page numbers, sizes and reasons only.
- **Downloading attachments of mail that failed the sender check.** A stranger's PDF is never fetched or parsed.
- **A parse that blocks the event loop** or takes the backend down with it.
- **Real routes, dates, names or providers in fixtures, tests, docs, issues or PRs.** Fixtures are made up, in the same layout as the real thing (CLAUDE.md → Trip emails).
- **Switching readers on a hunch.** PR 2's reader replaces the current one only if the benchmark scores it higher.

## Constraints

- Local Ollama, `granite4.2:3b` (3.7B, Q4_K_M, 128k trained context) on a 4 GB GTX 970. **Today Ollama runs it at its default 4,096-token window** (`num_ctx=4096` in its log; `OLLAMA_CONTEXT_LENGTH` unset; the reader sends no `num_ctx`). The current prompt (about 600 tokens of instructions plus up to 12,000 characters of email) is already close to that, and Ollama silently drops what doesn't fit.
- PDFs are untrusted input: size, count, page and time limits; no scripts; no network; a parser that can be killed.
- Dependencies vetted per `docs/DEPENDENCIES.md` (maintained, `npm audit` clean, caret range, install scripts decided deliberately in `allowScripts`), recorded in its "Notable runtime dependencies".
- **Security lane.** A new parser of outside input. Declared area (both PRs): `backend/utils/tripMail*.js` and the new `tripMailPdf*.js`, `backend/scripts/trip-mail-view.js`, the new `backend/scripts/trip-mail-bench.js`, `backend/scripts/tests/trip-model-smoke.js`, `scripts/deploy/deploy-lib-tests.sh` (the smoke budget only), `backend/package.json` / lock (the new dependency), the trips E2E section, and own sections in the shared docs. It touches nothing in the shared security core. Label `security`.
- The trip email rule (CLAUDE.md, docs/AI.md → Security): AI helpers read real emails only through the dev viewer, only to debug extraction, only when asked. PR 1 extends the viewer (PDF mode) and adds the benchmark; the rule is updated to name both (see The benchmark).
- Same patterns as #731/#768: `[trips/mail]` log prefix, pino logger, no bare `console.log`, Vitest for every part.
- Branch work in a scratch clone; PRs say `Refs #760` / `Refs #776`, never a closing keyword.

## Approaches considered (owner picked A, amended, 2027-01-01)

**Order:** the owner chose one design covering #760 and #776 (both block the release), built as PR 1 (PDF text plus the benchmark) then PR 2 (passes and tours), so the first benchmark numbers come before the passes are built. Considered and dropped: #760 alone then #776 designed separately (the tour reader would fall between them), and #776 first (it couldn't be benchmarked on the PDF cases that matter most).

**Text extraction:**

- **A. `pdfjs-dist` in a worker thread — chosen, amended to return structure.** Mozilla's PDF engine, pure JavaScript (memory-safe), fuzzed through Firefox, updated through npm and Dependabot like the rest. It runs in a Node `worker_thread` with a memory cap and is terminated on a timeout. Its text items carry position, size and font, so lines are rebuilt in reading order and headings can be recognised. Amendment (owner): the reader returns pages → lines with size and a heading mark; PR 1 joins them for today's question, PR 2 cuts tours into days from the same structure. Trade-off: rebuilding lines from positions is our own code, tested on made-up layouts.
- **B. poppler's `pdftotext`** as a child process. Good table layout out of the box and easy to cap, but a C parser with a long history of security fixes, a Debian package updated only when the image is rebuilt, and a program run on untrusted input. No structure beyond text.
- **C. `unpdf`** (a wrapper over pdfjs). Less of our own code, but a second package over the same engine and less control over the sandbox and line rebuilding.

## PR 1 design

### Fetching attachments (`tripMailGraph.js`)

- The folder listing and `fetchMessage` also select `id` (Graph's own message id) and `hasAttachments`; a Message gains `graphId` and `hasAttachments`.
- New `fetchPdfAttachments(message, { fetchImpl, getToken, limits })`, only for a message with `hasAttachments`:
  1. `GET /me/messages/{graphId}/attachments?$select=id,name,contentType,size,isInline` (Graph includes `@odata.type`).
  2. Keep **file attachments** (`#microsoft.graph.fileAttachment`), not inline, whose `contentType` is `application/pdf` or whose name ends `.pdf` (case-insensitive), in Graph's order. Skip the rest, counting why (`not-pdf`, `inline`, `item` for an attached message).
  3. Skip any whose listed `size` is over the size cap (`too-big`) before downloading.
  4. Download each kept one with `GET …/attachments/{id}/$value`, reading the body with a running byte cap (abort past the cap: `too-big`), 30 s timeout as today.
  5. Check the first bytes are `%PDF-` (`not-pdf` otherwise).
- Returns `{ pdfs: [{ bytes, index }], skipped: { reason: count } }`. The attachment's **name is never used** beyond the `.pdf` test: not logged, not shown to the model (it is untrusted and can carry a booking reference).
- Only Graph's own URLs are followed, as today. Nothing is written to disk.
- `fakeMailSource` messages may carry `attachments: [{ contentType, name, bytes, isInline }]`, served by the same code path through an injected fetch (tests and the E2E only; dev only, as today).

**Limits (calls, the owner may change them):** at most **3 PDFs** per email, **10 MB** each, **40 pages** each, **60,000 characters** of text each, **15 s** parse time each, **256 MB** heap for the reader (`--max-old-space-size`, plus the 1 GB data limit from the addendum). An e-ticket is typically well under 1 MB and 1–3 pages; a long illustrated itinerary a few MB and 10–30 pages.

### Reading a PDF (`tripMailPdf.js` + `tripMailPdfWorker.js`)

- `readPdf(bytes, limits)` starts **one child process per PDF** (built; changed from the planned worker thread, see the addendum): `prlimit --data=<dataMb × 1 MiB> -- node --max-old-space-size=256 tripMailPdfWorker.js <args>` (was `sh -c 'ulimit -d …'` until CodeQL flagged the shell), so the OS data limit (`dataMb` 1024) caps all of the child's memory, native allocations and ArrayBuffers included, and if `ulimit` fails the child never starts. The child gets a minimal environment (`PATH` only), leads its own process group (`detached`), takes the bytes (a copy) on stdin and sends one result over IPC; its stdout is ignored and its stderr only scanned for an out-of-memory line (V8's, node's, pdfjs's, or the C++ runtime's `std::bad_alloc`), never logged. At the time cap the whole group is killed with SIGKILL and the result is `{ error: 'timeout' }`; a child that dies with an out-of-memory line, or is killed by the kernel, is `memory`; any other death is `broken`. One child per PDF, one PDF at a time (the check is a background job; no pool).
- The child (`tripMailPdfWorker.js`) deletes `fetch`, then loads `pdfjs-dist`'s Node ("legacy") build with:
  - `data` only (never a `url`), `isEvalSupported: false`, `disableFontFace: true`, `useSystemFonts: false`, `enableXfa: false`, `disableAutoFetch: true`, `disableStream: true`, `verbosity: 0`, no standard-font or CMap fetching from the network (pdfjs's packaged data read from disk, or none);
  - JavaScript in the PDF is never run (pdfjs only runs scripts in a browser with scripting enabled; we never create a scripting sandbox); annotations, forms and attachments inside the PDF are ignored.
- Per page (up to the page cap), `getTextContent()` items are rebuilt into lines: items grouped by baseline (y within a tolerance of the text height), sorted left to right, joined with a space where the gap is wider than a character, a tab-like wide gap kept as `  ` (two spaces) so table columns stay apart. Lines are ordered top to bottom.
- Each line carries `{ text, size, heading }`: `size` the median text height relative to the page's body size (1.0 = body), `heading` true when it is at least 1.25× body size, or bold (font name containing `Bold`/`Black`/`Heavy`) and short (≤ 80 characters) on its own line. A heuristic, tested on fixtures; PR 2 may refine it. In PR 1 headings are by size only: `getTextContent` gives pdfjs's own font ids, not the fonts' real names, so bold can't be read through it.
- Result: `{ pages: [{ number, lines: [...] }], pageCount, readPages, chars, cut }` or `{ error }` with a reason: `encrypted` (password needed), `broken` (pdfjs refused it), `timeout`, `memory` (the child ran out of memory: an out-of-memory line on stderr, `std::bad_alloc` included, or killed by the kernel), `no-text` (parsed, but under 20 characters of text over all pages: a scan), `ocr-missing` (a scan, but OCR can't run: the canvas doesn't load or Tesseract isn't installed). The text is cut at the character cap inside the child (`cut` counts what was dropped), so nothing past it leaves the child; a child that ends with no result, not by memory or time, is logged by exit code and signal only (`[trips/mail] pdf child — exit code= signal=`).
- `pdfText(result)` joins pages into plain text with a blank line between pages, cut at the character cap; the structure stays available to PR 2 and the viewer.

### Feeding the reader (`tripMailExtract.js`, `tripMailJob.js`)

- `checkMessage` fetches and reads PDFs **after** `checkSender` passes and before `extractBookings`. A failure to fetch or read is never fatal: the email is read without that PDF, counted.
- `extractBookings({ subject, html, text, receivedAt, pdfs })`, `pdfs` the successful results:
  - **Markup** (schema.org) is read from the HTML body only, as today, and wins when found.
  - **Fixed layouts** (Aurigny, Booking.com) test and read the **body only**: their rules were written for those bodies, and PDF text could trip them falsely.
  - **The model, the leg-dates question, the airport-code scan, printed dates, references and the tour fallback** read the **combined text**: the body, then each PDF under a fixed header line `=== Attachment 1 (PDF, 3 pages) ===`, all inside the one delimited email block. Marker look-alikes are scrubbed from PDF text as from the body.
- **The text budget** replaces the fixed `MAX_EMAIL_CHARS = 12,000`: it is derived from the context window (below) minus the instructions and a reserve for the reply. When PDFs are present and the total is over budget, the body gets at most a quarter of the budget (e-ticket bodies are mostly boilerplate), the PDFs share the rest in order, and whatever is cut is counted (`cut_chars=N`). With no PDFs the body gets it all, as today.
- The viewer's `--- model reads up to here ---` line follows the same budget.

### The context window

- New env `TRIPS_OLLAMA_CTX` (tokens; whole number 4,096–32,768 (changed from 2,048, see the addendum); default **8,192**; a bad value warned about once and the default used), sent as `options.num_ctx` on every trips request (the main question, leg dates, and PR 2's passes). Generate with AI is untouched.
- The character budget is `(num_ctx − instruction tokens − reply reserve) × 3` characters, rounded down, with 1,500 tokens reserved for the reply. The 3-characters-per-token figure is conservative for email text full of numbers and codes; the builder checks it against Ollama's `prompt_eval_count` on the fixtures and on the smoke check, and adjusts.
- The benchmark's `--ctx` option compares windows (4,096 / 8,192 / 16,384) on score, seconds per email, and whether the model stayed fully on the GPU (`/api/ps` `size_vram` equal to `size`). PR 1's default stays 8,192 unless the numbers say otherwise; the owner sets `TRIPS_OLLAMA_CTX` in `.env` on dev and prod if they choose a different one.
- Both dev and prod share one Ollama: a different `num_ctx` per request makes Ollama reload the model. Dev and prod use the same value (documented in the env templates).

### Logging

All `[trips/mail]`, counts only:

- `[trips/mail] pdf — found=N read=N pages=N chars=N ocr_pages=N skipped=<reason:N,…> failed=<reason:N,…> ms=N` once per email that has attachments (`ocr_pages` from the OCR addendum; `failed` also counts `fetch` when Graph refused the attachments, with a `[trips/mail] pdf fetch failed — status=… code=…` warning).
- The extract marker gains ` pdfs=N pdf_chars=N cut_chars=N ctx=N focus=K/N` when PDFs were read (`focus` from the travel-blocks addendum).
- `[trips/mail] pdf worker — reason=timeout|memory` at warn when a PDF's child process had to be stopped.
- Never a file name, text, page content, or the attachment's id.

### The dev viewer (`trip-mail-view.js`)

- `--pdf`: after the body, each PDF's structure, redacted like the body: `=== Attachment 1 (PDF, 3 of 3 pages read, 4,120 chars) ===`, then per page a `--- page N ---` line and its lines, a heading prefixed `# ` and its relative size (`[1.6×]`), and the budget cut line where the model would stop reading. Skipped or failed attachments print their reason only.
- `--extract` passes the PDFs to `extractBookings`, so the printed reading is the real one.
- Same guards as today (dev only, print only, refused on prod, errors print name and code only).

### The benchmark (`backend/scripts/trip-mail-bench.js`)

Dev only, print only, same guards as the viewer.

- **The answer key:** every booking with `source = 'email'` and `status = 'confirmed'` (accepted by the owner), grouped by `source_message_id`, with its segments and day lines **as they are now** (the owner's corrections after accepting count). Drafts from the same email are ignored, never counted and never a reason to leave the email out: a Read again adds new drafts beside the old ones (both carry the same `source_message_id`), so the first read's bare draft simply stays a draft (the owner may delete it). An email with no accepted booking isn't in the key. Bookings entered by hand are never in it.
- **Per email:** fetch the message and its PDFs through Graph (the same `fetchMessage` + `fetchPdfAttachments`), run the reader as configured, and compare. Nothing is saved: `extractBookings` doesn't write, and the benchmark never calls the filing code.
- **Matching:** predicted bookings to key bookings by reference (when both have one), then by first-segment start date and type; within a booking, segments by kind and start date, then by order. Unmatched key bookings and segments count as misses; extra predicted ones as extras.
- **Scored fields:** booking — type, reference, provider; segment — kind, start date, start time, end date, end time, start zone, end zone, start and end place city, flight number, departure and arrival airport. Day lines (PR 2): per day, town, hotel and line count. Titles and notes aren't scored (the owner rewrites them freely). Each field is right, wrong, missing (key has it, reading doesn't) or extra.
- **Options:** `--ctx N[,N…]`, `--no-pdf` (PR 1's "with and without PDF text" comparison), `--reader current|multipass` (PR 2), `--log <id>` to run one email.
- **Output, counts only:** one line per email, numbered in run order (`#3 method=model pdfs=1 bookings 1/1 segments 2/2 fields 21/24 s=14.2`), then totals per field and overall (`start_date 11/12 …`, `overall 88.4%`), and per `--ctx` the seconds per email and whether the model stayed on the GPU. It never prints a subject, body, value, reference, place, date or log id. The run prints the same whatever content is in the mailbox.
- **The rule (owner, 2027-01-01):** CLAUDE.md's and docs/AI.md's trip email rule is widened: an AI helper **may run the benchmark whenever it is working on the trip mail reader, without asking each time**, because it prints scores only. The viewer keeps its "only when the owner has asked for a problem to be looked into" condition, because it prints content. Everything else in the rule stands (never read the mailbox any other way; never copy email content anywhere). So PR 2 can be developed in a loop, scoring each change against the real key. Results are posted on #776 as counts.
- Owner step after PR 1 deploys: correct and accept the e-ticket draft (Read again first, so it's read with its PDF) so it enters the key. The tour draft is corrected and accepted before PR 2 is scored.

### The model smoke check

`trip-model-smoke.js` (run on dev deploys, warning only) gains one made-up e-ticket email with a made-up PDF, and its per-email budget in `deploy-lib-tests.sh` is raised to allow PDF parsing and the bigger window. Built: the case `e-ticket-pdf` (body "Your e-ticket is attached."; a `makePdf` PDF with the e-ticket layout, invented places, a ZZ flight number and a far-off date, then two pages of rules) is read by the real `readPdfs` and then `extractBookings`, judged on the flight number and start date (`missing=pdf` when the PDF doesn't read); each email is allowed 2 × the model timeout + 45 s, and the deploy wrapper 3 × that + 30 s, at least 300 s (525 s by default).

### Dependency

`pdfjs-dist` `^6.5` (Apache-2.0, Mozilla; 6.5.438 published 2026-11-01; Node ≥ 22.13; no install script; no required dependencies). Its one optional dependency, `@napi-rs/canvas` (a native module for rendering), is not used: we only read text. The builder checks whether npm installs it (the backend can't drop optional dependencies wholesale: `sharp`'s binaries are optional too), denies any install script it brings in `allowScripts`, and records the outcome. `npm audit` clean when added. Entry in DEPENDENCIES.md → Notable runtime dependencies with the justification (a memory-safe, fuzzed parser we can sandbox; no C parser on untrusted input).

### Tests (PR 1)

- **Made-up PDFs built in the tests**, no new dependency: a small helper in `tests/helpers/` writes minimal text PDFs (standard Helvetica, text at given positions and sizes, several pages). Fixtures: an e-ticket table (two legs, dates on their own line, as the real layout pattern), a short tour itinerary (Day headings, hotels, activities), a two-column layout.
- **Hostile and odd inputs:** not a PDF, truncated, encrypted, a page count over the cap, text over the cap, a PDF with a JavaScript action (never run: no effect), a PDF whose text tries to close the data block with the marker lines, a scan with no text, a worker timeout (an injected slow reader) and memory failure.
- `tripMailPdf`: line rebuilding, column gaps, heading marks, caps, error reasons.
- `tripMailGraph`: attachment listing and filtering (inline, item, not-pdf, too big by listed size and by streamed bytes), only Graph URLs, no download for a message without attachments.
- `tripMailJob`: no attachment fetch when the sender check fails; a failed PDF never stops the email; the `pdf` log line.
- `tripMailExtract`: the combined text and budget split, fixed layouts seeing the body only, `num_ctx` sent, the e-ticket fixture read by a canned model reply into two legs.
- Viewer `--pdf` output (redaction applied), the benchmark's matching and scoring on canned readings and keys (no Graph, no model), and that it prints no content.
- Admin E2E I20 (dev only): a fake-source email with a made-up PDF attachment becomes a filled draft.

### Docs (PR 1)

CHANGELOG; SECURITY (the Mail section: attachments read in memory, limits, the child-process sandbox, never stored; the Personal data table unchanged, as nothing new is kept); TESTING (the benchmark, the new tests); RUNBOOK (reading the `pdf` log line, `TRIPS_OLLAMA_CTX`, running the benchmark); `.env` examples (`TRIPS_OLLAMA_CTX`); DEPENDENCIES; CLAUDE.md and AI.md (the trip email rule, the new files); `/privacy/` only if its wording about forwarded emails doesn't already cover attachments.

## PR 1 addendum: what the real PDFs showed (owner decisions, 2027-01-01)

The owner deployed the branch (after Task 6) and the PDFs were read with the viewer's `--pdf` mode. Patterns only:

- **The e-ticket:** the PDF's text comes out cleanly (about 12,500 characters over 4 pages, all within the budget), with the one flight laid out as a route heading, the two clock times on one line, the flight number, the dates, the cities and the airport names (no three-letter codes). The rest is baggage rules, payment details and notices. **The model still answered with no bookings**: the small model loses the one flight in the boilerplate.
- **A tour itinerary (text PDF):** 16 pages, about 27,000 characters; all 13 "Day N" headings are marked by the size rule; each day is 500–1,400 characters on pages 4–9, with a hotel mention and meals and almost no clock times; the start date is printed once near the start. At an 8,192-token window the model reads to about page 8. This confirms PR 2's day-by-day reading.
- **Another tour itinerary is a scan:** no text layer at all (`no-text`).
- Sandbox changes made while building (recorded here so the design stays true): each PDF is parsed in a **child process** (not a worker thread) under an OS data limit (`prlimit --data`, `dataMb` 1024) plus `--max-old-space-size=256`, in its own process group, killed with SIGKILL (the whole group) at the time cap, with a minimal environment (`PATH` only); a child that dies printing `std::bad_alloc` (a native allocation failing under the data limit before V8 says anything) counts as `memory`, not `broken`; a worker thread's heap cap didn't cover pdfjs's decoded buffers (a small compressed PDF could exhaust the backend's memory). `TRIPS_OLLAMA_CTX` is 4096–32768 (at 2048 the budget is 0). When body and PDFs overflow, the body is guaranteed a quarter and gets back whatever room the PDFs leave.

### Travel blocks: give the model the parts that matter (owner chose, 2027-01-01; built)

- `focusPdf(result) → { text, blocks, kept }` (new `tripMailPdfFocus.js`; built) splits a read PDF into **blocks**: a heading line starts a new block, and a page break always does. A heading directly after another heading (not a `Day N` one) stays in that heading's block, so a route heading and its times line (also marked by size) are one block. A **`Day N` heading always starts a block**, even right after a title heading; a heading under it (the day's town) stays in its block. Each block is scored by travel signals, all read in code: clock times, dates (`printedDates`-style parsing), flight numbers (`isFlightNumber`), airport codes or names in the airport table, a `✈`/`→` between two place names, and booking words (depart, arrive, check-in, check-out, pick-up, drop-off, flight, train, hotel, reference, confirmation). A block needs at least **2 different signal kinds** to be kept; the block holding a booking reference label is kept too. **A tour's days are never dropped:** when a PDF has 2 or more blocks starting with a `Day N` heading, every such block is kept, whatever its signals (a plain day of sightseeing has few); a lone Day 1 heading is not a tour.
- **The model** (the main question and the leg-dates question) gets the body plus each PDF's kept blocks, in order, when at least one block of that PDF was kept; a PDF with none kept goes in whole (nothing is lost for a layout the scorer doesn't know). **Code checks** (printed dates, airport codes, references, salvage, the tour fallback) read the body plus **every read PDF whole** (each up to its 60,000-character cap), never cut at the model's budget, so a check always sees at least what the model read and a value the model gives can still be checked against everything the email prints.
- Logged counts only: the extract marker gains ` focus=K/N` (blocks kept / total, over all PDFs). The viewer's `--pdf` marks kept blocks (`[kept]` after the block's first line) and prints `focus=K/N`. The benchmark gets `--no-focus` to compare.
- PR 2's tour reader uses the same blocks (a "Day N" heading starts each day's block).

### OCR for scanned PDFs (owner chose, 2027-01-01; built)

- When a PDF reads as `no-text`, the same child process renders each page (up to **20 pages**) with pdfjs onto `@napi-rs/canvas` (already installed as pdfjs's optional dependency; now used) at **200 dpi**, and runs **Tesseract** (Debian `tesseract-ocr` + `tesseract-ocr-eng`, added to the backend image) on each page image with `execFile` (no shell), reading its **TSV** output. Words become text items with their box heights, so `linesFromItems` rebuilds lines and marks headings exactly as for text PDFs.
- Limits: 20 pages, **120 s** for the whole OCR of one PDF (the 15 s parse cap stays for text PDFs), 30 s per page for Tesseract, the same `dataMb` limit (Tesseract runs as a child of the PDF child and inherits it), no network. A PDF whose OCR gives under 20 characters stays `no-text`; a timeout is `timeout`; OCR that can't run at all is `ocr-missing`; a page whose render or Tesseract run fails is left empty and OCR goes on.
- The result carries `ocr: true`; the `pdf —` log line gains `ocr_pages=N`; the viewer shows `(scanned, OCR)` in the attachment header. The model's attachment header stays `=== Attachment N (PDF, P pages) ===`.
- OCR text has errors (dates, names). Code checks treat it like any text: a value is used only if it passes the same checks; nothing extra is assumed.
- Dependency note in DEPENDENCIES.md: Tesseract is a Debian package (updated with the image), it only ever sees page images our own renderer produced, never the PDF.
- Cost: a larger image (~40 MB), a few seconds per page on the CPU. Check now and Read again on a scanned PDF may run past nginx's 60 s reply timeout; the job still finishes (see Risks, #769).

## PR 2 outline (settled in an addendum after PR 1's benchmark)

**The focused passes (#776):**

1. **Skeleton:** list each flight, stay, car, activity or tour with its identifier (flight number, hotel or tour name) and its printed times. Nothing else.
2. **Dates:** per item, matched against dates the text prints (the year always from the text), as the #768 leg-dates question does now.
3. **Places and details:** per item: airports, hotel name and address, seat, fare.

Each pass fills only what's still missing and every answer is checked before use. Code keeps what it already does reliably (markup and layouts first; the airport table, references, human dates, zones, titles; a field that fails a check dropped on its own). The known error to beat: a connecting leg's departure copied from the first leg's arrival.

**The tour reader:**

- A PDF (or body) whose structure has "Day N" headings (or dated day headings) is cut into one chunk per day, using PR 1's heading marks.
- One small question per day: the town, the hotel if named, the day's activities and meals as short lines, and any travel with its times. Checked against the chunk.
- Assembled as one `tour` booking (#768): a `stay` segment per run of nights in one place, travel segments for timed travel, day lines keyed by offset from day 1. When the tour's real start date isn't printed, the days stay relative on a stand-in date flagged for the owner, who fixes it with Shift dates.

**The switch:** PR 2 ships behind the benchmark: `--reader multipass` must score higher than `current` overall on the key (including the e-ticket and the corrected tour) before the mail check uses it. Cost: each pass is one more model call, about 6 s normally; 20–40 s per email is acceptable for a background check, and the smoke budget rises to match.

**Open for the addendum:** settled below (PR 2 addendum).

## PR 2 addendum: after PR 1's benchmark (2027-01-01; approved by the owner with two changes: passes for stays, cars and activities too, and more time rather than less accuracy)

**Status: built** on `feature/issue-776-focused-passes` (PR 2). Every part below is in the code; the benchmark's bar is checked on dev before merge. Where the build differs from this text, the build is what runs:

- **When the passes run:** whenever the single question gives no booking, **including after a model error** (a timeout on the big question is what the small ones can survive), not only after a fallback. The first pass call that throws stops every remaining pass and day question for that email.
- **Filling what's missing:** the flights pass runs on a read flight booking when a leg is on a stand-in date (`date-missing`), has no departure time, or has an empty code with a fallback zone. Nothing read is replaced.
- **The tour reader on a read tour:** only when that tour has at most one segment or a segment on a stand-in date (not whenever it has fewer segments than the days); its booking replaces the read one when it has more segments.
- **Several bookings from the passes:** none keeps the email's printed reference (whose it is can't be known).
- **The items pass** doesn't run when the tour reader gave a booking.
- **Day questions:** `num_ctx` 4096, at most 20, none started after 600 s; later days keep their `Day N` heading as the day line.
- **Smoke:** cases `flight`, `hotel`, `e-ticket-pdf`, `tour-pdf`, `guesthouse`, with worst-case model calls 4/4/4/7/4 = 23; each email gets calls × the timeout + 45 s, the wrapper 23 × the timeout + 5 × 45 s + 30 s (1635 s at 60 s), at least 300 s.
- **Modules:** `utils/tripMailPasses.js` (the runner), `tripMailPassFlights.js`, `tripMailPassItems.js`, `tripMailTour.js`; shared constants moved to `tripMailText.js`.
- **nginx and the page:** as in Risks below, in all three templates, tested by `scripts/tests/test-nginx-versions.sh`.

### What PR 1's numbers showed

On dev, with the owner's three PDF emails corrected and accepted into the key (10 emails, window 8,192), the current reader scores **48.9%** of fields, at about 21 s per email, with the GPU only partly holding the model at that window (`gpu=partial`):

- The 7 emails that already read well (Aurigny and Booking.com layouts, and two flight emails whose PDFs the model read, one with 4 legs) still score **98%**.
- **The e-ticket:** its text is clean and its flight block reaches the model, but the single question still answers `{"bookings": []}`, scoring 0 of 20 fields.
- **Both tours:** the single question answers nothing, and the tour fallback saves one undated stay. That's 1 of 9 segments (5 of 59 fields) for the text itinerary and 1 of 11 (4 of 70) for the OCR'd scan. The towns score 0 of 21.

The small model can answer the full booking schema for a short email, but not for a long e-ticket or a 13-day itinerary. Small, focused questions are the fix, as #776 planned.

### When the passes run

The passes don't run for every email, only when the single question didn't read it, so the 98% emails are untouched and no slower:

- **Flights pass:** when the single question (with the leg-dates follow-up) gives no booking, or only the plain or tour fallback, and the email or its PDFs hold a flight signal (a flight number in a kept block, or a route heading).
- **Tour reader:** when the email's PDFs (or its body) hold 2 or more Day blocks (PR 1's blocks, including OCR'd `DAY N` lines). It replaces the one-stay tour fallback. It also runs when the single question did return a tour booking, if that booking has fewer segments than the itinerary has days with a town. The longest itinerary wins.
- **Items pass** (stays, cars, activities): when the single question gives no booking, or only a fallback, and the text holds a stay, car or activity signal (check-in/check-out, pick-up/drop-off, a hotel, a lodging or rental word with a date).
- **Filling what's missing:** the flights pass also runs when the single question did read a flight booking but a leg has no date, no departure time or an unprinted code. It fills only those empty fields, and only with values that pass the checks. Nothing the single question read well is replaced. The owner prefers more time to less accuracy.
- More than one can run for one email (a tour PDF plus a flight e-ticket): each gives its own booking.

### The flights pass

- **One question**, on the body plus the PDFs' kept blocks, under the same budget: "List every flight leg. For each: flight number, where it leaves from and where it lands (as printed), its date as printed, departure time, arrival time." Six fields, one JSON list, nothing else.
- **Checks in code, each value on its own:**
  - the flight number by `isFlightNumber` and printed in the text;
  - the times by `parseClockTime`;
  - the date must be one the text prints (`printedDates`, the year from the text, else from the received date, flagged `date-check`);
  - the places through the airport table (a printed code, else the airport's name, else the city's only airport, flagged `code-from-city`).

  A value that fails is dropped, and the leg is kept if it still has a date.
- **Built** into one flight booking with a segment per leg. The reference comes from `emailReference`, the provider from the sender rules, the title from `tripMailTitle` and the zones from the airport table, the same as today's model path. A leg's arrival after midnight moves to the next day; the existing span checks still refuse impossible legs.
- **Added after the dev run (owner-approved, 2027-01-01): flight blocks read in code.** On dev, an airline e-ticket in a column layout still ended as a plain draft: its flight block reached the model whole, but the 3B model answered no legs to both questions. So when the flights answer gives no usable leg (`empty`, `not-json` or a model error; also with the passes stopped, as no model is asked), `utils/tripMailFlightBlocks.js` reads the PDFs' kept blocks in code: a route line with ✈ or →, one line of exactly two clock times, one flight number and a printed date make a leg (a later printed arrival date is honoured); anything that can't be paired gives none. The legs go through `flightsValue` and the model path's checks as a model answer, with no model call; gap filling uses them for a leg the answer lacks. Logs: ` source=model|blocks` on the flights debug line, ` flight_blocks=N` on the marker. Pass bookings with no tour on an email that reads as a tour today also get today's tour fallback draft beside them (` tour_fallback=1`), so a failed tour reader never loses it.
### The items pass (stays, cars, activities)

- **One question**, on the body plus the kept blocks: "List every hotel stay, car hire and booked activity. For each: its kind, its name (hotel, rental company or activity), the town, its start date and end date as printed, and a start and end time if printed." Seven fields.
- **Checks in code:** the dates must be printed (`printedDates`, the same rules as flights); the times by `parseClockTime`; the name and town must appear in the text. A stay's end must be after its start; a reversed pair is dropped, not swapped.
- **Built** as one booking per item (a stay, car or activity booking with one segment), the same as the single question's bookings, with the zone from the town, the reference by `emailReference` when one is printed near the item, and the title from `tripMailTitle`.
- **Tested** with made-up emails (a guesthouse confirmation in prose with no fixed layout, a car hire with pick-up and drop-off times, an activity with a time). No email in today's key fails on these types, so the benchmark scores them once one reaches the key. It also checks that the pass never runs on, and never changes, the emails that already read.

### The tour reader

- **Chunks:** one per Day block (PR 1's `pdfBlocks`), in order, numbered by the printed day number. Duplicate or missing numbers are logged as counts.
- **One small question per day:** "For this day: the town where the night is spent and its country, the hotel or lodging name if it is named, up to 4 short lines of what happens, the meals, and any travel (flight, boat, bus, train) with from, to and a time if printed."
- **Checks:** the town and the hotel name must appear in that day's chunk (case-insensitive), or they are dropped. Lines are cut at 300 characters and at most 4 are kept. Travel is kept only if both its places appear in the chunk.
- **The tour's dates:** the start date comes from a printed range in the body or PDF (`Dates: 30 Jan 2027 - 11 Feb 2027`, `Trip Date: Jan 15 - 27, 2027`, read in code by `tripMailDates`). Day 1 is the range start. The nights run to the range end, so the last town's stay ends on it. If no range is printed, the days stay relative on the received date, flagged `date-missing`, and the owner fixes it with Shift dates. If the day count and the range disagree by more than one day, the start is flagged `date-check`.
- **Assembly:** one `tour` booking (#768):
  - a `stay` segment per run of consecutive nights in one town, named by its hotel when named, else "Hotel";
  - a date-only `flight` or `transport` segment per travel line;
  - the day lines keyed by offset (town, then the activity lines, then meals);
  - the zone from the town (airport table city), else the country, else the fallback, flagged.

  The title is the tour's name (the PDF's first big heading, or `Trip:` / `Trip Name:`), and the provider follows the sender rules.
- **Limits:** at most 20 day questions per email. Later days keep their day lines from the chunk text only (the heading line), with a count logged. Each day question is sent with `num_ctx` **4096**, since a day chunk is under 2,000 characters; the smaller window should fit the model fully on the 4 GB GPU, and the benchmark confirms it.

### The window

`TRIPS_OLLAMA_CTX` stays 8,192 for the single question and the flights pass. Day questions use 4,096 (above). The benchmark runs `--ctx 4096,8192` to compare.

### Logging, benchmark, smoke

- **Marker:** gains ` passes=flights,items,tour filled=N days=N days_read=N` (counts only). There's a debug line per pass: `[trips/mail] extract — pass=flights|items|tour-day outcome=ok|empty|not-json|model-error legs=N|items=N|day=N ms=N`.
- **Benchmark:** gains `--reader single|multipass` (default `multipass`). `single` is PR 1's reader, for comparison.
- **Smoke check:** gains a made-up `tour-pdf` case (4 invented days with an OCR-style `DAY N` layout, a printed date range, one boat) and a made-up `guesthouse` case (a stay in prose, no fixed layout). Its budget is raised to the extra calls: each email gets (2 + days) × the model timeout, and the wrapper total is recomputed.

### The bar before merge

- **Overall** on the dev key, at 8,192, must rise from **48.9%**.
- **No email that scores 98–100% today may score lower.**
- **The e-ticket:** at least 16 of its 20 fields.
- **Each tour:** at least 75% of its segments, with the right towns.

Reported in the PR as the benchmark's printed counts.

### Risks

- **Time per email:** a 13-day tour means about 14 model calls, roughly 40–90 s. The owner prefers accuracy to speed. The mail check runs in the background, so that's acceptable.
- **The waiting page:** nginx gives up on a proxied request after 60 s (its default `proxy_read_timeout`), which cut Check now and Read again short on long reads. PR 2 adds a `location ^~ /api/trips/mail/` to the dev, prod and local nginx templates, with the same proxy settings as `/api/` and `proxy_read_timeout`/`proxy_send_timeout` of **900 s**. It is only for those routes; every other API keeps 60 s. The Trips page says "Checking… this can take a few minutes for PDFs and tours" while it waits. #769 (answer at once, report later) is then no longer needed for this; it stays open as a nicety.
- **A day chunk can hold two towns** (a travel day). The night's town is asked for explicitly, and the day line keeps both.

## Risks

- **Check now and Read again may run past nginx's 60 s timeout** with PDFs and, later, several passes per email. The job itself finishes; only the button's reply is lost. #769 (202 + poll) is the fix; raise its priority if PR 1's timings show it.
- **A bigger window may not fit the GPU** alongside the model, pushing part of it to the CPU and slowing every read. The benchmark measures it before the default is trusted.
- **Line rebuilding on unusual layouts** (rotated text, multi-column itineraries) may order text oddly. The viewer's `--pdf` mode exists to see this on real PDFs, with the owner's go-ahead.

## Calls made for the builder (the owner may overrule)

- The limits: 3 PDFs, 10 MB, 40 pages, 60,000 characters, 15 s, 256 MB.
- PDFs are fetched only after the sender check passes; names are never used or logged.
- Fixed layouts read the body only; the model, dates, codes, references and the tour fallback read body plus PDFs.
- When over budget with PDFs: body guaranteed a quarter, PDFs share the rest, unused room back to the body.
- `TRIPS_OLLAMA_CTX` (4096–32768), default 8,192, same on dev and prod; budget from the window at about 3 characters a token, 1,500 tokens kept for the reply.
- One child process per PDF under an OS data limit, killed on time or memory (changed from a worker thread, see the addendum).
- Heading heuristic: ≥ 1.25× body size, or every item of the line in a bold font (the font's real name matching `Bold`/`Black`/`Heavy`, read in the child) and the line ≤ 80 characters. In PR 1 headings are by size only: bold can't be read through `getTextContent` (it gives font ids, not names).
- Travel blocks: 2 signal kinds to keep a block; a PDF with none kept goes in whole; code checks read the body and every PDF whole. A `Day N` heading always starts a block; when a PDF has 2 or more Day blocks, all are kept.
- OCR: 20 pages, 200 dpi, 120 s a PDF, 30 s a page, Tesseract TSV through `linesFromItems`.
- The benchmark's key is confirmed email bookings as they are now; drafts of the same email ignored; titles and notes unscored; matching by reference then date.
- (Owner's decision, not a call: AI helpers may run the benchmark without asking each time; the viewer stays "only when asked".)
- PR 2's switch only if it scores higher overall.

## Left to the builder

- The exact line-grouping tolerances and column-gap width.
- How the worker is loaded and how pdfjs's packaged font and CMap data are reached without a network fetch.
- The benchmark's exact output layout, within counts only.
- Whether `fakeMailSource` attachments go through an injected fetch or an injected attachment reader, as long as the real filter and caps run.
- The made-up PDF helper's shape.
