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

- **`sharp` (`^0.35.5`)** — image resizing and WebP conversion in the media processing pipeline (#174). Standard Node.js image processing library; fast, well-maintained, ships pre-built binaries (no native build toolchain needed at runtime). Used in `backend/workers/mediaProcessor.js` to process image uploads into `full/` (≤2400px) and `thumb/` (400px square) variants at quality 85. Both pipelines call `.rotate()` first, which applies the EXIF orientation (sharp otherwise ignores it, so portrait phone photos came out sideways, #634).

- **`pg-boss` (`^10.4.2`)** — PostgreSQL-backed job queue for background media processing (#174). Reuses the existing PostgreSQL DB with no new infrastructure; provides retries, concurrency control, and dead-letter queue out of the box. Singleton initialized in `backend/utils/boss.js`, worker registered in `backend/workers/mediaProcessor.js`, job enqueued from `backend/routes/upload.js`. Processing runs asynchronously so upload responses are immediate regardless of file size.
  - **Held on v10 (#622, checked 2026-12-22).** `npm audit --omit=dev` reports a moderate advisory in `cron-parser <=5.10.0` (GHSA-r9w7-75q6-r884, heap exhaustion from a crafted cron expression), which pg-boss 10 brings in as `cron-parser@^4.9.0`. There is no safe upgrade yet:
    - `10.4.2` is the last v10 release (npm tag `maint-v10`) and still depends on `cron-parser@^4.9.0`.
    - v11 (`11.0.6`+ uses `cron-parser@^5.4.0`) and v12 (latest `12.43.0`, `cron-parser@^5.10.7`, which allows the fixed `5.11.0`) both need **Node ≥ 22** (`engines`). The backend image is `node:20-bookworm-slim`, so upgrading pg-boss means moving the image to Node 22 first, a separate change with its own testing. Both are also majors with their own schema migration and API changes to check in `utils/boss.js` and `workers/mediaProcessor.js`.
    - Forcing `cron-parser@5` under pg-boss 10 with an npm `overrides` entry would break it: pg-boss 10 calls `cronParser.parseExpression()` (`src/timekeeper.js`), which cron-parser 5 removed (it exports `CronExpressionParser` instead).
    - **Not exploitable here:** pg-boss only parses cron expressions for `boss.schedule()`, and we create no schedules; the media queue only uses `createQueue` / `send` / `work`. No user input reaches a cron parser.
    - **Revisit** when the image moves to Node 22, or if pg-boss publishes a v10 release on a fixed cron-parser. Until then the advisory stays in `npm audit` and #622 stays open.

- **`@simplewebauthn/server` (`^13`)** — WebAuthn passkey ceremonies in `backend/routes/auth.js`. v13's API differs from v7: `registrationInfo.credential.{id,publicKey,counter,transports}` and `verifyAuthenticationResponse({ credential })`. Stored format: `credential_id` is the base64url credential ID and `public_key` is the base64url-encoded COSE key. Majors change these shapes, so test both register and login (`tests/routes/auth-passkey-v13.test.js` plus a real device) before merging.

- **`node-cron` (`^4`)** — runs the nightly AI blog drafts in `backend/scheduler.js` (#500). Upgraded from v3 in #588, which also dropped its old `uuid` dependency and that package's moderate advisory. The v4 calls we use behave as v3's did: `validate(expr)`, and `schedule(expr, fn)` starting at once and returning a task with `stop()`. `tests/utils/scheduler.test.js` checks both against the real package, so a future major that changes them fails the tests.

- **`nodemailer` (`^10`)** — SMTP fallback only; the primary transport is Outlook Graph. Reviewed for #556: the 8→10 breaking changes (`ENOAUTH` rename, strict TLS for remote fetches, Node ≥ 20) don't affect our plain SMTP use, and the image is `node:20`.

## Frontend vendored libraries (#564)

The frontend has no build step and **loads no third-party script from a CDN**. CSP `script-src` is `'self'` only. Libraries are committed under `resources/vendor/<slug>@<exact-version>/` together with their licence. The version is part of the path, so the long-cached CSS and images refresh after an upgrade.

**Source of truth:** `scripts/vendor/package.json` and its lockfile pin the exact versions. `scripts/vendor/sync-vendor.mjs` has a `LIBS` table that says which files each package contributes. `scripts/` is never served, so the manifest isn't public.

| Library | Path | Used by |
|---------|------|---------|
| Leaflet (JS, CSS, marker images) | `resources/vendor/leaflet@1.9.4/` | `travel/`, `travel/post/`, `admin/travel.html` |
| marked (UMD, global `marked`), held on v9 | `resources/vendor/marked@9.1.6/marked.min.js` | `blog/post/`, `ai-blog/post/`, `admin/workspace/notes.html` |
| DOMPurify (ESM) | `resources/vendor/dompurify@3.5.1/purify.es.js` | `blog-post.js`, `ai-blog-post.js`, `admin/workspace/markdown.js` (Notes page) |
| @simplewebauthn/browser (ESM), held on v7 | `resources/vendor/simplewebauthn-browser@7.4.0/index.js` | `login.js`, `admin/passkeys.js` |
| exifr (full ESM build) | `resources/vendor/exifr@7.1.3/full.esm.js` | `admin/travel.js` |

ESM files are saved as `.js` rather than `.mjs`, so nginx serves them with a JavaScript MIME type, which module scripts require. The sync script rejects an ESM file that has imports of its own, because self-hosting can't resolve those.

### Automatic updates

1. **Every Monday, 06:00 UTC:** Dependabot checks `scripts/vendor/package.json` (`.github/dependabot.yml`). Minor and patch bumps arrive together in one PR to `dev`; majors arrive as separate PRs. It never proposes majors for **marked** (blog pages rely on v9's synchronous `parse()`) or **@simplewebauthn/browser** (it must change major together with the backend's `@simplewebauthn/server`, by hand).
2. **On that PR**, `.github/workflows/vendor-sync.yml` runs `sync-vendor.mjs`. It copies the new files into `resources/vendor/<slug>@<new>/`, rewrites every `vendor/<slug>@<old>/` reference in tracked files (HTML, JS, the regression script, these docs; never CHANGELOG/RELEASE_NOTES), deletes the old folder, and pushes the result to the PR. Packages are installed with `--ignore-scripts`, so the new code is copied, never run.
3. **You review and merge.** After the dev deploy, load the pages that use the library with DevTools open: no 404s and no CSP violations. The regression run also checks the new paths return 200.
4. **Drift guard:** any other PR touching vendor files, and a weekly scheduled run on `dev`, run `sync-vendor.mjs --check`. It fails if a vendored file differs from the npm package, an old version folder is left behind, or anything references a version the manifest doesn't pin.

Security alerts for these packages come through Dependabot alerts, the same as the backend.

### Manual upgrade (majors, or adding a library)

```bash
cd scripts/vendor
npm install --save-exact --ignore-scripts <package>@<version>   # bump the manifest
npm run sync                                                       # copy files + rewrite references
npm run check                                                      # expect: OK
```

To add a new library, add it to the manifest **and** to `LIBS` in `sync-vendor.mjs`; the check fails if the two disagree. Then reference `/resources/vendor/<slug>@<version>/…` from the page. Don't re-add a CDN origin to `script-src` to get a library working. Vendor it instead.

## Security

- Run `npm audit` regularly — treat vulnerabilities as blockers
- Enable Dependabot alerts in GitHub settings
- High-severity vulnerabilities must be patched within 24 hours
- Never commit `.npmrc` or credentials files
