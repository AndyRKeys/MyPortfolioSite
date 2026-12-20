# Incidents and Postmortems

A lightweight log of production or dev incidents that were significant enough to investigate. Use this format to capture what happened, how it was fixed, and what changed to prevent recurrence.

Each new incident should be appended as a new section at the top of this file.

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
