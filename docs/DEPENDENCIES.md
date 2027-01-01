# Dependency Management

Guidelines for adding, updating, and maintaining project dependencies.

---

## Principles

1. **Latest stable versions** — Always use the latest stable release
2. **Minimal dependencies** — Only add what's necessary
3. **Security first** — No known vulnerabilities
4. **Deliberate updates** — Never auto-pin outdated versions

---

## Adding a New Dependency

### Before adding

1. Check if functionality already exists in current dependencies
2. Research the package:
   - Is it actively maintained?
   - Does it have good test coverage?
   - What's the maintenance status / GitHub activity?
3. Verify the latest stable version: `npm outdated <package>`

### Adding the package

```powershell
npm install package@latest      # Install latest stable version
npm audit                       # Verify no vulnerabilities
git add package.json package-lock.json
git commit -m "chore(deps): add package@latest

Justification: [brief explanation of why this dependency is needed]"
```

**Always use caret ranges** in package.json:

- ✅ `^1.2.3` — Allows minor and patch updates, not breaking major versions
- ❌ `1.2.3` — Pinned to exact version (prevents updates)
- ❌ `*` — Any version (unpredictable)

---

## Updating Dependencies

### Manual updates

When updating a dependency:

```powershell
npm update package              # Update to latest compatible version
npm audit                       # Check for vulnerabilities
. scripts\dev\dev-local.ps1 test  # Run full test suite inside Docker container
git add package.json package-lock.json
git commit -m "chore(deps): update package to X.Y.Z"
```

> ⚠️ Tests run inside the Docker container — do not run `npm test` directly on your local machine. Use `. scripts\dev\dev-local.ps1 test` instead.

### Dependabot PRs

Dependabot automatically suggests dependency updates:

1. **Review the PR** — Check the changelog for breaking changes
2. **Run tests** — Ensure all tests pass: `. scripts\dev\dev-local.ps1 test`
3. **Merge when ready** — Use auto-merge or manual merge

**Grouping (`.github/dependabot.yml`, #556):** for `backend/`, only security updates are on (the frontend `scripts/vendor/` manifest also gets weekly version updates, and GitHub Actions daily ones; see GitHub Actions and Frontend vendored libraries below). Minor and patch fixes arrive grouped in one PR, and **major bumps arrive as separate PRs**. A grouped PR once hid a breaking `@simplewebauthn/server` 7 → 13 bump, so before merging any grouped PR, check its description for a major version.

**GitHub Actions (#586):** every `uses:` in `.github/workflows/` is pinned to a full commit SHA with a `# vX.Y.Z` comment, because a tag can be moved to different code. Dependabot checks for new versions every weekday and updates the SHA and the comment together. The check is daily because GitHub raises no security alerts for SHA-pinned actions, so nothing else would bring in a security fix. It skips releases less than 3 days old, in case one turns out to be malicious; for an urgent fix, update the pin by hand. To add an action, pin it the same way. This prints the commit for a tag:

```bash
gh api repos/actions/checkout/commits/v6.1.0 --jq .sha
```

**Major version updates** require:

- ✅ Full test suite passing
- ✅ Manual testing of affected features
- ✅ Review of breaking change documentation
- ✅ Explicit approval before merge

**Minor/patch updates** can merge faster:

- ✅ Tests passing
- ✅ Quick skim of changelog
- ✅ No manual testing usually needed

---

## Version Pinning Strategy

| Scenario | Strategy | Example |
|----------|----------|---------|
| Production dependency | Caret range | `^4.1.5` (allows 4.1.6, 4.2.0, etc.) |
| Dev/test tool | Caret range | `^2.1.0` |
| Experimental package | Pin major only | `^0.5.0` (0.x versions are unstable) |
| Security patch critical | Consider pinning | `4.1.5` (after major update stability issues) |

---

## Removing Unused Dependencies

When removing a dependency:

```powershell
npm uninstall package
npm audit                       # Ensure no orphaned deps
git add package.json package-lock.json
git commit -m "chore(deps): remove unused package"
```

---

## Notable runtime dependencies

A few packages are load-bearing for cross-cutting concerns and worth knowing about before adding alternatives:

- **`pino` + `pino-http`** — the backend's structured logging stack (#153). All backend code logs through `backend/utils/logger.js`; **no bare `console.log` in runtime code**. `pino-http` provides the per-request HTTP log line (method/path/status/latency) and a `req.log` child logger. Secret redaction (auth headers, tokens, passwords, refresh tokens) is configured centrally in `logger.js` — do not bypass it. `pino-pretty` (devDependency) pretty-prints in non-production; production emits JSON. Level is set by `LOG_LEVEL` (default `info`).
  - **Versions (#707 batch 2):** `pino` `^10.4.0`, `pino-http` `^11.0.0`, `pino-pretty` `^13.2.0`. pino 10's only declared breaking change is dropping Node 18; pino-http 11 just moves to pino 10. Redaction has used `@pinojs/redact` since pino 9.14, so the engine didn't change. One undeclared change: a child logger no longer gets its own level methods, it inherits the parent's, so `vi.spyOn(logger, 'info')` in a test now also sees `req.log` calls and pino-http's "request completed" call (whose argument is the live `ServerResponse`, circular). "Never logs X" tests stringify spy calls with `tests/helpers/loggedText.js`, never `JSON.stringify(spy.mock.calls)`.
  - **Before upgrading pino, pino-http or pino-pretty**, run `tests/utils/logFormat.test.js`: it pins the JSON line (`level`, `time`, `msg`, `req.id`/`method`/`url`, `res.statusCode`, `responseTime`), `[redacted]` for every redacted path in both the app logger and the request line, no request body in the request line, `LOG_LEVEL`, and `/health` at trace. Then boot the backend with `NODE_ENV=production` (JSON) and `development` (pino-pretty, what the dev site runs) and compare the log lines.

- **`sharp` (`0.35.6`, exact)** — image resizing and WebP conversion in the media processing pipeline (#174). Standard Node.js image processing library; fast, well-maintained, ships pre-built binaries (no native build toolchain needed at runtime). Used in `backend/workers/mediaProcessor.js` to process image uploads into `full/` (≤2400px) and `thumb/` (400px square) variants at quality 85. Both pipelines call `.rotate()` first, which applies the EXIF orientation (sharp otherwise ignores it, so portrait phone photos came out sideways, #634).
  - **Pinned with its Linux packages (#640):** `@img/sharp-linux-x64` and `@img/sharp-libvips-linux-x64` are listed as normal dependencies at exactly the versions sharp asks for. sharp ships them as optional packages, and npm skips an optional package whose download fails without saying so: the first dev deploy of #640 built an image without `libvips-cpp` and the backend died at boot. As required dependencies, `npm ci` fails instead. To upgrade, bump all three together (sharp's own `optionalDependencies` give the platform versions); `tests/utils/sharpPlatformPins.test.js` fails if they drift, and Dependabot groups them (`backend-sharp`). The image also runs `require('sharp')` at build time and logs `[build] sharp ok — libvips <version>`.

- **Node.js runtime (`node:26-bookworm-slim`)** — the backend image runs Node 26 LTS ("Lithium", supported until April 2029), the newest LTS (#640; owner decision: always the highest LTS). `backend/package.json` declares `"engines": { "node": ">=26" }`, and the GitHub workflows (`ci.yml`, `vendor-sync.yml`, `workspace.yml`) use `node-version: '26'`. Node 20 reached end of life in April 2026. The host's own `node` isn't used by deploys: every Node command runs in the container. Moving to a new Node major means: change the image and workflows, regenerate `package-lock.json` in a container of that version, rebuild (sharp's prebuilt binaries, Playwright's browsers), and run the full Vitest suite, the real-DB suite and a dev deploy with e2e.
- **Install scripts (`allowScripts` in `backend/package.json`):** Node 26's npm runs a package's install script only once it is approved, and warns about any it hasn't been told about. `puppeteer` is denied (`false`): its script only downloads a Chrome we never use (the image sets `PUPPETEER_EXECUTABLE_PATH` to the system Chromium). A new dependency with an install script shows up as an npm warning in the build log; approve or deny it deliberately with `npm install-scripts approve|deny <pkg>`, never `--all`.

- **`pg-boss` (`^12.43.0`)** — PostgreSQL-backed job queue for background media processing (#174). Reuses the existing PostgreSQL DB with no new infrastructure; provides retries, concurrency control, and dead-letter queue out of the box. Singleton initialized in `backend/utils/boss.js`, worker registered in `backend/workers/mediaProcessor.js`, job enqueued from `backend/routes/upload.js` and `backend/routes/travel.js`. Processing runs asynchronously so upload responses are immediate regardless of file size.
  - **Upgraded from v10 in #640** (needs Node ≥ 22.12, so it came with the Node 26 image). Clears the moderate `cron-parser <=5.10.0` advisory (GHSA-r9w7-75q6-r884, #622): v12 depends on `cron-parser@^5.10.7`, which resolves to the fixed `5.11.0`. The calls we use are unchanged apart from the import (`import { PgBoss } from 'pg-boss'`, no default export since v11): `createQueue`, `send` with `retryLimit` / `retryDelay` / `retryBackoff`, `work` with `batchSize` (the handler still gets an array of jobs), and `stop`.
  - **Its own schema, `pgboss_v12`.** pg-boss can't migrate a v10 schema: v11 rebuilt the job tables and ships no migration from schema version 24, and v12 refuses to start on one ("Cannot migrate pg-boss schema from version 24"). The v10 backend can't run on a newer schema either (its inserts fail on the changed columns), so renaming or rebuilding `pgboss` would break an automatic rollback. So pg-boss 12 runs in `pgboss_v12` (`BOSS_SCHEMA` in `utils/constants.js`), and the v10 `pgboss` schema is left exactly as it was. On every boot `initBoss()` copies v10 jobs that never finished (`created`, `retry`, `active`) into the new queue with their ids and retry settings, then marks them `cancelled` in `pgboss`; a job id already in the new queue isn't queued twice. Tests: `tests/utils/boss.test.js` and, on real PostgreSQL with pg-boss 10.4.2's own schema SQL, `tests/db/boss.db.test.js`.
  - pg-boss migrates `pgboss_v12` in place on `start()` from here on (v12's oldest starting version is 25). Before the next pg-boss major, check its release notes for a migration floor again.
  - The old `pgboss` schema can be dropped (`DROP SCHEMA pgboss CASCADE`) once no rollback to a pre-#640 build is wanted and the backend log shows nothing left to carry over; see `docs/RUNBOOK.md` §10.

- **`@simplewebauthn/server` (`^13`)** — WebAuthn passkey ceremonies in `backend/routes/auth.js`. v13's API differs from v7: `registrationInfo.credential.{id,publicKey,counter,transports}` and `verifyAuthenticationResponse({ credential })`. Stored format: `credential_id` is the base64url credential ID and `public_key` is the base64url-encoded COSE key. Majors change these shapes, so test both register and login (`tests/routes/auth-passkey-v13.test.js` plus a real device) before merging.

- **`dotenv` (`^18.0.10`)** — loads a `.env` file into `process.env` for code run outside Docker: `server.js` (`import 'dotenv/config'`) and `db/pool.js` (`dotenv.config({ quiet: true })`, which every backend script imports). In the containers there is no `.env` in `/app` (compose passes the settings as environment variables), so it finds no file and sets nothing.
  - **Upgraded from 16.6.1 in #707 batch 3.** 17.0 made `config()` print `injected env (N) from .env` by default; 18.0 moved that line to stderr and prints it even when there is no file, and 18.0.4 made only `import 'dotenv/config'` quiet again. So **every `dotenv.config()` call passes `quiet: true`**: logs go through pino only, and scripts importing the pool run inside the deploy. 18.0 also removed `.env.vault` and preloading (`node -r dotenv/config`; neither is used), added a `dotenv` CLI and an opt-in fast parser (not used: the default parser is unchanged), and reads `DOTENV_QUIET`, `DOTENV_PATH`, `DOTENV_OVERRIDE`, `DOTENV_DEBUG`, `DOTENV_ENCODING` and `DOTENV_FAST` from the environment (none is set anywhere).
  - **Before upgrading dotenv**, run `tests/utils/dotenvLoad.test.js`: it pins the parse of every value shape the `.env` templates use, that set variables win over the file, that a missing file doesn't throw, and that loading via `dotenv/config` or `db/pool.js` prints nothing, with and without a `.env`.

- **`node-cron` (`^4`)** — runs the nightly AI blog drafts in `backend/scheduler.js` (#500). Upgraded from v3 in #588, which also dropped its old `uuid` dependency and that package's moderate advisory. The v4 calls we use behave as v3's did: `validate(expr)`, and `schedule(expr, fn)` starting at once and returning a task with `stop()`. `tests/utils/scheduler.test.js` checks both against the real package, so a future major that changes them fails the tests.

- **GitHub REST API (external service, no package)** — the AI Lab GitHub card (#654) reads open issues and PRs for `GITHUB_REPO` live from `api.github.com` with the built-in `fetch` (`backend/utils/githubLab.js`); nothing is stored. It uses `GITHUB_READ_TOKEN` when set (read-only, this repo only) and unauthenticated calls otherwise (60 requests an hour per IP, **shared with the public homepage GitHub widget** in `backend/routes/github.js`, so set the token on both dev and prod). One refresh is 2 list calls plus 3 per detailed PR (up to 10, so up to 32 requests), so the backend caches the view for 60 s (10 minutes without a token, or when a detail call was refused for the rate limit) and concurrent requests share one fetch. If GitHub is down or rate limited the card shows an error and the rest of the AI Lab page still works.

- **`web-push` (`^4.0.0`)** — Web Push for the owner's devices (#549): login alerts today, Workspace reminders in part 3. Justification: the alternative is the project owning VAPID ES256 signing and RFC 8291 aes128gcm payload encryption, which the design rejected; `web-push` is the reference implementation (web-push-libs), maintained (4.0.0 published 2026-11-06), an ES module, MPL-2.0, Node ≥ 16, with no install script (so `allowScripts` is unchanged) and four small dependencies (`jws`, `asn1.js`, `http_ece`, `https-proxy-agent`). `npm audit` showed no advisory for it or them when added (the one moderate advisory, `fast-copy` via `pino-pretty`, was already there; cleared in #707 batch 2 by moving `fast-copy` to 4.3.6).
  - **Only two calls are used:** `generateRequestDetails` (builds the encrypted, VAPID-signed request) and `generateVAPIDKeys` (tests only; real keys come from `scripts/setup/vapid-keys.sh`, which uses `openssl` on the host so the private key is never printed, RUNBOOK §15). Its own `sendNotification` and proxy agent are not used: `backend/utils/push.js` sends with the built-in `fetch` and `AbortSignal.timeout`, like the login-alert webhook, so a loopback fake push service can receive the real encrypted requests in tests.
  - Errors from it are never logged whole: a `WebPushError` carries the subscription endpoint.

- **`pdfjs-dist` (`^6.5.438`)** — reads the text of PDF attachments on forwarded trip emails (#760), in `backend/utils/tripMailPdf.js` and the child process it runs, `tripMailPdfWorker.js`. Justification: PDFs are untrusted outside input, and pdfjs is Mozilla's PDF engine, pure JavaScript (memory-safe), fuzzed through Firefox, Apache-2.0, updated through npm and Dependabot; the alternative, poppler's `pdftotext`, is a C parser with a long history of security fixes run as a program on that input. Its text items carry position, size and font, so lines and headings can be rebuilt (`utils/tripMailPdfLines.js`). Node ≥ 22.13, no install script, no required dependencies; `npm audit --omit=dev` showed 0 vulnerabilities when added.
  - **Sandbox:** each PDF is read in its own **child process** (`node` on `tripMailPdfWorker.js`), started through `prlimit --data=… -- node --max-old-space-size=256 …` (util-linux, in the image; no shell). The OS data limit (`dataMb`, 1024 MB) caps all of its memory, ArrayBuffers and native allocations included; a worker thread's `resourceLimits` cap only the V8 heap, and a ~600 KB PDF whose content stream inflated to 600 MB of spaces took the whole backend process past 1.4 GB through one (a 2 MB one got it OOM-killed). Node itself needs about 700 MB of that limit to start (it fails to reserve its code range under that); 1024 still reads an 80 MB decoded content stream. The child leads its own process group and the whole group is killed (SIGKILL) at 15 s (120 s while OCR runs, below), gets a minimal environment (`PATH` only, never the backend's secrets), the bytes on stdin and sends one result over IPC; its stdout is ignored and its stderr only scanned for out-of-memory messages, never logged. A child that dies of a failed allocation is `memory`, including one whose only last words are the C++ runtime's `std::bad_alloc` line (on a busy machine a native allocation can fail before V8 prints anything); a child that dies without saying why is `broken`. pdfjs gets the bytes only (`data`, never `url`) with exactly `PDF_OPTIONS` (eval off, no font faces, no system fonts, no XFA, no auto-fetch or streaming, errors-only verbosity); `fetch` is removed in the child, and pdfjs's standard font, CMap and image-decoder (`wasm/`, for JPEG 2000 and JBIG2 images in scans) files are read from the installed package on disk. `tests/utils/tripMailPdf.test.js` pins the options and limits and runs a real 2 GB flate bomb (`makePdf({ padBytes })`), which must come back `memory` without the test process growing.
  - **`@napi-rs/canvas` (its one optional dependency) is installed and used for OCR:** npm installs it (1.2.1, with the prebuilt `@napi-rs/canvas-linux-x64-gnu` binary), as the backend can't drop optional dependencies wholesale (`sharp`'s binaries are optional too). It has no install script, npm gave no install-script warning, so `allowScripts` is unchanged. pdfjs's Node build `require`s it when it loads (for `DOMMatrix` and `Path2D`), and since the OCR addendum the PDF child also renders the pages of a scanned PDF onto it (below), so it only ever runs inside the sandboxed child process. The tests' `makePdf({ imageText })` uses it to draw made-up text into an image.
  - **Tesseract (Debian `tesseract-ocr` + `tesseract-ocr-eng`, in `backend/Dockerfile`)** reads scanned trip PDFs (no text layer, #760 addendum). It is a Debian package, updated when the image is rebuilt, not an npm dependency; it adds about 40 MB to the backend image. It only ever sees page images our own renderer produced (pdfjs onto `@napi-rs/canvas` at 200 dpi, at most 20 pages, a page scaled down past 25 million pixels), never the PDF. It runs with `execFile` (no shell) as a child of the PDF child, so it inherits the same data limit; the PNG goes on stdin (no temp file), TSV comes back on stdout (`tesseract stdin stdout -l eng --psm 3 --dpi N tsv`), with `PATH` and `OMP_THREAD_LIMIT=1` as its only environment, killed at 30 s a page; the whole OCR of one PDF has 120 s, and the process-group kill stops Tesseract with the child. Its words become text items (`utils/tripMailOcr.js`), so lines and headings are rebuilt as for text PDFs. An image without Tesseract or `@napi-rs/canvas` counts a scanned PDF as `ocr-missing`; the `backend/Dockerfile` build check (`require('@napi-rs/canvas')`, `tesseract --version`) fails the build first. `tests/utils/tripMailPdf.test.js` runs OCR against stub commands everywhere, and against the real Tesseract where `tesseract --version` works (the backend image, once rebuilt).
  - **Before upgrading pdfjs-dist**, run `tests/utils/tripMailPdf.test.js` and `tests/utils/tripMailPdfLines.test.js`: they read made-up PDFs (`tests/helpers/makePdf.js`) through the real child process, including encrypted, broken, image-only, scanned (OCR) and JavaScript-action files. Check the release notes for renamed options (an unknown option is ignored silently) and for `getDocument`/`getTextContent`/`render` changes.

- **`nodemailer` (`^10`)** — SMTP fallback only; the primary transport is Outlook Graph. Reviewed for #556: the 8→10 breaking changes (`ENOAUTH` rename, strict TLS for remote fetches, Node ≥ 20) don't affect our plain SMTP use. The image was `node:20` then; it is `node:26` since #640.

## Frontend vendored libraries (#564)

The frontend has no build step and **loads no third-party script from a CDN**. CSP `script-src` is `'self'` only. Libraries are committed under `resources/vendor/<slug>@<exact-version>/` together with their licence. The version is part of the path, so the long-cached CSS and images refresh after an upgrade.

**Source of truth:** `scripts/vendor/package.json` and its lockfile pin the exact versions. `scripts/vendor/sync-vendor.mjs` has a `LIBS` table that says which files each package contributes. `scripts/` is never served, so the manifest isn't public.

| Library | Path | Used by |
|---------|------|---------|
| Leaflet (JS, CSS, marker images) | `resources/vendor/leaflet@1.9.4/` | `travel/`, `travel/post/`, `admin/travel.html` |
| marked (ESM) | `resources/vendor/marked@18.4.4/marked.esm.js` | `blog-post.js`, `ai-blog-post.js`, `admin/workspace/markdown.js` (Notes page) |
| DOMPurify (ESM) | `resources/vendor/dompurify@3.5.2/purify.es.js` | `blog-post.js`, `ai-blog-post.js`, `admin/workspace/markdown.js` (Notes page) |
| @simplewebauthn/browser (ESM), held on v7 | `resources/vendor/simplewebauthn-browser@7.4.0/index.js` | `login.js`, `admin/passkeys.js` |
| exifr (full ESM build) | `resources/vendor/exifr@7.1.3/full.esm.js` | `admin/travel.js` |

ESM files are saved as `.js` rather than `.mjs`, so nginx serves them with a JavaScript MIME type, which module scripts require. The sync script rejects an ESM file that has imports of its own, because self-hosting can't resolve those.

### Automatic updates

1. **Every Monday, 06:00 UTC:** Dependabot checks `scripts/vendor/package.json` (`.github/dependabot.yml`). Minor and patch bumps arrive together in one PR to `dev`; majors arrive as separate PRs. It never proposes majors for **@simplewebauthn/browser** (it must change major together with the backend's `@simplewebauthn/server`, by hand).
2. **On that PR**, `.github/workflows/vendor-sync.yml` runs `sync-vendor.mjs`. It copies the new files into `resources/vendor/<slug>@<new>/`, rewrites every `vendor/<slug>@<old>/` reference in tracked files (HTML, JS, the regression script, these docs; never CHANGELOG/RELEASE_NOTES), deletes the old folder, and pushes the result to the PR. Packages are installed with `--ignore-scripts`, so the new code is copied, never run.
3. **You review and merge.** After the dev deploy, load the pages that use the library with DevTools open: no 404s and no CSP violations. The regression run also checks the new paths return 200.
4. **Drift guard:** any other PR touching vendor files, and a weekly scheduled run on `dev`, run `sync-vendor.mjs --check`. It fails if a vendored file differs from the npm package, an old version folder is left behind, or anything references a version the manifest doesn't pin.

Security alerts for these packages come through Dependabot alerts, the same as the backend.

**marked (#707 batch 4, 9.1.6 → 18.4.4).** Since v16 the package ships only `lib/marked.esm.js` and `lib/marked.umd.js` (no `marked.min.js`), so the pages import the ESM build (`import { marked } from '/resources/vendor/marked@<version>/marked.esm.js'`) instead of loading a global with a `<script>` tag; its licence file is now `LICENSE`. We pass no options and use no renderer, extension or hook, so the API changes in v13–v17 (renderers take token objects, `useNewRenderer` gone, list/checkbox tokens) don't touch us, and `parse()` still returns a string unless `async: true` is set. Rendered HTML always goes through DOMPurify. Before merging a marked major, run the characterisation test `backend/tests/e2e/markdown-render.spec.js` (it runs in the Workspace workflow): it renders a fixed set of inputs through the Notes wrapper and the blog post page and compares them with `markdown-render.expected.json`. Check every difference by eye, record again only if it's intended (the command is in the spec's header), and say why in the PR.

### Manual upgrade (majors, or adding a library)

```bash
cd scripts/vendor
npm install --save-exact --ignore-scripts <package>@<version>   # bump the manifest
npm run sync                                                       # copy files + rewrite references
npm run check                                                      # expect: OK
```

To add a new library, add it to the manifest **and** to `LIBS` in `sync-vendor.mjs`; the check fails if the two disagree. Then reference `/resources/vendor/<slug>@<version>/…` from the page. Don't re-add a CDN origin to `script-src` to get a library working. Vendor it instead.

## Vendored data

### Airport table (#731, #766)

`backend/data/airports.json` maps IATA codes to an airport's name, city, country, map point and IANA zone, for the Trips mail check (`backend/utils/airports.js`). It is not an npm package: it is a filtered copy of `airports.json` from [mwgg/Airports](https://github.com/mwgg/Airports), **MIT licence, Copyright (c) 2014 mwgg** (full text in `backend/data/airports.LICENSE`). `backend/data/airports.source.json` records the upstream commit, the download date and the record count.

Only records with a three-letter IATA code and a zone the runtime knows are kept, each zone by its current IANA name (`Asia/Saigon` upstream is stored as `Asia/Ho_Chi_Minh`; re-filtered from the same pinned commit on 2026-12-28, 394 zone names changed, no new download), and each under one of its country's zones from tzdata's `zone.tab` when the clock is the same (`scripts/data/zone.tab`, tzdata 2026f, public domain, vendored; after the corrections below, 45 airports moved, and two kept and listed in `airports.source.json`: NBW, whose US Eastern zone an override sets, and TNM, whose clock two Antarctic zones share), with seven fields and coordinates rounded to 4 decimals (about 1 MB, against 9 MB upstream). Refresh it by hand with `scripts/data/update-airports.mjs` (Node, no npm dependency), which treats the download as untrusted: `JSON.parse` only, every field checked for type and length, bad records left out. Steps: `docs/RUNBOOK.md` §16 → The airport table. Nothing updates it automatically; refresh when an airport is missing or a zone changes.

**Corrections** (`scripts/data/airport-overrides.json`, 99 entries after an accuracy audit on 2026-12-30). The upstream file has stale and misfiled records: codes that now belong to another airport (HEW is Dongyang Hengdian in China, not Athens Hellinikon), zones on the wrong clock (Israeli airports under `Asia/Amman`, Tripura under `Asia/Dhaka`), misplaced points and two bad countries (Pristina's non-standard `KS` is `XK`; EuroAirport is in `FR`). Each entry replaces only the fields it gives (`name`, `city`, `country`, `lat`, `lon`, `tz`) and has a `why` with its reason and source. Sources: [OurAirports](https://ourairports.com/data/) (**public domain**) for codes, names, places and countries; zones from tzdata's `zone.tab` and findings checked against [timezone-boundary-builder](https://github.com/evansiroky/timezone-boundary-builder) (only the resulting zone names are stored, no boundary data). The refresh applies them after filtering and fails if a code is not in the input, a zone isn't one the runtime knows by its current name, or a point is out of range. It also fails on any airport left on a different clock from every zone of its country, unless an override set that zone, so a refresh can't bring a known error back. To correct a record, edit the file (with a `why` and its source) and rerun the refresh from the pinned input; steps in `docs/RUNBOOK.md` §16. A later move of the base data to OurAirports (updated daily) would remove the need for most of these.

## Security

- Run `npm audit` regularly — treat vulnerabilities as blockers
- Enable Dependabot alerts in GitHub settings
- High-severity vulnerabilities must be patched within 24 hours
- Never commit `.npmrc` or credentials files
