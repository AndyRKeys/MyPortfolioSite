# Dev Environment

Sets up and operates the `dev` branch as a second environment on the Ubuntu Server, accessible LAN-only at `https://<SITE_HOST>:3001` (`https://dev.andykeys.me:3001`) with a self-signed certificate.

The deploy script handles cloning, `.env` creation, building, and health-checking automatically. You only need to do three things manually before the first run.

Docker on the dev server is expected to be installed via the official Docker CE apt packages (not via snap).

---

## Step 1 — Find your LAN IP and choose a hostname

SSH into the server and run:

```bash
ip -4 addr show | grep inet | grep -v 127.0.0.1
```

Note the address — it will look like `192.168.x.x`. You need it in step 3.

You also need a hostname (`SITE_HOST`, e.g. `dev.andykeys.me`) that resolves to that address on every device you test from, through DNS or a hosts file entry. An IP address alone will not work, because WebAuthn rejects it.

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

> **Sample data:** add `-Seed $true` (or `--seed` on the server) to fill dev with sample posts, travel memories and Workspace tasks once every deploy check has passed. Anything whose title is already there is skipped, so it's safe on every deploy. If seeding fails, the deploy stays in place and the summary shows `[deploy:seed] status=failed` with the reasons. `deploy.sh` refuses `--seed` on prod. To seed without deploying, run `.\scripts\dev\Seed-DevData.ps1`.

> **Do not use `sudo`** with `deploy.sh`. Running as root sets `$HOME=/root`, causing the script to clone a fresh repo into `/root/` and read a template `.env` with placeholder values instead of your configured one. The script calls `try_root` internally for any commands that need elevation (UFW, certs). The script will exit immediately with a clear error if invoked as root.

### What happens on the first run

The script checks for a `.env` file. If one doesn't exist it copies `.env.dev-server.example` into place and stops with instructions:

```text
[WARN]  .env created but not yet configured.
[WARN]  Edit <path to .env> and set all required values before re-running.
```

Edit `~/MyPortfolioSite-dev/.env` and set:

| Variable | Value |
|----------|-------|
| `LAN_IP` | Your server LAN IP |
| `SITE_HOST` | Hostname from step 1, e.g. `dev.andykeys.me` |
| `DB_PASSWORD` | Strong random password |
| `JWT_SECRET` | Random string, min 32 chars |
| `WEBAUTHN_RP_ID` | Same as `SITE_HOST` |
| `WEBAUTHN_ORIGIN` | `https://<SITE_HOST>:3001` |
| `FRONTEND_URL` | `https://<SITE_HOST>:3001` |
| `ADMIN_EMAIL` | The only address that can log in |

Then re-run the deploy script. Everything else in the file can stay as defaulted.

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

- Confirm `WEBAUTHN_RP_ID` in `.env` is the same hostname as `SITE_HOST` (not an IP, no `https://`, no port)
- Confirm `WEBAUTHN_ORIGIN` is exactly `https://<SITE_HOST>:3001`
- Open the site by hostname, not by IP
- Passkeys registered on prod will not work on dev (different origin — expected)

**`.env` validation errors on deploy**

The deploy script checks all required vars on every run and tells you exactly which are missing or still set to placeholder values. Fix them in `~/MyPortfolioSite-dev/.env` and re-run.
