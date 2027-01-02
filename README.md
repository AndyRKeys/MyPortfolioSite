# andykeys.me — Personal Portfolio Site

A full-stack personal portfolio site built with plain HTML/CSS/JS on the frontend and a Node.js/Express backend, self-hosted on an Ubuntu Server (`ak-home-server`) at [andykeys.me](https://andykeys.me).

---

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Frontend | HTML5, CSS3, vanilla JS |
| Fonts | Space Grotesk (headings), Inter (body) via Google Fonts |
| Backend | Node.js, Express (ES modules) |
| Auth | WebAuthn/FIDO2 passkeys + email magic links, JWT |
| Database | PostgreSQL |
| Web server | Nginx (static files + reverse proxy) |
| Runtime | Docker Compose (backend + Postgres + Nginx containerised) |
| SSL | Let's Encrypt (certbot, auto-renewing) |
| DNS | Namecheap + dynamic DNS (ddclient) |
| Hosting | Self-hosted, Ubuntu Server (`ak-home-server`) |
| AI pair programmer | Claude (Anthropic) |

---

## Architecture

```text
Browser → andykeys.me
       → Nginx :80/:443
           ├── /api/*   → proxy → Node.js backend (Docker)
           │                        └── PostgreSQL
           └── /*       → static files
```

The site is also an installable app (#549): `manifest.webmanifest`, the service worker `sw.js` (cache rules in `resources/js/sw-rules.js`, registered by `resources/js/pwa.js`) and `offline.html` sit at the root. See `docs/RUNBOOK.md` §14.

`resources/js/config.js` exports `API_BASE = '/api'` in every environment. API calls are always same-origin, and Nginx strips the `/api` prefix and proxies them to the backend.

For a high-level view of where the project is heading and current priorities, see **[ROADMAP.md](./docs/ROADMAP.md)**.

---

## Local Development

### Prerequisites

- Docker Desktop (recommended)
- A passkey-capable browser (Chrome, Safari, Edge)
- Node.js 26+ only needed if running without Docker (the backend image runs Node 26 LTS)

### Working against the dev server (preferred)

The canonical environment for development and testing is the shared dev server on `ak-home-server`. Local Docker dev via `dev-local.ps1` is kept as a fallback and may lag behind.

When working on a feature or fix:

- Use the usual git branching model (`feature/issue-N-*` / `fix/issue-N-*` from `dev`)
- Push your branch and open a PR to `dev` as soon as there is something to test
- Use the dev-server deployment scripts (see `docs/INFRASTRUCTURE.md` and `docs/DEV_ENVIRONMENT.md`) to run the latest `dev` branch on the server for manual testing

### Local Docker dev (fallback only)

Local Docker dev via `scripts\dev\dev-local.ps1` is still available but is no longer the primary path. It is useful when you cannot reach the dev server or need to debug something completely offline.

```powershell
# 1. Clone
git clone https://github.com/AndyRKeys/MyPortfolioSite.git
cd MyPortfolioSite

# 2. Copy env
cp .env.example .env

# 3. Start all services (Node backend, PostgreSQL, Nginx)
. scripts\dev\dev-local.ps1 up

# 4. Open in browser
# http://localhost
```

Services start in ~30s. PostgreSQL schema auto-initializes on first run. Backend source is volume-mounted so file changes are reflected without rebuilding.

To log in the first time, open `http://localhost/login/` and request a magic link for the `ADMIN_EMAIL` in `.env` (email must be configured). That creates the admin account; then add a passkey from the admin dashboard. The old `/setup/` page is retired (#282).

### dev-local.ps1 Reference (fall-back only)

```powershell
. scripts\dev\dev-local.ps1 up             # Build & start all containers
. scripts\dev\dev-local.ps1 down           # Stop containers (DB volume preserved)
. scripts\dev\dev-local.ps1 reset          # Full teardown + rebuild — wipes local DB
. scripts\dev\dev-local.ps1 logs           # Tail backend container logs
. scripts\dev\dev-local.ps1 db             # Open a psql shell into the dev DB
. scripts\dev\dev-local.ps1 test           # Run automated test suite in container
. scripts\dev\dev-local.ps1 test:coverage  # Run tests with coverage report
```

**Troubleshooting:**

- **Port already in use**: Change `PORT`, `DB_PORT`, in `.env`, or the Nginx port in `docker-compose.local.yml`
- **Backend can't connect to DB**: Wait for PostgreSQL to be healthy — `docker compose -f docker-compose.local.yml logs postgres`
- **Schema not initialized**: `docker compose -f docker-compose.local.yml exec postgres psql -U postgres -d portfolio_dev -f /docker-entrypoint-initdb.d/01-schema.sql`
- **SMTP errors**: Leave `SMTP_*` vars blank if not testing email; the contact handler will return 500 in dev but validation tests will still pass

### Setup (Manual without Docker)

```bash
# 1. Clone
git clone https://github.com/AndyRKeys/MyPortfolioSite.git
cd MyPortfolioSite

# 2. Install backend dependencies
cd backend && npm install

# 3. Create the database and run schema
createdb <your-db-name>
psql -d <your-db-name> -f db/schema.sql

# 4. Configure environment
cp .env.example .env
# Edit .env — fill in DB credentials, JWT_SECRET, SMTP settings etc.

# 5. Start the backend
npm run dev
```

Serve the frontend with VS Code Live Server and open **<http://localhost:3000>** (not 127.0.0.1 — WebAuthn requires `localhost` or HTTPS).

---

## Testing

The **source of truth for tests is the dev server**, not your local machine.

- Every deploy runs the Vitest suite, browser checks and regression tests inside the deployed stack, and rolls back on failure. See **[docs/TESTING.md](./docs/TESTING.md)**.
- GitHub Actions does **not** run the Vitest suite: `.github/workflows/ci.yml` is disabled (manual trigger only). CodeQL, deploy-script tests and vendor checks do run there.
- Local Docker test commands via `dev-local.ps1 test` are now considered fallback only and may not match the exact dev-server configuration.

For per-PR smoke tests, run the relevant script from Windows against the dev server:

```powershell
.\scripts\tests\Test-PR581.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure
```

See **[docs/TESTING.md](./docs/TESTING.md)** for the full guide.

---

## Branching Strategy

```text
main  ←── release/YYYY-MM-DD ←── dev ←── feature/issue-N-description
                                     ←── fix/issue-N-description
main  ←── hotfix/issue-N-description (emergency fixes only)
```

| Branch | Purpose |
|--------|---------|
| `main` | Production — always deployable, mirrors what's live |
| `release/YYYY-MM-DD` | Release staging — branched from `dev`, PR'd to `main` |
| `dev` | Integration branch — features and fixes merge here first |
| `feature/issue-N-*` | Feature per GitHub Issue |
| `fix/issue-N-*` | Bug fix per GitHub Issue |
| `hotfix/issue-N-*` | Emergency production fix — branched from `main` |

### Workflow

```bash
# Start a new feature
git checkout dev
git pull origin dev
git checkout -b feature/issue-N-short-description

# Work and commit
git add <files>
git commit -m "Description of change"

# When ready — push and open a PR to dev
git push -u origin feature/issue-N-short-description
gh pr create --base dev --title "..." --body "Refs #N"   # never Closes: only release PRs close issues

# After testing on dev — cut a release branch and PR it to main to deploy.
# release/* takes one push, so commit the release notes and changelog first.
git checkout -b release/YYYY-MM-DD origin/dev
git commit -am "docs: release notes for YYYY-MM-DD"
git push -u origin release/YYYY-MM-DD
gh pr create --base main --head release/YYYY-MM-DD --title "Release: ..."
```

### Commit style

```text
Short imperative summary (50 chars max)

Optional explanation if the why isn't obvious.

Co-Authored-By: <actual model name> <noreply@anthropic.com>
```

---

## Deployment

### Deploy latest changes (from Windows)

```powershell
.\scripts\deploy\prod-deploy.ps1
```

This SSHs into the server (`ak-home-server`), runs `switch-branch.sh main` to update the working tree, then runs `deploy.sh --env prod`, which:

1. Validates `.env` and checks prerequisites
2. Builds and restarts containers via `docker compose up -d --build` (unified `docker-compose.yml`, project `portfolio_prod`), then starts or recreates the host's Ollama container if it is down (`ensure_ollama`, warning only, #651)
3. Runs health checks and rolls back automatically on failure
4. Runs regression smoke tests and reports the outcome

### What needs a restart?

The whole stack is containerised, so a deploy rebuilds and recreates the affected containers. There is no separate process manager to restart.

| Change type | Action needed |
|-------------|--------------|
| HTML / CSS / JS (frontend) | None beyond the deploy — Nginx serves files directly |
| Backend `.js` files | Auto: image rebuild + `docker compose up -d --build` recreates the backend container |
| `package.json` / new deps | Auto: image rebuild reinstalls deps, container recreated |
| `backend/db/schema.sql` | Auto: re-applied by each deploy (uses `IF NOT EXISTS`) |
| `backend/db/migrations/*.sql` | Auto: new files are applied when the backend boots |
| `scripts/config/nginx-*.conf.template` | Auto: rendered + validated with `nginx -t` before the Nginx container reloads |
| `.env` | Edit on server manually, then re-run the deploy (Compose reloads env on recreate) |
| `resources/vendor/` (self-hosted frontend libraries) | None at deploy. Dependabot proposes bumps weekly and `vendor-sync.yml` fills in the files; see `docs/DEPENDENCIES.md` → Frontend vendored libraries |

### Useful server commands

> Both dev and prod use the unified `docker-compose.yml`. SSH into the server first, then run from the repo directory (`~/MyPortfolioSite` for prod, `~/MyPortfolioSite-dev` for dev). The project is namespaced via `COMPOSE_PROJECT_NAME` in `.env` (`portfolio_prod` / `portfolio_dev`).

```bash
# Check backend logs
docker compose logs --tail=50 backend

# Check container status
docker compose ps

# Restart the backend container
docker compose restart backend

# Check Nginx (containerised — via Compose, not systemd)
docker compose logs --tail=50 nginx

# Renew SSL cert (also auto-renews via systemd timer; briefly stops prod Nginx)
sudo certbot renew
```

---

## Scripts

```text
scripts/
├── dev/
│   ├── dev-local.ps1           Windows wrapper for all local dev commands
│   ├── dev-local.sh            Bash equivalent (Linux/Mac/WSL)
│   └── seed-dev-data.sh        Seed sample posts, travel, Workspace items and trips via backend/scripts/seed-dev.js (Seed-DevData.ps1 on Windows; also the dev Deploy page, #616)
├── deploy/
│   ├── deploy.sh               Unified deploy script — env-aware via --env dev|prod
│   ├── deploy-lib.sh           Shared helpers; loads the deploy-lib-*.sh sub-libraries
│   ├── switch-branch.sh        Updates repo to a branch before deploy runs
│   ├── git-ownership-lib.sh    Stops with the chown fix if .git has files owned by another user
│   ├── dev-deploy.ps1          Trigger dev deploy from Windows via SSH
│   ├── prod-deploy.ps1         Trigger prod deploy from Windows via SSH
│   ├── deploy-daemon.sh        Host service that runs deploys queued by the admin panel (switches branch first)
│   ├── install-deploy-daemon.sh  Installs the daemon to ~/.local/lib/deploy-daemon (systemd runs that copy)
│   ├── check-server-ready.sh   Read-only prerequisite check for a new server
│   └── server-setup.sh         First-time Ubuntu Server provisioning
├── config/                     Nginx templates, security headers, systemd unit, Ollama container settings (ollama.sh, #651)
├── backup/
│   ├── db-backup.sh            Daily database and uploads backup (cron)
│   ├── db-restore.sh           Restore a database dump
│   └── offsite-sync.sh         Offsite copy via rclone (not configured)
├── infra/                      Certbot hooks, DDNS setup, dev Let's Encrypt cert, network diagnostics
├── setup/                      Dev certs, systemd autostart, Claude Code session at boot (install-claude-session.sh, #641) and the AI Lab daemon (ai-lab-daemon.sh, #642), nuclear-rebuild.sh
├── ops/
│   ├── server-update.ps1       Install OS updates over SSH, then check containers came back
│   ├── container-check.sh      Post-update check: always/unless-stopped containers running, NVIDIA reboot needed? (#651)
│   ├── claude-session.ps1      Attach to the server's Claude Code tmux session, starting it if needed (#641)
│   ├── generate-service-token.js  Scoped deploy-webhook service tokens (docs/SECURITY.md → Service tokens)
│   ├── migration-*.sh          Capture, back up and restore for a host migration
│   ├── rotate-log.sh           Size-based log rotation helper (>5 MB, keep 5) — #559
│   └── rotate-ops-logs.sh      Daily cron rotating update/container-check/backup logs (--install-cron)
├── tools/                      Photo geotag extraction (see its README)
├── vendor/                     Syncs self-hosted frontend libraries
├── tests/
│   ├── test-regression.sh      Post-deploy HTTP smoke suite (scoped test-runner token from backend/scripts/mint-test-token.js, #615)
│   ├── test-regression-token.sh  How the regression run mints and uses its token (CI)
│   ├── test-deploy-rollback.sh Deploy rollback unit tests (CI)
│   ├── test-ollama-container-safety.sh  Rollback prune stays in the project; ensure_ollama; container-check.sh (CI)
│   ├── test-log-rotate.sh      rotate-log.sh unit tests (CI)
│   ├── test-backup.sh          Backup and offsite sync unit tests (CI)
│   ├── test-restore.sh         Database restore tests on real PostgreSQL (CI)
│   ├── test-prune-client-errors.sh  Client error clean-up tests on real PostgreSQL (CI)
│   ├── test-deploy-messages.sh Deploy steps warn only when something is wrong (CI)
│   ├── test-deploy-report-email.sh  Deploy report email after every deploy: stdin not argv, once per verdict, switch (CI, #689)
│   ├── test-nginx-versions.sh  Pages link to versioned styles and scripts; manifest type and sw.js version (CI)
│   ├── test-claude-session.sh  Claude Code session launcher and installer (CI)
│   ├── test-ai-lab-daemon.sh   AI Lab host daemon (CI)
│   ├── test-workspace-db.sh    Workspace tables and API on real PostgreSQL (CI)
│   ├── test-workspace-format.mjs  Workspace page text and grouping (CI)
│   ├── test-trips-format.mjs   Trip page text, local times and timeline grouping (CI, #731)
│   ├── test-trips-plan.mjs     Trip page plan rules: lead card, gaps, At a glance, the list's hero (CI, #759)
│   ├── test-push-client.mjs    Settings push helpers: resync, endpoint hash, lead time units (CI, #549, #731)
│   ├── test-sw-rules.mjs       What the service worker may cache (CI, #549)
│   ├── test-pwa-pages.mjs      Manifest and install tags on every page (CI, #549)
│   ├── test-sw-tombstone.mjs   Tombstone worker for a rollback past #549 (CI)
│   ├── lib-postgres.sh         Throwaway PostgreSQL server shared by the tests that need one
│   ├── lib-common.sh           pass/fail counters and the Passed/Failed summary line every shell test sources (#648)
│   └── Test-PR<N>.ps1          Per-PR smoke tests, run from Windows
└── archive/                    Retired scripts, kept for reference only
```

---

## Environment Variables (`.env`)

With Docker, `.env` lives in the repo root: copy `.env.example` (local or prod) or `.env.dev-server.example` (dev server), which list every variable. `backend/.env.example` is only for running without Docker. **Never commit `.env`.** The main ones:

| Variable | Description |
|----------|-------------|
| `PORT` | Backend port |
| `DB_HOST` / `DB_PORT` / `DB_NAME` / `DB_USER` / `DB_PASSWORD` | PostgreSQL connection |
| `JWT_SECRET` | Long random secret for signing tokens |
| `JWT_EXPIRY` | Token lifetime (default `1h`) |
| `WEBAUTHN_RP_ID` | Domain for WebAuthn (e.g. `andykeys.me` or `localhost`) |
| `WEBAUTHN_ORIGIN` | Full origin (e.g. `https://andykeys.me` or `http://localhost:3000`) |
| `FRONTEND_URL` | CORS allowed origin |
| `SITE_HOST` | Public hostname for this environment (e.g. `andykeys.me`) |
| `OUTLOOK_CLIENT_ID` / `OUTLOOK_CLIENT_SECRET` / `OUTLOOK_REFRESH_TOKEN` / `OUTLOOK_EMAIL` | Email sending via Outlook (preferred); the refresh token also needs `Mail.Read` for the Trips mail check (#731, RUNBOOK §16) |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` | SMTP fallback, used only if `OUTLOOK_*` is unset |
| `ADMIN_EMAIL` | Address magic links are sent to |
| `TRIPS_ALLOWED_SENDERS` | Optional, comma-separated: other addresses (besides `ADMIN_EMAIL`) whose forwarded booking emails may become Trips drafts. Set on dev and prod (#731) |
| `TRIPS_MAIL_FOLDER` | Optional: the Outlook folder inside Inbox the Trips mail check reads (default `Trips`) |

---

## Outstanding Issues

Feature backlog is tracked in [GitHub Issues](https://github.com/AndyRKeys/MyPortfolioSite/issues).

---

## Documentation

| Document | Purpose |
|----------|---------|
| **README.md** | Architecture, tech stack, local dev setup |
| **[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)** | Deeper architecture, flows, and component boundaries |
| **[docs/AI.md](./docs/AI.md)** | Pair programming instructions, scope discipline, commit conventions |
| **[docs/STYLE_GUIDE.md](./docs/STYLE_GUIDE.md)** | Naming conventions, code patterns, button variants |
| **[docs/TESTING.md](./docs/TESTING.md)** | Test suite structure, how to run tests, smoke test examples |
| **[docs/DATABASE.md](./docs/DATABASE.md)** | PostgreSQL schema reference, tables, columns, constraints |
| **[docs/SECURITY.md](./docs/SECURITY.md)** | Auth model, JWT, WebAuthn, protected routes, threat model |
| **[docs/UNTRACKED_FILES.md](./docs/UNTRACKED_FILES.md)** | Files not in git but required (`.env`, certs, uploads) |
| **[docs/INFRASTRUCTURE.md](./docs/INFRASTRUCTURE.md)** | Host-level infra, both environments, backups, Dropbear unlock |
| **[docs/DEV_ENVIRONMENT.md](./docs/DEV_ENVIRONMENT.md)** | Dev server Docker stack, dev `.env`, dev deploy scripts |
| **[docs/PROD_ENVIRONMENT.md](./docs/PROD_ENVIRONMENT.md)** | Prod Docker stack, prod `.env`, prod deploy scripts |
| **[docs/RUNBOOK.md](./docs/RUNBOOK.md)** | Copy-paste operations and troubleshooting |
| **[docs/BACKUP.md](./docs/BACKUP.md)** | Backups, what they miss, and how to restore |
| **[ROADMAP.md](./docs/ROADMAP.md)** | Current priorities, known issues, future work |

---

## AI Onboarding Prompt

Copy and paste the prompt below at the start of any new AI pair programming session. It instructs the agent to read all project documentation and familiarise itself with the codebase before doing any work.

```text
You are pair programming with me on my personal portfolio site. Before we start
any work, please familiarise yourself with the project by reading the following
documents in order — do not skip any:

1. README.md                   — architecture, local dev setup, branching strategy,
                                 deploy process, and scripts reference
2. docs/AI.md                  — your working instructions: scope discipline, workflow,
                                 commit conventions, documentation hygiene rules,
                                 branching guardrails, and code style rules
3. docs/STYLE_GUIDE.md         — naming conventions, alignment, JS/CSS/HTML patterns
4. docs/TESTING.md             — test suite structure, how to run tests, PR smoke
                                 test template, and what is/isn't tested
5. docs/DATABASE.md            — full database schema reference (tables, columns, constraints)
6. docs/SECURITY.md            — auth model, JWT, protected routes, and threat model
7. docs/UNTRACKED_FILES.md     — files not in git but critical (.env, certs, uploads,
                                 how they're created, how to restore)
8. docs/DEPENDENCIES.md        — rules for adding, updating, and removing dependencies
9. docs/TERMINOLOGY.md         — canonical names (host, environments, services, branches)
10. backend/db/schema.sql      — raw schema SQL

Then do a quick orientation of the repo structure:
- List the top-level folders and describe the purpose of each
- Skim backend/app.js and backend/routes/ to understand the API surface
- Note any open GitHub Issues that are relevant to the work we're about to do

Once you have read all of the above and completed the orientation, confirm with
a short summary covering:
- The tech stack and how the pieces fit together
- The branching model and where new work should be branched from
- The test approach and how to run the suite
- Any documentation hygiene rules I should know you have internalised
- Any open issues or anything that looks incomplete or worth flagging

Do not write any code or propose any changes until I give you a task.
```
