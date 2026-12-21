# Dev Environment

Sets up and operates the `dev` branch as a second environment on the Ubuntu Server, accessible LAN-only at `http://<LAN_IP>:3001`.

The deploy script handles cloning, `.env` creation, building, and health-checking automatically. You only need to do three things manually before the first run.

Docker on the dev server is expected to be installed via the official Docker CE apt packages (not via snap). See `DOCKER_MIGRATION.md` if you are migrating from snap-based Docker.

---

## Step 1 — Find your LAN IP

SSH into the server and run:

```bash
ip -4 addr show | grep inet | grep -v 127.0.0.1
```

Note the address — it will look like `192.168.x.x`. You need it in step 3.

---

## Step 2 — Open port 3001 to LAN only

```bash
sudo ufw allow from 192.168.0.0/16 to any port 3001 comment 'Dev site LAN-only'
sudo ufw status | grep 3001
```

If your home network uses a `10.x.x.x` subnet, adjust the range accordingly.

---

## Step 3 — Run the deploy script

**From Windows (recommended):**

```powershell
.\scripts\deploy\dev-deploy.ps1
```

**From the server directly:**

```bash
bash ~/MyPortfolioSite-dev/scripts/deploy/switch-branch.sh dev ~/MyPortfolioSite-dev
bash ~/MyPortfolioSite-dev/scripts/deploy/deploy.sh --env dev
```

> **Fail-loud guarantee (#542):** `dev-deploy.ps1` now aborts before `deploy.sh` runs if `switch-branch.sh` fails (e.g. an unrecognised branch name) — it no longer silently deploys whatever was already checked out. `switch-branch.sh`'s own output is appended to `~/logs/dev-deploy.log` alongside the rest of the deploy report, so a failed branch switch is visible in the same log file. `deploy.sh` also independently verifies it's on the requested branch before doing any build/test work, as a second line of defense.

> **Do not use `sudo`** with `deploy.sh`. Running as root sets `$HOME=/root`, causing the script to clone a fresh repo into `/root/` and read a template `.env` with placeholder values instead of your configured one. The script calls `try_root` internally for any commands that need elevation (UFW, certs). The script will exit immediately with a clear error if invoked as root.

### What happens on the first run

The script checks for a `.env` file. If one doesn't exist it copies `.env.dev-server.example` into place and stops with instructions:

```text
[WARN]  .env created but not yet configured.
[WARN]  Edit ~/MyPortfolioSite-dev/.env and set these values:
[WARN]    LAN_IP           — your server LAN IP (ip -4 addr show)
[WARN]    DB_PASSWORD      — strong random password
[WARN]    JWT_SECRET       — random string, min 32 chars (openssl rand -base64 32)
[WARN]    WEBAUTHN_RP_ID   — same as LAN_IP (bare IP, no protocol/port)
[WARN]    WEBAUTHN_ORIGIN  — http://<LAN_IP>:3001
[WARN]    FRONTEND_URL     — http://<LAN_IP>:3001
```

Edit `~/MyPortfolioSite-dev/.env`, fill in the values above, then re-run the deploy script. Everything else in the file can stay as defaulted.

Generate secrets with:

```bash
openssl rand -base64 32
```

### What happens on the second run (and all future runs)

The script validates `.env`, builds the containers, and polls the health endpoint. On success:

```text
╔══════════════════════════════════════════╗
║           Dev deploy complete ✓          ║
╚══════════════════════════════════════════╝
```

---

## Future deploys

Whenever you want to pull the latest `dev` branch to the server, run the same command:

```powershell
# From Windows
.\scripts\deploy\dev-deploy.ps1
```

```bash
# From the server
bash ~/MyPortfolioSite-dev/scripts/deploy/switch-branch.sh dev ~/MyPortfolioSite-dev
bash ~/MyPortfolioSite-dev/scripts/deploy/deploy.sh --env dev
```

Logs are written to `~/logs/dev-deploy.log` on the server.

---

## Useful commands

```bash
# Check container status
docker compose -f ~/MyPortfolioSite-dev/docker-compose.yml -p portfolio_dev ps

# View backend logs
docker compose -f ~/MyPortfolioSite-dev/docker-compose.yml -p portfolio_dev logs -f backend

# Stop dev environment (frees resources when not needed)
docker compose -f ~/MyPortfolioSite-dev/docker-compose.yml -p portfolio_dev down

# Restart backend only
docker compose -f ~/MyPortfolioSite-dev/docker-compose.yml -p portfolio_dev restart backend
```

---

## Troubleshooting

**Health check fails after deploy**

The deploy script automatically dumps container logs on failure. To investigate manually:

```bash
docker compose -f ~/MyPortfolioSite-dev/docker-compose.yml -p portfolio_dev logs --tail=50 backend
docker compose -f ~/MyPortfolioSite-dev/docker-compose.yml -p portfolio_dev logs --tail=20 postgres
```

**JS/CSS files fail to load after a cert change or browser restart (Firefox)**

Firefox applies self-signed cert exceptions per-origin but does not automatically extend them to sub-resource loads (JS, CSS). Symptom: the HTML page loads but scripts fail with "Loading failed for the module".

Fix: navigate directly to `https://dev.andykeys.me:3001/resources/js/nav.js` in a new tab, accept the cert warning, then reload the page. You may need to repeat this after each browser restart.

Permanent fix: import the cert into Firefox's certificate store — Preferences → Privacy & Security → Certificates → View Certificates → Import → select `scripts/config/certs/dev-server.crt`.

**Port 3001 not reachable from other LAN devices**

```bash
sudo ufw status        # confirm the allow rule is present
sudo lsof -i :3001     # confirm nginx is listening
```

**WebAuthn / passkey errors on the dev site**

- Confirm `WEBAUTHN_RP_ID` in `.env` is the bare IP (no `http://`, no port)
- Confirm `WEBAUTHN_ORIGIN` is exactly `http://<LAN_IP>:3001`
- Passkeys registered on prod will not work on dev (different origin — expected)

**`.env` validation errors on deploy**

The deploy script checks all required vars on every run and tells you exactly which are missing or still set to placeholder values. Fix them in `~/MyPortfolioSite-dev/.env` and re-run.
