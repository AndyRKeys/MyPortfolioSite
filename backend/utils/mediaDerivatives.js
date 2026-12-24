import path from 'path';
import fsp  from 'fs/promises';
import { UPLOADS_FULL_DIR, UPLOADS_THUMB_DIR } from './paths.js';
import { logger } from './logger.js';

// Where the media worker (workers/mediaProcessor.js) writes an upload's
// derivatives, and the URLs they're served at. One place, so the worker and
// the "already processed?" checks below can never disagree (#634).

export const ORIGINAL_URL_PREFIX = '/uploads/original/';

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);

// Upload filenames are generated server-side (`<ms>-<rand><ext>`); anything
// else can't be one of ours, so it's never turned into a path.
const SAFE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function isImage(name, mimeType) {
  if (mimeType) return String(mimeType).startsWith('image/');
  return IMAGE_EXTENSIONS.has(path.extname(name).toLowerCase());
}

// Images get a WebP full-size and a WebP square thumb; videos a .jpg thumb only.
export function derivativesFor(originalName, mimeType) {
  const name     = path.basename(originalName);
  const basename = path.basename(name, path.extname(name));
  if (isImage(name, mimeType)) {
    return {
      isImage:   true,
      fullPath:  path.join(UPLOADS_FULL_DIR,  basename + '.webp'),
      thumbPath: path.join(UPLOADS_THUMB_DIR, basename + '.webp'),
      fullUrl:   '/uploads/full/'  + basename + '.webp',
      thumbUrl:  '/uploads/thumb/' + basename + '.webp',
    };
  }
  return {
    isImage:   false,
    fullPath:  null,
    thumbPath: path.join(UPLOADS_THUMB_DIR, basename + '.jpg'),
    fullUrl:   null,
    thumbUrl:  '/uploads/thumb/' + basename + '.jpg',
  };
}

// The upload's filename for an /uploads/original/<generated name> URL, else
// null (external URLs, sample data, anything with a path in it).
export function originalNameFromUrl(mediaUrl) {
  if (typeof mediaUrl !== 'string' || !mediaUrl.startsWith(ORIGINAL_URL_PREFIX)) return null;
  const name = mediaUrl.slice(ORIGINAL_URL_PREFIX.length);
  return SAFE_NAME_RE.test(name) ? name : null;
}

// { fullUrl, thumbUrl } if every derivative of this upload is already on
// disk, else null.
export async function existingDerivatives(mediaUrl, mimeType) {
  const name = originalNameFromUrl(mediaUrl);
  if (!name) return null;
  const d = derivativesFor(name, mimeType);
  try {
    await Promise.all([d.fullPath, d.thumbPath].filter(Boolean).map((p) => fsp.access(p)));
  } catch {
    return null;
  }
  return { fullUrl: d.fullUrl, thumbUrl: d.thumbUrl };
}

// Records a processing result on every posts and post_media row for this
// upload. Returns how many rows of each it changed.
export async function setMediaResult(db, mediaUrl, { fullUrl = null, thumbUrl = null, status }) {
  const posts = await db.query(
    'UPDATE posts SET full_url = $1, thumb_url = $2, media_status = $3 WHERE media_url = $4',
    [fullUrl, thumbUrl, status, mediaUrl],
  );
  const media = await db.query(
    'UPDATE post_media SET full_url = $1, thumb_url = $2, media_status = $3 WHERE media_url = $4',
    [fullUrl, thumbUrl, status, mediaUrl],
  );
  return { posts: posts?.rowCount ?? 0, postMedia: media?.rowCount ?? 0 };
}

// The travel editor uploads a file (and queues its job) before the memory is
// saved, so the worker can finish before the post_media row exists; its
// UPDATE then matches nothing and the row stays 'pending' for good (#634).
// Run after the save commits: any of this post's pending uploads whose
// derivatives are already on disk are marked ready. Uploads still being
// processed are left alone — the row is committed, so the worker's own
// UPDATE will find it.
export async function reconcilePendingMedia(db, postId) {
  const { rows } = await db.query(
    `SELECT DISTINCT media_url, media_type FROM post_media
     WHERE post_id = $1 AND media_status = 'pending' AND media_url LIKE $2`,
    [postId, ORIGINAL_URL_PREFIX + '%'],
  );
  let marked = 0;
  for (const row of rows) {
    const found = await existingDerivatives(row.media_url, row.media_type);
    if (!found) continue;
    await setMediaResult(db, row.media_url, { ...found, status: 'ready' });
    marked++;
    logger.info({ postId, mediaUrl: row.media_url },
      `[media] pending upload already processed — marked ready from disk — media_url=${row.media_url}`);
  }
  if (rows.length) {
    logger.info({ postId, pending: rows.length, markedReady: marked },
      `[media] reconcile — post=${postId} pending=${rows.length} marked_ready=${marked}`);
  }
  return { pending: rows.length, marked };
}
