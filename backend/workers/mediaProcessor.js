import path       from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import sharp      from 'sharp';
import { pool }   from '../db/pool.js';
import { logger } from '../utils/logger.js';
import { derivativesFor, setMediaResult } from '../utils/mediaDerivatives.js';
import {
  MEDIA_JOB_NAME,
  SHARP_FULL_SIZE,
  SHARP_THUMB_SIZE,
  SHARP_QUALITY,
  FFMPEG_TIMEOUT_MS,
} from '../utils/constants.js';

const execFileAsync = promisify(execFile);

// ── Image processing ──────────────────────────────────────────────────────────

async function processImage(filePath, mimeType) {
  const { fullPath, thumbPath, fullUrl, thumbUrl } = derivativesFor(path.basename(filePath), mimeType);

  // .rotate() with no angle applies the EXIF Orientation tag and then drops
  // it; without it, portrait phone photos (Orientation 6/8) come out
  // sideways, because the WebP output carries no orientation (#634).
  await sharp(filePath)
    .rotate()
    .resize(SHARP_FULL_SIZE, SHARP_FULL_SIZE, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: SHARP_QUALITY })
    .toFile(fullPath);

  await sharp(filePath)
    .rotate()
    .resize(SHARP_THUMB_SIZE, SHARP_THUMB_SIZE, { fit: 'cover' })
    .webp({ quality: SHARP_QUALITY })
    .toFile(thumbPath);

  return { fullUrl, thumbUrl };
}

// ── Video processing ──────────────────────────────────────────────────────────

async function extractVideoThumb(filePath, mimeType) {
  const { thumbPath, thumbUrl } = derivativesFor(path.basename(filePath), mimeType);

  // -y: overwrite a thumb left by an earlier attempt. Without it a retry
  // waits at "Overwrite? [y/N]" until pg-boss expires the job (#634).
  // -nostdin: never read stdin, so no other prompt can hang it either.
  // timeout: kill a stuck ffmpeg so the job fails (and retries) instead.
  await execFileAsync('ffmpeg', [
    '-nostdin',
    '-y',
    '-i', filePath,
    '-ss', '1',
    '-vframes', '1',
    '-q:v', '2',
    thumbPath,
  ], { timeout: FFMPEG_TIMEOUT_MS, killSignal: 'SIGKILL' });

  return { thumbUrl };
}

// ── DB update ─────────────────────────────────────────────────────────────────

async function updateMediaRows(mediaUrl, fullUrl, thumbUrl, status) {
  const counts = await setMediaResult(pool, mediaUrl, { fullUrl, thumbUrl, status });
  if (counts.posts + counts.postMedia === 0) {
    // Normal for a travel-editor upload whose memory isn't saved yet: the save
    // marks it ready from disk (utils/mediaDerivatives.js reconcilePendingMedia).
    // An upload that's never saved stays an orphan file.
    logger.warn({ mediaUrl, status },
      `[media] update matched 0 rows — media_url=${mediaUrl} status=${status} (no posts/post_media row yet; the editor save picks it up from disk)`);
  }
  return counts;
}

// ── Job handler (exported for testing) ───────────────────────────────────────

export async function processJob(job) {
  const { filePath, mimeType } = job.data;
  const mediaUrl  = '/uploads/original/' + path.basename(filePath);
  const startedAt = Date.now();

  logger.info({ file: path.basename(filePath), mime: mimeType },
    '[mediaProcessor] job started');

  try {
    const isImage = mimeType.startsWith('image/');
    const { fullUrl = null, thumbUrl } = isImage
      ? await processImage(filePath, mimeType)
      : await extractVideoThumb(filePath, mimeType);

    await updateMediaRows(mediaUrl, fullUrl, thumbUrl, 'ready');

    logger.info(
      { file: path.basename(filePath), durationMs: Date.now() - startedAt },
      '[mediaProcessor] job complete',
    );
  } catch (err) {
    await updateMediaRows(mediaUrl, null, null, 'error').catch(() => {});
    logger.error(
      { file: path.basename(filePath), mime: mimeType, err: err.message, killed: err.killed || undefined },
      '[mediaProcessor] job failed',
    );
    throw err;
  }
}

// ── Worker registration ───────────────────────────────────────────────────────

export async function registerMediaWorker(boss) {
  await boss.createQueue(MEDIA_JOB_NAME);
  // pg-boss (v10 onwards, still so in v12) delivers a batch (array) of jobs to
  // the handler, sized by batchSize (v9's teamSize/teamConcurrency are gone). Iterate the
  // batch and process each job individually so a single bad job doesn't fail the
  // whole batch's siblings silently. Passing the array straight to processJob
  // (which expects one job) is what caused "Cannot destructure property
  // 'filePath' of 'job.data'" and 3 failed retries per upload (#174).
  await boss.work(MEDIA_JOB_NAME, { batchSize: 1 }, async (jobs) => {
    for (const job of jobs) {
      await processJob(job);
    }
  });
  logger.info('[mediaProcessor] worker registered');
}
