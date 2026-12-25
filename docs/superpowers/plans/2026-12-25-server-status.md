# Server status: scheduled jobs and storage (#606, #534) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show in the admin portal whether each scheduled job last ran and worked, how much space the server is using, warn on the dashboard when anything is wrong, and stop Deploy from queuing requests when the deploy daemon is not running.

**Architecture:** Host-side jobs write small JSON status files into `~/logs` (already mounted read-only in the backend at `/app/logs`). Two backend modules read those files, the deploy queue folder, the served TLS certificate, the filesystem and the database, and turn them into `ok` / `fail` / `unknown` rows with the age worked out at request time. Two admin-only routes serve them; the Stats page renders the details and the dashboard shows a warning line when anything fails. Nothing is changed or started from the portal.

**Tech Stack:** Bash (host scripts), Node 26 / Express 5 ES modules, `node:fs/promises` (`statfs`, `stat`, `readdir`), `node:tls`, PostgreSQL, Vitest + supertest, vanilla JS, Puppeteer admin E2E.

**Spec:** GitHub issues #606 (scheduled job status, deploy refuses when the daemon is down) and #534 (storage details). Read both: `gh api repos/AndyRKeys/MyPortfolioSite/issues/606 --jq .body`, same for 534. **#605 is out of scope** (decided 2026-12-25): the AI drafts row shows only what the configuration says today.

## Global Constraints

- **Read-only.** No route changes, starts or schedules any job. No new Docker mounts: the backend reads `/app/logs` (read-only), `/deploy-queue`, `/app/uploads` and the database only.
- **Missing information is never success.** A missing, unreadable or malformed status file gives `state: 'unknown'` (grey), never `ok`.
- States: `ok` (green), `fail` (red), `unknown` (grey), `off` (neutral: deliberately switched off, e.g. AI drafts with `AI_BLOG_SCHEDULE=off`). Only `fail` triggers the dashboard warning.
- Thresholds (exact, in `backend/utils/constants.js`): `JOB_BACKUP_MAX_AGE_MS = 26 * 60 * 60 * 1000`, `JOB_CERT_WARN_DAYS = 14`, `JOB_DAEMON_STALE_MS = 5 * 60 * 1000`, `JOB_QUEUE_STUCK_MS = 2 * 60 * 1000`, `JOB_DEV_CERT_MAX_AGE_MS = 26 * 60 * 60 * 1000`, `STORAGE_CACHE_MS = 5 * 60 * 1000`.
- Ages are worked out on the server at request time from the status file's own `finished_at`, so a job that stopped running turns red.
- Status files are written **atomically** (write `<name>.tmp`, then `mv`) on **every** run, including failed ones, and contain no secrets, no credentials and no `.env` values.
- Routes: `GET /api/stats/jobs` and `GET /api/stats/storage`, rate limiter (`statsRateLimit`) **before** `authenticate`, 401 without an admin JWT, `Cache-Control: no-store`.
- **Deploy daemon liveness** uses the existing heartbeat: `/deploy-queue/.daemon-features`, refreshed every 10 s by `deploy-daemon.sh` (`backend/utils/deployQueue.js:62-120`). **Ruling:** no new `.daemon-heartbeat` file (the issue suggested one before #616 added this heartbeat). Cost if wrong: a daemon older than #616 reads as "not running"; the installed daemon is from #652, so none is in use.
- Deploy refusal: `POST /api/deploy` and `POST /api/deploy/rollback` answer **503** `{ error: 'Deploy daemon not running: nothing would process this deploy' }` and write nothing to the queue when the heartbeat file is missing or older than `JOB_DAEMON_STALE_MS`; log `[deploy] refused reason=daemon-not-running heartbeat_age=<seconds|missing>`.
- On dev the backup row is titled `Prod backup` with the note `Covers prod only` (dev and prod share `~/logs`).
- Logging: every route and module logs its outcome with an `[area]` prefix and the reason for every `unknown`/`fail` row (job name, reason code), never file contents beyond those codes.
- Rendering: `escapeHtml` on every interpolated value; no inline styles (strict CSP): disk usage uses a `<meter>` element, not a styled bar.
- Commit footer on every commit:
  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_01HUDxquvo3aj5HqQddbfnJw
  ```

## Review Focus

1. **Status file half-written or garbage** (truncated JSON, wrong types, a future `finished_at`): row is `unknown` with reason `unreadable`, never `ok`. Task 2 tests it.
2. **Backup "succeeded" but long ago:** `result: 'ok'` with `finished_at` 27 h old is `fail` with reason `stale`. Task 2 tests it.
3. **Clock skew / the heartbeat file's mtime in the future** (container vs host): treat an age below `-60 s` as `unknown`, not fresh. Task 2 and Task 3 test it.
4. **TLS check hangs or nginx is down:** 5 s timeout, row `unknown` with reason `unreachable`; the rest of `/api/stats/jobs` still answers. Task 2 tests it.
5. **Huge uploads folder:** the size walk is cached `STORAGE_CACHE_MS` and never follows symlinks; an unreadable entry is skipped and counted (`skipped`), not fatal. Task 4 tests it.

---

### Task 1: Host scripts write status files

**Files:**
- Modify: `scripts/backup/db-backup.sh` (in `on_exit`, so failed runs write too)
- Modify: `scripts/infra/dev-cert.sh` (the `renew` path, after `report_expiry`)
- Test: `scripts/tests/test-backup.sh`, `scripts/tests/test-dev-cert.sh`
- Modify: `docs/BACKUP.md` (new section "Status on the admin Stats page": file, fields, how the panel reads it, prod-only)

**Interfaces:**
- Produces `~/logs/backup-status.json` (path overridable by `BACKUP_STATUS_FILE` for tests):
  ```
  { "version": 1, "job": "backup", "finished_at": "<ISO UTC>", "result": "ok"|"failed",
    "failed_parts": "<FAILED_PARTS or ''>", "exit_code": <int>,
    "db_bytes": <int|null>, "uploads_bytes": <int|null>, "uploads_files": <int|null>,
    "backup_dir_bytes": <int|null>, "backup_files": <int|null>, "disk_free_bytes": <int|null> }
  ```
  `db_bytes` / `uploads_bytes` = sizes of this run's final files (null when that part failed); `uploads_files` = entries in this run's uploads archive (`tar -tzf … | wc -l`, null on failure); `backup_dir_bytes` (`du -sb`), `backup_files` (count of `portfolio-*` + `uploads-*`), `disk_free_bytes` (`df -PB1`) for `BACKUP_DIR`.
- Produces `~/logs/dev-cert-status.json` (overridable by `DEV_CERT_STATUS_FILE`):
  ```
  { "version": 1, "job": "dev-cert-renew", "finished_at": "<ISO UTC>", "result": "ok"|"failed",
    "days_left": <int|null>, "reason": "<short code, e.g. certbot, install, served, expiry-warn, ''>" }
  ```
  `result: 'failed'` when renew fails or `report_expiry` reports `warn`/`failed`.
- Both written to `<file>.tmp` then `mv -f`; the scripts never fail because the status file can't be written (log `WARN status file not written` and carry on with the original exit code).

- [ ] **Step 1: Write failing shell tests.** In `test-backup.sh`: a good run writes `backup-status.json` with `result":"ok"`, numeric `db_bytes`, `uploads_files` equal to the stub archive's entry count, `exit_code: 0`; a run with the DB dump failing writes `result":"failed"`, `failed_parts` containing `db`, `db_bytes: null`, non-zero `exit_code`; no `*.tmp` left behind; the file contains none of the stub `.env` values (seed a fake `DB_PASSWORD=sekret` and assert `sekret` is absent). In `test-dev-cert.sh`: renew success writes `result":"ok"` with `days_left`; certbot failure writes `result":"failed"`, `reason":"certbot"`.
- [ ] **Step 2: Run to verify they fail:** `bash scripts/tests/test-backup.sh; bash scripts/tests/test-dev-cert.sh` → new assertions FAIL (file missing).
- [ ] **Step 3: Implement** a small `write_status_json` helper in each script (no shared lib exists for these two; keep each self-contained, plain `printf` with values that are only numbers, ISO times and fixed codes, so no JSON escaping is needed).
- [ ] **Step 4: Run to verify they pass**, plus `bash -n` on both scripts.
- [ ] **Step 5: Update `docs/BACKUP.md`**, then commit:
  ```bash
  git add scripts/backup/db-backup.sh scripts/infra/dev-cert.sh scripts/tests/test-backup.sh scripts/tests/test-dev-cert.sh docs/BACKUP.md
  git commit -m "feat(ops): backup and dev cert renew write status files (#606)"
  ```

---

### Task 2: Job status module and `GET /api/stats/jobs`

**Files:**
- Create: `backend/utils/jobStatus.js`
- Modify: `backend/utils/constants.js` (thresholds from Global Constraints)
- Modify: `backend/routes/stats.js` (new route)
- Test: `backend/tests/utils/jobStatus.test.js`, `backend/tests/routes/stats-jobs.test.js`

**Interfaces:**
- Consumes: Task 1's two JSON files; `DAEMON_FEATURES_FILE` and the queue dir helper from `backend/utils/deployQueue.js`; `process.env.AI_BLOG_SCHEDULE`, `SITE_HOST`, `DEPLOY_ENV`.
- Produces:
  - `export const JOB_ROW = { state, reason, ... }` shape, documented in the module: `{ id, label, state: 'ok'|'fail'|'unknown'|'off', reason: string, lastRunAt: string|null, details: object }`
  - `export async function readJobStatuses({ now = Date.now(), logsDir = '/app/logs', queueDir, certProbe = probeServedCert, env = process.env } = {}) -> Promise<{ env, generatedAt, anyFailed: boolean, jobs: JobRow[] }>`
  - `export async function readDaemonLiveness({ now, queueDir }) -> { running: boolean, heartbeatAgeSeconds: number|null, queued: number, oldestQueuedSeconds: number|null, reason: string }` (Task 3 reuses it)
  - `export function probeServedCert({ host, port, servername, timeoutMs = 5000 }) -> Promise<{ validTo: string, daysLeft: number }>` using `tls.connect` with `rejectUnauthorized: false` (expiry only), rejecting on timeout.
  - `GET /api/stats/jobs` → 200 with `readJobStatuses()` result.

Rows, in this order (ids exact):

| id | label | ok | fail | unknown | off |
|---|---|---|---|---|---|
| `backup` | `Prod backup` (+ `details.note = 'Covers prod only'` when `DEPLOY_ENV=dev`) | result ok and age ≤ 26 h | result failed (`reason: 'failed'`, `details.failedParts`) or age > 26 h (`'stale'`) | file missing (`'missing'`) / unreadable (`'unreadable'`) | — |
| `ai-drafts` | `AI blog drafts` | never (no result recorded until #605) | — | valid cron in `AI_BLOG_SCHEDULE`: `reason: 'no-result-recorded'`, `details.schedule` | `AI_BLOG_SCHEDULE` empty/`off`/invalid (`details.schedule` raw value only when it is a valid cron) |
| `tls-cert` | `TLS certificate` | days left ≥ 14 | days left < 14 (`'expiring'`) | probe failed (`'unreachable'`) | — |
| `monitor` | `Server health monitor` | `monitor.log` modified ≤ 26 h ago | — | missing (`'not-installed'`) or older (`'stale'`; grey, because installing it is a separate decision per #606) | — |
| `deploy-daemon` | `Deploy daemon` | heartbeat fresh and no request older than 2 min | heartbeat missing/older than 5 min (`'not-running'`) or a request waiting > 2 min (`'queue-stuck'`) | queue dir missing (`'no-queue'`) | — |
| `dev-cert` | `Dev certificate renewal` (dev only: row omitted when `DEPLOY_ENV` is not `dev`) | result ok, age ≤ 26 h, days_left ≥ 14 | failed / stale / days_left < 14 | missing / unreadable | — |

TLS probe target: host `nginx` (compose service), port `3001` when `DEPLOY_ENV=dev`, else `443`, `servername: SITE_HOST`.

- [ ] **Step 1: Write failing module tests** (temp `logsDir` and `queueDir` per test, fixed `now`, stub `certProbe`): one test per table cell above; plus Review Focus 1 (truncated JSON, `result: 'maybe'`, `finished_at` 2 h in the future → `unknown`/`unreadable`), 2 (ok but 27 h → `fail`/`stale`), 3 (`.daemon-features` mtime 10 min in the future → deploy-daemon `unknown`, reason `clock-skew`), 4 (`certProbe` rejects → `tls-cert` `unknown`/`unreachable` and the other rows still present); `anyFailed` true iff some row is `fail`; `readDaemonLiveness` counts only `*.json`/`*.opts` trigger files, not dotfiles.
- [ ] **Step 2: Write failing route tests** (pattern: `backend/tests/routes/ai-lab.test.js`, mocked pool/audit, `vi.mock('../../utils/jobStatus.js')`): 401 without JWT; 200 shape with JWT; `Cache-Control: no-store`; a rejected `readJobStatuses` → 500 `{ error: 'Could not read job status' }` and logged.
- [ ] **Step 3: Run to verify they fail** (from `backend/`): `docker run --rm -u $(id -u):$(id -g) -e HOME=/tmp -v "$PWD":/w -w /w node:26-bookworm-slim sh -c 'npm ci --ignore-scripts --no-audit --no-fund >/dev/null 2>&1; npx vitest run tests/utils/jobStatus.test.js tests/routes/stats-jobs.test.js'` → FAIL (module missing). Afterwards `rm -rf node_modules`.
- [ ] **Step 4: Implement** the constants, module and route. Log once per request: `logger.info({ anyFailed, states: { backup: 'ok', … } }, '[stats/jobs] served')`, and `logger.warn({ job, reason }, '[stats/jobs] job not ok')` per `fail`/`unknown` row.
- [ ] **Step 5: Run to verify they pass**, then `npx vitest run tests/routes` the same way.
- [ ] **Step 6: Commit**
  ```bash
  git add backend/utils/jobStatus.js backend/utils/constants.js backend/routes/stats.js backend/tests/utils/jobStatus.test.js backend/tests/routes/stats-jobs.test.js
  git commit -m "feat(stats): scheduled job status endpoint (#606)"
  ```

---

### Task 3: Deploy refuses when the daemon is not running

**Files:**
- Modify: `backend/routes/deploy.js` (`POST /` ~line 434, `POST /rollback` ~line 479, `GET /status` response)
- Modify: `resources/js/admin/deploy.js` (warning beside the Deploy button, button disabled)
- Modify: `admin/deploy.html` only if a container element for the warning is needed
- Test: the existing deploy route test file (`ls backend/tests/routes | grep -i deploy`), `backend/scripts/tests/test-admin-e2e.js`
- Modify: `docs/RUNBOOK.md` (Deploy daemon section: what the 503 means and how to restart the daemon)

**Interfaces:**
- Consumes: `readDaemonLiveness` from Task 2.
- Produces: `GET /api/deploy/status` gains `daemon: { running, heartbeat_age_seconds, reason }`; `POST /api/deploy` and `/rollback` → 503 `{ error: 'Deploy daemon not running: nothing would process this deploy' }` when `running` is false, with nothing written to the queue.

- [ ] **Step 1: Write failing route tests:** no `.daemon-features` → deploy 503, rollback 503, queue dir still empty, warn logged with `reason=daemon-not-running heartbeat_age=missing`; heartbeat 6 min old → 503 with `heartbeat_age=360`; heartbeat 5 s old → deploy queues exactly as before (existing tests keep passing, so add a fresh `.daemon-features` to their setup where they need it); `/status` includes `daemon.running`.
- [ ] **Step 2: Write failing E2E check:** with `/api/deploy/status` stubbed to `daemon: { running: false, reason: 'not-running' }`, `#deploy-btn` is disabled and the page shows `Deploy daemon not running: nothing would process this deploy`; with `running: true` the existing deploy checks still pass. Read how the E2E stubs deploy status today (`test-admin-e2e.js` ~lines 198-270) and follow it.
- [ ] **Step 3: Run route tests to verify they fail** (Task 2's command with the deploy test file); `node --check backend/scripts/tests/test-admin-e2e.js`.
- [ ] **Step 4: Implement** the refusal (check liveness before any queue write, in both routes) and the page warning.
- [ ] **Step 5: Run to verify they pass**, plus the full `tests/routes`.
- [ ] **Step 6: Update `docs/RUNBOOK.md`**, then commit:
  ```bash
  git add backend/routes/deploy.js resources/js/admin/deploy.js admin/deploy.html backend/tests/routes backend/scripts/tests/test-admin-e2e.js docs/RUNBOOK.md
  git commit -m "feat(deploy): refuse deploys when the daemon is not running (#606)"
  ```

---

### Task 4: Storage module and `GET /api/stats/storage`

**Files:**
- Create: `backend/utils/storageStatus.js`
- Modify: `backend/routes/stats.js`, `backend/utils/constants.js` (`STORAGE_CACHE_MS`)
- Test: `backend/tests/utils/storageStatus.test.js`, `backend/tests/routes/stats-storage.test.js`

**Interfaces:**
- Consumes: Task 1's `backup-status.json` (via the same reader Task 2 uses: export `readStatusFile(path)` from `jobStatus.js` in Task 2 if not already exported, and reuse it here); `pool` from `backend/db/pool.js`.
- Produces:
  - `export async function readStorage({ uploadsDir = '/app/uploads', logsDir = '/app/logs', query = (sql) => pool.query(sql), now = Date.now() } = {}) -> Promise<Storage>`
    ```
    Storage = { env, generatedAt,
      disk: { totalBytes, usedBytes, freeBytes, usedPercent } | null,   // fs.statfs on uploadsDir
      database: { name, bytes } | null,                                 // SELECT current_database(), pg_database_size(current_database())
      uploads: { bytes, files, skipped } | null,                        // recursive walk, lstat, no symlink following
      backups: { bytes, files, latestAt, diskFreeBytes, ageSeconds } | null  // from backup-status.json (prod)
      errors: string[] }                                                // part ids that failed, e.g. ['database']
    ```
  - `GET /api/stats/storage` → 200 `Storage & { cached: boolean }`, cached `STORAGE_CACHE_MS`; each part fails on its own (`null` + listed in `errors`), the route never 500s for one failed part.
  - `export function resetStorageCache()` for tests.

- [ ] **Step 1: Write failing module tests** (temp dirs): uploads walk counts files and bytes in nested folders; a symlink to a big file outside the tree is not followed; an unreadable subfolder (chmod 000) increments `skipped` and the walk still returns; `statfs` failure → `disk: null`, `errors: ['disk']`; `query` rejects → `database: null`, `errors` includes `database`; backups from a fixture status file, missing file → `backups: null` (not an error, prod-only data).
- [ ] **Step 2: Write failing route tests:** 401 without JWT; 200 shape; second call within 5 min `cached: true` and the module called once; `no-store`.
- [ ] **Step 3: Run to verify they fail**, **Step 4: Implement**, **Step 5: Run to verify they pass** (Task 2's command with these files). Log `logger.info({ errors, cached, uploadsFiles, skipped }, '[stats/storage] served')`.
- [ ] **Step 6: Commit**
  ```bash
  git add backend/utils/storageStatus.js backend/utils/jobStatus.js backend/routes/stats.js backend/utils/constants.js backend/tests/utils/storageStatus.test.js backend/tests/routes/stats-storage.test.js
  git commit -m "feat(stats): server storage endpoint (#534)"
  ```

---

### Task 5: Stats page panels, dashboard warning, E2E, smoke test, docs

**Files:**
- Modify: `admin/stats.html` (two new `admin-card`s after "Request metrics": `#jobs-card` "Scheduled jobs", `#storage-card` "Storage")
- Modify: `resources/js/admin/stats.js` (render both; keep `initStats()` the entry point)
- Modify: `admin/index.html` + `resources/js/admin.js` (dashboard warning)
- Modify: `resources/css/styles.css` only for state colours via classes (`.job-state-ok`, `.job-state-fail`, `.job-state-unknown`, `.job-state-off`), next to existing stat styles
- Modify: `backend/scripts/tests/test-admin-e2e.js`
- Create: `scripts/tests/Test-PR<N>.ps1` (N = predicted PR number: newest issue/PR + 1 at the time)
- Modify: `docs/TESTING.md`, `docs/RUNBOOK.md` (where the panel is and what each red means), `docs/CHANGELOG.md` (Unreleased → Added: `#606` and `#534` entries)

**Interfaces:**
- Consumes: `GET /api/stats/jobs` (Task 2), `GET /api/stats/storage` (Task 4).
- Produces: page ids used by the E2E (exact): `#jobs-table`, rows `tr[data-job="<id>"]` with a `.job-state-<state>` badge whose text is `OK` / `Failed` / `No information` / `Off`; `#storage-disk` containing a `<meter>`; `#storage-database`, `#storage-uploads`, `#storage-backups`; dashboard `#server-status-alert` (hidden unless `anyFailed`), text `Something needs attention: <labels of failed rows>`, linking to `/admin/stats.html`.

Sketch of the Stats page additions:
```
Scheduled jobs
  Job                       Status          Details                                   Last run
  Prod backup               OK              DB 12 MB · uploads 1.4 GB (312 files)     today 02:00
  AI blog drafts            No information  Schedule 59 23 * * * · result not recorded
  TLS certificate           OK              74 days left
  Server health monitor     No information  Not installed
  Deploy daemon             OK              Checked in 8 s ago · queue empty
Storage
  Server disk    [meter] 41% used · 1.1 TB free of 1.8 TB
  Database       portfolio_prod · 48 MB
  Uploads        1.4 GB · 3,120 files
  Backups (prod) 9.6 GB · 21 files · latest today 02:00 · 1.1 TB free
```
Byte figures human-readable (KB/MB/GB/TB, one decimal); reason codes mapped to plain words (`stale` → `Last run over 26 hours ago`, `not-running` → `Not checked in for over 5 minutes`, `queue-stuck` → `A deploy request has waited over 2 minutes`, `missing` → `No status file yet`, `unreadable` → `Status file unreadable`, `unreachable` → `Could not read the certificate`, `expiring` → `Under 14 days left`, `not-installed` → `Not installed`, `no-result-recorded` → `Result not recorded yet`, `clock-skew` → `Clock mismatch`).

- [ ] **Step 1: Write failing E2E checks** (stub both endpoints like the AI Lab stubs): a `fail` backup row shows `Failed` with its reason; a missing status shows `No information`, never `OK` (Review Focus 1 at the UI); `#server-status-alert` visible on the dashboard with the failed label; hidden when all rows are ok/unknown/off; a row label containing `<img src=x onerror=alert(1)>` renders as text (0 `img` elements in `#jobs-card`); `#storage-disk meter` exists; on a stubbed `env: 'dev'` the backup row shows `Covers prod only`.
- [ ] **Step 2: `node --check`** the changed JS; the E2E runs for real on the dev deploy.
- [ ] **Step 3: Implement** the HTML, JS (shared `formatBytes` in `resources/js/utils/` if none exists: check `grep -rn "formatBytes\|humanBytes" resources/js` first and reuse), CSS classes and dashboard alert. The dashboard fetch failing must not break the dashboard.
- [ ] **Step 4: Write the smoke test** (pattern `scripts/tests/Test-PR661.ps1` or the newest `Test-PR*.ps1`): both routes 401 without a token; with a token 200, `jobs` array with ids `backup`, `ai-drafts`, `tls-cert`, `monitor`, `deploy-daemon` (+ `dev-cert` on dev), storage keys present, `no-store`. Parse-check with the pwsh container.
- [ ] **Step 5: Update the docs**, then commit:
  ```bash
  git add admin/stats.html admin/index.html resources/js/admin/stats.js resources/js/admin.js resources/js/utils resources/css/styles.css backend/scripts/tests/test-admin-e2e.js scripts/tests/Test-PR*.ps1 docs/TESTING.md docs/RUNBOOK.md docs/CHANGELOG.md
  git commit -m "feat(admin): scheduled jobs and storage panels (#606, #534)"
  ```

## Rollout notes (for the PR)

- The backup status file appears only after the **prod** checkout has this code (release) and the 02:00 backup has run; until then the row shows `No information`, which is correct.
- The dev certificate status appears after the next 04:17 renew run from the dev checkout (or a manual `bash scripts/infra/dev-cert.sh renew`).
- The monitor row will show `Not installed` until #348/#370 decide on installing `monitor.sh`.
