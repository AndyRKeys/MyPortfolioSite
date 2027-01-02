# Operator Runbook

Short, practical guide for running and troubleshooting the dev and prod environments for andykeys.me.

This is aimed at **future you on a tired evening** — copy-paste commands first, details later.

---

## Environments at a Glance

| Environment | Host | Compose file | Project name | Backend service | Nginx service | DB name |
|-------------|------|--------------|--------------|-----------------|---------------|---------|
| Dev server | `ak-home-server` (LAN) | `docker-compose.yml` | `portfolio_dev` | `backend` | `nginx` | `portfolio_dev` |
| Prod | `ak-home-server` (public `andykeys.me`) | `docker-compose.yml` | `portfolio_prod` | `backend` | `nginx` | `portfolio_prod` |

See **[docs/DEV_ENVIRONMENT.md](./DEV_ENVIRONMENT.md)** and **[docs/PROD_ENVIRONMENT.md](./PROD_ENVIRONMENT.md)** for full details.

---

## Common Tasks

### 0. Deploy daemon (first-time setup and management)

The deploy daemon runs on the host as a systemd service. It polls `~/deploy-queue/`
for trigger files written by the admin panel and runs the deploy natively, as your user.

**What a trigger does (#627):**

| Trigger | Daemon runs |
|---|---|
| `{"env":"dev","branch":"feature/x"}` | `switch-branch.sh feature/x ~/MyPortfolioSite-dev`, then `deploy.sh --env dev feature/x` |
| `{"env":"dev"}` (no `branch`, e.g. from before #627) | as above with `dev` |
| `{"env":"prod", …}` | always `main`: any `branch` is ignored |
| `{"env":"…","rollback_sha":"abc1234"}` | `deploy.sh --env … --rollback abc1234`. If the repo isn't on the env's deploy branch (`dev` / `main`), `switch-branch.sh <deploy branch>` runs first |

The backend also puts a `run_id` in every trigger (#632). Before anything else for that request, the daemon rotates the deploy log if needed and writes `[deploy-daemon] run=<id> env=… kind=deploy|rollback`. The dashboard's stream shows only the lines after its own marker. A trigger without `run_id` (manual, or from an older backend) is logged as `run=-` and runs normally. The daemon then runs `deploy.sh` with `DEPLOY_LOG_ROTATED=1`, so `deploy.sh` skips its own rotation (`[deploy:log-rotate] … reason=rotated-by-daemon`) and can't move the marker into `<log>.1`. Manual runs (SSH, `*-deploy.ps1`) don't set it and rotate as before. A resumed stream also looks in `<log>.1` for its marker.

- **Rollback on the deploy branch only:** `deploy.sh --rollback` hard-resets whatever is checked out. Since the dashboard can leave the dev repo on any branch, the daemon first checks the branch. If it is already on `dev` (or `main` for prod), it logs `repo already on dev, no switch` and nothing is fetched. Otherwise it logs `repo is on feature/x, not dev; switching to dev first` and runs `switch-branch.sh`. If that fails, the rollback is **not** run and the dashboard shows `switch failed branch=dev … rc=… — rollback NOT run` and `DEPLOY FAILED`.

- `switch-branch.sh` fetches, checks out and hard-resets to `origin/<branch>`, so a dashboard deploy always builds the latest commit on GitHub, whatever branch the folder was on before.
- If the switch fails, `deploy.sh` is **not** run. The daemon writes the start banner, `[deploy-daemon] switch failed branch=… rc=…` and a `DEPLOY FAILED` banner to `~/logs/<env>-deploy.log`, so the dashboard's output and history show the reason (with the `switch-branch` lines just above it).
- The same applies to every other refusal for a known env (#632): an unsafe branch name, a foreign-owned `.git`, and a trigger the daemon can't delete (`reason=trigger-not-removable`; written once, not on every retry). The dashboard shows **Deploy failed** instead of waiting. Triggers with no `env` or an unknown one are logged only in the journal (`invalid trigger` / `unknown env`). The backend never writes those, so no dashboard is waiting on them.
- The daemon re-checks the branch name before it reaches a shell: only `A-Z a-z 0-9 . _ / -`, no `..`, no leading `-`. Anything else is refused with `[deploy-daemon] refused unsafe branch name`. The backend has already checked it against `git branch -r`.
- Before switching (or rolling back), the daemon and `switch-branch.sh` check that nothing in the repo's `.git` is owned by another user. If something is, they stop and print the fix, for example `sudo chown -R modnar3:modnar3 /home/modnar3/MyPortfolioSite-dev/.git`. `switch-branch.sh` exits 5 in that case.

**Fetch button:** the backend container runs as root, but since #627 it runs every git command (Fetch, the status check's fetch, logs, branch list) as the owner of the repo folder, so nothing in `.git` ends up owned by root. If root-owned files are already there (left by an older backend), Fetch refuses and prints the same `chown` fix in the dashboard output. Check with:

```bash
# Should print nothing, in both repos
find ~/MyPortfolioSite-dev/.git ! -user "$USER" | head
find ~/MyPortfolioSite/.git ! -user "$USER" | head
```

> **Note:** `jq` is required by the daemon to parse trigger files. Install it once with:
> `sudo apt install jq`

**Status (2026-12-22): installed on `ak-home-server`.** Without it, deploys queued from the admin panel wait and never run. Deploys from Windows (`*-deploy.ps1`) do not need it.

**Where the daemon runs from (#629 review):** systemd runs an **installed copy** in `~/.local/lib/deploy-daemon/current/`, not the script in `~/MyPortfolioSite-dev`. The daemon switches that checkout to whatever branch the dashboard deploys. If systemd ran the script from there, a restart or reboot would start the daemon code of the last-deployed feature branch, and that daemon also runs prod deploys. Only the daemon's own files are installed (`deploy-daemon.sh` and the `output-lib.sh` and `git-ownership-lib.sh` it sources). The scripts it calls (`switch-branch.sh`, `deploy.sh`, `rotate-log.sh`) still come from the repo being deployed.

```
~/.local/lib/deploy-daemon/
  current -> releases/20261222T180000Z-abc1234    swapped in one rename
  releases/<UTC time>-<sha7>/                      newest 3 kept
    deploy-daemon.sh  output-lib.sh  git-ownership-lib.sh
    INSTALLED                                      source, branch, commit, time
```

`~/.local/lib` because it belongs to the daemon user, needs no sudo, and is outside every checkout. It isn't on `PATH`, since nobody runs the daemon by hand.

**Installer:** `scripts/deploy/install-deploy-daemon.sh [--source <repo>] [--target <dir>]` (default source: the repo it is in). It installs only from a checkout on `dev` or `main` (exit 3 for any other branch or a detached HEAD). It refuses uncommitted changes in the daemon files (exit 4), a file that fails `bash -n` (5), running as root, a target inside a git checkout, or a `current` that isn't a symlink (6). Each release is staged in a temp dir and `current` is swapped with one `rename`, so a daemon that starts during an install gets either the old set or the new set, never a mix. If a step fails, the old install is left as it was (exit 7). If the files already match `current`, it prints `up to date … nothing changed` and exits 0. Every run logs `[deploy-daemon-install] installed release=… from … branch=… commit=…` or the refusal.

**When it refreshes:** automatically only from released code. After a clean **prod deploy of `main`**, `deploy.sh` runs the installer from `~/MyPortfolioSite` (`[deploy:daemon-install] status=installed restart=needed | up-to-date | skipped | failed`). A failure is a WARN and never fails the deploy. Dev deploys never refresh it, so a feature branch can't replace the daemon, and dev and prod can't keep swapping it between two versions. To try a daemon change on dev before release, install it by hand from the dev checkout while it is on `dev`. The next prod deploy of `main` puts the released version back if they differ.

**Restart to load a new copy:** the running daemon keeps its code until it restarts. Nothing restarts it automatically, so a broken daemon can't take itself down mid-deploy. After the installer (or a prod deploy) says `restart needed`:

```bash
sudo systemctl restart deploy-daemon
journalctl -u deploy-daemon -n 5 --no-pager
# expect: [deploy-daemon] code: installed copy dir=/home/modnar3/.local/lib/deploy-daemon/releases/<…> branch=… commit=…
```

If the journal shows `WARN: running from … not an installed copy`, the unit still points at a checkout. Do the migration below.

**Install (one-time):**

```bash
# Create the queue dir BEFORE the first `docker compose up` — if Docker
# auto-creates it for the bind mount it will be root-owned and the daemon
# (running as your user) cannot delete trigger files.
mkdir -p ~/deploy-queue

# Install the daemon's code outside the checkout (repo on dev or main)
bash ~/MyPortfolioSite-dev/scripts/deploy/install-deploy-daemon.sh

sudo cp ~/MyPortfolioSite-dev/scripts/config/deploy-daemon.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now deploy-daemon
```

**Migrating from the old unit (daemon run from `~/MyPortfolioSite-dev/scripts/deploy/`):** once, after the change that added the installer is on `dev`:

```bash
# 1. Put the dev checkout on dev (the installer refuses any other branch)
bash ~/MyPortfolioSite-dev/scripts/deploy/switch-branch.sh dev ~/MyPortfolioSite-dev | tail -1
# 2. Install the daemon's code
bash ~/MyPortfolioSite-dev/scripts/deploy/install-deploy-daemon.sh
# 3. Point systemd at it and restart
sudo cp ~/MyPortfolioSite-dev/scripts/config/deploy-daemon.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl restart deploy-daemon
# 4. Check
systemctl show deploy-daemon -p ExecStart | grep -o '/home/[^ ;]*deploy-daemon.sh'
journalctl -u deploy-daemon -n 5 --no-pager
```

Step 4 should print `/home/modnar3/.local/lib/deploy-daemon/current/deploy-daemon.sh`, and the journal should show `code: installed copy …` and `lock acquired`.

**Check status:**

```bash
sudo systemctl status deploy-daemon
```

**View daemon logs:**

```bash
journalctl -u deploy-daemon -f
```

**Restart after updating the daemon script:** bash reads the installed copy once at start, so a newly installed `deploy-daemon.sh` does nothing until you restart it (see above). The journal then shows `[deploy-daemon] started pid=… (branch deploys #627, flock + run IDs #631/#632, deploy options #616)`, `[deploy-daemon] lock acquired …` and `[deploy-daemon] features file written …`. Until the restart, the old daemon ignores `run_id`. Dashboard deploys still run, but the dashboard can't find their output and reports a timeout after 15 minutes.

```bash
sudo systemctl restart deploy-daemon
sudo systemctl status deploy-daemon
```

**Manual trigger (bypass the admin panel):**

```bash
# Deploys dev; add "branch":"feature/x" to deploy another branch
echo '{"env":"dev","requested_at":"'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"'"}' \
  > ~/deploy-queue/$(date +%s%3N)-dev.json
# With deploy options (#616) the file must end in .opts, not .json — e.g. a dry run of dev:
echo '{"env":"dev","branch":"dev","requested_at":"'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"'","options":{"dry_run":true}}' \
  > ~/deploy-queue/$(date +%s%3N)-dev.opts
```

**Deploy options (#616):** a trigger from the Deploy page may carry `"options": {"seed": true, "dry_run": true, "skip_regression": true}`. The daemon checks it again (the backend already did): only those three names, only `true`/`false`, and `seed` / `skip_regression` on dev only. It maps each to a fixed flag (`--seed`, `--dry-run`, `--skip-regression`); nothing from the trigger goes on the command line. Anything else refuses the whole run with `[deploy-daemon] refused deploy options env=… reason=…` between start and `DEPLOY FAILED` banners, before the branch switch. A good run logs `[deploy-daemon] deploy env=… branch=… options=… flags=…` in the deploy log and `triggering deploy … flags=…` in the journal. Rollbacks ignore options (and say so). Since #652 a dev trigger may also carry `"install_host_scripts": true` (→ `--install-host-scripts`, dev only; see *Install host scripts from a dev deploy* under AI Lab page below).

**Which options the daemon applies (#652).** The features file also lists them: `options=seed,dry_run,skip_regression,skip_vitest,skip_browser,install_host_scripts`. A daemon from #616 writes no `options=` line; the backend then assumes only the first three, greys out **Install host scripts** with "too old for: install host scripts", and answers a ticked one with 409 `reason: option-unsupported` (`[deploy] options refused — daemon instance=… does not apply install_host_scripts, nothing queued`). Install and restart the newer daemon (below) to use it. Plain deploys and the older options keep working.

**Quick deploys (#742).** On dev, **Skip backend tests** (`--skip-vitest`) and **Skip browser tests** (`--skip-browser`, all six browser suites, most of a deploy's time) go with **Skip regression tests**. Build, health checks and their rollback still run. A deploy that skipped anything logs `[deploy:tests] status=skipped suites=…` and a warning, and is named in the report email, the push and Deploy history. It is not saved as the last-good commit (`[deploy:last-good] status=unchanged reason=tests-skipped`), so a later failed deploy goes back to the last fully tested one. That also applies to `--skip-regression`, on dev and prod. The daemon must know the options: until it is updated from `main` (or by hand, below), the two new toggles are greyed out. A branch from before #742 is refused before the switch, as with older branches below.

**Older branches (#652 review).** Before switching for a deploy with `install_host_scripts`, the daemon fetches `origin/<branch>` and checks that its `deploy.sh` handles `--install-host-scripts`. For a dry run it checks the current checkout's `deploy.sh`. If it doesn't, the run is refused, **without switching the checkout**: `[deploy-daemon] refused deploy options … reason=deploy.sh on origin/<branch> does not support --install-host-scripts (the branch predates the option; merge dev into it, or untick the option)`. If `deploy.sh` ever exits non-zero without an end banner, the daemon logs `deploy.sh exited rc=N without an end banner … journalctl -u deploy-daemon -n 30` and writes `DEPLOY FAILED`, so the dashboard stream ends instead of timing out.

**Settings the branch's template doesn't list (#739).** Every deploy rebuilds `.env` from the branch's `.env*.example`. A setting that isn't in it but has a value is kept under `# ── Kept by the deploy (#739)` at the end of `.env`, and the deploy warns with its name. To retire a setting for good, delete its line there. A branch from before #739 runs its own older deploy script, which still drops them: the next deploy warns `… had a value in .env.bak-<date>`. To copy settings back without showing them (here the push keys), then redeploy:

```bash
cd ~/MyPortfolioSite-dev && sed -i '/^VAPID_/d' .env && grep '^VAPID_' .env.bak-<date> >> .env
```

**What a dry run does and doesn't touch (#616 review).** A dry run never runs `switch-branch.sh`: the checkout's branch, `HEAD` and working tree stay exactly as they are. That matters because nginx serves `admin/` and `resources/` straight from the checkout, so a switch would put the target's frontend live (and on prod, hard-reset to `origin/main`). The daemon only runs `git fetch origin <branch>` as your user (refs under `.git` change, nothing else) and logs `[deploy-daemon] dry run — no switch; would deploy env=… branch=… from=<branch>@<sha> to=origin/<branch>@<sha> commits_behind=N files_changed=N`. Then `deploy.sh --dry-run` compares the checkout with `origin/<branch>` (`[deploy:dry-run-target] … behind= ahead= files_changed= dirty=`), runs the pre-flight checks **on the current checkout's files** and ends with `🧪 DEPLOY DRY RUN`. It writes only the deploy log: `.env` is not rebuilt or migrated and no `.env.bak-*` is made (it reports `[deploy:envsync] status=dry-run would_add=… would_drop=…`), `LAN_IP` is not written, certs are not generated (`[deploy:certs] status=dry-run`), stale compose stacks are not torn down (even with `--auto-yes`), nothing is rebuilt, restarted or rolled back, and no last-good marker or backup is written. The one container it starts is the throwaway `docker compose run --rm nginx nginx -t`; the running ones are not touched. If the fetch fails the run is refused (`dry run fetch failed … nothing was changed`). `dev-deploy.ps1 -DryRun $true` / `prod-deploy.ps1 -DryRun $true` do the same (fetch, no `switch-branch.sh`).

Quick check after a dashboard dry run: `git -C ~/MyPortfolioSite-dev rev-parse HEAD` and `git -C ~/MyPortfolioSite-dev status --short` show the same as before it.

**Features file and heartbeat (#616).** At start, after taking the lock, the daemon deletes any `~/deploy-queue/.daemon-features` left by an earlier daemon (`features file removed at start — left by an earlier daemon (pid=… …)`), then writes its own: `deploy_options=1`, `options_queue=opts`, a per-start `instance=` id, `pid=`, `started=`, `commit=` (installed commit, or `checkout`) and `heartbeat_seconds=10`. It logs `features file written … instance=…` and `heartbeat started pid=… every=10s`. A background heartbeat touches the file every 10 s for as long as the daemon lives (during long deploys too) and stops by itself when the daemon dies, even by SIGKILL. On a normal stop (`systemctl stop/restart`) the daemon logs `stopping on SIGTERM` and `features file removed on exit`.

The backend queues options only while that file has `deploy_options=1`, `options_queue=opts` and an `instance=`, **and** its mtime is under 60 s old. Otherwise the page greys the toggles out with the reason (`options_reason`: `missing`, `old-daemon` or `stale` in `GET /api/deploy/status`) and `POST /api/deploy` answers 409, logging `[deploy] options refused — daemon features <reason> age=…s`. This matters because since #629 every prod deploy of `main` re-installs the daemon from `main`: if `main` is behind, a daemon from before #616 comes back, and it would ignore options (a ticked Dry run would deploy for real).

**Second line of defence: `.opts` triggers.** A trigger with options is written as `<ts>-<env>.opts`; plain deploys and rollbacks stay `<ts>-<env>.json`. A daemon from before #616 reads only `*.json`, so even if the backend were fooled it could never run an options trigger as a plain deploy; plain deploys keep working with any daemon. This daemon reads both kinds, oldest first. An `.opts` trigger left in the queue for more than 30 minutes (e.g. queued just before an older daemon took over) is refused, not run: `refused expired options trigger … deploy NOT run`. To see stranded ones: `ls ~/deploy-queue/*.opts`; delete them, or start the new daemon (it refuses the expired ones).

So **the toggles work only after the new daemon is installed and restarted:**

- dev, before the next prod release: put `~/MyPortfolioSite-dev` on `dev`, then `bash ~/MyPortfolioSite-dev/scripts/deploy/install-deploy-daemon.sh` and `sudo systemctl restart deploy-daemon`
- otherwise: the prod deploy of `main` installs it (`[deploy:daemon-install] … restart=needed`); then `sudo systemctl restart deploy-daemon`

Check with `journalctl -u deploy-daemon -n 20 --no-pager | grep -E "deploy options #616|features file written|heartbeat started"`, `cat ~/deploy-queue/.daemon-features` (expect `options_queue=opts` and an `instance=`) and `stat -c '%y' ~/deploy-queue/.daemon-features` (expect within the last 10 s or so).

**Recovery:** toggles greyed out with "has not checked in for over a minute" → the daemon is stopped or was replaced: `systemctl status deploy-daemon`, then `sudo systemctl restart deploy-daemon` (and re-install from `dev` with `install-deploy-daemon.sh` if `journalctl` shows an older start line without `deploy options #616`). Going back to a pre-#616 daemon needs nothing by hand: a stop removes the file, a kill leaves it stale within a minute, and that daemon never reads `.opts` triggers.

**Deploy refused: "Deploy daemon not running" (#606).** The backend also uses the features file to tell whether any daemon is alive. When the file hasn't been touched for **5 minutes** (the daemon crashed), or is gone and `~/deploy-queue/.daemon-stopped` is there (a clean stop, or a reboot, writes it; the daemon removes it when it starts), `POST /api/deploy` and `/api/deploy/rollback` answer **503** `Deploy daemon not running: nothing would process this deploy` and queue nothing. Before this, such a request sat in the queue and the page waited 30 minutes. The Deploy page shows the same line in red with **Deploy latest** disabled, and the dashboard's server status warning and the Stats page's **Deploy daemon** row turn red. The backend logs `[deploy] deploy refused — reason=daemon-not-running heartbeat_age=<seconds|missing> daemon=<not-running|clock-skew>, nothing queued`. `GET /api/deploy/status` carries `daemon: { running, heartbeat_age_seconds, reason }`. When the file is **missing** and there is no `.daemon-stopped` marker (reason `no-heartbeat`: the daemon is too old, never started, or is running but can't write it — look for `WARN: could not write` in its journal), deploys and rollbacks still queue, the Deploy page shows an amber line instead, and the backend logs `[deploy] deploy queued without a daemon heartbeat`. Deploy options stay refused until the file exists. Fix:

```bash
# Is it running, and why did it stop?
systemctl status deploy-daemon --no-pager
journalctl -u deploy-daemon -n 30 --no-pager
# Start it again; expect "features file written" and "heartbeat started"
sudo systemctl restart deploy-daemon
stat -c '%y' ~/deploy-queue/.daemon-features   # expect within the last 10 s
```

Reload the Deploy page: the warning goes and Deploy is enabled. `daemon=clock-skew` means the file's time is more than a minute ahead of the container's clock; check `date` on the host and in the backend container. A missing `~/deploy-queue` folder still gives the older 400 `Deploy queue not mounted`, not this 503. (Options have the stricter 60-second limit above, so a daemon that missed one minute of beats loses options before plain deploys.)

**Lock (#631):** the daemon holds an `flock` on `~/.deploy-daemon.lock` (needs `flock`, from util-linux, which Ubuntu installs by default) for as long as it runs. The kernel releases it when the process dies, so a crash, OOM kill or power cut can't leave a stale lock. The file stays there between runs, and that's normal: a leftover file isn't a held lock. At start the journal shows one of:

| Journal line | Meaning |
|---|---|
| `lock acquired file=… pid=…` | normal start |
| `lock file … was left by an earlier daemon that is no longer running … taking it over` | the previous daemon crashed or was the pre-#631 version; nothing to do |
| `lock held by another live daemon (pid N) … waiting` | a second copy is running (e.g. someone ran the script by hand). This one runs no triggers until that process exits. Find it with `ps -fp N` and stop it. |

The daemon never deletes the lock file, and you shouldn't either: deleting it while a daemon is waiting could let two daemons run at once. There is no stale-lock workaround to apply any more.

**Refreshing the Deploy page during a deploy (#738).** The page finds the run again and follows it to its outcome. A run with no end banner (a crash or reboot) stops being shown once its log has been quiet for 15 minutes, or at once if the daemon has stopped or restarted since. The backend log says why: `[deploy-status] run has no end banner but is over — reason=…`.

**Overlapping deploys (#632):** triggers run one at a time, oldest first. A deploy or rollback requested while another is running is queued, not refused. Its dashboard shows `[admin] Waiting for the deploy daemon — another deploy may still be running…` after 30 s, then its own run once the first one ends. Each request's stream follows its own `run_id`, so it never reports the earlier run's result. The stream has two limits (#629 review): it waits up to **30 minutes** for the daemon to start the request, enough to sit behind another full deploy, and then allows the run **15 minutes from its own marker**. Hitting either shows an error that names the limit: `Wait limit reached: the deploy daemon did not start this request within 30 min` (check `journalctl -u deploy-daemon -n 50`), or `Run limit reached: no end banner 15 min after this deploy started` (check Deploy history later). The deploy itself carries on either way.

> **Troubleshooting — crash loop / "Permission denied" on rm:** If
> `journalctl -u deploy-daemon` shows `rm: cannot remove ... Permission denied`
> or `FATAL: queue dir ... is not writable`, the queue dir is root-owned
> (Docker auto-created it for the bind mount). The daemon cannot unlink trigger
> files, so no deploys run and the admin deploy terminal shows only the
> "Deploy queued" line before the stream drops (#487). Fix:
> `sudo chown $USER:$USER ~/deploy-queue && sudo systemctl restart deploy-daemon`
> Remove any stale `~/deploy-queue/*.json` first unless you want them to fire.

---

### 1. Check "is prod healthy?"

From your Windows machine:

```powershell
# Hit the homepage and a simple API endpoint (unauthenticated)
curl.exe -s https://andykeys.me/ | Select-Object -First 5
curl.exe -s https://andykeys.me/api/health
```

Expected:

- HTML for the homepage in the first call
- A small JSON health payload or 200 OK for `/api/health`

If either fails, go to **Check logs** below.

**Scheduled jobs and storage (#606, #534).** Admin → **Stats** shows a **Scheduled jobs** card and a **Storage** card. The admin dashboard shows "Something needs attention: …" whenever a job is red. What each red means and where to look:

| Row | Red when | Look at |
|---|---|---|
| Prod backup | the last run failed (Details names `db`, `uploads` or `setup`), or the last run was over 26 hours ago | [BACKUP.md](BACKUP.md) → If a backup fails; `~/logs/db-backup.log`; `crontab -l` for the 02:00 line |
| TLS certificate | the certificate nginx serves has under 14 days left, has expired, or fails validation for the site's name (Details shows Node's code, e.g. `ERR_TLS_CERT_ALTNAME_INVALID` for the wrong host, `UNABLE_TO_VERIFY_LEAF_SIGNATURE` for a missing chain) — what a browser would warn about | prod: certbot renewal and `docker compose logs nginx`; dev: the Dev certificate row below |
| Deploy daemon | its heartbeat is over 5 minutes old or it stopped cleanly (`not-running`), or the file is missing with no stop marker (`no-heartbeat`), or a deploy request has waited over 30 minutes | **0. Deploy daemon** above ("Deploy refused") |
| Containers | a container with restart policy always/unless-stopped (dev, prod or `ollama`) isn't running or is unhealthy (Details names it, e.g. `ollama:exited`), or the 5-minute check hasn't run for 15 minutes | `docker ps -a`; `docker logs --tail=50 <name>`; `~/logs/container-check.log`; `crontab -l` for the `container-check.sh status-file` line |
| AI Lab daemon | the AI Lab daemon (`claude-lab`) hasn't updated its status for over a minute. Claude itself being stopped is fine | `systemctl --user status claude-lab`; `journalctl --user -u claude-lab -n 50`; RUNBOOK §9 |
| Log rotation | the 03:17 ops log rotation failed or hasn't run for 26 hours | `~/logs/log-rotate.log`; `crontab -l` for the `rotate-ops-logs.sh` line |
| Settings (env vars) | a required var is missing, no email login is set, a group is half set (Details names the vars), or `SERVICE_JWT_SECRET` equals `JWT_SECRET` | `redact_env` on the `.env` (CLAUDE.md), then the backend's `environment:` block in `docker-compose.yml`; a change needs `docker compose up -d backend`. Optional vars listed as not set are fine |
| Security (login alerts) | the last login alert couldn't be sent by webhook or email (`alert-failed`), the webhook failed and the alert went by email (`webhook-failed`, Details shows e.g. `webhook error: timeout`), `SECURITY_WEBHOOK_URL` is set but not usable (`webhook-invalid`), or nothing can send (`no-channel`). Failed attempts alone never turn it red; Details shows the 24-hour counts and the last one | [§13 Login security alerts](#13-login-security-alerts-684); `docker compose logs backend \| grep '\[security-alert\]'` |
| Dev certificate renewal (dev only) | the 04:17 renew failed (Details names the step), hasn't run for 26 hours, or under 14 days are left | `~/logs/dev-cert-renew.log`; `bash scripts/infra/dev-cert.sh status` |

Grey **No information** is not a failure: there is nothing to read yet. Examples: the backup status file appears once a release puts this code in the prod checkout and the 02:00 backup has run; the dev certificate row after the next renew; **Containers** and **Log rotation** until a clean prod deploy of `main` has installed their cron lines (`[deploy:ops-crons] status=ok`), then the next 5-minute check or 03:17 run. There is no health monitor row: the old `monitor.sh` cron monitor targeted the pre-Docker setup and was removed in #671. This page's Server, Storage and Containers rows, Glances with Home Assistant (#348) and Docker's restart policy cover what it did. **AI blog drafts** is grey until the first run after it was switched on, then shows the last run (see [§11](#11-nightly-ai-blog-drafts-605)). **Workspace routines** shows the routines job's last run: it also runs at every backend start, so it fills in after a deploy (see [§12](#12-workspace-routines-552)). The **Server** card shows the whole server's CPU, load, memory, swap and uptime, read live from `/proc`. The dashboard warns on Server memory (≥ 90% used: `docker stats --no-stream` for the biggest container, then restart it), Server swap (≥ 50%) or Server load (5-minute load ≥ 2 per core: `top`, `docker stats`). A boot in the last 24 hours is highlighted but doesn't warn; check `journalctl -b -1 -n 50` for why it rebooted. The route logs `[stats/system] alert` with the figures. Storage figures are cached for 5 minutes. "N unreadable, not counted" under Uploads means folders the backend couldn't read (check their ownership). The routes log `[stats/jobs] job not ok`, `[stats/jobs] certificate probe failed` and `[stats/storage] part failed`, each with the reason.

---

### 2. Check logs

SSH into the server first:

```bash
ssh ak-home-server
cd ~/MyPortfolioSite
```

Then:

```bash
# Backend logs (prod)
docker compose logs --tail=100 backend

# Nginx logs (prod)
docker compose logs --tail=100 nginx

# Dev backend logs
cd ~/MyPortfolioSite-dev
docker compose logs --tail=100 backend
```

If containers are not running, see **Restart services**.

#### Host log files and rotation (#559)

| Log | Written by | Rotated |
|---|---|---|
| `~/logs/dev-deploy.log`, `~/logs/prod-deploy.log` | `deploy.sh`, plus `switch-branch.sh` via the `.ps1` wrappers | At the **start of each deploy**, if over 5 MB |
| `~/logs/server-update.log`, `~/logs/container-check.log`, `~/backup.log`, `~/offsite-sync.log` | cron / ops scripts | Daily at 03:17 by `scripts/ops/rotate-ops-logs.sh` (cron), if over 5 MB |
| `~/logs/log-rotate.log` | the rotation cron itself | same as above |

- **Kept:** 5 old copies. `<log>.1` is plain text (the admin deploy-history view reads it after a rotation); `<log>.2.gz` … `<log>.5.gz` are compressed. Nothing older is kept.
- **Deploy logs are never rotated mid-deploy:** only `deploy.sh` and the wrappers rotate them, before the run writes anything. The admin console's live stream follows the rotated file (`[deploy-stream] Log rotated …` in the backend log).
- Each rotation logs one line: `[deploy:log-rotate] step=… rotated file=… size=…` in the deploy log, or `[log-rotate] …` in `~/logs/log-rotate.log`.

```bash
# Read the previous deploy runs after a rotation
less ~/logs/dev-deploy.log.1
zless ~/logs/dev-deploy.log.2.gz
zgrep -n "DEPLOY FAILED" ~/logs/prod-deploy.log.*.gz

# A clean prod deploy of main installs this line and the container status line (#606,
# install_ops_crons: [deploy:ops-crons] status=ok). By hand, from the PROD checkout
# (the dev checkout switches branches):
bash ~/MyPortfolioSite/scripts/ops/rotate-ops-logs.sh --install-cron
crontab -l | grep rotate-ops-logs     # expect the 03:17 line

# Rotate ops logs now (safe to repeat; under-threshold files are skipped).
# Each run writes ~/logs/log-rotate-status.json for the Stats page
bash ~/MyPortfolioSite/scripts/ops/rotate-ops-logs.sh

# Container status for the Stats page: check now, or install the 5-minute line by hand
bash ~/MyPortfolioSite/scripts/ops/container-check.sh status-file; cat ~/logs/containers-status.json
bash ~/MyPortfolioSite/scripts/ops/container-check.sh --install-cron
```

#### Server log age limit (#717)

`/privacy/` promises that server logs (nginx's access log and the backend's request lines: IP address, page, browser) are kept for **up to 30 days**. They live in Docker's `json-file` logs (`x-logging` in `docker-compose.yml`: 20 MB × 5 files per container), which have no age option and are root-only under `/var/lib/docker/containers`, so they can't be trimmed without sudo. A container's log is deleted with the container, though, and every deploy recreates all of them (`docker compose down` + `up`).

So `scripts/ops/log-retention.sh` keeps every container of `portfolio_prod` and `portfolio_dev` younger than the limit, by its creation time (a log can't hold a line older than its container): from **28 days** (two nights' margin) it recreates that project from its own compose file and `.env` (`docker compose up -d --force-recreate --no-build`, keeping nginx's `DEPLOY_VERSION`), as a deploy would, minus the build. It loads `.env` exactly as `deploy.sh` does (`load_env` from `deploy-lib-env.sh`: values verbatim, so a `$` or ` #` in a password is kept; compose's own parser would cut it). Before recreating, it compares `docker compose config --hash '*'` with each running container's `com.docker.compose.config-hash` label: if `.env` or the compose file changed since the last deploy, it refuses (`config changed since last deploy`) and recreates nothing. After recreating, it waits up to 3 minutes for every service to be running and the backend healthy. One-off containers (`docker compose run`, label `com.docker.compose.oneoff=True`) never trigger a recreate. The site is down for about 30 seconds while it does this, at 03:17, and only after 28 days without a deploy. It reads no log content, and looks only at containers labelled with those two compose projects and named `<project>-…`: never Ollama, the Claude session, Home Assistant or anything else.

`rotate-ops-logs.sh` runs `log-retention.sh enforce` every night (the existing 03:17 cron, from the prod checkout, covering prod and dev). A failure makes that run fail, so the Stats page's **Log rotation** row goes red. No sudo and no new cron line.

```bash
# How old is each portfolio container? (read-only; exit 1 if any is over 30 days)
bash ~/MyPortfolioSite/scripts/ops/log-retention.sh check

# What would tonight's run do? (changes nothing)
bash ~/MyPortfolioSite/scripts/ops/log-retention.sh enforce --dry-run

# Last night's lines
grep '\[log-retention\]' ~/logs/log-rotate.log | tail -20
```

Log lines: `[log-retention] ok mode=… containers=N recreated=N limit_days=30 recreate_after_days=28` when all is well; `WARN name=… age_days=…` from 28 days; `recreate project=…` and `recreated project=…` when it acts; `FAIL …` with a reason otherwise:

| `FAIL` reason | Meaning | Fix |
|---|---|---|
| `name=… age_days=… limit_days=30` | A container is over the limit (logged before the recreate fixes it, or on `check`) | Nothing if the run then says `recreated`; else see the lines below it |
| `reason=compose-up-failed` | The recreate failed; compose's own output is above it, prefixed | `docker compose -p <project> ps`; run a deploy for that environment |
| `reason=compose-file-missing` / `no-compose-dir` | The compose file the containers were made from is gone | Run a deploy for that environment |
| `reason=config-changed-since-deploy service=…` | `.env` or the compose file changed since the last deploy, so a recreate would start a config nobody has tested; nothing was recreated | Run a deploy for that environment (it validates, health-checks and can roll back) |
| `reason=env-missing` / `compose-config-failed` | No `.env` in the compose folder, or compose can't read its config | Fix the checkout; run a deploy |
| `reason=unhealthy-after-recreate … <name>:<state>` | After the recreate a service isn't running, or the backend isn't healthy, within 3 minutes. **The site may be down**, and the Stats page with it, so this line (in `~/logs/log-rotate.log`) and the exit code are the record; `container-check.sh status-file` also reports the container as a problem within 5 minutes (`~/logs/container-check.log`) | `docker compose -p <project> ps`, `docker compose -p <project> logs --tail=50 backend`; run a deploy |
| `reason=old-one-off age_days=…` | A leftover one-off container (`compose run`) is over the limit; it is never recreated | `docker rm <name>` |
| `reason=still-old-after-recreate` | A service container the recreate didn't replace | `docker rm <name>`; run a deploy |
| `reason=docker-unreachable` | Docker isn't answering | `sudo systemctl status docker` |

Settings (env, for a manual run): `LOG_MAX_DAYS` (30), `RECREATE_AFTER_DAYS` (28, must be below the limit), `LOG_RETENTION_PROJECTS` (`portfolio_prod portfolio_dev`), `LOG_RETENTION_WAIT` (180 s to wait for a healthy stack), `LOG_RETENTION_POLL` (5 s). If you change the limit, change `/privacy/` in the same PR (`test-log-retention.sh` checks they match). `RECREATE_AFTER_DAYS=0` with `LOG_RETENTION_PROJECTS=portfolio_dev` recreates the dev containers now, to try it on dev.

The database side (login activity 90 days, rate-limit rows about 3 hours, browser error reports 30 days) is kept by the backend's hourly `[retention]` job (`backend/utils/dataRetention.js`): `docker compose logs backend | grep '\[retention\]'`.

A failed deploy copies the last 30–50 nginx and backend log lines into the deploy log; those copies go through `mask_ips` (`deploy-lib-health.sh`), so they hold no IP addresses and the 30-day limit on `/privacy/` stays true.

---

### 3. Restart services

On the server:

```bash
# Prod stack
cd ~/MyPortfolioSite

# Restart just backend
docker compose restart backend

# Restart just nginx
docker compose restart nginx

# Restart whole stack (backend + nginx + postgres)
docker compose up -d --build
```

Dev server equivalent:

```bash
cd ~/MyPortfolioSite-dev

docker compose restart backend
# or full stack
docker compose up -d --build
```

If `up -d --build` fails, run `docker compose ... logs` and `docker compose ... ps` to see which container is unhealthy.

---

### 4. Deploy new version to prod

From Windows:

```powershell
# From repo root on your Windows machine
.\scripts\deploy\prod-deploy.ps1
```

This will:

- SSH into `ak-home-server`
- Pull the latest `main`
- Rebuild images and restart the prod stack
- Apply schema (idempotent)
- Run automated backend tests and regression checks as part of the deploy (see **docs/TESTING.md**)

If the script reports a failure, it will roll back; check the backend logs on the server.

#### The deploy report email (#689)

Every dev and prod deploy ends by emailing its report to `ADMIN_EMAIL`, whatever the verdict:

| Subject | Means |
|---|---|
| `✅ <env> deploy COMPLETE — <branch>@<sha>` | Every check passed; the commit is serving |
| `❌ <env> deploy FAILED — <branch>@<sha>` | A check failed and nothing was rolled back (or the rollback failed too) |
| `↩️ <env> deploy ROLLED BACK <from> → <to>` | A check failed; `<to>`, the previous commit, is serving again |

The body has the start and finish time (UK), the duration, every `[deploy:…]` line (the same rows as the report box), the run's warnings and failures (`[WARN]` / `[ERROR]` / `[FAIL]` lines and failed test names, first 100) and next steps the deploy printed, e.g. `sudo systemctl restart deploy-daemon` after `[deploy:daemon-install] restart=needed`. The full log stays on the server: `~/logs/{dev,prod}-deploy.log`.

On prod the email is also the **mail delivery check**: no email after a prod deploy means magic-link and alert mail are broken too. The deploy log says why:

```bash
# The report email's status line from the last runs (dev: dev-deploy.log)
grep '\[deploy:report-email\]' ~/logs/prod-deploy.log | tail -3
# expect: [deploy:report-email] step=… status=ok verdict=COMPLETE
# skipped reason=no-backend: the deploy failed before any backend ran; the log is the record
# skipped reason=off / failures-only: DEPLOY_REPORT_EMAIL is turned down
# failed reason=invalid_grant…: renew the Outlook token (§6)
```

It never changes the verdict or the exit code, and dry runs never mail. **Turning it down** (if dev mail gets noisy): set `DEPLOY_REPORT_EMAIL` in that environment's `.env` (`micro ~/MyPortfolioSite-dev/.env`) to `failures` (FAILED and ROLLED BACK only) or `off`; `all` is the default. The next deploy reads it, no restart needed. Leave prod on `all`, or you lose the mail check on clean deploys.

---

### 5. Run regression tests manually

On the server (dev stack):

```bash
cd ~/MyPortfolioSite-dev
bash scripts/tests/test-regression.sh \
  --base-url https://dev.andykeys.me:3001 \
  --resolve dev.andykeys.me:3001:127.0.0.1 \
  --compose-file docker-compose.yml \
  --service backend \
  --insecure
```

The auth checks use a scoped test-runner token minted in the backend container (#615). `[INFO] test-runner token minted` means they ran; `test-runner tokens are off on this site` (prod default) means they were skipped and the run checked the token is refused; `[WARN] Could not mint a test-runner token — … (reason)` means `SERVICE_JWT_SECRET` is unset or equals `JWT_SECRET` (check with `redact_env`), or the container is older than #615. The backend logs each refusal as `[auth/service] service token rejected — scope=… route=… reason=…`:

```bash
docker compose -f ~/MyPortfolioSite-dev/docker-compose.yml logs backend --since 30m | grep '\[auth/service\]'
```

On the server (prod stack, only if needed and safe):

```bash
cd ~/MyPortfolioSite
bash scripts/tests/test-regression.sh \
  --base-url https://andykeys.me \
  --resolve andykeys.me:443:127.0.0.1 \
  --compose-file docker-compose.yml \
  --service backend
```

`--resolve` is needed because the server cannot reach its own public hostnames. Leave `--insecure` off for prod, so a bad certificate fails the run.

For a specific PR, run its PowerShell smoke test from Windows against dev (see **docs/TESTING.md** and `scripts/tests/Test-PR<N>.ps1`).

---

### 6. Renew the Outlook OAuth2 refresh token

**When:** Magic link emails stop arriving. Backend logs show `invalid_grant` or `AADSTS70000`. This happens because:

- Microsoft invalidates refresh tokens after **90 days of inactivity**
- Refresh tokens are also invalidated immediately if the **client secret is rotated** in Azure

**Symptom in logs:**

```bash
ssh ak-home-server
docker compose -f ~/MyPortfolioSite/docker-compose.yml logs backend --tail=50 | grep -i "auth/email\|invalid_grant\|oauth"
# Look for: invalid_grant or AADSTS700082
```

**Fix — must run on your Windows machine (needs a browser for the OAuth flow):**

```powershell
# On Windows, in the MyPortfolioSite repo root
node scripts/generate-outlook-refresh-token.js
```

You'll be prompted for your Azure app's CLIENT_ID, CLIENT_SECRET (the _value_, not the ID), and your Outlook email. The script opens a browser, you authorise, and it prints the new values. The token carries `Mail.Send` and `Mail.Read` (the Trips mail check, §16), so put it on **dev as well as prod**:

```text
OUTLOOK_CLIENT_ID=...
OUTLOOK_CLIENT_SECRET=...
OUTLOOK_REFRESH_TOKEN=...
OUTLOOK_EMAIL=...
```

**Update prod and restart:**

```bash
ssh ak-home-server
micro ~/MyPortfolioSite/.env
# Update OUTLOOK_REFRESH_TOKEN (and OUTLOOK_CLIENT_SECRET if you rotated it)

# Full restart required — `restart` alone doesn't reload .env
cd ~/MyPortfolioSite
docker compose down
docker compose up -d

# Verify — send a test magic link and check logs
docker compose logs -f backend | grep -i "auth/email"
```

**If the script fails with `invalid_client`:** You used the Client ID instead of the Client Secret Value. Go to Azure Portal → App registrations → your app → Certificates & secrets → copy the **Value** column (not the ID column). If the secret has expired, create a new one there first.

**Token lifetime:** Microsoft's refresh tokens for personal accounts last 90 days from last use. Using magic links regularly resets the clock. If the site goes unused for 90 days, a new token will be needed.

### 7. Install OS updates on the server

```powershell
# From repo root on your Windows machine
.\scripts\ops\server-update.ps1 -DryRun          # list pending updates, install nothing
.\scripts\ops\server-update.ps1                  # upgrade, clean up, reboot if required (no prompt)
.\scripts\ops\server-update.ps1 -Yes:$false      # ...but ask before installing
.\scripts\ops\server-update.ps1 -Reboot:$false   # ...but only report a needed reboot
```

Runs `apt-get update` then `apt-get upgrade --with-new-pkgs` over SSH (`sudo` may ask for your server password). By default it installs without asking and removes unused packages (`-Autoremove:$false` keeps them). It keeps existing config files and lists anything held back so it isn't silently missed. Snap packages (including certbot) aren't covered, because `snapd` refreshes them automatically.

- **Docker engine updates** (`docker-ce`, `containerd.io`) restart the daemon, so prod and dev drop for a few seconds. The script warns first, and containers come back on their own (`restart: always`).
- **Reboot required?** The script reboots the server straight away unless you pass `-Reboot:$false`. This includes a reboot still pending from an earlier update, even if nothing new was installed. Prod is down for a minute or two. The script waits for the server to come back and checks its containers (below); then do step 1 above. The server then waits at the disk-unlock prompt, so SSH on port 22 refuses connections and the site stays down until you unlock it through Dropbear (`docs/INFRASTRUCTURE.md`). The Claude Code session comes back on its own after the unlock (§9).
- **NVIDIA driver updates (#651).** If `nvidia-*` packages are in the upgrade the script warns that GPU containers (Ollama) may not start until a reboot. After upgrading it runs `container-check.sh nvidia`: if the loaded kernel module's version differs from the installed driver's (`/proc/driver/nvidia/version` vs `modinfo nvidia`; `nvidia-smi` then fails with "Driver/library version mismatch"), or `/run/nvidia-persistenced/socket` is missing while it is expected (see below), it logs `[server-update] nvidia-check REBOOT NEEDED for GPU containers: <why>` and reboots (unless `-Reboot:$false`).
- **Container check (#651).** Last, `scripts/ops/container-check.sh containers` (copied over with the script) lists every container with restart policy `always` or `unless-stopped` that isn't `running`, waiting up to a minute for any still starting: `[server-update] container-check FAIL name=<n> state=<s> policy=<p> error=<last start error>`, plus a reboot hint when the error is a GPU one. The script then exits 3 and says so in red. All running: `container-check ok containers=<n>`. After a reboot the PowerShell script waits up to `-PostRebootWaitMinutes` (default 15) for SSH to come back (unlock the disk via Dropbear in that time), then runs the same check with a 2-minute wait; if the server isn't back by then it prints the command to run by hand. `-DryRun` runs both checks too. Run them yourself any time on the server: `bash ~/MyPortfolioSite/scripts/ops/container-check.sh containers` (or `nvidia`); both are read-only.
- **Ollama pinned tag, one-time step after #651 is on the server:** `docker tag ollama/ollama:latest ollama/ollama:0.31.2` (no effect on the running container). Without it a deploy can't recreate a missing `ollama` container (`reason=image-missing`). Details: `docs/INFRASTRUCTURE.md` → Container.
- **Dropped connection (#658 review):** a reboot is recognised only from the remote script's own exit code 10, or from ssh's 255 followed by a changed boot ID (`/proc/sys/kernel/random/boot_id`, read before and after). A 255 with the same boot ID, no boot ID beforehand, or a server that doesn't answer within the wait is reported as a red failure (exit 255), never as success: rerun the script after checking `~/logs/server-update.log`.
- **nvidia-persistenced socket:** a missing socket only asks for a reboot when the service is enabled/static or active (or failed), NVIDIA packages were upgraded in this run, or the version check also failed. With the service disabled or masked it logs `nvidia-check note: … not expected, no reboot`.
- **Updating Ollama** isn't part of this script: it is a deliberate step (`docs/INFRASTRUCTURE.md` → "Updating Ollama"). Deploys never pull its image.
- **Log:** `~/logs/server-update.log` on the server.

### 8. Rotate secrets

**When:** a secret may have leaked (see the 2026-12-20 incident in `docs/INCIDENTS.md`), someone who had access should lose it, or as routine hygiene. If `.env` leaked, rotate **everything** in it. Rotate prod and dev separately, with different values; dev is LAN-only, so it only needs its shared third-party credentials updated.

**1. Generate random values** (run once per environment):

```bash
# On the server (bash)
for n in JWT_SECRET SERVICE_JWT_SECRET SERVICE_KEY DB_PASSWORD; do echo "$n=$(openssl rand -hex 32)"; done
```

```powershell
# Or on Windows (PowerShell)
foreach ($n in 'JWT_SECRET','SERVICE_JWT_SECRET','SERVICE_KEY','DB_PASSWORD') { $b = [byte[]]::new(32); [Security.Cryptography.RandomNumberGenerator]::Fill($b); "$n=" + [Convert]::ToHexString($b).ToLower() }
```

**2. Rotate third-party credentials.** Create the new one, then **delete the old one at the provider**. Replacing it in `.env` alone leaves a stolen copy working.

| Variable | Where |
|---|---|
| `ANTHROPIC_API_KEY` | Claude Console → API keys (check Usage for unexpected spend) |
| `GITHUB_TOKEN` | GitHub → Settings → Developer settings → Personal access tokens (fine-grained, public repos read-only); check Settings → Security log |
| `GITHUB_READ_TOKEN` | GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens. Repository access: only `AndyRKeys/MyPortfolioSite`; permissions Issues, Pull requests and Metadata, all **Read-only** (Metadata is mandatory), plus Commit statuses **Read-only** if wanted, nothing else. Check runs on this public repo are readable without an extra permission (fine-grained tokens may not offer a Checks permission). Used only by the AI Lab GitHub card (#654). **Set it on both dev and prod:** unset, the card reads GitHub unauthenticated, and those 60 requests an hour per IP are shared with the public homepage GitHub widget (one refresh can use up to 32), so the backend warns at startup. When the budget runs out the card keeps a rate-limited view for 10 minutes. **Also add Dependabot alerts: Read-only** (`vulnerability_alerts=read`) for the AI Lab Security alerts card (#695). That card needs the token: unset it says "not set" and never asks GitHub; with a token missing that permission (or with Dependabot alerts off for the repo) GitHub answers 403/404 and the card says the token cannot read alerts. Check after adding it: the card lists the open alerts, or `docker compose logs backend \| grep '\[ai-lab/dependabot\]'` shows `served` with `state: "ok"` (`no_access` means the permission is still missing). Prod's token has it (2026-12-26); dev's token is empty |
| `OUTLOOK_CLIENT_SECRET` | Azure Portal → App registrations → _All applications_ → the app → Certificates & secrets. Copy the **Value** column; deleting the old secret also invalidates refresh tokens issued with it |
| `OUTLOOK_REFRESH_TOKEN` | §6 above (`node scripts/generate-outlook-refresh-token.js` on Windows, with Docker Desktop stopped so port 3001 is free) |
| `SMTP_PASS` | Mail provider → app passwords |
| `ERROR_WEBHOOK_URL` | Delete and recreate the webhook (Discord/Slack) |
| `SECURITY_WEBHOOK_URL` | Home Assistant → Settings → Automations → the login alert automation → its Webhook trigger: set a new webhook ID (the old URL stops working at once), then put the new URL in `.env` and `docker compose up -d backend` (§13) |

`unauthorized_client … not enabled for consumers` from the Outlook script means the wrong ID was entered, or the app is in another directory or doesn't allow personal accounts. Use the **Application (client) ID** (it should match `grep ^OUTLOOK_CLIENT_ID= .env`), check _Switch directory_, and on the app's Overview check that _Supported account types_ includes personal Microsoft accounts.

**3. Change the DB password first**, then `.env`:

```bash
cd ~/MyPortfolioSite
docker compose exec postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
# at the =# prompt:
#   ALTER ROLE CURRENT_USER WITH PASSWORD '<new DB_PASSWORD>';
#   \q
```

**4. Update `.env`, remove stale backups, apply:**

```bash
micro ~/MyPortfolioSite/.env        # replace each value; no quotes or spaces around them
rm ~/MyPortfolioSite/.env.bak*       # old backups still hold the old secrets
cd ~/MyPortfolioSite && docker compose up -d   # `restart` does NOT reload .env
docker compose ps                    # all Up/healthy
docker compose logs backend --tail=40   # no "password authentication failed" / "invalid_grant"
```

**5. Verify:** `/api/health` returns 200 (it queries the DB); log in again (the new `JWT_SECRET` ends every session); request a magic link (Outlook); send a contact-form test. Any service tokens made with `scripts/ops/generate-service-token.js` must be regenerated after `SERVICE_JWT_SECRET` changes. The regression runner reads `SERVICE_KEY` from the container and mints its 30-minute test-runner token there from `SERVICE_JWT_SECRET` on every run (#615), so it needs nothing. Keep `SERVICE_JWT_SECRET` different from `JWT_SECRET`: equal (or unset), service tokens are refused, the Settings row is red and the regression run skips its auth checks with `Could not mint a test-runner token`.

### 9. Claude Code session on the server (#641)

Claude Code runs on the server in a tmux session named `claude`. A user-level systemd service recreates it at every boot. That happens once the disk has been unlocked through Dropbear (`docs/INFRASTRUCTURE.md`): nothing on the server starts before then.

| Mode | What runs | How you use it |
|---|---|---|
| `remote` (default) | `claude remote-control --permission-mode auto --spawn same-dir` | From **claude.ai/code** or the **Claude app**, no SSH needed. Sessions run in `~/MyPortfolioSite-dev` |
| `terminal` | `claude --continue` (plain `claude` if that folder has no conversation yet) | Over SSH: `tmux attach -t claude`, or `.\scripts\ops\claude-session.ps1` from Windows |

Either way the session lives in tmux, so a dropped SSH connection only detaches you. Detach on purpose with **Ctrl+B, then D**. When Claude exits, the tmux window stays open as a plain shell and shows the command to run it again.

**Install (one-time; also to change settings):** run it as your user, not with sudo. It asks for your sudo password only to turn on linger, which lets user services start at boot without a login.

```bash
bash ~/MyPortfolioSite-dev/scripts/setup/install-claude-session.sh                  # remote, auto
bash ~/MyPortfolioSite-dev/scripts/setup/install-claude-session.sh --mode terminal  # SSH use only
# other options: --permission-mode default|acceptEdits|plan|dontAsk, --spawn worktree|session, --dir DIR,
#                --startup-prompts off (#660), --no-start
# expect, last line: [claude-session-install] done. ...
```

It installs a copy of the launcher in `~/.local/lib/claude-session/` (outside every checkout, so a branch switch in the dev repo can't change what runs at boot), the settings in `~/.config/claude-session/config`, and `~/.config/systemd/user/claude-session.service`. Re-running it is safe. **New settings apply the next time the session starts:** after a reboot, or once you exit the running session and start it again. The installer never kills a running session, and neither does stopping or restarting the unit (`KillMode=process`).

- **`bypassPermissions` is refused** by the installer and the launcher. With Remote Control, anyone signed in to the Claude account gets an agent on this server; `auto` still blocks risky actions.
- **`--spawn` is always passed.** Without it, Remote Control asks which spawn mode to use the first time it runs in a folder, and at boot nobody is there to answer. With `same-dir`, sessions work in the dev checkout itself. A dashboard deploy of another branch runs `switch-branch.sh`, which hard-resets that checkout, so commit or push work from a Claude session before deploying. `--spawn worktree` gives each session its own git worktree instead.
- Remote Control needs the server's Claude Code to be signed in to your claude.ai account (`claude` → `/login`).

**Check it:**

```bash
tmux ls                                                    # expect: claude: 1 windows ...
systemctl --user status claude-session --no-pager          # expect: active (exited) — normal for this unit
journalctl -t claude-session -n 20 --no-pager              # every start, skip and exit, with mode and reason
# expect e.g.: [claude-session] started session 'claude' in /home/modnar3/MyPortfolioSite-dev mode=remote ...
loginctl show-user "$USER" -p Linger                       # expect: Linger=yes
```

**Start it by hand** (after you've exited it, or if Remote Control dropped):

```bash
~/.local/lib/claude-session/claude-session-launch.sh       # starts it, or says "already running — left alone"
```

```powershell
.\scripts\ops\claude-session.ps1              # from Windows: start if needed, then attach
.\scripts\ops\claude-session.ps1 -StartOnly   # start if needed, don't attach
```

**If it isn't running after a reboot:** read `journalctl -t claude-session -b --no-pager`.

| Log line | Meaning |
|---|---|
| No `[claude-session]` lines at all | The unit didn't run. Check `Linger=yes` and `systemctl --user is-enabled claude-session` |
| `ERROR: … not found in PATH` (exit 2) | tmux or claude isn't installed where the user manager looks (`/usr/bin`) |
| `ERROR: working directory … does not exist` (exit 3) | `DIR` in the config is wrong. Re-run the installer with `--dir` |
| `claude exited in session claude (rc=…)` | Claude started and then stopped, often because Remote Control is signed out or the network was down. `tmux attach -t claude` shows its last output |
| `main window: Remote Control refused (rc=69) … (attempt N/M, delay Ns)` | The folder was still held by a stopped server (#728); the main window is retrying (below) |
| `ERROR: … Remote Control did not start in the main window …` (exit 5) | The main window opened but Remote Control exited at once or is waiting to retry (#728); at boot the unit shows failed. The line says which |

**Wake straight after Stop (#728).** A Remote Control server that hosted a conversation doesn't deregister when it stops, whether tmux ends it (Stop Claude, closing the last window) or it gets a clean Ctrl+C: Claude Code keeps its environment so the conversation can be resumed. For about 3 minutes Anthropic's side then refuses any new server in that folder that doesn't ask to reuse it, and `claude remote-control` exits with 69. The main window's `--no-create-session-in-dir` never asks; without that flag the server finds the environment in `~/.claude/projects/<folder>/bridge-pointer.json` and reuses it. So when the main window gets 69 it runs the launcher with `--main-refused`, which at once reruns the server without `--no-create-session-in-dir` (it reuses the environment and picks up the conversation it held, so that conversation appears in the app again), then retries the first command after 90 s and 120 s while still refused (`CLAUDE_SESSION_RC69_DELAYS`, seconds), then gives up. After opening the main window, the launcher waits up to 8 s (`CLAUDE_SESSION_WAKE_CHECK_SECONDS`, 0 skips it) for the window's state in `~/.local/state/claude-session/main-claude.state` (`started N`, `retrying N DELAY` or `exited RC`) and exits 5 with the reason if Remote Control exited at once or is waiting to retry, so Wake on the AI Lab page reports it as failed. The daemon now runs the launcher without its unit's `INVOCATION_ID`, so the launcher's lines for page actions are in `journalctl -t claude-session` too, not only the last one in `journalctl -t claude-lab`. Check it:

```bash
journalctl -t claude-session -n 5 --no-pager
# expect after a Wake straight after Stop:
#   main window: Remote Control refused (rc=69) in session 'claude' — Claude Code still holds … (#728); retrying at once without --no-create-session-in-dir to reuse it (attempt 2/4, delay 0s)
#   main window: Remote Control is up in session 'claude' on attempt 2 after rc=69 (#728)
#   started session 'claude' … remote-control=up attempt=2 (reused the kept environment after rc=69, #728) primed=yes …
cat ~/.local/state/claude-session/main-claude.state   # expect: started 1 (or started 2 after rc=69)
```

**Uninstall:** `bash ~/MyPortfolioSite-dev/scripts/setup/install-claude-session.sh --uninstall`. A running session stays until you exit it. It also stops and removes `claude-lab.service` (a session it started keeps running: `KillMode=process`); `~/ai-lab-queue` is left in place. Linger is left on (`sudo loginctl disable-linger $USER` turns it off).

#### AI Lab page (#642)

The admin page **AI Lab** (`/admin/ai-lab.html`, dashboard card and sub-nav) shows whether the Claude session is up, lists the 10 most recent conversations, and has these controls: **Wake** (start the session if it isn't running, or reopen its main Remote Control window, named `main`, if Close or Resume left it running without one), **New session** (open a fresh conversation in the configured folder in its own tmux window `n-<MMDD-HHMMSS>`, starting the session if needed; in `remote` mode with `--remote-control`, so it appears in claude.ai/code), **Resume** (open one listed conversation in its own tmux window `r-<first 8 of the id>`, running `claude --resume <id>`; in `remote` mode with `--remote-control`, so it also appears in claude.ai/code) an **Open windows** list with a **Close** button per window (asks to confirm, then closes just that tmux window and the Claude conversation in it, by window id; the others keep running; closing the last one ends the session) and **Stop Claude** (a kill switch — asks to confirm, then stops the whole tmux session and every window in it; enabled only while the session is running). It never takes text from the browser: the backend can only ask the host to wake, open a new conversation, stop, or resume a conversation from the daemon's own list, and a conversation that is already open is refused. Nothing restarts a stopped session on its own — Wake or the next boot does. Titles are shown on this page only.

How it works: the backend writes a trigger file into `~/ai-lab-queue` (mounted in the backend container as `/ai-lab-queue`, env `AI_LAB_QUEUE_DIR`). The host daemon `ai-lab-daemon.sh`, run by the user unit `claude-lab.service`, takes the oldest trigger every 2 s, deletes it, checks it again and runs `claude-session-launch.sh`. It writes `status.json` every 15 s and one `results/<run_id>.json` per request (kept 24 h). The page treats the daemon as online while `status.json` is under 60 s old. Trigger files are named `<epoch-ms>-<action>-<run_id>.json`.

**Which site may use it (`ALLOW_ENVS`):** dev and prod both mount `~/ai-lab-queue`, so the daemon obeys only the sites listed in `ALLOW_ENVS` in `~/.config/claude-session/config` (default `prod`). To test the AI Lab from dev, rerun `install-claude-session.sh --allow-envs prod,dev` (plus any non-default flags you used), then rerun it without `--allow-envs` when you're done. `--refresh` never changes it, but says so when the key is missing. A refused request shows as `outcome=refused reason=requests from env=dev are not allowed (ALLOW_ENVS=prod)` in `journalctl -t claude-lab`, and the page shows "Online, but this site may not control it".

**Titles in the list (#722):** the name given with `/rename` (or `--name`), else Claude's own title, else the first prompt a person typed (one line, 120 characters), else `(untitled)`. Slash commands, including the startup prompts, don't count as a typed prompt.

**Names for new sessions (#723):** **New session** names each conversation with today's UK date and a number that starts at 1 each day, for example `2026-12-27 #1`. `/rename` replaces it. The session opened at boot or by Wake gets one too (#725). Resume and sessions started from the Claude app don't. **Open windows** shows the title of each new or resumed conversation. The last number used is in `~/.local/state/claude-session/new-count`; delete the file to start again at 1. A launch that fails can leave a gap in the numbers. If the file can't be saved, the session still starts, named with the date and time, and `journalctl -t claude-session` shows `WARN: could not save the session number`. The name is on the `started new conversation … name='…'` line.

**Auto-start (#725):** when boot or **Wake** opens the main window, the launcher also opens one conversation like **New session** does: startup prompts, a date and number name, its own `n-…` window. The main window then doesn't create its own empty session, but you can still start sessions from the Claude app (those get no startup prompts). Each such start runs one recap, which uses some of the plan's allowance. `journalctl -t claude-session` says `primed=yes`, `primed=off` (`STARTUP_PROMPTS=off`, or terminal mode) or `primed=failed` with a `WARN` line; on a failure the main window still runs, so press **New session**. Wake on a running session changes nothing.

**Startup prompts for new sessions (#660):** **New session** (launcher `--new`) starts Claude with two fixed prompts, in this order: `/superpowers:using-superpowers`, then `Familiarise yourself with the project and its key documents and recap`. They are sent together as claude's one initial prompt argument, so by the time you open the window from claude.ai/code it has loaded the skills and is reading the project or waiting with a recap. Resume and the `main` window never get them. The text is fixed in the installed launcher; the config only turns it on or off. On by default, including for an existing config without the key (`--refresh` says so). **To turn it off**, add the line `STARTUP_PROMPTS=off` to `~/.config/claude-session/config` (or rerun the installer with `--startup-prompts off`, plus any non-default flags you used); the next New session uses it, nothing needs restarting. For one launch by hand: `claude-session-launch.sh --new --startup-prompts off`. Check it with `journalctl -t claude-session -n 5 --no-pager`: `started new conversation in session 'claude' window 'n-…' … startup-prompts=2` (or `startup-prompts=off`); the same line is in `journalctl -t claude-lab` and the page's result. The text itself is never logged.

**Install:** `install-claude-session.sh` (above) now also installs `~/.local/lib/claude-session/ai-lab-daemon.sh`, the user unit `claude-lab.service` (enabled and restarted on every run; the unit has `KillMode=process`, so restarting or stopping the daemon, or a crash, never kills a tmux session it started) and creates `~/ai-lab-queue`. `--no-lab` skips all three. A deploy creates `~/ai-lab-queue` as the deploying user before `docker compose up` (`[deploy:ai-lab-queue]` line in the deploy log), so Docker never creates it root-owned; if it is owned by someone else the deploy warns with the `chown` to run. The installer exits 7 if the folder exists but isn't writable by you.

**Updates after install (#642):** you run the installer by hand once. After that, every clean **prod deploy of `main`** refreshes the installed launcher and daemon from the prod repo: `install-claude-session.sh --refresh` copies only the scripts that changed (swapped by rename, so a running copy is never half-overwritten), restarts `claude-lab` only if the daemon changed (a running Claude session is never touched), and never rewrites your settings, the units or linger, and never uses sudo. The deploy log shows `[deploy:claude-session] status=installed launcher=… daemon=… restart=done`, `status=up-to-date`, `status=skipped reason=not-on-main|not-installed`, or `status=failed rc=N` (a WARN only: the deploy has already succeeded; rerun `bash ~/MyPortfolioSite/scripts/setup/install-claude-session.sh --refresh` to see why). A plain dev deploy never refreshes it, so testing a feature branch can't change what runs at boot unless you ask (next paragraph). Deploys run under a system service with no user session; the installer points `systemctl --user` at `/run/user/<uid>` itself (linger keeps that user manager running).

**Install host scripts from a dev deploy (#652).** To try an unmerged AI Lab change without SSH, deploy the branch to dev from the Deploy page with **Install host scripts** ticked (dev only; needs the #652 deploy daemon). The confirmation names the branch. After a **clean** deploy (no rollback, regression passed or skipped by flag) `deploy.sh --install-host-scripts` runs the allowlist `HOST_SCRIPT_INSTALLERS` in `deploy-lib-checks.sh` from `~/MyPortfolioSite-dev` at the commit just deployed. Every installer that can refresh without sudo is on it (#665); today that is only `install-claude-session.sh --refresh` (same rules as above: script copies only, no sudo, `claude-lab` restarted only if the daemon changed, never the Claude session; not installed → skipped). Every other `install-*.sh` is on `HOST_SCRIPT_EXCLUDED` with its reason: `install-deploy-daemon.sh` installs only from dev or main (#629), and the certbot hooks, monitor and autostart installers need root, so run those by hand. The deploy log shows `[deploy:host-scripts] installer=claude-session branch=… sha=… status=installed|up-to-date|skipped|failed` (plus `reason=rolled-back|regression-failed|not-deployed-commit|no-installer|not-installed` when skipped). It is in the deploy report too. A failure is a WARN and never rolls back. With **Dry run** it only logs `status=dry-run` and what it would run.

**Where the installed copies came from.** Every install and refresh writes `~/.local/lib/claude-session/INSTALLED` (`installer=`, `branch=`, `commit=`, `installed_at=`, `source=`) and a copy to `~/deploy-queue/.host-scripts`. Both Deploy pages show **Host scripts: installed from `<branch>` @ `<sha>`**, as a warning while that isn't `main`. If a refresh stops after replacing a copy (a failed `bash -n`, swap or `claude-lab` restart), the record says `state=partial` and the page shows **partly installed**, a warning even on `main`. Rerun the refresh from a good checkout to fix it. **Those copies keep running, even after a reboot, until main is reinstalled.** To go back: deploy dev's `dev` branch with **Install host scripts** ticked, wait for the next prod deploy of `main` (`refresh_claude_session`), or run `bash ~/MyPortfolioSite/scripts/setup/install-claude-session.sh --refresh` from the prod checkout on `main`. If the page shows an out-of-date install, the installer could not write `~/deploy-queue/.host-scripts` (it logs a WARN); check `cat ~/.local/lib/claude-session/INSTALLED`.

```bash
systemctl --user status claude-lab --no-pager        # expect: active (running)
journalctl -t claude-lab -n 20 --no-pager            # started / running / finished / refused lines, with run_id and reason
jq .session ~/ai-lab-queue/status.json               # expect: {"name":"claude","running":true,"windows":[...]}
ls -l ~/ai-lab-queue ~/ai-lab-queue/results          # owned by your user; one result file per request
```

| Page or log shows | Meaning and fix |
|---|---|
| "Offline (missing)", or `409 The AI lab daemon is not running` | No `status.json`: `claude-lab` isn't running. `systemctl --user status claude-lab`, then `journalctl -t claude-lab -b`. Re-run the installer to reinstall and restart it |
| "Offline (stale)" | `status.json` is over 60 s old: the daemon stopped or hangs. While it is stale, Wake, New session, Resume, Close and Stop Claude answer `409 The AI lab daemon is not running`. Restart: `systemctl --user restart claude-lab` (a running Claude session is not touched) |
| "Offline (invalid)" | `status.json` exists but is unreadable or not valid JSON (half-written by a crash, or edited by hand). `jq . ~/ai-lab-queue/status.json` shows the error; check the file is owned by your user and the disk isn't full, then `systemctl --user restart claude-lab` (it rewrites the file within 15 s) |
| "Not configured" / `503 Queue not configured` | `/ai-lab-queue` isn't mounted in the backend. Check `AI_LAB_QUEUE_DIR` and the volume in `docker-compose.yml`, then redeploy |
| `FATAL: … missing or not writable` (exit 3, `[ai-lab-daemon]`) | The folder is missing or owned by root (Docker made it). `sudo chown -R $USER:$USER ~/ai-lab-queue`, then `systemctl --user restart claude-lab` |
| Resume answers 404 "Session not in the recent list" | The id isn't in the daemon's fresh list (older than the newest 10, or the page is out of date). Reload the page |
| Resume answers 409 "already open", or `refused … reason=that conversation is already open` | That conversation is running in an `r-<id8>` tmux window, in another `claude --resume` process, or in any live Claude process that lists it in `~/.claude/sessions/<pid>.json` (a terminal session, or one the main window's Remote Control server started, too). A conversation that has just ended shows **Resume** straight away (#727). Use the open copy instead (`tmux attach -t claude`, the terminal it runs in, or claude.ai/code); a session file only counts while its process is alive |
| After Wake, the Claude app can't start conversations; the `main` window is a plain shell and `journalctl -t claude-session` shows `claude exited in session claude (rc=69, mode=remote)` | Claude Code still holds the folder for the stopped Remote Control server's kept environment ("This folder is already served by a terminal `claude remote-control`"), for about 3 minutes after **Stop Claude** or closing the last window (#728). Wake handles it (see *Wake straight after Stop* in §9 above), so this means every retry was refused: the journal has `ERROR: main window: Remote Control still refused (rc=69) … gave up`. Wait a few minutes, then **Stop Claude** and **Wake**; or rerun the command the `main` window prints |
| Wake fails with "Remote Control did not start in the main window yet: … (rc=69, #728). It retries by itself" (launcher exit 5) | The stopped server's environment couldn't be reused, so the window waits and retries (90 s, then 120 s). `journalctl -t claude-session -f` shows each try, and `cat ~/.local/state/claude-session/main-claude.state` says `started 3` (or `started 4`) once one runs. The page's **Remote Control** indicator may already show on while it waits (it matches the window's command line). Nothing to do unless it gives up |
| Wake fails with "Remote Control in the main window exited straight away (rc=N)" (launcher exit 5) | `claude remote-control` stopped within the Wake check for a reason other than #728, often signed out or no network. `tmux attach -t claude` shows its last output |
| `refused … reason=request is too old` | The daemon was down when you clicked; triggers over 10 minutes old are refused. Click again |
| No result within 60 s on the page | The request may still run. Check `journalctl -t claude-lab`, and `ls ~/ai-lab-queue/results` |

Every request is logged by the backend as `[ai-lab] queued … run=… ` and audited (`ai_lab.wake`, `ai_lab.new`, `ai_lab.resume`, `ai_lab.close`, `ai_lab.kill`) with run and session ids only. Neither side logs titles.

---

### 9. Re-process media stuck at "pending" (#634)

Before #634, a photo or video added in the travel editor could finish processing before the memory was saved. Its `post_media` row then stayed `pending` for good, with no thumbnail (public cards fall back to the original), and portrait photos were written sideways. Saves now pick up finished uploads, but rows left behind need one run of `scripts/reprocess-stuck-media.js`. It only looks at rows still `pending` (by default for more than 15 minutes, so uploads the worker is busy with are left alone), and for each upload it:

- marks it `ready` if its WebP (or video `.jpg`) derivatives are already on disk,
- processes it again with the worker's code if only the original is there (needed for photos written sideways before #634: a re-run writes them upright),
- marks it `error` if the original file is gone (the admin **Retry** can't help those either).

Safe to run again. Run it on dev first, after the #634 release is deployed there; then on prod.

```bash
# Dev: list what it would do, changing nothing
cd ~/MyPortfolioSite-dev
docker compose exec backend node scripts/reprocess-stuck-media.js --dry-run
# expect: one line per stuck upload, then
#   [media-reprocess] done — found=N ready_from_disk=N reprocessed=N failed=0 missing_original=N skipped=0 dry_run=yes

# Dev: fix them (exit code 1 if any failed or had no original; those are listed as [FAIL])
docker compose exec backend node scripts/reprocess-stuck-media.js
# expect: [media-reprocess] done — found=N … dry_run=no

# Check nothing old is left pending
docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
SELECT media_status, count(*) FROM post_media
WHERE media_url LIKE '/uploads/original/%' AND created_at < NOW() - interval '15 minutes' GROUP BY 1;
SQL
# expect: no "pending" line (ready / error only); a second dry run says found=0

# Prod: the same from the prod checkout and database
cd ~/MyPortfolioSite
docker compose exec backend node scripts/reprocess-stuck-media.js --dry-run
docker compose exec backend node scripts/reprocess-stuck-media.js
docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
SELECT media_status, count(*) FROM post_media
WHERE media_url LIKE '/uploads/original/%' AND created_at < NOW() - interval '15 minutes' GROUP BY 1;
SQL
```

Use `--older-than <minutes>` to change the 15-minute age. The script leaves `ready` rows alone, so a photo that was processed before #634 and came out sideways stays sideways: remove it and add it again in the travel editor.

**Logs to grep** (`docker compose logs backend`): `[media] update matched 0 rows — media_url=…` (a job finished before its row existed; the editor save then logs `[media] pending upload already processed — marked ready from disk`), `[media] reconcile — post=… pending=N marked_ready=N`, `[mediaProcessor] job failed` (with `killed: true` when ffmpeg hit its timeout).

### 10. pg-boss 12 and Node 26: first deploy, rollback, old schema (#640)

#640 moved the backend image to Node 26 LTS and pg-boss from 10 to 12. pg-boss can't migrate its v10 schema (`pgboss`, version 24), and the v10 backend can't use a newer one. So pg-boss 12 creates its own schema, `pgboss_v12`, on the first boot after the deploy, and leaves `pgboss` exactly as it was. On every boot the backend copies any v10 jobs that never finished (queued, waiting to retry, or cut off by the deploy's restart) into the new queue, keeping their ids, and marks them `cancelled` in `pgboss`. No manual step is needed: uploads queued just before the deploy are processed after it.

**Logs to grep** (`docker compose logs backend | grep '\[boss\]'`), first boot on dev or prod:

```text
[boss] starting pg-boss 12.43.0 — schema pgboss_v12 vnone, v10 schema pgboss v24 found (left as is; its unfinished jobs are copied over)
[boss] pg-boss started — schema pgboss_v12 created at v49
[boss] legacy job carried over                  ← one per copied job, with jobId (only if any were unfinished)
[boss] carried N unfinished job(s) over from the v10 schema pgboss (0 already present)
```

Later boots say `schema pgboss_v12 up to date at v49` (or `migrated vX → vY` after a pg-boss minor that changes its schema). Trouble shows as `[boss] pg-boss start failed — schema create/migration did not complete` (boot aborts and the deploy rolls back) or `[boss] carrying v10 jobs over failed` (the site runs; the jobs stay in `pgboss` and are tried again at the next boot).

```bash
# Dev: which pg-boss schemas exist, and their versions
cd ~/MyPortfolioSite-dev
docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
SELECT 'pgboss_v12' AS schema, version FROM pgboss_v12.version
UNION ALL SELECT 'pgboss (v10)', version FROM pgboss.version;
SELECT state, count(*) FROM pgboss.job GROUP BY 1;   -- v10: no created/retry/active left
SQL
# expect: pgboss_v12 | 49   and   pgboss (v10) | 24; the v10 jobs are completed / cancelled / failed only
```

**Rollback.** An automatic or manual rollback to a pre-#640 build works: that build runs pg-boss 10 on the untouched `pgboss` schema. Jobs it queues there are copied over when you deploy #640 again. Jobs already copied into `pgboss_v12` and not yet processed are not copied back: if a rollback happens mid-upload, run §9 (`reprocess-stuck-media.js`) afterwards for anything left `pending`.

**Dropping the old schema (optional, later).** Once you no longer want to roll back past #640, and the v10 query above shows no `created` / `retry` / `active` jobs:

```bash
cd ~/MyPortfolioSite   # or ~/MyPortfolioSite-dev
docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "DROP SCHEMA pgboss CASCADE"'
# expect: DROP SCHEMA (the next boot logs no "v10 schema pgboss … found")
```

### 11. Nightly AI blog drafts (#605)

The backend generates an AI dev blog draft once a day (never published automatically) from the git commits and merged PRs of the whole UK day it runs on, plus anything older since the last successful run (a missed or failed night, at most 7 days). Control it on the admin **AI Dev Blog** page, **Nightly AI drafts** card: a switch and a daily time in UK time. Save takes effect straight away (the job is rescheduled in-process, no restart) and survives restarts and deploys. Dev and prod are set separately (each site's own database).

**Which setting wins:** `AI_BLOG_SCHEDULE` in `.env` is only the starting value. Until something is saved in the portal, a once-a-day value (`59 23 * * *`) means on at 23:59 UK time, and `off`, empty, invalid or any other pattern means off. Once saved, the portal settings always win and `.env` is ignored. The card says which one is in use. To go back to the `.env` value, delete the two saved keys (below) and restart the backend.

**Check it:**

```bash
# Dev (prod: cd ~/MyPortfolioSite; the DB name comes from the container env either way)
cd ~/MyPortfolioSite-dev
# What is saved, and how the last run ended
docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
SELECT key, value, updated_at FROM app_settings WHERE key LIKE 'ai_blog_%' ORDER BY key;
SQL
# What the scheduler did: loaded, rescheduled, each run
docker compose logs backend | grep '\[ai-drafts\]' | tail -20
```

**Where the commits come from (#682):** `/repo` in the backend container is the site's own checkout (`main` on prod), so each run first runs `git fetch --quiet --no-tags origin +refs/heads/dev:refs/remotes/origin/dev` and reads the commits from `origin/dev`. That way prod drafts include the day's work on `dev`, not just what has been released. The fetch only updates `origin/dev` and `FETCH_HEAD`; it never checks out, resets or changes the working tree or the current branch. git runs as the repo's owner, like the Deploy page's fetch (#627), so nothing in `.git` ends up owned by root. If the fetch or reading `origin/dev` fails (no network, GitHub down, a 30-second timeout, root-owned files in `.git`), the run warns `[ai-drafts] could not read origin/dev — falling back to the local checkout` with the step and reason, and uses the local `HEAD` log instead, so a draft is still written. Merged PR titles come from the GitHub API as before.

```bash
# Which source the last runs used, and how many commits each found
docker compose logs backend | grep '\[ai-drafts\] activity collected' | tail -5
# expected: "... — N commit(s) from origin/dev, M merged PR(s)"; "from local" means the fetch failed (see the warning just before it)
docker compose logs backend | grep '\[ai-drafts\] could not read origin/dev' | tail -5
```

**Logs to grep** (`[ai-drafts]`): `schedule loaded from db|env` and `job scheduled` (boot, with the time and next run), `setting changed by admin` and `rescheduled` (a save), `run started — trigger=schedule|button` (with the activity window), `draft now started by admin` / `draft now finished — result=…` / `draft now refused — a run is already in progress` / `switched off, but Draft now runs anyway` (#696), `day number — N=… source=origin/dev|local|none`, `small day — asking for a short post`, `dev days: could not read origin/dev — falling back to the local checkout`, `activity collected — N commit(s) from origin/dev|local|none, M merged PR(s)`, `could not read origin/dev — falling back to the local checkout` (with `step` and `reason`), `local git log failed — skipping commit context`, `run finished — draft saved` / `— no git or PR activity`, `run skipped — switched off`, `run skipped — could not read settings from db`, `run failed — draft was not saved` (with the error), `could not record the run result`.

**Titles and the list (#682):** a draft whose reply opened with a `---` line used to be titled `---`; the parser now skips leading `---` and blank lines and never uses a dashes-only title (with no title at all, the run names it `Dev Session — <first commit subject>`). The admin **All entries** list shows a two-line plain-text preview of each post under its title, so you can see what a draft says without opening it.

**Draft now (#696):** the **Draft now** button on the same card runs the job straight away, the same way the nightly run does (fetch `dev`, the commits and merged PRs of the whole UK day plus anything older left uncovered, generate, save an unpublished draft). It runs even when the switch is off: the switch only controls the schedule. Every run starts at UK midnight at the latest, so a Draft now at 10:00 doesn't shorten the nightly run, and deleting the day's draft then pressing Draft now redoes the whole day (it saves a second draft if the first wasn't deleted). One run at a time: while a run (timer or button) is going, the button gets 409 and starts nothing. The route (`POST /api/ai-blog/schedule/run-now`, audited `ai_blog.draft_now`) answers 202 at once, because generation can take minutes (Ollama up to `AI_GENERATE_TIMEOUT_MS`, 150 s by default, then the same again for the Anthropic fallback) and nginx would give up waiting; the card polls `GET /api/ai-blog/schedule` (`running`) every 5 s and shows the result, giving up after 15 minutes. If the card says it is still running, check the logs:

```bash
# Draft now: who started it, how it ended
docker compose logs backend | grep -E '\[ai-drafts\] (draft now|run started|run finished|run failed|day number)' | tail -10
# expected: "draft now started by admin", "run started — trigger=button", "day number — N=41 source=origin/dev", "run finished — draft saved …", "draft now finished — result=saved"
```

**Generate with AI (#703):** the **Generate with AI** button fills the form with a draft (nothing is saved). `POST /api/ai-blog/generate` (audited `ai_blog.generate`) starts a job and answers 202 at once, because the draft can take minutes (a `git fetch` up to 30 s, Ollama up to `AI_GENERATE_TIMEOUT_MS`, then the Anthropic fallback up to the same again) and nginx gives up after 60 s. The page polls `GET /api/ai-blog/generate/:jobId` every 3 s and gives up after 6 minutes. One at a time: a second request gets 409 and follows the running job. Jobs are held in the backend's memory for 15 minutes after they finish, so a backend restart forgets them (the page says the draft is no longer available; press the button again). A job still running after 10 minutes is failed with code 504. If the page shows a failure or gives up, check the logs:

```bash
# Generate with AI: each job's start and how it ended (never the prompt)
docker compose logs backend | grep -E '\[ai-blog/generate\]' | tail -10
# expected: "started — jobId=…", then "finished — jobId=… provider=ollama|anthropic ms=…"
# or "failed — jobId=… provider=none|anthropic|unknown ms=… code=503|502|500" (the err field says why)
```

**Day numbers (#696):** a dev day is any UK date (Europe/London, committer date) with a commit on `dev`. Day N is the number of distinct dev days on `origin/dev` up to and including the day the post covers, read from git each time (nothing is stored), so dev and prod always agree (2026-12-26 is Day 41). The backend sets the number: the title is `Day N — <the model's short description>` and the slug `ai-dev-day-N-<YYYY-MM-DD>`; any number the model writes is dropped. A nightly or Draft now draft is numbered and dated for the latest dev day in its window (normally the run's own date). Generate with AI uses today's number. A day with one or two commits gets a short "small day" post. If git can't be read, or the day has no commit on `dev` yet, the title has no `Day N` (never a guessed one) and `[ai-drafts] day number — N=none source=… (reason …)` says why. To see the numbers git gives:

```bash
# Day number for a date, from origin/dev, as the backend works it out
docker compose exec -T backend node --input-type=module -e "import { readDevDays, dayNumberFor } from './utils/aiDraftsCommits.js'; const h = await readDevDays(); console.log(h.source, h.days.length, dayNumberFor('2026-12-26', h.days))"
# expected (2026-12-26): origin/dev 41 41 — or later counts as more dev days pass
```

**One-off: fill the missing dev days and renumber the series (#697).** The regenerated series (seeded 2026-12-25) skipped five commit days (2026-05-26, 07-02, 07-12, 07-16, 07-29), so every post from 2026-05-27 is numbered too low. `backend/scripts/ai-blog-dev-days.js` fixes that: it writes an unpublished small-day draft for each dev day between the first and last series post that has none (from that day's commits, Ollama first, then Anthropic), and renumbers the title's `Day N` and the slug of series posts (`ai-dev-day-<N>-<YYYY-MM-DD>` only) to the real numbers. Other AI blog posts are never touched (e.g. `day-24-wrapping-up-holiday-release` or `pairing-with-claude`: delete those by hand). It is a dry run unless given `--apply`. It refuses (writes nothing, lists the rows, exits 1) if any post it would change is published, two series posts share a date or a slug is taken, and refuses with exit 2 if it can't read `origin/dev`. All drafts are generated first, then everything is written in one transaction. A second run plans nothing. **Run it on dev first, then on prod after the release that contains it.** On prod, publish nothing past Day 16 until it has run.

```bash
# Prod: cd ~/MyPortfolioSite (dev: cd ~/MyPortfolioSite-dev, and skip the backup)
cd ~/MyPortfolioSite
# 1. Backup first (prod): the nightly backup script, run now; check it ends without [db-backup] ERROR
./scripts/backup/db-backup.sh && ls -lt ~/backups/prod/ | head -3
# 2. Dry run: prints the plan, changes nothing
docker compose exec -T backend node scripts/ai-blog-dev-days.js
# expected: "dev days on origin/dev: 41 …" (or more), 5 INSERT lines (Day 17 2026-05-26, Day 25 07-02, Day 30 07-12,
# Day 32 07-16, Day 35 07-29), RENAME lines Day 17 → 18 … Day 35 → 40, then
# "plan — inserts=5 renames=19 skipped=0 blocked=0 conflicts=0" and "dry run — nothing changed"
# 3. Apply (a few minutes: five AI generations, then one transaction)
docker compose exec -T backend node scripts/ai-blog-dev-days.js --apply
# expected: five "generating small-day draft Day N …" lines, then "applied — inserted=5 renamed=19"
# 4. Run again: nothing left to do
docker compose exec -T backend node scripts/ai-blog-dev-days.js
# expected: "plan — inserts=0 renames=0 …" and "nothing to do — the series already matches the dev days"
# 5. Check the series
docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
SELECT post_date, slug, title, published_at IS NOT NULL AS published
  FROM posts WHERE post_type = 'ai-blog' AND slug LIKE 'ai-dev-day-%' ORDER BY post_date;
SQL
```

If it stops with `refusing: N published post(s) would change`, unpublish those posts in the admin AI Dev Blog page (or fix them by hand) and run it again. If the AI generation fails (`failed — nothing written: No AI provider available …`), start Ollama or set `ANTHROPIC_API_KEY` and run it again. To undo an applied run, restore the backup from step 1 (docs/BACKUP.md).

**The Stats page row** reads the same settings: **Off** when switched off, grey **No information** until the first run while on, **OK** after a saved draft or a run with no activity, red **Failed** after a failed run (usually no AI provider: Ollama down and no `ANTHROPIC_API_KEY`). Switch it off in the portal if a site has no AI provider.

**Reset to the `.env` value:**

```bash
docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
DELETE FROM app_settings WHERE key IN ('ai_blog_schedule_enabled', 'ai_blog_schedule_time');
SQL
docker compose restart backend
```

### 12. Workspace routines (#552)

A routine on the admin **Workspace → Routines** page is a recurring chore (every N days, weeks or months). When it comes due (its next due date, less its lead days) the backend adds it to **Tasks**, with the routine's title, details and tags and a **↻ Routine** badge. Ticking that task moves the routine on to its next due date, counted from the due date, not the day it was done. A paused routine makes no tasks; **Run now** adds the task for the next due date straight away, paused or not.

**How it runs:** one job in the backend (`backend/utils/routinesJob.js`, registered at boot through `scheduler.js`), daily at 00:05 UK time, and once more each time the backend starts, so a day the server was down is caught up. Each routine gets at most one task per due date: the database refuses a second (unique `routine_id, routine_due` index), so running the job twice, two runs at once, or a restart half way through never makes a duplicate. Change the time with `WORKSPACE_ROUTINE_SCHEDULE` in `.env` (a once-a-day cron `M H * * *`, UK time; `off` stops the daily job, Run now still works; anything else logs a warning and uses 00:05), then `docker compose up -d backend` (a `restart` doesn't reload `.env`).

**Reminders:** none yet. Push reminders when a routine's task is made come with #549 (push notifications); the place they go is marked `TODO(#549)` in `routinesJob.js`. Until then the task appears in Tasks and the dashboard's **Due now** list.

**Did the job run?** The Stats page **Workspace routines** row: **OK** with how many tasks the last run made and how many active routines it checked, red **Failed** with the error, red after 26 hours without a run, **Off** when `WORKSPACE_ROUTINE_SCHEDULE=off`. From the server:

```bash
# Dev (prod: cd ~/MyPortfolioSite)
cd ~/MyPortfolioSite-dev
# Each run: started, a line per task made, finished with the counts (or failed with the error)
docker compose logs backend | grep '\[scheduler/routines\]' | tail -20
# expect after a boot: "job scheduled" (time, nextRunAt), "run started" trigger=boot, "run finished — N active routine(s) checked, M task(s) created"
# The last run as the Stats page sees it, and the routines with their next due dates
docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
SELECT value, updated_at FROM app_settings WHERE key = 'workspace_routines_last_run';
SELECT title, interval_count, interval_unit, next_due, lead_days, active FROM workspace_routines ORDER BY next_due;
SQL
```

**Logs to grep** (`[scheduler/routines]`): `job scheduled`, `run started` (trigger `schedule` or `boot`, UK date), `task created` (routine and task ids, due date; never details), `run finished` (checked, due, created, alreadyThere), `run skipped — the previous run is still going`, `run failed — no tasks were created by this run` (with the error), `could not record the run result`, `WORKSPACE_ROUTINE_SCHEDULE is not a once-a-day …`, `daily job switched off`. The routes log `[workspace/routines] Created|Updated|Deleted`, `Run now — task created|task already there`, and `Task done — next due date moved on` (from, to). The activity log has `workspace.routine.*` rows with titles only, including `workspace.routine.task` (actor `routines-job`) for each task the job made.

**A routine's task was deleted, not ticked:** the routine still has the same next due date, so the next run makes the task again. To skip a due date, tick the task (or edit the routine's next due date).

### 13. Login security alerts (#684)

The backend tells you when someone tries to log in: every failed login, a magic-link request for an email that isn't `ADMIN_EMAIL`, an auth rate-limit hit, and a successful login from an IP or browser not seen in the last 90 days. What's sent and why: [SECURITY.md → Login security alerts](SECURITY.md#login-security-alerts-684). Alerts go to `SECURITY_WEBHOOK_URL` (Home Assistant → phone notification) and fall back to email to `ADMIN_EMAIL` when it's unset or fails. A burst gives one alert straight away and one summary 15 minutes later.

**Set up the Home Assistant webhook (once per site):**

1. Home Assistant → Settings → Automations & scenes → Create automation → ⋮ → Edit in YAML, and paste (replace the phone's notify service):

   ```yaml
   alias: andykeys.me login alert
   mode: queued
   triggers:
     - trigger: webhook
       webhook_id: "<long random id: HA suggests one; treat it as a password>"
       allowed_methods: [POST]
       local_only: true   # the server is on the home network; keeps the id off the internet
   actions:
     - action: notify.mobile_app_<your_phone>
       data:
         title: "{{ trigger.json.title }}"
         message: "{{ trigger.json.message }}"
         data:
           url: "{{ trigger.json.link }}"           # iOS: tap opens the Activity page
           clickAction: "{{ trigger.json.link }}"   # Android
   ```

   The JSON also carries `kind` (`failure`, `summary`, `login`), `event`, `method`, `reason`, `ip`, `browser`, `count`, `time` (UK) and `site`, if you want conditions (e.g. a different sound for `kind: login`).
2. Save. The webhook URL is `http://<HA LAN IP>:8123/api/webhook/<webhook_id>`. Plain http is accepted only for a LAN or local host; anything else must be https.
3. On the server, add it to the site's `.env` (never paste it into a command line, chat or log; `redact_env` hides it):

   ```bash
   # Dev (prod: cd ~/MyPortfolioSite)
   cd ~/MyPortfolioSite-dev
   micro .env          # SECURITY_WEBHOOK_URL=http://<HA LAN IP>:8123/api/webhook/<webhook_id>
   docker compose up -d backend     # restart alone doesn't reload .env
   # Confirm it reached the container without printing it
   docker compose exec backend sh -c 'test -n "$SECURITY_WEBHOOK_URL" && echo set || echo unset'
   # A bad URL is reported at startup (never the value)
   docker compose logs backend | grep 'SECURITY_WEBHOOK_URL is not usable' || echo 'no warning'
   ```

**Test an alert** (dev shown; prod is the same at `https://andykeys.me`, which you may prefer not to):

```bash
# A magic-link login with a made-up token: one "Failed login" alert within seconds
curl -sk -X POST https://localhost:3001/api/auth/email/verify -H 'Content-Type: application/json' -d '{"token":"not-a-real-token"}'
# expect {"error":"Invalid or expired link"}, then a phone notification (or an email to ADMIN_EMAIL with no webhook)
# What the backend did with it
docker compose logs --since 2m backend | grep '\[security-alert\]'
# expect: [security-alert] sent — event=auth.login_failed channel=webhook   (or channel=email)
```

A second failure within 15 minutes is held for the summary (`summarised — event=… pending=N`), so the next test arrives up to 15 minutes later; `docker compose restart backend` clears the in-memory flood state if you want to test again at once.

**If alerts don't arrive:** check the Stats **Security (login alerts)** row and the log lines:

| Log line | Meaning |
|---|---|
| `failed — event=… channel=webhook reason=timeout` | HA didn't answer in 5 s: is it up, is the IP right? Falls back to email |
| `failed — … reason=http-<code>` | HA (or a proxy in front of it) refused the request, e.g. `http-405` when the trigger doesn't allow POST |
| `sent — … channel=webhook` but no notification | Home Assistant answers 200 even for a webhook id it doesn't know, so a wrong id or a disabled automation looks sent: check the id, that the automation is on, and its trace (Automations → ⋮ → Traces) |
| `failed — … reason=ECONNREFUSED` / `ENOTFOUND` | Wrong host or port, or a hostname the container can't resolve: use the LAN IP |
| `failed — … reason=invalid-url` | `SECURITY_WEBHOOK_URL` isn't https or a LAN http URL; startup also warned |
| `failed — event=… channel=email — alert not delivered` | Email failed too (Outlook token? see §6); the Stats row is red |
| `suppressed — … reason=no-channel` | No webhook and no email settings: nothing can send |
| `suppressed — event=summary … reason=hourly-cap` | Over 6 failure alerts this hour: carried into the next summary |
| `suppressed — event=auth.login … reason=known-ip-and-browser` | A login from a known IP and browser: no alert, by design |

The full trail is on the Activity page's **Security** filter (failed, blocked and rate-limited logins with method, reason, masked email, limiter and IP), or:

```bash
docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
SELECT created_at, action, detail, ip FROM audit_log
 WHERE action IN ('auth.login_failed', 'auth.login_blocked', 'auth.rate_limited', 'auth.login')
 ORDER BY created_at DESC LIMIT 20;
SELECT value, updated_at FROM app_settings WHERE key = 'security_alerts_last_send';
SQL
```

### 14. Installable app and offline (#549)

The site is an installable app (a PWA). It opens on the admin (`start_url` `/admin/`), but the whole site is in scope, and a service worker keeps visited public pages readable offline. What it may cache and why: [SECURITY.md → Service worker cache](SECURITY.md#service-worker-cache-549). Push notifications are parts 2 and 3 of #549, not here yet.

**Install on Android (Chrome):** log in on the phone, open **Settings → This device** and tap **Install app**. The card always shows a status line: "Installed — you're using the app." (opened as the app, or just installed); "Ready to install on this device." with the **Install app** button (only while Chrome offers to install); "Not installed — you can install it from Chrome's menu." (the prompt was dismissed); otherwise "To install, open this page in Chrome on your phone, or use your browser's Install option." Without the button: Chrome menu ⋮ → **Add to Home screen** → **Install**. The app opens on `/admin/`; the 1-hour login still applies, so it often lands on the login page first. Public pages never show visitors an install prompt.

**Dev installs as a different app:** on the dev site (and local Docker) nginx serves `manifest.dev.webmanifest` at `/manifest.webmanifest`, so the app is called **AK dev** and has an orange (`#ff8c00`) icon with the white A|K mark; the browser bar is orange too (`dev-env.js`). Prod stays **Andy Keys**, dark grey. A dev app installed before this change picks up the new name and icon when Chrome next checks the manifest, which can take a day; uninstall and reinstall it to get them at once.

**Which worker version is live?** nginx writes the deploy's commit into the first line of `sw.js`; it should match the `?v=` on the page's scripts:

```bash
# Prod (dev: https://dev.andykeys.me:3001 with -k, or https://localhost:3001 -k on the server)
curl -s https://andykeys.me/sw.js | head -1
# expect: const DEPLOY_VERSION = '<short commit>';   (never '__DEPLOY_VERSION__')
curl -s https://andykeys.me/ | grep -o 'pwa.js?v=[^"]*'
# expect: pwa.js?v=<the same short commit>
```

Every deploy's regression run checks this and logs `[deploy:sw] version=<served> site_version=<page ?v=> status=ok|mismatch` (a row of the deploy report), then `GET /sw.js is no-cache and carries the site version`.

**After a deploy:** the next page load fetches the new `sw.js` (it is served `no-cache`), the new worker installs, takes over at once, and deletes every older `portfolio-*` cache. There is no "update available" note. Even on that first load, before the new worker takes over, the old one serves only `?v=<commit>` files from its cache. Unversioned files, such as the module imports inside scripts (`./config.js`, `./utils/…`), icons and uploads, are fetched from the network first; their cached copy is used only offline. So a deploy never mixes old and new code.

**A phone or browser stuck on old code or an odd offline page:**
- Chrome DevTools → **Application** → **Service workers**: one worker for the site, its script's first line showing the live commit. **Cache storage**: a single `portfolio-<commit>` cache. **Unregister** and **Clear site data** (Application → Storage) reset it.
- On Android: Chrome → ⋮ → **Settings** → **Site settings** → **All sites** → andykeys.me → **Clear & reset**. An installed app keeps working; it registers the worker again on the next load.

**Rolling back past #549 (to a commit without `sw.js`):** the worker stays installed on every browser that loaded the site. A 404 on its update check doesn't remove it. Two things clean it up:

- **Automatic:** the worker checks each page it fetches. A full HTML page without `/resources/js/pwa.js` (every page of a #549 site has it) makes it delete its `portfolio-*` caches and unregister itself. A browser on the rolled-back site is clean after one visit to any page.
- **Tombstone, if a browser still holds on, or to be sure before you roll back on purpose:** serve `scripts/config/sw-tombstone.js` at `/sw.js`. Browsers install it on their next visit; it deletes the caches, unregisters itself and reloads the open pages. The rolled-back checkout doesn't have the file, so take it from `origin/dev`:

```bash
# Prod (dev: cd ~/MyPortfolioSite-dev). Put the tombstone at /sw.js in the running nginx
# container. It lasts until nginx is recreated (the next deploy), which is long enough.
cd ~/MyPortfolioSite
git fetch origin dev && git show origin/dev:scripts/config/sw-tombstone.js > /tmp/sw-tombstone.js
docker compose cp /tmp/sw-tombstone.js nginx:/usr/share/nginx/html/sw.js
# Check: the tombstone is served (no DEPLOY_VERSION line, only install and activate handlers)
curl -s https://andykeys.me/sw.js | head -3
# expect: // Tombstone service worker (#549): …
```

On a phone, open the site once. Chrome DevTools → **Application** → **Service workers** shows no worker for the site after a reload, and **Cache storage** has no `portfolio-*` cache. Re-deploying a #549 commit brings the real `sw.js` back and replaces the tombstone.

**Offline behaviour (what you should see):** a public page you've opened before shows its saved copy; one you haven't shows "You're offline" (`offline.html`); any admin page shows "The admin needs a connection. Nothing is shown offline, to keep your data safe." Admin pages and admin data are never saved on the device.

**Logs to grep:** the worker logs nothing about requests. A failed registration logs `[pwa] service worker registration failed — <reason>` in the browser console, which the client error logger sends to `/api/debug/errors` (Stats → client errors). `[pwa] install prompt answered — accepted|dismissed` is logged in the browser console when the Install app button on Settings → This device is used. The worker's own console (DevTools → Application → Service workers → inspect) logs `[pwa] the site no longer loads pwa.js — removing this service worker and its caches` when it retires after a rollback.


### 15. Push notifications (#549)

Push notifications are part 2 of #549. Login alerts go to the owner's devices by push first (with the Home Assistant webhook in parallel, and email only if neither delivered). Each site has its own VAPID key pair; without one, push is simply off.

**Set up the keys (once per site):**

```bash
# Dev: writes the key pair straight into .env. The private key is never printed
# and never on a command line (openssl on the host, so it works before push is deployed).
bash ~/MyPortfolioSite-dev/scripts/setup/vapid-keys.sh ~/MyPortfolioSite-dev/.env
# Prod: its own pair (run from the dev checkout, which has the script)
bash ~/MyPortfolioSite-dev/scripts/setup/vapid-keys.sh ~/MyPortfolioSite/.env
```

It fills `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY`, and sets `VAPID_SUBJECT=https://andykeys.me` if it is empty. If keys are already set it changes nothing and exits 1. `--force` replaces them, after which every subscribed device has to press Enable again (see "Rotating the keys"). Don't generate keys with `npx web-push generate-vapid-keys`: it prints the private key to the terminal.

`VAPID_SUBJECT` is a contact URL the push services can use; it doesn't need to be an email. Use `https://andykeys.me` on both dev and prod. (A `mailto:` address is accepted, but it is sent to Google and Mozilla with every push, so it's not recommended.) Then redeploy. The startup line `[startup] push notifications are off — …` disappears, and the Stats page's Settings row no longer lists the three vars as unset. A half-set or malformed group logs `[startup] VAPID settings are not usable (<reason>: <vars>) …` and keeps push off; the Settings row shows `partial`.

**Rotate the keys:** run the script above with `--force` and redeploy. Every existing subscription was made with the old key, so the push services refuse it (shown as failures in the device list). Clear them and re-enable each device:

```bash
docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "DELETE FROM push_subscriptions;"'
# expect: DELETE <n>
```

On each phone or computer: Settings → **Enable notifications** (the page notices the key changed and subscribes afresh).

**Turn push on for a phone:** install the app first (open the site in Chrome → Settings → This device → **Install app**, or Chrome's menu → *Add to Home screen*), open it, go to **Settings → This device → Enable notifications** and allow notifications when Chrome asks. The device appears under **Notifications → Devices** as e.g. `Chrome on Android`. **Send test** sends one notification to every listed device and reports `Sent to <n> device(s)`, plus any failed or removed (expired) ones. Logging out does not turn push off: only **Disable** on that device, or **Remove** in the list, does.

**The Login alerts switch** (Notifications card) turns login alerts off for push only; the Home Assistant webhook and email keep working. It defaults to on in prod and off on dev.

**Tapping a notification after the 1-hour login has ended** opens the login page; after logging in it goes back to the notification's page (`/login/?next=…`, same-site paths only).

**Reading the logs** (no endpoint, key, IP or email is ever logged):

```bash
docker compose logs backend --since 1h | grep -E '\[push|\[security-alert\].*channel=push'
# [push] sent — kind=test host=fcm.googleapis.com status=201
# [push] removed — kind=security host=fcm.googleapis.com status=410      (device unsubscribed: removed from the list)
# [push] failed — kind=security host=fcm.googleapis.com status=none reason=timeout
# [push] done — kind=security sent=1 failed=0 removed=0
# [security-alert] sent — event=auth.login_failed channel=push devices=1
# [security-alert] skipped — event=auth.login_failed channel=push reason=off|no-devices|unset|invalid
# [push] skipped — kind=security reason=no-devices|unset|invalid
# [push/routes] subscribe refused — reason=host-not-allowed host=…
```

**No notification arrives:**

1. Stats → **Security (login alerts)** row: `push-failed` (the last push reached no device), `push-invalid` (VAPID vars half set or malformed) or a `push error:` detail.
2. Settings → Notifications → Devices: a device with `<n> failed` and no recent `last delivered` is failing at the push service. Remove it and enable again on that device.
3. **Send test**, then the `[push]` log lines above. `status=401|403` means the keys changed (see *Rotate the keys*).
4. On Android: Chrome's (or the app's) notification permission, and battery optimisation for Chrome (Settings → Apps → Chrome → Battery → *Unrestricted*), which can delay pushes for hours.

**Testing on dev:** dev pushes start with `[dev] ` and dev's Login alerts switch defaults to off, so turn it on in the dev Notifications card first. A blocked login link request (a magic link for any other email) is the quickest real alert to trigger.

#### Reminders, the morning summary and deploy results (#549 part 3)

Part 3 adds more switches to **Settings → Notifications**. Each is saved on its own (`app_settings`, keys `push_*`); until one is saved the default applies:

| Switch | Prod default | Dev default | What it sends |
| --- | --- | --- | --- |
| Morning summary, at 07:30 | on | off | One push at the set time (UK time, or the zone of the trip in progress since #731, §16): tasks due today and overdue, the first 3 titles, overdue first |
| Task reminders | on | off | One push per task that has a **Reminder time**, at that time on its due date |
| Routine added a task | off | off | Held until the summary time, then in the summary (or its own push if the summary is off) |
| Task now overdue | off | off | Tasks that were due yesterday and aren't done, at the summary time |
| Deploy results | on | **on** (owner decision) | One push after every dev and prod deploy: complete, failed or rolled back |

A routine's **Reminder time** is copied to every task it makes. Pausing a routine drops its held events but keeps reminders on tasks it already made (follow-up #716).

**How sending works.** A tick runs every minute (`utils/remindersJob.js`, Europe/London). Since #731 each tick first asks which zone the owner is in (§16, Europe/London unless a trip is in progress), and the reminder and summary times are read in that zone; "UK day" below means the local day in that zone. Each send is claimed once in `notification_sends` (one row per kind, task and day), so a restart, two ticks or a second backend never send twice. A failed send is retried on the next tick, up to 3 attempts in all; a row left `claimed` by a crash is never retried (no double push). **Catch-up:** a task reminder whose time passed while the backend was down is still sent later the same UK day; the summary and events are sent up to 4 hours after the summary time, the same day, and are skipped after that. Nothing is sent on a day with nothing to say. Titles are inside the encrypted push only; logs carry kinds and counts.

**Reading the logs:**

```bash
docker compose logs backend --since 1h | grep -E '\[reminders|\[scheduler/routines\] could not queue'
# [reminders/job] scheduled — every minute, Europe/London          (at startup; missing = no reminders)
# [reminders] sent — kind=task-reminder count=1 zone=Europe/London
# [reminders] sent — kind=morning-summary count=3 zone=Europe/London   (the summary plus the events it carried)
# [reminders] failed — kind=task-reminder count=1 zone=Europe/London reason=no-device-took-it   (retried next minute, 3 attempts)
# [reminders] skipped — kind=morning-summary count=0 zone=Europe/London reason=empty dropped=0
# [reminders/job] tick failed | tick skipped — the previous tick is still going
```

Quiet ticks log at `debug` only (`LOG_LEVEL=debug` shows `[reminders] tick — zone=… due=… sent=… trips=… summary=…`).

**What was sent today, and why not** (state `queued` = held event, `claimed` = in flight or crashed mid-send, `sent`, `failed` = retrying while attempts < 3, `skipped` = switched off, nothing to send or no devices):

```bash
docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT kind, for_date, state, attempts, updated_at FROM notification_sends ORDER BY updated_at DESC LIMIT 20;"'
```

To send today's summary again (for testing), delete its row: `DELETE FROM notification_sends WHERE kind = 'morning-summary' AND for_date = CURRENT_DATE;` and it goes out on the next tick if still within 4 hours of the summary time.

**Deploy results.** Right after the deploy email, the deploy runs `backend/scripts/send-deploy-push.js` inside the backend container with the same report on stdin (never on a command line), limited to 30 s (`DEPLOY_REPORT_PUSH_TIMEOUT`). The push says `Deploy COMPLETE|FAILED|ROLLED BACK — dev|prod`, the branch and commit (or `ROLLED BACK a → b`) and the Vitest/Regression counts only: no problem lines, test names or secrets. Tapping it opens the Deploy page. It never fails or slows the deploy. The deploy log carries one line:

```bash
grep 'deploy:report-push' ~/logs/dev-deploy.log | tail -3     # prod: ~/logs/prod-deploy.log
# [deploy:report-push] step=N status=sent reason=sent devices=1 verdict=COMPLETE
```

| `reason` | Meaning |
| --- | --- |
| `sent` | Delivered to `devices` devices |
| `off` | The Deploy results switch is off |
| `no-devices` | No device has notifications enabled |
| `unset` / `invalid` | VAPID keys not set / half set or malformed (see above) |
| `all-failed` | Every device refused; see the `[push]` lines and the device list |
| `db` | The database couldn't be read (for example it is down after a failed deploy) |
| `timeout` | No answer within the time limit |
| `bad-report` / `error` | The report couldn't be read / unexpected error (see the backend output in the deploy log) |
| `dry-run` / `no-backend` | Not attempted: a dry run, or no backend container was running |
| `no-status-line` | The backend predates part 3 (a rollback to an older release); the email still went |

When a deploy fails so early that the backend never started, `no-backend` or `db` is expected: the email is the record then.

**Testing on dev and the phone:**

1. On the phone, enable notifications on the **dev** app (AK dev) if not already, and check **Settings → Notifications → Deploy results** is on (it is by default on dev).
2. Deploy dev from the admin Deploy page. When it finishes, the phone shows `[dev] Deploy COMPLETE — dev` with the branch and counts. The log line above shows `status=sent`.
3. Reminders: turn on **Task reminders**, then in Workspace → Tasks give a task today's due date and a **Reminder time** two minutes ahead. Within a minute of that time the phone shows `[dev] <task title>` with the task's details (or "Due today"); tapping opens Tasks. The `notification_sends` query shows a `task-reminder` row `sent`.
4. Morning summary: turn it on and set the time a minute or two ahead; with tasks due today the phone shows `[dev] Morning summary` ("2 tasks today, 1 overdue" and the first titles). Only one summary is sent per day: delete its row (above) to see it again.

### 16. Trips (#731)

**What it is.** An admin-only trip planner: **Trips** in the admin menu and on the dashboard. `/admin/trips.html` lists trips and any unfiled drafts; `/admin/trip.html?id=…` shows one trip's day-by-day timeline, a map of its placed bookings and the booking editor. A booking is a flight, transport, stay, car, activity, tour or other (one reference, one provider) made of one or more **segments** in order (#768: a flight leg, a night's stay, a train, a tour stop; at most 60). Each segment's start (and optional end) is a **local date, an optional local time and an IANA zone**, so a 22:00 flight from London stays 22:00 wherever you look at it; a time in a different zone from yours carries a zone label, and a segment with no time is **All day** (it counts as 00:00 local and never pushes). A tour's stops are stays, and its **day lines** (Days in the booking form) show under each date as "Tour · <title>, day N of M". **Shift dates…** in the booking form moves every segment of a booking by the same number of days (times and zones kept; on a draft, the form opens again ready to accept). Bookings are `confirmed` (manual ones) or `draft` (from a forwarded email, below); a draft gets no reminders until **Accept** confirms it, and only once it is on a trip. Data lives in `trips`, `trip_bookings` and `trip_segments` (`docs/DATABASE.md`); the API is `/api/trips/*` (admin JWT, `no-store`, never in search or the service worker cache, `docs/SECURITY.md` → Trips). Deleting a trip deletes its bookings (the page asks first and names how many). **The trips list** (`GET /api/trips`, #759) gives each trip, beside `booking_count` and `draft_count`, its `type_counts` (confirmed bookings by type, `tour` included, 0 for a type with none) and its `next_segment`: the first segment of a confirmed booking still to start (a date-only start counts from 00:00 local in its zone), or a flight, transport, activity or other segment under way between a timed start and a timed end. One under way for 24 h or less comes first, then a timed start within 3 hours, then the rest by start, so a span under way for longer (a 3-day festival) is next only when nothing timed is that close, as on the trip page. A stay's check-out or a car's drop-off is never next on the list. It carries the booking's id, type and title, the segment's kind, local start and end, zones, start place name, `start_utc` and `end_utc` (the instants; `end_utc` null with no end), or `null` when nothing is ahead. Drafts never count, and **the list never carries a reference, notes or an address**: those are only on the trip page.

**The trip page and the list (#759).** The pages work out what matters now in the browser (`resources/js/admin/trips/plan.js`, no DOM, tested by `scripts/tests/test-trips-plan.mjs`; drawn by `next-card.js` and `glance.js`). "Today" is the date where the browser is, so on the road the phone follows local time; pushes still follow the server's zone (below). Drafts never count for any of it.

- **Two layouts, split at 700 px.** On the **phone** (below 700 px) the trip page has a dark header with the dates and "Day 5 of 11 · Times in Tokyo GMT+9" ("In 3 days" before the trip, "Ended" after), then the **lead card** first, then **Show map** and **Add booking**, then the gap notices, then **Later today** (while the trip is under way; a span under way that gave the lead way comes first, as "Now · until Sun 14 Feb 18:00") and **Rest of the trip** as rows that open the booking form. The timeline is hidden (the rows stand in for it; an open form still shows), At a glance and the map key are left out, and the map, Leaflet and its tiles load only after **Show map**. At **planning** width (700 px up) the header reads "<dates> · 11 days · 9 bookings · <zone>", the gap notices come first, then two columns: the lead card and the timeline on the left, the map (drawn at load), its key and **At a glance** on the right. The zone named in the header is where the owner is now: the end zone of the latest started segment, else the first segment's start zone.
- **The lead card** takes the first of these that applies: something timed **under way** (a flight, train, activity or other with a start and end time: "Now · until 12:18"; one under way for more than 24 hours, such as a festival, gives way to a timed thing within 3 hours and leads only when there is none); the next timed thing if it starts **within 3 hours** (`LEAD_WINDOW_MIN = 180`: at 3 h it leads, at 3 h 1 min it doesn't); **today's tour day** (a tour, or any booking with day lines, covering today: the town and hotel, that day's lines, the tour reference and **To the hotel**, with a "Next timed" line after it); otherwise **the next thing**, timed or date-only (a date-only one says "Today", "Tomorrow" or "Fri 14 Mar" and "All day", never a clock or a countdown); and with nothing left, "Nothing else booked on this trip" with **Add booking**. A stay or car hire is two moments (check-in and check-out, pick-up and drop-off) and is never "Now". A card's reference has **Copy** (a refused clipboard selects the text to copy by hand); **Directions** is a `geo:` link (the phone's map app), shown only with a map point. The lead, the gaps, At a glance and the day count are worked out again every minute and when the page is shown again; while what leads and the rows stay the same only the texts change in place, so focus, a hand-copy selection and Copied stay put (a changed lead puts focus back on the same control; a selection or Copied holds back a changed lead for at most a minute). Shown again after more than 5 minutes hidden, the trip is fetched again unless a form is open; if that fails the page keeps what it shows and says so in its status line.
- **Gaps in the plan** (every width, trips not yet ended): a night from today on with no stay ("No stay booked for the night of Wed 13 May"), where a night counts as covered by any stay segment (tour stays too) or by a flight or transport segment under way over it (its local start date on or before that night, its local end date after it: an overnight flight covers the night, a same-evening landing doesn't); and a timed flight still to depart with no seat ("<title> has no seat yet"), except a tour's flights. A trip with no confirmed bookings shows only "Nothing booked yet". There is no dismiss: a notice goes when the gap is filled.
- **At a glance** (planning width): flights (with how many have check-in open), "Nights booked: 3 of 4" on the same night rule, transport segments, the tour ("<title> · day N of M" while under way, else its dates) and the trip reminder lead times from Settings (left out if they can't be read).
- **The list** (`/admin/trips.html`): on the phone, the trip in progress (or the next one) as a hero with "Day N of M" and a progress bar, then **Coming up** cards; at planning width every trip not over yet is a card (the hero's one included) with its status pill (**In progress**, **Upcoming**, **Ended**), dates, counts by type ("2 Flight · 1 Tour", from `type_counts`), drafts to check and its next segment (from `next_segment`, never a reference); past trips are folded under **Past trips**. Countdowns update in place every minute. Once a shown next segment has passed, the list is fetched again, at most about once a minute; while a span under way for more than a day is shown, every 15 minutes (a timed thing coming within 3 hours would then come first); never while the tab is hidden, and always when the page is shown again after more than 5 minutes; until then a passed one reads "Started · 15:00" or "Ended · 12:18", never "Now" for a stay or car hire. A failed fetch keeps the cards.
- **Transport segments** have **Coach** and **Seat** (`details.coach`, `details.seat`, 200 characters each); the timeline shows "Coach 7 · Seat 12A".
- **If something looks wrong:** the pages log only four warnings of their own, which reach `client_errors` as `console-warn` with the kind (and an HTTP status) and never trip data: `[trips] trips-glance-settings` (the reminder settings couldn't be read, so At a glance has no Reminders line; check `GET /api/push/settings`), `[trips] trips-copy-refused` (the browser refused the clipboard; the reference was selected instead), `[trips] trip-refresh` (the trip page couldn't fetch the trip again on return; check `GET /api/trips/:id`) and `[trips] trips-list-refresh` (the list couldn't fetch the trips again; check `GET /api/trips`). A map that never appears logs `[trips] Leaflet did not load`. The server logs only its usual `[trips]` request lines; a failing list is the existing `list` failure line.

**After migration 016 (segments, #768).** The first boot on 016 copies every booking into one segment with the same id (so reminders already sent are not sent again) and drops the old time columns from `trip_bookings`. To check it ran, compare the counts:

```bash
docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT (SELECT count(*) FROM trip_bookings) AS bookings, (SELECT count(*) FROM trip_segments) AS segments;"'
```

Straight after 016 the two are equal (one segment per booking); once bookings with several segments are added, `segments` is larger. `segments` below `bookings` means some booking has no segment (nothing in the database stops that; the code that writes bookings always gives one), so the copy did not run or a row was changed by hand: such a booking can't be shown. Look for `[migrate] migration failed` in the boot log, and list them with `SELECT b.id FROM trip_bookings b WHERE NOT EXISTS (SELECT 1 FROM trip_segments s WHERE s.booking_id = b.id);`. The dev sample trips made before 016 are migrated too, as one segment each; **Remove sample data** then **Add sample data** gives the new ones (a return flight and a tour).

**Reminders and their Settings.** All in **Settings → Notifications → Trips**, saved on their own like the part 3 switches (§15). Switches default **on in prod, off on dev**:

| Setting | Default | What it sends |
| --- | --- | --- |
| Booking reminders | on (prod) / off (dev) | One push before each timed segment of a confirmed booking on a trip: title, place name and local time ("Flight to New York" / "Heathrow 22:00"); never for a date-only segment (it is in the morning summary) or a stay inside a tour (#768) |
| Flight reminder (hours before) | 3 hours (`180` min) | How long before a flight that push goes |
| Other bookings reminder (minutes before) | 60 minutes | The same for every other type |
| Check-in opens | on / off | "Check-in open" for each confirmed flight, at the flight's own check-in time if it has one (in the departure zone), else the lead time below |
| Check-in reminder (hours before the flight) | 24 hours (`1440` min) | Used when a flight has no check-in time |
| Trip coming up | on / off | "Lisbon in 3 days", at the morning summary time; in the summary if it is on, else a push of its own |
| Trip coming up (days before) | 3 | 1–30 |
| Booking emails | on / off | A forwarded email became a draft ("Booking to check"), or was rejected (see Mail check below) |
| Trips in the morning summary | on / off | A "Trips:" line, in the summary (or its own push if the summary is off): on each day of a tour, "Day 6 · <town> · <hotel> · 3 planned" (the tour's stay that night and how many lines that day has, never the lines); timed items in the next 24 hours, in time order; then date-only items starting today ("Hotel X check-in") (#768) |

Lead times are stored in minutes (5–10080); Settings shows hours or days where marked. Booking and check-in reminders are per **segment** (#768): each timed segment of a confirmed booking on a trip (check-in: each timed flight segment), never a date-only segment (it goes in the morning summary instead) and never a stay inside a tour (on a tour only timed travel and items like the joining meeting push). A reminder is due from its moment until the segment starts: a tick missed while the backend was down sends late, never after the start. Each is sent once (`notification_sends`, kinds `trip-booking`, `trip-checkin`, `trip-upcoming`, `trip-summary`, and `trip-mail` for the mail check); a segment moved to another day is reminded again. Switching a kind off claims nothing, so switching it back on before the start still reminds. A push never carries the booking reference, address or notes; a tap opens the trip.

**Which zone clock-time pushes follow.** Task reminders, the morning summary and "trip coming up" are clock times, so the every-minute tick asks `currentZone` (`utils/tripZone.js`) once, and every sender reads its clock in that zone:

1. Within a trip whose dates cover today: the zone of the latest started segment of a **confirmed** booking, its **end** zone once it has ended (landing in Tokyo switches to Tokyo).
2. That trip has no started segment yet: its first segment's start zone.
3. Otherwise: Europe/London.

A date-only start or end counts as 00:00 local on its date, so a tour whose date-only stays cross a zone line switches at midnight in the new zone (#768). The exception: a date-only start counts as started only once every timed segment of the trip that starts before its start day ends, and is still going at its 00:00, has ended. So a date-only hotel on the landing day of an overnight flight east starts when the flight lands, and the zone doesn't jump ahead before departure. A trip "covers today" when today's date, in the start zone of its first segment, is within its start and end dates. Drafts never count. With two covering trips, the one with the latest started segment wins. On a database error or a zone Node doesn't know, it uses Europe/London and logs why. Booking and check-in reminders don't depend on it: each booking's moment is fixed by its own zone.

**What the owner will notice when crossing zones.** The morning summary is once per local date in the current zone. So on a travel day it can come early or late, and flying east past midnight (for example home from Tokyo) can skip that day's summary, because the local date it would have gone on was already covered in the old zone. It never comes twice in one local day. Task reminders behave the same way (at most once, on the due date in the current zone).

**Reading the logs** (never a title, place, reference, address or note; ids, kinds, counts and zones only):

```bash
docker compose logs backend --since 1h | grep -E '\[trips\]|\[trip-reminders\]|\[trip-zone\]'
```

| Line | Meaning |
| --- | --- |
| `[trips] created — trip=<id>` / `updated` / `deleted — trip=<id> bookings=N` | A trip was saved or deleted (also in Activity as `trips.trip.*`) |
| `[trips] created — trip=<id> booking=<id> type=flight segments=N` / `updated` / `deleted` | A booking was saved or deleted (Activity: `trips.booking.*`, with the type, and `segments: N` on create and update). `segments=N`: how many segments it now has. `updated … flags_cleared=N`: the edit, or a Looks right (`clear_flags`), removed N review flags (a count only) |
| `[trips] shifted — booking=<id> days=N` | Shift dates moved every segment of the booking by N days (−366…366; Activity: `trips.booking.shift` with `days: N`) |
| `[trips] accepted — trip=<id> booking=<id> type=…` | A draft was confirmed (`trips.booking.accept`); it now gets reminders |
| `[trips] Refused — <operation>: <reason>` (warn) | A request the page can fix: e.g. `Unknown time zone` (a zone Node knows but PostgreSQL's tzdata doesn't), `Trip not found`, `A confirmed booking must be on a trip`, `Already confirmed`, `Add it to a trip first`, an end before the start, or a `details:` validation message |
| `[trips] Request failed` (error) | A real failure (database down, a bug); the `err` field has the reason (message, pg `code` and `constraint` only, never the failing row) and the operation and ids say where |
| `[trip-reminders] sent — kind=trip-booking count=1 zone=Europe/London` | Booking reminders went out (also `kind=trip-checkin`). The summary's trip parts are logged by the summary: `[reminders] sent — kind=morning-summary …` when folded in, or `[reminders] sent — kind=trip-summary|trip-upcoming …` as pushes of their own when the summary is off |
| `[trip-reminders] failed — kind=… count=N zone=… reason=no-device-took-it` (warn) | No device accepted it; retried next minute, 3 attempts in all (see §15, "No notification arrives") |
| `[trip-reminders] skipped — kind=… count=N zone=… reason=nowhere-to-send` | No device has notifications enabled (or push isn't configured) |
| `[trip-reminders] failed — kind=… segment=<id> reason=bad-booking` (error) | That segment's message couldn't be built (a zone this runtime doesn't know): marked skipped, not retried. Fix the segment's zone (`trip_segments.id`; its booking is `booking_id`) |
| `[trip-reminders] skipped — kind=trip-summary segment=<id> reason=bad-booking` (warn) | That segment was left out of the summary's Trips line for the same reason; the rest of the line still goes |
| `[trip-reminders] skipped — kind=trip-summary booking=<id> reason=bad-tour-day` (warn) | That tour's "Day N" item couldn't be built (a malformed `days` entry on `trip_bookings.days`); the rest of the line still goes. Open the tour and save its day lines again |
| `[trip-reminders] bad checkin_opens — kind=trip-checkin segment=<id> using=lead-time` (warn) | That flight's stored check-in time isn't a real date and time (a hand-edited row, e.g. `2027-02-30T10:00`): its reminder uses the check-in lead time instead, and other flights are unaffected. Fix or clear the flight's check-in time |
| `[trip-reminders] failed — kind=… count=0 zone=… reason=error` (error) | The trip query or settings read failed for this tick (`err` says why). In the summary, the trip lines are left out and the task summary still goes |
| `[trip-zone] changed — from=Europe/London zone=Asia/Tokyo rule=booking-ended trip=<id>` (info) | The zone clock-time pushes follow changed. `rule` is `booking-started`, `booking-ended`, `first-booking` (since #768 these name the latest started or first segment) or `default` (no trip in progress, back to Europe/London). Logged once per change; at `debug`, `[trip-zone] same — …` every tick. The first tick after a restart logs a change if a trip is in progress, since the server starts out assuming Europe/London |
| `[trip-zone] failed — reason=error zone=Europe/London` (error) | The zone query failed; this tick uses Europe/London |
| `[trip-zone] failed — reason=bad-zone trip=<id> zone=Europe/London` (warn) | The winning segment's zone is one Node doesn't know; this tick uses Europe/London. Fix that segment's zone |

**What was sent for trips:**

```bash
docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT kind, item_id, for_date, state, attempts, updated_at FROM notification_sends WHERE kind LIKE '"'"'trip-%'"'"' ORDER BY updated_at DESC LIMIT 20;"'
```

`item_id` is the segment (`trip-booking`, `trip-checkin`; since #768, a `trip_segments` id, which for a booking migrated by 016 is also the booking id), the trip (`trip-upcoming`) or the `trip_mail_log` row (`trip-mail`); `for_date` is the UTC date of the reminder's moment (the local date in the current zone for `trip-upcoming` and `trip-summary`).

**Testing on dev** (dev's trip switches default to off):

1. On the phone, enable notifications on the **dev** app (§15), then turn on **Booking reminders** in Settings → Notifications → Trips and set **Other bookings reminder** to 5 minutes.
2. Add a trip covering today with an **activity** booking starting 7 minutes from now in your zone. Within about 2 minutes the phone shows `[dev] <booking title>` with the place and time; tapping opens the trip. The `[trip-reminders] sent — kind=trip-booking` line and the query above show it.
3. Zone: delete the step 2 booking, then add a flight that left `Europe/London` 13 hours ago and landed (end zone `Asia/Tokyo`) an hour ago. Within a minute the log shows `[trip-zone] changed — from=Europe/London zone=Asia/Tokyo rule=booking-ended trip=<id>`, and task reminders and the summary now follow Tokyo time. Delete the trip afterwards: the next tick logs the change back (`zone=Europe/London rule=default`).

**Mail check: forwarded booking emails become drafts (#731 part B).** Every 5 minutes (`utils/tripMailJob.js`, registered at boot from `server.js`) the backend reads the site's Outlook mailbox (`OUTLOOK_EMAIL`) through Microsoft Graph with `Mail.Read`. It reads only a folder called **Trips inside Inbox** (`TRIPS_MAIL_FOLDER` renames it), and only messages received in the last 30 days. It never moves, flags, marks or deletes mail; tidy the folder by hand whenever you like. **Dev and prod both read the folder and both import every booking**, each into its own database. Each server remembers what it has read in its own `trip_mail_log`, so a message is imported once per server, and a reset database re-reading 30 days imports nothing twice. Dev's push switches are off, so you aren't pushed twice.

For each new message:

1. **Sender check** (`utils/tripMailSender.js`). The From address must be `ADMIN_EMAIL` or one in `TRIPS_ALLOWED_SENDERS`, **and** Outlook's own `Authentication-Results` header (authserv-id `mx.microsoft.com`) must show DMARC pass, or DKIM pass aligned with the From domain. SPF is ignored: it fails after the forwarding hop. A message that fails is logged `rejected` with the reason and a masked sender and never read further, and you get the push "Trips email rejected · sender check failed" (no sender in it; one push per run, "3 Trips emails rejected" when there were several).
2. **Reading it** (`utils/tripMailExtract.js`, `extractBookings`: a list of bookings, each with its segments, #768). First schema.org markup in the email (reservations grouped by reservation number: one booking per number, a segment per reservation in time order, its type the one they share, else `other`; a reservation with no number is its own booking), else a known layout read in code (round 7, `utils/tripMailTemplates.js`: Aurigny confirmations read whole, one booking with a segment per leg; a layout that doesn't read falls through to the model, logged `template=aurigny-miss`), else the local Ollama model (never Anthropic), asked for a list of bookings, each with its own type, title, provider and reference and its segments, so a hotel and a car under two references are two bookings; **bookings the model gives under the same reference** (compared without case or spaces) are merged into one, their segments in time order, type `other` when their types differ, before the 20-booking cap and the one-booking reference rule (`bookings_merged=N`); only a reference that looks like one merges: 5 to 40 letters and digits, never a placeholder or plain word (N/A, None, TBC, TBA, Pending, Confirmed, Booked, Paid, Reference, Hotel, Flight, Ticket, Room, Booking, Reservation, Order), printed in the email as a whole token (no letter or digit either side; spaces inside allowed only for a reference with a digit, like `QZX 4TP`, so a capitals phrase such as BOOKING CONFIRMATION or YOUR ITINERARY never counts), with a digit or printed there all in capitals (a reply with one booking object, or in the older flat shape, is read as one booking; a booking's type wins over its segments' kinds, so a `tour` keeps its stays; **a missing or unknown booking type is repaired, not dropped** (#768): the kind its segments share, else `other`, flagged `type-guessed` (`type_repaired=N`; a type in capitals is just the type, and a segment's unknown kind is the booking's when that is a kind); each segment is repaired and checked on its own; **a segment whose start date can't be read is kept** (#768) when it has something real (a kind plus a flight number, a place name, an airport code the table knows or a time), with a stand-in start date and no time on either side (so it never pushes), flagged `date-missing`: from its own readable end when it has one (a flight or train: that day; a stay: the previous segment's date when that is no later than its last night, else the last night, end − 1; any other kind: the neighbour's date when no later than the end, else the end), else the previous segment's own end (else its start), else the next segment's start, in the booking as the model listed it, else the day the email arrived (London; the booking then stays unfiled); an end that can't be read either is the start's date, and any clock time dropped goes in the notes ("Time read: 21:05, ends 07:10 (XQ 301)") (`dates_standin=N`); a booking whose type was guessed as `other` **and** that needs a stand-in date is not saved (too little was read: a newsletter or receipt): it becomes the plain draft (`reason=model-guessed`); beside a booking that is kept there is no plain draft, so what it read is lost (the email still has a draft, and its segments are counted in `segment_dropped=N`); the model's provider is put on one line (whitespace collapsed), in the provider and any title built from it; any other invalid segment is dropped and counted, `segment_dropped=N`, and a booking with no valid segment is dropped; a Booking.com stay's printed fields win over the answer's first segment). **Time-only legs (#768):** when any segment in the answer (a flight, train, stay, car hire, activity or other) has its start or end as a bare clock time ("08:40", no date: small models copy the times but not dates printed on another line), the same model is asked **once more** for the whole email, per booking as the model listed them (before the merge above) (`utils/tripMailLegDates.js`): a fixed question listing each such leg by kind and number, with its flight number, airport codes or city (only ones the airport table knows: no other text from the first answer) and times, then the same email as delimited data, asking only for each leg's `start_date` and `end_date`. The answer is only parsed as JSON; **the year is never the model's**: a date's month and day are used only when exactly one date the email prints has them (worded, ISO or numeric with a year; a yearless date counts with the year inferred from the received date, as for human-style dates; a bare `12/01` never counts), and that printed date's year is taken, so a wrong year from the model is corrected; a month and day printed in two years, or not at all, are refused; it is joined to the bare time, an end is used only when the leg's start is dated, and **every date filled this way is flagged `date-check`**. The fills must then hold together with every dated segment of their booking, in time order (a model may list a return first; the first answer's own dates included): a flight or train arrives within 2 days of leaving (a day before allowed) and no later than the next flight or train leaves; any other kind ends on or after its start. **Each leg is judged on its own** (#768): a breach refuses only the legs in it, a span the leg itself, a connection (leaving before the previous flight or train lands) the later leg, then the earlier one if that doesn't clear it; the fills that pass are kept (`legs_breach=N`). A timeout, junk, a missing leg, a refused date or a leg in a breach leaves that leg's start unread, so it gets a stand-in date (above). It costs up to one more model call per such email: with `TRIPS_OLLAMA_THINK=on` and a model that can't think (each call retried once without), up to 4 × the model timeout in all. At most 20 bookings are taken from one email, the first in the order the markup or the model gives them (`bookings_capped=N`). When nothing is read: if the email prints a trip name and dates, a `tour` booking with one date-only stay from the first day to the last (`template:tour`), else an `other` draft titled with the subject at the received time (`unreadable`; its push says "Forwarded booking", never the subject). **It keeps what the model read that passes the checks** (#768, when no segment could be saved at all): the first known booking type, the first provider that is text (whitespace collapsed), the first reference that passes the merge rule's shape and printed-token check, and in the notes one line per segment with a flight number or an airport code the email prints ("EY 62 LHR→AUH 08:40", then its date when one is read), each kept only when the draft still passes the booking checks, all flagged `model-unchecked` (marker `kept=type,provider,reference,notes kept_lines=N`). Otherwise it carries the reference and forwarded sender the email prints (a date and time a forward header leaves before the sender's name, as Proton's "On <day>, dd/mm/yy at hh:mm <name> <address> wrote:" does, are dropped; if nothing is left, it still holds digits, or there was a date with no time, no provider; a month counts only as a whole word and a bare day and month only with a time, so "3 Marriott Hotels" and "10.30 Travel" are kept). The reference the email prints is used for a booking without one only when the email gives one booking: with several, a booking the markup or the model gives no reference keeps none. Whatever the model reads, the reference, a flight's number and the provider are also read in code (`utils/tripMailFields.js`) when the model's is missing or the wrong shape. **Titles** are built from the booking's fields (`utils/tripMailTitle.js`), for markup and model alike, so every email of a kind gets the same kind of title: a flight is "Flight LGW → BCN" when both airport codes are trusted, else "Flight <airline> <number>", else "Flight to <city>"; a flight booking of two or more legs whose title is built from the fields lists every leg in time order, "/"-delimited ("Flight LHR → AUH / AUH → BKK / BKK → AUH / AUH → LHR", #768), each by its codes, else its cities (a leg with neither keeps the one-leg title), cut at 200 characters on a leg boundary with " / …", for markup, the Aurigny template and the model alike; a stay is the hotel (the start place's name), else the model's title, else the provider, never the room type or the subject; car hire is "Car hire · <provider> · <pick-up city>"; transport is "<mode or provider> <from> → <to>"; an activity is "Activity · <provider> · <name>" (the name without an "Activity", "Tickets for", "Booking:" or "<provider>:" prefix, left out when it is the provider); `other` keeps the model's title. When the fields give nothing, the model's title, then the provider, then the subject is used. **A booking site is never a title or part of one** (`OTA_PROVIDERS` in `utils/tripMailTitle.js`: booking.com, Expedia, Hotels.com, Agoda, Airbnb, Trip.com, Rentalcars, DiscoverCars, GetYourGuide, Viator, Klook, Tiqets and others), so a booking.com stay with no hotel name read is titled with the subject (flagged) rather than "Booking.com", and a Viator tour is "Activity · <tour>". **No time is assumed:** a date the email gives without a time stays date-only (the draft shows the day with no time). **Every booking the email holds is filed** (#768), in one transaction with the email's one log row. If this very message was imported before (its log row deleted by hand), the message is a `duplicate` and makes no draft. Else each booking is checked on its own: one with the same reference and first-segment start date as a booking already here is skipped as a duplicate, and the rest are saved. A booking the database refuses (it ends before it starts) is dropped; if nothing was saved and one was refused, the email is kept as the plain `other` draft (`unreadable`, reason `insert-refused`). The log row is `imported` when at least one was saved, `duplicate` when every one was a duplicate, `unreadable` as before; its `booking_id` is the first booking saved (for a duplicate, the first one already held) and `booking_count` how many drafts it made (0 for a duplicate; empty for a rejected email and rows read before #768). **Read again** (below) skips both duplicate checks: it always adds new drafts, and sets `booking_count` again.
3. **Draft.** It is saved as a **draft** (`source = email`) on the trip whose dates cover its start date (never when that date is only a stand-in from the day the email arrived, #768: it waits unfiled). A dev sample trip is never used: with no real trip covering it, it waits unfiled on the Trips page, where **Check** opens it in the booking form to see and fix what was read (Save changes keeps it an unfiled draft; nothing is looked up on the map unless you press Find on map), and **Add to trip** or **New trip from this** files it. You get one push per email: "Booking to check · <title>, <date>" for one draft, "3 bookings to check · <first title>, <date>" for more (the date reads "date to set" when the first segment's start is a stand-in, #768), opening the first draft's trip (or the Trips page when it is unfiled); none when nothing was saved (switch: **Booking emails**). Once it is on a trip, open the trip and press **Check and accept**.

**PDF attachments (#760).** After the sender check (never before: a rejected email's attachments are never listed), the check lists the email's attachments and downloads its PDFs (`utils/tripMailGraph.js`: non-inline files typed `application/pdf` or named `.pdf`, at most 3, each at most 10 MB; bytes that don't start `%PDF-` are dropped), in memory only. Each is read in its own sandboxed child process (`utils/tripMailPdf.js`: a 1 GB OS data limit, a 256 MB heap, killed at 15 s; at most 40 pages and 60,000 characters kept, cut inside the child; SECURITY.md → Trips has the detail). A **scanned** PDF (under 20 characters of text) is read by **OCR** in the same child: each page (at most 20) is rendered at 200 dpi and read by Tesseract, with 2 minutes for the whole PDF and 30 s a page. Tesseract is in the backend image (`backend/Dockerfile`), so OCR needs the rebuilt image: a normal deploy rebuilds it (the build fails if `@napi-rs/canvas` or `tesseract` is missing); an image without them counts scans as `ocr-missing`. The PDF text goes to the reader after the body, each PDF under `=== Attachment N (PDF, P pages) ===`: the model is given each PDF's **travel blocks** (the extract row below says how they are picked), fitted with the body to the model window `TRIPS_OLLAMA_CTX`, and the code checks read the body and every PDF whole. Fixed layouts (Aurigny, Booking.com) still read the body only. Nothing from a PDF is stored, logged or pushed, and its name is never used beyond the `.pdf` test. A PDF that can't be read never stops the email: it is read from its body as before. **Timing:** a scan can take a minute or two to read, and the focused passes (below) several model questions more; nginx waits up to 900 s on `/api/trips/mail/` (#776), so **Check now** and **Read again** wait for the answer. Past that the page shows "The check is taking a while…"; the check still finishes in the background and its draft appears (reload the page; background jobs for these buttons are #769).

**Model settings on the Settings page (#772).** **Settings → Trips email reading** sets the four trips model settings without editing `.env` or restarting: **Model** (a list of the models the host's Ollama reports at `/api/tags`; a name it doesn't list can't be saved), **Thinking** (on/off), **Timeout** (seconds per model call, 10 to 600) and **Context window** (4096 to 32768 tokens). Each field says **From .env** or **Saved here (.env: …)**; Save sends only what changed; **Reset to .env defaults** clears all four. The `.env` values (`TRIPS_OLLAMA_MODEL`, `TRIPS_OLLAMA_THINK`, `TRIPS_OLLAMA_TIMEOUT_MS`, `TRIPS_OLLAMA_CTX`) are now only the defaults: once a field is saved, editing its `.env` value does nothing until you reset. Saved values live in `app_settings` (`trips_ollama_model`, `_think`, `_timeout_ms`, `_ctx`; dev and prod each their own) and are read once at the start of every mail check (so Check now and Read again too), and by the benchmark, the redacted viewer and the deploy's model smoke check. `OLLAMA_HOST` stays `.env` only, and day questions keep their own 4096 window. While Ollama is down the card keeps the current model (shown as such) and a model change is refused (503); the other fields still save. API: `GET`/`PUT`/`DELETE /api/trips/mail/settings` (admin JWT, the trips rate limit, `no-store`; a save or reset is audited as `trips.mail.settings` with the changed fields and values). Check which settings a run used from the debug line `[trips/mail] extract — asking the local model — model=… think=… timeout_ms=… ctx=… settings=saved|env` (`saved`: at least one field came from the card). A saved value that fails the checks (only by a hand edit of the database) reads as the `.env` value with one `[trips/model-settings] saved <field> is not valid — using the .env value` warning; `[trips/model-settings] could not read the saved settings — using .env` means the database read failed and the run went on with `.env`. To clear them without the page (the same as Reset): `echo "DELETE FROM app_settings WHERE key LIKE 'trips_ollama_%';" | docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'`.

**The model window, `TRIPS_OLLAMA_CTX`** (`.env`, both templates: `8192`, or the Settings page's **Context window**, #772; 4096 to 32768, anything else is the default with one `[trips/mail] extract — TRIPS_OLLAMA_CTX out of range …` warning). It is sent as `num_ctx` on every trips request, and sets how many characters of body and PDF text the model reads: about 5,500 at 4096, 17,799 at 8192, 42,400 at 16384 and 91,500 at 32768 (less the instructions and room for the reply). A bigger window reads more of a long e-ticket but needs more GPU memory and is slower; past what fits in VRAM, Ollama runs part of the model on the CPU and each email takes much longer. Pick it with the benchmark (below): `--ctx 4096,8192,16384` scores each window on your accepted emails and prints `s_per_email=` and `gpu=full|partial` for each; choose the smallest window that scores as well as the bigger ones with `gpu=full`. Then set it on **Settings → Trips email reading** on dev and prod (no restart; or in `.env` with a backend restart, if nothing is saved on the card); the debug line `asking the local model — … ctx=… settings=…` shows it.

**Owner step after this is deployed (#760).** The benchmark's key is only the bookings you accepted from an email. On dev, press **Read again** on the e-ticket email whose flight is only in its PDF (in **Forwarded emails**), then open the new draft, correct anything the reader got wrong and accept it, so that email is in the key and the benchmark scores the PDF reading from then on.

**Focused passes (#776; `utils/tripMailPasses.js`).** A small model can answer the whole booking schema for a short email, but not for a long e-ticket or a many-day itinerary. So when the single question (with its leg-dates question) gives **no booking**, including when it failed with a model error such as a timeout, the reader asks small questions instead, in this order, and saves every booking they give (`method=passes`):

1. **The tour reader** (`utils/tripMailTour.js`), when the PDFs (else the body) hold 2 or more Day blocks (a `Day N` heading, or an OCR'd `DAY N` line on its own). One question per day, in reading order: the night's town and country, the lodging if named, up to 4 short lines, meals and any travel. Each day question is sent with `num_ctx` **4096** (a day is short); at most **20** day questions per email, and none started after **600 s** in all; later days keep their `Day N` heading as their day line. The town and lodging are kept only when that day's text prints them, travel only when both places are printed. It builds one `tour` booking: a stay per run of nights in one town (named by its lodging, else "Hotel"), a date-only flight or transport segment per travel line, the day lines, zones from the town, else the country, else the fallback (flagged). Its dates come from a printed range (`Dates: … - …`, `Trip Date: …`); with none the days start on the received date, flagged `date-missing`, and the draft is unfiled (fix it with **Shift dates**); a range whose days differ from the Day blocks by more than one has its start flagged `date-check`.
2. **The flights pass** (`utils/tripMailPassFlights.js`), when the body or a kept PDF block that isn't a day holds a flight number or a route heading: one question for every leg (flight number, from, to, date, departure and arrival time), each value checked in code (a printed flight number, a date the email prints, times by the clock reader), then read by the same checks as the single question's answer (airport codes, zones, leg dates). **Flight blocks read in code** (`utils/tripMailFlightBlocks.js`): when the model's flights answer gives no usable leg (`empty`, `not-json` or `model-error`), the PDFs' e-ticket flight blocks are read in code instead, with no model call; with the passes stopped by an earlier model error they are still read, with no question (`outcome=stopped`). A leg needs, in one kept block (a route heading on its own joins the next block on its page): a route line with ✈ or → (a dash never; a second arrow never); a flight's context by structure only (✈ in the route, a table header whose first column is Flight, or the number labelled `Flight: ZZ 123` at the start of a line or column; "flight" in prose never); no word of a transfer, car hire, train, ferry or stay in the section (pick-up, car, hire, train, platform, station, hotel, check-out, room, night…; a bag drop-off line is fine); never a tour's Day block; both route ends airports (a table code printed with the place, a city the airport table knows, one airport or several, an airport's name, or an airport in that end's column of a two-column line below, as column tickets print them; a hotel, resort or city centre never), and two different airports (ends that resolve to the same one, an inter-terminal transfer, never); the stop words checked over the whole block, its heading too (also coach, resort, meet, meeting point, arrivals hall, collect); exactly one line holding two clock times and nothing else (departure, arrival; `Collect 10:00  Return 17:00` is never one), at most 3 lines from the flight number line and under no other header (`Bag drop  Opens  Closes`, `Online check-in`: a words-only line right above the times must name departure, arrival or the flight, and no opening, closing, lounge, bag, check-in, boarding, gate or parking times: `Departure lounge  Opens  Closes` is never one), exactly one flight number (starting a line or after "Flight") and a date the email prints (the first date of the first line holding one; a later date on that line is the arrival date, used over the "earlier time means next day" rule). A block with two routes per flight number, or anything else that can't be paired, gives none. Each end's airport code is, in order: a code printed at that end (`Sampleton (ZQA)`), the end's own text naming an airport, an airport named (or coded) on the lines below (a row starting Departure/From goes to the start and Arrival/To to the end, whatever its column; otherwise by column, a terminal after the name left out, a line of more columns when exactly two of its cells name airports; when the table knows an end's city, only one of that city's airports: a name of the other end's city goes to that end, a name of neither is ignored; a made-up city keeps the column rule but never the other end's airport), else the city's only airport (flagged `code-from-city`, as is a short name like Heathrow); a city with several airports and none named gets no code (never one guessed), its zone from the city when its airports share one, else the fallback, flagged. Each end's city is the route line's city text. These codes and cities are kept as read: a code printed elsewhere in the email (`codes=email`) never replaces them. A debug line `[trips/mail] extract — flight blocks — legs=N ends=N codes=N cities=N` counts, whenever the blocks are read, the route ends given a code and a city (many ends with no code: the tickets name no airport for a city with several, or print the names in a layout the columns don't match; look with the viewer's `--pdf`). The legs go through the flights pass's own checks and the single question's as a model answer would. On a read booking with a leg to fill that the answer has no leg for, the blocks' leg with that flight number fills it (an empty code from the block reader, even one read from an airport's name, and that end's zone when it had none or the fallback, its `zone-fallback` flag dropped, a zone read from the email kept; and an empty city, which counts in `filled=N`). The flights debug line then ends `source=blocks` and the marker gains ` flight_blocks=N`. Every segment read or filled from the blocks is flagged `layout-read` on its start date ("Read from the ticket's layout: check it"), so the owner always checks it before accepting.
3. **The items pass** (`utils/tripMailPassItems.js`), unless the tour reader gave a booking, when the body or a kept non-day PDF block holds a stay, car or activity word with a date: one question for every hotel stay, car hire and activity (kind, name, town, dates and times as printed), one booking each; a name or town the email doesn't print is dropped, an item with no printed start date is dropped, and a stay whose end isn't after its start loses its end.

When the passes give several bookings, none keeps the email's printed reference (whose it is can't be known). When they give bookings but no tour, and the email reads as a tour today (the `template:tour` fallback: a `Trip:` and `Dates:` body), that tour draft is added beside them (marker ` tour_fallback=1`, method still `passes`), so a failed tour reader never loses the tour draft an e-ticket beside it used to leave. When they give none, the tour fallback or plain draft follows as before. When the single question **did** read the email, a pass runs only to fill gaps: a `tour` booking with at most one segment, or one on a stand-in date, is re-read by the tour reader (when the email holds 2 or more Day blocks), whose booking replaces it when it has more segments; a flight booking with a leg on a stand-in date, with no departure time, or with no airport code and a fallback zone gets **one** flights pass, which fills only those empty fields on the legs whose flight numbers match (nothing already read is replaced; a filled leg that fails the checks or ends before it starts stays as it was; the legs keep the order read, only a leg whose date was filled moving into place). An email that reads well asks the model exactly as many times as before. The **first pass call that throws** (a timeout, Ollama down) stops every later pass and day question for that email (`passes stopped`). A bug in a pass never loses the draft (`passes failed`, warn). Time: a 13-day tour is about 15 model calls, often a minute or two, up to the limits above; the mail check runs in the background, and Check now and Read again wait for it (above). **Long runs:** a check with several pass-heavy emails can take longer than 20 minutes. The ticks inside it are skipped at info (`run skipped — the previous run is still going`, not a fault), and the run it records for the Stats page has the run's **finish** time as its `at` (its start plus the `ms` on its `[trips/mail] run —` line), so the Trips mail row is fresh as soon as it ends. Only while a run is still going past 20 minutes can the row show "Last run over 20 minutes ago"; if it stays red after that run's `[trips/mail] run —` line, the job has really stopped. Logs: the marker's ` passes=… filled=N days=N days_read=N` and the debug lines in the table below, counts only.

**Review flags** (migration 014, `trip_bookings.review_flags`). Each value read from an email that you should check is flagged **on its field**: in the **Check** and **Check and accept** forms the field has an amber outline and a reason under it, a summary at the top says how many things are left ("3 things to check"), and the drafts lists and timeline show "⚠ 3 to check" on the booking. **Looks right** under a field clears its flags without changing it (`PATCH` with `clear_flags`); changing the field clears its flags when you save; **Accept** clears them all, but is refused (409 "Set the missing dates first", shown under the form) while any segment's start or end date is still flagged `date-missing` (#768): set the date, or press Looks right, first. Nothing from schema.org markup is flagged, nor a zone from a flight's airport code or the place's city, nor an end that took the start's zone. Only fields the form shows are ever flagged, so the badge and the summary always agree: a value the form has no box for (a model's `details` that isn't an object, a detail the booking's type doesn't have) is dropped unflagged, and changing a booking's type drops the detail flags the new type has no box for. Retyping a zone in another case or spelling (`europe/london`) isn't a change: its flag stays. What each reason means:

| Shown under the field | Reason | Why |
|---|---|---|
| Time zone not found: check the times | `zone-fallback` | Nothing matched, so the zone is the Europe/London placeholder (also the unreadable `other` draft's zone) |
| Time zone taken from the country: check it | `zone-country` | Only the country placed it (a country with one clock) |
| Time zone guessed: check it | `zone-model` | The model's own zone, with no airport, city or country to confirm it |
| Time zone from the UTC offset: check it | `zone-offset` | An `Etc/GMT` zone from an offset printed with the time: right for that day, but it ignores summer time |
| Assumed: the email gave a date only | `time-assumed` | Old drafts only: before #768 the usual time for the type was put in. Migration 016 turned those times back into dates and dropped the flag; the reader no longer sets it. A date with no time now stays date-only, and a model's 00:00 counts as a date only unless the email prints midnight as a time: `00:00` or `0:00` (not a price like `€0.00` or an offset like `UTC+00:00`), `12am` / `12:00 a.m.`, `24:00`, `00h00`, or `midnight` that isn't a deadline (`until`, `before` or `by midnight`) |
| No time found: this is when the email arrived | `time-unknown` | The unreadable `other` draft (nothing read, or the database refused what was read): its start is the email's arrival time, not a booked time |
| Check the date: the weekday or year may be wrong | `date-check` | Always on a time-only leg's date from the model's second answer (`dates_filled=N`: its day and month are printed in the email, but which year and which leg are the model's reading). Otherwise: the model wrote the date as the email prints it ("Mon 30 Jan 18:00"), which is read in code (log marker `dates=parsed`), and something about it looks wrong. With no year printed, the date is the first on or after the received date minus 2 days, this year or next (`year=inferred`; a 29 Feb neither has is not read). A date is **never moved** to fit: it is flagged instead when the printed weekday doesn't fall on it, when an inferred date is 330 days or more after the email arrived (perhaps the wrong year), or when a printed date is more than 2 days before the email arrived |
| Taken from the email subject | `title-subject` | The model gave no usable title (also the unreadable draft's title) |
| No title found | `title-default` | No title and no subject: "Forwarded booking" |
| Airport code not printed in the email: not used | `code-unprinted` | The model gave a code the email never prints, and no code from the email or the airport's name took its place, so the field is empty |
| The model read a different airport: check it | `code-mismatch` | The email prints another code for that end (a pair like `LHR → AUH`, a bracketed code, a terminal or a Departure/Arrival label) and doesn't print the model's in such a pattern, or the airport's name gives another, so that one is used instead of the model's (log marker `codes=`) |
| Airport guessed from the city: check it | `code-from-city` | No code was printed or named, so the code is the only airport the table has for the place's city (log `codes=…city…`); a small airfield of that name would be taken too. Also set (round 7) when the code came from a short airport name such as Heathrow, Changi or Suvarnabhumi, the model's or two printed in the email (log `codes=…name…`) |
| Flight number read from the email: check it | `flightno-email` | The model gave no flight number (or only digits, or a word), and the one used was read from the email for an airline not in the known list (`utils/tripMailFields.js`): a two-letter code next to the airline's name. Known airlines (Etihad, Aurigny, easyJet…) are matched by their own code and not flagged |
| Couldn't read this: please fill it in | `dropped` | The model gave a value that failed the checks, so the field is empty |
| Date missing: set it | `date-missing` | #768: no start date could be read for this segment (a time-only leg whose date wasn't printed or was refused, or a start the reader can't read), so it holds a stand-in: from its own end, a nearby segment's date, else the day the email arrived, with no time (any time read is in the notes). On the end too when the end is that stand-in. It never pushes until a real date and time are set, and **Accept** is refused until it is set or cleared with Looks right |
| Type guessed from the segments: check it | `type-guessed` | #768: the model gave no booking type, or one that isn't a type, so the booking takes its segments' shared kind, else Other (on the booking's **Type**) |
| Read by the model but not checked: check it | `model-unchecked` | #768: the plain draft of an email no reading could save keeps what the model read that passes the checks: the booking type, provider, reference, and lines in the notes (flight numbers and printed airport codes per segment) |

These replace the notes lines "Time zone not found: check the times." and "Times assumed (the email gave dates only)." that drafts carried before; a draft's notes now hold only the model's own notes (since #768 each booking in an email is its own draft, so there is no "This email had N bookings" line). Drafts made before migration 014 keep their old notes lines and have no flags. Logs are unchanged (markers only); the audit row for a Looks right is the usual `trips.booking.update` with the type.

**Model smoke check** (dev deploys, warning only). After the tests, a dev deploy runs `backend/scripts/tests/trip-model-smoke.js` in the backend container: the real reader on the real model (the settings in force: the Settings page's, else `TRIPS_OLLAMA_MODEL`, else `OLLAMA_MODEL`, #772; its first line says `settings=saved|env`) with five made-up emails: a flight with printed codes, a hotel with dates only, an e-ticket whose body only says it is attached and whose made-up flight is in its PDF (`e-ticket-pdf`, read first by the real PDF reader, so the model sees its travel blocks, #760), a 4-day walking tour whose days are only in its PDF in an OCR-style `DAY N` layout, with a printed date range and one boat (`tour-pdf`, #776), and a guesthouse stay written in prose with no fixed layout (`guesthouse`, #776). The focused passes run as on a real email. It never fails or rolls back the deploy, and prod never runs it. What the report shows:

| Report line | Meaning | What to do |
|---|---|---|
| `[deploy:trip-model-smoke] … status=ok passed=5 total=5` | The model read all five emails right | Nothing |
| `… status=warn passed=4 total=5`, warning `misread a test email (hotel:end)` | The model got those fields of the first booking's first segment wrong (field names only: `type`, `reference`, `start`, `end` (the hotel's dates, with no times: #768 assumes none), the airport codes, `flight_number` (the e-ticket's), `stays` (the tour's stay count) and `town` (its first stay's town); `method` when neither the single question nor the passes read it (a plain draft, or the one-stay tour fallback for the tour); `pdf` when the e-ticket's PDF didn't read (the PDF reader is broken: run `npx vitest run tests/utils/tripMailPdf.test.js` in the container); `timeout`/`error` when it ran past its limit or failed: the case's worst-case model calls × the model timeout + 45 s (flight, hotel, e-ticket-pdf and guesthouse 4 calls, 285 s by default; tour-pdf 7, 465 s)) | Usually a model change or a prompt change. Run it again by hand (below); if it keeps missing, compare another model (`TRIPS_OLLAMA_MODEL`) before trusting new drafts |
| `… status=skipped reason=unreachable` or `reason=model-missing`, warning `not run: Ollama …` | Ollama didn't answer, or the model isn't pulled there. Real emails become plain `other` drafts until it's back | `docker ps -a \| grep ollama`; `curl -s http://localhost:11434/api/tags`; `docker exec ollama ollama pull <model>` |
| `… status=warn reason=crash exit=N`, warning `crashed (exit N, no result …)` | The script itself failed: an exit code it never uses, or no `status=` line (a module error, the container gone). Its output is in the deploy log; `reason=timeout` instead means the exec ran past its limit: the five cases' 23 worst-case model calls × the model timeout + 5 × 45 s + 30 s, at least 300 s (1635 s by default; the model timeout is the one in force, asked of the backend first with `trip-model-smoke.js --timeout-ms` (the report log says `Trips model timeout in force: N ms (settings=saved|env)`), else `.env`'s `TRIPS_OLLAMA_TIMEOUT_MS`, #772; the warning names it; the passes and the tour's day questions add calls, #776, and each PDF read may take 15 s, #760) | Read the `[trip-model-smoke]` and error lines in the deploy log, then run it by hand (below) |
| `… status=skipped reason=skip-flag` | The deploy ran with `--skip-vitest` | Nothing |

By hand, on the server (a first line `model=… think=… timeout_ms=…`, then one line per email, field names only; exit 0 pass, 1 a miss, 2 Ollama not there):

```bash
cd ~/MyPortfolioSite-dev && docker compose exec backend node scripts/tests/trip-model-smoke.js
```

**Viewing one forwarded email, redacted (dev only, for debugging extraction).** To see what the reader saw in a real email, on the dev server only:

```bash
# The log row's id: from the Forwarded emails list's row, or the query under "What the mail check did" below (add id)
cd ~/MyPortfolioSite-dev && docker compose exec backend node scripts/trip-mail-view.js <trip_mail_log id>
# Also run the real reader on it (the local model) and show its working
cd ~/MyPortfolioSite-dev && docker compose exec backend node scripts/trip-mail-view.js <trip_mail_log id> --extract
# Also read its PDF attachments (#760) and show their text and structure; add --extract to run the reader with them
cd ~/MyPortfolioSite-dev && docker compose exec backend node scripts/trip-mail-view.js <trip_mail_log id> --pdf
```

It reads that one message through Graph (`Mail.Read`, one lookup by its Message-ID, never the folder listing, never a change to the mail) and prints, to the screen only: the subject, the received time, the sender (redacted to `[email]` like the body), then the body exactly as the model is given it (HTML as plain text), with a `--- model reads up to here ---` line at the budget cut (the characters that fit `TRIPS_OLLAMA_CTX` beside the instructions and the reply: 17,799 at the default 8192) and any text past it below. `--extract` adds the model's reasoning (only with `TRIPS_OLLAMA_THINK=on`), its raw reply (and, for time-only legs, the second answer under `== Model raw reply (leg dates question)`), the email's airport-code candidates, the booking, the review flags and the extract log marker. `--pdf` (#760) also fetches and reads the email's PDF attachments as the mail check does (in memory, the same sandbox) and prints `PDFs: found=N read=N pages=N chars=N`, one `Attachment skipped — reason=… count=N` line per skip or failure reason (the `pdf —` line's reasons below; never a name), `Model text: body=N pdf=N cut=N budget=N` (what the model is given of each), `Focus: focus=K/N` (travel blocks kept / total), then the body and each PDF whole: `=== Attachment N (PDF, R of P pages read, C chars) ===` (`(scanned, OCR)` when read by OCR), `--- page N ---` per page, headings as `# ` lines with their size beside the page's body text (`[1.6×]`), `[kept]` after the first line of each kept block, and the cut line where the model stops reading (for a PDF with kept blocks, a `--- the model reads N of the M chars of the [kept] blocks ---` line after it when the budget cuts them). An attachment fetch that fails prints `Attachments not read — code=…` and the body still shows. With `--extract` the reader is given the PDFs too. Many `focus=0/N` emails whose drafts miss the booking mean the travel-block signals miss that layout: look at which lines hold the flight. **Everything printed is redacted** (`utils/redactText.js`): email addresses → `[email]`, also `mailto:`, `@` written as `%40`, `&#64;` or a full-width `＠` (in URL paths too), `name [at] domain [dot] com`, `name at domain dot com` (both words needed) and `sam.sample at example.com` (only the @ as a word; the local part must hold a dot, digit, `_`, `+` or `-`, so prose like "stay at Hotel.com" and a plain `sam at example.com` are kept, unless the domain is a common mail provider such as Gmail, Outlook, Yahoo, iCloud or Proton: `sam at gmail.com` is redacted); phone numbers → `[phone]`: a leading `+` or `00`, a leading 0 then 9 or more digits, a bracketed area code then a phone layout (`(020) 7946 0000`, `(212) 555-0199`), or a space- or dash-separated layout like `202-555-0143` (dots count as separators only after a `+`, `00`, `0` or bracket, so a Booking.com number like `4312.887.123` stays); card numbers (13 to 19 digits that pass the Luhn check) → `[card]`, so masked forms like `**** 1234` and e-ticket numbers (which fail it) stay; IBANs, any case → `[iban]`; a URL's query string and fragment → `?[…]`, also for a URL with no scheme (`www.ex.com/login?…`, `ex.com/reset?…`). Names, booking references, addresses, flight and hotel details, times, dates, prices and plain digit runs (an 8-digit hotel confirmation) are not redacted. Every pattern is bounded, so even a huge or hostile email is redacted in milliseconds. Nothing is written to a file or the logs (the real reader still logs its usual `[trips/mail] extract —` marker line). It refuses with exit 2 unless `DEPLOY_ENV=dev`, and always when `DB_NAME=portfolio_prod` or `NODE_ENV=production`, whatever `DEPLOY_ENV` says (the dev container runs `NODE_ENV=development`); exit 1 means no such row or Graph refused (`code=…`, e.g. `message-not-found` when the email has left the mailbox). Any other error prints only `[trip-mail-view] failed — err=<name> code=<code>`, never its message or stack, and exits 1. An AI helper may run it only with the owner's go-ahead, for debugging.

**Scoring the reader against accepted bookings (dev only; #760).** The benchmark re-reads, through Graph, the email of every booking you accepted from an email (confirmed, `source = 'email'`, its email still in `trip_mail_log`), runs the real reader on it (local Ollama) and scores it against the booking as it is now, your corrections included. Drafts and hand-entered bookings are never in the key; an email with no accepted booking isn't scored. Nothing is saved.

```bash
# Every accepted email, with the model settings in force (Settings → Trips email reading, else .env, #772), PDF attachments read
cd ~/MyPortfolioSite-dev && docker compose exec backend node scripts/trip-mail-bench.js
# Compare model windows, or the reader without the PDF text; --log <trip_mail_log id> runs one email
cd ~/MyPortfolioSite-dev && docker compose exec backend node scripts/trip-mail-bench.js --ctx 4096,8192,16384
cd ~/MyPortfolioSite-dev && docker compose exec backend node scripts/trip-mail-bench.js --no-pdf
# The model given each PDF whole instead of its travel blocks, to compare
cd ~/MyPortfolioSite-dev && docker compose exec backend node scripts/trip-mail-bench.js --no-focus
# PR 1's reader, without the focused passes (#776), to compare with the default --reader multipass
cd ~/MyPortfolioSite-dev && docker compose exec backend node scripts/trip-mail-bench.js --reader single
# One email in detail: its field names by outcome, segment positions and flags (names and counts only; docs/TESTING.md)
cd ~/MyPortfolioSite-dev && docker compose exec backend node scripts/trip-mail-bench.js --detail 2
```

It prints counts only, the same whatever is in the mailbox: per window, one line per email in run order (`#3 method=model pdfs=1 bookings 1/1 segments 2/2 fields 21/24 s=14.2`: bookings and segments matched of the accepted ones, fields right of those counted, the reader's seconds; ` pdf_fail=1` after `pdfs=N` when the email's attachments couldn't be fetched or read, so it was scored on its body alone, as the mail check would read it), then one `field right/counted` line per scored field (booking type, reference, provider; segment kind, start and end date, time and zone, start and end city, flight number, departure and arrival airport) and `overall N.N%`, then `ctx=N s_per_email=X gpu=full|partial|unknown` (`full` when Ollama's `/api/ps` shows the model all in VRAM). A field counts as right, wrong, missing (only the booking has it) or extra (only the reading has it); one absent on both isn't counted. Bookings are matched by reference, then by first-segment start date and type; segments by kind and start date, then by order. Times compare as HH:MM, zones exactly, cities ignoring case. It never prints a subject, body, value, reference, place, date, title or log id; an email whose message can't be read, or whose reading throws, prints `#N failed — err=<name> code=<code>` (e.g. `message-not-found` when the email has left the mailbox) instead of its line. The logger is silenced for the run. Refused (exit 2) off dev like the viewer; exit 1 for a usage error, an empty key or any failed email. An AI helper may run it without asking while working on the trip mail reader (it prints counts only). `--reader multipass` (the default) is the reader as it runs, with the focused passes; `--reader single` is PR 1's reader without them (#776); the email lines show `method=passes` for an email the passes read. `--detail N` adds `detail …` lines after email N's: the marker's counts, then per booking and segment pair their positions (`p=` reading, `k=` accepted), the scored field names right/wrong/missing/extra and the segment's flags as `field:reason` (never a value).

**Forwarded emails, Check now and Read again** (Trips page, the collapsed **Forwarded emails** section; #763 pulled into #764). It lists this server's `trip_mail_log` rows from the last 30 days, newest first (at most 200): when the email arrived, its outcome, and the booking it made (a link to its trip, or "Unfiled draft"), "Removed" when that booking was deleted, or the masked sender and reason for a rejected one. **Check now** runs the real check at once (`POST /api/trips/mail/check-now`; while it waits the page says "Checking… this can take a few minutes for PDFs and tours", and nginx waits up to 900 s on `/api/trips/mail/`, #776, where other API routes keep its 60 s) and shows what it found ("Checked 2: 1 imported, 1 unreadable", "Mail isn't set up yet", or "A check is already running" while the 5-minute run is going); it also asks for the token again if the check was latched as not configured (still refused: latched again). **Read again** on a row (`POST /api/trips/mail/log/<id>/reread`) marks it `requeued` and runs the check: the email goes through the whole check again (the sender check included, so a rejected email is rejected again until `TRIPS_ALLOWED_SENDERS` lists it; the duplicate checks are skipped) and makes a **new** draft; the draft it made before is kept as it is (delete it on the Trips page if you don't want it). The row then shows its new outcome. A row whose email has an Outlook link shows **Open email ↗**, which opens the original email in Outlook on the web in a new tab (you need to be signed in to that mailbox). Only Outlook's own links are kept (`outlook.live.com`, `outlook.office.com`, `outlook.office365.com`, `outlook.office365.us`); anything else is stored as nothing, with the debug line `[trips/mail] link dropped — web_link=dropped reason=…` (never the URL), and that row shows no link. A row with no link (read before migration 015, or Graph gave none then) gets its link from the next mail check that still lists the email (the last 30 days), without reading it again or making a draft: one `UPDATE`, Outlook links only, never over a link already there and never on a `requeued` row (its re-read sets it), logged as `[trips/mail] links filled — n=N` (a count only, and only when some were filled; `links not filled — err=…` is a warning, and the next run tries again). A re-read always replaces the stored link with what Graph gives now, so if Graph gives none (or a non-Outlook one) that time, the row loses its old link. While a check is running, Read again answers "Queued" and that run or the next one reads it. A queued email the mailbox no longer holds (deleted in Outlook, or older than 30 days) stays **Queued** and drops off the list after 30 days. Check now has a limit of 6 a minute and Read again one of its own of 60 a minute (it only marks the row; a run starts only when none is going), 429 after that, and both apply to you too. Pressing Read again on many rows can start several short runs back to back (each one when the last has finished); that is fine, since the running guard keeps them from overlapping. Emails older than 30 days can't be read again (the check only reads 30 days back).

**Setting it up (once; on dev and prod).** The trips forwarding address is an alias on the site's domain. It is never written in the repo or on GitHub; use the one you chose.

1. **Namecheap** → Domain List → the site's domain → **Manage** → **Redirect Email** (Email Forwarding) → **Add forwarder**: alias = the trips forwarding address's local part, forward to = the site mailbox (`OUTLOOK_EMAIL`). Save.
2. **Outlook** (outlook.live.com, signed in as the site mailbox): in the folder list, right-click **Inbox** → **Create new subfolder** → `Trips`. Then Settings → Mail → **Rules** → **Add new rule**: condition *To* = the trips forwarding address (or "Recipient address includes" it), action *Move to* → **Inbox / Trips**. Save.
3. **Re-consent for `Mail.Read`** (the old refresh token can only send). On Windows, as in §6 (Docker Desktop stopped so port 3001 is free), run `node scripts/generate-outlook-refresh-token.js` with the Azure app's client id and secret, sign in as the site mailbox, and accept the new **Read your mail** permission. Put the new refresh token in `.env` as `OUTLOOK_REFRESH_TOKEN` on **dev and prod** (`micro ~/MyPortfolioSite-dev/.env`, `micro ~/MyPortfolioSite/.env`), then restart each backend (`docker compose up -d backend` in each folder). It also keeps sending mail (it carries `Mail.Send` too). **Until then** the mail check logs `[trips/mail] not configured — reason=no-mail-read` once per boot and does nothing (until a restart, or **Check now** on the Trips page, which tries the token again); trips by hand work as before, and the Stats page shows **Trips mail: Off**.
4. **Allowed senders.** If you forward from an address other than `ADMIN_EMAIL`, put it in `.env` as `TRIPS_ALLOWED_SENDERS=` (comma-separated) on **dev and prod** (both read the mailbox), then restart. That address's provider must sign its mail so it passes DKIM or DMARC at Outlook. Gmail, Outlook.com, iCloud and Proton do. A custom domain without DKIM is rejected, and you get the reject push.
5. **Test it.** Forward a booking confirmation to the trips forwarding address. Within about 5 minutes (plus the forwarding delay) it is a draft on the Trips page, and the log shows `[trips/mail] run — checked=1 imported=1 …`. If it was rejected instead, open the message in Outlook → **View message source** and find the first `Authentication-Results:` line (Outlook's own, starting `mx.microsoft.com`). It needs `dmarc=pass` for your From domain, or `dkim=pass header.d=<your From domain>`.

**Reading the mail check logs** (never a subject, body, reference or full sender):

```bash
docker compose logs backend --since 1h | grep '\[trips/mail\]'
```

| Line | Meaning |
| --- | --- |
| `[trips/mail] scheduled — every 5 minutes, reading 30 days` | Registered at boot |
| `[trips/mail] run — checked=N imported=N rejected=N unreadable=N duplicate=N ms=… result=ok` | One run: `checked` is new messages (not already in this server's `trip_mail_log`); the other counts are emails by outcome, not bookings. At `debug` when not configured |
| `[trips/mail] filed — saved=N duplicate=N refused=N outcome=imported\|duplicate\|unreadable log=<id>` (info, #768) | One email's bookings filed: `saved` drafts made (the plain draft counts when every booking was refused), `duplicate` bookings skipped as already here (every one when the message was already imported), `refused` bookings the database refused and dropped. `refused` above 0 with `outcome=imported` means a booking from that email is missing: open the email (Forwarded emails → Open email) and add it by hand. Counts only |
| `[trips/mail] not configured — reason=no-mail-read` (warn, once per boot) | The refresh token has no `Mail.Read` (token refused, or Graph 403 / `ErrorAccessDenied`). No token is asked for again until a restart or a Check now. Fix: setup step 3. `reason=no-outlook` means the `OUTLOOK_*` settings aren't set at all |
| `[trips/mail] graph refused — status=403 code=ErrorAccessDenied` (info) | The detail behind that line (`status=token code=invalid_grant` when the token request itself was refused) |
| `[trips/mail] token refused — status=token code=invalid_grant` (error) | A token that worked (an ok run this boot, or the last recorded run) is now refused: revoked or expired (`invalid_grant`, `interaction_required`, Graph 403). Not latched: it asks again each run. Stats shows **Failed** with "worked before and is now refused". Fix: setup step 3 |
| `[trips/mail] graph failed — status=500 code=…` (error) | Graph or the network failed (`status=none code=token-request-failed`: the token endpoint couldn't be reached; `code=bad-next-link`: Graph's next-page link pointed off Graph, so it wasn't followed). Nothing was read; the next run tries again. Stats shows **Failed** |
| `[trips/mail] folder not found — name=Trips parent=Inbox` (error) | No folder of that name inside Inbox: setup step 2, or fix `TRIPS_MAIL_FOLDER` |
| `[trips/mail] rejected — reason=not-owner sender=ab***@example.com` (warn) | From isn't `ADMIN_EMAIL` or in `TRIPS_ALLOWED_SENDERS` (check the list on this server) |
| `[trips/mail] rejected — reason=auth-failed sender=…` (warn) | From is allowed, but Outlook's own result shows no DMARC or aligned DKIM pass (see setup step 5); also a forged From |
| `[trips/mail] pdf — found=N read=N pages=N chars=N ocr_pages=N skipped=<reason:N,…> failed=<reason:N,…> ms=N` (info, #760) | One accepted email's PDF attachments (no line for an email without attachments): `found` PDFs downloaded, `read` of those read, `pages` and `chars` read in all, `ocr_pages` pages read by OCR (scans), `ms` the time for the lot. `skipped` counts attachments not downloaded: `not-pdf` (another file type, a link attachment, or bytes that don't start `%PDF-`), `inline` (a PDF sent inline; an inline image counts as `not-pdf`), `item` (an attached email), `too-big` (over 10 MB, listed or downloaded), `over-count` (past the 3rd PDF). `failed` counts PDFs that didn't read: `encrypted` (needs a password), `broken` (not a readable PDF, or the reader crashed), `timeout` (past 15 s, or OCR past its 2 minutes), `memory` (hit the memory limit), `no-text` (under 20 characters even after OCR: a blank or unreadable scan), `ocr-missing` (a scan, but OCR can't run: `@napi-rs/canvas` doesn't load or `tesseract` isn't installed; rebuild the backend image), `fetch` (the attachment download failed, line below). `none` when there are none. The email is read on (from its body when nothing read) |
| `[trips/mail] pdf child — exit code=<n\|none> signal=<s\|none>` (warn, #760) | A PDF's child process ended without a result, and not by running out of memory or at the time cap: the PDF is counted as `broken` in `failed=` above. Only the exit code and signal are logged, never its stderr. Now and then, a PDF pdfjs can't cope with; on every email, the reader itself is failing to start: run `docker compose exec backend npx vitest run tests/utils/tripMailPdf.test.js` |
| `[trips/mail] pdf worker — reason=timeout\|memory` (warn, #760) | A PDF's child process was killed at the time cap, or ran out of memory: the PDF is counted in `failed=` above. Now and then, a huge or hostile file; on every email, look at server load (`docker stats`) and, for `memory`, the PDF sizes |
| `[trips/mail] pdf fetch failed — status=N\|none code=…` (warn, #760) | Listing or downloading the attachments failed at Graph (`status=` its HTTP status, `none` for a network or token failure): counted `failed=fetch:1` and the email read from its body. The next email tries again; a lasting 403 means the token lost `Mail.Read` (setup step 3) |
| `[trips/mail] extract — method=schema\|template:aurigny\|template:booking\|model\|passes\|template:tour\|none …` | How the bookings were read (`passes`: the focused passes read an email the single question didn't, #776; `model=<reason>` says why the single question didn't, e.g. `model-error`); on `model`, `passes`, `template:tour` and `none` lines (`none`: the passes ran and found nothing), ` passes=tour,flights,items` names the passes that ran, ` tour_fallback=1` (on `passes`) today's tour fallback added beside pass bookings that held no tour, ` flight_blocks=N` the legs the flight blocks read in code supplied (the model's flights answer gave none, or none for a leg to fill), ` filled=N` the flight fields the flights pass filled on a booking the single question read, and ` days=N days_read=N` the tour's Day blocks and the days read with a town (each part only when it applies); every extract line ends `bookings=N segments=N` (how many bookings and segments in all, counts only), then `bookings_merged=N` (the model's bookings merged into one with the same reference; also a debug line `merged — source=model bookings_merged=N`), then, when the model was asked again for time-only legs, `dates_asked=N dates_filled=N dates_refused=N` (dates asked for, used and refused; the debug line `[trips/mail] extract — leg dates — outcome=filled\|partial\|none\|not-json\|no-legs\|model-error err=… legs=N … [legs_breach=N breach=span,connection]` says why), then `legs_breach=N` (legs whose dates a span or connection check refused, #768), `dates_standin=N` (segments kept with a stand-in start date, flagged `date-missing`), `type_repaired=N` (bookings whose type came from their segments, flagged `type-guessed`), then `segment_dropped=N` (the model's segments dropped as invalid), `segments_capped=N` (segments past 60 in one booking: from markup the latest are cut; from the model, those listed after the 60th, cut before any repair) and `bookings_capped=N` (bookings past 20 in one email, the last given, cut; also a debug line `capped — source=… bookings_capped=N`) when not 0, then, when PDF attachments were read (#760), `pdfs=N pdf_chars=N cut_chars=N ctx=N focus=K/N` (PDFs read, their characters given to the model, body and PDF characters cut to fit the budget, the window; over budget the body is sure of a quarter, the PDFs share the rest in order and room they leave goes back to the body; `focus=K/N`: the PDFs' travel blocks kept / total, `utils/tripMailPdfFocus.js`. A PDF is cut into blocks at each page break and heading, and a block with 2 kinds of travel signal (a clock time, a date, a flight number, an airport in the table, an arrow between two places, a word like depart, check-in or hotel) or a booking reference is kept, and when 2 blocks or more start with a `Day N` heading, or a `Day N` line on its own that OCR didn't mark by size (`DAY 1`, `Day 3 · Town`; never a sentence), a tour itinerary, every such day is kept, whatever its signals; the model's two questions get only a PDF's kept blocks within the budget, or the whole PDF when none was kept (`focus=0/N` for it), while the code checks of dates, codes, references, salvage and the tour fallback read the body and every read PDF's whole text (each up to 60,000 characters), never cut at the budget. `focus=off` only from the benchmark's `--no-focus`. Many emails with `focus=0/N` and no bookings: the blocks' signals miss that layout; look with the viewer's `--pdf`, which marks kept blocks `[kept]`). The marker's other fields describe the first booking's earliest segment. `none` gives an `other` draft (`reason=` says why the model didn't help, e.g. `model-error`; `model-invalid fields=…` names the fields that failed; `kept=…` names what it kept from the model's answer, `kept_lines=N` its notes lines kept; `reason=model-guessed` a booking with a guessed type of other and a stand-in date, not saved). The model's times are repaired first (seconds, a space for `T`, `Z` or an offset beside a named zone); an optional field that still fails is dropped and the booking kept: `dropped=end_local,end_tz` names them, `title=fields` says the title was built from the booking's fields (below), `title=provider` that it is the provider, and `title=subject\|default` that it came from the subject or is "Forwarded booking"; no `title=` means the model's own title. `dates=parsed` means at least one time was written as the email prints it ("Sun 30 Jan 18:00", "30 Jan 27T18:00", "30/01/2027 6 pm") and was read in code (English month names, day-first numeric dates, 12-hour times); `year=inferred` means one had no year, so it was taken from the received date (see `date-check` below). A time that still fails adds its shape last on the line, digits as `9` and letters as `a` (`shape_start=99 aaaaa 9999, 99:99aa`), never the value. `none` with `fields=type`, `start_local` or `start_tz` means the model missed the essentials (since #768 a segment with something real is kept with a stand-in date instead, `dates_standin=N`, its time's shape still logged). `airports=start,end` (or one of them) means the airport table supplied the zone and/or place for those flight legs (the end zone only when there is an end time; a place the email named keeps its name and gains the table's map point), so a time is kept even when the model wrote a made-up zone. `airports_ignored=start,end` means the model's code for that leg wasn't used: the email never prints it, or the email (or the airport's name) gives another (flagged `code-mismatch`). **Airport codes (PR #764, the airport-code part of #770):** `codes=<start>,<end>` (flights read by the model) says where each leg's code came from: `model` (the model's, printed in the email as a whole upper-case word, and either agreeing with the email's code for that leg, or printed in a strong pattern below, or the email shows none), `email` (read from the email in code, `utils/tripMailAirports.js`: the subject first, then the text: with no PDF attachments the body as far as the model reads it (the budget set by `TRIPS_OLLAMA_CTX`), and with PDFs the body and every read PDF's whole text, never cut at the budget (#760), so the checks always see at least what the model read; a code in the airport table in a pair: an arrow `LHR → AUH`, or a dash or "to" as a whole word `LHR - AUH`, `LHR to AUH`, where the separator may skip a city name up to a bracketed code, `LONDON (LHR) → ABU DHABI (AUH)`; a code followed by an upper-case word, like ABU DHABI or NEW YORK, is a city, and a pair followed by MR/MRS/MS/MISS/MSTR/DR is a passenger's name; a slash never pairs (LEE/ANN). Also in brackets `(LHR)`, before a terminal `LHR T3`, or after a label on the same line: Departure/Arrival/Origin/Destination in any case, or `From`, `To`, `Dep`, `Arr` with a colon or starting the line, never "to" or "from" in prose. Words that are also codes, like THE, PAY, MON, GMT, ETD or MRS, count only in brackets, beside a terminal or an arrow, and passenger types, currencies and clock words that are only minor airports, like ADT, GBP, QAR, GMT, EST or the Gulf and Arabia clocks GST and AST, never; `(KGS)` is still Kos. A clock word straight after a time, like `18:40 IST`, `6:00 pm EST` or `18:40 (IST)`, is the time zone, never a code, even Istanbul (IST), Maastricht (MST) or Phuket (HKT), which count elsewhere, as in `Istanbul (IST)`), `name` (the model's code whose full airport name the email prints, else the airport the model's place name names exactly), `city` (the place city's only airport in the table, flagged `code-from-city`; a city with several, like London, is never guessed) or `none` (the zones then come from the city and country as before). The email's code wins over the model's only when the model's isn't printed in a strong pattern. An arrow or bracketed pair beats a dash or "to" pair; the first of those is used. `legs_seen=N` counts the distinct pairs of that kind: 2 for a return or a connection. A return gives its first pair (the subject's, if it has one, so "Your return flight AUH → LHR" in the subject gives AUH, LHR, which a model code printed strongly still overrules), and a connection its first leg (`LHR → DOH → BKK` gives LHR, DOH). The email's pair is read once per email, so it is checked against every flight segment the model reads (#768: a later leg keeps the model's codes when they are printed in a strong pattern). A value in a code field that isn't three letters (a fare type like "Smart") is removed without a `dropped=` mark; a fare or cabin word moves to the flight's **Fare** (`details.fare`), and a fare over 60 characters is cut to 60. Routing words are never a fare (#768): Non-stop however dashed, Nonstop, Direct, N stops (with or without "flight"), "via <code>" (with any ", / & / and <code>" after it that the airport table knows: "via DXB and ECO class" keeps "ECO class") and durations are removed quietly, and the rest is kept only when it still holds a word ("Economy · Non-stop" → "Economy"). **Muddled flight places (#768):** when a flight's two airport codes are in use (from the model, the email or an airport's name, never guessed from a city or short name) and in the table but the model gave both ends the same place, or a place named with both ends' cities as whole words ("<departure city> <arrival city>"), both places are replaced by the table's airports (marker `places=table`). Never the codes themselves. A flight with neither had no code, or one the table doesn't know (the old behaviour). A table place's address reads `City, CC` (the ISO country code), or just `CC` when the table has no city. **Zones (model replies):** the model is not asked for zones, only each place's city and country. `zones=<start>,<end>` says where each end's zone came from: `airport` (a trusted flight code), `city` (the city's airports in the table, within the country), `country` (a country with one clock), `model` (the model's own valid zone), `offset` (the `Etc/GMT` zone of an offset on its time), `start` (an end of a stay, car hire, activity or other with no city or country of its own takes the start's zone, before any zone the model wrote) or `fallback`. A city matching several airports needs most of them on one clock. A city that is also a country's name is tried as a city first, then as the country. `zone=fallback` means at least one end had nothing to go on and is in Europe/London; the draft flags that zone ("Time zone not found: check the times", see Review flags below) — open it and fix the zone. `zone_miss=start:<city>+<country>,end:…` says why each fallback end's lookups missed (led by `airport-unknown+` for a flight leg whose printed airport code the table doesn't know): `no-city` (the model gave no city) or `city-unknown` (a city the airport table doesn't know), and `no-country` (none given, or not recognised) or `multi-clock-country` (a country with several clocks, so the country alone can't place it). Reasons only, never the city or country. Lots of `fallback` means the model isn't giving cities: try another `TRIPS_OLLAMA_MODEL`. A date with no time (or a model's 00:00 the email never prints as midnight) stays date-only: no time is put in and nothing is flagged (`assumed=` is gone since #768). An end before the start is dropped (`dropped=end_local,end_tz`): a timed end in real time, a date-only end when its date is before the start's. When one end's zone is the fallback, that check is done in the other end's zone instead, and the end takes that zone if the order then holds (a short westward flight with no arrival zone), keeping its flag. Empty or null values from the model count as not given (never in `dropped=`), and numbers for text (a flight number) become text. Never the cities, countries or zones themselves. **The model:** `TRIPS_OLLAMA_MODEL` in `.env` picks the model for trips only (granite4.2:3b is the recommended one on the server's 4 GB GPU: `ollama pull` it first). Both `.env` templates set it to granite4.2:3b, so each deploy's `.env` rebuild adds it; dev and prod share the host's Ollama, which must have that model. Empty means `OLLAMA_MODEL`, which Generate with AI uses too. Requests send `temperature: 0`, `num_ctx` (`TRIPS_OLLAMA_CTX`, 4096 to 32768, default 8192; a bad value warns once `TRIPS_OLLAMA_CTX out of range … — using 8192`) and, by default, `think: false`. Two settings, in both `.env` templates as active lines (`TRIPS_OLLAMA_THINK=off`, `TRIPS_OLLAMA_TIMEOUT_MS=60000`) so each deploy's `.env` rebuild adds them: **`TRIPS_OLLAMA_THINK`** `on` sends `think: true` (a thinking model such as granite reasons first: slower, may read a tricky email better); only the final answer is used, and the reasoning is never logged or stored. **`TRIPS_OLLAMA_TIMEOUT_MS`** is the per-email model timeout, 10000 to 600000 (outside that, or not a number, the 60000 default with one `[trips/mail] extract — TRIPS_OLLAMA_TIMEOUT_MS out of range … — using 60000` warning per value); raise it when thinking is on (a few minutes is typical). **`think=on` with a model that can't think:** Ollama refuses the request (HTTP 400, "does not support thinking"), so the reader asks the same thing once more with `think: false` and uses that answer; it remembers the model until the backend restarts, so later emails go straight to `think: false`. It warns once per model per boot: `[trips/mail] extract — model can't think, retried without — model=<name>`, and the model smoke check still passes but prints the same note. Thinking then isn't happening: pick a thinking model, or set it back to `off`, and restart. Any other model error is not retried (`method=none reason=model-error`, as before). The model smoke check scales with it (above). The mail check's running guard already stops overlapping runs: while one long run is reading several emails, the 5-minute ticks that fall inside it are skipped (`[trips/mail] run skipped — the previous run is still going`, info: routine during a long run), Check now answers "A check is already running" and Read again is queued for that run or the next. Change a setting and restart the backend; the debug line `[trips/mail] extract — asking the local model — model=… think=on|off timeout_ms=… ctx=…` shows what is in use. `[airports] table not loaded — err=…` (warn, once per boot) means `backend/data/airports.json` is missing or broken: flights keep the email's or model's zones until it is fixed and the backend restarted |
| `[trips/mail] extract — pass=flights\|items\|tour-day outcome=ok\|empty\|not-json\|model-error\|stopped legs=N\|items=N\|day=N ms=N [source=model\|blocks]` (debug, #776) | One focused-pass question: its outcome, the legs or items it kept after the checks (or the day's number), and its time. `not-json` often: the model isn't answering in the format; `model-error`: a timeout or Ollama error (and the passes stop). The flights line ends `source=`: `model` when the legs are the model's, `blocks` when the flight blocks read in code supplied them (`outcome=` is still the model's, so `outcome=empty legs=1 source=blocks` means the model gave none and the blocks one; `outcome=stopped ms=0 source=blocks`: the passes had stopped after a model error, so no question was asked and the blocks alone gave the legs). Many `source=blocks`: the model misses that e-ticket layout |
| `[trips/mail] extract — tour — days=N asked=N days_read=N [days_unread=N reason=cap\|time\|model-error] [days_dup=N days_missing=N]` (debug, #776) | The tour reader's summary: Day blocks found, questions asked, days read with a town; `days_unread` counts days left with their heading only, because of the 20-question cap, the 600 s limit or a model error; `days_dup`/`days_missing` count repeated and missing printed day numbers (the reading order is used anyway) |
| `[trips/mail] extract — passes stopped — reason=model-error err=<name>` (debug, #776) | A pass question threw (timeout, Ollama down): no more pass or day questions for that email. Many of these: check Ollama, or raise the timeout (Settings → Trips email reading, #772) |
| `[trips/mail] extract — passes failed — err=<name>` (warn, #776) | A bug in the passes: the email is read without them (the single question's booking, or the tour fallback or plain draft). Report it with the log line |
| `[trips/mail] extract — method=template:aurigny type=flight legs=N … ref=email` (round 7) | An Aurigny confirmation (Aurigny in the forwarded sender's name or the subject, plus `Booking Reference:`) read whole in code, no model: one flight booking with a segment per leg (`legs=2 … bookings=1 segments=2` for a return), places from Aurigny's network names, zones and points from the airport table, the departure terminal letter (S South, N North), next-day arrivals. `template=aurigny-miss reason=no-legs\|date\|route\|times\|schema-invalid` means a leg didn't read (`route`: a place name not in the list, e.g. a new route; add it to `AURIGNY_PLACES` in `utils/tripMailTemplates.js`; `date`: a line that starts like a leg, `GR0456 19…`, but isn't one, or a header without its route and times lines; `times`: no times line, or a leg over 6 hours, i.e. swapped times), so the model read the email instead: a leg is never skipped |
| `[trips/mail] extract — method=template:booking type=stay model=ok\|error\|unreadable …` (round 7) | A Booking.com stay (a Booking.com sender, or `Confirmation:` plus Check-in and Check-out lines): the confirmation number, hotel, check-in (first time of its window; with no window printed the check-in stays date-only, no time assumed) and check-out (last time), room type, address, city and country are read in code and win over the model's answer, which fills the rest; `model=` says how the model did (the stay is kept even if it failed). Provider Booking.com only when the email names it. A place that gives no zone takes the printed `[+HH]` offset, flagged `zone-offset`. `template=booking-miss reason=checkin` means the check-in date didn't read: the model alone was used |
| `[trips/mail] extract — method=template:tour type=tour ref=… zones=… model=<reason> bookings=1 segments=1` (round 7, #768) | The model read nothing usable, but the email prints a trip name (`Trip:` / `Trip Name:`) and a date range: a `tour` booking titled with the trip name, with one date-only stay from the first day to the last (no times invented), placed by a printed `Destination:` (its city and country on the stay; the zone from the city, then the country, else the fallback, flagged). `model=` is why the model didn't help. #760 replaces this with the tour's real stops |
| `… flightno=email\|model\|none ref=email\|model\|none` (round 7, on model and template lines) | Where the flight number (flights only) and the reference came from: `email` means read in code (the airline's code with a number, e.g. a model's `62` became the printed `EY 62`; a reference after Booking/Confirmation/Reservation, never a PIN, receipt or card). On `method=none` the plain draft also carries `ref=` and the forwarded sender's name as its provider. The sender (the innermost `From:` of a forward chain) is used as a provider only when it is a booking site, has a brand word (Air, Airways, Travel, Tours, Hotel, Booking, Resort, Hostel, Rail, Ferries, Holidays) or is a single word, never two plain words that may be a person. A letter-only reference is read only after an explicit `reference`, `number` or `code` label with `:` or `#`; a phone (0 then 9+ digits) never. A number read for an airline not in the known list is flagged `flightno-email`; postcodes (LS19 7TU), times and prices are never read as one. A fare word in the flight-number field moves to the fare; routing or refund words (Non-stop, Refundable, 1 stop) are removed from the fare quietly |
| `[trips/mail] duplicate — reason=already-imported booking=<id>` (info) | The message's log row was deleted by hand, but its draft (or accepted booking) is still here: logged `duplicate`, no second draft. (Since source_message_id is no longer unique, migration 013, this is a lookup, not a constraint: if that draft's `source_message_id` were gone too, a hand-deleted row would make a second draft. Use Read again instead of deleting rows) |
| `[trips/mail] check now — started by admin` / `check now finished — result=… checked=N …` (info) | Check now on the Trips page (`check now refused — a check is already running`: it answered 409). `reread check finished` is the run after a Read again |
| `[trips/mail] requeued — log=<id>` (info) | Read again marked that row `requeued` (`reread refused — log=<id> status=404\|409`: not there, older than 30 days, or already queued; `reread queued — … a check is running`: the running or next check reads it) |
| `[trips/mail] reread — log=<id>` (info) | A check picked up a requeued email and is reading it again; its outcome follows as usual and the same row is updated |
| `[trips/mail] reread taken — log=<id>` (info) | Another run finished that requeued row first; this run rolled its draft back (no second draft) |
| `[trips/mail] check now — trying again after not-configured reason=…` (info) | Check now cleared the "not configured" latch and asked for the token again |
| `[trips/mail] stopped paging — pages=40 reason=too-many-messages` (warn) | More than 2000 messages in 30 days: only the first 40 pages were read. Tidy the folder |
| `[trips/mail] message failed — reason=…` (error) | Saving one message failed (database); it isn't marked read, so the next run tries it again |
| `[trips/mail] refused — reason=test-source-outside-dev` (error) | Something ran the check with the test mail source on a server that isn't dev. Never expected on prod: report it |
| `[trips/mail] skipped — count=N reason=no-message-id` (warn) | Messages without a Message-ID, ignored |

**The airport table** (`backend/data/airports.json`, read by `utils/airports.js`). IATA code → name, city, country, map point and IANA zone for 7,917 airports, from [mwgg/Airports](https://github.com/mwgg/Airports) (MIT; licence in `airports.LICENSE`, upstream commit, date and count in `airports.source.json`). It is part of the code: a refresh is a normal PR, never an edit on the server. To refresh it (say a new airport is missing, or a zone changed), from a clone on a branch:

```bash
# Download the latest upstream file into a new empty folder (it is untrusted data)
D=$(mktemp -d) && SHA=$(gh api repos/mwgg/Airports/commits/master --jq .sha)
curl -fsSL -o "$D/airports.json" "https://raw.githubusercontent.com/mwgg/Airports/$SHA/airports.json"
curl -fsSL -o "$D/LICENSE" "https://raw.githubusercontent.com/mwgg/Airports/$SHA/LICENSE"
# Filter and check it in the backend image (no host Node needed); writes the three files in backend/data/
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD":/repo -v "$D":/dl:ro -w /repo --entrypoint node portfolio_dev-backend \
  scripts/data/update-airports.mjs --input /dl/airports.json --license /dl/LICENSE --sha "$SHA"
```

Expect `[data/airports] upstream=… no_iata=… rejected=… kept=… bytes=… commit=…` and `collisions=N` (each shared code is listed with the record kept, preferring a name with "Airport" or "International"). With network in the container, `node scripts/data/update-airports.mjs` alone downloads into a temp folder itself. Check `git diff --stat backend/data`, run `npx vitest run tests/utils/airports.test.js tests/utils/tripMailExtract.test.js`, then open a PR. A record with a bad field (wrong type, too long, control characters, a zone the runtime doesn't know) is left out, never fixed up. Zones are stored by their current IANA name (`Asia/Saigon` upstream becomes `Asia/Ho_Chi_Minh`, `Asia/Calcutta` becomes `Asia/Kolkata`): the runtime's ICU still uses 19 old spellings, mapped in `canonicalZone` (`utils/tripTime.js`), and lookups map them again in case of a stale file. Bookings already saved with an old name keep it until edited; both spellings work. The lookup data is audited (last on 2026-12-30): corrections go in `scripts/data/airport-overrides.json`, never in `backend/data/airports.json` by hand (`--overrides` takes another file). Each entry replaces only the fields it gives and needs a `why` with its source (OurAirports, public domain, for codes, names, places and countries; tzdata / timezone-boundary-builder for zones). The script applies them after filtering and prints `overrides applied=N`; it stops with `overrides for <codes>: not in the input` when upstream drops a code (remove or re-check that entry) with `duplicate codes in the overrides file — …` and with `bad overrides — …` for a bad field (a lone `lat` or `lon` included). `WARNING <country> is not in zone.tab: zones unchecked for <codes>` (PRN in Kosovo today) means those zones can't be checked against a country: check them by hand if one matters. Upstream also files some airports under a neighbour's zone (Hanoi under `Asia/Bangkok`): the script checks each against its country's zones in tzdata's `zone.tab` (vendored as `scripts/data/zone.tab`, public domain; `--zone-tab` takes another copy) and moves it to the country's zone on the same clock all year, printing `zones moved=N kept=N tzdata=…` and one line per move. An airport on a clock none of its country's zones keeps stops the refresh with `N airport(s) filed under a zone on another clock than any of their country's (zone.tab) — <code> (<country>): <zone>, …`: look each one up (OurAirports, the tzdata comments), add its correct `tz` to the overrides file with a `why`, and rerun. Airports kept as they are print `kept <code> (<country>): kept <zone> — override` (an override set the zone, e.g. NBW, Guantánamo Bay on US Eastern time) or `WARNING … — several-zones-fit` (same clock, no single zone to pick: TNM). The counts, the tzdata version and the kept codes go in `airports.source.json` under `zones`, and the overrides file and count under `overrides`. To refresh `zone.tab`, copy `/usr/share/zoneinfo/zone.tab` from an up-to-date host and keep its first `# version` line. `--downloaded YYYY-MM-DD` records when files given with `--input` were downloaded (default today).

**What the mail check did** (newest first; outcome, reason and masked sender only):

```bash
docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT created_at, outcome, reason, sender_masked, booking_id, booking_count FROM trip_mail_log ORDER BY created_at DESC LIMIT 20;"'
```

To make a server read a message again (say, after fixing `TRIPS_ALLOWED_SENDERS` for a rejected one), press **Read again** on its row in **Forwarded emails** on that server's Trips page (above). Deleting `trip_mail_log` rows by hand is no longer needed (and a deleted row whose draft is still held is only a `duplicate`). Rows are kept 90 days (hourly `[retention]` job); the folder is only read 30 days back. The Stats page's **Trips mail** row shows the last run of the real check: **OK**, **Failed** (failed; a token that worked and is now refused, with its own reason; or no run for 20 minutes), or **Off** (not configured). The dev E2E's test-source check never changes it.

---

## When Something Is Broken

### 1. Narrow it down

Ask three questions:

- Is it **frontend only** (layout/JS), **API only** (HTTP errors), or **everything** (site down)?
- Does it reproduce on both **dev** and **prod**, or just one?
- Did a deploy just happen?

This tells you whether to look at frontend files, backend logs, or the deploy scripts.

### 2. "Site is down" (cannot reach andykeys.me)

Start with the one-shot report. It is read-only, needs no sudo, and ends with a list of likely problems (exit 1 if any):

```bash
# Network link (kernel link-down events), public IP vs DNS, containers and health,
# listening ports, local requests through nginx, certificates, deploy daemon and
# Glances, recent prod warnings/errors. Never reads .env.
bash ~/MyPortfolioSite/scripts/infra/debug-network.sh
```

The output holds IP addresses and log lines: share it with Claude, not publicly. A link-down event points at the cable or the powered splitter (the 2026-12 outage), a DNS mismatch at DDNS; `dev.andykeys.me` on a home-network address is expected.

Then, by hand:

```bash
# Check containers
cd ~/MyPortfolioSite
docker compose ps

# If nginx is missing or exited, check logs
docker compose logs --tail=100 nginx

# If backend is missing or exited
docker compose logs --tail=100 backend
```

Common fixes:

- Fix any config error reported in logs (env var, port conflict, bad nginx config)
- Re-run `docker compose up -d --build`

If DNS/SSL is the issue (cert expired, host unreachable), follow **docs/INFRASTRUCTURE.md**.

### 3. "API returns 5xx" but site loads

Check backend logs while reproducing the error:

```bash
cd ~/MyPortfolioSite
docker compose logs -f backend
```

Look for:

- Stack traces or structured error logs around the failing endpoint
- Database connection errors
- Auth errors (JWT / WebAuthn)

If it looks like a regression from a recent change, see **Rolling back a bad deploy**.

### 4. GPU container won't start after a driver update (#651)

Symptom: `ollama` isn't running after `apt upgrade` or `server-update.ps1`; the deploy log has `[deploy:ollama] status=failed reason=gpu`, or the update log has `container-check FAIL name=ollama … error=… nvidia …`. On 2026-12-18 the error was `OCI runtime create failed … /run/nvidia-persistenced/socket: no such file or directory`: the new driver's helper wasn't running until the next reboot.

```bash
# Why did it fail? (last start error)
docker inspect --format '{{.State.Status}} {{.State.Error}}' ollama
# Does the driver need a reboot? (exit 2 = yes, with the reason)
bash ~/MyPortfolioSite/scripts/ops/container-check.sh nvidia
```

Fix: reboot (`sudo reboot`, then unlock the disk through Dropbear). The container has `--restart always` and comes back by itself; the next deploy also starts it. If a reboot isn't convenient and the versions match (only the socket is missing), try `sudo systemctl restart nvidia-persistenced && docker start ollama`. If the container is gone, any deploy recreates it from `scripts/config/ollama.sh` (or run `docs/INFRASTRUCTURE.md` step 7); the models are kept in the `ollama` volume. AI drafts fall back to the Anthropic API meanwhile.

---

## Rolling Back a Bad Deploy

### Automatic rollback (what the deploy script does)

When any deploy check fails (compose up, health, Vitest, browser/CSP checks, regression), `_do_rollback` in `scripts/deploy/deploy-lib-docker.sh` redeploys the first of these that is **a different commit from the one that just failed** (#579):

1. **last-good state** — `~/.last-good-deploy-{dev,prod}`, written by `mark_deploy_good` at the very end of `deploy.sh`, only when every check passed. (Before #579 it was written as soon as health passed, so a later failure "rolled back" to the failing commit.)
2. **stable branch** — `ROLLBACK_BRANCH` (e.g. `dev` when a feature branch was deployed to dev), if it differs from the deployed branch.
3. **previous commit** — whatever was deployed before this run. `switch-branch.sh` records it in `.git/pre-deploy-sha` before resetting; `record_deploy_sha` loads it as `PRE_SHA`.

**If the rolled-back site still isn't healthy** (`_check_rollback_health`), it escalates:

1. **Level 1:** poll `/api/health` (the rollback already rebuilt the containers).
2. **Level 2:** `docker compose down` + `up -d --build --no-cache`.
3. **Level 3, dev only:** remove the dev Compose project's own containers and images, then rebuild (`_rollback_prune_project`). It first logs exactly what it removes: `[deploy:rollback-prune] project=portfolio_dev removing=<containers> images=<images>`. Only containers and images labelled `com.docker.compose.project=portfolio_dev` are touched; other containers on the host (prod, `ollama`, test containers), pulled images (postgres, nginx), build cache and named volumes are not. Before #650 this level ran `docker system prune -f`, which deletes **every stopped container on the host**; that most likely removed the stopped `ollama` container in 2026-12. Never run `docker system prune` or `docker container prune` on this server.
4. **Manual:** prod stops after level 2; both print the commands to try by hand.

If none of them differ, **nothing is rolled back**: the log shows `status=no-rollback-available` plus `NO ROLLBACK PERFORMED … STILL SERVING`, and the report says FAILED. Roll back by hand (below). A successful rollback logs `method=<which> from=<failed sha> target=<sha>`. The report title reads `ROLLED BACK <failed> → <target>`, and the final banner reads `↩️ DEPLOY ROLLED BACK — <env>` (#584). This holds whether the failure was regression, Vitest, browser checks or admin E2E, and for a manual `--rollback <sha>`. The deploy still exits non-zero for automatic rollbacks. The admin console's deploy history lists these runs as **↩️ rolled back**, and dry runs as **🧪 dry run**.

```bash
# Which commit is the last-good state? (server)
cat ~/.last-good-deploy-prod        # BRANCH=… / SHA=…
# Which commit was deployed before the latest deploy?
cat ~/MyPortfolioSite/.git/pre-deploy-sha
```

### Manual rollback

If a prod deploy introduces a serious regression and you need to roll back quickly:

1. Find the last good commit: the pre-deploy commit (commands above), or the previous release in **docs/RELEASE_NOTES.md**.
2. Redeploy it from Windows:

   ```powershell
   .\scripts\deploy\prod-deploy.ps1 -Rollback <sha>
   ```

   Or on the server:

   ```bash
   bash ~/MyPortfolioSite/scripts/deploy/deploy.sh --env prod --rollback <sha>
   ```

3. Check the banner reads `DEPLOY ROLLED BACK` and `/api/health` returns 200.
4. Fix `main` with a hotfix (see docs/AI.md); otherwise the next deploy brings the problem back.

A rollback restores code, not data. Database migrations are not reversed. Rolling back past #640 (pg-boss 12) needs nothing extra: the old build uses its untouched `pgboss` schema (§10).

---

## Where to Read More

- **[docs/INFRASTRUCTURE.md](./INFRASTRUCTURE.md)** — host-level infrastructure, both environments, backups, Dropbear unlock
- **[docs/DEV_ENVIRONMENT.md](./DEV_ENVIRONMENT.md)** — dev server Docker stack, dev `.env`, dev deploy scripts
- **[docs/PROD_ENVIRONMENT.md](./PROD_ENVIRONMENT.md)** — prod Docker stack, prod `.env`, prod deploy scripts
- **[docs/BACKUP.md](./BACKUP.md)** — backups, checking for failures, and restore steps
- **[docs/TESTING.md](./TESTING.md)** — automated deploy-time checks, regression tests, PR smoke tests
- **[docs/DEPLOYMENT_LESSONS_LEARNED.md](./DEPLOYMENT_LESSONS_LEARNED.md)** — past incidents and what changed as a result
