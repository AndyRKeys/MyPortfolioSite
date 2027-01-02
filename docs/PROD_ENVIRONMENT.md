# Production Environment

_Last updated: 2026-12-21 — checked against the live server_

Production-specific configuration for MyPortfolioSite on Ubuntu Server. This document focuses on the **production Docker stack**, env vars, deploy entry points, and prod-only troubleshooting.

Host-level details (hardware/OS, disk encryption, backups, generic troubleshooting) are documented in `INFRASTRUCTURE.md`.

---

## Prod services and compose file

All production services run as Docker containers managed by `docker-compose.yml` in `~/MyPortfolioSite`:

```bash
cd ~/MyPortfolioSite
docker compose -f docker-compose.yml <command>
```

**Docker:** 29.10.2 | **Docker Compose:** v5.8.1 (2026-12-21)

| Service | Image | Port (host) | Purpose |
|---------|-------|-------------|---------|
| **nginx** | nginx:alpine | 80, 443 → host | Reverse proxy + static file serving; terminates SSL |
| **backend** | portfolio_prod-backend (built from `node:26-bookworm-slim`, Node 26 LTS since #640) | 8080 (internal only) | Express API; handles `/api/*` routes |
| **postgres** | postgres:16-alpine | 5432 (internal only) | PostgreSQL database; data in named volume |

**SSL:** Let's Encrypt certs managed by certbot on the host; `/etc/letsencrypt` is bind-mounted into the nginx container read-only.

**Dev-hostname redirect (#358):** the prod nginx template includes an extra
`server` block for `dev.<domain>` on port 443 that issues a `301` to
`https://dev.<domain>:3001`. The dev server only listens on `3001`; visiting
the dev hostname without the port otherwise lands on prod nginx and silently
runs prod code, which has repeatedly caused confusing test results. The block
reuses the prod cert, so browsers show a one-time hostname-mismatch warning
before the redirect fires. This block lives **only** in
`nginx-portfolio.conf.template` — adding it to the dev/local templates (which
already serve the dev hostname on `3001`) would create a redirect loop.

---

## Prod env vars and key files

| Item | Location | Notes |
|------|----------|-------|
| Prod env vars | `~/MyPortfolioSite/.env` | All production configuration (DB creds, JWT secret, SMTP, domain, backups, etc.) |
| Env template | `~/MyPortfolioSite/.env.example` | Template used by `server-setup.sh` and docs as a starting point |
| Compose file | `~/MyPortfolioSite/docker-compose.yml` | Orchestrates nginx, backend, postgres |
| Nginx config template | `~/MyPortfolioSite/scripts/config/nginx-portfolio.conf.template` | Rendered inside nginx container at startup |
| SSL certs | `/etc/letsencrypt/live/<domain>/` | Managed by certbot on host; mounted read-only into nginx |

### Critical env vars

See `.env.example` for the full reference. Important values to set correctly:

- `SITE_HOST` — hostname the site is served from; must match `DOMAIN`.
- `DOMAIN` — public domain name for the site.
- `DB_PASSWORD` — strong password for postgres.
- `JWT_SECRET` — long random value (32+ chars) for signing JWTs.
- `RCLONE_REMOTE` / `RCLONE_BUCKET` — if using offsite backups.
- `DEPLOY_REPORT_EMAIL` — the deploy report email after every deploy (#689): `all` (default) | `failures` | `off`. Keep `all` on prod: the email after a clean prod deploy is the mail delivery check. See `docs/RUNBOOK.md` → The deploy report email.

Settings that live in the database, not `.env`: a few admin Settings cards save values that win over their `.env` starting value (the nightly AI drafts switch, #605; the trips model settings `TRIPS_OLLAMA_MODEL`/`_THINK`/`_TIMEOUT_MS`/`_CTX` on **Settings → Trips email reading**, #772). Prod's database has its own values, separate from dev's; editing those `.env` values changes nothing once a value is saved on the card (use its **Reset to .env defaults**). See `docs/RUNBOOK.md` §16.

The prod deploy script validates required variables (including length and obvious placeholders) before starting containers.

---

## Deploy entry points

### From Windows

```powershell
.\scripts\deploy\prod-deploy.ps1
```

- Connects to the server via SSH.
- Switches to `main` via `switch-branch.sh`, then runs `deploy.sh --env prod`.
- After a clean deploy, refreshes the deploy daemon's installed copy in `~/.local/lib/deploy-daemon/` from `main` (`[deploy:daemon-install] status=installed restart=needed | up-to-date`). If the daemon code changed, restart it: `sudo systemctl restart deploy-daemon`. See [RUNBOOK.md §0](RUNBOOK.md#0-deploy-daemon-first-time-setup-and-management).
- After a clean deploy of `main`, also refreshes the Claude session launcher and AI Lab daemon copies in `~/.local/lib/claude-session/` (`install-claude-session.sh --refresh`; restarts `claude-lab` only if the daemon changed, never the Claude session; skipped if not installed) (#642). This also reverts copies installed from a feature branch by a dev deploy with *Install host scripts* (#652): the Deploy page's "Host scripts: installed from …" line goes back to `main`. Prod has no such option.
- Optional rollback:

  ```powershell
  .\scripts\deploy\prod-deploy.ps1 -Rollback <sha>
  ```

### From the server

```bash
bash ~/MyPortfolioSite/scripts/deploy/switch-branch.sh main ~/MyPortfolioSite
bash ~/MyPortfolioSite/scripts/deploy/deploy.sh --env prod
# or for rollback:
bash ~/MyPortfolioSite/scripts/deploy/deploy.sh --env prod --rollback <sha>
```

> **Fail-loud guarantee (#542):** `prod-deploy.ps1` now aborts before `deploy.sh` runs if `switch-branch.sh` fails, instead of silently deploying whatever was already checked out. `switch-branch.sh`'s own output is appended to `~/logs/prod-deploy.log`. `deploy.sh` also independently verifies it's on the requested branch (always `main` for prod) before doing any build/test work.

> **Do not use `sudo`** with `deploy.sh`. Running as root sets `$HOME=/root`, causing the script to clone a fresh repo into `/root/` and read a template `.env` with placeholder values instead of your configured one. The script calls `try_root` internally for any commands that need elevation (UFW, certs). The script will exit immediately with a clear error if invoked as root.

`deploy.sh --env prod` uses `deploy-lib.sh` to:

- Check prerequisites (docker, docker compose plugin, git, curl).
- Ensure the repo exists and is on `main`.
- Load and validate `.env`.
- Rebuild containers via `docker compose -f docker-compose.yml up -d --build`.
- Run backend and HTTPS health checks.
- Roll back to the previous commit if deploy or health fails.

Deploy logs are written to `~/logs/prod-deploy.log`.

**Container log age limit (#717):** the containers' Docker logs (nginx access log, backend request lines) are kept for up to 30 days, as `/privacy/` states. The nightly `rotate-ops-logs.sh` cron (03:17, from this checkout) runs `scripts/ops/log-retention.sh enforce`, which recreates the `portfolio_prod` or `portfolio_dev` containers if they reach 28 days without a deploy (about 30 seconds down). The `x-logging` size cap is unchanged. See [RUNBOOK §2](RUNBOOK.md#2-check-logs), "Server log age limit".

---

## Prod operational commands

### Service status and logs

```bash
# Status of all prod containers
docker compose -f ~/MyPortfolioSite/docker-compose.yml ps

# Start all services (with rebuild)
docker compose -f ~/MyPortfolioSite/docker-compose.yml up -d --build

# Stop all services (keeps data; never add -v, which deletes the database and uploads)
docker compose -f ~/MyPortfolioSite/docker-compose.yml down

# Restart backend only
docker compose -f ~/MyPortfolioSite/docker-compose.yml restart backend

# View logs
docker compose -f ~/MyPortfolioSite/docker-compose.yml logs -f backend
docker compose -f ~/MyPortfolioSite/docker-compose.yml logs -f nginx
docker compose -f ~/MyPortfolioSite/docker-compose.yml logs --tail=50 postgres
```

### Database access (prod)

```bash
# Open psql shell for production DB
docker compose -f ~/MyPortfolioSite/docker-compose.yml exec postgres \
  psql -U postgres portfolio_prod

# Inside psql:
\dt           -- list tables
SELECT COUNT(*) FROM posts;
\q            -- exit
```

### SSL renewal (prod nginx)

Automatic. The certbot **snap** ships `snap.certbot.renew.timer` (runs twice daily); certbot renews once the cert has ≤30 days left. The renewal config uses the `standalone` authenticator, which needs port 80 — held by the prod nginx container — so two hooks wrap every renewal:

| Hook | Command |
|------|---------|
| `/etc/letsencrypt/renewal-hooks/pre/stop-nginx.sh` | `docker stop portfolio_prod-nginx-1` |
| `/etc/letsencrypt/renewal-hooks/post/start-nginx.sh` | `docker start portfolio_prod-nginx-1` (also loads the new cert) |

Expect ~10–30 s of prod downtime per actual renewal (roughly every 60 days).

**Install / repair** certbot and the hooks (idempotent — also run by `server-setup.sh` and `migration-restore.sh`). It also checks that the certificate names both `andykeys.me` and `www.andykeys.me`, and if one is missing it reissues the certificate with both (prod is down for up to a minute while it does; see below):

```bash
bash ~/MyPortfolioSite/scripts/infra/install-certbot-hooks.sh
```

**Verify** — every prod deploy runs `check_ssl_cert_health` (days left on the served cert, both `andykeys.me` and `www.andykeys.me` on it, timer present, hooks executable) and prints `[deploy:ssl-cert]` / `[deploy:ssl-cert-names]` / `[deploy:ssl-renew-timer]` / `[deploy:ssl-renew-hook]` checkpoints. To check by hand:

```bash
# Served cert expiry
echo | openssl s_client -connect localhost:443 -servername andykeys.me 2>/dev/null | openssl x509 -noout -enddate
# Names on the served cert: expect DNS:andykeys.me, DNS:www.andykeys.me
echo | openssl s_client -connect localhost:443 -servername andykeys.me 2>/dev/null | openssl x509 -noout -ext subjectAltName
# Timer present
systemctl list-timers | grep certbot
# Full renewal cycle without touching the real cert (stops nginx briefly)
sudo certbot renew --dry-run
# Renewal logs
sudo journalctl -u snap.certbot.renew.service --since "-7 days"
sudo less /var/log/letsencrypt/letsencrypt.log
```

**Renew manually** (hooks stop/start nginx for you):

```bash
sudo certbot renew --cert-name andykeys.me
```

**Add a name to the certificate** (#608). nginx answers to `andykeys.me` and `www.andykeys.me` (`www` only to redirect to `andykeys.me`), and the browser checks the certificate before it sees the redirect, so the certificate must list both. Renewals keep whatever names a certificate already has, so a missing name needs a one-off reissue. The deploy warns when one is missing (`[deploy:ssl-cert-names] status=warn missing=…`). To fix it, run the install script above: it stops nginx, runs `certbot certonly --standalone --cert-name andykeys.me --expand -d andykeys.me -d www.andykeys.me`, and starts nginx again, even if certbot fails. Renewals then keep both names. Check afterwards:

```bash
# Expect DNS:andykeys.me, DNS:www.andykeys.me
echo | openssl s_client -connect localhost:443 -servername andykeys.me 2>/dev/null | openssl x509 -noout -ext subjectAltName
# Expect "all simulated renewals succeeded"
sudo certbot renew --dry-run
```

### One address: www redirects to andykeys.me

`https://www.andykeys.me/…` and `http://` on either name return `301` to `https://andykeys.me/…`, keeping the path and query, in one hop (`nginx-portfolio.conf.template`, #608). The site needs one address: the backend's CORS check only accepts `andykeys.me` (`SITE_HOST`), passkeys are bound to it (`WEBAUTHN_ORIGIN`), and browsers keep logins separately for each address. Requests by IP or for an unknown name still get the site, as before.

When pasting these over SSH, keep each command on one line — a terminal-wrapped `tee` into a hook file writes a broken hook (seen in #554).

---

## Prod-specific troubleshooting

### Backend not responding (502 from nginx)

1. Check container status:

   ```bash
   docker compose -f ~/MyPortfolioSite/docker-compose.yml ps
   ```

2. Inspect backend logs:

   ```bash
   docker compose -f ~/MyPortfolioSite/docker-compose.yml logs --tail=50 backend
   ```

3. If backend is down or crash-looping:

   ```bash
   docker compose -f ~/MyPortfolioSite/docker-compose.yml restart backend
   ```

4. If postgres is down:

   ```bash
   docker compose -f ~/MyPortfolioSite/docker-compose.yml restart postgres
   ```

5. After both are healthy, restart nginx:

   ```bash
   docker compose -f ~/MyPortfolioSite/docker-compose.yml restart nginx
   ```

### Database connection errors (prod)

Symptoms: `ECONNREFUSED` or `ETIMEDOUT` to postgres in prod backend logs.

1. Verify postgres is running:

   ```bash
   docker compose -f ~/MyPortfolioSite/docker-compose.yml ps postgres
   ```

2. Restart if needed:

   ```bash
   docker compose -f ~/MyPortfolioSite/docker-compose.yml restart postgres
   ```

3. Check `.env` DB credentials against container settings.
4. Test with psql as shown above.

### Nginx/SSL issues (prod)

1. Check nginx logs:

   ```bash
   docker compose -f ~/MyPortfolioSite/docker-compose.yml logs nginx
   ```

2. Verify cert files exist:

   ```bash
   ls /etc/letsencrypt/live/<domain>/
   ```

3. If missing or invalid, run `sudo certbot renew --cert-name andykeys.me`. The hooks stop and start nginx for you (see SSL renewal above).

### When to look at INFRASTRUCTURE instead

Use `INFRASTRUCTURE.md` when the problem is clearly **host-level**:

- Disk decryption / Dropbear unlock.
- Global backup jobs and offsite sync.
- Disk space issues, Docker daemon problems, or port conflicts affecting both dev and prod.

Use this doc when the problem is specific to the **prod environment**:

- Prod deploy failing.
- Prod-only 502s or DB errors.
- Prod SSL/HTTPS behaviour.
