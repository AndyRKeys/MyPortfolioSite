# Testing Guide

Tests are performed in two stages: **server-based integration testing** (primary) and **unit/integration tests** (supplementary).

---

## Primary: Server-Based Testing

The dev server at `https://<SITE_HOST>:3001` is the canonical test environment. Deploy your feature/fix branch and test in a real environment with database, authentication, and file uploads.

### Workflow

1. **Deploy your branch** to the dev server:

   ```powershell
   git checkout fix/your-issue
   .\scripts\deploy\dev-deploy.ps1
   ```

2. **Test the feature** in a browser at `https://<SITE_HOST>:3001`
   - Test the golden path (happy case)
   - Test error cases and edge conditions
   - Check for regressions in related features

3. **View server logs** if something fails:

   ```bash
   docker compose -f ~/MyPortfolioSite-dev/docker-compose.yml logs -f backend
   ```

4. **If tests pass**, create a PR and merge to `dev`

This approach catches integration issues that unit tests cannot (database state, authentication, third-party services) and lets you test on a real environment before committing.

### Automatic tests during deploy

Dev and prod deploy scripts now run automated checks as part of every deployment to the server:

- **Backend startup env validation** (#357) — on boot the backend asserts every required env var (`PORT`, `DB_*`, `JWT_SECRET`, `WEBAUTHN_*`, `FRONTEND_URL`, `SITE_HOST`, `ADMIN_EMAIL`) is present and non-empty via `validateEnvOrExit()` in `backend/utils/validateEnv.js`. A var defined in `.env` but not bridged into the compose `environment:` block resolves to empty in the container; the backend then logs each missing var and exits 1, so the deploy fails fast (and rolls back) instead of serving traffic with broken config. This closes the gap that let `SITE_HOST` reach the container undefined.
- **Backend Vitest suite** runs inside the already-deployed container (`backend` on both dev and prod). If `npm test` fails in the container, the deploy script rolls back to a known-good state and marks the deploy as failed.
- **SSL certificate health** (prod only, warn-only, #554) — `check_ssl_cert_health` reads the cert nginx actually serves on `localhost:443` and logs days until expiry: `[WARN]` under 21 days (certbot should have renewed at 30), `[ERROR]` lines if already expired. It warns, naming the missing one, if the certificate doesn't cover both `DOMAIN` and `www.DOMAIN` (#608). It also warns if the certbot systemd timer or the nginx stop/start renewal hooks are missing. Never fails the deploy — a failed deploy can't renew a cert — but the lines appear in every deploy report. See `docs/PROD_ENVIRONMENT.md` §SSL renewal.
- **HTTP regression smoke tests** run via `scripts/tests/test-regression.sh` against the live site (dev: `https://<SITE_HOST>:3001`, prod: `https://<SITE_HOST>`). These tests hit core public and auth-protected endpoints and will also fail the deploy if they do not pass. The auth checks use a scoped **test-runner** service token (#615), minted for 30 minutes inside the backend container by `backend/scripts/mint-test-token.js` from `SERVICE_JWT_SECRET`; the script never signs an admin token. It checks the token works on posts and travel and is refused (403) on stats, deploy and passkeys. On prod, where test-runner tokens are off unless `ALLOW_TEST_RUNNER_TOKENS=true`, those checks are skipped and the run checks instead that `POST /api/posts` refuses the token (403 `not enabled`). With no `SERVICE_JWT_SECRET` (or one equal to `JWT_SECRET`) the auth checks are skipped with a WARN that says why, and the deploy still passes. See `docs/SECURITY.md` → Service tokens. This includes a **CORS origin check** (#357): a `GET /api/health` with `Origin: https://<SITE_HOST>` (port omitted, as browsers send it) must not be CORS-rejected — catching the case where `SITE_HOST` is missing/wrong in the container and every site-host origin returns 500. The health endpoint is used (not `POST /api/debug/errors`) so the smoke test does not write to the `client_errors` table and trigger false alert emails.
- **Deploy report email** (dev and prod, #689; replaced #566's prod-only deploy test email) goes out at the very end of **every** deploy, whatever the verdict: COMPLETE, FAILED or ROLLED BACK, including early failures that end in the EXIT trap. `send_deploy_report_email` (`scripts/deploy/deploy-lib-report.sh`, called once from `print_deploy_status`) pipes this run's report into `backend/scripts/send-deploy-report.js` inside the backend container **on stdin** (never argv), which sends a **real email to `ADMIN_EMAIL`** through the live transport, Outlook Graph or SMTP. Subject `✅ <env> deploy COMPLETE — <branch>@<sha>`, `❌ <env> deploy FAILED — <branch>@<sha>` or `↩️ <env> deploy ROLLED BACK <from> → <to>`; the body has the verdict, UK start and finish time, duration, every `[deploy:…]` line, the run's `[WARN]` / `[ERROR]` / `[FAIL]` lines and failed test names (first 100, each cut at 300 characters), and next steps the deploy already prints. Built by `backend/utils/deployReport.js`: every value HTML-escaped, emails, JWTs, Bearer tokens and secret-looking `KEY=value` redacted. On prod it is also the mail delivery check. The log line is `[deploy:report-email] status=ok|skipped|failed reason=…`: `skipped` for `reason=dry-run` (dry runs never mail), `off` / `failures-only` (`DEPLOY_REPORT_EMAIL`), `no-backend` (no running backend container to send from: the log is the record), `no-admin-email` or `email-not-configured`; `failed` with the transport's reason, or `timeout` after 120 s. It is **warn-only**: it never changes the verdict or the exit code. No email after a deploy means mail is broken (or the switch is down), so check that line. Tests themselves never send mail (see the isolation note below).

You can skip the regression smoke tests (for example, during quick iteration) by passing the `-SkipRegression` boolean parameter to the PowerShell wrappers (`$true`/`$false`, defaults to `$false`):

```powershell
# Dev deploy without regression smoke tests
.\scripts\deploy\dev-deploy.ps1 -SkipRegression $true

# Prod deploy without regression smoke tests
.\scripts\deploy\prod-deploy.ps1 -SkipRegression $true
```

Vitest is available locally through `npm test`, and is executed automatically inside the dev/prod backend containers during every deploy.

### Deploy-script unit tests (`test-deploy-rollback.sh`, #579)

**Shared counters (#648).** The shell tests in this section source `scripts/tests/lib-common.sh` for `pass` / `fail` (and `t_pass` / `t_fail`, for a test that sources a script with its own `fail`), then ends with `test_summary`, which prints `Passed: N  Failed: N` and exits non-zero if anything failed. `lib-postgres.sh` sources it too. A change to `lib-common.sh` runs the Deploy scripts workflow.

`scripts/tests/test-deploy-rollback.sh` sources the real `deploy-lib.sh` in a throwaway git repo with Docker and HTTP stubbed out. It checks which commit `_do_rollback` picks, that it never "rolls back" to the failing commit, that `record_deploy_sha` loads the pre-deploy commit, and that `mark_deploy_good` saves last-good only after a fully passing deploy. It needs only bash and git, and runs on every PR touching `scripts/deploy/` (`.github/workflows/deploy-scripts.yml`). Run it locally (Git Bash or the server) after changing rollback logic:

```bash
bash scripts/tests/test-deploy-rollback.sh   # expect: Passed: 23  Failed: 0
```

`scripts/tests/test-ollama-container-safety.sh` (#650, #651) sources the real `deploy-lib.sh` with `docker` and `curl` replaced by stubs that keep a fake container list. **Rollback level 3:** with the dev project's containers, prod's, a stopped `ollama` and another stopped container on the "host", it recovers at level 3, and only the dev project's containers go; the others survive. No `docker system prune` / `container prune`, every prune carries `--filter label=com.docker.compose.project=portfolio_dev`, and the `[deploy:rollback-prune] … removing=… images=…` line lists only the project's own containers and images. With no `COMPOSE_PROJECT_NAME` nothing is pruned, prod never reaches level 3, and a control case shows the old `docker system prune -f` really did delete the stopped `ollama`. **`ensure_ollama`:** missing → recreated with exactly `docker run --pull never -d --name ollama --restart always --gpus all -p 127.0.0.1:11434:11434 -p 172.17.0.1:11434:11434 -v ollama:/root/.ollama <pinned image>`; missing with the pinned image absent → `reason=image-missing`, no run, no pull, the fix printed; stopped → `docker start` (never recreated); start or run failing with the nvidia-persistenced error → `reason=gpu` with the reboot hint and the last `.State.Error`; another start failure → `reason=start-failed`; running → `status=ok version=…`; published on all interfaces or a LAN address → `[deploy:ollama-bindings] status=warn` with the recreate command, never recreated on its own; API not answering → `reason=api-unreachable`; restarting → left alone; `OLLAMA_ENSURE=0` → `skipped` with no docker calls. Every path returns 0, and `deploy.sh` calls it with `|| true`. **`container-check.sh`** (`server-update.ps1`): all `always` / `unless-stopped` containers running → exit 0; a stopped one → exit 1 with `container-check FAIL name= state= policy= error=` and the GPU hint, restart policy `no` ignored, nothing started; a container removed between `docker ps` and `docker inspect` is skipped (only `docker ps` failing means `docker-unreachable`); `nvidia` → exit 2 for a module/driver version mismatch, or a missing persistenced socket when the service is enabled/static or active/failed or NVIDIA was upgraded in this run; 0 when it is disabled, masked or not installed (with a note), when versions match, or with no NVIDIA driver. **One set of settings:** `scripts/config/ollama.sh` builds the safe command, `docs/INFRASTRUCTURE.md` shows the same bindings and image, `migration-restore.sh` uses it, and no doc or deploy/ops script publishes on all interfaces or runs `docker system prune`. Same workflow; it needs bash (and python3 for one socket case).

```bash
bash scripts/tests/test-ollama-container-safety.sh   # expect: Passed: 59  Failed: 0
```

`server-update.ps1` itself has no automated test; its PR checked it with `pwsh` and `ssh` replaced by a function (the generated remote script passes `bash -n`, a dry run with stubbed `apt`/`sudo`/`docker` exits 3 when a container is down and 0 when all run, and the post-reboot wait runs the container check). After the #658 review it was also checked for: exit 10 → wait and check; 255 with a new boot ID → check; 255 with the same boot ID, no boot ID before, or no answer within the wait → red failure, exit 255; 0 and 3 unchanged.

`scripts/tests/test-log-rotate.sh` (#559) covers `scripts/ops/rotate-log.sh`: the threshold, the `.1` / `.N.gz` shifting, the keep limit, idempotency, and that an open writer finishes into `.1`. It runs in the same workflow. Backend side: `tests/utils/deployLogRotation.test.js` checks that the live deploy stream follows a rotated or truncated log and that deploy history reads only the log's tail, plus `.1`.

```bash
bash scripts/tests/test-log-rotate.sh        # expect: Passed: 12  Failed: 0
```

`scripts/tests/test-ops-status.sh` (#606) covers the Stats page's host status files and cron lines: `container-check.sh status-file` (all running and healthy, an exited or unhealthy container named in `problems` without its error text, a health check still starting, an odd container name, Docker unreachable, an unwritable `~/logs`), `container-check.sh --install-cron` (one 5-minute line, idempotent, other lines kept), `rotate-ops-logs.sh` writing `log-rotate-status.json` and rotating the container-check log, and `install_ops_crons` (dev: nothing; prod off main: skipped; prod on main: both lines; a missing script: WARN, never fatal). docker and crontab are stubs and HOME is a temp folder. It runs in the Deploy scripts workflow.

```bash
bash scripts/tests/test-ops-status.sh        # expect: Passed: 24  Failed: 0
```

### Privacy notice and data age limits (#717, #719)

`scripts/tests/test-log-retention.sh` covers `scripts/ops/log-retention.sh` with a stub `docker` and a fake container list: `check` is read-only and fails only over 30 days; `enforce` recreates a project from 28 days with its own folder, compose file and `--no-build`, keeping nginx's `DEPLOY_VERSION`; Ollama, Home Assistant and any container not labelled `portfolio_prod`/`portfolio_dev` (or labelled but not named like it) are never touched; it never runs `docker logs`; compose failing, a missing compose file, a leftover one-off container and Docker unreachable each fail loudly; bad settings are refused; `rotate-ops-logs.sh` runs it and fails its Stats status file with it; and `/privacy/` states the same 30 days. Review fixes: `.env` is loaded with the deploy's `load_env` (a `$` and ` #` in a value reach compose verbatim, never on a command line), a config hash that differs from the running containers' label refuses the recreate (also in the dry run), a missing `.env` is refused, an unhealthy backend or exited nginx after the recreate fails (with a bounded wait for a backend still starting), one-off containers never trigger a recreate (over the limit they FAIL with the `docker rm` fix), and `mask_ips` strips IPv4/IPv6 addresses from every deploy-failure log capture while keeping times and versions. It runs in the Deploy scripts workflow. The recreate itself was also tried once against a real throwaway compose project: the new container's log started empty and kept `DEPLOY_VERSION`.

```bash
bash scripts/tests/test-log-retention.sh     # expect: Passed: 43  Failed: 0
```

Backend: `tests/utils/dataRetention.test.js` (mocked database and node-cron: the three fixed `DELETE`s, one table failing without stopping the others, never throwing, the hourly registration, and that every `*_RATE_WINDOW_MS` is 1 hour or less) and `tests/db/dataRetention.db.test.js` (real PostgreSQL: rows just past each limit go, rows inside stay). `tests/routes/contact.test.js` checks that a contact message is emailed and none of it is written to the database, and that a send failure no longer says to email directly.

```bash
npx vitest run tests/utils/dataRetention.test.js tests/routes/contact.test.js
npx vitest run --config vitest.db.config.js tests/db/dataRetention.db.test.js   # expect: 4 passed
```

In the browser, `public-pages.spec.js` loads `/privacy/` with no console errors or CSP violations and checks each item and its limit, checks the small **Privacy** link on the login page, the footer **Privacy** link on every page with a footer (`[footer-privacy] PASS|FAIL <path>`, added to the `[public-pages]` counts) and that it opens `/privacy/`, and checks the homepage has no `mailto:` link and that **Send me a message** under "Get in touch" scrolls to the contact form on desktop and phone. `test-pwa-pages.mjs` checks the notice has each item Guernsey's data protection law requires and doesn't describe how login attempts are handled, the same footer link and no `mailto:` in every page's markup, and that every top-level page folder is mounted into nginx in both compose files (a missing mount is a 404 on the server only). The regression run checks `HEAD /privacy/` returns 200 (dev total 52, prod 53). The admin pages have no footer, so there is no admin E2E block for this.

`scripts/tests/Test-PR721.ps1` (#717, #719) checks the deployed site from Windows, read-only and without a login: `/privacy/` is 200 with the CSP header and no inline scripts or style attributes, states each limit and links to the contact form and Guernsey's regulator; the 10 footer pages link to `/privacy/`; the homepage has no `mailto:` and its Send me a message link goes to `#contact-form-section`; and the homepage, `/privacy/`, the manifest and the main scripts contain no email address (it never prints one). Expect `Passed: 28  Failed: 0`.

`scripts/tests/test-backup.sh` (#592) runs the real `db-backup.sh` and `offsite-sync.sh` in a throwaway home folder, with `docker` and `rclone` stubbed. It covers a good run with a checksum-verified restore, an empty volume, stopped containers, truncated or incomplete backups, rotation (including the latest-three rule), owner-only permissions (#587), and what gets copied offsite. It runs in the same workflow, on PRs touching `scripts/backup/`.

```bash
bash scripts/tests/test-backup.sh            # expect: Passed: 54  Failed: 0
```

`scripts/tests/test-restore.sh` (#597) runs the real `db-restore.sh` against a throwaway PostgreSQL server in a temp folder; only `docker` is stubbed. It covers good restores, damaged or incomplete backups, failures part way (the live database must be untouched), and a backend that won't restart. It runs in the same workflow. It needs PostgreSQL's server programs (`apt install postgresql`, or set `PG_BIN`) and can't run as root.

```bash
bash scripts/tests/test-restore.sh           # expect: Passed: 21  Failed: 0
```

`scripts/tests/test-prune-client-errors.sh` (#593) runs the deploy's real `prune_client_errors` against the same kind of throwaway PostgreSQL server, on a table created from `schema.sql`. It checks that old rows are really gone, recent ones stay, and a failure is reported without stopping the deploy. Same workflow and requirements as the restore test; both use `scripts/tests/lib-postgres.sh`.

```bash
bash scripts/tests/test-prune-client-errors.sh   # expect: Passed: 8  Failed: 0
```

`scripts/tests/test-deploy-messages.sh` (#610, #642) checks that the health check and schema steps print warnings only when something is wrong, and that `ensure_ai_lab_queue_dir` creates `~/ai-lab-queue` (once, with no warning) and reports it as existing on a re-run. Same workflow and requirements.

```bash
bash scripts/tests/test-deploy-messages.sh   # expect: Passed: 10  Failed: 0
```

`scripts/tests/test-claude-session.sh` (#641) covers `scripts/setup/claude-session-launch.sh` and `install-claude-session.sh`. It checks the command each mode builds, that settings are read from the config file without being sourced, the refusals (`bypassPermissions`, unknown modes, unsafe session names, missing folder or tmux), and that an existing session is never replaced or killed. For the installer: the files and unit it writes, linger, the exit codes, and that uninstall never stops a running session. #652: install and `--refresh` write `INSTALLED` (installer, branch, commit, time, source) beside the copies and the same record to `~/deploy-queue/.host-scripts`, the summary line ends with `branch=` and `sha=`, a queue folder it can't write to is only a WARN, no `~/deploy-queue` means nothing is created there, and uninstall removes both records. Review fix: a refresh that stops after replacing a copy (a failed `claude-lab` restart; the launcher swapped, then the daemon source failing `bash -n`) leaves a record naming its own branch with `state=partial`. A run that fails before replacing anything leaves the record alone, and the next good refresh writes `state=complete`. tmux, claude, systemctl, loginctl and sudo are stubs and HOME is a temp folder. Same workflow; it needs only bash.

```bash
bash scripts/tests/test-claude-session.sh    # expect: Passed: 232  Failed: 0
```

It also covers the #642 additions: Wake reopening a `main` window in a session left without one (left alone when any non-`r-`/`n-` window is open; a fresh session's window is named `main`), the installer's `--allow-envs` (default `prod`, written to the config, malformed lists refused, `--refresh` noting a config without it), `--resume ID` (the window name `r-<id8>`, the command per mode, an already-open conversation left alone, a malformed id refused), `--refresh` (not installed is skipped; only changed scripts are swapped, by rename; settings, units and sudo untouched; claude-lab restarted only when the daemon changed; a broken source leaves the copies alone) and the deploy hook `refresh_claude_session` (prod deploys of `main` only, never fatal), `--close-window @<n>` (closes that window by id and leaves the others, says when it was the last one, an id not in the session is already gone, bad ids and combinations refused), `--new` (an `n-<MMDD-HHMMSS>` window, the command per mode with no `--resume`, a new window in a running session, refused with `--resume` or `--kill`) and the installer's AI Lab part (the daemon copy, `claude-lab.service`, `~/ai-lab-queue`, `--no-lab`, exit 7 for an unwritable queue dir, and uninstall removing the lab unit).

#728 Remote Control refused after a stop: these tests really run the main window's command (the tmux stub runs it in the background with another HOME, as a tmux server started earlier would have) against a scripted `claude` stub (`exit 69`, `exit 1` or `up`) and a 2 s Wake check. A normal start runs once with `--no-create-session-in-dir` and logs `remote-control=up`; rc=69 is retried at once without `--no-create-session-in-dir` and Wake succeeds with `remote-control=up attempt=2`, the journal saying refused, why and `attempt 2/3, delay 0s`; with the retries used up Wake exits 5 and says so, the journal says it gave up and the window logs the final exit and becomes a plain shell, the primed conversation opening anyway; while a delayed retry is pending Wake exits 5 saying it retries by itself, then the journal shows the retry with its attempt and delay (the first command again) and the give-up; with startup prompts off the first retry is the delayed one; any other quick exit is exit 5 with its rc and no retry; Wake into a running session without its main window behaves the same; a state file left by an earlier window doesn't fail a Wake; `--main-refused` logs to the journal even under systemd; bad `CLAUDE_SESSION_RC69_DELAYS` or `CLAUDE_SESSION_WAKE_CHECK_SECONDS` values and `--main-refused` with another action or in terminal mode are exit 2; terminal mode gets no state or retry. The stop and close-last-window results no longer say to wait. In `test-ai-lab-daemon.sh`, a Wake whose launcher exits 5 is a failed result carrying the launcher's reason and `exit 5`, and the daemon runs the launcher without its unit's `INVOCATION_ID` (so the launcher's own lines reach `journalctl -t claude-session`).

#723 session names: `--new` passes `--name '<UK date> #<n>'` as one argument; the number goes up by one, restarts each day, ignores a broken or hostile counter file, and falls back to the date and time with a warning if it can't be saved; wake, resume and kill set no name.

#725 auto-start: opening the main window also opens one primed, named conversation in the same session, folder and permission mode, and the main window gets `--no-create-session-in-dir`; nothing opens when already running, with prompts off or in terminal mode; if it fails, the main window stays and the log says `primed=failed`.

#660 startup prompts: `--new` (a fresh session and a new window in a running one) gets `/superpowers:using-superpowers Familiarise yourself with the project and its key documents and recap` as one quoted initial prompt argument, the skill command first (the tmux command line is replayed with a recording `claude` stub to prove claude receives it as one argv entry, and none when off); the log says `startup-prompts=2` on its last line and never contains the text; resume and the `main` window (fresh or reopened) get no prompt; `STARTUP_PROMPTS=off` in the config, `CLAUDE_SESSION_STARTUP_PROMPTS=off` and `--startup-prompts off` turn it off, the flag beats the config, anything but `on`/`off` is exit 2; prompt-like config keys and environment variables never change the text, and no extra prompt argument is accepted; `ALLOW_ENVS` in the shared config no longer warns. Installer: `STARTUP_PROMPTS=on` written by default, `--startup-prompts off` written and accepted, bad values refused, and `--refresh` over a config without the key notes it and the new launcher treats it as on.

`scripts/tests/test-ai-lab-daemon.sh` (#642) covers `scripts/setup/ai-lab-daemon.sh` by sourcing it, with tmux, claude and the launcher stubbed and HOME a temp folder. It checks `ALLOW_ENVS` (a trigger from an unlisted env, or with none, is refused before anything runs; exact names only; config key, default `prod`, env override; `allow_envs` in status.json), `status.json` (shape, at most 10 conversations newest first, titles and branches read from the transcripts, titles cut at 120 characters without splitting a UTF-8 character, #722: a `/rename` name beats Claude's title, which beats the first typed prompt; slash commands, injected text, subagent, tool-result and other-session records and broken lines are skipped, `open` for a running window, a `--resume` process, or a live session file in `~/.claude/sessions` (and not for a dead pid, a reused pid with another start time, or a file named for another pid; `.key` files never read); #727: a transcript written seconds ago with no live process is not open, and resuming it runs the launcher), and the triggers: a wake runs the launcher, a new passes only `--new` (even when the trigger carries a folder, id or prompt fields; #660: the launcher's `startup-prompts=2` reaches the daemon log and the result, the trigger's text never logged), a close passes only `--close-window <id>` and only for an id in the live tmux list (`window_list` in status.json gives id and name per window, and `session_id` for a new or resumed window whose Claude is running), a resume passes only the validated id and the folder from the daemon's own list, and refusals (unknown action, bad run or session id, id not in the list, conversation already open, trigger too old or dated in the future) write a result and never run the launcher. Triggers are deleted before they run, results older than 24 h are pruned, and nothing logged contains a title. Same workflow; it needs bash and jq.

```bash
bash scripts/tests/test-ai-lab-daemon.sh    # expect: Passed: 116  Failed: 0
```

**AI Lab backend (#642)** (inside the backend container: `npm test -- tests/routes/ai-lab tests/utils/aiLabQueue`). `tests/routes/ai-lab.test.js` (54 cases) runs the routes against a real temp queue folder (`AI_LAB_QUEUE_DIR`): status as not-configured, missing, stale (last list kept), invalid and fresh, unknown fields and bad ids dropped, `no-store`; every action answers 403 and queues nothing when the daemon's `allow_envs` doesn't list this site (status says `env_allowed`); close accepts only a window id from the fresh list (400 malformed or extra key, 404 unknown or session not running) and audits the id and name; wake and new each write one atomic trigger, audit it and answer 202 (new ignores any body fields), and answers 409 (daemon stale), 503 (not mounted) or 500 (write failed, nothing audited); resume refuses a malformed id or an extra key (400), an id not in the fresh list (404) and an open conversation (409), queues a listed one with the session id audited, and never logs a title; `GET /ai-lab/runs/:runId` answers 400, 202 pending or the result; the 11th wake, new, resume, close or kill in the window is a 429 even with a valid admin JWT (the read limit stays owner-exempt). `tests/utils/aiLabQueue.test.js` (12 cases) covers the env var read at call time, freshness with an injected clock, field cleaning (including `allow_envs`), trigger shape and no temp file left, two triggers in the same millisecond getting different names, and result reads. The deploy side (`ensure_ai_lab_queue_dir` creating `~/ai-lab-queue`) is checked in `scripts/tests/test-deploy-messages.sh`. The admin E2E block **I5f** (backend/scripts/tests/test-admin-e2e.js) loads `/admin/ai-lab.html` with an intercepted status, checks that a hostile title is escaped, the folder shows its last segment only, the daemon shows Online with Wake enabled and no console errors, that the Open windows list shows what each window holds (escaped), Close confirms and posts only the window id, that Wake and New session each post an empty body and disable the buttons while the run is pending, that Stop Claude confirms first, and that a site not in ALLOW_ENVS gets every control disabled with the reason shown. **POSTs to `/api/ai-lab` are always answered by the test and never sent**, so a deploy never wakes the real session. The AI Lab page is also in the CSP and public-pages checks, and the E2E sub-nav and dashboard counts are now 11 and 10.

The #642 smoke test is `scripts/tests/Test-PR643.ps1`; add `-Wake` to really queue a wake and poll its result.

**AI Lab GitHub card (#654)** (inside the backend container: `npm test -- tests/utils/githubLab tests/routes/ai-lab-github`). `tests/utils/githubLab.test.js` (32 cases) stubs `fetch` and covers the constants, the checks summary (none, success, pending, failure winning over pending), the review summary (each reviewer's latest review, changes requested winning over approved, dismissed reviews cleared, a later comment never overriding an approval or change request, pending reviews ignored) and `fetchRepoView`: issues without PRs, PR fields (branch, draft, a deleted author, `mergeable` still null), details for the first 10 PRs only, a failed detail nulled with the view marked partial (and `rateLimited` only when GitHub refused it for the rate limit), `issuesLimited` when the issues list fills its page of 50 (PRs it returned included), rate-limited and other failures as 502, the token sent on every call (and no `Authorization` header without one), the list URLs, and no title, label or branch in the logs. `tests/routes/ai-lab-github.test.js` (17 cases) covers 401 without a JWT (GitHub never called), the cached copy within the TTL, `no-store`, `GITHUB_READ_TOKEN` passed through, the TTLs (60 s with a token or for a partial view, 10 minutes anonymous or for a rate-limited partial view, with or without a token), two concurrent cold-cache requests sharing one fetch (and a shared failure cleared so the next request retries), both 502 messages (a failure is never cached, its message is logged) and the 429 on the 61st request. The admin E2E block **I5f** stubs `GET /api/ai-lab/github` (never sent to GitHub) and checks that a hostile issue title and label are escaped, the issue number links to its GitHub page in a new tab with `noopener`, a draft PR's title ends `(draft)` with merge state `Checking…`, a PR with conflicts reads `Failing`, `Changes requested` and `Conflicts`, a mergeable PR blocked by branch protection reads `Blocked` (not `Ready`), an issue whose url is not `https://github.com/` shows its title as plain text with no link, the issues heading is `Open issues (2)` and `Open issues (latest 50)` when the server says the page is full, the meta line says to set `GITHUB_READ_TOKEN` when the server has none, the page sends a plain GET with no body or query string, and that after a 502 Refresh shows the error while Wake Claude still renders.

**AI Lab Security alerts card (#695)** (inside the backend container: `npm test -- tests/utils/dependabotLab tests/routes/ai-lab-dependabot`). `tests/utils/dependabotLab.test.js` (20 cases) stubs `fetch` and covers the alert shape (only the fields the card shows; null for no fix, no CVE or no scope; advisory severity as fallback, `moderate` read as medium, an unknown severity), sorting (most severe first, oldest first within a severity, unknown last, input left alone), counts by severity, the empty view, and `fetchDependabotAlerts`: refuses to run without a token (fetch never called), the open-alerts URL, `per_page` and `Authorization` header, sorted alerts with counts, none open, a full page of 100 marked `limited`, 403 and 404 as `state: "no_access"`, a rate-limited 403 and a 500 and a network failure and a non-list body as 502 (with `githubStatus`), and no package name, advisory text or token in the logs. `tests/routes/ai-lab-dependabot.test.js` (15 cases) covers 401 without a JWT (GitHub never called), `no-store`, the trimmed token passed through, `no_token` for an unset or blank token without calling GitHub (also after a cached view), `no_access` served as 200, the 60 s cache, two concurrent cold-cache requests sharing one fetch, the 502 reasons (rate limit, `HTTP <status>`, `no response`; a failure is never cached), the `served` and `GitHub unavailable` log lines without alert text, and the 429 on the 61st request. The admin E2E block **I14** loads the AI Lab page against the real route and checks the card shows whatever state it answers (on dev, with no `GITHUB_READ_TOKEN`, "not set"; GitHub is not asked) and that the page sends a plain GET; the GitHub card is stubbed meanwhile. It then stubs `GET /api/ai-lab/dependabot` (never sent to GitHub) and checks the heading counts (`— 1 critical · 2 medium`), that a hostile package name and summary are escaped, the rows keep the server's order with severity badges, scope, manifest, ids and fixed version (`no fix yet`) in words, the advisory links to the alert in a new tab with `noopener`, a non-GitHub url is plain text, the "first 100" note for a full page, "No open Dependabot alerts." with `— none open`, the no-permission text, and a 502 reason shown with Refresh usable again.

`scripts/tests/Test-PR710.ps1` (#695) checks the deployed route from Windows: `GET /api/ai-lab/dependabot` is 401 without a login; with `-Token` it is 200 with a known state (`ok`, `no_token` or `no_access`), numeric counts, an alerts array matching `total` and sorted most severe first, and `Cache-Control: no-store`; a second call is `cached: true` when GitHub was asked (and `cached: false` for `no_token`). A 502 is reported as a failure with the server's message. It prints counts and states only, and only reads. Expect 7 passes with `-Token` (1 without).

`scripts/tests/Test-PR662.ps1` (#654) checks the deployed route from Windows: `GET /api/ai-lab/github` is 401 without a login; with `-Token` it is 200 with `issues` and `pulls` arrays, a boolean `authenticated` and `Cache-Control: no-store`, and a second call straight after is `cached: true`. A 502 (GitHub unreachable or rate limited) is reported as a failure with the server's message. It only reads. Expect 6 passes with `-Token` (1 without).

`scripts/tests/test-deploy-seed.sh` (#548, #616) checks that `deploy.sh --seed` is refused on prod, that seeding runs only after a clean deploy and never rolls one back, and that `seed-dev-data.sh` runs `node scripts/seed-dev.js` in the backend container (compose file and service from `.env` or the environment), passes its lines through to `run_dev_seed` and fails when it fails. What adding does (skipping what's there, the read-back, `is_sample`) is tested on real PostgreSQL in `backend/tests/db/devSeed.db.test.js`. It also runs `check_public_page_js` against stubbed Playwright output (#672): a clean run is `status=ok`; a run that hit Playwright's `Test timeout` with no failed page is `status=timeout` with a "timed out" warning, not "JS runtime errors detected"; a page that threw is still `status=failed`, even when the run also timed out. Since #726 the counts are Playwright's own summary for the whole set: a failure in another spec file (`pwa.spec.js`) with every page passing is `status=failed … failed=1` with the run's totals and a "test(s) failed, no page threw" warning; a timeout plus a real failure is `failed`, not `timeout`; colour codes don't change the counts; an error outside any test adds `errors=N`; and output with no Playwright summary adds `reason=no-playwright-summary`. Since #535 it also runs `test_error_logger_contracts` and `check_csp_violations` against stubbed output: each says `engine=playwright` and repeats `browsers=` from its summary line; a failed contract is `status=failed … failed=1` and only warns; a CSP violation is `status=failed` with `violations=N` and only warns; a page that never went network-idle is still `ok` with `navigation_errors=1`; a contracts run with no summary line is `failed` with zero counts. `check_admin_e2e_csp` is tested the same way, with `_do_rollback` and `ddie` stubbed: a clean scan is `ok` with `interactions=`, `violations=` and `browsers=`; a violation, a failed interaction with no violation, and a run with no summary line are `failed` and roll back; a run where every test skipped (no `JWT_SECRET`) is `ok` with `interactions=0` and `skipped=N`. It also runs `check_trip_model_smoke` (#731) with a fake `docker` on PATH: prod never runs it; dev runs `node scripts/tests/trip-model-smoke.js` in the backend container, a pass is `status=ok`, a miss is `status=warn` with a warning naming the fields, an unreachable Ollama is `status=skipped reason=unreachable` with a warning, a hung exec is `reason=timeout`, the exec's limit is the five cases' 23 worst-case model calls × `TRIPS_OLLAMA_TIMEOUT_MS` + 5 × 45 s + 30 s with a 300 s floor (#776: flight, hotel, e-ticket-pdf and guesthouse 4 calls each, tour-pdf 7; 45 s an email for slack and the 15 s PDF read, #760; `_trip_smoke_budget_s`: 10 s gives 485, above the floor, unset, 60 s, out of range and not a number give 1635, 90 s gives 2325, 300 s gives 7155, 600 s gives 14055; a fake `timeout` records the limit passed, and the timeout warning names it; #772: the limit follows the model timeout in force, asked of the backend first with `trip-model-smoke.js --timeout-ms` (a saved 300 s gives 7155 even with nothing in `.env`, a saved one wins over `.env`, the answer logged as `Trips model timeout in force: N ms (settings=…)`), and `.env`'s `TRIPS_OLLAMA_TIMEOUT_MS` when the answer is missing, junk or the call fails; prod and `--skip-vitest` ask nothing), a miss on the hyphenated `e-ticket-pdf` case is named in the warning (`e-ticket-pdf:pdf`), a crash (no status line, or an exit code other than 0, 1 or 2, even 0 with no status line) is `status=warn reason=crash exit=N`, `--skip-vitest` leaves it out, and the step always returns 0. Same workflow; it needs only bash.

```bash
bash scripts/tests/test-deploy-seed.sh   # expect: Passed: 63  Failed: 0
```

`scripts/tests/Test-PR677.ps1` (#615) checks the deployed routes from Windows: no token or a junk one is 401; with `-RunnerToken` (minted on the server with `docker compose exec -T backend node scripts/mint-test-token.js`, see the script's help) the posts and travel lists are 200 and `POST /api/posts` without a title is 400, while stats, deploy, `auth/me`, passkeys, Workspace, the activity log, CV history and AI Blog answer 403; with `-ExpectRunnerOff` (prod) the token gets 403 `not enabled`; with `-Token` the admin JWT still reads posts, stats and deploy status. It saves nothing. Expect 17 passes on dev with both tokens (3 with none).

`scripts/tests/test-regression-token.sh` (#615) runs the real `test-regression.sh` with stub `docker` and `curl`. It checks that the script has no `jwt.sign` or `JWT_SECRET` use and mints its token with `node scripts/mint-test-token.js` in the backend service; that with test-runner tokens on, the auth checks send the minted token and the scope checks (stats, deploy, passkeys → 403) run; that with them off (prod) the auth checks are skipped and the refusal check runs; that a failed mint warns with the mint script's reason and sends no token; that `--token` skips minting and the scope checks; and that the token is never printed. Its stub `curl` reads `-H @file` headers the way real curl does, since the token reaches curl in a header file (#690). Same workflow; it needs only bash.

```bash
bash scripts/tests/test-regression-token.sh   # expect: Passed: 12  Failed: 0
```

`scripts/tests/test-deploy-no-secret-argv.sh` (#681) keeps secrets off the host's process list. It scans every `scripts/deploy/*.sh` (comments skipped) and fails, naming file and line, if one passes `-e`/`--env` for a name containing `SECRET`, `TOKEN`, `PASS` or `KEY`, with a value (`-e "JWT_SECRET=$JWT_SECRET"` — readable through `ps` and `/proc/*/cmdline` while the command runs) or without (`-e JWT_SECRET` replaces the container's value with the caller's, or with "" when unset). A sample file checks the scan itself catches both forms. It then runs the real `check_admin_e2e_csp` and `check_admin_e2e` with a stub `docker` and a sentinel `JWT_SECRET`: both still run `npm run test:admin-e2e*` in the backend service, and the sentinel appears in none of `docker`'s arguments. Since #690 it also runs the real `test-regression.sh`, twice (test-runner tokens on, as on dev; off, as on prod), with a `PATH` that holds only wrappers: each logs its arguments and then runs the real command, and `docker` and `curl` are stubs that hand out a sentinel `SERVICE_KEY` and a sentinel token. It fails if any command was not wrapped ("command not found"), if either sentinel is in any process's arguments or in the output, or if the secret header files curl reads (`-H @file`) are not 0600 in a 0700 folder or are left behind. It also checks the headers still arrive: the 4 rate-limit contact requests carry no service key, the 2 baseline ones do, the 6 auth and scope checks (on) or the refusal check (off) send the token, and the totals are 50 (dev) and 51 (prod), with #549's two checks. Same workflow; it needs only bash, grep and coreutils.

```bash
bash scripts/tests/test-deploy-no-secret-argv.sh   # expect: Passed: 28  Failed: 0
```

`scripts/tests/test-deploy-report-email.sh` (#689) drives the real `deploy-lib.sh` verdict functions and `deploy.sh`'s real EXIT trap handler through every verdict path, with a stub `docker` that records its arguments and saves what the sender got on stdin (nothing is mailed). Each path calls the sender exactly once: COMPLETE, regression FAILED, ROLLED BACK at the end, FAILED and ROLLED BACK through the trap (`ddie`), an unexpected `set -e` exit, and FAILED printed and then printed again by the trap. The report (verdict, branch, commit, start time, every `[deploy:…]` line, `[WARN]` / `[ERROR]` / `[FAIL]` lines and failed test names) is on stdin; `docker`'s arguments are only `compose -f … exec -T backend node scripts/send-deploy-report.js`, with no report line or branch name. `DEPLOY_REPORT_EMAIL=failures` sends nothing on a clean deploy and sends on failed and rolled-back ones; `off` and dry runs (passing or failing) make no `docker` call at all; an unknown value warns and sends. No running backend → `status=skipped reason=no-backend` with the verdict unchanged. A failing sender (`status=failed reason=…`) and a hanging one (`reason=timeout`) never change the exit code. It also runs the real `deploy.sh` with a bad `.env` (short `JWT_SECRET`): one FAILED email whose problems hold the validation error but not `validate_env`'s dump of the (redacted) `.env`: no `.env` value at all, secret or not, on `docker`'s arguments or in the email. Static checks: the old prod-only deploy test email is gone, and `deploy.sh` ends through `print_final_verdict` and never calls the sender itself. Same workflow; it needs bash, git and coreutils. The email itself (subject per verdict, escaping a hostile branch name, redaction, the size cap, the warnings section, next steps, UK times) is covered by `backend/tests/utils/deployReport.test.js` (25 cases), and `backend/tests/scripts/send-deploy-report.test.js` (4) runs `send-deploy-report.js` as a real process for its skipped paths. **Deploy push (#549 part 3):** every verdict path also calls `send-deploy-push.js` exactly once, right after the email, with the same report on stdin (compared without the email's own line and the second `finished:`) and nothing but `compose -f … exec -T backend node scripts/send-deploy-push.js` on `docker`'s arguments; dry runs and no backend make no push call; `DEPLOY_REPORT_EMAIL=off` still pushes (the switch for the push is in the admin); a push that prints no status line, fails or hangs (`reason=timeout`) never changes the exit code. `test-deploy-no-secret-argv.sh` check 4 runs the real `send_deploy_report_push` with a stub `docker` and a sentinel secret: no secret on its arguments.

```bash
bash scripts/tests/test-deploy-report-email.sh   # expect: Passed: 119  Failed: 0
```

**Service tokens (#615)** (inside the backend container: `npm test -- tests/middleware/authenticate tests/utils/serviceToken tests/routes/service-token-scopes`). `tests/middleware/authenticate.test.js` (25 cases) calls the middleware directly: admin JWTs pass (and fail when expired, wrongly signed or not HS256); service claims signed with `JWT_SECRET` get 403; a test-runner token passes a route that allows it with `req.user` rebuilt from the scope (no `id`/`userId`/`email`), and gets 403 on admin-only and deploy routes, without `exp`, with a lifetime over an hour or no `iat`, with the wrong role or scope, on prod unless `ALLOW_TEST_RUNNER_TOKENS=true`, with an unset or unknown `DEPLOY_ENV`, or with `ALLOW_TEST_RUNNER_TOKENS=false`; 401 when expired, wrongly signed or `SERVICE_JWT_SECRET` is unset; a deploy-webhook token still passes deploy routes on prod and gets 403 elsewhere; and no log line holds the token, its signature or the query string. **Admin-token check (#681):** `tests/utils/adminToken.test.js` (12) covers `extractBearerToken` and `verifyAdminToken` (HS256 admin token passes; `alg: none`, HS512 signed with `JWT_SECRET`, expired, another secret, malformed and service-claims tokens are refused with their reason); `tests/utils/serviceKey.test.js` (10) checks that only a valid HS256 admin token or `X-Service-Key` skips a rate limit (not `alg: none`, HS512, expired, service-claims or real service tokens) and that the debug log line never holds the token; `tests/middleware/resolveUser.test.js` (12) checks the same tokens never set `req.user`. `tests/utils/serviceToken.test.js` (7) covers the secret checks, the environment switch and the mint helper (signed with `SERVICE_JWT_SECRET`, never `JWT_SECRET`, lifetime capped). `tests/routes/service-token-scopes.test.js` runs the real app: the ten posts and travel routes accept a test-runner token (and refuse no token), a deletion is audited with no user and `actor: service:test-runner`, prod refuses it unless switched on, and 29 admin-only routes (deploy, stats, auth and passkeys, CV, upload, audit, AI Blog, AI Lab, Workspace, debug, sample data, travel bulk/import/media) answer 403 without reaching the database.

`scripts/tests/test-deploy-host-scripts.sh` (#652) covers `deploy.sh --install-host-scripts`. It checks that the flag is refused on prod and with `--rollback` before anything runs, and that a misspelt flag is refused. **Allowlist:** `HOST_SCRIPT_INSTALLERS` holds `install-claude-session.sh --refresh` and never `install-deploy-daemon.sh`. **Every installer listed (#665):** each tracked `scripts/**/install-*.sh` must be on `HOST_SCRIPT_INSTALLERS` or on `HOST_SCRIPT_EXCLUDED` with a reason (`needs-root` or `dev-or-main-only`), never both, and every listed path must exist; the failure names the file and what to do. Outside a git checkout the installers can't be listed, and that is a failure, not a pass. Each entry is run for real in a temp `HOME` over an older install, with a `sudo` and a `loginctl` that fail and record: exit 0, no `sudo` or `loginctl` call, only `claude-lab` restarted, the settings left alone. **`install_host_scripts`**, against a throwaway repo with a stub installer: it runs the installer with `--refresh` from the repo after a clean deploy, with the `[deploy:host-scripts] installer= branch= sha= status=installed …` line and a WARN while the branch isn't `main`. It is skipped, with the reason, after a rollback, after failed regression tests, or when the checkout isn't at the deployed commit, and refused on prod. A failed installer is a WARN and the function still returns 0. "Not installed" is a skip, a branch named `…updated…` is not read as a changed copy, and an installer missing from the branch is skipped. **Dry run:** `describe_host_scripts_install` reports `status=dry-run` and what it would run, or `reason=no-installer`, and runs nothing. Same workflow; it needs bash and git.

```bash
bash scripts/tests/test-deploy-host-scripts.sh   # expect: Passed: 32  Failed: 0
```

`scripts/tests/test-deploy-daemon.sh` (#627) sources the real `deploy-daemon.sh` against throwaway repos whose `switch-branch.sh` and `deploy.sh` are stubs that record their calls. It checks that a deploy switches to the requested branch before deploying it, that a failed switch skips the deploy and writes the reason plus the start and `DEPLOY FAILED` banners the dashboard needs, that unsafe branch names (`;`, `$(…)`, `..`, a leading `-`, spaces, newlines) are refused without running anything, that old triggers without `branch` deploy `dev` / `main`, that prod always deploys `main`, that a rollback switches to the deploy branch first only when the repo is on another branch (and isn't run if that switch fails), that `deploy.sh` is told `DEPLOY_LOG_ROTATED=1` when the daemon rotated the log (and the real `deploy.sh` then skips its own rotation, but still rotates when run by hand), that the daemon's start-up line says whether it runs from an installed copy, and that a `.git` with files owned by someone else stops the deploy and prints the `chown` fix. It then runs the real `switch-branch.sh` against a throwaway remote: exit 5 with the fix for a foreign-owned `.git`, and a clean switch that leaves no foreign-owned files. Same workflow; it needs bash, git and jq, and never touches `~/deploy-queue` or the real repos. Backend side: `tests/routes/deploy-branch.test.js` (branch validation, what dev queues, Fetch running git as the repo owner), `tests/routes/deploy-branch-prod.test.js` (prod always queues `main`) and `tests/utils/repoGit.test.js`. The admin E2E (`test-admin-e2e.js` I5b) checks that Deploy sends the selected branch on dev and none on prod. Its `POST /api/deploy` is answered by the test itself, so it never queues a deploy.

**Deploy options (#616)**, in the same script: each option maps to its fixed flag (`--seed`, `--dry-run`, `--skip-regression`, in that order), all `false` / `null` / `{}` passes none, prod takes `dry_run` but refuses `seed` and `skip_regression` before the switch, and unknown names (`quiet`, `rollback`, names with `;` or `$(…)`), non-boolean values and non-object `options` refuse the run with the reason between the banners and execute nothing. A rollback ignores options. **Dry run (#616 review):** a dry run (dev feature branch, dev, prod) never calls `switch-branch.sh`; HEAD, branch, `git status` and tracked files of a throwaway clone are unchanged, `origin/<branch>` is fetched, the log has the `dry run — no switch; would deploy … commits_behind=1 files_changed=1` line, and a failed fetch refuses the run with nothing changed. **Option triggers:** a `.opts` trigger older than 30 minutes is refused (a `.json` one of the same age still runs), a fresh one runs, and the glob a pre-#616 daemon uses (`*.json`) never sees an `.opts`. **Features file:** a leftover file is removed at start, the new one has `options_queue=opts`, a new `instance=` per start, pid and commit; the heartbeat refreshes its mtime and stops when the file is another instance's; exit cleanup removes only this instance's file and stops the heartbeat; a queue folder it can't write to is only a WARN. A real daemon process runs an `.opts` and a `.json` trigger oldest first, removes its file on SIGTERM, and after SIGKILL leaves a file whose heartbeat has stopped. Old triggers without `options` are covered by the existing cases, unchanged. **Install host scripts (#652):** `install_host_scripts` → `--install-host-scripts` after the switch, all four in a fixed order, `false` passes nothing, refused on prod, and non-boolean or misspelt values refuse the run. The features file lists `options=seed,dry_run,skip_regression,install_host_scripts`. Review fixes: a real deploy whose `origin/<branch>` `deploy.sh` lacks the flag, or that can't be fetched, is refused with the checkout unchanged and no switch, and a dry run whose checkout's `deploy.sh` lacks it is refused. This repo's real `deploy.sh` passes the check. A `deploy.sh` that exits non-zero without an end banner gets the daemon's start and `DEPLOY FAILED` banners (rollbacks too), one that wrote its own FAILED banner gets no second one, and exit 0 adds nothing. Backend side: `tests/routes/deploy-options.test.js` (dev: each option queued, refused ones are a 400 with nothing queued or audited, a 409 with `reason` `missing` / `old-daemon` (no `deploy_options=1`, no `options_queue=opts`, no `instance=`) / `stale` (mtime over a minute old, or far in the future) and the `[deploy] options refused — daemon features … age=` log line, a 30-second-old file still queues, a file too old for options (90 s) doesn't block a plain deploy but no features file at all is a 503 (#606, see `deploy-daemon.test.js`), all-false queues exactly what it did before, the `[deploy] … options=` log line and audit detail, `GET /deploy/status` lists the options and `options_reason`) and `tests/routes/deploy-options-prod.test.js` (prod: only `dry_run`; `install_host_scripts` is a 400 even from a daemon that lists it). #652 in `deploy-options.test.js`: `install_host_scripts` is queued with a daemon whose features file lists it, and is in the audit entry with the branch. A #616 daemon (no `options=` line) gives a 409 `option-unsupported` with nothing queued and the `[deploy] options refused — daemon instance=… does not apply …` line, but still takes the options it knows. Non-boolean values are a 400, no login is a 401, and `GET /deploy/status` returns `daemon_options` and `host_scripts` (null, a feature branch with `released: false`, `main` with `released: true`, and an unreadable record left out, and `state=partial` not released even on `main`). `tests/utils/deployQueueRun.test.js` checks that a dry run's `DEPLOY DRY RUN` banner ends the stream with status `dry_run`, how `options` is written to the trigger (options → `<ts>-<env>.opts`, plain and rollback → `.json`), and `daemonOptionsStatus` for a missing, fresh, just-stale and first-#616-format file. It also checks its `options` list (#652: the first three without an `options=` line, unknown names dropped) and `readHostScriptsRecord` (no file, feature branch, main, fields that fail their pattern left out, no valid branch → null). The admin E2E I5e ticks every option shown and checks the request (dev: three, prod: dry run only), the confirm (says the branch is fetched and nothing is switched, rebuilt or restarted), the "Dry run complete — the branch was fetched…" message and that the options are cleared, and with a stale daemon (`options_reason: stale`) that they are disabled with a note saying so and none are sent. #652 (dev): the dry run's confirm says host scripts are only reported. With only **Install host scripts** ticked, the confirm names the branch and says the scripts keep running after a reboot until main is reinstalled, and the request is exactly `{ branch, options: { install_host_scripts: true } }`. A #616 daemon (`daemon_options` without it) greys out only that toggle and says why. `host_scripts` from a feature branch shows "Host scripts: installed from feature/x @ aaaaaaa" as a warning; from `main` it shows no warning. Deploy POSTs are answered by the test.

`scripts/tests/test-deploy-dry-run.sh` (#616 review) runs the real `deploy.sh --env dev feature/x --dry-run --auto-yes` in a temp `HOME` against a checkout cloned from a throwaway origin, with a made-up `.env` that a real deploy would change (outdated `NGINX_SERVICE`, placeholder `LAN_IP`, keys missing from the template, a stale compose stack, no dev certs). `docker`, `ip` and `sudo` are stubs that record their calls. It checks that the checkout's HEAD, branch, status, tracked files and `.env` are unchanged, that no file is created or removed (no `.env.bak-*`, no temp files, no certs), that it ends on `DEPLOY DRY RUN` with no `FAILED` banner after it, the `[deploy:dry-run-target]` line (1 behind, 1 file), that each change is reported instead of made, and that the only docker calls are read-only plus the throwaway `run --rm nginx nginx -t`. Also: a missing `origin/<branch>` and a missing `.env` stop the dry run without creating anything. With `--install-host-scripts` (#652) it logs `[deploy:host-scripts] installer=claude-session branch=feature/x sha=… status=dry-run` and what it would run. The installer never runs, and an installed copy, the checkout and the file list are unchanged. Same workflow; it needs bash, git, openssl and curl.

```bash
bash scripts/tests/test-deploy-dry-run.sh   # expect: Passed: 33  Failed: 0
```

`scripts/tests/test-env-sync.sh` (#739) runs the real `sync_env_from_template` on a temp `.env`: a branch with an older template keeps the values it doesn't list, a repeat deploy changes nothing, a newer template puts them back exactly, empty ones are dropped, and values are never printed.

```bash
bash scripts/tests/test-env-sync.sh         # expect: Passed: 10  Failed: 0
```

The same script also covers #631 and #632. **Run IDs:** every request's marker `[deploy-daemon] run=<id>` comes before its own output and banners, a malformed `run_id` is ignored, and a trigger without one is logged as `run=-`. **Refusals:** a trigger the daemon can't delete (read-only queue dir) returns 2 and writes its reason between a start and a `DEPLOY FAILED` banner, once, not on every retry. A refusal's reason sits between the banners, so Deploy history shows it. **Lock:** it starts the real daemon in the background. A daemon killed with `SIGKILL` leaves the lock file behind, and that doesn't stop the next daemon running a trigger. Neither does a leftover pre-#631 touch file. A lock held by a live process makes a second daemon log `lock held by another live daemon` and run nothing, and leaves the trigger queued. When the holder dies, the waiting daemon takes over and runs it. It needs `flock` (util-linux) as well.

Backend side of #632: `tests/routes/deploy-stream.test.js` checks that `done` is sent only for the run's own end banner and carries its status (`ok` / `failed` / `rolled_back`). A tail timeout sends `{type:'error', code:'timeout'}`, never `done`, for deploys and rollbacks. Each request gets its own run ID, which goes into the trigger, the tail, the `started` event and the audit row. `GET /deploy/stream?runId=` resumes that run from byte 0, and a malformed `runId` gets 400. A trigger that can't be written (EACCES, ENOSPC) returns a JSON 500 with no SSE, no audit row and no tail. The audit row is written only after the trigger. `tests/utils/deployQueueRun.test.js` runs the real tail on temp files. An overlapping run's `DEPLOY COMPLETE` is ignored until this run's marker, a longer ID that starts the same isn't a match, and resuming from byte 0 finds the marker, including in `<log>.1` after a rotation. A live tail reads the end of the rotated file before following the new one, so a marker written just before a rotation isn't lost. The wait for the marker and the run have separate limits: a run queued behind a long deploy isn't timed out, and a timeout says which limit it hit (`limit: 'marker' | 'run'`). Timeout and abort are reported as such. `writeQueueTrigger` writes `run_id` and throws when the queue folder is missing. The admin E2E I5c (#632, #633), with every POST answered by the test, checks that a `failed` run, a timeout and a queue-write 500 show as red errors, and that an `ok` run shows "Deploy complete". On dev, the most recent non-`dev` branch shows no Roll back buttons and shows the note, and `dev` shows the buttons. On prod, `main` shows the buttons. I5d answers `GET /deploy/branches` with a 429 and checks that dev still shows `dev`'s commits and says the list couldn't be loaded.

**A run in progress after a refresh (#738).** `tests/utils/deployActiveRun.test.js` (15 cases) finds the active run in real temp logs and queue folders: running, ended, queued, rotated, and a run that died without an end banner. `tests/routes/deploy-active-run.test.js` checks `active_run` in `GET /deploy/status`. Admin E2E I5r checks the page. The suite runs during a deploy, so it hides the real active run from the Deploy page, except in I5r: without that the page would follow the deploy the suite is part of.

```bash
bash scripts/tests/test-deploy-daemon.sh   # expect: Passed: 266  Failed: 0
```

`scripts/tests/test-install-deploy-daemon.sh` (#629 review) runs `install-deploy-daemon.sh` with a temp `HOME` and a throwaway repo. It checks that the installed file list matches what `deploy-daemon.sh` sources and covers a fresh install (files, `INSTALLED`, log line) and an idempotent re-install. It checks the refusals: a feature branch, a detached HEAD, uncommitted or broken daemon files, a target inside a checkout, a `current` that isn't a symlink. It also checks the atomic `current` swap with no leftovers, pruning to 3 releases, a failed install leaving the old one in place, the installed daemon sourcing its libraries from its own release, the WARN for an old unit, and the `deploy.sh` hook (prod on `main` only, never fails the deploy). Same workflow; it needs bash and git.

```bash
bash scripts/tests/test-install-deploy-daemon.sh   # expect: Passed: 50  Failed: 0
```

`scripts/tests/Test-PR627.ps1` checks the deployed backend from Windows: `POST /api/deploy` needs a login, and with `-Token` a bad or unknown branch gets 400. Refused requests queue nothing, so it never starts a deploy.

`scripts/tests/Test-PR616.ps1` (#616) does the same for sample data and deploy options: `/api/dev/seed` is 404 on prod (even logged in) and 401 without a login on dev; with `-Token`, bad deploy options get 400 (and `seed` / `skip_regression` on prod), `GET /api/deploy/status` lists the env's options, the sample counts load on dev, and a malformed older-copies delete gets 400. It only reads and gets refusals, so it never seeds, removes or deploys. Add `-Env prod` against prod.

`scripts/tests/Test-PR659.ps1` (#652) does the same for **Install host scripts**. Without a login, `POST /api/deploy` with the option and `GET /api/deploy/status` are both 401. With `-Token`, a non-boolean value gets 400 (on prod, `true` too). `GET /api/deploy/status` lists `install_host_scripts` on dev only, `daemon_options` is a known subset (empty unless the daemon is fresh; without `install_host_scripts` the daemon is too old and the toggle is greyed out), and `host_scripts` is null or a well-formed record with `released` true only for `main`. It never deploys or installs. Expect 7 passes on dev with `-Token` (2 without), and 8 on prod.

`scripts/tests/Test-PR663.ps1` (#606, #534) checks the server status routes. Without a login, `GET /api/stats/jobs`, `GET /api/stats/storage` and `GET /api/stats/system` are 401. With `-Token`: the job rows are exactly `backup, ai-drafts, tls-cert, deploy-daemon, containers, ai-lab, log-rotate, settings` (plus `dev-cert` on dev) with known states, `anyFailed` matches them, `GET /api/deploy/status` carries `daemon.running` and agrees with the `deploy-daemon` row, storage has `disk`, `database`, `uploads`, `backups`, `errors` and `cached`, a second storage call within 5 minutes is cached, system has `cpu`, `load`, `memory`, `swap`, `uptime`, `alerts` and `errors` with the whole server's memory (not a container limit), and all three routes are `no-store`. It changes nothing. the Settings row holds only env var names, and the Settings row is present. Expect 15 passes with `-Token` (3 without). Backend side: `tests/utils/jobStatus.test.js` (status files: half-written, wrong version, future time; the 26-hour, 14-day and 5-minute limits; clock skew; the certificate probe timing out; the daemon's queue), `tests/routes/stats-jobs.test.js`, `tests/utils/storageStatus.test.js` (nested walk, symlinks never followed, an unreadable folder counted in `skipped`, each part failing on its own), `tests/routes/stats-storage.test.js` (5-minute cache), `tests/utils/systemStatus.test.js` (a fake `/proc`: CPU sampled between two reads, load per core, memory and swap, no swap at all, each alert limit, a recent boot that is never an alert, a part that can't be read), `tests/routes/stats-system.test.js`, `tests/utils/envStatus.test.js` (Outlook or SMTP, half-set groups, a reused service secret, blank counts as unset, and no value or other env key ever in the row) and `tests/routes/deploy-daemon.test.js` (503 with no or a 6-minute-old heartbeat, nothing queued; queues with a fresh one). `test-backup.sh` and `test-dev-cert.sh` check the status files the host jobs write. The admin E2E blocks **I5g** (Deploy disabled with the reason while the daemon is down, and a line saying whether the real daemon is running) and **I5h** (Failed, No information and Off badges, a hostile job label rendered as text, the storage meter and units, the dashboard warning shown for a failed job or a server alert and hidden otherwise, and the Server card filling from real data) stub only these read-only routes.

`scripts/tests/Test-PR675.ps1` (#605) checks the nightly AI drafts routes. Without a login, `GET` and `PUT /api/ai-blog/schedule` are 401 (so `schedule` is never taken for a blog slug). With `-Token`: `GET` answers `enabled`, a `HH:MM` `time`, `timezone: Europe/London`, `source` `env` or `db`, a `nextRunAt` only while on, and a known `lastRun` result, `no-store`; a bad time (`25:00`, cron syntax, a missing field) is 400 and the settings are unchanged afterwards; the Stats `ai-drafts` row agrees with the switch. It never sends a valid save, which would pin the site's settings in the database. Expect 11 passes with `-Token` (2 without). Backend side: `tests/utils/aiDraftsSettings.test.js` (env as the starting value, saved settings winning, a bad saved time, garbled values, a DB error), `tests/utils/scheduler.test.js` (boot from db, env or env when the DB is down; a reschedule destroys the old job; a run when on, off, with no activity, a DB error, a failed generation; the activity window since the last run, 24 hours first and a 7-day cap, never starting later than UK midnight of the run's day (GMT and BST); overlapping runs; and the real node-cron: one job after a reschedule, 23:59 UK in winter and summer), `tests/routes/ai-blog-schedule.test.js` (401s, 400s, audit, in-process reschedule, Generate with AI while off) and `tests/utils/jobStatus.test.js` (the `ai-drafts` row from the saved settings and last run). The admin E2E block **I5i** answers every save itself.

**AI drafts quality (#682).** `tests/utils/parseAiResponse.test.js` covers the reply formats: the usual `TITLE:` + `---`, a `---` line before `TITLE:` (the bug: the title was `---`), blank and dash lines before it, `---` on both sides of a bare title, a `# Heading`, the inverted format, no title, and a dashes-only title (never accepted). `tests/utils/aiDraftsCommits.test.js` fakes git at `execFileSync`: the fetch and `origin/dev` log arguments, only `fetch`/`log` ever run, a failed or timed-out fetch falling back to the local `HEAD` log with the reason (credentials stripped), `origin/dev` unreadable, no commits, and both failing. `tests/utils/aiDraftsCommits.git.test.js` runs the real git binary against temp repos (a bare "origin", a "deploy" clone on `main`): later `dev` commits are found by fetching while the clone's branch, `HEAD` and working tree stay unchanged, the time window is applied, an unreachable origin falls back to the local log, and, when run as root (the backend container), the fetch runs as the repo's owner and leaves nothing root-owned in `.git`. It is skipped where git is not installed (the plain `node:26-bookworm-slim` image); the backend image has git, so it runs in `docker compose exec backend npm test` and at deploy. `tests/utils/scheduler.test.js` checks the run uses `origin/dev`, a failed fetch still saves a draft from the local log with a `[ai-drafts]` warning, and the `activity collected` line carries the source and count. The admin E2E block **I5j** checks the list previews.

**Draft now and real day numbers (#696).** `tests/routes/ai-blog-draft-now.test.js` runs the real scheduler behind `POST /api/ai-blog/schedule/run-now` (the pool, git, GitHub and the AI model faked at the edges): 401 without a login and nothing runs; 202 at once with `running: true`, then `GET /schedule` shows `running: false` and `lastRun` saved (with the draft id), skipped for no activity, or failed with the reason; 409 while a run is going (nothing else starts, not audited); one `ai_blog.draft_now` audit row; and a run while the switch is off. `tests/utils/scheduler.test.js` adds the button trigger (runs while off, ignores a stale job time, `run started — trigger=button`), `isDraftRunning` across both triggers, the title `Day N — …` and slug `ai-dev-day-N-<date>` with the real number, the small-day threshold (one or two commits), and no `Day N` when git can't be read. `tests/utils/aiDraftTitle.test.js` covers dropping a model's own `Day N`, `composeDraftTitle` (never a guessed number), the slug, the prompt with and without a number and the small-day prompt, and the Anthropic call's timeout. `tests/utils/aiDraftsCommits.test.js` fakes git for `readDevDays` (committer times grouped by UK date, `fetch: false`, the fallbacks) and covers `dayNumberFor`, `devDayForWindow` and the `day number` log line. `tests/utils/aiDraftsDevDays.git.test.js` runs real git on temp repos: commits fetched from `origin/dev` while the checkout stays on `main`, UK midnight in summer (23:30Z is the next day) and winter, committer date over author date, a day whose only commit on dev is a merge, and the fallback to the local log; it is skipped where git is missing, like the #682 git test. `tests/routes/ai-blog.test.js` checks Generate with AI uses today's number and leaves it out when today has no commit. `scripts/tests/Test-PR685.ps1` checks the deployed route: 401 without a login; with `-Token`, `GET /schedule` has a boolean `running`; only with `-DraftNow` does it really run the job (202, a second POST is 409, then it polls and prints `lastRun`; this calls the AI model and may save a real draft). Expect 1 pass without a token, 2 with `-Token`, 5 with `-Token -DraftNow`. The admin E2E block **I5k** checks the button without ever running the job (below).

**Generate with AI as a job (#703).** `tests/routes/ai-blog-generate.test.js` runs the real route, job store and `generateAiBlogPost` (the pool, git and the model calls faked at the edges): 401 without a login for the POST and the poll, and nothing is generated; 202 at once with a `jobId` while the model is still working, audited as `ai_blog.generate` without the context text; poll `running`, then `done` with the title, body, day number and provider (Ollama, and the Anthropic fallback); today's real day number in the prompt and title, and none when today has no commit; `failed` with code 503 (no provider), 502 (provider error) and 500 with a generic reason (no internals); 409 with the running `jobId` while one runs (nothing else starts, not audited), and a new one can start once it has finished; 404 for an unknown job and once a finished job has expired. `tests/utils/aiGenerateJobs.test.js` covers the store: running, done, failed, the 15-minute expiry, a job stuck running past 10 minutes failed with 504, and a late result ignored. The admin E2E block **I5l** checks the button without ever calling the model (below).

**Dev-days fill and renumber (#697).** `tests/db/aiBlogDevDays.db.test.js` (real PostgreSQL) gives the dev days as data and real `posts` rows: the gap dates inside the series range are found with their numbers (a dev day after the last series post is left to the nightly job), series rows after a gap get the new number in title and slug, correct rows and non-series slugs (`day-24-…`, `pairing-with-claude`) are untouched, the apply runs in one transaction and a second plan is empty, a published row that would change blocks the plan, the apply itself refuses to rename a published row (rolls back, nothing changed), two series rows for one date are a conflict, and a series row on a day with no commit is skipped and listed. The script itself was checked end to end against a throwaway database seeded with the 35-post series and the real `origin/dev` (dry run: 5 inserts, 19 renames; apply with a stub Ollama; second run: nothing to do; apply with no AI provider: nothing written, exit 1).

`scripts/tests/test-dev-cert.sh` (#626) covers the dev site's Let's Encrypt certificate:
- `scripts/infra/acme-dns-auth.py`, the certbot hook, against a local stand-in for the acme-dns API. It checks the TXT value is set and stored, that failures (HTTP 401, unreachable, wrong value stored, missing credentials) exit non-zero with the reason, and that the password is never printed.
- `scripts/infra/dev-cert.sh`, with docker, dig and crontab stubbed and real certificates. It checks that certbot runs as the user and never mounts prod's `/etc/letsencrypt`, that setup stops and prints the CNAME when it is missing, and that install refuses a mismatched key, keeps `.prev` and reloads nginx only on change. It also covers the cron line, renew failures and the expiry warning.
- That `generate-dev-certs.sh` keeps a CA-issued certificate.

Same workflow; it needs `python3` and `openssl`.

```bash
bash scripts/tests/test-dev-cert.sh   # expect: Passed: 46  Failed: 0
```

`scripts/tests/test-ssl-cert-names.sh` (#608) runs the real `check_ssl_cert_health` against self-signed certificates served by `openssl s_server` on a local port: the bare domain only, both names, a wildcard, one name missing, and nothing served. It also checks the name matching directly (case, wildcards covering one label only, look-alike names). Same workflow; it needs only `openssl`.

```bash
bash scripts/tests/test-ssl-cert-names.sh    # expect: Passed: 15  Failed: 0
```

`scripts/tests/test-certbot-hooks.sh` (#608) runs the real `install-certbot-hooks.sh` against a throwaway certificate folder, with `sudo`, `snap`, `certbot`, `docker` and `systemctl` stubbed. It checks the hooks are written, that a certificate missing `www` (or the bare domain) is reissued with `--expand` between stopping and starting nginx, without saving hooks into the renewal config, that a certbot failure still starts nginx and leaves the old certificate, and that a second run does nothing. Same workflow; it needs only `openssl`.

```bash
bash scripts/tests/test-certbot-hooks.sh     # expect: Passed: 13  Failed: 0
```

`scripts/tests/test-glances-setup.sh` (#668) runs the real `setup-glances-monitoring.sh` with `GLANCES_UNIT_PATH` in a temp folder and `glances`, `systemctl`, `journalctl` and `curl` stubbed. It checks that the unit runs `glances -w --disable-webui`, that the service is reloaded, enabled and restarted, and that `http://localhost:61208/api/4/status` is checked. When the service isn't `active` after the wait, or the API doesn't answer 200, the script exits 1 with `check status=failed reason=not-active state=…` or `reason=api http=…` plus the journal. A missing `glances` binary exits 1 with the install hint. Deploy scripts workflow.

```bash
bash scripts/tests/test-glances-setup.sh     # expect: Passed: 10  Failed: 0
```

`scripts/tests/test-debug-network.sh` (#676) runs `scripts/infra/debug-network.sh` with only basic utilities on `PATH` and `ip`, `journalctl`, `curl`, `getent`, `docker`, `ss`, `systemctl` and `openssl` stubbed. A healthy server gives "No problems found" and exit 0. Each problem is named in the summary with exit 1: a kernel link-down event, prod DNS not matching the public IP or on a home-network address (dev on one is expected), an exited or unhealthy container, a bad local response, a port not listening, the deploy daemon down, Docker unreachable. It also checks that a `.env` value is never printed, that ordinary request log lines (visitor IPs) are left out while warnings and errors are shown, and that a missing tool is reported without stopping the report. Deploy scripts workflow.

```bash
bash scripts/tests/test-debug-network.sh     # expect: Passed: 27  Failed: 0
```

`scripts/tests/test-nginx-versions.sh` (#612) runs nginx with each of the three templates and checks that every page links to styles and scripts with a `?v=<commit>` version, so browsers fetch new ones after a deploy. For each template it also checks (#549) that `/manifest.webmanifest` is the right file for the site (prod: `manifest.webmanifest`, short name "Andy Keys"; dev and local: `manifest.dev.webmanifest`, "AK dev") and is served as `application/manifest+json` with `no-cache` and the security headers, and that `/sw.js` carries that template's deploy version in its first line (never `__DEPLOY_VERSION__`), as JavaScript, `no-cache`, with the security headers. For each template it also checks (#776) that `location ^~ /api/trips/mail/` comes before `location ^~ /api/`, waits 900 s (`proxy_read_timeout` and `proxy_send_timeout`), is otherwise line for line the same as `/api/`, and that `/api/` sets no timeout of its own. For the prod template it also checks the `www` → `andykeys.me` redirect (#608): HTTPS and HTTP, path and query kept, one hop, security headers sent, and requests by IP still served. Same workflow; it needs `nginx`, `envsubst`, `openssl` and `curl`. Without nginx locally, run it in the prod image: `docker run --rm -v "$PWD":/repo -w /repo nginx:alpine sh -c 'apk add -q bash curl git openssl; git config --global --add safe.directory /repo; bash scripts/tests/test-nginx-versions.sh'`.

```bash
bash scripts/tests/test-nginx-versions.sh   # expect: Passed: 38  Failed: 0
```

### Installable app tests (#549)

The service worker's cache rules and the install tags run on GitHub for every PR that touches the pages, `resources/js/`, `sw.js`, the manifest or the nginx config (`.github/workflows/pwa.yml`). Plain `node:test`, nothing to install:

```bash
# What the worker may cache (resources/js/sw-rules.js): every allowed and refused shape. Node 22 or later.
node --test scripts/tests/test-sw-rules.mjs    # expect: pass 17, fail 0
# Every page's head block (manifest, theme-color, icons, pwa.js) and the manifest's fields and icon sizes
node --test scripts/tests/test-pwa-pages.mjs   # expect: pass 11, fail 0 (with the #717 footer, mailto, mount, login-link and notice-content checks)
# The tombstone worker for a rollback past #549 (scripts/config/sw-tombstone.js), and that RUNBOOK §14 explains it
node --test scripts/tests/test-sw-tombstone.mjs   # expect: pass 2, fail 0
```

In the browser: `backend/tests/e2e/pwa.spec.js` runs in the deploy's `test:public-pages` set (below), and admin E2E I13 checks a logged-in admin session. Two regression checks (below) cover what nginx serves.

### Push notification tests (#549)

**No test sends a real push.** Every send goes to a local fake push service or is answered by the test itself; the setup file `backend/tests/setup/isolate-external-services.js` strips `VAPID_*` and blocks every outside `fetch` (only `127.0.0.1`, the fake service, gets through).

```bash
# Sender and payload rules, against a local fake push service (backend/tests/helpers/fakePushService.js)
# that checks the VAPID token and decrypts what it receives (RFC 8291)
npx vitest run tests/utils/push.test.js tests/utils/vapidConfig.test.js
# /api/push routes: auth, no-store, input refusals, "not configured" answers (mocked DB)
npx vitest run tests/routes/push.test.js
# Login alert delivery: push + webhook in parallel, email fallback, the switch, the Stats row
npx vitest run tests/utils/securityAlerts.test.js tests/routes/auth-security-alerts.test.js
# Real PostgreSQL: push_subscriptions, the settings, the sender's 404/410 removal, the routes end to end
npx vitest run --config vitest.db.config.js tests/db/push.db.test.js tests/db/securityAlerts.db.test.js
# Pure browser helpers, on GitHub in the PWA workflow (Node 22 or later)
node --test scripts/tests/test-safe-path.mjs     # ?next= and notification taps: hostile shapes land on /admin/
node --test scripts/tests/test-sw-push.mjs       # the worker's push, notificationclick and pushsubscriptionchange
node --test scripts/tests/test-push-client.mjs   # decideResync, endpointHash (same as the server's), key helpers, lead time units (#731)
node --test scripts/tests/test-pwa-register.mjs  # a browser refusing service workers is not reported to client_errors; a real failure is, once
# redact_env hides every VAPID var (and the other secret patterns)
bash scripts/tests/test-redact-env.sh            # expect: Passed: 6  Failed: 0
# vapid-keys.sh: real openssl; keys valid and matching, private key never printed, refuses to overwrite without --force (CI: deploy-scripts)
bash scripts/tests/test-vapid-keys.sh            # expect: Passed: 21  Failed: 0
```

The regression run checks `GET /api/push/devices without auth returns 401` (dev total 51, prod 52). Admin E2E I15 (below) covers the Settings page, the login return and the Activity row in a browser.

**Reminders, the morning summary and deploy results (part 3).** Still no real push: every send is a stub or answered by the test.

```bash
# Inside the backend container, with DEPLOY_ENV=dev as on the dev server (the dev defaults are tested both ways)
# Message shapes, UK clock, the 4-hour catch-up, retries, the summary carrying held events
npx vitest run tests/utils/reminders.test.js            # expect: 24 passed
# The every-minute tick: overlap guard, one failing half doesn't stop the other, quiet ticks log at debug,
# the zone asked once per tick and passed to every sender (#731)
npx vitest run tests/utils/remindersJob.test.js         # expect: 12 passed
# Routines queue a "routine-task" event per task they make; a failed queue never fails the run
npx vitest run tests/utils/routinesJob.test.js          # expect: 15 passed
# The deploy push: title per verdict, counts only (no problem lines, test names or secrets), every reason
npx vitest run tests/utils/deployReportPush.test.js     # expect: 17 passed
# send-deploy-push.js as a real process: one status line, exit 0 on every path
npx vitest run tests/scripts/send-deploy-push.test.js   # expect: 4 passed
# Real PostgreSQL: notification_sends claimed exactly once (two ticks, a crash-left claim, 3 attempts),
# catch-up windows, the summary and its events, routine copies, the deploy push's settings read
npx vitest run --config vitest.db.config.js tests/db/reminders.db.test.js   # expect: 34 passed
# Reminder text on task and routine rows (Workspace workflow)
node --test scripts/tests/test-workspace-format.mjs
```

`tests/db/push.db.test.js`, `tasks.db`, `routines.db` and `schema.db` cover the new settings keys, `reminder_time` and migration 010 (applied twice). Admin E2E I18 (below) covers the editors and the switches.

### Trip tests (#731)

Trips are admin only, so every check is about the owner's data staying private (never public, in search, in the service worker cache, in a log line or in a push beyond title, local time and place name) and about times staying right across zones. **No test sends a real push.**

```bash
# Inside the backend container, with DEPLOY_ENV=dev as on the dev server
# Trip and booking bodies: types, local times, IANA zones, places, per-type details, unknown keys refused
npx vitest run tests/utils/tripSchemas.test.js          # expect: 76 passed
# Segment helpers (#768): the nights a stay covers, a booking's day number, segment titles for pushes
npx vitest run tests/utils/tripSegments.test.js         # expect: 11 passed
# Local wall-clock time plus zone: formatting, the zone label when it differs from the current zone, bad input
npx vitest run tests/utils/tripTime.test.js             # expect: 36 passed
# /api/trips (mocked DB): limiter before auth, 401 without a login, no-store reads, bad ids 400,
# audit rows with ids and the booking type only, accept rules (409 when confirmed or unfiled)
npx vitest run tests/routes/trips.test.js               # expect: 69 passed
# currentZone: never throws, Europe/London on a DB error or an unknown zone, logs a change once
npx vitest run tests/utils/tripZone.test.js             # expect: 6 passed
# Trip push messages: title, local time and place only (never reference, address or notes), tap URLs;
# a multi-segment title ('Flight to Lisbon · LIS → LGW'), date-only summary items, the tour-day item
npx vitest run tests/utils/tripReminders.test.js        # expect: 21 passed
# Real PostgreSQL: trips, cascade delete, drafts, accept, migrations 011, 013, 014; bookings with
# segments (#768): read back in position order with untimed sides at local 00:00, bookings in
# real-time order, the end check (a timed end by instant, a date-only end by local date, even across zones), the
# segment-list replace (reorder, update by id, delete, insert; a foreign id refused with nothing
# changed), Shift dates across DST and onto 29 February, matchTrip on the first segment's date;
# review flags per booking and per segment: stored only for email drafts (unknown reasons refused),
# a changed field or clear_flags clears its flags only, a detail flag the kind has no box for dropped;
# a guessed type's flag (#768) kept until the type changes or Looks right clears it
# Accept refused (409 "Set the missing dates first") while a start or end date is flagged date-missing (#768 I2)
# the list's type_counts and next_segment (#759): under way for 24 h or less first, then a timed start
# within 3 h, then by start (a 4-day span under way gives way to a flight in 1 h), with end_utc
npx vitest run --config vitest.db.config.js tests/db/trips.db.test.js            # expect: 58 passed
# Real PostgreSQL: which zone wins, over segments (started, ended, first segment, default; drafts
# never count); a date-only stay after a late landing, a date-only stay on an overnight flight's
# landing day (one change, at landing), a date-only end ended at its 00:00, a tour crossing a zone
# line at local midnight
npx vitest run --config vitest.db.config.js tests/db/tripZone.db.test.js         # expect: 19 passed
# Real PostgreSQL: per-segment booking and check-in reminders exactly once (claimed on the segment
# id), lead times, switches, a missed tick sends late but never after the start; date-only segments
# and a tour's stays never push, its timed joining meeting does; summary lines with date-only items
# and one tour-day item (changeover night, last day, the zone you're in), trip-upcoming once per local date
npx vitest run --config vitest.db.config.js tests/db/tripReminders.db.test.js    # expect: 48 passed
# Trip pages' text, local times and timeline grouping (Workspace workflow, Node 22 or later)
node --test scripts/tests/test-trips-format.mjs   # expect: pass 39, fail 0
# Trip pages' plan rules (#759): moments, the lead card's five rules and the 3-hour window, never Now
# for a stay or car hire, a phone in another zone, Later today and the rest (tour days as rows),
# countdowns ("in 7 days" a week less an hour ahead), check-in, gap and night rules, At a glance counts,
# the list's hero trip; a span under way over 24 h gives way to a timed moment within 3 h; leadShape
# (what the lead's layout depends on); the list's next segment never Now for a stay, and listNeedsRefresh
node --test scripts/tests/test-trips-plan.mjs     # expect: pass 50, fail 0
# Lead times shown in hours or days and saved in minutes (PWA workflow)
node --test scripts/tests/test-push-client.mjs    # expect: pass 8, fail 0
# Mail check (part B), no DB: the Trips folder under Inbox (a quote doubled), paging, the message
# shape; an @odata.nextLink off Graph (or a lookalike host) refused as bad-next-link and never
# fetched; paging stops at 40 pages with a warning; Graph 403 / a refused token → not-configured
# with one log line across runs and no second token request, but token-refused (failed, retried)
# once the token has worked (an ok run this boot, or the last recorded run); Graph 500 → failed and
# retried; the test mail source refused unless DEPLOY_ENV=dev (prod, unset, 'Dev', staging) and the
# process isn't prod, with nothing written, and a test-source run never records the last run;
# compose passes TRIPS_ALLOWED_SENDERS; Check now (clearNotConfigured) asks for a latched token
# once more and latches again if still refused; a run while one is going is busy; a filed email's
# push (#768: "Booking to check" or "N bookings to check", the first draft's title and day and trip,
# "Forwarded booking" when unreadable, none when nothing was saved) and its file line (counts only)
# #760: a rejected sender's attachments never listed; an accepted email's PDFs read and passed to the
# reader; no attachments → no fetch and no pdf line; a PDF that fails still leaves a draft; the pdf line's
# counts (ocr_pages=N for pages read by OCR), never a name or text; fakeMailSource serves PDFs as Graph would
# #772: the Settings page's saved model, window and timeout reach the model call (read once for the run),
# the debug line says settings=saved; nothing saved → the .env values, settings=env
npx vitest run tests/utils/tripMailJob.test.js          # expect: 54 passed
# Real PostgreSQL, the test mail source: imported once across runs; a second database imports it
# once too; a reset database re-reading 30 days doesn't duplicate; rejected senders logged, pushed
# without the sender and never re-checked, one push per run with the count, the masked sender cut
# to 120; a duplicate by reference and first-segment start date makes no draft, nor does a message whose log row was
# deleted while its draft is held (already-imported); an unreadable email is an `other` draft pushed
# as "Forwarded booking"; every booking in one email filed (#768): a hotel held and a new car → the car
# saved, booking_count 1; all duplicates → duplicate, no push; one refused and one saved → saved=1
# refused=1; all refused (or a duplicate and a refused one) → the plain draft, insert-refused; one
# push "2 bookings to check"; booking_count set again on a re-read; never filed on
# a sample trip; no subject, From or reference logged. Read again (#763): a requeued email makes a
# second draft beside the untouched first and updates its own row (no new row), even with the same
# reference; two runs at once import it once, and a row another run finished first rolls back; a
# requeued rejected email is sender-checked again (imported once allowed); other rows still skipped.
# Review flags saved with the draft: the model's zone, a dropped end, the unreadable draft's title
# and zone (also when the database refuses a booking); none from markup. The Outlook link
# (migration 015, #767): the column, saved on insert (rejected too), a non-Outlook link stored null
# with only a debug marker, never in a log line or push, and updated on a re-read. Links filled on
# rows already logged (round 5): a row without one filled from the listing, one with a link, a
# non-Outlook link and a requeued row left alone, one UPDATE per run, nothing imported, count-only log.
# Partly read emails (#768): an unknown type and a bare start still imported (type from the segment,
# a stand-in start date, type-guessed and date-missing stored); an email no reading can save keeps the
# model's provider and a notes line on the plain draft, flagged model-unchecked; a received-date stand-in
# left unfiled even with a trip covering that day, its push "…, date to set"
npx vitest run --config vitest.db.config.js tests/db/tripMail.db.test.js         # expect: 52 passed
# Forwarded emails routes (#763 pulled into #764), DB faked: login, Check now (counts, the real
# source, the latch cleared, 409 while running or busy, 429 on the 7th in a minute even for the
# admin JWT; round 6: Read again has its own trips-mail-reread limit, the 7th passes and the 61st
# is 429, and it never counts against Check now's), the log (shape, 30 days, newest first, 200, no-store, no title logged), Read again
# (400, 404, 409 old, 409 queued, requeued with booking_id cleared and audited by id, 202 while running);
# the log returns each row's web_link (never logged)
npx vitest run tests/routes/tripsMail.test.js           # expect: 18 passed
# The trips model settings (#772): tripsModelSettings (the .env values when nothing is saved, saved
# values win field by field, a bad saved value → .env with one warning, the patch checks and bounds,
# upsert and delete, the env overlay, a database error keeping .env, Ollama's /api/tags list);
# GET/PUT/DELETE /trips/mail/settings, DB and Ollama faked: 401 without a login, the trips limit,
# no-store, the state with sources, defaults, bounds and models, Ollama down → models null and still
# 200, a changed model must be listed (400) and is refused while Ollama is down (503) while the other
# fields save, invalid or unknown fields 400, null back to .env, Reset, audited trips.mail.settings
npx vitest run tests/utils/tripsModelSettings.test.js tests/routes/tripsMailSettings.test.js   # expect: 66 passed
# The same on real PostgreSQL: saved, read back, a null cleared; PUT then DELETE through the route,
# every trips_ollama_* key cleared and nothing else, both audited
npx vitest run --config vitest.db.config.js tests/db/tripsModelSettings.db.test.js   # expect: 2 passed
# The same routes on real PostgreSQL: the 30-day window, order and booking join; Read again keeps
# the old draft untouched; Check now runs the real check (not-configured here); web_link or null;
# booking_count (migration 016) or null for a row read before it
npx vitest run --config vitest.db.config.js tests/db/tripsMail.db.test.js        # expect: 7 passed
# Reading an email (#768: extractBookings, a list of bookings each with its segments): markup grouped
# by reservation number (a return under one number is one booking with two segments in time order; a
# hotel and a car under two are two bookings; mixed kinds under one number are type other; no number,
# its own booking), today's flat model reply as one booking with one segment, no assumed times (a date
# with no time stays date-only, a date-only end compares by date), flags split into booking and
# segment, every marker ending bookings=N segments=N; the model's list of bookings (a hotel and a car as two,
# half junk: a booking with no valid segment dropped, an end before its start dropped, segment_dropped=N; one
# booking object and the flat shape alike; a kindless segment takes the type, a tour keeps its own title; notes
# kept; 60 segments at most, segments_capped=N; 20 bookings at most, bookings_capped=N, model and markup;
# the email's printed reference only for a single booking; hostile keys dropped), every flag list passing the booking and
# segment flag schemas over the fixtures and canned replies; the model and its repair, the prompt, logs; flight airports from the
# table (an invented arrival zone like Asia/Abu_Dhabi replaced by Asia/Dubai so the arrival is kept,
# no zones but both codes, markup iataCode, an unknown code unchanged, a model code the email never
# prints removed, logs name legs, never codes; with the table missing, extraction as before);
# review flags for each reason, none for airport, city or markup values, each field and reason once,
# none for a field the form can't show (a details value that isn't an object), time-unknown on the
# plain draft; a model's 00:00 the email never prints read as a bare date (a price, an offset or a
# deadline like "until midnight" isn't a printed midnight; 24:00, 12am, 00h00 are). Round 3: human
# dates from the model read in code (dates=parsed, year=inferred, date-check), titles built from the
# fields (two booking.com stays both get the hotel; Activity · provider · name), and zone_miss reasons.
# PR #764 airport codes: "Smart" in the code fields with LHR → AUH printed, names only with (LHR)/(AUH),
# a code from the airport name, no guess for London, stoplist words, a return (legs_seen=2),
# code-mismatch, details.fare; logs carry sources only (codes=), never a code. Review probes end to end:
# ABU DHABI never overrules a printed AUH, code-from-city, a long fare cut to 60, the character budget
# set by TRIPS_OLLAMA_CTX (#760: a bigger window reads more; num_ctx sent on every request).
# Round 6: TRIPS_OLLAMA_THINK=on sends think: true and uses only the response (the reasoning never
# logged); TRIPS_OLLAMA_TIMEOUT_MS applied, out of range → 60000 with one warning per value; the debug
# line names model, think and timeout; the marker returned is the line logged; emailTextFor/scrubMarkers.
# No-thinking fallback: "does not support thinking" (any case) retried once with think: false and its
# answer used; remembered per model (a second email goes straight to false, one warning); other 400s
# and a failed retry not retried; no retry with think off; the error body never logged
# Time-only legs (#768): a four-leg return with bare clock times (flight-legs-timeonly.txt, made up) asks
# the model once more and uses its dates (an overnight next day; every date flagged date-check;
# dates_asked/filled/refused); the second prompt (fixed instructions, legs by number, codes and times, the
# email delimited and scrubbed); a date not printed refused; legs out of order or a 10-day arrival refuse
# every fill; a timeout, junk, bad shapes or a new booking in the answer ignored; extra keys never used;
# full dates make no second call. Review round: a guessed year refused; a filled start before a leg the first
# answer dated refused; an end-only answer unused; a train, a stay and a car hire asked about too; a wrong
# year from the model takes the printed year. Seen on dev: one booking per leg under one reference (case
# and spaces varying) merged into one in time order, flags aligned, bookings_merged=N, type other when the
# types differ; both ends given one place, or a place naming both cities, replaced by the table's airports
# (places=table); a routing word never a fare; a Proton-style header's date and time never the provider.
# Next round: legs listed out of time order and a same-reference return listed first both dated (dates
# asked before the merge, checked in time order); a leg overlapping a model-dated one refused; placeholder
# references (N/A, Confirmed, None, TBC, -) and unprinted ones never merge, a numeric one does; a guessed
# code or a city inside another word never brings the table's places; every leg in a flight's title.
# Partly read round: a leg whose date is refused, a timeout or junk answer, and a start that can't be
# read keep their segments with stand-in dates (dates_standin=N); a breach refuses only its leg
# (legs_breach=N); an unknown type is repaired to other. PDF travel blocks (#760): the model's two
# questions get a PDF's travel blocks, the printed-date check still sees a date only in a dropped block;
# the marker's focus=K/N (focus=off with { focus: false }, which gives the whole PDF); a flight block past
# the budget in the full text still has its printed date and codes checked (the checks read every PDF whole).
# PDF text (#760): given to the model under its attachment header, marker look-alikes scrubbed; the pdf counts
# (pdfs= pdf_chars= cut_chars= ctx=) on every method's marker, none without PDFs; a small window cuts the PDF
# and counts it; fixed layouts read the body only (an Aurigny-looking PDF is not the Aurigny template); a
# made-up two-leg e-ticket dated from its PDF, the same dates refused without it; the header's "PDF" never an
# airport code; a PDF with no travel block goes in whole
# Focused passes (#776, utils/tripMailPasses.js, model injected): no booking from the single question (or a
# model error) runs the tour reader on 2+ Day blocks, the flights pass on a flight signal and the items pass
# on a stay/car/activity signal (not after a tour), in that order, method=passes with the marker's
# passes=… days=N days_read=N; an email that reads calls the model exactly as before; gap filling: a short or
# stand-in-dated tour re-read, a flight leg with a stand-in date, no departure time or no code and a fallback
# zone filled (filled=N) and nothing read replaced; the first pass call that throws stops the rest; several
# bookings keep no shared reference; day questions at num_ctx 4096, at most 20, none after 600 s; a pass
# model error keeps the plain draft; passes: false is PR 1's reader; no log line holds a made-up value; a
# flights answer with no legs on a column e-ticket read from its flight blocks (flight_blocks=1, source=blocks,
# no extra model call), also for a leg to fill, after a flights model error and with the passes stopped
# (outcome=stopped, no question); a model leg: no block reader; pass bookings with no tour on a tour-style
# body get today's tour fallback beside them (tour_fallback=1, no shared reference), a read tour none; a
# column e-ticket between cities with several airports: each end's code from the airport name in its column,
# its city and zone, no zone-fallback, never a strong code printed elsewhere (flight blocks — … codes=2 cities=2);
# no name: no code, the city kept; the city's only airport and a short name flagged code-from-city
# #772: the debug line ends ctx=N settings=env|saved; the Settings page's values laid over env reach the call
npx vitest run tests/utils/tripMailExtract.test.js      # expect: 395 passed
# PDF lines (#760): pdfjs text items grouped into lines (one baseline, left to right, top to bottom),
# table columns kept apart by a gap, spaces trimmed from an item kept; headings by size (1.25× the page's
# body) or a short all-bold line; empty items ignored; pagesToText joins pages, cuts, skips empty pages;
# createPageCap (the cut in the reader child) keeps a prefix of the text within the cap, cuts the last
# line, lists every page read and counts all the text; MIN_TEXT_CHARS is 20
npx vitest run tests/utils/tripMailPdfLines.test.js     # expect: 15 passed
# The reader's text (#760): the budget from TRIPS_OLLAMA_CTX (window less the instructions, rounded up,
# and the reply reserve, never below 0); the body up to the budget with no PDFs; each PDF under its
# === Attachment N (PDF, P pages) === header; over budget the body capped at a quarter, room a small PDF
# leaves going back to it, PDFs sharing the rest in order (a PDF cut whole counted); marker look-alikes
# scrubbed; readerBody and withoutHeaders
npx vitest run tests/utils/tripMailText.test.js         # expect: 14 passed
# PDF travel blocks (#760): blocks cut at page breaks and headings (a heading right after a heading
# stays in its block; a tour's Day N headings each start one), each signal kind on one line and its near
# misses (Page 1, 10.15%, A320), an e-ticket keeps only its flight block (and a reference block), prose whole;
# a tour's Day N blocks (2 or more, heading-marked) all kept, plain days too; a lone Day 1 heading not;
# a Day N heading always starts a block, even under a title heading; a heading under Day N stays in it;
# isDayBlock (#776, the tour reader's chunks)
npx vitest run tests/utils/tripMailPdfFocus.test.js     # expect: 17 passed
# The flights pass (#776): the question (the email text within the budget, six fields per leg); each value
# checked alone: a flight number of the right shape and printed, times by parseClockTime, a date the text
# prints (the year from the text, else the received date), three capitals as codes; an arrival before the
# departure the next day, unless a later arrival_date the text prints is given; a leg with no usable date or
# time dropped; junk and non-JSON answers
npx vitest run tests/utils/tripMailPassFlights.test.js  # expect: 29 passed
# Flight blocks read in code (#776): a made-up column e-ticket gives its leg (number, places, date, times),
# through flightsValue; a printed arrival date honoured; two blocks (or two routes in one block) two legs in
# order; no flight number, not exactly two times, no printed date, a dash or two routes per number: no leg;
# codes only printed next to the place; a number not printed whole dropped by flightsValue; the same leg once;
# never a flight: a transfer voucher, car-hire vouchers, a train ticket, a hotel block, a tour day, an arrow with
# flight only in prose, times with words on their line, a connection, transfers and car hire under a Flight
# column or label, an airport-to-hotel route, an 'Airport transfer' title, ends with no airport, a bag-drop,
# lounge or check-in table, times far from the number; still legs: a bag drop-off line, a boarding pass, a
# three-flight summary, a city with several airports with its airport's name below, a Return flight heading;
# each end's airport: a printed code, else a name in its column (terminals left out), else the city's only
# airport, else none (a city with several and no name keeps only its city); from_city / to_city; flightsValue
# reads those fields for block legs only; labelled Departure/Arrival rows by label, swapped columns and a
# one-airport row by each name's own city, a name of neither city ignored, never one airport for both made-up
# ends; where each code came from (city, alias)
npx vitest run tests/utils/tripMailFlightBlocks.test.js # expect: 52 passed
# The items pass (#776): stay, car and activity only; a printed start date needed, an unprinted end left
# out; name and town kept only when printed; a stay's end not after its start dropped, never swapped;
# an activity's end time on its start date; one booking per item in the single question's shape
npx vitest run tests/utils/tripMailPassItems.test.js    # expect: 25 passed
# Filling a read flight booking (#776): the legs keep the order read (a made-up same-day itinerary with
# stand-in legs scores the same single and multipass); only a leg whose date was filled moves into place;
# a block leg fills an empty code (named, not printed as a code), its zone and city, the zone-fallback dropped;
# a zone read from the email (offset) kept; a city or short-name code flagged code-from-city
npx vitest run tests/utils/tripMailPasses.test.js       # expect: 7 passed
# The tour reader (#776): Day chunks from PDFs (headings or OCR'd DAY N lines), else the body, in reading
# order; each day's answer checked against its chunk (town and lodging printed, 4 lines of 300 characters,
# travel with both places printed); assembly: a stay per run of nights in one town, date-only travel
# segments, day lines, dates from the printed range (none: the received date, date-missing; a mismatch of
# more than a day: date-check), zones from town, else country, else fallback, flagged
npx vitest run tests/utils/tripMailTour.test.js         # expect: 19 passed
# OCR for scanned PDFs (#760 addendum): Tesseract TSV word rows (level 5, conf ≥ 0) become text items
# that linesFromItems rebuilds into lines, the bigger word a heading; other rows and bad output dropped
# ocrPages: a page whose render fails left empty and OCR going on, out of memory thrown on (memory),
# a missing tool stopping it, the page cap; isOutOfMemory on the failed-allocation messages
npx vitest run tests/utils/tripMailOcr.test.js          # expect: 8 passed
# The sandboxed PDF reader (#760), made-up PDFs from tests/helpers/makePdf.js through the real child
# process: a two-page e-ticket table into pages and lines, a Day heading, the page and character caps
# (cut in the child: a flight block after 30 pages of small print is in neither pdfText nor focusPdf,
# cut > 0; a child reply over the cap refused as broken),
# encrypted, not a PDF and truncated refused, a scan with no text, a JavaScript action read as text only,
# the caller's bytes intact, the pdfjs options exactly the safe set; stub children for a hang (killed at
# the time cap), unbounded native memory, a bare std::bad_alloc and a V8 heap overrun (memory), a silent
# abort (broken, its exit code and signal logged, never its stderr); a flate bomb stopped at the data limit outside this process; non-bytes refused without a
# child; PDF text never logged, no worker warning after a good read; readPdfs counting failures.
# OCR part (made-up scans from makePdf({ imageText })): a scan read through a
# stub Tesseract (ocr: true, ocrPages), never OCR for a PDF with text, nothing found → no-text, no
# command → ocr-missing, a huge OCR output cut at the character cap in the child, OCR past ocrTimeoutMs → timeout with the stub Tesseract killed too, a page past its own cap
# left empty, the OCR cap replacing the parse cap, 20 of 25 pages, readPdfs summing ocrPages. The real
# Tesseract tests (Day 1 and a made-up town read back) run only where `tesseract --version` works (the
# backend image after the rebuild) and are skipped elsewhere: 2 skipped then
npx vitest run tests/utils/tripMailPdf.test.js          # expect: 35 passed (or 33 passed, 2 skipped where Tesseract is absent)
# Partly read bookings (#768, owner: one wrong thing never sinks the email): a segment whose start date
# can't be read kept when it has something real, its start the previous segment's end, else the next
# one's start, else the received date (London), never after its own end, date-only on both sides,
# flagged date-missing, kept beside its neighbour in time order; nothing real → dropped as before; a
# leg overlapping another refused alone; an unknown or missing booking type repaired from the segments'
# kinds (flagged type-guessed, type_repaired=N), capitals no repair; a plain draft keeping the model's
# valid type, provider, printed reference and lines of flight numbers and printed codes (flagged
# model-unchecked, kept=… kept_lines=N), never a value that failed a check; logs counts only.
# Review fixes: a stand-in from the segment's own end (a flight that day, a stay the night before or the
# landing day), a received-date one leaves the booking unfiled, dropped clocks in the notes; a guessed
# type of other plus a stand-in is the plain draft (a newsletter); HOTEL, FLIGHT… and references inside a
# longer number or only in small letters never merge; salvaged references checked, provider whitespace.
# Spaced capitals phrases (BOOKING CONFIRMATION, YOUR ITINERARY, E TICKET RECEIPT) never merge or are
# salvaged, while "QZX 4TP" still is; a saved booking's provider collapsed, in its title too
npx vitest run tests/utils/tripMailExtractPartial.test.js   # expect: 36 passed
# The second question and its checks (utils/tripMailLegDates.js): every kind with a bare time is a leg,
# named by kind, index, table-known codes or cities and times (no other text); exact printed dates (a
# guessed year refused); end-only fills dropped; order with the first answer's dates; connections; a
# journey's 2-day span; a stay's or car's end on or after its start; junk answers; the year always the
# printed date's (a wrong model year corrected; a month and day printed in two years, or none, refused; a
# model 2027-02-29 finds a printed 2028-02-29); legs checked in time order, not listed order; each leg
# judged on its own (#768): a connection refuses the later leg (the earlier when only it was filled), a
# span its own leg, the other fills kept (breached, breaches)
npx vitest run tests/utils/tripMailLegDates.test.js     # expect: 17 passed
# The redaction for the dev mail viewer (round 6): emails in every form, phones (+, leading 0,
# brackets, layouts), cards, IBANs and URL queries masked; times, dates, flight numbers, prices,
# postcodes, references, an 8-digit confirmation and masked cards kept; a long mixed email.
# Review fixes: %40, &#64;, full-width @ (also in URL paths), "at ... dot" words, schemeless URLs,
# 00-led and (212)-style numbers masked; a dotted Booking.com number, Luhn-failing e-tickets kept;
# lower-case IBANs; 100k-character hostile runs and a 350k mixed text each under 1 s.
# "sam.sample at example.com" (the @ as a word) masked; "meet at gate 5", "arrive at 10.30",
# "at Booking.com", "stay at Hotel.com", "check in at T2." and a plain "sam at example.com" kept
npx vitest run tests/utils/redactText.test.js           # expect: 129 passed
# fetchMessage (round 6): one GET of /me/messages filtered by internetMessageId (quotes doubled),
# the job's fields, Mail.Read; not found, Graph and token refusals as MailCheckError.
# PDF attachments (#760): inline PDFs, attached messages and other types skipped, a .pdf name kept
# whatever its type, over 10 MB skipped, the first three kept; %PDF- needed; no request without
# attachments; downloads with the token from Graph URLs only, a stream past the cap aborted; Graph
# refusals as MailCheckError; graphMailSource.pdfAttachments is fetchPdfAttachments
npx vitest run tests/utils/tripMailGraph.test.js        # expect: 16 passed
# The dev-only viewer, scripts/trip-mail-view.js (round 6), with Graph, DB, extractor and model
# injected: refused (exit 2) outside dev, before any read; prints redacted, with the cut line and the
# text past it; --extract prints reasoning, raw reply, airport candidates, each booking (with its
# segments) and its flags, and the marker; the real extractBookings end to end; nothing logged; no fs, logger or push import. Review fixes:
# refused for DB_NAME=portfolio_prod or NODE_ENV=production (env or process) even with DEPLOY_ENV=dev;
# any unexpected error prints only its name and code (never message or stack) and exits 1
# #768: a time-only reply prints both model answers, the second as the leg dates question
# #760 --pdf: pages, headings, [kept] after a travel block's first line and focus=K/N; Model text counts
# are the focused text's; a focused PDF cut by the budget says so in a counts line, never a cut line inside it;
# a PDF read by OCR has (scanned, OCR) in its attachment header
# #772: the Settings page's saved model settings reach extract and the model, named in the header (settings=saved)
npx vitest run tests/scripts/trip-mail-view.test.js     # expect: 36 passed
# The benchmark (#760): matching (reference, then first date + type; segments by kind + date, then
# order), per-field right/wrong/missing/extra (HH:MM:SS = HH:MM, absent on both not counted) and the
# exact output lines; the script with DB, Graph, PDFs, extractor and Ollama injected: refused off dev
# before any read, counts-only output with no made-up value leaking, --no-pdf, --no-focus, --ctx per window, GPU state;
# an attachments failure scores the email on its body with pdf_fail=1, the error's text never printed;
# --reader single|multipass (#776; default multipass, single passes passes: false, anything else a usage error)
# #772: the Settings page's saved model settings reach the reader; --ctx still wins for the window
npx vitest run tests/utils/tripMailBench.test.js tests/scripts/trip-mail-bench.test.js   # expect: 44 passed
# The answer key on real PostgreSQL: confirmed email bookings with segments; drafts and manual ones never
npx vitest run --config vitest.db.config.js tests/db/tripMailBench.db.test.js          # expect: 2 passed
# Airport codes read from the email in code (PR #764): pairs (arrows, dashes, "to", "/", times beside
# them), brackets, terminals, same-line labels; stoplist words only in brackets, passenger types and
# currencies never; the first pair of a return or connection, legs_seen; no code from a bare word.
# Review probes: upper-case cities after an arrow (ABU DHABI), SURNAME/GIVEN names, "to"/"from" in
# prose, To: JOE BLOGGS, clock and currency words, Kos (KGS); 200,000-character inputs under 0.4 s.
# Round 5: a clock word after a time ("18:40 IST", "6:00 pm EST") is never a code; Istanbul (IST) is
npx vitest run tests/utils/tripMailAirports.test.js     # expect: 102 passed
# Human-style dates: each style, 2- and 4-digit years, 12 am/pm, day-first numeric dates, the year
# from the received date across a year end (this year or next only; 29 Feb), never moved: a weekday
# mismatch, an inferred date 330+ days out or a printed date before receipt sets dateCheck; nonsense refused
# #768: printedDates (every full date printed, worded with its year inferred, ISO or numeric with a year; a
# bare d/m never; never times, durations or aircraft; 100,000 characters under 1 s) and parseClockTime
npx vitest run tests/utils/tripMailDates.test.js        # expect: 53 passed
# Titles from the fields for each type, their fallbacks, the room type never a stay's title, a booking
# site (OTA_PROVIDERS) never a title or part of one, provider prefixes stripped from activity names
# #768: a multi-leg flight lists every leg "/"-delimited (codes, else cities; one leg unchanged; cut at
# 200 characters on a leg boundary with …)
npx vitest run tests/utils/tripMailTitle.test.js        # expect: 51 passed
# The Outlook link allow-list: the four hosts kept; http, other hosts, look-alikes, user, port, too long dropped
npx vitest run tests/utils/tripMailLink.test.js         # expect: 17 passed
# The model smoke check's pass/miss logic, lines and exit codes, with an injected extractor (no model);
# #776: each email's limit is its worst-case model calls × the model timeout + 45 s (flight, hotel,
# e-ticket-pdf and guesthouse 4 calls, tour-pdf 7; the calls worked out from the emails' signals), and the
# first line says the model timeout (timeout_ms=); the tour-pdf case (4 OCR-style DAY N days in a PDF, a
# printed range, one boat) judged on its stay count and first town; the guesthouse case (a stay in prose);
# method=passes counts as read, the tour fallback and plain draft as a miss on method;
# a model that can't think still passes, with a "model can't think, retried without" note.
# #760: the e-ticket-pdf case (body "Your e-ticket is attached."), its made-up PDF read by the real
# reader into a kept travel block with the rules pages left out, its read PDFs passed to the extractor,
# a PDF that doesn't read a miss on pdf with no model call, the flight number compared without spaces
# #772: --timeout-ms prints only timeout_ms=N settings=saved|env (the saved one, else .env, .env when the
# database can't be read); a run uses the saved model, think and timeout (first line settings=saved), its env
# reaching the reader and the probe
npx vitest run tests/scripts/trip-model-smoke.test.js   # expect: 34 passed
# Round 7 (deterministic reading): the Aurigny template (one-way, a return as one booking with a
# segment per leg, terminal letter after the origin only, next-day arrival, Paris CDG, 2-digit years,
# impossible dates, an unknown name or missing time line or one bad leg falling back to the model with
# template=aurigny-miss); the Booking.com stay template (windows first/last, 12-hour times, no window
# → a date-only check-in, no time assumed, the printed [+HH] offset flagged zone-offset, the model filling the rest and never
# overriding, a failed model kept, Booking.com named only when the email does); the tour fallback
# (a tour booking with one date-only stay; three date-range styles, Destination city/country/none); flight numbers from the email (missing,
# digits only, SMART to the fare), fare clean-up, the provider from the forwarded From line, references
# from the email (also on method=none drafts); short airport names (code-from-city, codes=name);
# alpha-3 countries, Guernsey as a city, Luang Prabang; the model asked once; logs carry markers only
npx vitest run tests/utils/tripMailExtractRound7.test.js   # expect: 70 passed
# The in-code field readers: forwarded sender (From line, Proton's "wrote:"), references (never a PIN,
# receipt or card), airline names to codes, flight-number shape, printed flight numbers, fare clean-up;
# hostile 20,000-repeat inputs under 0.5 s. Batch review: header words (BOOKING INFORMATION,
# RESERVATION POLICY…) and phones never references; postcodes (LS19 7TU, BA1 1AA), times and
# prices never flight numbers; an unknown airline's code two letters, spaced only after its name;
# the innermost forwarded From; senderAsProvider (brands yes, a person's two-word name no). #768: a
# Proton-style "On <day>, dd/mm/yy at hh:mm <name>" loses its date and time (none when digits or nothing
# remain, or a date has no time); real names kept (3 Marriott Hotels, 10.30 Travel, 12 Mayfair Tours);
# routing words however written (Non‑stop, Nonstop flight, 7h 05m Non-stop, via AUH, via LHR and AUH; "via DXB and ECO class" keeps "ECO class") never a fare
npx vitest run tests/utils/tripMailFields.test.js         # expect: 163 passed
# The layout readers' edge cases: an Aurigny leg without a fare line, the same place twice, hour 24;
# a part-hour printed offset; six tour date-range styles (also across a year end); hostile input fast.
# Batch review: a leg-like line that isn't a leg, or a header without route and times, is a miss
# (never skipped); a leg over 6 hours (swapped times) is a miss; a labelled Dates/Travel dates/
# Departure line wins over a range elsewhere; 28 Dec - 3 Jan 2028 starts in 2027;
# tourRange (#776): a printed range with no trip name dates the tour reader's days
npx vitest run tests/utils/tripMailTemplates.test.js      # expect: 31 passed
# Codes in columns ('LHR AUH' alone on a line; time line then code line, twice, per block), a bracket
# straight after a word, and round 7's currencies (LAK, KHR, MMK…) never codes. Batch review: a
# codes line pairs only beside a times or codes line (HOT TUB, SPA BAR banners don't), ranked
# below an arrow or bracket pair
npx vitest run tests/utils/tripMailAirportsRound7.test.js # expect: 28 passed
# ISO alpha-3 countries (upper case only), Guernsey/Jersey/Isle of Man as cities, Luang Prabang's
# spellings, short airport names (Heathrow, Changi…) and the ones an email prints (only followed by
# Airport or a code bracket, never in prose); the islands given with GB
npx vitest run tests/utils/airportsRound7.test.js         # expect: 51 passed
# The airport table: AUH/DXB Asia/Dubai, LHR, JFK, NRT, SIN; bad codes null; every entry's zone valid;
# a missing or broken file gives an empty table with one warning; airport names and cities to codes
# (exact names only, never a guess between a city's airports)
npx vitest run tests/utils/airports.test.js             # expect: 166 passed
```

`tests/routes/push.test.js`, `tests/db/push.db.test.js` cover the nine trip settings (defaults on prod and dev, ranges, refusals); `tests/utils/reminders.test.js`, `remindersJob.test.js` and `tests/db/reminders.db.test.js` cover the morning summary and task reminders following the current zone, and the summary carrying the trip lines (a trip failure never costs the task summary); `tests/db/schema.db.test.js` covers migrations 011, 013, 014 and 015, and `tests/db/trips.db.test.js` migration 013 on a database at 012 (the unique dropped by name, the index, `requeued` allowed, then `schema.sql` re-applied) and migration 014 on a database at 013 (`review_flags` added, rows kept, `schema.sql` re-applied). `tests/middleware/validate.test.js` covers `BookingReviewFlagsSchema` and `SegmentReviewFlagsSchema` (each over its own fields, known reasons only, 64-character fields, at most 40, deduplicated), `flagFitsKind` and `clear_flags` (one to 40 items: a booking field, `<segment id>:<segment field>` or `*`); `tests/utils/tripSchemas.test.js` covers the segment request schemas (#768: 1–60 segments, date-only and `HH:MM` times, the end rules, per-kind details with `segments.<i>.details.<key>` paths, places with city and country, day lines, unique segment ids, Shift dates' −366…366). Admin E2E I20 (below) drives the Trips pages and the trip settings in a browser (**I20 (q)**, #759: the phone lead card with Copy, its refused-clipboard fallback (announced through a polite status) and Directions, Show map, the gaps, At a glance, a transport booking's coach and seat, the list's cards), and the admin CSP E2E's Interaction 4 checks the Trips pages and the trip map's tiles, at the default width and at 390 px after **Show map**. For the mail check (part B), `tests/utils/dataRetention.test.js` and `tests/db/dataRetention.db.test.js` cover the 90-day `trip_mail_log` clean-up, `tests/utils/jobStatus.test.js` the Stats **Trips mail** row (ok, failed, token-refused, stale after 20 minutes, off when not configured), the `tripMailSender` and `tripMailExtract` tests the sender check and the reading of an email, and admin E2E **I20 (b)** saves a two-segment flight's airport codes upper-case with no lookup of their own and its **Fare** in `details.fare`, **I20 (d)**, **(m)** and **(n)** edit segments (a 400 on its card; add, move, delete), shift a booking's dates and show a tour's day lines (#768), **I20 (j)** shifts and accepts a two-segment emailed draft on dev, **I20 (o)** reads a booking that is only in a PDF attachment (#760), **I20 (p)** reads a made-up tour itinerary PDF a day at a time (#776: four day questions, each at `num_ctx` 4096, give one tour draft with its three stays), **I20 (k)** opens an unfiled one with **Check**, sees its review flag and clears it with **Looks right** (Cancel then shows no badge on the drafts list), and saves a fix, and **I20 (l)** uses **Forwarded emails**: the (j) row's **Open email ↗** (its Outlook link, new tab, `noopener noreferrer`), the (k) row with a non-Outlook link listed with none, Read again and Check now (each showing "Checking… this can take a few minutes for PDFs and tours" while it waits, #776). Admin E2E **I21** (#772) opens **Settings → Trips email reading**: the card shows the settings in force (the timeout in seconds) with each field's source, a changed timeout sends only `{ timeout_ms }` and reads "Saved here", and **Reset to .env defaults** puts every field back to "From .env". The owner's saved settings are never touched: the save, a reload that keeps it, and the reset are real (mode `live`) only when the site reports `env` exactly `dev` and nothing is saved before the step; otherwise (something saved, prod, an unknown env) the card's PUT and DELETE are answered in the page (mode `in-page`), nothing is written and the reload is left out. Each I21 line names the mode that ran.

**Trips model smoke check (#731).** `backend/scripts/tests/trip-model-smoke.js` asks the real local model (the settings in force: Settings → Trips email reading, else `TRIPS_OLLAMA_MODEL`, else `OLLAMA_MODEL`, #772) to read five made-up emails through the real `extractBookings` (with its focused passes, #776), judging the first booking's first segment: a flight with printed airport codes, terminal and seat (type, reference, start date, both codes), a hotel with dates only (type, reference, date-only check-in and check-out: no time assumed, #768), and `e-ticket-pdf` (#760), whose body only says the e-ticket is attached: its PDF (built with `tests/helpers/makePdf.js`: a route heading, times, a ZZ flight number, dates, invented cities and airports, then two pages of rules) is read by the real sandboxed reader first, so the model is given its travel blocks (flight number and start date; `missing=pdf` when the PDF doesn't read), `tour-pdf` (#776: 4 invented days in a made-up PDF, in an OCR-style plain `DAY N` layout, with a printed date range and one boat; type, stay count and first town), and `guesthouse` (#776: a stay written in prose, no fixed layout). Each email is allowed its worst-case model calls × the model timeout (`TRIPS_OLLAMA_TIMEOUT_MS`) + 45 s: 285 s by default for the 4-call cases, 465 s for the 7-call tour; its first line says the model, think and the model timeout (`timeout_ms=`). It prints one line per email with field names only (`[trip-model-smoke] flight ok ms=9357`, `hotel miss ms=7143 missing=end`) and `status=ok|miss|unavailable`; exit 0 all pass, 1 a miss, 2 Ollama unreachable or the model not pulled. It is the only test that proves the model still reads email: the Vitest suites and the admin E2E use canned model replies. Dev deploys run it after their tests, warning only (`[deploy:trip-model-smoke]`; RUNBOOK §16 says what a warning means). By hand, inside the backend container on the server:

```bash
# Expect five "ok" lines and status=ok passed=5 total=5
docker compose exec backend node scripts/tests/trip-model-smoke.js
```

**Trip mail reader benchmark (#760).** `backend/scripts/trip-mail-bench.js` scores the real reader (real Ollama, real PDF reader) against the bookings the owner accepted from emails, re-reading each email through Graph. It is a measuring tool, not a pass/fail test, and runs by hand on **dev** only (refused elsewhere); it prints counts only. Use it before and after a change to the reader, a prompt, the model or the window (Settings → Trips email reading, #772: it reads with the settings in force), and compare the `overall` line (RUNBOOK §16 explains every line):

```bash
# One run at the current window; --ctx compares windows, --no-pdf reads bodies only, --no-focus gives the model each PDF whole
cd ~/MyPortfolioSite-dev && docker compose exec backend node scripts/trip-mail-bench.js --ctx 4096,8192,16384
# PR 1's reader without the focused passes (#776), to compare with the default --reader multipass
cd ~/MyPortfolioSite-dev && docker compose exec backend node scripts/trip-mail-bench.js --reader single
# One email in detail (N = its number in the run): field NAMES right/wrong/missing/extra per booking and segment pair, positions, flags, the marker's counts
cd ~/MyPortfolioSite-dev && docker compose exec backend node scripts/trip-mail-bench.js --detail 2
```

`--detail N` adds, after email N's line, `detail marker …` (the marker's count tokens only: `method`, `passes`, `filled`, `flight_blocks`, `dates_*`, `bookings`, `segments`), then one `detail booking p=1 k=1 right=… wrong=… missing=… extra=…` line per booking pair and one `detail booking p=1 k=1 segment p=2 k=1 right=… wrong=… missing=… extra=… flags=field:reason,…` line per segment pair (p = position in the reading, k = in the accepted booking, 1-based; `-` unmatched). Field names, positions, flag reasons and counts only, never a value, so it may be run like the rest of the benchmark. Use it to see which fields of one email a change broke, and whether legs were paired out of order (p ≠ k).

Its logic is unit-tested (`tests/utils/tripMailBench.test.js`, `tests/scripts/trip-mail-bench.test.js`, `tests/db/tripMailBench.db.test.js` above).

`scripts/tests/Test-PR759-trips-pages.ps1` (#759) checks the refreshed Trips pages' data from Windows with `curl.exe`: `GET /api/trips` and a booking `PATCH` are 401 without a login; with `-Token`, `GET /api/trips` is 200 and every trip has `type_counts` with the seven booking types and a `next_segment` key, and no trip in the list carries a `reference`, `notes` or an address (the drafts beside them still carry their reference, for Check); then a throwaway trip **E2E trip smoke 759** (2099) gets a transport booking with seat 12A and coach 7, a `PATCH` of its segment to 14B and 9 reads back the same from `GET /api/trips/:id`, the list counts it as one transport booking with that segment as its `next_segment`, and the trip is deleted (the admin E2E's `E2E trip …` clean-up catches it if the run dies). Without a login `/admin/trips.html` and `/admin/trip.html` are 200 with the CSP header and their entry scripts, and `plan.js`, `next-card.js` and `glance.js` are 200. It prints codes, counts and its own made-up values only. Expect `Passed: 7  Failed: 0` without `-Token`, `Passed: 18  Failed: 0` with it.

`scripts/tests/Test-PR780.ps1` (#776 PR 2) checks the trips mail routes from Windows with `curl.exe` after the focused passes landed: `GET`, `PUT` and `DELETE /api/trips/mail/settings` and `POST /api/trips/mail/check-now` are 401 without a login; with `-Token`, `GET /api/trips/mail/settings` is 200, `no-store`, with `model`, `think`, `timeout_ms` and `ctx` and each one's `source` (`saved` or `env`), a `PUT` with `timeout_ms` 5000 or `ctx` 1000 is 400, and `GET /api/trips/mail/log` is 200 through nginx's trips mail block (the 900 s wait itself is checked on the server with the PR's test plan command). Without a login it also checks the Trips page loads `format.js` (via `admin-trips-page.js` and `mail-log.js`) with the new waiting text, and `/admin/settings.html` carries `trips-model-card` and `/resources/js/admin/trips-model-settings.js` is 200. It never changes the saved settings (no valid `PUT`, no `DELETE`) and does not run Check now; it prints codes and counts only. Expect `Passed: 10  Failed: 0` without `-Token`, `Passed: 17  Failed: 0` with it.

`scripts/tests/Test-PR777.ps1` (#760 PR 1) checks the mail check from Windows with `curl.exe` after the PDF reader landed: `POST /api/trips/mail/check-now` and `GET /api/trips/mail/log` are 401 without a login; with `-Token`, Check now runs the real check (200 with its counts, or 409 when a run is going; a 504 means nginx gave up while a scan was read, #769; since #776 nginx waits 900 s on these routes) and the log is 200 with every row carrying an outcome. The PDF reader, OCR and the window setting are checked on the server (the PR's test plan). It prints codes and counts only, never titles or senders. Expect `Passed: 2  Failed: 0` without `-Token`, `Passed: 4  Failed: 0` with it.

`scripts/tests/Test-PR764.ps1` (#731 part B) checks the mail check from Windows with `curl.exe`, read-only: `/api/stats/jobs` is 401 without a login; with `-Token`, the **Trips mail** row is present with a known state (`ok`, `fail`, `unknown` or `off`) and, once it has run, a last run under 20 minutes old (or Off with `mail-not-configured`), `/api/trips` is still `no-store` with its `drafts` list, every booking read (the drafts, else the first trip's bookings) carries `review_flags` as a list (counted; `[SKIP]` with no bookings), and `GET /api/push/settings` has `tripMail` as a boolean. For Forwarded emails (#763 pulled into #764): `POST /api/trips/mail/check-now` and `GET /api/trips/mail/log` are 401 without a login, and with `-Token` the log is 200, `no-store`, with a `log` list (counted by outcome). Check now and Read again run the real check, so they are tried on the Trips page, not by the script. It prints counts and states only, never titles or senders. Expect `Passed: 3  Failed: 0` without `-Token`, `Passed: 11  Failed: 0` with it (10 when there are no bookings to read).

`scripts/tests/Test-PR756.ps1` (#731 part A) checks the deployed site from Windows with `curl.exe`, read-only: GETs plus one unauthenticated POST that must be 401; no data is changed (nothing is created, changed or pushed): `/api/trips` (list, one trip, a write) is 401 without a login, and `/admin/trips.html` and `/admin/trip.html` are 200 with the CSP header; with `-Token`, `GET /api/trips` is 200 with `Cache-Control: no-store` and `trips` and `drafts` lists, a bad id is 400, and `GET /api/push/settings` has the five trip switches as booleans and the four lead times in range. It prints counts only, never trip names. Expect `Passed: 7  Failed: 0` without `-Token`, `Passed: 20  Failed: 0` with it.

### Workspace tests (#548, #550, #551, #552)

The main backend tests fake the database, so they can't check ordering, dates or transactions. Two extra suites run on GitHub for every PR that touches the backend or the Workspace pages (`.github/workflows/workspace.yml`):

```bash
# Tables and API on a throwaway PostgreSQL. Needs its server programs, and `npm ci` in backend/.
# Never uses a real site database.
bash scripts/tests/test-workspace-db.sh            # expect: 26 test files passed, 0 failed (every file in backend/tests/db, trips included)

# Text and grouping used by the Workspace pages. Needs Node 22 or later.
node --test scripts/tests/test-workspace-format.mjs   # expect: pass 14, fail 0

# Trip pages' text and timeline grouping (#731). Needs Node 22 or later.
node --test scripts/tests/test-trips-format.mjs       # expect: pass 39, fail 0

# Trip pages' plan rules: lead card, Later today and the rest, check-in, gaps, At a glance (#759).
# Needs Node 22 or later.
node --test scripts/tests/test-trips-plan.mjs         # expect: pass 50, fail 0

# Markdown rendering in Chromium (#707): needs `npx playwright install chromium` in
# backend/ and the repo served at NGINX_URL (the workflow uses python3 -m http.server).
cd backend && NGINX_URL=http://localhost:8080 npx playwright test tests/e2e/markdown-render.spec.js --project=chromium   # expect: 3 passed
```

**Markdown rendering (#707).** `backend/tests/e2e/markdown-render.spec.js` is a characterisation test for the vendored `marked`. It renders 32 fixed inputs (headings, nested, ordered and task lists, inline and fenced code, links and auto-links, `javascript:` links, images, tables, blockquotes, emphasis and strikethrough, line breaks, raw HTML with `<script>`, `onerror` and the tags the Notes page forbids, an empty note) through the Notes wrapper `resources/js/admin/workspace/markdown.js` and through the real `/blog/post/` page, then compares the sanitised HTML with `backend/tests/e2e/markdown-render.expected.json`, first recorded on marked 9.1.6. `/ai-blog/post/` is checked once with the every-construct input. The Notes page needs a login, so the spec serves a small check page at `/__markdown-check/` with the site's CSP (taken from the server, or the spec's copy of `script-src 'self'` under a plain static server) that imports the wrapper. Whatever is recorded, `<script>`, `on*` attributes and `javascript:` URLs must never come out, and the check page must have no console errors or CSP violations. Every `/api/` call is answered by the spec. To record again after a deliberate change, run it with `RECORD_MARKDOWN=1` and review the diff of the JSON file.

The database suite covers tasks, tags, notes (search, tag filter, pinned-first order, and a note's tags going when it's deleted), snippets and bookmarks (body kept exactly as typed, search with `%`, `_` and `\` taken literally, tag filter, title order, a `javascript:` or `data:` link refused and the old link kept, audit rows with the title only, a save racing a delete) and the schema. The route tests in `tests/routes/workspace-notes.test.js`, `workspace-snippets.test.js` and `workspace-bookmarks.test.js` cover each API's validation, login and `Cache-Control: no-store`; the bookmark tests refuse `javascript:` (any case, with spaces or a tab inside), `data:`, `vbscript:`, `file:`, `ftp:`, `mailto:`, `ssh:` and relative or schemeless links with 400, and check the server never fetches a bookmarked page. `tests/routes/search.test.js` checks that `/api/search` never queries a `workspace_` table, so no Workspace item reaches public search. The format tests cover the browser's own http/https check before a bookmark becomes a link, and grouping bookmarks by tag.

`scripts/tests/Test-PR678.ps1` (#551) checks the deployed snippet and bookmark routes from Windows: all ten are 401 and `no-store` without a login. With `-Token` it creates a snippet whose body holds HTML, leading spaces and a tab and checks it comes back exactly, with the language lower-cased, found by search and `no-store`; a blank body is 400; bookmarks with `javascript:` (also with a space and capitals), `data:`, `file:`, schemeless and protocol-relative links are 400, an `https` link is saved, a `PATCH` to a `javascript:` link is 400 and the saved link is unchanged and found by search; the summary has both totals; and public `/api/search` finds neither. It deletes the two `[PR678]` items it made. Expect 28 passes with `-Token` (10 without).

`scripts/tests/Test-PR691.ps1` (#552) checks the deployed routine routes from Windows: all six (Run now included) are 401 and `no-store` without a login. With `-Token` it checks that a `year` interval, a count of 0 or 1.5, the date 2090-02-30 and lead days of -1 are each 400; creates a monthly routine due 2090-01-31 (`no-store`); Run now makes its task (201, due 2090-01-31) and a second Run now makes none (200, same task); the task carries `routine_id` and `routine_title`; ticking it moves the routine to 2090-02-28 (month end) with no open task; pause and resume save; the summary has routine counts; and public `/api/search` doesn't find it. It deletes the `[PR691]` routine and its task. Expect 21 passes with `-Token` (6 without).

**Routines (#552).** `tests/db/routines.db.test.js` (real PostgreSQL) checks the exactly-once rule where it is enforced, in the database: a due routine gets one task with its title, details, due date and tags; running the job twice, three runs at once, and a run rolled back half way (a restart) followed by two more all leave one task; inserting a second task for the same routine and due date by hand is refused (`23505`); editing the task's due date doesn't make the job create it again; paused routines and routines not yet due (less their lead days) get nothing; Run now makes the task once (201, then 200 with the same task); ticking the task moves `next_due` on for day, week and month intervals including month ends and a leap year, skips dates already gone by, and moves only once if reopened and ticked again; deleting a routine keeps its tasks unlinked; the summary counts active and paused routines; and audit rows hold titles only. `tests/utils/routineSchedule.test.js` covers the date arithmetic on its own (month-end clamping, leap years, counting from the due date) and `WORKSPACE_ROUTINE_SCHEDULE` parsing; `tests/utils/routinesJob.test.js` covers the job with the database and node-cron mocked (registration at 00:05 Europe/London, the boot catch-up run, `off`, an unknown value, the UK date in summer, a failure recorded and logged, overlapping runs skipped); `tests/routes/workspace-routines.test.js` covers login (401, `no-store`), validation of the interval, count, dates and lead days, and unknown or malformed ids; `tests/utils/jobStatus.test.js` covers the Stats row.

Put new database tests in `backend/tests/db/*.db.test.js`. The admin browser tests also take one task, one note, one snippet, one bookmark and one routine from adding to deleting on every deploy (flows I8 to I12 in `test-admin-e2e.js`).

**Dev sample data (#616).** `tests/db/devSeed.db.test.js` runs on the same throwaway PostgreSQL: migrations `006` and `012` (trips) apply twice and mark no existing row; adding adds every sample flagged `is_sample` and passes its read-back, and adding again adds nothing; a title already there is skipped; only tags the seeding creates are flagged; add and remove refuse to run alongside each other (advisory lock); removing deletes only sample rows while one of your own items of each type with a sample's title stays, with a sample tag you still use; the older-copies step lists unflagged items with sample titles and deletes only confirmed ids that still match; the normal create and update APIs can't set or clear `is_sample`; sample trips (#731, migration `012`) are added once with all their bookings and segments (#768; confirmed, manual, but for one emailed draft with booking and segment review flags, read back through `/api/trips` with the return flight's two legs in order and the tour's day lines and date-only stays), skipped by name, fail the check when doubled, are removed with their bookings and segments while your own trip of the same name, its booking and segment stay, and an unflagged trip with a sample name is an older copy; and the `/dev/seed` routes add, count, remove and write `seed.add` / `seed.remove` on real data, and are 404 off dev. `tests/routes/dev-seed.test.js` covers the routes with the database faked: 404 for every route on prod, another env or none (even logged in, and checked per request), 401 without a login, validation of the older-copies confirm (400, nothing removed), 409 when another add/remove runs, the audit rows and the `[dev-seed]` log lines. `tests/scripts/seed-data.test.js` checks every sample passes the API's create schema and titles are unique; for the trips (#731, segments #768) also that every booking passes `CreateBookingSchema` with nothing stripped, every segment falls inside its trip's dates, that the future trip has several zones, placed segments, every booking type, a return flight (one booking, two flight segments with number, seat and check-in) and a tour (a timed joining meeting, three date-only stays with city and hotel on consecutive nights, one timed flight, one date-only transfer, day lines on several days inside the booking), that exactly one booking is a sample draft whose `{ booking, segments }` flags pass `BookingReviewFlagsSchema` and `SegmentReviewFlagsSchema` and fit each segment's kind, and the dev safety rule: no trip covers today or tomorrow, and every segment start and check-in is past or over 30 days ahead (beyond every lead time and the upcoming window). The admin E2E I5e checks the Sample data section is hidden on prod (and `/api/dev/seed` is 404 there) and shown on dev, then, with every change answered by the test so nothing is added or removed, that Add and Remove send the right requests and say what they did, that Remove's confirm gives the counts, and that older copies are listed as text and only the listed ids are sent.

**Audit rows (#683).** `tests/db/audit.db.test.js` checks on real PostgreSQL that a token whose user id isn't a UUID (the old admin browser test token, `{ userId: 'e2e-test' }`) still writes its row, with `user_id` NULL and the id as `detail.actor`; that `{ sub: 'admin-e2e' }` rows carry that actor and `GET /audit` returns it; and that a real user's UUID is stored and joins to the username. `tests/utils/audit.test.js` (Vitest) covers the same cases with the database faked, plus the one debug line and no warning for a non-UUID id.

**Login security alerts (#684).** `tests/db/securityAlerts.db.test.js` (real PostgreSQL) checks the "seen before" lookup over `audit_log`: a first login sees neither its IP nor its browser (its own row left out by id), a repeat login sees both, a new IP with a known browser and the reverse, only the last 90 days and only this user's successful logins count, and a pre-#684 login row (no browser) counts for its IP only. It also checks the Stats Security row's 24-hour counts and last attempt from real rows, that webhook and email both failing records the send in `app_settings` and turns the row red (and a later good send green), and that `GET /audit?type=security` returns only the three failure actions. In the main suite: `tests/utils/securityAlerts.test.js` covers masking (`j***@g***.com`), the short browser, the webhook URL rule (https, http only for LAN hosts, no credentials), alert content (UK time, fields, nothing secret), flood control with fake timers (20 failures in a minute → one alert and one summary of 19; quiet again after 15 minutes with no timer left; one summary per 15 minutes in a long attack with none lost; the hourly cap carrying counts forward; login alerts never held back; a throwing send logged, never thrown), the webhook → email fallback (http error, a hanging webhook cut off by the timeout, an invalid URL never called, both down, nothing configured; never the URL in a log) and the Stats row states. `tests/routes/auth-security-alerts.test.js` drives the real routes and alert code with only the pool and `fetch` stubbed: an invalid magic link, a non-admin magic-link request (masked email audited and sent), an unknown passkey, a burst (one alert, every failure audited), a hanging webhook not slowing the route, one `auth.rate_limited` row and alert per window, and login alerts only from a new IP or browser. The admin E2E I5h checks the Security row (real counts; a stubbed failing row shows red with its details) and I7c the Activity page's Security filter (asks for `type=security`, shows only those actions, and renders masked email, limiter and IP as text).

**Post list order (#679).** `tests/db/postOrder.db.test.js` inserts blog and AI dev blog posts in a scrambled order in one transaction, so they share `created_at`, and checks that the admin lists (drafts too) and the public lists come back in post date order, newest first, that two posts on the same date keep the same order across loads, and that an undated post sorts by its created date.

**Schema parity (#638).** `tests/db/schemaParity.db.test.js` builds one database from `schema.sql` and one from `db/migrations/` (through the real migration runner), side by side in two PostgreSQL schemas, and compares every table's columns in `information_schema` (type, length, default, nullability, generated). A migration whose columns aren't copied into `schema.sql`, as happened with `002`'s media columns, fails it. When you add a migration, add the same change to `schema.sql` or this test fails.

**pg-boss 12 (#640).** `tests/db/boss.db.test.js` runs the real pg-boss 12 on the throwaway PostgreSQL. On a fresh database it creates `pgboss_v12`, sends and works a media job with the options the upload routes use (the handler gets an array), and is up to date on a second start. With a v10 schema built from pg-boss 10.4.2's own SQL (`tests/db/fixtures/pgboss-v10-schema.sql`), holding jobs in each state, it checks that pg-boss 12 by itself refuses that schema, and that `initBoss()` leaves the v10 tables as they were (and still insertable, as a rollback needs). It copies only the `created` / `retry` / `active` jobs, with their ids and retry settings, and marks those `cancelled` in `pgboss`; the v12 worker then processes them. A restart copies nothing twice, jobs a rolled-back v10 build queued are copied on the next start, and a job copied just before a crash isn't queued again. `tests/utils/boss.test.js` (main suite, pg-boss and database faked) covers the same decisions and the `[boss]` log lines: start with pg-boss and Node versions, schema created / migrated / up to date, a start failure (rethrown so boot aborts), and a failed copy that logs and leaves the jobs for the next boot.

`scripts/tests/Test-PR640.ps1` (#640) checks a dev deploy of the Node 26 / pg-boss 12 image over SSH: Node 26, pg-boss 12 and cron-parser ≥ 5.11 in the container; the `[boss]` boot lines with no failure; `pgboss_v12` at schema ≥ 49 and no unfinished jobs left in the v10 `pgboss` schema; a send/work round trip on a throwaway queue (`smoke-pr640`, deleted afterwards); the real sharp and ffmpeg tests; and `npm audit --omit=dev` clean. With `-Token` it also uploads a small photo through `/api/upload`, waits for the full and thumb WebP and the `[mediaProcessor] job complete` line, then removes that upload's files.

```powershell
.\scripts\tests\Test-PR640.ps1 -Token <admin JWT> -Insecure   # expect: Passed: 14  Failed: 0 (12 without -Token)
```

**Media processing (#634).** `tests/db/travelMedia.db.test.js` runs the real worker (real sharp, throwaway uploads dir) against the throwaway PostgreSQL: an upload processed *before* the travel editor saves ends up `ready` after a create or an edit, an upload still processing stays `pending` until the worker finishes, and `reprocessStuckMedia` (behind `scripts/reprocess-stuck-media.js`) marks ready from disk, processes again, marks a missing original `error`, leaves recent rows alone, changes nothing in a dry run and finds nothing on a second run. In the main suite, which runs at every deploy:

- `tests/workers/mediaProcessor.real.test.js` uses the real sharp and ffmpeg on fixtures it generates (no binary files in the repo): a JPEG tagged EXIF Orientation 6 comes out as an upright portrait in both the full image and the thumb, and a video whose thumb is already there from an earlier attempt is processed without hanging at ffmpeg's overwrite prompt. The ffmpeg test is skipped where ffmpeg isn't installed; the backend image has it.
- `tests/workers/mediaProcessor.test.js` (sharp and ffmpeg faked) checks `.rotate()` runs before `.resize()`, the ffmpeg flags (`-y`, `-nostdin`) and timeout, that a timed-out ffmpeg marks the job `error`, and the `[media] update matched 0 rows` warning.
- `tests/utils/mediaDerivatives.test.js` and `tests/utils/mediaReprocess.test.js` cover the derivative paths, the on-disk check and the re-processing decisions.

**Travel CSV import (#635).** `tests/routes/travel-csv.test.js` covers `parseCSV`: a line break, CRLF and escaped quotes (`""`) inside a quoted field, a lone CR, empty fields, with and without a trailing newline, blank lines, a UTF-8 BOM, and the line of an unclosed quote. `tests/routes/travel.test.js` imports a multi-line note as one memory and rejects a file with an unclosed quote (400, nothing imported).

To try the pages with realistic data, seed the dev server, or deploy with `-Seed $true` to seed once the deploy's checks pass, or use **Sample data** on the dev Deploy page. It adds 14 tasks dated from today, so every group on the Tasks page has something and the dashboard shows six under "Due now". It also adds six Markdown notes (headings, lists, a task list, links, code and tables, so the preview has something to show), two of them pinned, tagged `server`, `home`, `site` and `reference`. Then it reads them back and fails if any task is missing, doubled or in the wrong group, or any note is missing, doubled, or added with the wrong tags or pinned state. It also adds two trips with their bookings (#731), one past and one 45 days ahead, so the Trips page has both lists, a timeline with zone labels and a map, without any trip push firing; the future trip also holds one emailed draft with three review flags, so the flagged fields (outline, reason, Looks right) can be checked. Running it again skips anything already there, posts, travel memories, notes and trips included; remove the sample data on the Deploy page and add it again to get fresh dates.

```powershell
# From Windows. Seeds sample posts, travel memories, Workspace items and trips.
.\scripts\dev\Seed-DevData.ps1 -Branch <branch deployed to dev>
# expect: [dev-seed] add — added=64 skipped=0 removed=0 failed=0 check=ok (added=0 skipped=64 on a re-run)
#         [seed:workspace] check=ok wrong=0 due_now=6 (more if you have tasks of your own)
```

---

## Supplementary: Unit & Integration Tests

The backend test suite uses [Vitest](https://vitest.dev/) as the test runner and [Supertest](https://github.com/ladjs/supertest) for HTTP-layer integration tests. No live server, database, or network connection is required — the `pg` pool and `nodemailer` are mocked at the module level.

These tests catch regressions quickly but **do not replace server-based testing**.

> **Tests never touch real services (#566 follow-up).** Deploy-time Vitest runs inside the deployed container, whose environment is the real `.env`. `tests/setup/isolate-external-services.js` (Vitest `setupFiles`) removes `OUTLOOK_*`, `SMTP_*`, `ERROR_WEBHOOK_URL` and `SECURITY_WEBHOOK_URL` (#684) before each test file, and replaces `fetch` with a guard that throws `[test] real network call blocked: <url>`. A test that needs a mail transport sets fake `SMTP_*` values itself. A test that needs HTTP stubs `fetch` (`vi.stubGlobal`). If you see that error, stub `fetch` in that test; don't remove the guard.

> **Passing tests print no logs (#610).** Vitest runs with `silent: 'passed-only'`, so a test's log output appears only if it fails. To see it all, add `--silent=false`. In tests the logger writes through `console`, because Vitest can't capture `pino-pretty`'s worker thread.
>
> **Log format and redaction (#707 batch 2).** `tests/utils/logFormat.test.js` (12 cases) reads the logger's JSON lines from a `console.log` spy and pins what operators and scripts rely on: `level`, `time` and `msg` with `[area]` prefixes intact; the pino-http request line's `req.id` (equal to `X-Request-Id`), `req.method`, `req.url`, `res.statusCode` and `responseTime`; `[redacted]` for every path `utils/logger.js` redacts, in the app logger, child loggers and the request line (`Authorization`, `Cookie`), with the raw value nowhere in the output; no request body in the request line; the level from `LOG_LEVEL` (default `info`); `/health` logged at trace. Run it before and after any pino, pino-http or pino-pretty upgrade. To check that a route never logs something, stringify the logger spies' calls with `tests/helpers/loggedText.js` (`expect(loggedText(info, warn)).not.toContain(…)`): since pino 10 a spy on the root logger also sees `req.log` and pino-http calls, whose `ServerResponse` argument is circular.
>
> **dotenv loading (#707 batch 3).** `tests/utils/dotenvLoad.test.js` (7 cases) pins `dotenv.parse` for every value shape the `.env` templates use (inline comments, `#` inside quotes, `\n` in double vs single quotes, multi-line values, `=` in values, `export`, CRLF), that `config()` never overwrites a set variable and returns `ENOENT` for a missing file without throwing, and, in a child `node` with its own empty folder (with and without a `.env`), that `import 'dotenv/config'` and importing `db/pool.js` print nothing on stdout or stderr. Run it before and after any dotenv upgrade.

### Quick start

```powershell
# 1. Make sure the dev environment is running
. scripts\dev\dev-local.ps1 up

# 2. Run the test suite
. scripts\dev\dev-local.ps1 test

# 3. Run tests with a coverage report
. scripts\dev\dev-local.ps1 test:coverage
```

The `test` command installs devDependencies inside the container (vitest, supertest) then runs `npm test`. This is safe to run repeatedly — `npm install` is a no-op if nothing has changed.

### Manual test commands

```powershell
# Run tests
docker compose exec backend npm install --silent
docker compose exec backend npm test

# Watch mode (re-runs on file save)
docker compose exec backend npm run test:watch

# Coverage report
docker compose exec backend npm run test:coverage
```

> **Note:** The Vitest suite runs automatically inside the deployed container on every dev/prod deploy (see "Automatic tests during deploy" above) — that is the canonical path. The suite mocks `pg` and `nodemailer` so it needs no database, so it could also run outside Docker (see [CI](#ci)). Day-to-day verification is done by deploying to the dev server, not by running tests locally.

---

## Browser-Level Tests

Browser tests run automatically inside the backend container after every dev/prod deploy (gated by `RUN_ERROR_LOGGER=1`; the backend image ships Chromium and Firefox ESR). They reach nginx by its docker-internal service name (`NGINX_URL`).

Most browser tests are **Playwright** specs under `backend/tests/e2e/` (#527 started it; #535 PR A ported the error-logger contracts and the CSP scan and deleted three dead Puppeteer scripts). Two remain as Puppeteer scripts, the admin E2E and the admin CSP scan, until #535's later PRs port them.

### Migration status

| npm script | Runner | Spec / Script | What it verifies |
|---|---|---|---|
| `test:public-pages` | **Playwright** | `tests/e2e/public-pages.spec.js`, `tests/e2e/christmas-theme.spec.js`, `tests/e2e/post-detail-pages.spec.js`, `tests/e2e/pwa.spec.js` | The service worker registers with a `portfolio-<version>` cache, never stores admin pages or non-allow-listed API responses or other sites' requests, and offline shows cached pages, `offline.html` or the admin offline message; public pages swallow the install offer (#549). The blog, AI blog and travel post pages show the right title, date and "not found" state for fixed API replies (#648); all public pages load without unhandled JS exceptions (Chromium + Firefox), including three pages with the Christmas theme forced on; the header logo and name link to `/` on every public page, with one tab stop, a click on each going home and the phone menu button still toggling outside any link (#714); `/privacy/` loads with no console errors or CSP violations, every footer links to it, and the homepage has no `mailto:` and its Get in touch link goes to the contact form (#717, #719); the Christmas theme (#664) switches on only in December, its ❄ toggle is remembered, reduced motion gets no snow, the snow never catches clicks, text colours don't change and admin pages never load it |
| `test:error-logger:all-pages` | **Playwright** | `tests/e2e/error-logger-all-pages.spec.js` | Logger initialises on every public page (Chromium + Firefox) |
| `test:error-logger:browser` | **Playwright** | `tests/e2e/error-logger-contracts.spec.js` | Behavioural **contracts** (see below) with `page.route` answering `/api/debug/errors`; browsers from `E2E_BROWSERS` (default Chromium) |
| `test:csp-violations` | **Playwright** | `tests/e2e/csp-violations.spec.js` | No first-party CSP violations on any page — catches missing allowlist entries (#341); browsers from `E2E_BROWSERS` (default Chromium) |
| `test:admin-e2e-csp` | Playwright | `tests/e2e/admin-csp.spec.js` | Authenticated admin interactions (Nominatim geocoding, the trip map) produce no CSP violations (#342) |
| `test:admin-e2e` | Puppeteer | `scripts/tests/test-admin-e2e.js` | Full admin CRUD E2E — blog create/delete, travel create/delete, deploy panel smoke (#175); also checks for unhandled JS exceptions on load and during interactions (#397) |

**Public pages time budget (#672).** `public-pages.spec.js` checks every page in one test, so its timeout is set from the page list: 2 s per page (the static list plus the two discovered post pages) plus 30 s headroom, per browser. It prints `[public-pages] timeout=…ms` at the start. Adding a page raises the budget by itself; don't lower the settle wait or loosen the error filter to make it fit. If the deploy still shows `[deploy:public-pages] … status=timeout`, no page threw: the run ran out of time (a slow server or a hung page), and the Playwright output above it says where.

**Public pages counts (#726).** The `[deploy:public-pages]` line reads its `tests`, `passed`, `failed` and `skipped` from Playwright's own end-of-run summary (`  1 failed`, `  9 skipped`, `  70 passed (2.4m)`), so they cover every spec file of `test:public-pages`, and `failed` is above 0 whenever the step fails because a test did. `pages` and `pages_failed` are the page checks from public-pages.spec.js's `[public-pages]` line (the old `tests` value). A failed step whose pages all passed warns `Public pages set failed — N test(s) failed, no page threw a JS error`; the Playwright failures above it name the test. `status=timeout` needs every failed test to have timed out and no page to have failed. An error outside any test (`1 error was not a part of any test`, from a hook or a crashed worker) adds `errors=N`. With no Playwright summary at all (it crashed or never started) the line ends `reason=no-playwright-summary` and its counts are 0. Checked with stubbed Playwright output in `scripts/tests/test-deploy-seed.sh` (see Deploy script tests).

**Header home link checks (#714).** A second test in `public-pages.spec.js` checks the header of every public page (`[header-home] PASS|FAIL <path>`, with what it found on a failure) and adds those pages to the `[public-pages]` counts. A worker that checked nothing (Playwright starts a new one after a failed test) no longer prints an empty `status=OK passed=0` line, so the summary the deploy reads keeps the real counts.

**Post detail pages (#648).** `post-detail-pages.spec.js` opens `/blog/post/`, `/ai-blog/post/` and `/travel/post/` with every `/api/` call answered by the test (nothing reaches a backend; map tiles are answered empty) and checks the tab title, both headings, the date (`post_date`, then `published_at`, empty when missing or unreadable), the rendered Markdown with `<script>` removed, the travel location, notes, gallery and map, and that a 404, a 500 or a missing `slug` / `id` shows the "not found" message. It also fails on any unhandled JS error or CSP violation. 15 cases, each in Chromium and Firefox. The expected values were recorded from the pages before they shared `utils/postDetailPage.js`. `[DEV] ` from `dev-env.js` is ignored in the tab title.

**Installable app (#549).** `pwa.spec.js` needs a working service worker. Chromium refuses to register one on a certificate error even with `ignoreHTTPSErrors` (the deploy uses `https://nginx`, whose certificate names the real host), so this spec alone launches Chromium with `--ignore-certificate-errors`; Firefox registers without it. Playwright's offline mode in Firefox fails requests before the worker sees them, so the four offline tests run in Chromium only (skipped, with the reason, in Firefox). Review fixes (#549) added Chromium checks: an older cached copy of an unversioned module import (`config.js`) is not used online; a cache write that fails (stubbed inside the worker) never turns an online page or `/api/posts` into the offline reply; a page that no longer loads `pwa.js` (rewritten by `context.route`) makes the worker unregister and delete its caches. Another, in both browsers, uses the site's own `isDev` rule: on dev the manifest is "AK dev" with the orange theme colour and dev touch icon, on prod "Andy Keys". One more check, run in both browsers, is that `?token=` addresses, `/login/` and `/search/` are never cache keys. The offline upload image test waits until the cache holds the image before it goes offline (#726): the worker stores a response after handing it to the page, and a large original takes a second or two to write, so going offline straight away failed on a busy run with `TypeError: Failed to fetch`. One test checks that `page.route` still answers `POST /api/debug/errors` while the worker controls the page: the worker leaves writes to the browser, and if it ever answered them itself, headless noise would reach `client_errors`.

**Christmas theme (#664).** `christmas-theme.spec.js` uses `?christmas=1` / `?christmas=0` to force the theme on or off, so it passes in any month. To see it by hand outside December, open any public page with `?christmas=1`.

### Running Playwright specs

```bash
# Run all migrated Playwright specs (both browsers):
docker compose exec backend npx playwright test

# Run a single spec on Chromium only:
docker compose exec backend npx playwright test tests/e2e/public-pages.spec.js --project=chromium

# Run on Firefox only:
docker compose exec backend npx playwright test tests/e2e/public-pages.spec.js --project=firefox

# Run via npm scripts (matches deploy pipeline):
docker compose -f docker-compose.yml exec -T backend npm run test:public-pages -- https://nginx:3001
docker compose -f docker-compose.yml exec -T backend npm run test:error-logger:all-pages -- https://nginx:3001

# Steps whose npm script names no --project run on E2E_BROWSERS (default chromium):
docker compose -f docker-compose.yml exec -T -e E2E_BROWSERS=chromium,firefox backend npm run test:csp-violations -- https://nginx:3001
```

The Playwright config lives in `backend/playwright.config.js`. It reads `NGINX_URL` or `BASE_URL` for the base URL, and uses the system-installed Chromium and Firefox ESR (no downloads at runtime — `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`). It sets `workers: 1` (one browser and one file at a time) and `retries: 0` (a flake must show, never be retried away) (#535).

**Browser choice (#535).** `scripts/tests/run-e2e.js` (every npm script's entry point) adds one `--project` per name in `E2E_BROWSERS` (`chromium`, `firefox`, or `chromium,firefox`; default `chromium`) when the script names no `--project` itself. The public steps (`test:public-pages`, `test:error-logger:all-pages`) name both, so they always run on both. An unknown, empty or repeated name exits 2 with a `[run-e2e]` message; the run prints `[run-e2e] browsers=<list> args=<n>`. The list is checked in `scripts/tests/e2e-browsers.js` (Vitest: `tests/scripts/e2e-browsers.test.js`). Nothing sets `E2E_BROWSERS` in the deploy yet, so the contracts and CSP steps run on Chromium; a later #535 PR adds the per-deploy choice.

**Summary lines (#535).** The contracts and CSP specs' `[error-logger-browser]` and `[csp-violations]` lines come from one shared reporter, `tests/e2e/summary-reporter.js`, configured in `playwright.config.js` with a spec file → prefix map: `[<prefix>] status=OK|FAIL tests= passed= failed= skipped= browsers=…`, plus any numeric annotations a test adds (the CSP spec's `pages=` and `violations=`). It counts across every browser and every worker of the run (Playwright restarts the worker after a failed test, which resets an `afterAll` counter); a planned test that never reported counts as failed, and an error outside any test adds `errors=N`. Vitest: `tests/scripts/e2e-summary-reporter.test.js`. The older specs keep their own `afterAll` lines.

> **Important:** every script or spec that loads live pages intercepts and mocks `POST /api/debug/errors` responses. Headless browsers generate internal noise errors (e.g. "Couldn't load fs/zlib") that `error-logger.js` would otherwise capture and POST as real entries, polluting the `client_errors` table and triggering false alert emails. In Playwright specs use `page.route('**/api/debug/errors', ...)` to fulfill POST requests before navigation; in the remaining Puppeteer scripts use `page.setRequestInterception(true)` and mock the endpoint before calling `page.goto()`.

### Contract test (`error-logger-contracts.spec.js`)

Answers POSTs to `/api/debug/errors` with `page.route` to capture them and simulate the backend being up/down — so buffering can be exercised without actually taking the backend down. Verifies the *deployed* `error-logger.js`, one test per contract, each on its own page:

| # | Contract | Related issue |
|---|------|---------------|
| 1 | Resource-load failures (broken `<script src>`) captured via the capture-phase listener | #332 |
| 2 | Runtime errors logged exactly once — capture-phase listener does not duplicate them | #332 |
| 2b | Errors from browser-extension URLs are dropped; a genuine site error still reports | #356 |
| 3 | Reports persisted to `localStorage` when the backend is unreachable | #334 |
| 4 | Buffered reports flushed and `localStorage` cleared once the backend returns | #334 |
| 5 | No browser hang when five errors fire against a failing backend | #331 |
| 6 | `console.error`, `console.warn` and unhandled rejections are reported (folded in from `npm run test:error-logger`, removed in #535) | #535 |

It prints a machine-parseable summary line collected into the deploy report (counts are tests, one per contract, per browser):

```text
[error-logger-browser] status=OK tests=7 passed=7 failed=0 skipped=0 browsers=chromium
```

### Failure policy

The error-logger tests are **warn-only** — a failure is surfaced loudly inline in the deploy report but does **not** roll the deploy back (unlike Vitest, which does). This avoids a frontend timing flake blocking a deploy. Treat a `status=failed` line as a must-fix even though the deploy proceeded.

### Running manually

These tests need a base URL (the running site). Run them on the dev server from the deployed checkout, or against any reachable instance:

```bash
# Dev: NGINX_SERVICE=nginx, NGINX_PORT=3001 → docker-internal URL https://nginx:3001
cd ~/MyPortfolioSite-dev
docker compose -f docker-compose.yml -p portfolio_dev exec -T backend \
  npm run test:error-logger:browser -- https://nginx:3001
```

### CSP violation scan (`csp-violations.spec.js`)

Loads every served page (`/`, `/blog/`, `/travel/`, `/login/`, `/admin/`, `/admin/workspace/`, `/admin/workspace/tasks.html`, `/admin/trips.html`, `/admin/trip.html`, `/admin/ai-lab.html`, `/setup/`) in a real browser, one test per page, and listens for `securitypolicyviolation` events (#341). Reports any blocked resource with the directive, source, and remediation instruction. ISP-injected inline-script noise is expected; maintainers can record known-noise patterns in the `KNOWN_NOISE` array inside the spec to suppress specific entries. A self-check test injects an inline script and asserts the collector reports it. A page that fails to load is a warning, as before, and adds `navigation_errors=N` to the line; a page that loaded but never went network-idle (seen on `/travel/` in Firefox) still has its violations read. A violation that shows in only one browser is a real finding: report it, don't filter it.

> **Note (#564):** until #564 nginx never actually sent the CSP header (location-level `add_header` dropped it), so this scan had nothing to report. Its earlier "0 violations" results didn't test the policy. The regression run now also checks the CSP header itself, and `vendor-sync.yml` runs `scripts/vendor/sync-vendor.mjs --check` on PRs touching `resources/vendor/`.

Machine-parseable summary:

```text
[csp-violations] status=OK tests=12 passed=12 failed=0 skipped=0 browsers=chromium pages=11 violations=0
```

### Authenticated admin E2E CSP scan (`admin-csp.spec.js`)

Playwright spec (#535), one test per interaction, in the browsers `E2E_BROWSERS` names (default Chromium). Signs in as the admin through `tests/e2e/helpers/adminAuth.js` (a 5-minute admin JWT minted from the container's `JWT_SECRET`, put in `localStorage.adminToken` before any page script runs; a listed exception to #615's scoped tokens, see `docs/SECURITY.md` → Service tokens) and drives the interactions that call external origins (#342):

| # | Interaction | External origin |
|---|---|---|
| 1 | Admin page load — all static resources | self (+ Google Fonts) |
| 2 | Nominatim forward geocode (the Geocode button on `/admin/travel.html`) | `nominatim.openstreetmap.org` |
| 3 | Nominatim reverse geocode (lat/lng → location name) | `nominatim.openstreetmap.org` |
| 4 | Trips list and one trip with its map (#731), then the same trip at 390 px with **Show map** clicked (#759) | `*.tile.openstreetmap.org` (map tiles) |

Any first-party `securitypolicyviolation` event during these interactions fails the check, and so does a failure of our own pages or API (a missing travel field, a refused trips call): before #535 those were skipped with a warning. Outside services only warn: CSP is checked when the request is made, so a slow Nominatim or tile server hides nothing. The violation collector is shared with the CSP scan above (`tests/e2e/helpers/csp.js`, one `KNOWN_NOISE` list). With no `JWT_SECRET` every test skips and the deploy reports `interactions=0 … skipped=N`. A failure rolls the deploy back. This is the Nominatim `connect-src` path that was the root cause of the original #330 breakage.

Interaction 4 creates a throwaway trip named **E2E trip CSP \<browser\>**, dated 2099, with one booking placed at both ends (one segment, so the map draws its markers and dashed route line; #768), through the real API, and deletes it in `finally`. It opens the trip page at Playwright's default width (the map draws at load), then again at 390 × 844 (#759): there the map must be hidden, **Show map** must show it, and Leaflet must draw its tile images (made by the vendored script whatever the tile server answers, so this one is a failure, not a warning); violations from both views count. It stays one interaction, so the healthy count is still `interactions=4`. Like the Workspace E2E items, this happens on **every deploy, prod included**; if a run dies before `finally`, the next admin CRUD E2E run's clean-up removes it (it deletes every trip named `E2E trip …`). Being in 2099, it can never cause a reminder.

Interaction 2 runs on `/admin/travel.html` since #535 (#758): the old script looked for `#travel-location` on `/admin/`, skipped it with a warning on every run and reported `interactions=3`.

Machine-parseable summary:

```text
[admin-e2e-csp] status=OK tests=4 passed=4 failed=0 skipped=0 browsers=chromium interactions=4 violations=0
```

### Admin CRUD E2E (`test-admin-e2e.js`)

Runs a full authenticated Puppeteer session against the admin panel and exercises the real CRUD flows (#175). Mints an admin JWT from `JWT_SECRET` (it drives admin-only pages, so it can't use the scoped test-runner token: a listed exception to #615), loads `/admin/`, and drives:

| # | Flow | What it verifies |
|---|---|---|
| 1 | Blog post create | Form submit → `POST /api/posts` → record appears in list |
| 2 | Blog post delete | Delete the test post → record removed from list |
| 3 | Travel memory create | Form submit → `POST /api/travel` → record appears in list |
| 4 | Travel memory delete | Delete the test record → record removed from list |
| 5 | Deploy panel smoke | Deploy section renders and shows environment label |
| I7a | Activity log actor (#683) | The Activity page has a row for the test's own blog post (flows 1–2) whose user column reads `admin-e2e`: the test signs `{ sub: 'admin-e2e' }`, so its audit rows are written with no user and that actor |
| I8 | Workspace task (#548) | Add a tagged task due today → listed under Today and on the dashboard → tick, untick, edit, filter by tag, delete |
| I5i | Nightly AI drafts (#605) | The AI Dev Blog card loads the real switch and time; with a stubbed view it shows the saved values, the next run in UK time, a failed last run with its reason (hostile text rendered as text) and which setting is in use; turning off and moving the time sends `PUT /api/ai-blog/schedule` with exactly `{ enabled, time }` (answered by the test, never sent); a 400 shows the reason in red; Generate with AI stays available while off |
| I5j | AI Dev Blog list previews (#682) | With `GET /api/ai-blog/all` stubbed, a draft shows a plain-text preview of its Markdown excerpt under the title (`_We fixed the **deploy** page._ … [the logs](…)` → `We fixed the deploy page. Read the logs`), every preview is at most two lines, and a hostile excerpt (`<img onerror>`, `<script>`) renders as text: no element is made and nothing runs |
| I5k | Draft now button (#696) | The button is on the Nightly AI drafts card and enabled, with the note that it runs while off and covers the whole day; a real `POST /api/ai-blog/schedule/run-now` **without a login** is 401; every POST with a login is answered by the test and never sent (the E2E runs on every dev deploy, and a real run would call the AI model and save a real draft): a 409 shows that a run is in progress; a 202 shows the working state with the button disabled, then (with `GET /schedule` stubbed: running, then done) "Draft saved" with an Edit draft button; a failed run shows its reason in red, hostile text rendered as text |
| I5l | Generate with AI (#703) | A real `POST /api/ai-blog/generate` without a login is 401. With the start (202 `{ jobId }`) and the poll stubbed, never sent: the button says **Generating…** and is disabled, the POST carries the context, and when the poll says done the title and body fill and the button comes back; a failed job shows its reason in red. The start with a login is always intercepted, so a deploy never calls the AI model |
| I7b | Activity log actor (#615) | With `GET /api/audit` stubbed: a row with no user shows its `detail.actor` (`service:test-runner`) in the User column, a user row its username, a row with neither `—`, and a hostile actor is shown as text |
| I7c | Activity Security filter (#684) | Clicking **Security** asks for `GET /api/audit?type=security` and every real row is `auth.login_failed`, `auth.login_blocked` or `auth.rate_limited`; with stubbed rows the detail column shows method, reason, masked email, limiter and IP, and a hostile reason is text |
| I9 | Workspace note (#550) | Write a note tagged `[E2E] tag` with hostile Markdown → preview shows the heading but no `<script>`, `onerror` or `javascript:` link, nothing ran, and the safe link has `rel="noopener noreferrer"` → pin (listed under Pinned) → found by search → filtered by tag → delete |
| I10 | Workspace snippet (#551) | Add a `bash` snippet tagged `[E2E] tag` whose body holds `<script>`, `<img onerror>`, leading spaces and a tab → shown literally in the `<pre>` with no elements made and nothing ran → language badge → **Copy** says "Copied" and the clipboard holds exactly the body → found by search → filtered by language → filtered by tag → delete |
| I11 | Workspace bookmark (#551) | `POST` a `javascript:` link → 400 → the page refuses one too before sending → save `https://example.com/e2e-bookmark` → listed under its tag, opening in a new tab with `rel="noopener noreferrer"` → found by searching its link → delete |
| I12 | Workspace routine (#552) | Add a monthly routine due today tagged `[E2E] tag` → listed as "Every month" with Run now → Run now answers 201 with a task due today, and a second Run now (API) answers 200 with no new task → the task is in Tasks under Today with a **↻ Routine** badge → tick it → the routine's next due date is a month on (clamped to month end) with no open task → pause (shown Paused) and resume → delete |
| I13 | Installable app (#549) | After the admin pages above: the service worker controls the admin → exactly one cache, `portfolio-<version>` → no cached `/admin/` page and no cached `/api/` response outside the public allow-list (checked with the real `sw-rules.js`) → the dashboard has no install button → Settings has the **This device** card, showing the "To install, open this page in Chrome…" hint and no button (headless Chrome makes no offer) → a stand-in `beforeinstallprompt` shows **Install app**; a click prompts once, then "Not installed…" with no button → an accepted offer shows "Installed — you're using the app." → no console errors |
| I14 | AI Lab Security alerts card (#695) | Right after the AI Lab block (I5f): the card renders whatever the real `GET /api/ai-lab/dependabot` answers (on dev, no `GITHUB_READ_TOKEN`: "not set", GitHub not asked) from a plain GET, with the GitHub card stubbed → with the route stubbed (never sent to GitHub): heading counts, hostile package and summary escaped, rows in server order with severity badges, scope, manifest, ids, `no fix yet`, alert link with `noopener`, non-GitHub url as plain text, the first-100 note → no open alerts → no permission → 502 reason with Refresh usable |
| I15 | Push notifications (#549) | On its own page and request interception. Logged out, `/admin/settings.html` goes to `/login/?next=%2Fadmin%2Fsettings.html` → the magic link still works: `#token=` and the legacy `?token=` are POSTed in the body (the verify is answered here, never sent) and cleared from the address bar → logged in, `/login/?next=/admin/settings.html` lands on Settings; `?next=//evil.example`, `https://evil.example/`, `%2F%5Cevil.example` and `javascript:alert(1)` land on `/admin/` → the dashboard registers no subscription → Settings shows the push status in **This device** and the **Notifications** card → `GET /api/push/public-key` answers `no-store` → with VAPID keys set, a stub device on `push.invalid` is subscribed through the real API, listed by its hash (neither endpoint nor key in the page) and removed through the UI; without keys these two record "push not configured" → **Send test** is always answered here ("Sent to 1 device, 1 failed"; a hostile label stays text) → the **Login alerts** switch shows the saved value and a change sends exactly `{ loginAlerts }` (answered here), then the real value is put back → Activity shows a blocked request's `submitted <full address>` as text, never markup → no console errors. Clean-up deletes the stub device |
| I17 | Header home link (#714) | On `/admin/posts.html` and `/admin/workspace/notes.html`: "A|K" and "Andy | Keys" link to `/`, only "A|K" is in the tab order (the name's copy has `tabindex="-1"` and `aria-hidden`) → the menu button's `A|K` is not inside a link → the first Tab reaches the logo with a visible `:focus-visible` ring and a pointer cursor → Enter on it goes to the public homepage |
| I18 | Reminders and notification switches (#549 part 3) | On its own page and request interception, logged in. A task due in 2099 saved with a **Reminder time** shows "Reminder 09:15" on its row and the API has `09:15`; clearing the time in the edit form saves `null` → a routine saved with a reminder time shows "Reminder 07:00" → Settings → Notifications shows every control with its saved value → flipping Task reminders sends exactly `{ taskReminders }` (answered here) → a switch is locked while its save is in flight, so a quick second flip can't be lost → a refused save puts the switch back with the reason → typing the summary time part by part, as desktop Chrome/Edge do (`change` at 01:00, 12:00, 12:45 while focused), saves nothing and keeps the box focused and enabled; leaving the box sends one `{ summaryTime: "12:45" }` (answered here) → on dev only, **Deploy results** is saved for real, survives a reload, and is put back in `finally`; on prod its save is answered here and no settings request from the page reaches the server → no console errors. Clean-up deletes its task and routine, so no reminder can fire |
| I20 | Trips (#731) | On its own page, logged in; map tiles and Nominatim are answered by the test (never sent to OpenStreetMap). The trip is dated 2099, so no reminder can fire. (a) **New trip** on `/admin/trips.html` makes "E2E trip I20" and opens its own page with its dates → (b) a flight with two segments (#768, each filled in its own card of the booking form): Heathrow 22:00 (Europe/London) → JFK 01:10 (America/New_York) the next day, places picked through the (answered) Nominatim search, and back JFK 09:00 → Heathrow 21:00 on the 18th; it is saved with both segments in order, the first in both zones with both map points and its **Fare** ("Economy Smart") in `details.fare`, each segment's airport codes upper-case; then a stay at a London hotel → (c) the timeline puts the stay first and each flight segment under its own day heading ("Flight to New York · LHR → JFK"), the first leg showing 22:00 and arriving 01:10 **on the next day, shown** ("Sun 15 Mar 2099") with a zone label; each placed address has a `geo:` link and OpenStreetMap directions, never Google → (d) **Edit** on the first leg's row opens the form at that segment; a zone only the server refuses on segment 2 gets a 400 shown on its card as "Segment 2: …" (and under the form) with that zone box focused; then, with the zone put right and the seat edited, **Add segment** adds a date-only train, **Move up** moves it before the flight back and **Delete segment** takes the flight back away: only `segments` is sent (the first leg by its id, the new one without), and the API reads back the first leg with seat 14C, then the train, the flight back gone; the train shows **All day** under its date with no time or zone label → (m) **Shift dates…** +2 previews "New dates: 16–18 Mar 2099 (now 14–16 Mar 2099)", sends `{ days: 2 }`, both segments move two days with their times and zones kept, and the form opens again on the shifted booking with "Moved … 2 days later." → (n) a **tour** of two date-only stays (13–15 and 15–17 Mar) with day lines on days 1, 3 and 5 is saved with `days` by offset, and the timeline shows "Tour · E2E tour, day N of 5" on each of its five dates with each day's lines under its own date (day 5, with no stay night, on its own) → (e) a booking whose title is markup shows as text and its script never runs → (f) the map has one marker per placed segment end (both ends of the first leg and the stay: 3) and one dashed route line, for the one segment placed at both ends → (g) the delete question names the trip and its 4 bookings, and the trip is gone from the Trips page (no trip link names it) and from `GET /api/trips` (checked by listing, never a `GET` that would 404) → (h) Settings → Notifications shows the **Trips** group with every saved trip setting (lead times in hours or days); setting the flight lead to 2 hours (4 if already 2) sends exactly `{ tripFlightLeadMin: 120 }` (or 240). On dev the save is real and the old value is put back in `finally`; on prod it is answered here → (i) no console errors (but the one refused request (d) makes on purpose). The steps run a, b, c, d, m, n, e, f, g, h, i. `finally` and the suite's clean-up delete every trip named `E2E trip …` → **(j) mail check (part B), dev only**: on any `DEPLOY_ENV` but `dev` it prints `⏭ skipped` with the reason (not a failure). On dev it makes "E2E trip I20 mail" (2099-04-13 to 15), then runs **one** mail check in its own process against the site database with the test mail source (no mailbox): a schema.org booking of two events under one reservation number (14 Apr 10:00 and 15 Apr 11:30) with a unique Message-ID, from a test sender allowed only in the `env` passed to the check, with an Outlook-style `mx.microsoft.com` result (`dmarc=pass`), and a no-op push. It must be filed as **one** email draft with two segments on that trip (the log row `imported`, `booking_count` 1), show under **To check**; after **Check and accept**, **Shift dates…** −1 previews "New dates: 13–14 Apr 2099 (now 14–15 Apr 2099)" and the form opens again on the moved draft still offering **Save and accept**; that confirms it, and both segments are on the timeline on their shifted dates; no console errors. `finally` deletes the trip (and the booking with it) through the API and its own `trip_mail_log` row by id → **(k) an unfiled draft, dev only**: the same check also files a second booking dated 2097 (no trip covers it, with an address), which must be an unfiled draft. It has no markup, so the model path reads it, with the model's reply fixed by the test (no city or zone, so its start zone is the fallback): the API shows `review_flags` `[{ start_tz, zone-fallback }]` on its segment (none on the booking) and none on (j)'s markup draft or its segments, and the drafts list shows "⚠ 1 to check". On `/admin/trips.html` its **Check** opens the booking form showing its title, 10:00 Europe/London start and address with "Not on the map", **Save changes** and the hint "Add it to a trip to accept it." (no accept), "1 thing to check" (a `role=status` summary) and the zone outlined with "Time zone not found: check the times" (linked by `aria-describedby`); **Looks right** sends only `{ clear_flags: ["<segment id>:start_tz"] }`, the outline and summary go and the API has no flags left on the booking or its segment; a new title saved there shows in **To check** and the API still has it as a draft with no trip; no request reaches the Nominatim host while it is open or saved. `finally` deletes the draft through the API and its `trip_mail_log` row by id → **(k2) a partly read email, dev only** (#768): a second check with one message received in 2097, whose fixed model reply has an unknown booking type and a bare start time, and whose dates question gets `{}`: it is still imported as one unfiled draft of type activity (its segment's kind) starting 2097-08-01 with no time, the API shows `type-guessed` on the booking and `date-missing` on the segment's start date, and its **Check** form shows "Type guessed from the segments: check it" under **Type** and "Date missing: set it" under the start date; `finally` deletes it and its log row (the "E2E unfiled" sweep covers it too) → **(o) an e-ticket PDF, dev only** (#760): a third check with one message whose body only says "Your e-ticket is attached." and whose attachment is a made-up one-page PDF built by the test (a ZZ flight between made-up codes, dated 2096); the fake source serves it as Graph would, so it is downloaded through the real attachment code and read in its child process. The model's prompt must hold `=== Attachment 1 (PDF, 1 pages) ===` and the PDF's flight line, and the fixed reply's flight becomes one imported unfiled `flight` draft with the PDF's flight number; `finally` deletes it and its log row by id, and any draft left from its message → **(l) Forwarded emails, dev only**: on `/admin/trips.html` the **Forwarded emails** section, opened, lists (j)'s row with its booking linked to the trip, **Imported** and **Read again**; Read again asks "Read this email again? A new draft is added; the existing one stays.", and the row shows **Queued** (the server's real check can't find the test message in the mailbox, so it stays queued; the row is `requeued` with no booking, and the accepted booking is still on the trip); **Check now** answers with a result line (`ok` or `not-configured` on dev, or 409 "A check is already running" if the 5-minute run is going). Check now uses 1 of the server's 6-a-minute run limit, Read again 1 of its own 60-a-minute limit. The (j) row is deleted by id in `finally` as before → **(q) the refreshed Trips pages (#759)**, on its own page with tiles answered here: its own trip "E2E trip I20 q" (10–14 May 2099), made through the API with a flight 10 May 21:00 London → 11 May 08:00 Tokyo (a made-up reference, no seat), a stay 11–12 May and a tour 12–14 May with day lines, one date-only stay 12–13 May and a date-only farewell on the 14th, so the night of 13 May is open. At **phone width (390 × 844)** past trips are a folded `<details>` (`#trips-past`); on the trip page `#trip-lead` comes first (above the buttons and the gaps) with the flight as its card, its reference (`.trip-copy-ref`) with **Copy** and a `geo:` **Directions** link; with `navigator.clipboard.writeText` made to refuse, **Copy** selects the reference text and says "Selected", with no console error; the map is hidden and Leaflet not loaded until **Show map** (`#trip-show-map`), then the map shows with its tiles and the button reads "Hide map". At **planning width (1280 × 900)** the map's left edge is right of the timeline's right edge; `#trip-gaps` holds exactly "No stay booked for the night of Wed 13 May" and "E2E flight to Tokyo has no seat yet"; `#trip-glance` shows "Nights booked: 3 of 4"; a transport booking added through the form with coach 7 and seat 12A saves both in `details` and the timeline shows "Coach 7 · Seat 12A"; on `/admin/trips.html` the trip's card in `#trips-grid` has the **Upcoming** pill and the counts "1 Flight", "1 Transport", "1 Stay", "1 Tour". The trip is then deleted and checked gone by listing (and deleted in `finally` if a step failed); no console errors |

Test records are prefixed `[E2E]` (tags included) and cleaned up through the API at the start and end of each run. Cleanup is also attempted on failure to avoid data pollution.

**Failure policy: hard-fail.** An assertion failure rolls the deploy back (same as Vitest). If Puppeteer fails to launch (e.g. missing Chromium), the test is skipped with a warning and the deploy proceeds.

Machine-parseable summary:

```text
[admin-e2e] status=OK tests=5 passed=5 failed=0
```

Run manually:

```bash
cd ~/MyPortfolioSite-dev
docker compose -f docker-compose.yml exec -T \
  -e JWT_SECRET="$(grep JWT_SECRET .env | cut -d= -f2)" \
  backend npm run test:admin-e2e -- https://nginx:3001
```

### When to run

- Automatically: every dev/prod deploy
- Manually after any change to `resources/js/error-logger.js` or `backend/routes/debug.js`
- Manually after adding or moving any external resource (script, style, font, image, API origin) — verifies the CSP allowlist update is correct
- Run the admin E2E scan after any change to the admin travel form or any new external fetch:

  ```bash
  cd ~/MyPortfolioSite-dev
  # JWT_SECRET comes from the container's own environment: never pass it with -e (#681)
  docker compose -f docker-compose.yml exec -T backend npm run test:admin-e2e-csp -- https://nginx:3001
  ```

---

## Fallback: Local Testing (Windows)

If you cannot access the dev server, you can still validate code changes locally with the test suite and smoke tests.

### Capturing Test Output

Test output is verbose and scrolls quickly. There are two patterns depending on context:

### Ad-hoc commands — use `Tee-Object`

Pipe any command through `Tee-Object` to write output to a timestamped file **and** keep it visible in the terminal simultaneously:

```powershell
. scripts\dev\dev-local.ps1 test | Tee-Object -FilePath "test-results\run-$(Get-Date -Format 'yyyyMMdd-HHmmss').txt"
```

### Regression smoke tests

Regression tests run automatically at the end of every deploy (inside `deploy.sh`). They are defined in `scripts/tests/test-regression.sh` and execute on the server against the live site. On failure, each test prints `[FAIL] <name> — Expected N got M | body: ...` or `| curl error: ...` for connection-level failures.

To skip regression tests during a quick iteration deploy, or suppress verbose step output:

```powershell
.\scripts\deploy\dev-deploy.ps1 -SkipRegression $true              # skip regression tests only
.\scripts\deploy\dev-deploy.ps1 -SkipBrowser $true                 # skip the browser suites (#742, dev only; saves the most time)
.\scripts\deploy\dev-deploy.ps1 -SkipVitest $true                  # skip the backend tests (#742, dev only)
.\scripts\deploy\dev-deploy.ps1 -Quiet $true                       # suppress verbose logs; show only checkpoints + report
.\scripts\deploy\dev-deploy.ps1 -Quiet $true -SkipRegression $true # both

.\scripts\deploy\prod-deploy.ps1 -SkipRegression $true
.\scripts\deploy\prod-deploy.ps1 -Quiet $true
```

A deploy that skipped any tests says so in its report, push and history, and is not saved as the rollback target (#742). `bash scripts/tests/test-deploy-skip-tests.sh` checks which suites each flag leaves out (expect `Passed: 8  Failed: 0`).

In quiet mode, `dinfo`/`dok`/`dsection` output is suppressed on-screen. Warnings, errors, rollback events, and the final deploy report always print regardless.

To run them manually on the server:

```bash
bash ~/MyPortfolioSite-dev/scripts/tests/test-regression.sh \
  --base-url https://dev.andykeys.me:3001 \
  --resolve dev.andykeys.me:3001:127.0.0.1 \
  --compose-file ~/MyPortfolioSite-dev/docker-compose.yml \
  --service backend \
  --insecure
```

### Deploy report

Every deploy ends with a structured report block that collects all `[deploy:*]` checkpoint lines. The three test suites report in a consistent shape — each tagged with `suite=backend|frontend|regression` and normalised `tests/passed/failed` counts (CSP scans keep their native `pages`/`interactions`/`violations` metrics, since a violation isn't a 1:1 test):

```text
╔════════════════════════════════════════════════════════════════════════════╗
║  Deploy Report — dev — 2026-05-17 13:30:00                                 ║
╠════════════════════════════════════════════════════════════════════════════╣
║  [deploy:preflight] status=ok tools=docker git curl openssl                ║
║  [deploy:git] status=updated branch=feat/x pre=abc1234 sha=def5678         ║
║  [deploy:compose] status=ok service=backend                                ║
║  [deploy:health] status=ok url=https://dev.andykeys.me:3001/api/h… attem… ║
║  [deploy:vitest] suite=backend status=ok tests=94 passed=94 failed=0       ║
║  [deploy:error-logger] suite=frontend status=ok tests=4 passed=4 failed=0  ║
║  [deploy:error-logger-contracts] suite=frontend status=ok tests=10 pas…    ║
║  [deploy:csp-violations] suite=frontend status=ok pages=6 violations=0     ║
║  [deploy:admin-e2e] suite=frontend status=ok tests=5 passed=5 failed=0      ║
║  [deploy:admin-e2e-csp] suite=frontend status=ok interactions=4 violat…    ║
║  [deploy:regression] suite=regression status=ok tests=13 passed=13 fai…    ║
║  [deploy:summary] status=ok env=dev branch=feat/x sha=def5678              ║
╚════════════════════════════════════════════════════════════════════════════╝
```

The suites are grouped under labelled section headers in the verbose log: **Backend tests — Vitest**, **Frontend tests — error-logger (browser)**, **Frontend scans — CSP**, and **Regression tests — HTTP smoke suite**. The regression script still prints its own detailed `[regression]` line to the full log; the report summarises it as a normalised `[deploy:regression]` checkpoint.

This block is the canonical answer to "what happened?" — paste it into PR comments or AI prompts. Full verbose output is still written to the log file.

### PR smoke tests

Every PR that touches backend code should also have a `Test-PR<N>.ps1` script covering the new or changed endpoints. These still run from Windows against the dev server:

```powershell
# Output goes to console AND test-results\PR<N>-<timestamp>.txt automatically
.\scripts\tests\Test-PR<N>.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure
```

### Setup (one-time)

Create the `test-results\` folder if it doesn't exist. It is gitignored so logs never get committed:

```powershell
New-Item -ItemType Directory -Force -Path test-results
```

### PR Smoke Tests (Fallback)

If you're testing locally without access to the dev server, every PR that touches backend code should still be covered by a `Test-PR<N>.ps1` script before requesting review:

```powershell
. scripts\tests\Test-PR<N>.ps1
```

The regression baseline is now handled server-side by `test-regression.sh` as part of the dev/prod deploys. PR-specific scripts should focus only on the endpoints and behaviour introduced or changed by the PR.

### What each script covers

| Script | Purpose |
|---|---|
| `test-regression.sh` | Stable always-run baseline: core public endpoints, key auth checks (scoped test-runner token, #615), 404 handler, `sw.js` carrying the site's deploy version with `no-cache` and the manifest's type and `start_url` (#549, logs the deploy-report row `[deploy:sw] version=… site_version=… status=ok|mismatch`) — runs server-side post-deploy |
| `Test-PR<N>.ps1` | Endpoints and behaviour introduced or changed by PR #N only — run from Windows when dev server access is available or as a local fallback |

### Script template — Test-PR\<N\>.ps1

When creating a `Test-PR<N>.ps1` script for a new PR, place it in `scripts/tests/` and use this as the starting point. The key requirements are:

1. **`Start-Transcript` / `Stop-Transcript`** — output always captured without the caller needing flags
2. **Auto-mint a test-runner token** in the container (`node scripts/mint-test-token.js`, #615) — no hardcoded secrets; admin-only routes take `-Token`
3. **`$PSScriptRoot '../..' 'test-results'`** path — resolves correctly from `scripts/tests/`
4. **All POST bodies** use `@{} | ConvertTo-Json -Compress` — avoids PowerShell/curl escaping failures on Windows

```powershell
#Requires -Version 5.1
param(
    [string]$Token      = '',
    [string]$BaseUrl    = 'http://localhost',
    [switch]$SkipVitest
)

# Output capture — console AND timestamped file
$resultsDir = Join-Path $PSScriptRoot '..' '..' 'test-results'
if (-not (Test-Path $resultsDir)) {
    New-Item -ItemType Directory -Force -Path $resultsDir | Out-Null
}
$timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$logFile   = Join-Path $resultsDir "PR<N>-$timestamp.txt"
Start-Transcript -Path $logFile -Append | Out-Null

# Auto-mint a test-runner token if not provided (#615): posts and travel only,
# dev only. For admin-only routes pass -Token (the admin JWT from the browser's
# localStorage.adminToken) instead; never sign one with JWT_SECRET.
if (-not $Token) {
    try {
        $generated = docker compose exec -T backend node scripts/mint-test-token.js 2>$null
        $generated = ($generated | Where-Object { $_ -match '^eyJ' } | Select-Object -Last 1)
        if ($generated) { $Token = $generated.Trim() }
    } catch {}
}

$pass = 0; $fail = 0; $skip = 0; $results = @()

function Test-Endpoint {
    param(
        [string]$Name,
        [string]$Method,
        [string]$Url,
        [string]$Body       = '',
        [string[]]$Headers  = @(),
        [int]$ExpectStatus,
        [string]$ExpectBody = '',
        [bool]$RequiresAuth = $false
    )
    if ($RequiresAuth -and -not $Token) {
        Write-Host "  [SKIP] $Name (no token available)" -ForegroundColor DarkYellow
        $script:skip++
        $script:results += [PSCustomObject]@{ Result = 'SKIP'; Name = $Name; Detail = 'No token' }
        return
    }
    $curlArgs = @('-s', '-o', 'tmp_body.txt', '-w', '%{http_code}', '-X', $Method)
    foreach ($h in $Headers) { $curlArgs += @('-H', $h) }
    if ($Body) { $curlArgs += @('-d', $Body) }
    $curlArgs += $Url
    $statusCode = curl.exe @curlArgs
    $bodyText   = if (Test-Path tmp_body.txt) { Get-Content tmp_body.txt -Raw } else { '' }
    if (Test-Path tmp_body.txt) { Remove-Item tmp_body.txt -Force }
    $passed = ([int]$statusCode -eq $ExpectStatus) -and ((-not $ExpectBody) -or ($bodyText -like "*$ExpectBody*"))
    if ($passed) {
        Write-Host "  [PASS] $Name" -ForegroundColor Green
        $script:pass++
        $script:results += [PSCustomObject]@{ Result = 'PASS'; Name = $Name; Detail = "$statusCode" }
    } else {
        $detail = "Expected $ExpectStatus got $statusCode"
        if ($bodyText -notlike "*$ExpectBody*") { $detail += " | body: $($bodyText.Trim())" }
        Write-Host "  [FAIL] $Name — $detail" -ForegroundColor Red
        $script:fail++
        $script:results += [PSCustomObject]@{ Result = 'FAIL'; Name = $Name; Detail = $detail }
    }
}

Write-Host ""
Write-Host ("═" * 54) -ForegroundColor Cyan
Write-Host "  PR #<N> Test Run — $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')" -ForegroundColor Cyan
Write-Host "  Base URL : $BaseUrl"
Write-Host "  Token    : $(if ($Token) { 'auto-generated from container' } else { 'not available (auth tests skipped)' })"
Write-Host "  Log file : $logFile"
Write-Host ("═" * 54) -ForegroundColor Cyan

# --- add Test-Endpoint calls here (new/changed endpoints for this PR only) ---
# Do NOT duplicate checks already covered by test-regression.sh

Write-Host ""
Write-Host ("═" * 54) -ForegroundColor Cyan
Write-Host "  PASSED : $pass" -ForegroundColor Green
if ($skip -gt 0) { Write-Host "  SKIPPED: $skip" -ForegroundColor DarkYellow }
Write-Host "  FAILED : $fail" -ForegroundColor $(if ($fail -gt 0) { 'Red' } else { 'Green' })
Write-Host ("═" * 54) -ForegroundColor Cyan
Write-Host "  Full log: $logFile" -ForegroundColor DarkGray
Write-Host ""

Stop-Transcript | Out-Null
if ($fail -gt 0) { exit 1 } else { exit 0 }
```

Name the script `scripts/tests/Test-PR<N>.ps1` and replace the two `<N>` placeholders.

---

## Test Structure

All test files live under `backend/tests/`, mirroring the source structure.

```text
backend/
└── tests/
    ├── setup/       ← Blocks real email and network calls (runs before every file)
    ├── middleware/  ← Validation, error handler, user resolution
    ├── routes/      ← One or more files per route module
    ├── utils/       ← Helpers: email, metrics, migrations, deploy logs, scheduler…
    ├── workers/     ← Media processor (faked and real sharp/ffmpeg)
    ├── db/          ← Real PostgreSQL (`vitest.db.config.js`; see Workspace tests above)
    └── e2e/         ← Playwright specs (not part of `npm test`)
```

New test files should follow the same path convention: `tests/<layer>/<source-file>.test.js`.

---

## What Is Tested

### Priority 1 — Validation middleware (`validate.test.js`)

Unit tests for every Zod schema exported from `middleware/validate.js`. Each schema is tested with:

- A valid input that should pass through with `next()` called
- Invalid inputs that should return `400 { error }` with a meaningful message
- Coercion and default behaviour (e.g. lat/lng string → number, `body_markdown` defaulting to `''`)

### Priority 2 — Route integration tests

Mounts each router against the full Express app via Supertest with the `pg` pool mocked. Verifies:

- `401` is returned for missing or invalid JWT on all protected routes
- `400` is returned with the correct `{ error }` shape when required fields are missing
- The DB query spy is **not** called when validation rejects a request (proves validation fires before DB)

### Priority 3 — Error handler (`errorHandler.test.js`)

- Returns `{ error }` JSON with the correct status code
- Respects `err.status` and `err.statusCode`
- Falls back to 500 when no status is set
- Skips error logging when `NODE_ENV=test`
- Passes the error on without responding if `res.headersSent` is true

---

## What Is Intentionally Not Tested

| Area | Reason |
|---|---|
| WebAuthn passkey registration/login | Requires a real browser authenticator; the `@simplewebauthn/server` library call is mocked at the boundary |
| Email delivery | Tests never send real mail; transports are mocked. The post-deploy email on prod checks real delivery |
| Contact form in local dev | When `SMTP_HOST`/`SMTP_USER`/`SMTP_PASS` are not set, the route logs the submission to the backend console and returns `{ success: true }` — no email is sent. This is the expected behaviour in the Docker dev environment; the form UI will appear to succeed. Check the backend container logs (`docker compose logs backend`) to see the submitted values. |
| Database queries | Integration tests mock the pg pool; real DB behaviour is covered by manual smoke testing against the dev Docker DB |
| Frontend JavaScript (unit/integration) | Out of scope for the backend suite; JS runtime errors on public pages are caught by `public-pages.spec.js` (Playwright, runs every deploy) |

---

## Adding New Tests

When adding a new route or middleware:

1. Create `backend/tests/<layer>/<filename>.test.js`
2. Mock `pg` at the top of the file with `vi.mock('pg', ...)`
3. Import `createApp` from `../../app.js` and pass it to `supertest()`
4. Use `jwt.sign({ userId: 'test-user' }, process.env.JWT_SECRET, ...)` for authenticated requests — `JWT_SECRET` is injected by `vitest.config.js`
5. Run `. scripts\dev\dev-local.ps1 test` to verify

> **Vitest 5 defaults (#707).** Mock call history is cleared before every test (`clearMocks` is on by default), so assert on calls made inside the test itself, not in `beforeAll` or at module top level; implementations set with `mockImplementation` are kept. `vi.mock`, `vi.unmock` and `vi.hoisted` must sit at the top level of the file: inside a function, `describe` or test they throw (`vi.doMock` is fine anywhere). Always `await` `.resolves` / `.rejects`, since an unawaited one now fails the test.

### Test file template

```js
import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import jwt     from 'jsonwebtoken';
import { createApp } from '../../app.js';

vi.mock('pg', () => {
  const query = vi.fn().mockResolvedValue({ rows: [] });
  const Pool  = vi.fn(() => ({ query }));
  return { default: { Pool }, Pool };
});

const app = createApp();

function makeToken() {
  return jwt.sign({ userId: 'test-user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
}

describe('GET /your-route', () => {
  it('returns 401 without JWT', async () => {
    const res = await request(app).get('/your-route');
    expect(res.status).toBe(401);
  });
});
```

---

## CI

GitHub Actions does not run the Vitest suite. `.github/workflows/ci.yml` is disabled (manual trigger only) because the suite runs inside the deployed container on every deploy (#270).

These checks do run on GitHub:

| Workflow | What it does |
|---|---|
| CodeQL | Security analysis on every PR |
| `deploy-scripts.yml` | Deploy rollback and log rotation tests, on PRs touching deploy scripts |
| `vendor-sync.yml` | Checks vendored frontend libraries match their npm packages |
