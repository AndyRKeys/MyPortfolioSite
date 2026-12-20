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

- ✅ `^1.2.3` — Allows minor and patch updates (safe for breaking changes)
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

**Grouping (`.github/dependabot.yml`, #556):** only security updates are on. Minor and patch security fixes arrive grouped in one PR, and **major bumps arrive as separate PRs**. A grouped PR once hid a breaking `@simplewebauthn/server` 7 → 13 bump, so before merging any grouped PR, check its description for a major version.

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

- **`sharp` (`^0.35.3`)** — image resizing and WebP conversion in the media processing pipeline (#174). Standard Node.js image processing library; fast, well-maintained, ships pre-built Alpine binaries (no native build toolchain needed at runtime). Used in `backend/workers/mediaProcessor.js` to process image uploads into `full/` (≤2400px) and `thumb/` (400px square) variants at quality 85.

- **`pg-boss` (`^10.4.2`)** — PostgreSQL-backed job queue for background media processing (#174). Reuses the existing PostgreSQL DB with no new infrastructure; provides retries, concurrency control, and dead-letter queue out of the box. Singleton initialized in `backend/utils/boss.js`, worker registered in `backend/workers/mediaProcessor.js`, job enqueued from `backend/routes/upload.js`. Processing runs asynchronously so upload responses are immediate regardless of file size.

- **`@simplewebauthn/server` (`^13`)** — WebAuthn passkey ceremonies in `backend/routes/auth.js`. v13's API differs from v7: `registrationInfo.credential.{id,publicKey,counter,transports}` and `verifyAuthenticationResponse({ credential })`. Stored format: `credential_id` is the base64url credential ID and `public_key` is the base64url-encoded COSE key. Majors change these shapes, so test both register and login (`tests/routes/auth-passkey-v13.test.js` plus a real device) before merging.

- **`nodemailer` (`^10`)** — SMTP fallback only; the primary transport is Outlook Graph. Reviewed for #556: the 8→10 breaking changes (`ENOAUTH` rename, strict TLS for remote fetches, Node ≥ 20) don't affect our plain SMTP use, and the image is `node:20`.

## Security

- Run `npm audit` regularly — treat vulnerabilities as blockers
- Enable Dependabot alerts in GitHub settings
- High-severity vulnerabilities must be patched within 24 hours
- Never commit `.npmrc` or credentials files
