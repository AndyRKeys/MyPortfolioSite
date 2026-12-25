# Backup and Recovery

The database and uploaded media are backed up daily on `ak-home-server` via cron. Offsite cloud sync is scaffolded (rclone → Backblaze B2) but **not currently configured** — local-only retention is the deliberate choice for now (see [Offsite sync](#offsite-sync-deferred)).

> ⚠️ **Nightly uploads archives made before release 2026-12-21 are empty** and cannot be used for a restore (#592). They hold only an empty `uploads/` folder. The prod volume then held one file, a photo on an unpublished test post, so nothing important was missed.

This document describes the automated flow, how to verify it, how to take ad-hoc backups, and how to restore.

---

## Automated daily backup

`scripts/backup/db-backup.sh` runs daily at 02:00 via user cron on `ak-home-server`:

```text
0 2 * * * /home/modnar3/MyPortfolioSite/scripts/backup/db-backup.sh >> /home/modnar3/backup.log 2>&1
```

What it does:

- Dumps `portfolio_prod` via `docker compose exec postgres pg_dump` (plain SQL, gzipped)
- Archives `/app/uploads` (the Docker volume `portfolio_prod_uploads_data`) from inside the `backend` container, so both containers must be running
- Checks each file before keeping it: the dump must end with pg_dump's "dump complete" marker, and the archive must be readable and contain files if the volume does
- Writes to `~/backups/prod/portfolio-YYYYMMDD-HHMMSS.sql.gz` and `uploads-YYYYMMDD-HHMMSS.tar.gz`. Paths inside the archive are relative to `/app/uploads` (`./original/…`)
- Logs the size and file count, the backup folder's total size, and free disk space
- Rotates: deletes files older than 7 days, but always keeps the latest three of each type, and only if the whole run succeeded (see [Rotation](#rotation))
- If rclone is configured, fires `offsite-sync.sh` in the background (currently a no-op — see [Offsite sync](#offsite-sync-deferred))

Log: `~/backup.log` — check here if a daily run appears to be missing.

### Rotation

A file is deleted only if it is older than 7 days **and** not one of the latest three of its type. DB dumps and uploads archives are counted separately, and "latest" goes by the timestamp in the filename.

The latest-three rule is there because age alone is not safe. The server was off from 30 July to 18 December 2026, and the first backup afterwards deleted every older one by age, leaving a single copy. Files without a standard `YYYYMMDD-HHMMSS` name are never counted or deleted.

### If a backup fails

The script exits 1, and the log says `ERROR` instead of `Backup complete.`:

```bash
# List failed runs and their reasons. No output means none are logged
grep '\[db-backup\] ERROR' ~/backup.log
```

- The database and uploads are independent. If one fails, the other is still saved.
- A failed part leaves no file, so any `portfolio-*` or `uploads-*` file written by this version is complete.
- Nothing is deleted after a failed run, so old backups build up until a run succeeds.
- An empty uploads volume is not an error. It is logged as `NOTE uploads: the volume is empty`, and older uploads archives are kept.
- If a file changes while it is being archived, `tar` reports an error and the uploads backup fails. Run the script again.
- Failures reach the log and the admin Stats page (see below). Nothing sends an alert.

### Status on the admin Stats page

At the end of every run, good or failed, the script writes `~/logs/backup-status.json` (#606). The backend reads it through its read-only `~/logs` mount and shows the **Prod backup** row on the admin Stats page, with a warning on the dashboard when it is red.

| Field | Meaning |
|---|---|
| `finished_at` | When the run ended (UTC) |
| `result` | `ok` or `failed` |
| `failed_parts` | `db`, `uploads`, both, or `setup` when it failed before backing anything up |
| `exit_code` | The script's exit code |
| `db_bytes`, `uploads_bytes` | Size of this run's dump and archive, `null` for a part that failed |
| `uploads_files` | Files in this run's uploads archive |
| `backup_dir_bytes`, `backup_files`, `disk_free_bytes` | Size of `~/backups/prod`, how many backups it holds, and free space on its disk |

- The row is red when the last run failed, or when it finished more than 26 hours ago, even if it worked. A missing or unreadable file shows "No information", never success.
- The file holds only numbers, a time and part names, never `.env` values. It is written to a temporary file and renamed, so a half-written file is never read.
- If the file can't be written, the backup carries on and logs `WARN status file not written`.
- Dev and prod share `~/logs`, so the dev Stats page shows the prod backup too, marked "Covers prod only".
- The script runs from the prod checkout, so the file only appears once this is released and the 02:00 backup has run.

### Disk use

Every uploads archive is a full copy, and photos and videos barely compress. Files are deleted once they are 8 full days old, so expect about 8 copies of the uploads volume on disk (never fewer than three once three exist). That was kept because it is simple and any single archive restores everything. If the volume grows to many GB (uploads can be 1 GB each), reduce the uploads retention or switch to incremental backups. The last lines of each run in `~/backup.log` show the current size and free space.

### Verify the cron is installed

```bash
crontab -l | grep db-backup
```

If empty, install:

```bash
(crontab -l 2>/dev/null; \
  echo "0 2 * * * /home/modnar3/MyPortfolioSite/scripts/backup/db-backup.sh >> /home/modnar3/backup.log 2>&1") \
  | crontab -
```

### Run an ad-hoc backup

Useful before a risky deploy, schema change, or content migration:

```bash
/home/modnar3/MyPortfolioSite/scripts/backup/db-backup.sh
```

This covers the database and uploads.

### Back up uploads manually

```bash
# Archive the uploads volume from the running prod backend (read-only)
docker compose -f ~/MyPortfolioSite/docker-compose.yml exec -T backend \
  tar czf - -C /app/uploads . > ~/backups/uploads-manual-$(date +%Y%m%d-%H%M%S).tar.gz

# Check the newest archive lists real files, not just folders
tar tzf "$(ls -t ~/backups/uploads-manual-*.tar.gz | head -1)"
```

Use this to keep an archive for longer than 7 days. These files sit outside `~/backups/prod/`, so the 7-day rotation does not delete them. Remove old ones yourself.

---

## What's backed up

| Asset | How | Where | Retention |
|---|---|---|---|
| `portfolio_prod` DB | `pg_dump` + gzip (daily cron) | `~/backups/prod/portfolio-*.sql.gz` | 7 days local, always the latest 3 |
| Uploaded media (CVs, photos, videos) | `tar` from the backend container (daily cron) | `~/backups/prod/uploads-*.tar.gz` | 7 days local, always the latest 3 |

**Not backed up automatically:**

- `portfolio_dev` database and uploads — take ad-hoc snapshots if needed
- `.env` files — see [docs/UNTRACKED_FILES.md](./UNTRACKED_FILES.md); take a manual copy when secrets change
- Nginx config templates — checked into git (`scripts/config/`)
- Application code — lives in GitHub

### Permissions

Backups hold the whole database and every upload, so only the server user can read them (#587):

- `db-backup.sh` runs with `umask 077`: every dump and archive is `600` and `~/backups/prod/` is `700`. Each run also tightens any `portfolio-*` or `uploads-*` file in that folder that others could read, and logs `[db-backup] NOTE permissions: made N older backup file(s) owner-only (600).` when it changes something.
- `scripts/ops/migration-backup.sh` (used for the 2026-07 SSD migration, #529) writes the dev dump and the `/etc/letsencrypt/` archive the same way, and hands the archive to the server user. That archive holds the **TLS private keys**: delete it once a migration is finished and the site serves HTTPS.

Check by hand:

```bash
# Expect drwx------ on the folder and -rw------- on every file
ls -la ~/backups ~/backups/prod ~/backups/dev
# Leftover certificate archives from a past migration: expect none
ls -l ~/backups/letsencrypt-*.tar.gz 2>/dev/null
```

---

## Offsite sync (deferred)

`scripts/backup/offsite-sync.sh` can copy the DB dumps and uploads archives to Backblaze B2 via rclone, but rclone is **not currently configured** on `ak-home-server`. Local backups are the current intended protection — they cover database corruption and accidental deletions, but not a host or disk loss.

It adds new files with `rclone copy`, then deletes offsite copies older than 30 days, and only while local backups are still being made. It does not use `rclone sync`, which would delete offsite copies as soon as they were rotated out locally. The latest-three rule applies to local backups only, not to offsite copies.

If/when offsite is wanted later, the setup is:

1. Create a Backblaze B2 account, bucket, and application key (free up to 10 GB).
2. `sudo apt install rclone && rclone config` — add a remote named `b2`.
3. Optionally override `RCLONE_REMOTE` / `RCLONE_BUCKET` in `~/MyPortfolioSite/.env`.
4. The next daily backup will fire `offsite-sync.sh` automatically.

Before enabling it, check the cost: 30 days of full uploads archives is about 30 times the size of the uploads volume, which can quickly pass B2's free 10 GB.

---

## Restoring after a host failure

Recovery path if `ak-home-server` is lost or `portfolio_prod` is corrupted.

### 1. Rebuild base environment (new host only)

Install Docker, Docker Compose, Git, and rclone (if restoring from offsite). Clone the prod and dev repos:

```bash
git clone https://github.com/AndyRKeys/MyPortfolioSite.git ~/MyPortfolioSite
git clone -b dev https://github.com/AndyRKeys/MyPortfolioSite.git ~/MyPortfolioSite-dev
```

### 2. Restore `.env` files

```bash
cp /path/to/saved/prod.env ~/MyPortfolioSite/.env
cp /path/to/saved/dev.env  ~/MyPortfolioSite-dev/.env
```

### 3. Bring the stack up so the DB container exists

```bash
cd ~/MyPortfolioSite
docker compose -f docker-compose.yml up -d
```

### 4. Restore the database

Backups are plain-SQL dumps (`.sql.gz`). Use the helper:

```bash
bash ~/MyPortfolioSite/scripts/backup/db-restore.sh ~/backups/prod/portfolio-YYYYMMDD-HHMMSS.sql.gz
```

Run it without a filename to list the backups in `~/backups/prod/`. What it does (#597):

1. Checks the file is complete, then asks for confirmation. A damaged or cut-off backup is refused.
2. Loads it into a temporary database, `portfolio_prod_restoring`. The site stays up.
3. Stops the backend, swaps the restored database in, and starts the backend again.

If anything fails before the swap, `portfolio_prod` is left as it was. The script prints `[db-restore] ERROR` with the state of the data and exits non-zero. `=== Restore complete ===` appears only if every step worked.

The previous data is kept in `portfolio_prod_before_restore_<date>_<time>`. Once you have checked the site, delete it with the command the script prints. The nightly backup does not include it. Anything written to the site while the backup is loading ends up only in that copy.

To restore into dev, point it at the dev checkout, which uses that checkout's `.env`:

```bash
# Check that "Target database" says portfolio_dev before answering y
REPO_DIR=~/MyPortfolioSite-dev bash ~/MyPortfolioSite-dev/scripts/backup/db-restore.sh <backup-file.sql.gz>
```

### 5. Restore uploads

Use a nightly archive made after release 2026-12-21, or a manual one; both have the same layout. With the stack running:

```bash
# Check the archive has real files. Ones made before the #592 fix list only uploads/.gitkeep
tar tzf ~/backups/prod/uploads-YYYYMMDD-HHMMSS.tar.gz | head

# Unpack into the uploads volume. Files with the same name are overwritten; others are kept
docker compose -f ~/MyPortfolioSite/docker-compose.yml exec -T backend \
  tar xzf - -C /app/uploads < ~/backups/prod/uploads-YYYYMMDD-HHMMSS.tar.gz

# Check the files are there
docker compose -f ~/MyPortfolioSite/docker-compose.yml exec -T backend find /app/uploads -type f
```

This backup and restore method was tested on 2026-12-21 against a throwaway volume: every file matched.

### 6. Smoke test

Use the runbook and testing docs to verify:

- Homepage and key pages load
- Basic API calls work
- Admin login and deployment flows succeed

---

## Related

- **[docs/INFRASTRUCTURE.md](./INFRASTRUCTURE.md)** — host-level details
- **[docs/UNTRACKED_FILES.md](./UNTRACKED_FILES.md)** — non-git files (`.env`, etc.) you will need at restore time
- Issue **#185** — offsite sync deferred; revisit if cloud redundancy becomes required
