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

## Frontend vendored libraries (#564)

The frontend has no build step and **loads no third-party script from a CDN**. CSP `script-src` is `'self'` only. Libraries are committed under `resources/vendor/<lib>@<exact-version>/` together with their licence:

| Library | Path | Used by |
|---------|------|---------|
| Leaflet 1.9.4 (JS, CSS, marker images) | `resources/vendor/leaflet@1.9.4/` | `travel/`, `travel/post/`, `admin/travel.html` |
| marked 9.1.6 (UMD, global `marked`) | `resources/vendor/marked@9.1.6/marked.min.js` | `blog/post/`, `ai-blog/post/` |
| DOMPurify 3.4.7 (ESM) | `resources/vendor/dompurify@3.4.7/purify.es.js` | `blog-post.js`, `ai-blog-post.js` |
| @simplewebauthn/browser 7.4.0 (ESM) | `resources/vendor/simplewebauthn-browser@7.4.0/index.js` | `login.js`, `admin/passkeys.js` |
| exifr 7.1.3 (full ESM build) | `resources/vendor/exifr@7.1.3/full.esm.js` | `admin/travel.js` |

ESM files are saved with a `.js` extension (not `.mjs`), so nginx serves them with a JavaScript MIME type, which module scripts require.

**Upgrading a vendored library:**

1. Download the exact version from the npm registry into a scratch folder (not the repo): `npm pack <lib>@<version>` then `tar -xzf <lib>-<version>.tgz`.
2. Copy the same dist file(s) into a **new** folder, `resources/vendor/<lib>@<new-version>/`, with the LICENSE. Delete the old folder.
3. Update every reference: `grep -rn "vendor/<lib>@" --include=*.html --include=*.js .`.
4. Check the file has no imports of its own: `grep -n "^import\|from '" <file>`. Self-hosting doesn't work for a file that pulls in other modules.
5. Load every page that uses it with DevTools open: no 404s and no CSP violations.

Don't re-add a CDN origin to `script-src` to get a library working. Vendor it instead.

## Security

- Run `npm audit` regularly — treat vulnerabilities as blockers
- Enable Dependabot alerts in GitHub settings
- High-severity vulnerabilities must be patched within 24 hours
- Never commit `.npmrc` or credentials files
