# Dev Environment

Sets up and operates the `dev` branch as a second environment on the Ubuntu Server, accessible LAN-only at `https://<SITE_HOST>:3001` (`https://dev.andykeys.me:3001`). The deploy creates a self-signed certificate. [Step 4](#step-4--trusted-certificate-lets-encrypt) replaces it with a trusted Let's Encrypt one, which phones and tablets need for passkeys.

The deploy script handles cloning, `.env` creation, building, and health-checking automatically. You only need to do three things manually before the first run.

Docker on the dev server is expected to be installed via the official Docker CE apt packages (not via snap).

---

## Step 1 — Find your LAN IP and choose a hostname

SSH into the server and run:

```bash
ip -4 addr show | grep inet | grep -v 127.0.0.1
```

Note the address — it will look like `192.168.x.x`. You need it in step 3.

You also need a hostname (`SITE_HOST`, e.g. `dev.andykeys.me`) that resolves to that address on every device you test from. An IP address alone will not work. WebAuthn rejects it, and the backend accepts form posts and other write requests only from `SITE_HOST`, so magic-link login fails too.

Use a public DNS record. A hosts-file entry also works on a PC, but phones and tablets can't have one.

1. In Namecheap → Domain List → andykeys.me → Advanced DNS, add an **A Record** with host `dev`, value the LAN address (e.g. `192.168.68.81`) and TTL Automatic. ddclient only updates the root (`@`) record, so it leaves this one alone, and your changing public IP doesn't affect it.
2. In the router app, **reserve the LAN address** for the server so DHCP always gives it the same one. Otherwise the record goes stale after a reboot or power cut.
3. Check from any device on the network: `nslookup dev.andykeys.me` should return the LAN address.

The site stays LAN-only. Outside your network the address is private and leads nowhere, and port 3001 is not forwarded.

If a device looked the name up *before* the record existed, its resolver (often the ISP's, through the router) keeps answering "no such name" for up to an hour (the zone's negative-cache time, 3601 s). Wait it out, or ask Namecheap directly to confirm the record is there: `dig +short dev.andykeys.me @dns1.registrar-servers.com`.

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

> **Sample data:** add `-Seed $true` (or `--seed` on the server) to fill dev with sample posts, travel memories, Workspace tasks, notes, snippets, bookmarks and routines, and trips once every deploy check has passed. Anything whose title is already there is skipped, so it's safe on every deploy. If seeding fails, the deploy stays in place and the summary shows `[deploy:seed] status=failed` with the reasons. `deploy.sh` refuses `--seed` on prod. To seed without deploying, run `.\scripts\dev\Seed-DevData.ps1`, or use **Sample data** on the dev Deploy page (see [Sample data](#sample-data-616)).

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

Every dev deploy, passed, failed or rolled back, then emails its full report to `ADMIN_EMAIL` (#689). If dev mail gets noisy, set `DEPLOY_REPORT_EMAIL=failures` (FAILED and ROLLED BACK only) or `off` in `~/MyPortfolioSite-dev/.env`; the next deploy reads it. See `docs/RUNBOOK.md` → The deploy report email.

---

## Step 4 — Trusted certificate (Let's Encrypt)

The self-signed certificate gives a browser warning on every device, and browsers turn off passkeys on any page with a certificate error, even after you accept the warning. `scripts/infra/dev-cert.sh` (#626) replaces it with a Let's Encrypt certificate for `dev.andykeys.me`.

**How it works.** Let's Encrypt can't reach a private address, so it can't use its usual web challenge (HTTP-01). It uses the **DNS-01** challenge instead, through [acme-dns](https://github.com/joohoi/acme-dns) (the public instance `auth.acme-dns.io`). A one-time CNAME hands `_acme-challenge.dev.andykeys.me` to acme-dns, and certbot sets the challenge record there. Namecheap's API isn't needed.

- certbot runs in Docker as your user (pinned `certbot/certbot` image), with its own state in `~/dev-certs/`. It never touches prod's certbot in `/etc/letsencrypt`, whose renewal hooks stop prod nginx, so renewing dev never takes prod down. No sudo.
- The certificate is copied to `scripts/config/certs/dev-server.{crt,key}`, the files dev nginx already uses, and dev nginx is reloaded. The previous pair is kept as `*.prev`.
- The acme-dns credentials (`~/dev-certs/config/acme-dns.json`, mode 600) can change only that one challenge record. Anyone holding them could get certificates for `dev.andykeys.me` and nothing else.

**One-time setup** (on the server, from the dev repo):

```bash
# 1. Registers with acme-dns, then prints the CNAME to add and stops (exit 3)
bash ~/MyPortfolioSite-dev/scripts/infra/dev-cert.sh setup
# 2. Add the printed record in Namecheap → Advanced DNS:
#      CNAME Record   host _acme-challenge.dev   value <id>.auth.acme-dns.io
# 3. Optional: test issuance against Let's Encrypt staging. Installs nothing.
bash ~/MyPortfolioSite-dev/scripts/infra/dev-cert.sh setup --dry-run
# 4. Get the certificate, install it, reload nginx and add the renewal cron job
bash ~/MyPortfolioSite-dev/scripts/infra/dev-cert.sh setup
```

Expect `[dev-cert] ... setup status=ok`. Re-running is safe: it registers once, keeps a certificate that isn't due, and adds the cron line once.

**Renewal.** A daily cron job (04:17, tagged `# dev-cert renew (#626)`) runs `dev-cert.sh renew`. certbot renews when 30 days are left. A new certificate is installed and nginx reloaded only when it changed, and every run checks that nginx serves the installed one. Output goes to `~/logs/dev-cert-renew.log`, rotated by `scripts/ops/rotate-log.sh`. Run without a terminal, as from cron, certbot first waits a random 0–8 minutes, so a renew that sits quiet for a few minutes is not stuck. To test renewal now without that wait: `bash -c '. ~/MyPortfolioSite-dev/scripts/infra/dev-cert.sh; run_certbot renew --dry-run --no-random-sleep-on-renew --cert-name dev.andykeys.me'`. Each deploy also warns when the dev certificate has under 21 days left.

```bash
# Read-only summary: credentials, CNAME, expiry, served certificate, cron
bash ~/MyPortfolioSite-dev/scripts/infra/dev-cert.sh status
```

The deploy keeps a Let's Encrypt certificate: `generate-dev-certs.sh` replaces only self-signed ones, or a certificate for a different host. HSTS stays off on dev (see [SECURITY.md](SECURITY.md)).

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

**Container log age limit (#717):** the dev containers' Docker logs are kept to 30 days too, by the prod checkout's nightly cron (`log-retention.sh enforce` covers `portfolio_dev` as well), so it needs this change on `main`. Until then, check by hand: `bash ~/MyPortfolioSite-dev/scripts/ops/log-retention.sh check`. See [RUNBOOK §2](RUNBOOK.md#2-check-logs), "Server log age limit".

### From the admin dashboard (any branch, #627)

On `https://dev.andykeys.me:3001/admin/deploy.html`, pick a branch in the **Branch** dropdown (or choose *Other* and type one) and press **Deploy latest**. No SSH needed:

1. The backend checks the name and that it exists on GitHub (`git branch -r`). A bad name or an unknown branch is refused with an error and nothing is queued. If you pushed it moments ago, press **Fetch** first.
2. The host's deploy daemon runs `switch-branch.sh <branch>` (fetch, checkout, hard reset to `origin/<branch>`), then `deploy.sh --env dev <branch>`. It works whatever branch the folder was on before, and always builds the latest commit on GitHub.
3. The output streams into the dashboard. The deploy summary names the branch and commit (`[deploy:summary] … branch=… sha=…`).

If the branch switch fails, the deploy stops before building, and the output ends with `[deploy-daemon] switch failed branch=…` and `DEPLOY FAILED`. The `switch-branch` lines above it say why. If they say files in `.git` are not owned by you, run the `sudo chown -R …` command they print. The message line then says **Deploy failed** (#632). It used to say "Deploy complete" whenever the stream ended.

If another deploy is still running, yours waits its turn. After 30 s the output says `Waiting for the deploy daemon…`, and then it shows your own run, never the earlier one's result. The dashboard waits up to 30 minutes for your run to start, then gives it 15 minutes from its start. If either runs out, it shows an error naming the limit (`Wait limit reached…` or `Run limit reached…`) instead of "complete". If the backend restarts during a deploy, the page keeps polling for up to 15 minutes, then picks up the same run again. If it gives up, it says "Still deploying — refresh the page…" rather than failing (#633).

**Roll back** buttons appear only when the commit list shows `dev`, because a rollback can only go to a commit on the branch this environment deploys from. The list opens on the most recently committed branch, so choose `dev` in **Branch** to roll back. Other branches show a note saying so. If the folder is on another branch when you roll back (say you deployed a feature branch), the daemon switches it to `dev` first, so the rollback never moves the feature branch.

If the branch list can't be loaded (for example a 429 from pressing Fetch too often), the page says so in grey and shows `dev`, so the commits and Deploy history still load. Type another branch under *Other* if you need it.

Prod's dashboard has no branch selector: it always deploys `main`.

**Deploy options (#616).** Beside **Deploy latest**, tick any of:

| Toggle | Flag passed to `deploy.sh` | Where |
|---|---|---|
| Add sample data after deploying | `--seed` | dev only |
| Dry run (fetch and check only — nothing is switched, rebuilt or restarted) | `--dry-run` | dev and prod |
| Skip regression tests | `--skip-regression` | dev only |
| Skip backend tests (#742) | `--skip-vitest` | dev only |
| Skip browser tests (#742) | `--skip-browser` | dev only |
| Install host scripts from this branch (#652) | `--install-host-scripts` | dev only |

The confirm names the options you ticked, and they are cleared after each deploy. The backend accepts only these names, each `true`/`false`, and only where allowed (anything else is a 400 and nothing is queued); it records them in the `deploy.start` audit entry and the `[deploy] queued … options=…` log line. The daemon checks them again and passes fixed flags, logging `[deploy-daemon] deploy env=… options=… flags=…` in the deploy log. A dry run never switches the checkout: it fetches the branch, logs the current commit → `origin/<branch>` commit with commits behind and files changed, runs the pre-flight checks on the current checkout and ends with **Dry run complete — the branch was fetched; the site, checkout, .env, containers and database were not changed**. It doesn't touch `.env`, certs or the running containers (details in [RUNBOOK §0](RUNBOOK.md#0-deploy-daemon-first-time-setup-and-management), "What a dry run does and doesn't touch"). With `--seed`, a seeding failure doesn't roll the deploy back, as with `-Seed $true`.

**Install host scripts (#652)** refreshes the AI Lab launcher and daemon copies in `~/.local/lib/claude-session` from the branch you deploy (`install-claude-session.sh --refresh`, no sudo). It runs only after a clean deploy, and a failure is only a WARN. The confirm names the branch. **Those copies keep running, even after a reboot, until main is reinstalled.** The page then shows "Host scripts: installed from `<branch>` @ `<sha>`" as a warning. To go back, deploy `dev` with the option ticked or wait for the next prod deploy of `main`. Details and log lines: [RUNBOOK](RUNBOOK.md), AI Lab page, "Install host scripts from a dev deploy". It needs the #652 deploy daemon: an older one has no `options=` line in its features file, so this toggle alone is greyed out ("too old for: install host scripts").

The toggles need a deploy daemon from #616 or later, which writes `~/deploy-queue/.daemon-features` when it starts and keeps it fresh with a 10-second heartbeat. With an older or stopped daemon (no file, an old file, or one not refreshed for a minute) they are greyed out with a note saying which, and the backend refuses options with a 409 rather than let that daemon ignore them (a ticked Dry run would otherwise deploy for real). Deploying without options still works. To update the daemon on dev before the next prod release: `bash ~/MyPortfolioSite-dev/scripts/deploy/install-deploy-daemon.sh` from the checkout while it is on `dev`, then `sudo systemctl restart deploy-daemon` ([RUNBOOK §0](RUNBOOK.md#0-deploy-daemon-first-time-setup-and-management)).

The daemon must be installed and running (see [RUNBOOK.md § Deploy daemon](RUNBOOK.md#0-deploy-daemon-first-time-setup-and-management)). systemd runs an installed copy from `~/.local/lib/deploy-daemon/current/`, never the script in this folder. Deploying a branch from the dashboard can't change the daemon's own code. Dev deploys never refresh that copy, even with Install host scripts: only a prod deploy of `main` or a manual `install-deploy-daemon.sh` from a checkout on `dev`/`main` does.

---

## Sample data (#616)

The dev Deploy page has a **Sample data** section (only on dev: its routes, `/api/dev/seed`, are 404 anywhere else, and the page doesn't show it):

- **Add sample data** adds the sample blog posts, travel memories, Workspace tasks, notes, snippets, bookmarks and routines, and two trips with their bookings (#731: a long weekend in Lisbon about ten weeks ago and Tokyo and Kyoto 45 days ahead, so no trip push or reminder fires on dev and no trip covers today; the Tokyo trip has a return flight with two legs and a small-group tour with stays, a flight, a transfer and day lines, #768), skipping any whose title (a trip's name) is already there, and says what it did ("Added 3, 43 already there"). Adding twice adds nothing.
- **Remove sample data** asks first, with the counts ("Remove 18 posts, 8 travel memories, 14 tasks and 6 notes?"), then deletes only items added as sample data (`is_sample`, see [DATABASE.md](DATABASE.md#sample-data-flag-is_sample)); a sample trip's bookings and their segments go with it. Your own items stay, even with the same title as a sample. Sample tags go once nothing else uses them.
- **Older copies** (one-time clean-up): items seeded before #616 aren't marked, so Remove can't see them. When there are any, the section says how many; **Show older copies** lists them (title, and slug for posts), and **Remove these older copies** deletes only the listed items that still have a sample title. "My Trip" memories from import tests aren't sample data and are never listed.

The one sample list is `backend/scripts/seed-data.js`. The page, `seed-dev-data.sh` / `Seed-DevData.ps1` and the deploy's `--seed` all add from it through `backend/utils/devSeed.js` (the server scripts run `node scripts/seed-dev.js` in the backend container). Each run logs `[dev-seed] add|remove — added=N skipped=N removed=N` in the backend log, and the activity log shows `seed.add` / `seed.remove`.

---

## Trips model settings (#772)

The trips model (`TRIPS_OLLAMA_MODEL`, `_THINK`, `_TIMEOUT_MS`, `_CTX` in `.env`) can be changed on **Settings → Trips email reading** with no `.env` edit or redeploy: saved in dev's database (prod has its own), used from the next mail check, and by the benchmark, the redacted viewer and the deploy's model smoke check. The `.env` values are only the defaults; **Reset to .env defaults** goes back to them. Handy for trying a model or window with `trip-mail-bench.js` (`docs/RUNBOOK.md` §16).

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

**Dev certificate warning is back, or renewal is failing**

```bash
bash ~/MyPortfolioSite-dev/scripts/infra/dev-cert.sh status   # which check fails
grep 'status=failed' ~/logs/dev-cert-renew.log | tail -5        # why renewal failed
tail -50 ~/dev-certs/logs/letsencrypt.log                       # certbot's own log
```

- `cname status=missing`: the `_acme-challenge.dev` CNAME was removed or changed in Namecheap. Re-add the record that `setup` prints.
- `[acme-dns] status=failed reason=unreachable` or `http-401`: acme-dns is down, or the credentials no longer work. Move `~/dev-certs/config/acme-dns.json` aside, run `setup` again (it registers afresh and prints a new CNAME), and update the record.
- `served status=failed reason=fingerprint-mismatch`: nginx is serving an older file. Run `docker exec portfolio_dev-nginx-1 nginx -s reload`.
- To go back to the previous certificate: copy `scripts/config/certs/dev-server.crt.prev` and `dev-server.key.prev` over the live pair, then reload nginx.

**JS/CSS files fail to load after a cert change or browser restart (Firefox, self-signed cert only)**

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
- On a phone or tablet, check there's no certificate warning. Browsers turn off passkeys on pages with a certificate error. See [Step 4](#step-4--trusted-certificate-lets-encrypt)
- Passkeys registered on prod will not work on dev (different origin — expected)

**`.env` validation errors on deploy**

The deploy script checks all required vars on every run and tells you exactly which are missing or still set to placeholder values. Fix them in `~/MyPortfolioSite-dev/.env` and re-run.
