# Incidents and Postmortems

A lightweight log of production or dev incidents that were significant enough to investigate. Use this format to capture what happened, how it was fixed, and what changed to prevent recurrence.

Each new incident should be appended as a new section at the top of this file.

---

### Incident 2026-12-20 — nginx served non-public repo files, including prod `.env`

**Summary**  
The nginx container mounted the entire repository as its web root (`docker-compose.yml`: `- .:/usr/share/nginx/html:ro`) and the config had no deny rules. Any file in the prod checkout could be fetched over HTTPS, including `/.env` (every prod secret), `/.git/` (full repo and history), `docker-compose.yml`, `CLAUDE.md` and backend source. Found during a security review on 2026-12-20, confirmed with header-only requests, contained within minutes, and fixed permanently the same day (#560).

**Impact**  

- **Prod `.env` was downloaded** by automated scanners: 105 successful `GET /.env` requests from 63 distinct IPs in the surviving nginx logs, the first on 2026-07-22. `/.git/*` returned 200 for 2,422 requests, so the repo and its history could be rebuilt. Treated as a full compromise of every prod secret: `JWT_SECRET` alone allows minting an admin JWT, which reaches the deploy routes (backend has `docker.sock`).
- Logs only cover parts of July and December (Docker's json-file rotation), so earlier exposure can't be ruled out. The mount predates the logs, so exposure likely began with the Docker migration.
- Git history held no real secrets (scanned 2026-12-20: only `.example` templates were ever committed; no API keys, tokens, private keys or webhook URLs in any commit).
- Dev (`:3001`) had the same misconfiguration, including its self-signed TLS key, but was LAN-only: `dev.andykeys.me` is not in public DNS (hosts-file entry only) and port 3001 is not forwarded on the router.
- Post-rotation checks of `audit_log`, passkeys and the host were **not** performed. The owner judged there was nothing of value on prod to compromise.

**Timeline** (UTC)

- `2026-05` — Docker migration; nginx mounts the repo root as web root (likely start of exposure)
- `2026-07-22 03:20` — First `GET /.env` returning 200 in the surviving logs
- `2026-12-20 17:55` — Security review spots `root ${REPO_DIR}` + repo-root mount; HEAD requests confirm `/.env` → 200 (6,383 bytes), `/.git/HEAD` → 200
- `2026-12-20 17:59` — Containment: deny rules added directly to the prod and dev nginx templates on the server, nginx restarted; `/.env`, `/.git/*` → 404, site and API → 200
- `2026-12-20 18:04` — Permanent fix (#561) merged to `main` and deployed to prod
- `2026-12-20` — All prod secrets rotated (`JWT_SECRET`, `SERVICE_JWT_SECRET`, `SERVICE_KEY`, DB password, Outlook client secret + refresh token, Anthropic key, GitHub token, SMTP password, error webhook); old third-party credentials revoked at each provider

**Root cause**  
The compose file mounted `.` into the nginx web root so `index.html` and the page directories could be served, without considering that the same directory holds `.env`, `.git` and source. nginx serves any file under `root` unless a `location` denies it, and none did. Nothing tested that internal paths were unreachable, so the exposure was invisible until someone looked.

**Fix**  

- nginx mounts only `index.html` and the public page directories, never the repo root (#561)
- Fail-closed deny rules in all three nginx templates as a backstop (dot-paths, `backend|scripts|docs|tests|node_modules`, internal file extensions); `/api/` is now a `^~` prefix so they never touch API paths
- `test-regression.sh` checks (HEAD-only) that `/.env`, `/.git/*` and other internal paths return 404 on every deploy
- Secrets rotated; old credentials revoked

**Follow-ups**  

- #560 — fix tracked; brought into `dev` by #562
- `docs/SECURITY.md` §Static file serving documents the rule: nothing outside the public site is ever mounted into nginx
- `docs/RUNBOOK.md` §8 documents secret rotation
- The temporary containment was uncommitted on the server and any deploy's `git reset --hard` would have wiped it. Lesson: land the committed fix before the next deploy, and freeze deploys until then.

---

### Incident 2026-08-05 — Prod TLS certificate expired, unrenewed for 4.5 months

**Summary**  
The Let's Encrypt cert for andykeys.me expired on 2026-08-05 and was not renewed until 2026-12-20. Nothing on the server was attempting renewal and nothing alerted on expiry.

**Impact**  
Public visitors to andykeys.me got browser certificate errors for ~137 days. Dev (`:3001`, self-signed) unaffected.

**Timeline**  

- `2026-05-07` — Cert issued on the Ubuntu Server migration; renewal left to `scripts/backup/certbot-renew.sh` via cron
- `2026-07-13` — SSD migration (#529): `/etc/letsencrypt` rsynced to the new disk, but certbot itself not installed and no renewal job carried over
- `2026-08-05` — Cert expires
- `2026-12-20` — Noticed; root cause found; certbot snap + nginx stop/start hooks installed; cert renewed (valid to 2027-03-20)

**Root cause**  
Renewal never actually worked on `ak-home-server`. The cron-based `scripts/backup/certbot-renew.sh` calls `sudo certbot` unattended, which can't prompt for a password, and the SSD migration copied cert files without installing certbot itself. Even with certbot present, renewal would have failed: the `standalone` authenticator needs port 80, which the prod nginx container holds, and no hooks freed it. Docs claimed a systemd timer that did not exist, so nobody looked.

**Fix**  
Installed certbot via snap (brings `snap.certbot.renew.timer`), added pre/post renewal hooks that `docker stop`/`docker start` the prod nginx container, ran `certbot renew`.

**Follow-ups**  

- #554 — `scripts/infra/install-certbot-hooks.sh` codifies the fix and is called from `server-setup.sh` and `migration-restore.sh`; `certbot-renew.sh` removed
- New prod deploy check `check_ssl_cert_health` warns on <21 days left, missing timer or missing hooks
- `docs/PROD_ENVIRONMENT.md` §SSL renewal rewritten to match reality

---

## Template

### Incident YYYY-MM-DD — short title

**Summary**  
One or two sentences describing what broke and when.

**Impact**  
Who was affected (you only, public visitors), and how (downtime, errors, data issue).

**Timeline**  

- `HH:MM` — Issue noticed
- `HH:MM` — First mitigation
- `HH:MM` — Root cause identified
- `HH:MM` — Fixed

**Root cause**  
What actually caused the problem (be as specific as possible).

**Fix**  
What you changed to restore service.

**Follow-ups**  
Links to:

- Code changes (PRs, commits)
- Documentation updates (e.g. RUNBOOK, BACKUP, INFRASTRUCTURE)
- Any new monitoring or alerts added

---

## Example (filled in lightly)

### Incident 2026-01-01 — Dev deploy left stale backend container

**Summary**  
Dev deployments started serving old backend code despite successful deploy script completion.

**Impact**  
Only affected dev environment; prod not impacted.

**Timeline**  

- `21:05` — Noticed new API route 404ing on dev after deploy
- `21:15` — Confirmed new code was on disk but container was old image
- `21:30` — Manually removed orphan container and re-ran deploy
- `21:45` — New route working as expected

**Root cause**  
Old container with the same name was not being removed; deploy script updated images but left the existing container running.

**Fix**  
Updated deploy script to use `docker compose up -d --force-recreate` and added explicit container removal step.

**Follow-ups**  

- Linked script change in `scripts/deploy/dev-deploy.sh`
- Added note to **docs/DEPLOYMENT_LESSONS_LEARNED.md** and referenced this incident
- Added a check to regression tests to hit the new route explicitly
