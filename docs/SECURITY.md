# Security Model

Authentication and security reference for andykeys.me. Read this before touching auth routes, session handling, or input validation.

---

## Single-User Assumption

The site has **one admin user**. There is no registration flow for the public. All protected routes check for a valid JWT and assume the bearer is the admin.

**Bootstrap via magic link (#282):** The `/setup/` page and `POST /auth/setup` are retired. Account creation happens automatically on the first magic-link send: `POST /auth/email/send` does an `INSERT … ON CONFLICT DO UPDATE` upsert, creating the user record if it does not yet exist. To bootstrap a fresh instance: request a magic link, click the link to get a JWT, then add a passkey from the admin dashboard.

`POST /auth/setup` returns **410 Gone**. `GET /auth/setup/status` is retained for compatibility but is no longer used by the setup page.

**Recipient gate:** Magic links are only sent to `ADMIN_EMAIL`. Requests for any other address return the same success response but no email is sent and no user is created (fail-closed, no enumeration signal). If `ADMIN_EMAIL` is unset, all magic-link sends are silently discarded.

---

## Authentication Flows

Two independent methods are supported. Either can be used to obtain a JWT.

### 1. WebAuthn / FIDO2 Passkeys (primary)

1. **Registration** (`/auth/passkey/register/*`, requires a JWT)
   - Browser requests a challenge from the server (`/start`)
   - Challenge is stored in `webauthn_challenges` with an expiry (~5 min)
   - Browser creates a credential using the platform authenticator (Touch ID, Face ID, Windows Hello, etc.)
   - Server verifies the response and stores the credential in `passkeys` (`/finish`)

2. **Authentication** (`/auth/passkey/login/*`)
   - Browser requests a challenge (`/start`)
   - Browser signs the challenge with the stored private key
   - Server verifies the signature against the stored `public_key` and checks the `counter` has incremented (`/finish`)
   - On success, a signed JWT is returned

**Replay protection:** The `counter` field in `passkeys` increments on every use. The server rejects any response where the counter has not increased, preventing cloned-credential replay attacks.

**Challenge expiry:** Challenges in `webauthn_challenges` expire after ~5 minutes and are deleted after use.

### 2. Email Magic Links (fallback)

1. Admin requests a magic link at `/auth/email/send` with their registered email
2. A secure random token (UUID) is generated, its bcrypt hash is stored in `email_tokens` via `crypt(token, gen_salt('bf'))`, and the raw token is emailed as `/login/#token=…`. It goes **in the URL fragment**, which browsers never send to the server, so it never appears in nginx access logs, proxies or `Referer` headers (#566).
3. Admin clicks the link. `login.js` reads the token, clears it from the address bar, and sends it to `POST /auth/email/verify` in the JSON body. `GET /auth/email/verify` is retired and returns 410.
4. One `UPDATE … SET used = TRUE … WHERE used = FALSE … RETURNING` statement finds the token by re-hashing (`crypt($1, token) = token`) and consumes it **atomically**. Two concurrent requests with the same token can't both succeed: Postgres re-checks `used = FALSE` on the locked row after the first commits (#566).
5. On success, a signed JWT is returned

**Expiry:** Tokens expire based on `expires_at`. Expired tokens are rejected regardless of `used` status.
**Single-use:** Once a token is used, `used = TRUE` and any later attempt with the same token is rejected, including a concurrent one (#566).
**Legacy links:** links emailed before #566 used `/login/?token=…`. `login.js` still accepts that form, then POSTs it, so they keep working for their 15-minute lifetime.
**At-rest protection:** Only the bcrypt hash of the token is persisted, so a stolen DB dump cannot be replayed to forge magic-link logins (#134).
**Rate limits** (DB-backed, survive restarts; per client IP):

- `/auth/email/send` (request a link, sends mail): 5 per hour (`keyType` `email`).
- `GET`/`POST /auth/email/verify` (use a link): 20 per hour (`keyType` `email-verify`). This is a separate budget (#581), so link clicks and post-deploy regression probes can't lock the admin out of requesting a link. Random, hashed, single-use, 15-minute tokens make 20/h useless for guessing.
- Every block logs `[rateLimit] Blocked — <keyType> limit (…) exceeded` with the path and reset time, and no IP. To see the current window: `SELECT key_type, count, window_start + interval '1 hour' AS expires_at FROM rate_limits WHERE key_type LIKE 'email%';`

**Email transport:** Outlook OAuth2 via the Microsoft Graph API (`/v1.0/me/sendMail`). Microsoft has disabled SMTP basic auth, so a long-lived refresh token (delegated `Mail.Send` and `Mail.Read` scopes, personal-account `/consumers/` endpoint) is exchanged for a short-lived access token on each send; `getGraphAccessToken(scope)` asks for one scope per token (default `Mail.Send`; the trips mail check asks for `Mail.Read`, #731). The refresh token is stored in `.env` only. SMTP basic auth (`nodemailer`) is retained as a fallback for non-Outlook providers.

---

## JWT

- Signed with `JWT_SECRET` (env var — must be set at startup or the server exits)
- Expiry controlled by `JWT_EXPIRY` (default `1h`)
- Carried only in an `Authorization: Bearer <token>` header; cookies are not accepted. The browser keeps it in `localStorage`
- Validated by `backend/middleware/authenticate.js` on all protected routes: HS256 only, signature and expiry checked. A JWT signed with `JWT_SECRET` that carries `role: 'service'` is refused (403) everywhere
- **One definition of a valid admin token (#681).** `verifyAdminToken` in `backend/utils/adminToken.js` (HS256 only, signature and expiry, no `role: 'service'`) is used by `authenticate`, by `resolveUser` (sets `req.user`) and by `exemptIfTrusted` (the rate limiters' owner exemption). So a token `authenticate` would refuse (`alg: none`, HS512, expired, service claims, another secret) never sets `req.user` and never skips a rate limit. All three read the header through `extractBearerToken(req)` in the same file; don't parse `Authorization` anywhere else. `resolveUser` and `exemptIfTrusted` log refusals at debug (`[auth/resolveUser] bearer token not used — reason=…`, `[auth/rate-limit] no rate-limit exemption for bearer token — reason=…`), never the token
- A few routes also accept a scoped **service token** signed with `SERVICE_JWT_SECRET` (below). Everywhere else a service token gets 403

**No refresh tokens.** Expired JWTs require re-authentication.

### Service tokens (#275, #615)

Scripts use service tokens instead of admin JWTs, so a script's token can do only its job. A service token is a JWT signed with `SERVICE_JWT_SECRET` (HS256) carrying `role: 'service'` and one scope in `service`. Routes accept it through `authenticateAllowing(<scope>)` in `middleware/authenticate.js`; `authenticateDeploy` is `authenticateAllowing('deploy-webhook')`. The checks are shared, in this order, and each refusal logs `[auth/service] service token rejected — scope=<scope> route=<path> reason=<reason>` (never the token or the query string):

| Check | Refusal |
|---|---|
| Signed with `JWT_SECRET` but carries `role: 'service'` | 403 `service_claims_signed_with_admin_secret` |
| `SERVICE_JWT_SECRET` unset, blank or equal to `JWT_SECRET` | 401: the service path is off |
| Bad signature, wrong algorithm | 401 (logged at debug, as `[auth] token rejected`) |
| Expired | 401 `expired` |
| No `exp` | 403 `no_expiry` |
| `role` is not `service` | 403 `wrong_role` |
| Scope unknown, or not accepted by this route | 403 `scope_not_allowed` |
| Scope's own limits (below) | 403 `lifetime_too_long` / `disabled_in_env` |

An accepted token logs `[auth/service] service token accepted — scope=<scope> route=<path>`. `req.user` is rebuilt from the scope as `{ role, service, sub: 'service:<scope>', iat, exp }`: any `id`, `userId` or `email` claim is dropped, so a script can't act as the admin user. The activity log stores the action with no user and `actor: 'service:<scope>'` in its detail, and the Activity page shows that actor in the User column.

| Scope | Minted by | Accepted on | Limits |
|---|---|---|---|
| `deploy-webhook` | `scripts/ops/generate-service-token.js` (by hand) | `/api/deploy/*` | `exp` required |
| `test-runner` | `backend/scripts/mint-test-token.js`, run in the backend container by `test-regression.sh` | `GET /api/posts/all`, `GET /api/posts/admin/:id`, `POST`/`PUT`/`DELETE /api/posts[/:id]`, and the same five travel routes (`/api/travel/all`, `/api/travel/admin/:id`, `POST`/`PUT`/`DELETE /api/travel[/:id]`) | Lifetime (`exp − iat`) at most 1 hour (minted for 30 min). Accepted only where `DEPLOY_ENV=dev`, unless `ALLOW_TEST_RUNNER_TOKENS=true` (`false` turns it off on dev too); an unknown or unset `DEPLOY_ENV` refuses it |

Every other protected route refuses both scopes with 403: deploys (for `test-runner`), stats (including the Settings row), `/api/auth/*` (session and passkeys), CV, uploads, travel bulk photos, import and media delete, the activity log, AI Blog, AI Lab, Workspace, `/api/debug/errors` and sample data. The `test-runner` list is what the regression run uses; widen it only route by route, here and in code.

**Rate limits.** Service tokens are **not** exempt: `exemptIfTrusted` checks admin JWTs (through `verifyAdminToken`, so service claims signed with `JWT_SECRET` don't count either, #681) and `SERVICE_KEY` only, so a leaked service token is still capped per IP.

**Prod.** `ALLOW_TEST_RUNNER_TOKENS` is left unset on prod: nothing there needs a `test-runner` token, because the admin browser tests keep an admin token (below). The prod regression run mints one anyway and checks that `POST /api/posts` refuses it with 403, so each prod deploy proves the switch is off.

**Exceptions: scripts that still sign admin JWTs with `JWT_SECRET`.** `backend/scripts/tests/test-admin-e2e.js` and the Playwright admin CSP spec (`backend/tests/e2e/admin-csp.spec.js`, signing in through `tests/e2e/helpers/adminAuth.js`, #535) drive the whole admin UI in a browser — Deploy, Stats, AI Lab, CV and the dashboard call admin-only routes — so a scoped token would either fail them or need every scope, which defeats the point. They run inside the backend container and mint a 5-minute token from the `JWT_SECRET` the container already holds: the deploy starts them with plain `docker compose exec` and never passes the secret on the command line, where any host process could read it through `ps` or `/proc` (#681; `scripts/tests/test-deploy-no-secret-argv.sh` enforces this for every `scripts/deploy/*.sh`). Dev seeding no longer needs a token at all (#616). Vitest tests sign test tokens with a fixed test secret, never a real one.

---

## Protected vs Public Routes

| Route pattern | Auth required | Notes |
|--------------|---------------|-------|
| `GET /api/posts` | No | Published posts only (`published_at IS NOT NULL`) |
| `GET /api/posts/:slug` | No | Published only |
| `GET /api/travel` | No | Published travel memories only |
| `GET /api/travel/:id` | No | Published only |
| `GET /api/posts/all` | Yes | All posts including drafts. This row and the next seven also accept a `test-runner` service token (see Service tokens) |
| `GET /api/travel/all` | Yes | All memories including drafts |
| `GET /api/posts/admin/:id`, `GET /api/travel/admin/:id` | Yes | Includes drafts |
| `POST /api/posts` | Yes | Create post |
| `PUT /api/posts/:id` | Yes | Edit post |
| `DELETE /api/posts/:id` | Yes | Delete post |
| `POST /api/travel` | Yes | Create memory |
| `PUT /api/travel/:id` | Yes | Edit memory |
| `DELETE /api/travel/:id` | Yes | Delete memory |
| `POST /api/travel/:id/photos/bulk`, `POST /api/travel/import`, `DELETE /api/travel/:id/media/:mediaId` | Yes | Bulk photos, import, media removal |
| `GET /api/ai-blog`, `GET /api/ai-blog/:slug` | No | Published only |
| Other `/api/ai-blog` routes | Yes | Drafts, CRUD, AI generation |
| `/api/upload/*` | Yes | Media upload and processing status |
| `GET /api/cv`, `GET /api/cv/exists` | No | Current CV download |
| Other `/api/cv` routes | Yes | Upload, versions, delete |
| `/api/deploy/*` | Yes | Admin JWT or a `deploy-webhook` service token |
| `/api/dev/seed`, `/api/dev/seed/older-copies` | Yes | **Dev only (#616):** 404 for every request unless `DEPLOY_ENV=dev`, checked on each request before the login. Adds, counts and removes sample data. `Cache-Control: no-store` |
| `/api/workspace/*` | Yes | Admin Workspace: tasks, notes, snippets, bookmarks, routines, tags, summary. Rate limited, `Cache-Control: no-store`, never in `/api/search`. Bookmark links must be `http:` or `https:` (400 otherwise) and are never fetched by the server (#551). Routines (#552) also have `POST /api/workspace/routines/:id/run-now`; the daily routines job makes tasks with no request and audits each as `workspace.routine.task` with actor `routines-job` (titles only, never details) |
| `/api/trips/*` | Yes | Admin Trips (#731): trips, bookings, drafts and accept; `/api/trips/mail/*` the Forwarded emails list, Check now, Read again and the trips model settings (`routes/tripsMail.js`). Rate limited, `Cache-Control: no-store`, never in `/api/search`, never cached by the service worker. See Trips below |
| `GET /api/audit` | Yes | Admin activity log |
| `GET /api/search`, `GET /api/github/activity` | No | Published content; public GitHub activity |
| `POST /api/stats/visit` | No | Records a page visit |
| `GET /api/stats/visits`, `GET /api/stats/metrics` | Yes | Visit counts and request metrics |
| `POST /api/contact` | No | Rate-limited |
| `POST /api/auth/email/*`, `POST /api/auth/passkey/login/*` | No | Login. Rate-limited |
| `POST /api/auth/passkey/register/*`, `GET /api/auth/me`, `/api/auth/passkeys` | Yes | Session and passkey management |
| `POST /api/debug/errors` | No | Client error reports. Rate-limited; URL query strings and fragments are stripped before storing and logging (#567) |
| `GET /api/debug/errors` | Yes | Stored client errors. Admin JWT in **every** environment; it never depends on `NODE_ENV` (#567) |
| `GET /health` | No | **Internal only** — direct backend port; nginx does not proxy this path (#279). The public health check is `GET /api/health` |

**Deploy branch input (#627).** `POST /api/deploy` takes a `branch` that ends up as an argument to `switch-branch.sh` and `deploy.sh` on the host. It is checked twice: the backend requires `^[A-Za-z0-9._/-]+$`, no `..`, no leading `-`, and that the branch is in `git branch -r`; the deploy daemon re-checks the same rule before running anything. It is only ever passed quoted, never through `eval`. Prod ignores it and deploys `main`. The backend runs all git commands as the repo folder's owner (not root) with a minimal environment, so a Fetch can't leave root-owned files in the host repo's `.git`.

**Deploy options (#616).** `POST /api/deploy` may take `options`, an object of `true`/`false`. The backend accepts only `seed`, `skip_regression`, `skip_vitest` and `skip_browser` (#742) and `install_host_scripts` (#652) (dev) and `dry_run` (dev and prod); an unknown name, a non-boolean value or an option not allowed on this environment is a 400, and nothing is queued or audited. Ticked names go into the trigger as `{ "name": true }`. The deploy daemon checks them again with the same rules and maps each name to a fixed flag (`--seed`, `--dry-run`, `--skip-regression`); no text from the trigger reaches the command line, and anything it rejects refuses the whole run before the branch switch. Options are queued only when the running daemon's `~/deploy-queue/.daemon-features` has `deploy_options=1`, `options_queue=opts` and an instance id and was refreshed by its heartbeat within the last 60 s (409 otherwise, with `reason` missing / old-daemon / stale); the daemon replaces the file at start and removes it on exit. Triggers with options are written as `.opts` files, which a daemon from before #616 never reads, so an older daemon can't silently ignore a Dry run and deploy for real. A dry run never switches or resets the live checkout (#616 review).

**Deploy daemon liveness (#606).** `POST /api/deploy` and `/api/deploy/rollback` also refuse with 503 (`Deploy daemon not running: nothing would process this deploy`) and queue nothing when `~/deploy-queue/.daemon-features` is more than 5 minutes old or more than a minute in the future, or is missing with the daemon's clean-stop marker `.daemon-stopped` present. A missing file without the marker is let through with a warning (plain deploys and rollback only; options still need the file), so a daemon that can't write it can't block a rollback. This is an availability check, not an access control: the admin JWT gate and the daemon's own checks are unchanged. The new read-only admin routes `GET /api/stats/jobs`, `GET /api/stats/storage` and `GET /api/stats/system` sit behind the stats rate limit and `authenticate`, answer `no-store`, read only fixed paths (`/app/logs` read-only, `/deploy-queue`, `/ai-lab-queue`'s status file, the uploads folder without following symlinks, and `/proc`'s stat, loadavg, meminfo and uptime) and return sizes, times and fixed codes, never file contents or `.env` values. The Settings row (`utils/envStatus.js`) reports env var names from fixed lists and whether each is set; it compares `SERVICE_JWT_SECRET` with `JWT_SECRET` in memory and returns only whether they match.

**Install host scripts (#652).** A dev deploy of a feature branch already runs that branch's scripts on the host as the deploy user. The dev-only option `install_host_scripts` (`--install-host-scripts`) adds **persistence**: after a clean deploy it refreshes the installed AI Lab launcher and daemon (`~/.local/lib/claude-session`, run at boot by user units) from the deployed branch, so unreviewed code can stay in a service that starts at boot. Its bounds:
- **Dev only, three times over.** It is `envs: ['dev']` in the backend's option table (400 on prod), the daemon refuses it for prod, and `deploy.sh` refuses `--install-host-scripts` on prod (and with `--rollback`) before doing anything. Prod's copies come from `main` only (`refresh_claude_session`).
- **Only the boolean comes from the browser.** The route protections are the same as every deploy: admin JWT, the write rate limit before `authenticate`. The audit entry lists the option (`deploy.start` with `options: [..., "install_host_scripts"]`) and the branch. The daemon maps the name to a fixed flag.
- **Allowlisted installers only.** `HOST_SCRIPT_INSTALLERS` in `deploy-lib-checks.sh` is the single list, today only `install-claude-session.sh --refresh`. That refresh swaps script copies by rename and changes nothing else: no settings, no units, no linger, no sudo. It restarts `claude-lab` only if the daemon changed, and never touches the Claude session. `test-deploy-host-scripts.sh` runs every entry with a `sudo` that fails and records, and checks that the list never contains `install-deploy-daemon.sh` (that installer takes only `dev`/`main`, and a deploy can't restart its own daemon).
- **These limits only hold for reviewed code.** The allowlist, `install_host_scripts` and the installer are all read from the deployed branch's own checkout. A branch can edit any of them, and its version is what runs, as the deploy user, without sudo, after a clean deploy. The sudo-free, refresh-only, allowlisted properties above describe `dev` and `main`, not an arbitrary branch. What the option adds is persistence, not a new privilege: an unreviewed branch already runs its own `deploy.sh` and scripts on the host when dev deploys it. Deploy a branch with this option only if you would run its scripts yourself. The record and the Deploy page warning show what was installed, until main is reinstalled.
- **Only the commit that was just deployed and checked.** The installers run after a clean deploy (no rollback, regression passed or skipped by flag), from the dev checkout, and only if its `HEAD` is still the deployed commit. A failure is a WARN and never rolls back.
- **Visible until reverted.** Each install writes where it came from (`~/.local/lib/claude-session/INSTALLED`, copied to `~/deploy-queue/.host-scripts`). If a run stops after replacing any copy, an EXIT trap writes the record with `state=partial`, which is a warning even on `main` (#652 review). Both Deploy pages show "Host scripts: installed from `<branch>` @ `<sha>`", as a warning while that isn't `main`. The backend checks every field of that record against a strict pattern and shows nothing if the branch fails. It is display only and never decides what runs. A daemon older than #652 doesn't list the option in its features file (`options=`), so the page greys the toggle out and the backend answers 409.

**Dev sample data (#616).** `/api/dev/seed` checks `DEPLOY_ENV` on every request and is 404 anywhere but dev, before any login check, so its existence isn't advertised. Then the usual order: rate limit (20/min, inline), `resolveUser`, `authenticate`. Rows it adds carry `is_sample = true`; no normal create or update schema has that field, so it can't be set or cleared through the content APIs. **Remove** deletes only `is_sample` rows. The one-time older-copies delete takes a list of `{type, id}` (strict schema, at most 2000) and deletes only ids that are still unflagged and still have a sample title, so a confirmed list can't be used to delete anything else.

---

## Input Validation & Sanitization

- **SQL injection:** All database queries use parameterized queries (`$1, $2, …`). String concatenation into SQL is never used.
- **XSS — frontend:** User-supplied strings are escaped with `escapeHtml()` (`resources/js/utils/html.js`) before being set as `innerHTML`. Markdown is parsed with `marked`, then sanitized with DOMPurify.
- **XSS — backend:** The API returns JSON; the frontend is responsible for safe rendering.
- **Input validation middleware:** `backend/middleware/validate.js` provides Zod schemas for request bodies (posts, travel, contact, auth). Used on POST/PUT routes.

---

## Logging & Secret Redaction

- Backend logging goes through a single structured logger (`backend/utils/logger.js`, pino — #153). No bare `console.log` in runtime code.
- **Secrets are never logged.** The logger redacts `authorization`/`cookie` headers, `set-cookie`, and any `token` / `refresh_token` / `password` / `jwt` field centrally. Redaction is a deliberate, reviewable choice — do not log raw tokens, JWTs, password hashes, or the Outlook refresh token, and do not bypass the shared logger.
- Magic-link verification logs token *presence* and a diagnostic count breakdown, never the raw bearer token (see `/auth/email/verify`).
- Email addresses (PII) are masked via `redactEmail()` before logging; the admin-gate logs only lengths and a match boolean, never the raw address.
- Log level is controlled by `LOG_LEVEL` (default `info`); production emits JSON, non-production pretty-prints.
- **No secrets on command lines (#681, #690).** A process's arguments are readable by any local user or process through `ps` or `/proc/<pid>/cmdline` for as long as it runs, so a secret (key, token, password, JWT) is never passed as an argument to anything: not to `curl`, not to `docker compose exec -e`, not to `psql -c`. Pass it through a file or stdin instead:
  - `curl -H @file`, one header per line (curl 7.55+): a `mktemp -d` folder (0700), the file written with the shell's `printf` builtin under `umask 077`, removed by an `EXIT` trap, never printed. `scripts/tests/test-regression.sh` sends `SERVICE_KEY` and the test-runner token this way.
  - A secret the backend container already holds stays in it: `docker compose exec` inherits the container's environment, so run the command there with no `-e`. Reading one out (`docker compose exec … printenv SERVICE_KEY`) is fine, as long as the value then only travels through files or stdin.
  - Shell builtins (`printf`, `echo`, `[`) don't start a process, so a secret in their arguments isn't visible; a pipe to an external command (`printf '%s' "$x" | tr …`) sends it on stdin, which is fine.
  - `scripts/tests/test-deploy-no-secret-argv.sh` enforces this for `scripts/deploy/*.sh`, the deploy's admin E2E steps and a full `test-regression.sh` run (every command it starts is logged and checked for sentinel secrets).
  - Known exceptions, manual only: `test-regression.sh --token <jwt>` and the PowerShell smoke tests' `-Token` parameter put the token on that script's own command line when you pass one by hand (the scripts then send it to `curl` in a header file). The deploy never uses them.

---

## Personal data recorded (#717)

The public notice is [`/privacy/`](../privacy/index.html). It says only what the Data Protection (Bailiwick of Guernsey) Law, 2017 requires (the owner is in Guernsey; the regulator is the ODPA, whose "Information to be Given" guide has the checklist) and leaves out how security works. This table is the full record: what the site records about visitors, and how each limit is kept.

| What | Where | Kept | Kept by |
|---|---|---|---|
| Every request: IP, page and referring page (with any search words), browser | nginx access log and the backend's request lines, in Docker's `json-file` logs | up to 30 days | `scripts/ops/log-retention.sh` (nightly, via `rotate-ops-logs.sh`); deploys recreate the containers anyway. RUNBOOK §2, "Server log age limit" |
| Failed or blocked logins: IP, method and reason (no browser: only successful owner logins store it); the full email on a blocked magic-link request | `audit_log` (Activity page) | 90 days | hourly `[retention]` job (`backend/utils/dataRetention.js`), plus `pruneAuditLog()` at startup |
| Rate limiting: IP | `rate_limits` | about 3 hours (the longest window is 1 hour) | hourly `[retention]` job |
| Browser error reports: page address (query string stripped), error, a random per-page-load id; no IP | `client_errors` | 30 days | hourly `[retention]` job, plus `prune_client_errors` on each deploy |
| Forwarded booking emails the mail check read (#731): message id, received time, outcome and the **masked** sender (e.g. of a rejected stranger); no subject or body | `trip_mail_log` | 90 days | hourly `[retention]` job |
| Contact form: name, email, message | emailed to the owner through Microsoft Outlook (Microsoft Graph, RUNBOOK §6; SMTP if Graph isn't configured); **not** stored in the database. The backend log notes the sender's email masked (`al***@example.com`) | the owner's inbox; masked email with the server logs | — |
| Login alerts: IP, browser, masked email | the owner's push notifications, Home Assistant history and Outlook mailbox | until the owner deletes them | — |
| A failed deploy's capture of the last 30–50 nginx/backend log lines | `~/logs/{dev,prod}-deploy.log` | with the deploy log (rotated by size: 5 copies), **IP addresses removed** (`mask_ips`, `deploy-lib-health.sh`) | the deploy scripts |
| All of the database above | nightly backups `~/backups/prod/` | up to 8 days (`find -mtime +7` deletes a dump once it is more than 7 whole days old; the newest three are always kept), so rows deleted above last that much longer here | `scripts/backup/db-backup.sh` |
| In the browser | `localStorage`: `theme`, `snow` (Christmas snow off), `errlog:buffer` (unsent error reports, until a later visit sends them); the owner's `adminToken` only after logging in; the service worker's cache of public pages visited (#549) | until cleared or sent | — |

No tracking or advertising cookies and no analytics, so no cookie banner. Third parties that see a visitor's IP: Google Fonts (every page), GitHub (the homepage's GitHub panel fetches `api.github.com` from the browser) and OpenStreetMap tiles (travel map). Login alerts (#684) send the owner the IP, browser and masked email, by push, through the owner's own Home Assistant (`SECURITY_WEBHOOK_URL`) or by email through the same mail provider. Lawful basis stated on the page: legitimate interests (security, replying to messages).

**Keep it true:** any change to what is recorded, or how long it is kept, updates this table in the same PR, and `/privacy/` if the notice would become untrue or incomplete (docs/AI.md, Documentation Hygiene). `test-pwa-pages.mjs` checks the notice has the required items and doesn't describe how login attempts are handled.

---

## Rate Limiting

The following routes are rate-limited using the `rate_limits` table (DB-backed — survives container restarts):

| Route | Limit per IP |
|---|---|
| `POST /api/contact` | Thresholds in code (not public) |
| `POST /api/auth/email/send` | 5/hour |
| `/api/auth/email/verify` | 20/hour |
| Passkey register/login | 10/hour |
| Other `/api/auth` account routes | 60/min |
| `/api/posts`, `/api/ai-blog`, `/api/travel`, `/api/audit` | 120/min each |
| `/api/upload`, `/api/cv` | 30/min each |
| `/api/deploy` | 60/min reads, 10/min writes |
| `/api/dev/seed` (dev only) | 20/min |
| `/api/debug` reports and error list | 50/min |
| `/api/stats`, `/api/search`, `/api/health` | 60/min each |
| `/api/trips` (and `/api/trips/mail/*`) | 300 per 15 min |
| `/api/trips/mail/check-now` (runs the mail check) | 6 per min (`trips-mail-run`), admin JWT included (service account only exempt) |
| `/api/trips/mail/log/:id/reread` (marks the row; a run starts only when none is going) | 60 per min (`trips-mail-reread`), its own budget, admin JWT included (service account only exempt) |

Limits live in `backend/utils/constants.js`. Each limiter is built with `rateLimit(rateLimiterOptions({...}))` from `backend/middleware/rateLimiter.js` and must come before the auth middleware. A logged-in admin is exempt, except on the email, passkey and health routes. Service tokens are never exempt (#615). If the database is unavailable, requests are allowed and the error is logged.

The debug endpoints were previously in-memory only (reset on container restart); migrated to DB-backed in #337.

Not limited: `GET /api/github/activity` and the `/api/debug` test-page routes.

---

## Login security alerts (#684)

The owner is told when someone tries to log in to the admin console. Code: `backend/utils/securityAlerts.js` (decisions, flood control, delivery), hooked into `routes/auth.js` and the auth rate limiters in `middleware/rateLimiter.js`.

**What is alerted**

| Event | Audit action | When |
|---|---|---|
| Failed login | `auth.login_failed` | Every failed passkey login (`invalid_challenge`, `unknown_credential`, `verification_failed`) and invalid magic link (`invalid_token`) |
| Blocked login link request | `auth.login_blocked` | A magic-link request for an email that isn't `ADMIN_EMAIL`. Audited with the **masked** email (`j***@g***.com`) and, for the owner's review, the full normalised address in `detail.email_full` (#549 owner decision); alerts, logs and the Stats row carry the masked email only. The visitor still gets the same `{ sent: true }` (no enumeration) |
| Login rate limit hit | `auth.rate_limited` | The first blocked request per client per window on an `/api/auth/*` limiter (`email`, `email-verify`, `passkey`, `account`), so a client hammering a limit writes one row and one alert per window |
| New login | `auth.login` | A successful login from an IP address **or** a browser (short form, e.g. `Chrome on Windows`, no version) that user hasn't logged in from in the last 90 days, looked up in `audit_log`. A repeat login from a known IP and browser doesn't alert; every login is still audited. The first login after this change alerts once, because older `auth.login` rows have no browser |

**Where it goes:** push notifications to the owner's devices (#549, when the VAPID keys are set and the **Login alerts** switch is on) and a JSON POST to `SECURITY_WEBHOOK_URL` (a Home Assistant webhook automation that sends a phone notification; see RUNBOOK "Login security alerts"), sent **in parallel**, each with a 5-second timeout. An email to `ADMIN_EMAIL` through the normal mailer (Outlook Graph or SMTP) goes only when neither delivered. Push counts as delivered when at least one device accepted it. The switch affects push only.

**What's in an alert:** UK time, event, method, reason, IP (the audit log's value: nginx sets `X-Forwarded-For` to `$remote_addr`, the same as `X-Real-IP`), the short browser, the masked email or the limiter where relevant, and a link to `/admin/activity.html`. Never tokens, passkey data, JWTs, hashes or full email addresses, on any channel. No geo-IP lookup (that would send visitor IPs to a third party). The push message is the same text without the link (a tap opens the Activity page), tagged `security-login` or `security-failure` so a new alert replaces the last one of its kind.

**Flood control:** the first failure in a quiet period alerts straight away; further failures in the next 15 minutes are rolled into one summary (count, events, methods, reasons, distinct IPs), sent when the 15 minutes are up, after which the next 15 minutes start. At most 6 failure alerts an hour; anything over the cap is carried into the next summary, never dropped. New-login alerts are never held back. The state is in memory in the one backend process; a restart only means the next failure alerts straight away.

**Never breaks login:** the routes call `notifyAuthFailure` / `notifyLogin`, which return at once; every error is caught and logged, and the webhook has a timeout, so a slow or broken channel never slows or fails a login.

**The webhook URL is a secret** (it holds the Home Assistant webhook id). It is never logged, `redact_env` and the deploy report redact any key containing `WEBHOOK`, and it must be `https`, or plain `http` only for a host on the home network or the server itself (private IPv4 ranges, loopback, IPv6 unique-local, `localhost`, a single-label name, or `.local` / `.lan` / `.home.arpa` / `.internal`), with no `user:password@`. A set but invalid URL is never called: startup warns (`[startup] SECURITY_WEBHOOK_URL is not usable (…)`), alerts go by email, and the Stats row is red.

**Seeing it:** the Stats page's **Security (login alerts)** row shows failed, blocked and rate-limited attempts in the last 24 hours, the last one's time and reason, which channels alerts use and which ones delivered the last alert. It is red, in this order, when the VAPID vars are half set or malformed (`push-invalid`), the webhook URL is invalid (`webhook-invalid`), nothing can send (`no-channel`), the last alert couldn't be sent (`alert-failed`), the last push reached no device (`push-failed`) or the webhook failed (`webhook-failed`); attempts alone never turn it red. The Activity page's **Security** filter (`GET /api/audit?type=security`) lists the three failure actions with method, reason, masked email, the submitted address of a blocked request (`submitted …`, escaped), limiter and IP.

**Logs** (no IP, email, URL or push endpoint): `[security-alert] sent|summarised|suppressed|failed — event=… channel=…`, e.g. `failed — event=auth.login_failed channel=webhook reason=timeout`; for push `sent — event=… channel=push devices=<n>`, `failed — … channel=push reason=…` and `skipped — … channel=push reason=off|no-devices|unset|invalid`.

---

## Push notifications (#549)

The owner's phones and computers can get push notifications (login alerts now; the morning summary and task reminders in part 3). Code: `backend/utils/push.js` (validation, sending), `backend/routes/push.js` (`/api/push/*`), `resources/js/sw-push.js` (the worker), `resources/js/admin/push.js` (Settings).

- **Keys:** a VAPID key pair per site, in that site's `.env` (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`); never committed, never logged, redacted by `redact_env` and the deploy report (any key containing `VAPID`). The private key signs a short-lived ES256 token per push; the public key is served to the admin page (`GET /api/push/public-key`). Unset, push is off; half set or malformed, push is off, startup warns and the Stats row is red. Rotation: RUNBOOK §15.
- **What a subscription holds:** the browser's push service URL (`endpoint`, a capability URL: anyone holding it with the keys could notify that device), and the device's encryption keys (`p256dh`, `auth`). Stored in `push_subscriptions` only; the API lists devices by label, host and a 16-character hash of the endpoint, never the endpoint or keys, and logs and audit rows carry the host and label only.
- **Endpoint allow-list:** the server POSTs to the endpoint, so a stolen admin token could otherwise turn the backend into a request relay to any host (including the home network). `validateSubscription` accepts only `https:` endpoints on the default port, with no credentials, on the known push services: `fcm.googleapis.com`, `updates.push.services.mozilla.com` and `*.push.services.mozilla.com`, `web.push.apple.com` and `*.push.apple.com`, `*.notify.windows.com`. Anything else is refused with `400 { reason }`. At most 20 devices.
- **Sending:** encrypted with RFC 8291 (`aes128gcm`) by `web-push`'s request builder, sent with `fetch` and a 5-second timeout, all devices in parallel. A `404`/`410` answer removes the device; other failures are counted on the device (`failure_count`, `last_failure_at`).
- **Payload rules:** JSON with `title` (≤120), `body` (≤1000), `url`, `tag` and `kind`, at most 3000 bytes; dev titles start `[dev] `. No secrets, tokens or full email addresses (blocked requests show the masked email).
- **Taps go to this site only:** a payload `url` passes through the safe-path check below; anything else opens `/admin/`.
- **Logging out keeps the device:** a phone should still get login alerts while logged out. Push stops only through **Disable** on the device or **Remove** in the list (or a `404`/`410` from the push service).
- **API:** every `/api/push/*` route needs the admin JWT, is rate limited (30 a minute) and `no-store`; changes are audited (`push.subscribed`, `push.unsubscribed`, `push.device_removed`, `push.test`, `push.settings_updated`) with the label and host only.
- **CSP:** no change. The admin page talks only to `/api/push/*` (same origin); the browser itself talks to its push service.
- **Reminders and the morning summary (part 3):** task and routine titles go inside the encrypted push payload only; logs (`[reminders] …`) carry the kind and a count, never a title or task id beyond the routine job's existing `taskId`. `notification_sends` stores kind, task id, date and state, no text. The switches go through the same `PUT /api/push/settings` (JWT, rate limited, audited with the changed field names and values only).
- **Trip reminders (#731):** a trip push carries the booking title (with the segment's label for a booking of several segments, #768), its local time and the place name only (for check-in, the flight number and day; a tour day in the summary, the town, hotel and a count of that day's lines, never the lines), never the booking reference, address or notes, because it shows on the lock screen. `[trip-reminders]` logs carry the kind, a count, the zone and segment ids, never a title or place. See Trips below.
- **Deploy push (part 3):** `send-deploy-push.js` reads the deploy report on stdin (never on a command line; `test-deploy-no-secret-argv.sh` check 4) and sends only the verdict, environment, branch, short commits and the Vitest/Regression counts: no problem lines, test names, `.env` values or log text. The branch name is cleaned and cut like the email's. Its single output line carries a status, reason and device count.

### Safe target paths (`?next=` and notification taps)

The login page goes back to the page that sent it there (`/login/?next=/admin/settings.html`, set by the admin's login redirect), and a notification tap opens its payload's page. Both go through one check, `PortfolioSafePath.safeLocalPath` in `resources/js/safe-path.js`, because an unchecked `next` would make the login page an open redirect (a phishing link on our domain that lands on someone else's site after a real login). A target is used only if it is a string of at most 2000 characters that starts with exactly one `/`, has no `\`, no encoded `/` or `\` (`%2f`, `%5c`, any case), no whitespace or control character, isn't the login page itself, and resolves to this site; it keeps its query and fragment. Anything else (`//evil.example`, `https://…`, `/\evil.example`, `javascript:…`, a loop back to `/login/`) gives `/admin/`. Tested in `scripts/tests/test-safe-path.mjs`, `test-sw-push.mjs` and admin E2E I15.

---

## Trips (#731)

The admin Trips area (`/admin/trips.html`, `/admin/trip.html`, `/api/trips/*`) holds the owner's travel plans: dates, places, booking references, addresses and notes. It is the owner's own data, but it says when the house is empty, so it is kept as private as anything on the site.

- **Admin only.** Every `/api/trips` route has the limiter first, then `resolveUser`, `authenticate`; reads are `no-store`. Trip data is never on a public page, never in `/api/search`, and never cached by the service worker: `/api/trips` is not in `PUBLIC_API_ROOTS` in `resources/js/sw-rules.js`, so it is network-only (don't add it).
- **Ids and SQL.** Ids are checked with `requireUuid()` (400 before the database); every statement is literal and parameterised.
- **What is logged and audited.** `[trips]` log lines and audit rows (`trips.trip.create|update|delete`, `trips.booking.create|update|delete|accept|shift`) carry ids, the booking `type` and counts only (#768: `segments: N` on a booking create and update, `days: N` on a shift): never titles, references, addresses or notes. The `[trips] Refused` line carries the refusal reason: fixed text, or for `details` the first validation message, which names a field, never its value.
- **Push payloads.** Title, local time and place name only; never reference, address or notes. A tap opens `/admin/trip.html?id=<trip id>` (or `/admin/trips.html`), behind the login like any admin page.
- **The zone rule.** Clock-time pushes (the morning summary, task reminders, "trip in N days") follow the zone the owner is in, read from the trips (`utils/tripZone.js`): the latest started confirmed booking of a trip covering today, else its first booking's zone, else Europe/London. Drafts never count, so an email that becomes a draft can't move the owner's clock. On any error or an unknown zone it falls back to Europe/London. `[trip-zone]` lines carry the zone, rule and trip id only.
- **Map and addresses.** The trip map loads OpenStreetMap tiles, and place search goes to Nominatim, from the owner's browser (already allowed in the CSP for the travel pages); directions links are `geo:` and OpenStreetMap, never Google. Nothing is fetched by the server.
- **Mail: forwarded booking emails (part B).** Email is untrusted input, and anyone can send to the trips forwarding address (never written in the repo or on GitHub), so:
  - **`Mail.Read`, and why.** The mail check (`utils/tripMailJob.js`, Graph source `utils/tripMailGraph.js`) reads the site's own Outlook mailbox through Graph with a delegated `Mail.Read` token, asked for on its own (`getGraphAccessToken('…/Mail.Read')`). It reads only the Trips folder inside Inbox, and only messages from the last 30 days. `Mail.Read` technically covers the whole mailbox; the owner accepted that because the mailbox is the site's own. It is read only: nothing moves, flags, marks or deletes mail. A polling read needs no public inbound endpoint, webhook or DNS change, and the mail never passes through another company. Without `Mail.Read` it logs `not configured` once per boot and stops asking for a token. A token that has worked (an ok run this boot, or the last recorded run) and is later refused (revoked or expired: `invalid_grant`, `interaction_required`, Graph 403) is a failure instead, `[trips/mail] token refused` and red on Stats (`token-refused`), and it asks again each run. It follows `@odata.nextLink` only to `https://graph.microsoft.com/v1.0/` (the token goes with it; anything else fails the run as `bad-next-link`) and stops after 40 pages.
  - **Only the owner can add.** A message is read only if its From address is `ADMIN_EMAIL` or in `TRIPS_ALLOWED_SENDERS` (`.env` only, never editable from the site), **and** the first `Authentication-Results` header, which must carry Outlook's own authserv-id `mx.microsoft.com` (RFC 8601: trust only your own), shows `dmarc=pass` or `dkim=pass` aligned with the From domain. SPF is ignored (it fails after the forward). Headers added by a sender or an earlier hop, and `Authentication-Results-Original` and `ARC-*` headers, never count. Anything else is logged `rejected` with the reason and a masked sender (cut to 120 characters, since the From is unverified), and never parsed further. At most one reject push is sent per run, with a count when there were several, so a flood of mail can't flood the phone.
  - **Never acted on.** Every email booking is a **draft** until the owner accepts it, gets no reminders, and is never filed on a dev sample trip. Its places are geocoded only on accept, from the owner's browser. Links are stored as text and never fetched. The email goes to the local Ollama model only as delimited data in a fixed prompt; the answer is only parsed as JSON and validated (`CreateBookingSchema`), never followed. **No Anthropic call** on email content, nor on an attachment's text.
  - **PDF attachments (#760).** A PDF is untrusted input too, and a hostile one can try to exhaust memory or CPU, run script or reach the network, so:
    - **Only after the sender check.** Attachments are listed (`fetchPdfAttachments` in `utils/tripMailGraph.js`, `Mail.Read`, read only) only for an email that passed the sender check; a rejected email's attachments are never listed or fetched. Only non-inline file attachments whose content type is `application/pdf` or whose name ends `.pdf` are downloaded, in Graph's order, at most **3** per email, each at most **10 MB** (the listed size is checked first, and the download stream is cancelled past 10 MB, so the rest is never fetched), from Graph URLs only and with the same token; bytes that don't start `%PDF-` are dropped whatever the file says it is. Attached messages, reference attachments and other files are skipped (`item`, `not-pdf`, `inline`, `too-big`, `over-count`, counted on the log line).
    - **The attachment name** is used only for the `.pdf` test: never logged, stored, shown to the model or printed by the viewer.
    - **Never stored.** PDF bytes and text stay in memory for that one email: never written to disk (no temp file, for the reader or Tesseract), the database, a log, a push or an audit row. Only counts reach the log (`[trips/mail] pdf — found=… read=… pages=… chars=… ocr_pages=… skipped=… failed=… ms=…`, `pdf worker — reason=timeout|memory`, `pdf child — exit code=… signal=…` (never its stderr), `pdf fetch failed — status=… code=…`) and the extract marker (`pdfs= pdf_chars= cut_chars= ctx= focus=`). The draft holds only what the reader made of it, like a body-only email.
    - **The sandbox** (`utils/tripMailPdf.js`). Each PDF is read in **its own child process** (`node` running `utils/tripMailPdfWorker.js`), started as `prlimit --data=… -- node --max-old-space-size=256 …` (no shell): the OS data limit (1024 MB) caps all of its memory, native allocations included (a worker thread's heap cap can't: a deflated stream of spaces grew the whole backend past 1.4 GB through one), plus a **256 MB** V8 heap. It leads its own process group and is killed with SIGKILL (the whole group, Tesseract included) at **15 s** of parsing (OCR: 2 minutes a PDF, 30 s a page); it gets a minimal environment (`PATH` only, never the backend's secrets), the bytes on stdin, and sends one result back over IPC; its stdout is ignored and its stderr only scanned for an out-of-memory line, never logged. If `prlimit` is missing or fails the child never starts (the PDF fails). At most **40** pages and **60,000** characters of text are kept per PDF, cut inside the child, so no text past the cap crosses the IPC channel or reaches the model (a reply with more is refused as `broken`). A PDF that can't be read is counted as `encrypted`, `broken`, `timeout`, `memory` (an out-of-memory line, `std::bad_alloc`, or killed by the kernel), `no-text` (under 20 characters) or `ocr-missing` (a scan, but the canvas or Tesseract can't run), and the email is still read from its body. The backend never crashes on a PDF.
    - **pdfjs options, exactly:** `data` only (never `url`), `isEvalSupported: false`, `disableFontFace: true`, `useSystemFonts: false`, `enableXfa: false`, `disableAutoFetch: true`, `disableStream: true`, `verbosity: 0` (`PDF_OPTIONS`, checked by a test), plus the package's own font, CMap and wasm folders on disk. `fetch` is deleted in the child before pdfjs loads, so nothing there can reach a host; JavaScript in a PDF never runs (a test PDF with a JavaScript action is read as text only).
    - **OCR** (scans with no text layer): pages are rendered by pdfjs (at most 20, at 200 dpi, scaled down past 25 million pixels) and each image is given on stdin to Tesseract (`execFile`, no shell, `PATH` and one thread only), a child of the child under the same data limit and killed with it. Tesseract never sees the PDF itself, only images our renderer made.
    - **The model** gets the PDF text inside the same delimited prompt as the body (`=== Attachment N (PDF, P pages) ===` headers, marker look-alikes scrubbed), fitted to `TRIPS_OLLAMA_CTX`; it is parsed and validated exactly as a body-only reading. Local Ollama only.
  - **Not stored, not logged.** `trip_mail_log` keeps the message id, received time, outcome, reason, masked sender, booking id, how many drafts it made (`booking_count`) and the email's Outlook link (Outlook's own hosts only, below): no subject or body. It is kept 90 days by the hourly `[retention]` job. `[trips/mail]` log lines carry counts, outcomes, reasons, Graph status and code, and masked senders: never a subject, body, reference or full address. The `trip-mail` push says "Booking to check · <title>, <date>" ("Forwarded booking" in place of the title when the email couldn't be read, since that draft is titled with the subject, which can carry a booking reference; "N bookings to check · <first title>, <date>" when the email's bookings made several drafts, #768; never a reference) or "Trips email rejected · sender check failed" ("N Trips emails rejected" for several in one run), with no sender. `/privacy/` says that a rejected sender's masked address is kept 90 days.
  - **Check now, the log and Read again** (`routes/tripsMail.js`, mounted at `/api/trips/mail` before `/api/trips`; #763 pulled into #764). `POST /check-now` runs the real Graph check now (never a test source from the request), clearing a "not configured" latch so the token is asked for once more (still refused: latched again); 409 while a run is going. `GET /log` lists the last 30 days of `trip_mail_log` (at most 200) with each booking's title, type, status and trip: owner data for the owner's own page, `no-store`, never in logs, audit rows or search. `POST /log/:id/reread` (`requireUuid`; 404 unknown, 409 older than 30 days or already queued) sets the row `requeued` and runs the check; the re-read goes through the **same sender check** (a rejected email is rejected again until `TRIPS_ALLOWED_SENDERS` lists it) and the same push rules, skips only the duplicate checks, and adds a new draft beside the old one, which is never changed. The row is updated only while still `requeued`, in the draft's transaction, so two runs never import it twice. Order: the trips limiter, then the route's own limiter (Check now: 6 a minute, `trips-mail-run`; Read again: 60 a minute, `trips-mail-reread`, since it only marks the row and the single-run guard stops overlapping runs; both `skip: exemptIfServiceAccount`, because the default skip would exempt the only caller who passes `authenticate`), then `resolveUser`, `authenticate`. Audit: `trips.mail.check_now` (`{ result }`) and `trips.mail.reread` (the log row id); log lines carry ids, outcomes and counts only. **Upstream wait (#776):** nginx waits up to 900 s for these routes only (`location ^~ /api/trips/mail/`, `proxy_read_timeout`/`proxy_send_timeout 900s`, in the dev, prod and local templates; every other API location keeps the default), because a check with the focused model passes can take minutes. They stay behind the admin JWT and the limits above, and the single-run guard means a held request never starts a second run.
  - **The trips model settings** (#772, **Settings → Trips email reading**). `GET`/`PUT`/`DELETE /api/trips/mail/settings` in `routes/tripsMail.js`: the trips limiter, `resolveUser`, `authenticate`, `no-store`. They set the model name, thinking, the per-call timeout and the window (`utils/tripsModelSettings.js`, stored in `app_settings`); `OLLAMA_HOST` is **not** settable (env only), so the page can't point the reader at another host. `PUT` takes only those four fields (anything else is a 400), each checked on the server: the timeout and window whole numbers in the same bounds as `.env` (10000–600000 ms, 4096–32768), thinking a boolean, the model a plain name (letters, digits, `. _ : / -`, at most 200) that must be one the host's Ollama lists at `/api/tags` when it changes (503 while Ollama is down, so a typo or an unknown name can't be saved). The server asks only its own `OLLAMA_HOST`, with a 5 s limit. A saved value that fails the checks on read (a hand-edited database) is ignored for the `.env` value. Audit: `trips.mail.settings` with `{ changed: { field: value } }` or `{ reset: true }`: the values are not secret (a model name, on/off, two numbers). Logs carry field names only.
  - **The link to the original email** (#767 pulled into #764, migration 015). The Graph read also asks for each message's `webLink`, stored in `trip_mail_log.web_link` and returned by `GET /log` for an **Open email ↗** link on the owner's page. The link comes from Graph, but is checked like untrusted input against an allow-list (`utils/tripMailLink.js`): https only, host exactly `outlook.live.com`, `outlook.office.com`, `outlook.office365.com` or `outlook.office365.us` (no subdomain or look-alike suffix), no user, password or port, at most 2,048 characters. Anything else is stored as `NULL`, with only the debug marker `[trips/mail] link dropped — web_link=dropped reason=…`. The page checks the same hosts again (`outlookLink` in `admin/trips/format.js`) before making a link, sets `href` through the DOM, and opens it with `target="_blank" rel="noopener noreferrer"`. The link is never logged, audited or put in a push. Opening it needs the owner's own Outlook sign-in; the site never fetches it.
  - **Review flags** (migration 014). The mail check saves `{ field, reason }` flags on an email draft for each value to check (RUNBOOK §16). Only the server sets them, validated by `BookingReviewFlagsSchema` or, on a segment (#768), `SegmentReviewFlagsSchema` (known field names and reason codes only, at most 40); a request can only clear them (`clear_flags`, an edit, or accept), and `review_flags` in a body is stripped. They hold field names and reason codes only, never a value, so they add nothing to logs or audit rows; the page shows them as text.
  - **The redacted email viewer (dev only, print only; PR #764 round 6).** `backend/scripts/trip-mail-view.js <log id> [--extract] [--pdf]`, run by hand inside the dev backend container, reads one forwarded email so extraction can be debugged against real layouts (by an AI helper only with the owner's go-ahead). It refuses with exit 2 unless `DEPLOY_ENV=dev` and the process isn't prod (the test-source rule), and always when `DB_NAME=portfolio_prod` or `NODE_ENV=production` (in its env or the process's), before any database or Graph read. An unexpected error prints only its name and code, never its message or stack (which could quote the mail), and exits 1. It reads one message through Graph with the same `Mail.Read` token (`fetchMessage`: one `GET /me/messages` filtered on the log row's Message-ID, never the folder listing, never a change to the mail) and only prints to the terminal: nothing is written to a file, the logs, the database, a push or anywhere else (the real extractor, with `--extract`, still logs its usual content-free marker line). Everything printed passes through `utils/redactText.js`: email addresses (plain, bracketed, `mailto:`, `%40`, `&#64;`, full-width `＠`, `[at]`/`[dot]` and `at`/`dot` words, and `sam.sample at example.com` when the local part holds a dot, digit, `_`, `+` or `-`), phone numbers (`+` or `00`, 0-led, bracketed area codes, phone layouts), card numbers (13 to 19 digits passing Luhn), IBANs (any case) and URL query strings and fragments (tokens; also for URLs with no scheme) are masked, with bounded patterns so hostile input can't stall it; names, booking references, addresses and flight and hotel details are not (owner decision). It is never reachable over HTTP. `--pdf` (#760) also fetches the email's PDF attachments and reads them in the same sandbox as the mail check (in memory only), printing their counts, skip and failure reasons (never a name) and each PDF's text with its page and heading structure, redacted like the body. With `TRIPS_OLLAMA_THINK=on` it may print the model's reasoning, redacted; the mail check itself never logs or stores the reasoning.
  - **The benchmark (dev only, print only, counts only; #760).** `backend/scripts/trip-mail-bench.js [--ctx …] [--no-pdf] [--no-focus] [--log <id>]` re-reads, through Graph with the same `Mail.Read` token (`fetchMessage`, then the PDF attachments as above, in memory only), the email of each booking the owner accepted from an email, runs the real reader on it (local Ollama) and scores it against the booking as saved. It shares the viewer's refusal (`scripts/devOnly.js`: exit 2 unless dev, always for a prod database or `NODE_ENV=production`, before any read), never calls the filing code (nothing is saved or changed), silences the logger for the run, and prints counts only: email numbers in run order, matched and right counts, seconds, the window and GPU state; never a subject, body, value, reference, place, date, title or log id, and an error only as its name and code. Because it prints no content, an AI helper may run it without asking while working on the reader (owner's decision, docs/AI.md).
  - **The test mail source.** `fakeMailSource` exists for Vitest and the admin E2E. `runTripMailCheck` refuses any source but Graph unless the `env` it is given says `DEPLOY_ENV=dev` **and** the process's own `DEPLOY_ENV` isn't `prod` (`[trips/mail] refused — reason=test-source-outside-dev`, nothing written). A test-source run never records the last run, so it can't paint over the Stats row. There is no env switch for it.

---

## Static file serving

nginx serves the public site straight from disk, so **anything mounted into its web root is public**. Since #560 (2026-12-20 incident, see `docs/INCIDENTS.md`):

- `docker-compose.yml` / `docker-compose.local.yml` mount only `index.html`, `manifest.webmanifest`, `manifest.dev.webmanifest`, `sw.js`, `offline.html` (#549) and the public page directories (`admin`, `ai-blog`, `blog`, `github`, `login`, `resources`, `search`, `setup`, `travel`) plus the uploads volume. **Never mount the repo root (`.`) into nginx.** It holds `.env`, `.git` and backend source. A new top-level public page directory or root file must be added to both compose files.
- The nginx templates keep fail-closed deny rules as a backstop. Dot-paths (except `/.well-known/acme-challenge/`), `backend|scripts|docs|tests|node_modules`, and internal file types (`.md`, `.yml`, `.sh`, `.env`, `.sql`, `.template` …) return 404. They are regex locations, so they must stay above the caching regexes; `/api/` is `^~` so they never apply to API paths.
- `scripts/tests/test-regression.sh` asserts on every deploy that internal paths return 404, using HEAD requests only so a failure can't copy file contents into the deploy log.

If `.env` is ever exposed, treat every secret in it as stolen and rotate them all: `docs/RUNBOOK.md` §8.

---

## Service worker cache (#549)

The site registers a service worker (`sw.js`, scope `/`) so it installs as an app and public pages work offline. A cache on the owner's phone is a copy of whatever the worker stored, so it stores only public reads, and **never anything that needs a login**. The rules are one pure file, `resources/js/sw-rules.js`, tested case by case in `scripts/tests/test-sw-rules.mjs`.

- **Never cached:** any `/admin/` page, any request with an `Authorization` header, any non-GET, any `Range` request, any cross-origin request, any response that isn't a full same-origin `200`, and every `/api/` path not on the allow-list. For writes, authenticated calls, `Range` (video) and other sites the worker doesn't call `respondWith` at all, so the browser handles them exactly as it would without a worker.
- **Allow-list (D8), exact shapes only:** `GET /api/posts`, `/api/travel`, `/api/ai-blog` (any query string), and `GET /api/posts|travel|ai-blog/<key>` where `<key>` matches `^[A-Za-z0-9-]+$` (checked before decoding, so `%2F` and `.` fail) and isn't `all`, `admin`, `schedule` or `generate`. `/uploads/` files are cached as static files. Allowed API reads are network-first: the cached copy is used only when the network fails. These routes return only published content to a request without a token, and a request with one is never cached.
- **Paths are judged as nginx sees them:** nginx merges repeated slashes and decodes `%xx`, so `//admin/posts.html` or `/%61dmin/` reach the admin. Any path that changes when normalised (or can't be decoded) is never cached: a navigation is treated as an admin page, anything else as network-only.
- **Tokens, login and search:** a page whose address has a `token` query parameter (legacy `/login/?token=` magic links) is never stored. `/login/` and `/search/` are never stored at all, since neither works offline.
- **Strategies:** only `?v=<commit>` files and the manifest are stale-while-revalidate. Unversioned files (module imports, images, uploads) are network-first, with the cached copy used only offline, so a deploy never mixes old and new code. Cache writes happen after the response is handed over, and a failed write (full disk or quota) is ignored rather than treated as offline.
- **Rollback:** if a fetched page no longer loads `/resources/js/pwa.js` (the site was rolled back past #549), the worker deletes its caches and unregisters. `scripts/config/sw-tombstone.js` does the same when served at `/sw.js` (RUNBOOK §14).
- **Admin offline:** an admin navigation goes to the network only; offline it gets `offline.html` with the admin message. A cached admin page is never served, so logging out and going offline shows no admin data.
- **Updates:** the cache is named `portfolio-<deploy commit>` (nginx writes the commit into `sw.js`). On activate the worker deletes every other `portfolio-*` cache and takes over open pages, so a deploy is picked up on the next load. `sw.js` and the manifest are served `Cache-Control: no-cache`.
- **CSP:** no change. There is no `worker-src` or `manifest-src`, so both fall back to `default-src 'self'`; `sw.js`, `sw-rules.js` and the manifest are same-origin. `offline.html` has no inline script (`resources/js/offline.js`).
- **Install prompt (D9):** the app is for the owner. Public pages swallow `beforeinstallprompt`; only the **Install app** button on the admin's Settings → This device card prompts.
- **Checks:** `pwa.spec.js` (deploy, public-pages set) asserts the caches hold no admin page and no non-allow-listed API response; admin E2E I13 checks the same after a logged-in admin session.

**Browser HTTP cache (#549):** the service worker never stores authenticated requests, but the browser's own HTTP cache follows the server's headers. Every response that goes through the admin bearer check (`authenticate`/`authenticateAllowing` in `backend/middleware/authenticate.js`), refusals included, is sent with `Cache-Control: no-store`, set once in that check so no route can forget it. The deploy log streams send `no-store` too. `backend/tests/routes/admin-no-store.test.js` walks every GET route in the app, treats any that refuse an anonymous request (401) as admin routes, and fails if one answers an admin request without `no-store`.

---

## Security headers & CSP

All response security headers come from one snippet, `scripts/config/nginx-security-headers.conf`: CSP, `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy` and `Permissions-Policy`.

- **nginx `add_header` inheritance:** a location inherits server-level `add_header` directives **only if it defines none of its own**. Every location that sets one (for example `Cache-Control`) must also `include /etc/nginx/snippets/security-headers.conf;`. Before #564 no location did, so pages, JS and assets were served with **no** CSP or other security headers at all. `test-regression.sh` now asserts the CSP on `/` after every deploy.
- **CSP `script-src 'self'` only.** Third-party libraries are self-hosted under `resources/vendor/` (#564; see `docs/DEPENDENCIES.md`). There is no `'unsafe-inline'` for scripts, so no inline `<script>` blocks and no `on*=` attributes.
- `base-uri 'self'`, `form-action 'self'`, `object-src 'none'` and `frame-ancestors 'none'` are set.
- `img-src` allows `'self'`, `data:` and OpenStreetMap tiles only. A blog post that embeds an image from another host will not load it: upload the image instead.
- Violations are reported to `/api/debug/csp-violations` (logged, query strings stripped).
- **HSTS (#565):** `Strict-Transport-Security` is set in the shared snippet from `$hsts_header`, which each template defines with a `map`. Prod sends it **on HTTPS only**; dev and local leave it empty, so nginx doesn't send it. Dev must never get HSTS. Its certificate falls back to self-signed whenever the Let's Encrypt one (#626) is missing, and HSTS turns certificate warnings into hard errors that can't be clicked through, for the whole hostname on every port. For the same reason there is **no `includeSubDomains`**. The regression run checks the header is present when the certificate is trusted and absent on dev.
  - **Rollout:** it starts at `max-age=300` (5 minutes). After a week with no HTTPS or certificate problems, raise it in `nginx-portfolio.conf.template` (`map $scheme $hsts_header`) to `max-age=31536000`. Don't add `includeSubDomains` or `preload` while dev uses a self-signed certificate.
  - **Why short first:** browsers keep the policy for `max-age`. If HTTPS broke during that time (the certificate expired once, in 2026-08, before #554), visitors couldn't load the site over HTTP, and couldn't click through the warning, until the policy expired.

---

## Claude Code GitHub Action

`.github/workflows/claude.yml` runs Claude when a comment, review or new issue contains `@claude`. Claude then works with a token that can push branches, open PRs and comment.

**Only use `@claude` on content written by trusted authors.** Claude reads the whole thread (issue or PR text, comments, diff), and any of it can contain instructions aimed at Claude. Don't invoke it on an outsider's issue or PR, or on a thread an outsider has commented on. Copy what matters into a new issue in your own words and use `@claude` there.

- **Author guard (#586):** the job starts only if the author of the triggering comment, review or issue is `OWNER`, `MEMBER` or `COLLABORATOR`. Anyone else's shows as a skipped run. For issues, the author is whoever opened it, so assigning an outsider's issue starts nothing.
- **What the guard doesn't cover:** it checks who wrote the trigger, not the rest of the thread. It can't protect against a trusted user invoking Claude on untrusted content.
- **Tokens:** the workflow's `GITHUB_TOKEN` is read-only. Writes use a short-lived token from the Claude GitHub App, which the action gets through OIDC (`id-token: write`). The App's permissions, not the workflow's `permissions:` block, set what Claude can change, so review Claude's PRs like anyone else's.

---

## Claude Code session on the server (#641)

`scripts/setup/install-claude-session.sh` starts Claude Code on `ak-home-server` at boot. In `remote` mode (the default) it runs `claude remote-control`, so **anyone signed in to the Claude account can drive an agent that runs as `modnar3` on the server**. That user can read the prod checkout and its `.env`, run Docker without sudo, and use any git credentials stored on the server. Your Claude account login is now effectively a server login, so protect it like the SSH key.

- **Permission mode:** `auto` by default. An automated check approves routine actions and blocks risky ones. `bypassPermissions` is refused by both the installer and the launcher. `default` asks before every action, if you want that instead.
- **Prompts arrive from claude.ai and the app only.** Nothing on the website or the backend can send text to this session. The admin AI Lab page (#642) can only start the session, open a new conversation in it, stop it, or resume a listed conversation, never pass prompts (below). The one exception is the launcher's own fixed startup prompts for a new conversation (#660, below), which the website cannot change.
- **Turning it off:** in `terminal` mode (`--mode terminal`) nothing listens remotely. `--uninstall` removes the service, and any running session stays until you exit it (`tmux kill-session -t claude`, or the AI Lab page's **Stop Claude**, ends it now).
- Its logs (`journalctl -t claude-session`) record mode, folder, start, skip and exit only, never prompts.

**AI Lab page (#642).** The backend can now ask the host to act, through one folder (`~/ai-lab-queue`, mounted into the backend container). It can ask for only these five actions:

- **Five actions, no free text.** `POST /api/ai-lab/wake`, `/new`, `/resume`, `/close` and `/kill` write a trigger file `{action, run_id, requested_at, env, session_id?, window_id?}`. No prompt text, folder, flag or command comes from the browser: the resume body takes one `session_id` and nothing else (unknown keys are a 400); the close body takes one tmux `window_id` (`@<n>`), which must be a window of the running session in the daemon's fresh list, and the daemon checks its own live tmux list again before running `--close-window` (by id, never by name); wake, new and kill ignore their body entirely, and the daemon passes `new` to the launcher as `--new` alone. A new conversation opens in the folder from the host's own config (`DIR`), in a window named from the host's clock (`n-<MMDD-HHMMSS>`), so nothing from the trigger reaches tmux or the command line.
- **The id must come from the daemon's own list.** The backend accepts a resume only for an id in the daemon's fresh `status.json` (under 60 s old), and the daemon checks again against its own list, takes the folder from that list, refuses a conversation that is already open (an `r-<id8>` window, a `--resume <id>` process, or a live Claude process whose `~/.claude/sessions/<pid>.json` names it — pid alive with the same start time; a recent transcript write alone doesn't count (#727); the `.key` files beside the session files hold a token and are never read), and passes values to `claude-session-launch.sh` only as separate arguments after validation. It deletes a trigger before acting on it and refuses triggers older than 10 minutes.
- **Only allowed sites are obeyed (`ALLOW_ENVS`).** Dev and prod use the same `docker-compose.yml`, so both backends mount the same `~/ai-lab-queue`, and dev runs unreviewed feature branches with its own JWT secret and admin. Every trigger carries the backend's `DEPLOY_ENV`, and the daemon refuses (and logs) any whose env is not listed in `ALLOW_ENVS` in `~/.config/claude-session/config`. The installer writes `ALLOW_ENVS=prod` unless given `--allow-envs` (e.g. `prod,dev` while testing the AI Lab on dev; set it back afterwards). A config without the key means prod only. The daemon publishes the list in `status.json`, and the backend answers 403 for a site not on it, so the page says so instead of queuing.
- **Kill switch.** `claude-session-launch.sh --kill` stops the whole tmux session (every window in it, ending any running Claude process). It is idempotent — an already-stopped session is not an error — and nothing restarts the session afterwards: only Wake or the next boot does. The `claude-lab` daemon itself is unaffected, so it can still take a later Wake. The admin page confirms before sending the request.
- **Admin login, limits, audit.** Every `/api/ai-lab` route needs the admin JWT (no service tokens), and is rate limited before auth (reads 60/min, wake, new, resume, close and kill 10 per 10 min combined; the write limit applies to the admin JWT too, only the service account is exempt). A queued wake, new, resume, close or kill is audited as `ai_lab.wake` / `ai_lab.new` / `ai_lab.resume` / `ai_lab.close` (window id and name) / `ai_lab.kill` with the run id (and session id, for resume) only, and only after the file was really written. Responses are `Cache-Control: no-store`.
- **Session names (#723).** The name of a new conversation is built only from the clock and a checked number in `~/.local/state/claude-session/new-count`; anything else in that file is ignored, and nothing from the browser or trigger file reaches it.
- **Titles are admin-only.** A title can be the first prompt typed in a conversation, cut to 120 characters (#722), so it can hold whatever was typed there. Conversation titles reach the browser only in `GET /api/ai-lab/status`. They are never logged by the backend or the daemon (`journalctl -t claude-lab`), never in audit detail and never in `/api/search`.
- **Startup prompts (#660): the first time the AI Lab sets a session working on its own.** A new conversation (New session, launcher `--new`) starts with `/superpowers:using-superpowers` followed by `Familiarise yourself with the project and its key documents and recap`, as claude's one initial prompt. The text is fixed in the installed launcher: the browser, backend, trigger file, daemon, config and environment can only leave it on or turn it off (`STARTUP_PROMPTS=off`), never change it, and it takes no input from GitHub, issues or the page. It is read-only in intent (load skills, read docs, recap), but it runs in the session's permission mode (`auto`), so a stolen admin JWT pressing New session now makes Claude read the repo's docs instead of idling. Resume and the main window never get it, but since #725 each boot, and each Wake that opens the main window, also opens one such conversation, so this read-only recap runs without anyone pressing a button (`STARTUP_PROMPTS=off` stops it). `ALLOW_ENVS` still applies (prod only by default). Logs record `startup-prompts=2` or `off`, never the text.
- **Blast radius.** A stolen admin JWT can start the session, stop it, open one of the 10 listed conversations, or open new empty conversations in the configured folder (at most 10 actions per 10 minutes), and nothing more. A new conversation starts with two fixed startup prompts (#660, below) and gets no other prompt until someone signed in to the Claude account sends one. What the session then does is bounded by its permission mode (above). Being able to stop the session is a safety control, not an added risk: it only ever reduces what a running agent can do next.

**AI Lab GitHub card (#654).** `GET /api/ai-lab/github` shows the repo's open issues and PRs on the AI Lab page. It only reads:

- **Read-only token, one repo.** It uses `GITHUB_READ_TOKEN`, a fine-grained token for `GITHUB_REPO` only with Issues, Pull requests and Metadata set to read (plus Commit statuses read if wanted) and nothing else; check runs on this public repo need no extra permission (RUNBOOK §8 secrets table). It is separate from `GITHUB_TOKEN`, so the card never gains what other features need. Unset, the backend reads GitHub unauthenticated (60 requests an hour per IP, shared with the public homepage GitHub widget, results cached 10 minutes) and warns at startup and on the page; set it on dev and prod so the card cannot starve the public widget.
- **Nothing stored, no input.** The browser sends no parameters: the repo comes from `GITHUB_REPO`. The view is held in memory for 60 s (10 minutes without a token, 60 s for a partial view, 10 minutes when a detail call was refused for the rate limit; concurrent requests share one fetch) and never written to the DB or disk; failures are not cached. Same admin JWT and read limit (60/min, before auth) as the other AI Lab reads, and `Cache-Control: no-store`.
- **Titles are never logged.** Issue and PR titles, bodies, labels and branch names reach the admin's browser only. Logs carry counts, `authenticated`, `cached`, status codes, the rate-limit remaining and, on failure, the error message (API paths and numbers only).
- **Display only.** Issue and PR text is written by whoever can open an issue on the repo, so it is untrusted: the page escapes it, and in stage 1 nothing passes it to Claude or any command. Later stages that start Claude on an issue must treat that text as a possible prompt injection.

**AI Lab Security alerts card (#695).** `GET /api/ai-lab/dependabot` lists the repo's open Dependabot alerts (severity, package, runtime or development dependency, manifest, advisory summary and GHSA/CVE ids, first fixed version, when opened, a link to the alert) on the AI Lab page, most severe first, with counts by severity. It only reads:

- **Token only, one extra read permission.** It uses `GITHUB_READ_TOKEN` with **Dependabot alerts: read-only** (`vulnerability_alerts=read`) added to the #654 permissions (RUNBOOK §8 secrets table). The alerts endpoint needs a token, so with none set the route answers `state: "no_token"` and never calls GitHub: nothing is sent anonymously. A 403 or 404 that is not the rate limit means the token lacks the permission (or alerts are off for the repo): `state: "no_access"`, shown on the card. Vulnerability data for this public repo is visible to the admin only.
- **Nothing stored, no input.** The browser sends no parameters. The view (ok or no_access) is held in memory for 60 s, concurrent requests share one fetch, and it is never written to the DB or disk; a failure is never cached and answers 502 with the reason (rate limit, or the GitHub status). Same admin JWT, the AI Lab read limit (60/min, before auth) and `Cache-Control: no-store` as the other AI Lab reads.
- **Package names and advisory text are never logged.** Logs carry the state, counts by severity, `cached`, status codes and the rate-limit remaining: `[ai-lab/dependabot] fetched alerts`, `served`, `token cannot read alerts`, `GitHub unavailable`.
- **Escaped on the page.** Advisory text comes from GitHub's advisory database and package names from the manifests, so the page escapes every value, and links only to `https://github.com/` addresses.

---

## Known Trade-offs / Out of Scope

| Area | Trade-off |
|------|-----------|
| Rate limiting | Per IP, and fails open if the database is down, so an outage cannot lock the admin out |
| CSRF | Not implemented — admin actions use JWT Bearer tokens, never cookies, so standard CSRF attacks are not applicable |
| Email delivery | Outlook OAuth2 (Graph API) credentials in `.env`; if email is unavailable, magic links fail (fallback: use passkey) |
| Refresh token | Outlook refresh token in `.env` is long-lived; if leaked it allows sending mail as the admin until revoked in Azure |
| Passkey-only deployment | WebAuthn requires HTTPS on a real hostname, or `localhost` — IP addresses and other origins will fail |
| Single user | No multi-user, role-based access control, or public signup — intentional |
| Script tokens | The regression run uses a scoped `test-runner` token (posts and travel only, dev only by default). The admin browser tests still mint a 5-minute admin JWT inside the backend container, because they drive admin-only pages (#615). Anyone who can run commands in the backend container already holds both secrets |

---

## Environment Variables (Security-relevant)

| Variable | Purpose |
|----------|---------|
| `JWT_SECRET` | Signs all JWTs. Must be a long random string. Server exits on startup if missing. |
| `JWT_EXPIRY` | Token lifetime (default `1h`) |
| `SERVICE_JWT_SECRET` | Signs scoped service tokens (`deploy-webhook`, `test-runner`). Must differ from `JWT_SECRET`; unset or equal turns service tokens off |
| `ALLOW_TEST_RUNNER_TOKENS` | `true` accepts `test-runner` tokens off the dev site, `false` refuses them on dev too. Unset (the default, and right for prod): dev only |
| `SERVICE_KEY` | Lets internal checks such as the regression run skip rate limits |
| `WEBAUTHN_RP_ID` | Relying Party ID — must match the domain exactly (`andykeys.me` in prod, `dev.andykeys.me` on the dev server, `localhost` locally) |
| `WEBAUTHN_ORIGIN` | Full origin — must match exactly (`https://andykeys.me`, `https://dev.andykeys.me:3001` or `http://localhost`) |
| `OUTLOOK_CLIENT_ID/SECRET/REFRESH_TOKEN/EMAIL` | Outlook OAuth2 (Graph API) email sending — preferred method |
| `SMTP_HOST/PORT/USER/PASS` | SMTP fallback for non-Outlook providers — used only if `OUTLOOK_*` absent |
| `DEPLOY_REPORT_EMAIL` | Deploy report email after every deploy (#689): `all` (default), `failures` or `off`. The report goes into the backend container on stdin (never argv, so not in `ps`) and is redacted (emails, JWTs, Bearer tokens, secret-looking `KEY=value`) and HTML-escaped before it leaves the server |
| `ADMIN_EMAIL` | The only address magic links are sent to; also where login alerts are emailed when neither push nor the webhook delivered |
| `SECURITY_WEBHOOK_URL` | Optional. Login alerts go here, in parallel with push (#684, #549). A secret (holds the webhook id): https, or http only for a LAN host; never logged |
| `VAPID_PUBLIC_KEY` | Optional (#549). Push notifications' public key (base64url, 65 bytes). All three VAPID vars or none |
| `VAPID_PRIVATE_KEY` | Optional (#549). Signs every push. A secret: never logged, redacted everywhere |
| `VAPID_SUBJECT` | Optional (#549). A contact for the push services: `https://andykeys.me` (a `mailto:` address is accepted) |

Never commit `.env`. See `.env.example` and `.env.dev-server.example` for the full list.
