/**
 * Server storage for the admin Stats page (#534).
 *
 * Four parts, each read on its own: one that fails is null and its id goes in
 * errors, the rest still show.
 *   disk      statfs on the uploads folder: the disk the site's files live on
 *   database  size of this site's Postgres database
 *   uploads   total size and file count of the uploads folder (lstat walk,
 *             symlinks never followed; unreadable folders counted in skipped)
 *   backups   from the prod backup's status file in ~/logs (null when absent:
 *             it only exists once the 02:00 prod backup has run)
 * Uncached: GET /stats/storage caches it (walking uploads is slow).
 */
import fsPromises from 'fs/promises';
import path from 'path';

import { pool } from '../db/pool.js';
import { logger } from './logger.js';
import { UPLOADS_DIR } from './paths.js';
import { readStatusFile } from './jobStatus.js';

const DEFAULT_LOGS_DIR = '/app/logs';

async function readDisk(dir, statfs) {
  const st = await statfs(dir);
  const totalBytes = st.blocks * st.bsize;
  const freeBytes  = st.bavail * st.bsize;              // what non-root can still write
  const usedBytes  = (st.blocks - st.bfree) * st.bsize;
  // df's Use%: used / (used + available), rounded up
  const usedPercent = Math.ceil((usedBytes / (usedBytes + freeBytes)) * 100);
  return { totalBytes, usedBytes, freeBytes, usedPercent };
}

async function readDatabase(query) {
  const { rows } = await query('SELECT current_database() AS name, pg_database_size(current_database()) AS bytes');
  const bytes = Number(rows[0]?.bytes);
  if (!rows[0]?.name || !Number.isFinite(bytes)) throw new Error('unexpected database size row');
  return { name: rows[0].name, bytes };
}

// Iterative walk with lstat: a symlink (to a file or a folder) is never followed
async function walkUploads(dir) {
  await fsPromises.access(dir);                          // missing folder → error, not 0 bytes
  let bytes = 0;
  let files = 0;
  let skipped = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = await fsPromises.readdir(current, { withFileTypes: true });
    } catch (err) {
      skipped += 1;
      logger.warn({ dir: path.relative(dir, current) || '.', err: err.code || err.message }, '[stats/storage] uploads folder skipped');
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) { stack.push(full); continue; }
      if (!entry.isFile()) continue;                    // symlinks, sockets, …
      try {
        bytes += (await fsPromises.lstat(full)).size;
        files += 1;
      } catch {
        skipped += 1;
      }
    }
  }
  return { bytes, files, skipped };
}

async function readBackups(logsDir, now) {
  const file = await readStatusFile(path.join(logsDir, 'backup-status.json'), { now });
  if (file.status === 'missing') return null;
  if (file.status !== 'ok') throw new Error(`backup status ${file.status}`);
  const d = file.data;
  const num = (v) => (Number.isFinite(v) ? v : null);
  // latestAt is a backup that worked; a failed last run is reported as such
  const failed = d.result !== 'ok';
  return {
    bytes: num(d.backup_dir_bytes), files: num(d.backup_files),
    latestAt: failed ? null : d.finished_at, lastRunAt: d.finished_at, lastRunFailed: failed,
    diskFreeBytes: num(d.disk_free_bytes), ageSeconds: Math.round((now - file.finishedMs) / 1000),
  };
}

/**
 * { env, generatedAt, disk, database, uploads, backups, errors } — see the top
 * of this file. Never throws for one failed part.
 */
export async function readStorage({
  uploadsDir = UPLOADS_DIR, logsDir = DEFAULT_LOGS_DIR, query = (sql) => pool.query(sql),
  statfs = (dir) => fsPromises.statfs(dir), now = Date.now(), env = process.env,
} = {}) {
  const parts = {
    disk:     () => readDisk(uploadsDir, statfs),
    database: () => readDatabase(query),
    uploads:  () => walkUploads(uploadsDir),
    backups:  () => readBackups(logsDir, now),
  };
  const ids = Object.keys(parts);
  const settled = await Promise.allSettled(ids.map((id) => parts[id]()));
  const result = { env: env.DEPLOY_ENV || 'unknown', generatedAt: new Date(now).toISOString(), errors: [] };
  settled.forEach((s, i) => {
    const id = ids[i];
    if (s.status === 'fulfilled') { result[id] = s.value; return; }
    result[id] = null;
    result.errors.push(id);
    logger.warn({ part: id, err: s.reason?.code || s.reason?.message }, '[stats/storage] part failed');
  });
  return result;
}
