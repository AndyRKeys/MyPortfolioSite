import path from 'path';
import fsp  from 'fs/promises';
import { logger } from './logger.js';
import { UPLOADS_ORIGINAL_DIR } from './paths.js';
import { MEDIA_EXTENSION_BY_MIME } from './constants.js';
import { existingDerivatives, originalNameFromUrl, setMediaResult } from './mediaDerivatives.js';

// Re-processing uploads stuck 'pending' (#634), for scripts/reprocess-stuck-media.js.
// Safe to run again: only rows still 'pending' are looked at, and each
// action leaves its row 'ready' or 'error'.

const MIME_BY_EXTENSION = Object.fromEntries(
  Object.entries(MEDIA_EXTENSION_BY_MIME).map(([mime, ext]) => [ext, mime]),
);

// Every upload with a posts or post_media row still 'pending' after
// olderThanMinutes (younger ones may just be waiting for the worker).
export async function findStuckMedia(db, olderThanMinutes) {
  const { rows } = await db.query(
    `SELECT media_url, max(media_type) AS media_type, count(*)::int AS rows
     FROM (
       SELECT media_url, media_type FROM post_media
       WHERE media_status = 'pending' AND created_at < NOW() - make_interval(mins => $1)
       UNION ALL
       SELECT media_url, media_type FROM posts
       WHERE media_status = 'pending' AND updated_at < NOW() - make_interval(mins => $1)
     ) stuck
     GROUP BY media_url
     ORDER BY media_url`,
    [olderThanMinutes],
  );
  return rows;
}

// One result per stuck upload: { mediaUrl, action, detail? } where action is
//   ready-from-disk  derivatives were already there (the #634 race); marked ready
//   reprocessed      ran the worker's job again; it marked the rows ready
//   failed           the job failed; the worker marked the rows 'error'
//   missing-original the original file is gone; marked 'error' (Retry can't help)
//   skipped          not an /uploads/original/ URL; left alone
// With dryRun, nothing is changed and action is what would happen.
export async function reprocessStuckMedia({ db, olderThanMinutes = 15, dryRun = false, processJob }) {
  const stuck = await findStuckMedia(db, olderThanMinutes);
  logger.info({ count: stuck.length, olderThanMinutes, dryRun },
    `[media-reprocess] found ${stuck.length} stuck upload(s)`);

  const results = [];
  for (const row of stuck) {
    const mediaUrl = row.media_url;
    const name     = originalNameFromUrl(mediaUrl);
    if (!name) {
      results.push({ mediaUrl, action: 'skipped', detail: 'not an /uploads/original/ upload' });
      continue;
    }
    const mimeType = row.media_type || MIME_BY_EXTENSION[path.extname(name).toLowerCase()] || 'application/octet-stream';

    const found = await existingDerivatives(mediaUrl, mimeType);
    if (found) {
      if (!dryRun) await setMediaResult(db, mediaUrl, { ...found, status: 'ready' });
      results.push({ mediaUrl, action: 'ready-from-disk' });
      continue;
    }

    const filePath = path.join(UPLOADS_ORIGINAL_DIR, name);
    try {
      await fsp.access(filePath);
    } catch {
      if (!dryRun) {
        await setMediaResult(db, mediaUrl, { status: 'error' });
        logger.warn({ mediaUrl }, `[media-reprocess] original missing — marked error — media_url=${mediaUrl}`);
      }
      results.push({ mediaUrl, action: 'missing-original' });
      continue;
    }

    if (dryRun) {
      results.push({ mediaUrl, action: 'reprocessed' });
      continue;
    }
    try {
      await processJob({ data: { filePath, mimeType } });
      results.push({ mediaUrl, action: 'reprocessed' });
    } catch (err) {
      logger.error({ mediaUrl, err: err.message }, `[media-reprocess] job failed — media_url=${mediaUrl}`);
      results.push({ mediaUrl, action: 'failed', detail: err.message });
    }
  }
  return results;
}
