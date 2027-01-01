# Trip mail PDF attachments and first benchmark (PR 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Forwarded trip emails have their PDF attachments read safely in memory and fed to the booking reader with an explicit model window, and a dev-only benchmark scores the reader against the owner's accepted bookings.

**Architecture:** `tripMailGraph.js` lists and downloads PDF attachments (after the sender check) within caps; `tripMailPdf.js` parses each in a killable `worker_thread` running `pdfjs-dist`, and `tripMailPdfLines.js` rebuilds lines with heading marks; `tripMailText.js` joins body and PDF text inside a budget derived from `TRIPS_OLLAMA_CTX`, which `askOllama` now sends as `num_ctx`. The viewer gains `--pdf`; `trip-mail-bench.js` re-reads accepted emails and prints scores only.

**Tech Stack:** Node 26 ES modules, `pdfjs-dist` ^6.5 (new), `worker_threads`, Vitest, PostgreSQL (key query), Puppeteer admin E2E, local Ollama.

**Spec:** `docs/superpowers/specs/2027-01-01-trip-mail-pdf-multipass-design.md` — read "PR 1 design" first; this plan argues from it. Background: `2026-12-31-trip-segments-design.md`.

**One PR** to `dev` after all tasks: `Refs #760`, `Refs #776` (never `Closes`). Labels `security`, `feature`, `high priority`.

**Where and how to run things.** Work only in the scratch clone `/tmp/claude-1000/s/984927253570/scratchpad/repo` on `feature/issue-760-pdf-attachments`, never in `~/MyPortfolioSite-dev`. The host has no node: use the runner `/tmp/claude-1000/s/984927253570/scratchpad/run-tests.sh` (called `RUN` below):
- `RUN main <vitest files…>` — unit tests (DB faked), `DEPLOY_ENV=dev`.
- `RUN db <files>` — real-PostgreSQL tests (`vitest.db.config.js`).
- `RUN npm <args>` — npm in `backend/`; `RUN install` after `package.json` changes; `RUN node <args>`.

**Commit and push after every task** (the owner's rule: no work lost at a usage limit): `git add <files> && git commit -m "<imperative summary>" -m "Refs #760" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>" && git push`. Never a `Claude-Session` trailer or session link.

## Global Constraints

- Local Ollama only; never Anthropic or another remote service on email or PDF content.
- Limits (exact): at most **3** PDFs per email, **10 MB** (10 × 1024 × 1024 bytes) each, **40** pages each, **60,000** characters of text each, **15 s** parse time each, **256 MB** worker heap (`maxOldGenerationSizeMb: 256`).
- PDFs are fetched only after `checkSender` passes. Never written to disk, the database, logs, pushes or audit details. The attachment **name** is used only for the `.pdf` test: never logged, never shown to the model or the viewer.
- pdfjs options (exact): `data` only (never `url`), `isEvalSupported: false`, `disableFontFace: true`, `useSystemFonts: false`, `enableXfa: false`, `disableAutoFetch: true`, `disableStream: true`, `verbosity: 0`; no network access of any kind.
- `TRIPS_OLLAMA_CTX`: whole number **2048–32768**, default **8192**, a bad value warned once; sent as `options.num_ctx` on every trips request.
- Budget: `Math.floor((ctx − Math.ceil(INSTRUCTIONS.length / 3) − 1500) × 3)` characters. With PDFs and over budget: body at most `Math.floor(budget / 4)`, PDFs share the rest in order.
- Attachment header line (exact): `=== Attachment N (PDF, P pages) ===` (N from 1, P the pages read).
- Heading: line size ≥ **1.25×** the page's body size, or (bold font name matching `/Bold|Black|Heavy/i` and ≤ **80** characters).
- PDF failure reasons (exact): `encrypted`, `broken`, `timeout`, `memory`, `no-text` (under **20** characters over all pages). Attachment skip reasons (exact): `not-pdf`, `inline`, `item`, `too-big`, `over-count`.
- Log lines, counts only, prefix `[trips/mail]`: `pdf — found=N read=N pages=N chars=N skipped=<r:N,…> failed=<r:N,…> ms=N`; `pdf worker — reason=timeout|memory` (warn); extract marker gains ` pdfs=N pdf_chars=N cut_chars=N ctx=N` when PDFs were read.
- Fixtures are made up: no real airline, tour company, route, date or name from the owner's emails. The trips forwarding address is never written anywhere.
- Fixed layouts (Aurigny, Booking.com) and `forwardedSender` read the body only; the model, leg dates, airport codes, printed dates, references, salvage and the tour fallback read the combined text.
- Docs move with the code in the task that changes the behaviour.

## Review Focus

1. **An email with PDFs whose sender check fails:** no attachment is listed or downloaded. Test in Task 5.
2. **A PDF that hangs or bloats the parser:** its worker is terminated at 15 s or on its heap cap, the reason counted, and the next PDF and the email's read still happen. Tests in Task 2 and Task 5.
3. **Graph lists an attachment as small but streams more than 10 MB:** the download is aborted at the cap (`too-big`) without buffering the rest. Test in Task 3.
4. **PDF text containing `<<<EMAIL_END>>>` look-alikes, or body + PDFs far over budget:** markers scrubbed, nothing past the budget reaches the prompt, body capped at a quarter, `cut_chars` counted. Test in Task 4.
5. **Encrypted, scanned or broken PDFs:** each counted by reason, and the email is still read from its body into a draft (never lost). Tests in Task 2 and Task 5.

---

### Task 1: Lines and headings from text items

Pure code, no PDF library yet.

**Files:**
- Create: `backend/utils/tripMailPdfLines.js`
- Test: `backend/tests/utils/tripMailPdfLines.test.js`

**Interfaces:**
- Produces: `linesFromItems(items: { str: string, x: number, y: number, height: number, width: number, fontName: string, bold?: boolean }[]) → { text: string, size: number, heading: boolean }[]` — `y` grows upward (PDF space); lines top to bottom; `size` the line's median item height ÷ the page's body size (char-weighted median height of all items), rounded to 2 decimals. `bold` is supplied by the caller (Task 2 derives it from the font's real name).
- Produces: `pagesToText(pages: { number: number, lines: { text }[] }[], maxChars: number) → { text: string, cut: number }` — pages joined with a blank line between, lines with `\n`, cut at `maxChars`; `cut` = characters dropped.

- [ ] **Step 1: Write the failing tests** in `tripMailPdfLines.test.js`:
  - `groups items on one baseline into one line, left to right` — items `{str:'B',x:50,y:700}`, `{str:'A',x:10,y:700.8}` (height 10) → `[{ text: 'A B', … }]`.
  - `orders lines top to bottom` — y 700 then y 680 → two lines in that order; an item at y 690.5 with height 10 joins neither (tolerance is 40 % of the height).
  - `keeps table columns apart` — items at x 10 ("Flight", width 30) and x 200 ("Departs") → `'Flight  Departs'` (two spaces when the gap exceeds 3 × the average character width); a normal word gap → one space; touching items (gap < 0.15 × char width) → no space.
  - `marks headings by size` — body items height 10, one item height 13 alone on its line → that line `heading: true`, `size: 1.3`; a 12-high line → `heading: false` (1.2×).
  - `marks short bold lines as headings` — `bold: true`, text `'Day 3 · Riverton'` → heading; a bold line of 81 characters → not.
  - `ignores empty and whitespace items`; `an empty page gives []`.
  - `pagesToText joins pages and cuts` — two pages → `'l1\nl2\n\nl3'`; with `maxChars: 5` → `{ text: 'l1\nl2', cut: 5 }`.
- [ ] **Step 2: Run** `RUN main tests/utils/tripMailPdfLines.test.js`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** both functions in `tripMailPdfLines.js` (header comment: what it does, that it never logs). Sort by `y` descending, cluster by `|y − lineY| ≤ 0.4 × height`, then sort each line by `x`.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit and push** (`feat: rebuild PDF text lines with heading marks`).

### Task 2: The sandboxed PDF reader and the test PDF builder

**Files:**
- Modify: `backend/package.json`, `backend/package-lock.json` (add `pdfjs-dist` `^6.5`)
- Create: `backend/utils/tripMailPdf.js`, `backend/utils/tripMailPdfWorker.js`
- Create: `backend/tests/helpers/makePdf.js`
- Test: `backend/tests/utils/tripMailPdf.test.js`
- Modify: `docs/DEPENDENCIES.md` (Notable runtime dependencies entry)

**Interfaces:**
- Consumes: `linesFromItems`, `pagesToText` (Task 1).
- Produces: `PDF_OPTIONS` (the frozen pdfjs options from Global Constraints) and `PDF_LIMITS = Object.freeze({ maxFiles: 3, maxBytes: 10485760, maxPages: 40, maxChars: 60000, timeoutMs: 15000, heapMb: 256 })`.
- Produces: `readPdf(bytes: Uint8Array, limits = PDF_LIMITS) → Promise<{ ok: true, pages: { number, lines }[], pageCount: number, readPages: number, chars: number, cut: number } | { ok: false, error: 'encrypted'|'broken'|'timeout'|'memory'|'no-text' }>`. Never throws. Logs `[trips/mail] pdf worker — reason=…` at warn on timeout or memory.
- Produces: `readPdfs(pdfs: { bytes }[], limits = PDF_LIMITS) → Promise<{ results: (ok result)[], failed: Record<reason, number>, pages: number, chars: number }>` — one at a time, in order.
- Produces: `pdfText(result, maxChars = PDF_LIMITS.maxChars) → string` (via `pagesToText`).
- Produces (tests only): `makePdf({ pages: [[{ text, x, y, size = 11, bold = false }]], encrypted = false, javascript = false, image = false }) → Buffer` — a valid minimal PDF (Helvetica / Helvetica-Bold Type1 fonts, one content stream per page, correct xref). `encrypted` adds a standard-handler `/Encrypt` dict (R 2, V 1) whose `/U` doesn't match an empty password, so pdfjs asks for one; `javascript` adds an `/OpenAction` JavaScript action; `image` gives pages with no text operators.
- Internal seam: `readPdf` accepts a third argument `{ workerUrl }` so tests can point at a stub worker that hangs or allocates without bound.

- [ ] **Step 1: Add the dependency.** `RUN npm install pdfjs-dist@^6.5 --save` then `RUN npm audit --omit=dev`. Expected: added, no advisory for pdfjs-dist. Check whether `@napi-rs/canvas` was installed (`RUN npm ls @napi-rs/canvas`) and whether npm warned about an install script; if so, deny it in `allowScripts` (`RUN npm install-scripts deny @napi-rs/canvas`). Record the outcome in the DEPENDENCIES.md entry (justification per the spec's Dependency section).
- [ ] **Step 2: Write the failing tests** in `tripMailPdf.test.js` using `makePdf`:
  - `reads a two-page e-ticket table into pages and lines` — made-up legs (`XX 101`, `AAA → BBB`, date on its own line) → `ok`, `readPages: 2`, the leg line text present, `pdfText` holds both pages.
  - `marks a Day heading` — a 16-pt "Day 1 · Sampleton" over 11-pt body → that line `heading: true`.
  - `stops at the page cap` — 45 pages, `maxPages: 40` → `readPages: 40`, `pageCount: 45`.
  - `cuts text at the character cap` — `maxChars: 100` → `chars ≤ 100`, `cut > 0`.
  - `refuses an encrypted PDF` → `{ ok: false, error: 'encrypted' }`.
  - `refuses bytes that aren't a PDF, and a truncated PDF` → `broken`.
  - `a scan with no text` (`image: true`) → `no-text`.
  - `a PDF with a JavaScript action is read as text only` — `ok`, its text read, nothing else happens.
  - `the pdfjs options are exactly the safe set` — exported `PDF_OPTIONS` (used by the worker) deep-equals the Global Constraints options.
  - `terminates a hung worker at the time cap` — stub worker that never answers, `timeoutMs: 300` → `timeout`, resolves within 1 s, the warn line logged.
  - `a worker over its heap dies as memory` — stub worker that allocates without bound, `heapMb: 32` → `memory`.
  - `readPdfs counts failures and keeps going` — `[broken, good, encrypted]` → one result, `failed: { broken: 1, encrypted: 1 }`.
- [ ] **Step 3: Run** `RUN main tests/utils/tripMailPdf.test.js`. Expected: FAIL.
- [ ] **Step 4: Implement** `makePdf`, then `tripMailPdfWorker.js` (imports `pdfjs-dist/legacy/build/pdf.mjs`; reads `workerData`/message bytes; per page `getTextContent()`, maps items to Task 1's shape with `y = transform[5]`, `x = transform[4]`, `height = Math.abs(transform[3]) || height`, `bold` from `page.commonObjs`' font name when available else `fontName`; maps `PasswordException` → `encrypted`, other load errors → `broken`) and `tripMailPdf.js` (`new Worker(url, { resourceLimits: { maxOldGenerationSizeMb } })`, bytes transferred, timer → `terminate()` → `timeout`; `ERR_WORKER_OUT_OF_MEMORY` → `memory`; `no-text` when total chars < 20). Reach pdfjs's packaged standard fonts/CMaps from disk (`standardFontDataUrl` as a path under `node_modules/pdfjs-dist/`) or not at all — never a URL to a host.
- [ ] **Step 5: Run** the same command. Expected: PASS. Then `RUN main` (whole suite). Expected: PASS.
- [ ] **Step 6: Commit and push** (`feat: read trip mail PDFs in a sandboxed worker`), including `package.json`, the lock file and DEPENDENCIES.md.

### Task 3: Fetching PDF attachments through Graph

**Files:**
- Modify: `backend/utils/tripMailGraph.js`
- Modify: `backend/utils/tripMailJob.js` (only `fakeMailSource`)
- Test: `backend/tests/utils/tripMailGraph.test.js`, `backend/tests/utils/tripMailJob.test.js` (fake source part)

**Interfaces:**
- Consumes: `PDF_LIMITS` (Task 2).
- Produces: Message gains `graphId: string|null` and `hasAttachments: boolean` (`MESSAGE_FIELDS` adds `id`, `hasAttachments`).
- Produces: `selectPdfAttachments(list: { '@odata.type'?, id, name, contentType, size, isInline }[], limits = PDF_LIMITS) → { keep: typeof list, skipped: Record<'not-pdf'|'inline'|'item'|'too-big'|'over-count', number> }` — file attachments only (`item` for `#microsoft.graph.itemAttachment`, `not-pdf` for reference attachments and non-PDF files), PDF by `contentType` `application/pdf` or name ending `.pdf` (case-insensitive), listed `size` over `maxBytes` → `too-big`, beyond `maxFiles` → `over-count`; Graph's order kept.
- Produces: `isPdfBytes(bytes: Uint8Array) → boolean` (`%PDF-` prefix).
- Produces: `fetchPdfAttachments(message, { fetchImpl = globalThis.fetch, getToken = getGraphAccessToken, limits = PDF_LIMITS } = {}) → Promise<{ pdfs: { bytes: Uint8Array, index: number }[], skipped: Record<reason, number> }>` — returns `{ pdfs: [], skipped: {} }` without any request when `!message.hasAttachments || !message.graphId`; lists `GET ${GRAPH}/me/messages/{graphId}/attachments?$select=id,name,contentType,size,isInline`, downloads each kept one from `…/attachments/{id}/$value` reading `res.body` chunk by chunk and aborting past `maxBytes` (`too-big`), `isPdfBytes` else `not-pdf`. Graph errors throw `MailCheckError` as `graphGet` does.
- Produces: `graphMailSource.pdfAttachments(message, opts)` = `fetchPdfAttachments`; `fakeMailSource(messages).pdfAttachments(message)` runs `selectPdfAttachments` + the byte cap + `isPdfBytes` over `message.attachments` (`[{ '@odata.type'?, name, contentType, isInline, bytes }]`, `size` = `bytes.length`).

- [ ] **Step 1: Write the failing tests:**
  - `selectPdfAttachments` — inline PDF → `inline`; item attachment → `item`; `image/png` → `not-pdf`; `application/octet-stream` named `TICKET.PDF` → kept; listed size 10485761 → `too-big`; five PDFs → three kept, `over-count: 2`.
  - `fetchPdfAttachments makes no request without attachments` — `hasAttachments: false` → fetch spy not called.
  - `downloads kept PDFs with the token` — fake fetch answering the list then bytes → `pdfs.length === 1`, both URLs start with `https://graph.microsoft.com/v1.0/`, `Authorization: Bearer` sent.
  - `aborts a download that streams past the cap` — list says 1000 bytes, body streams 11 MB in 1 MB chunks → `skipped['too-big'] === 1`, the stream is cancelled after at most 11 chunks (count reads).
  - `refuses bytes that don't start %PDF-` → `not-pdf`.
  - `toMessage carries graphId and hasAttachments`; the listing's `$select` contains `id` and `hasAttachments`.
  - `fakeMailSource().pdfAttachments applies the same filter and caps`.
- [ ] **Step 2: Run** `RUN main tests/utils/tripMailGraph.test.js tests/utils/tripMailJob.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** per the Interfaces; update `tripMailGraph.js`'s header comment (attachments, read only, names never used).
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit and push** (`feat: fetch PDF attachments of trip emails through Graph`).

### Task 4: The model window and the combined text

**Files:**
- Create: `backend/utils/tripMailText.js`
- Modify: `backend/utils/tripMailExtract.js`
- Modify: `.env.example`, `.env.dev-server.example` (after `TRIPS_OLLAMA_TIMEOUT_MS`)
- Test: `backend/tests/utils/tripMailText.test.js`, `backend/tests/utils/tripMailExtract.test.js` (update the `MAX_EMAIL_CHARS` test, add PDF cases)

**Interfaces:**
- Consumes: `pdfText` (Task 2).
- Produces (`tripMailText.js`): `REPLY_RESERVE_TOKENS = 1500`; `textBudget(ctx: number, instructionChars: number) → number` (the Global Constraints formula); `readerText({ bodyText: string, pdfs: { text: string, pages: number }[], budget: number }) → { text: string, bodyChars: number, pdfChars: number, cutChars: number }` — scrubs marker look-alikes (`scrubMarkers`, moved here and re-exported from `tripMailExtract.js`) in body and PDF text; headers per Global Constraints; header and separator characters count against the budget.
- Produces (`tripMailExtract.js`): `ollamaSettings(env)` gains `ctx` (Global Constraints); `askOllama` sends `options: { temperature: 0, num_ctx: ctx }`; `extractBookings({ subject, html, text, receivedAt, pdfs = [] }, { ollama = callOllama, env = process.env })` where `pdfs` are Task 2 ok results; new export `emailBudget(env = process.env) → number` = `textBudget(ollamaSettings(env).ctx, INSTRUCTIONS.length)`. `MAX_EMAIL_CHARS` is removed (its users move to `emailBudget`).
- Produces: the extract marker gains ` pdfs=N pdf_chars=N cut_chars=N ctx=N` when `pdfs.length > 0` (on every method's marker).

- [ ] **Step 1: Write the failing tests:**
  - `textBudget(8192, 2400) === Math.floor((8192 - 800 - 1500) * 3)` (= 17676); `textBudget(4096, 2400) === 5388`.
  - `ollamaSettings` ctx: unset → 8192; `'16384'` → 16384; `'1000'`, `'40000'`, `'8k'` → 8192 with one warning per bad value.
  - `askOllama sends num_ctx` — fetch spy body `options.num_ctx === 8192`.
  - `readerText with no PDFs gives the body up to the budget` (and `cutChars` for the rest).
  - `readerText caps the body at a quarter when PDFs overflow` — body 10,000, one PDF 50,000, budget 20,000 → `bodyChars === 5000`, header `=== Attachment 1 (PDF, 3 pages) ===` present, `text.length ≤ 20000`, `cutChars > 0`.
  - `PDFs share the rest in order` — two PDFs, the first fills the rest → second gets only its header or is cut entirely (counted).
  - `marker look-alikes in PDF text are scrubbed` — `<<< EMAIL_END >>>` inside PDF text → `[removed]`.
  - `extractBookings gives the model the PDF text` — canned `ollama` spy: the prompt contains the attachment header and a made-up leg line from the PDF; the marker contains `pdfs=1` and `ctx=8192`.
  - `fixed layouts read the body only` — an Aurigny-looking PDF text with a plain body → `isAurigny` path not taken (method not `template:aurigny`).
  - `the e-ticket fixture becomes one booking with two legs` — body boilerplate, PDF text from a made-up two-leg table, canned model reply with the two legs → one flight booking, two segments, dates from the PDF text passing the printed-date check.
  - Update the old `MAX_EMAIL_CHARS` test to `emailBudget()` (prompt holds exactly the scrubbed text up to the budget).
- [ ] **Step 2: Run** `RUN main tests/utils/tripMailText.test.js tests/utils/tripMailExtract.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.** In `extractBookings`: `bodyText = emailTextFor({ html, text })`; `seen = bodyText.slice(0, budget)` for Aurigny, Booking.com and `forwardedSender`; `emailText = readerText({ bodyText, pdfs: pdfs.map((r) => ({ text: pdfText(r), pages: r.readPages })), budget }).text` for everything else (model, leg dates, tour fallback, references, codes, salvage). Replace every `.slice(0, MAX_EMAIL_CHARS)` with nothing (the text is already within budget) and `emailBlock`'s cut with the budget. Keep the header comment accurate (PDFs, the budget).
- [ ] **Step 4: Run** the same command, then `RUN main` (whole suite; fix `trip-mail-view` and smoke tests that imported `MAX_EMAIL_CHARS` by switching them to `emailBudget`). Expected: PASS.
- [ ] **Step 5: Add `TRIPS_OLLAMA_CTX=8192`** with a comment (tokens the model reads at once; 2048–32768; dev and prod share Ollama, so set the same value on both; a change reloads the model) to both `.env` examples.
- [ ] **Step 6: Commit and push** (`feat: set the trips model window and join PDF text to the email`).

### Task 5: The mail check reads attachments

**Files:**
- Modify: `backend/utils/tripMailJob.js`
- Modify: `backend/scripts/tests/test-admin-e2e.js` (I20, one new step)
- Test: `backend/tests/utils/tripMailJob.test.js`

**Interfaces:**
- Consumes: `source.pdfAttachments` (Task 3), `readPdfs` (Task 2), `extractBookings(…, { pdfs })` (Task 4).
- Produces: `runTripMailCheck({ …, readPdfsImpl = readPdfs })` (test seam); `checkMessage` calls, only after the sender check passes and only when `msg.hasAttachments` (or the fake source's message has `attachments`): `source.pdfAttachments(msg, graph)` → `readPdfsImpl(pdfs)` → `extractBookings({ …, pdfs: results })`. A thrown fetch error is logged as `[trips/mail] pdf — … failed=fetch:1` and the email is read without PDFs.
- Produces: exported `pdfLine({ found, read, pages, chars, skipped, failed, ms }) → string` (the Global Constraints line; reasons sorted, `none` when empty).

- [ ] **Step 1: Write the failing tests:**
  - `never lists attachments of a rejected sender` — failing sender, `pdfAttachments` spy → not called.
  - `reads PDFs of an accepted email and passes them to the reader` — fake source message with a `makePdf` attachment, canned `ollama` → the prompt holds the PDF text; one `pdf —` line with `found=1 read=1`.
  - `a PDF that fails still leaves a draft` — `readPdfsImpl` answering `{ results: [], failed: { timeout: 1 } }` → the email is `imported`/`unreadable` as the body allows, never skipped; the line has `failed=timeout:1`.
  - `a fetch error is counted and the email still read` — `pdfAttachments` throws `MailCheckError('ErrorItemNotFound')` → `failed=fetch:1`, a draft saved.
  - `pdfLine never carries a name or text` — input with a name field ignored; output matches `/^\[trips\/mail\] pdf — found=\d+ read=\d+ pages=\d+ chars=\d+ skipped=\S+ failed=\S+ ms=\d+$/`.
- [ ] **Step 2: Run** `RUN main tests/utils/tripMailJob.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement**; update the file's header comment (attachments after the sender check, the new log line).
- [ ] **Step 4: Run** the same command, then `RUN main`. Expected: PASS.
- [ ] **Step 5: Add E2E I20 step (m)** after (k) in `test-admin-e2e.js`: one fake-source email with a plain body ("Your e-ticket is attached.") and a made-up PDF attachment built by an inline minimal-PDF function (the E2E can't import test helpers: copy `makePdf`'s smallest form or import `../../tests/helpers/makePdf.js` if the E2E already imports from `tests/`; check and follow the existing pattern), a canned model reply reading the PDF's leg → `interact('Trips mail I20 (m) — an emailed PDF attachment fills the draft', …)` asserting the draft has the leg's made-up flight number. Clean up its rows like (j)/(k). Syntax check: `RUN node --check scripts/tests/test-admin-e2e.js`.
- [ ] **Step 6: Commit and push** (`feat: read PDF attachments in the trips mail check`).

### Task 6: The viewer's PDF mode

**Files:**
- Modify: `backend/scripts/trip-mail-view.js`
- Test: `backend/tests/scripts/trip-mail-view.test.js`

**Interfaces:**
- Consumes: `fetchPdfAttachments` (Task 3), `readPdfs`, `PDF_LIMITS` (Task 2), `emailBudget`, `readerText` (Task 4).
- Produces: `parseArgs` accepts `--pdf` and `--extract` in any combination (`{ id, extract, pdf }`); `view` takes `fetchPdfs = fetchPdfAttachments`, `readPdfsImpl = readPdfs` (injected).
- Output with `--pdf` (every line through `redactText`): per PDF `=== Attachment N (PDF, R of P pages read, C chars) ===`, per page `--- page N ---`, lines prefixed `# ` when a heading with ` [1.6×]` after, the `CUT_LINE` where `readerText` stops; skipped/failed attachments as `Attachment skipped — reason=…` only. Without `--pdf`, PDFs aren't fetched, as today. `--extract` passes PDFs to `extractBookings` whenever `--pdf` is also given.
- The `Characters:` line uses `emailBudget(env)` instead of `MAX_EMAIL_CHARS`.

- [ ] **Step 1: Write the failing tests:** `parseArgs` with `--pdf`, `--pdf --extract`, an unknown flag refused; `--pdf prints pages, headings and the cut line` (injected PDFs with a heading and a made-up email address in a line → the address masked); `skipped attachments print the reason only` (no name in output); `without --pdf no attachment fetch`; `--pdf --extract passes pdfs to extract`.
- [ ] **Step 2: Run** `RUN main tests/scripts/trip-mail-view.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement**; update the header comment and the usage line (`[--extract] [--pdf]`).
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit and push** (`feat: show PDF text and structure in the trip mail viewer`).

### Task 7: The benchmark

**Files:**
- Create: `backend/scripts/trip-mail-bench.js`, `backend/utils/tripMailBench.js` (matching and scoring, pure)
- Test: `backend/tests/utils/tripMailBench.test.js`, `backend/tests/scripts/trip-mail-bench.test.js`, `backend/tests/db/tripMailBench.db.test.js`
- Modify: `CLAUDE.md` (Trip emails section), `docs/AI.md` (Security → trip emails rule)

**Interfaces:**
- Consumes: `fetchMessage`, `fetchPdfAttachments` (Task 3), `readPdfs` (Task 2), `extractBookings` (Task 4), `askOllama` / `ollamaSettings`.
- Produces (`tripMailBench.js`):
  - `SCORED = { booking: ['type', 'reference', 'provider'], segment: ['kind', 'start_date', 'start_time', 'end_date', 'end_time', 'start_tz', 'end_tz', 'start_city', 'end_city', 'flight_number', 'departure_airport', 'arrival_airport'] }` (cities from `start_place.city` / `start_place_city`; flight fields from `details`).
  - `matchBookings(predicted: body[], key: storedBooking[]) → { pairs: [p, k][], missing: k[], extra: p[] }` — by equal non-null reference, then by first-segment `start_date` + type; segments inside a pair by kind + `start_date`, then by position.
  - `scoreEmail(predicted, key) → { bookings: { matched, key }, segments: { matched, key }, fields: Record<field, { right, wrong, missing, extra }> }` — times compared as `HH:MM`, zones exactly, cities case-insensitively trimmed; a field absent on both sides isn't counted.
  - `addScores(total, one)`; `formatEmailLine(n, { method, pdfs, score, seconds }) → string` (`#N method=… pdfs=N bookings a/b segments a/b fields r/t s=1.2`); `formatTotals(total) → string[]` (one line per field `start_date 11/12`, then `overall 88.4%`). No other text ever printed.
  - `KEY_SQL`: confirmed bookings with `source = 'email'`, joined to `trip_mail_log` on `message_id = source_message_id`, grouped by message; drafts never selected; segments via the existing `withSegments` shape (reuse `SELECT_SEGMENTS` / export a `bookingsWithSegments(rows, db)` from `utils/trips.js` rather than duplicating it).
- Produces (script): `node scripts/trip-mail-bench.js [--ctx 4096,8192,16384] [--no-pdf] [--log <id>]` — dev-only guards copied from the viewer (share them: move `isDev` / `looksProd` into a small `backend/scripts/devOnly.js` used by both); for each `--ctx` value runs every key email with `env = { ...process.env, TRIPS_OLLAMA_CTX: value }` passed to `extractBookings` and to an `ollama` bound to that env; after each ctx value, one line `ctx=N s_per_email=X gpu=full|partial|unknown` (from Ollama's `/api/ps`: `size_vram === size` → full). `--reader` is accepted with only `current` (PR 2 adds `multipass`). Exit 0 / 1 / 2 like the viewer; an error prints name and code only.

- [ ] **Step 1: Write the failing tests:**
  - `tripMailBench.test.js`: match by reference; by date + type when no reference; a missing key booking and an extra predicted one counted; segments matched by kind + date across reordering; `start_time '09:05:00'` in the key equals `'09:05'` predicted; a field absent on both sides not counted; `formatEmailLine` and `formatTotals` exact strings for a fixed score.
  - `trip-mail-bench.test.js`: refused off dev (exit 2, no DB or Graph call); output for two canned emails contains only lines matching `/^#\d+ method=\S+ pdfs=\d+ bookings \d+\/\d+ segments \d+\/\d+ fields \d+\/\d+ s=[\d.]+$/`, totals lines and `ctx=` lines — assert that no made-up subject, reference, city or date from the canned emails appears anywhere in the output; `--no-pdf` skips `fetchPdfAttachments`; `--ctx 4096,8192` runs each email twice with the right `TRIPS_OLLAMA_CTX`.
  - `tripMailBench.db.test.js` (real PostgreSQL): the key query returns a confirmed email booking with its segments, ignores a draft from the same message, ignores a hand-entered booking, and returns nothing for an email with only drafts.
- [ ] **Step 2: Run** `RUN main tests/utils/tripMailBench.test.js tests/scripts/trip-mail-bench.test.js tests/scripts/trip-mail-view.test.js` and `RUN db tests/db/tripMailBench.db.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** per the Interfaces.
- [ ] **Step 4: Run** the same commands, then `RUN main`. Expected: PASS.
- [ ] **Step 5: Update the rule** in `CLAUDE.md` (Trip emails paragraph) and `docs/AI.md` (the trip emails bullet): add that an AI helper may run `backend/scripts/trip-mail-bench.js` on dev (`docker compose exec backend node scripts/trip-mail-bench.js [--ctx …] [--no-pdf]`) whenever it is working on the trip mail reader, without asking each time, because it prints scores and counts only; the viewer keeps "only when the owner has asked"; everything else unchanged. Name the new files in CLAUDE.md's trips mail line.
- [ ] **Step 6: Commit and push** (`feat: benchmark the trip mail reader against accepted bookings`).

### Task 8: Travel blocks for the model

Owner decision after reading the real PDFs (spec → "PR 1 addendum" → "Travel blocks"): the e-ticket's one flight is lost in boilerplate, so the model gets only travel-like blocks.

**Files:**
- Create: `backend/utils/tripMailPdfFocus.js`
- Modify: `backend/utils/tripMailExtract.js` (model text uses focused PDFs; code checks keep the full text), `backend/scripts/trip-mail-view.js` (`[kept]` marks, `focus=K/N`), `backend/scripts/trip-mail-bench.js` + `backend/utils/tripMailBench.js` if needed (`--no-focus`)
- Test: `backend/tests/utils/tripMailPdfFocus.test.js`, additions to `tripMailExtract.test.js`, `tests/scripts/trip-mail-view.test.js`, `tests/scripts/trip-mail-bench.test.js`

**Interfaces:**
- Consumes: Task 2's ok result (`pages[].lines[] { text, size, heading }`), `pdfText`; `printedDates`/`parseClockTime` (`utils/tripMailDates.js`), `isFlightNumber`, `emailReference` (`utils/tripMailFields.js`), the airport table lookups (`utils/airports.js`: `lookupAirport`, `airportCodeForName`, `airportCodeForCity`).
- Produces: `pdfBlocks(result) → { page, lines }[]` (a heading line or a page break starts a block); `blockSignals(block) → Set<'time'|'date'|'flight'|'airport'|'route'|'word'|'reference'>`; `focusPdf(result) → { text: string, blocks: number, kept: number }` — kept = blocks with ≥ 2 signal kinds, or with the `reference` signal; `text` = kept blocks joined like `pagesToText` (blank line between blocks); when `kept === 0`, `text = pdfText(result)` (whole).
- `extractBookings` builds two texts: `modelText` = `readerText({ bodyText, pdfs: pdfs.map(r => ({ text: focus ? focusPdf(r).text : pdfText(r), pages: r.readPages })), budget })` for the model prompt and the leg-dates prompt; `emailText` (full PDFs) for every code check, as today. Option `{ focus = true }` on `extractBookings`' second argument (the benchmark's `--no-focus` passes `false`). Marker gains ` focus=K/N` when PDFs were read.

- [ ] **Step 1: Write the failing tests:** an e-ticket-like made-up PDF (a page of boilerplate paragraphs, one block `Sampleton ✈ Exampleville` / `10:15  11:30` / `ZZ 104  …` / `Wed, 13 Jan 2027 …` / airport names, then two pages of rules) → `focusPdf` keeps exactly the flight block (and a `Booking Ref` block if present), `kept/blocks` right; a PDF of only prose → `kept === 0`, text whole; a tour-like PDF → each `Day N` heading starts a block; `blockSignals` detects each kind on one-line examples and not on near-misses (`10.15%`, `Page 1`); extract: the prompt given to the canned model holds the flight block but not a boilerplate sentence, while printed-date/code checks still see a date that is only in a dropped block (assert a leg date found only in the full text still passes the printed check); marker has `focus=1/4`; `{ focus: false }` gives the whole PDF; viewer shows `[kept]` and `focus=K/N`; bench `--no-focus` passes `focus: false`.
- [ ] **Step 2: Run** `RUN main tests/utils/tripMailPdfFocus.test.js tests/utils/tripMailExtract.test.js tests/scripts/trip-mail-view.test.js tests/scripts/trip-mail-bench.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** per the Interfaces (header comment: what it keeps and why, never logs).
- [ ] **Step 4: Run** the same command, then `RUN main`. Expected: PASS (11 known ECONNREFUSED failures only).
- [ ] **Step 5: Commit and push** (`feat: give the trips model the travel blocks of a PDF`).

### Task 9: OCR for scanned PDFs

Owner decision after reading the real PDFs (spec → "PR 1 addendum" → "OCR for scanned PDFs").

**Files:**
- Modify: `backend/Dockerfile` (apt: `tesseract-ocr`, `tesseract-ocr-eng`), `backend/utils/tripMailPdf.js` (`PDF_LIMITS` gains `ocrMaxPages: 20`, `ocrDpi: 200`, `ocrTimeoutMs: 120000`, `ocrPageTimeoutMs: 30000`; the OCR time cap replaces the parse cap while OCR runs), `backend/utils/tripMailPdfWorker.js` (render + Tesseract on `no-text`), `backend/utils/tripMailJob.js` (`ocr_pages=N` on the `pdf —` line), `backend/scripts/trip-mail-view.js` (`(scanned, OCR)` in the attachment header), `backend/tests/helpers/makePdf.js` (an `imageText` option: a page whose text is drawn as an image, so OCR has something to read)
- Create: `backend/utils/tripMailOcr.js` (pure: `tsvToItems(tsv: string, pageHeightPx: number) → items for linesFromItems`)
- Test: `backend/tests/utils/tripMailOcr.test.js`, additions to `tripMailPdf.test.js`, `tripMailJob.test.js`, `tests/scripts/trip-mail-view.test.js`
- Modify: `docs/DEPENDENCIES.md` (Tesseract; `@napi-rs/canvas` now used for rendering)

**Interfaces:**
- Consumes: Task 1's `linesFromItems`; Task 2's child process and limits.
- Produces: an ok result may carry `ocr: true` and `ocrPages: number`; `readPdfs` returns `ocrPages` (sum); the `pdf —` line: `… chars=N ocr_pages=N skipped=…`. `tsvToItems` maps Tesseract TSV word rows (level 5, conf ≥ 0) to `{ str, x, y: pageHeightPx - top - height, height, width, fontName: 'ocr' }`; lines/paragraph rows ignored.
- Tesseract runs via `execFile('tesseract', [pngPath|'stdin', 'stdout', '--psm', '3', 'tsv'], { timeout: ocrPageTimeoutMs, env: minimal })` — image on stdin (no temp file) if the installed version supports `stdin`, else a file under `os.tmpdir()` removed in `finally` (page images are rendered from the untrusted PDF, so a temp file is acceptable only if removed; prefer stdin). No shell. Language `eng`.
- Test seam: `readPdf(bytes, limits, { workerUrl, ocrCommand })` so unit tests can point OCR at a stub script when Tesseract isn't installed; tests that need real Tesseract are skipped when `tesseract --version` fails (like the git test in TESTING.md), and run in the backend image.

- [ ] **Step 1: Write the failing tests:** `tsvToItems` on a made-up TSV snippet (two words on one line, a bigger word as a heading) → items that `linesFromItems` turns into the expected lines with the heading marked; a scanned made-up PDF (`makePdf({ imageText: … })`) → with the stub OCR, `ok: true, ocr: true, ocrPages: 1` and the text present; with real Tesseract (skipped if absent) the words `Day 1` and a made-up town come back; an OCR that returns nothing → `no-text`; OCR past `ocrTimeoutMs` (stub sleeping) → `timeout`; 25 scanned pages → only 20 OCR'd; the job line shows `ocr_pages=1`; the viewer header shows `(scanned, OCR)`; no OCR for a PDF that has text.
- [ ] **Step 2: Run** `RUN main tests/utils/tripMailOcr.test.js tests/utils/tripMailPdf.test.js tests/utils/tripMailJob.test.js tests/scripts/trip-mail-view.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.** Add the apt packages to the Dockerfile's first `apt-get install` list. The runner image (`portfolio_dev-backend`) lacks Tesseract until rebuilt: build a local test image from the clone's Dockerfile (`docker build -t sdd-pdf-backend /tmp/claude-1000/s/984927253570/scratchpad/repo/backend`) and run the real-Tesseract tests with `IMG=sdd-pdf-backend` (edit nothing in the runner except via that env var if it supports it; otherwise run `docker run --rm -v …` directly and note the command in the report). Never touch the dev or prod stacks.
- [ ] **Step 4: Run** the same command (real Tesseract tests included in the test image), then `RUN main`. Expected: PASS.
- [ ] **Step 5: Commit and push** (`feat: read scanned trip PDFs with Tesseract`), including the Dockerfile and DEPENDENCIES.md.

### Task 10: Smoke check, docs and final checks

**Files:**
- Modify: `backend/scripts/tests/trip-model-smoke.js`, `backend/tests/scripts/trip-model-smoke.test.js`
- Modify: `scripts/deploy/deploy-lib-tests.sh` (`_trip_smoke_budget_s` and its comment), its test if one covers the budget (`grep -rn _trip_smoke_budget_s scripts/tests`)
- Modify: `docs/CHANGELOG.md`, `docs/SECURITY.md` (Mail section, viewer paragraph), `docs/TESTING.md`, `docs/RUNBOOK.md` (Trips section), `privacy/index.html` only if its forwarded-email wording doesn't already cover attachments (check; if changed, update its "Last updated" date)

**Interfaces:**
- Consumes: everything above.
- Produces: a third smoke case `e-ticket-pdf` (made-up: body "Your e-ticket is attached.", a `makePdf`-style PDF with one made-up leg; `expect` the flight number and start date) run through `readPdfs` + `extractBookings`; the script's per-email allowance becomes 2 × the model timeout + 45 s; the bash budget becomes `3 emails × (2 × timeout + 45 s) + 30 s`, at least 300.

- [ ] **Step 1: Write the failing tests:** the smoke `CASES` has three entries including `e-ticket-pdf`; `smokeTimeoutMs` gives 2 × timeout + 45000. If `grep -rn _trip_smoke_budget_s scripts/tests` finds a shell test, update it to expect `3 × (2 × 60 + 45) + 30 = 525` for the default timeout; if none exists, add none.
- [ ] **Step 2: Run** `RUN main tests/scripts/trip-model-smoke.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** the smoke case and budgets.
- [ ] **Step 4: Run** the same command, then `RUN main` and `RUN db`. Expected: PASS (both full suites).
- [ ] **Step 5: Docs.** CHANGELOG (Unreleased: PDF attachments read, `TRIPS_OLLAMA_CTX`, viewer `--pdf`, the benchmark; `Refs #760 #776`); SECURITY (attachments: after the sender check, caps, the worker sandbox and pdfjs options, never stored, names never used; the viewer's `--pdf`; the benchmark prints counts only; the Personal data table unchanged, state why in the PR); TESTING (new test files, the benchmark and how to run it, E2E I20 (m), the smoke case); RUNBOOK (reading the `pdf —` and `pdf worker —` lines, setting `TRIPS_OLLAMA_CTX`, running the benchmark with `--ctx 4096,8192,16384`, the owner step: Read again the e-ticket email, then correct and accept it so it enters the key).
- [ ] **Step 6: Final checks.** `git grep -n "MAX_EMAIL_CHARS"` → nothing. `git grep -niE "<any real provider or place you saw while debugging>"` → nothing (fixtures are made up). `RUN node --check scripts/tests/test-admin-e2e.js` → ok.
- [ ] **Step 7: Commit and push** (`docs: PDF attachments, the model window and the benchmark`).

After Task 10 the coordinator runs the whole-branch review, opens the PR (template filled, `Test-PR<N>.ps1` smoke script added once the number is known), and switches #760 to `awaiting review`.
