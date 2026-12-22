# Untracked Files & Directories

This document lists files and directories that are **not tracked in git** but are **essential for the application to work**. These are production/environment-specific and must be created manually or via deployment scripts.

## Critical Files (Must Exist)

### `.env` — Environment Configuration

**Location:** the repo root — `~/MyPortfolioSite/.env` (prod), `~/MyPortfolioSite-dev/.env` (dev server), or your local checkout

**Purpose:** Secrets, credentials, and environment-specific settings that must never be committed.

**How it's created:**

- The deploy script copies the template if `.env` is missing, then stops so you can fill it in
- Templates: `.env.dev-server.example` (dev server), `.env.example` (prod and local)
- Then edit with real values (hostname, passwords, API keys, etc.)

**What goes in it** (dev server example; the template lists every variable):

```bash
# Network & WebAuthn
LAN_IP=192.168.x.x
SITE_HOST=dev.andykeys.me          # must be a hostname; WebAuthn rejects IPs
WEBAUTHN_RP_ID=dev.andykeys.me     # same as SITE_HOST
WEBAUTHN_ORIGIN=https://dev.andykeys.me:3001
FRONTEND_URL=https://dev.andykeys.me:3001

# Secrets (never commit these!)
DB_PASSWORD=your_secure_password_here
JWT_SECRET=long_random_string_min_32_chars

# Login and email
ADMIN_EMAIL=you@example.com        # required; only address that can log in
OUTLOOK_CLIENT_ID=...              # Outlook is the preferred transport
OUTLOOK_CLIENT_SECRET=...
OUTLOOK_REFRESH_TOKEN=...
OUTLOOK_EMAIL=...
```

**How Docker uses it:**

- Docker Compose reads `.env` automatically from the working directory
- Variables are injected into container environments
- Nginx templates use `${VARIABLE}` syntax (envsubst substitution)

### `scripts/config/certs/` — SSL Certificates (Dev Only)

**Location:** `scripts/config/certs/`

**Files:**

- `dev-server.crt` — Dev HTTPS certificate: Let's Encrypt once `scripts/infra/dev-cert.sh setup` has run (#626), otherwise self-signed
- `dev-server.key` — Its private key
- `dev-server.crt.prev`, `dev-server.key.prev` — The pair before the last Let's Encrypt install, for rollback

**How they're created:**

- Let's Encrypt: `bash scripts/infra/dev-cert.sh setup`, then renewed by its daily cron job (see [DEV_ENVIRONMENT.md](DEV_ENVIRONMENT.md) Step 4)
- Self-signed fallback, automatically by deployment: `bash scripts/setup/generate-dev-certs.sh $LAN_IP $SITE_HOST`. This keeps a Let's Encrypt certificate for the host.
- Or manually: `bash scripts/setup/generate-dev-certs.sh 192.168.x.x dev.andykeys.me`

### `~/dev-certs/` — Dev Let's Encrypt state (server, outside the repo)

- `config/acme-dns.json` — acme-dns credentials (mode 600). They can only set the `_acme-challenge.dev.andykeys.me` record. If lost, re-run `dev-cert.sh setup`; it registers again and prints a new CNAME to put in Namecheap.
- `config/` (certbot's account, `live/`, `archive/`, `renewal/`), `work/`, `logs/letsencrypt.log`
- Not backed up: a lost copy is re-created by `setup`, at the cost of one CNAME update.

**Why it's untracked:**

- Private key should never be committed
- Certificate is specific to server IP/hostname
- Regenerated when `LAN_IP` or `SITE_HOST` changes

### Uploaded files

**Location:** on the server, the Docker volumes `portfolio_prod_uploads_data` and `portfolio_dev_uploads_data`, mounted at `/app/uploads` in the backend. The `uploads/` folder in the repo is used only by local Docker dev; on the server it stays empty.

**Purpose:** Stores user uploads (PDFs, images, videos) from the admin console.

**How it's managed:**

- Docker creates the volume on first start, and it survives rebuilds and `docker compose down`
- `docker compose down -v` **deletes** it
- Covered by the nightly backup (since release 2026-12-21, #592) — see [BACKUP.md](./BACKUP.md). Dev uploads are not backed up
- Never committed (`.gitignore`)

**Why it's untracked:**

- Contains user data
- Can be large
- Server-specific

## Important Directories That Persist

### `scripts/config/certs/` — Certificate Metadata

Stores:

- `dev-server.crt` — SSL certificate
- `dev-server.key` — SSL key
- (Previously) `dev-server.lan_ip` — IP used when cert was generated (deprecated, now checks cert CN/SAN)

### Volumes (Docker Data)

**Not directly in repo, but critical:**

- `portfolio_prod_postgres_data`, `portfolio_dev_postgres_data` — Database files
- `portfolio_prod_uploads_data`, `portfolio_dev_uploads_data` — Uploaded files
- Names come from `COMPOSE_PROJECT_NAME`, or `POSTGRES_VOLUME_NAME` / `UPLOADS_VOLUME_NAME` if set in `.env`
- Database is initialized from `backend/db/schema.sql` (tracked in repo)

## Deployment Script Checklist

The deployment script (`scripts/deploy/deploy.sh --env dev`) automatically:

1. ✅ Clones repo (if needed)
2. ✅ Creates `.env` from template if missing
3. ✅ Validates `.env` (required variables, no placeholders)
4. ✅ Generates certificates if needed (skips if `LAN_IP` and `SITE_HOST` are unchanged)
5. ✅ Starts containers with Docker Compose
6. ✅ Applies `backend/db/schema.sql`

**What the script does NOT do** (requires manual setup):

- UFW firewall rules (optional, prompted after deploy)
- Systemd autostart service (optional, prompted after deploy)
- Email configuration (set in `.env`, tested in admin console)

## Restoring After Disaster

### Rebuild everything from scratch

```bash
# On the server. Keep .env: it is not in git
cp ~/MyPortfolioSite-dev/.env ~/dev.env.saved
mv ~/MyPortfolioSite-dev ~/MyPortfolioSite-dev.old

git clone -b dev https://github.com/AndyRKeys/MyPortfolioSite.git ~/MyPortfolioSite-dev
cp ~/dev.env.saved ~/MyPortfolioSite-dev/.env
bash ~/MyPortfolioSite-dev/scripts/deploy/deploy.sh --env dev dev
```

The deploy regenerates certificates and starts the containers. The database and uploads are in Docker volumes, so they are kept. Once the site works, delete `~/MyPortfolioSite-dev.old` and `~/dev.env.saved`. For a full rebuild after losing the host, see [BACKUP.md](./BACKUP.md).

### Containers removed, data still there

```bash
# The database and uploads are in Docker volumes, so recreating containers keeps them
docker compose -f ~/MyPortfolioSite-dev/docker-compose.yml up -d
```

### Recover uploads only

Restore from a nightly `~/backups/prod/uploads-*.tar.gz` made after release 2026-12-21, or from a manual archive. Earlier nightly archives are empty. Follow **Restore uploads** in [BACKUP.md](./BACKUP.md). Recreating the `uploads/` folder in the repo restores nothing.

## Local Development Checklist

When cloning locally for testing:

```bash
git clone https://github.com/AndyRKeys/MyPortfolioSite.git
cd MyPortfolioSite

# Create .env for local testing
cp .env.example .env
# Edit .env with local values

# Start dev environment
docker compose -f docker-compose.local.yml up -d --build

# Or use PowerShell helper
. scripts/dev/dev-local.ps1 up
```

## Security Notes

**Never commit:**

- `.env` (secrets, passwords, API keys)
- `scripts/config/certs/dev-server.key` (private key)
- Anything in `uploads/` (user data)

**Always use .gitignore:**
These are in `.gitignore`:

```text
.env
scripts/config/certs/
uploads/*
!uploads/.gitkeep
node_modules/
.DS_Store
.env.bak-*          # deploy script .env backups
backend/coverage/   # vitest coverage output
```

Verify with: `git check-ignore .env`

**Note on `BACKUP_DIR=~/backups/dev` in `.env`:** The deploy script reads `.env` verbatim (not via `source`), so `~` is expanded to `$HOME` by deploy-lib.sh itself. If a `~/` directory ever appears inside the repo root, it means a deploy ran before this expansion fix was in place — move any backups to `$HOME/backups/dev/` and delete the directory.

## Reference: How Variables Flow

```text
.env file (secrets)
    ↓
docker-compose.yml reads .env automatically
    ↓
Passes ${VAR} to container environments
    ↓
Nginx template uses envsubst to substitute ${DOMAIN}, ${APP_PORT}, etc.
    ↓
Rendered config served by nginx
    ↓
Backend app reads env vars directly (process.env.JWT_SECRET, etc.)
```

Example: WEBAUTHN_ORIGIN flow:

```text
.env: WEBAUTHN_ORIGIN=https://dev.andykeys.me:3001
  ↓
docker-compose.yml backend environment: WEBAUTHN_ORIGIN: ${WEBAUTHN_ORIGIN}
  ↓
backend/routes/auth.js reads process.env.WEBAUTHN_ORIGIN
  ↓
Used in WebAuthn validation
```
