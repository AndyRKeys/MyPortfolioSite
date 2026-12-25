import { Router } from 'express';
import fs from 'fs';
import multer from 'multer';
import os from 'os';
import path from 'path';
import { pool } from '../db/pool.js';
import { authenticate, authenticateAllowing } from '../middleware/authenticate.js';
import { SERVICE_SCOPES } from '../utils/serviceToken.js';
import { resolveUser } from '../middleware/resolveUser.js';
import { rateLimit } from 'express-rate-limit';
import { rateLimiterOptions } from '../middleware/rateLimiter.js';
import { slugify, findUniqueSlug } from '../utils/slugify.js';
import { validate, CreateTravelSchema, UpdateTravelSchema } from '../middleware/validate.js';
import { logger } from '../utils/logger.js';
import { TRAVEL_RATE_WINDOW_MS, TRAVEL_RATE_LIMIT, MEDIA_JOB_NAME, MEDIA_MAX_FILE_SIZE, MEDIA_ALLOWED_MIME, MEDIA_EXTENSION_BY_MIME } from '../utils/constants.js';
import { publicCache, noStore } from '../middleware/cacheHeaders.js';
import { UUID_RE } from '../utils/uuid.js';
import { logAudit } from '../utils/audit.js';
import { wrapMulter } from '../utils/wrapMulter.js';
import { getBoss } from '../utils/boss.js';
import { mediaUpload } from '../utils/mediaUpload.js';
import { UPLOADS_ORIGINAL_DIR } from '../utils/paths.js';
import { reconcilePendingMedia } from '../utils/mediaDerivatives.js';

const router = Router();

// Separate keyType from posts (#445 — shared counters caused cross-route lockout).
// Owner is exempt via exemptIfTrusted (which verifies the JWT inline); cap
// targets anonymous scraping and fuzz attempts against the protected CRUD
// surface. The limiter precedes resolveUser in the chain so CodeQL's
// js/missing-rate-limiting detector sees it before any authorization step.
const travelRateLimit = rateLimit(rateLimiterOptions({
  windowMs: TRAVEL_RATE_WINDOW_MS,
  limit:    TRAVEL_RATE_LIMIT,
  keyType:  'travel',
}));

// Admin JWT, or the regression suite's test-runner token on the CRUD routes
// (#615). Bulk photos, import and media delete stay admin only. Not exempt
// from travelRateLimit: exemptIfTrusted checks admin JWTs only.
const authenticateOrTestRunner = authenticateAllowing(SERVICE_SCOPES.TEST_RUNNER);

// Single template for the travel column list (#522 M5) — the public variant
// rounds coordinates to ~1km precision for privacy. Any new column added here
// is automatically present in both variants.
function travelCols({ publicCoords = false } = {}) {
  const latLng = publicCoords
    ? 'ROUND(p.lat, 2) AS lat, ROUND(p.lng, 2) AS lng'
    : 'p.lat, p.lng';
  return `
  p.id, p.title, p.slug, p.location,
  p.body_markdown AS notes,
  p.media_url, p.media_type, p.full_url, p.thumb_url, p.media_status, ${latLng},
  p.post_date,
  p.location_estimated, p.published_at, p.created_at,
  COALESCE(
    (SELECT json_agg(
       json_build_object('id', pm.id, 'url', pm.media_url, 'type', pm.media_type,
         'full_url', pm.full_url, 'thumb_url', pm.thumb_url, 'media_status', pm.media_status)
       ORDER BY pm.order_index, pm.created_at
     )
     FROM post_media pm WHERE pm.post_id = p.id
    ), '[]'::json
  ) AS media
`;
}

const TRAVEL_COLS        = travelCols();
const TRAVEL_COLS_PUBLIC = travelCols({ publicCoords: true });

async function replaceMedia(client, postId, mediaItems) {
  // Fetch existing media to preserve processed derivatives
  const existing = await client.query(
    'SELECT media_url, full_url, thumb_url, media_status FROM post_media WHERE post_id = $1',
    [postId],
  );
  const processedByUrl = {};
  for (const row of existing.rows) {
    if (row.media_status === 'ready') {
      processedByUrl[row.media_url] = {
        full_url: row.full_url,
        thumb_url: row.thumb_url,
        media_status: row.media_status,
      };
    }
  }

  await client.query('DELETE FROM post_media WHERE post_id = $1', [postId]);

  if (!mediaItems || !mediaItems.length) return;

  // Build VALUES placeholders: each row = (post_id, media_url, media_type, media_status, order_index, full_url, thumb_url)
  const values = [];
  const params = [];
  mediaItems.forEach((m, i) => {
    const base = i * 7;
    const alreadyProcessed = processedByUrl[m.url];
    const isNewUpload = m.url && m.url.startsWith('/uploads/original/');
    const mediaStatus = alreadyProcessed
      ? alreadyProcessed.media_status
      : (isNewUpload ? 'pending' : null);
    const fullUrl  = alreadyProcessed ? alreadyProcessed.full_url  : null;
    const thumbUrl = alreadyProcessed ? alreadyProcessed.thumb_url : null;

    values.push(`($${base+1}, $${base+2}, $${base+3}, $${base+4}, $${base+5}, $${base+6}, $${base+7})`);
    params.push(postId, m.url, m.type, mediaStatus, i, fullUrl, thumbUrl);
  });

  await client.query(
    `INSERT INTO post_media (post_id, media_url, media_type, media_status, order_index, full_url, thumb_url)
     VALUES ${values.join(', ')}`,
    params,
  );
}

// After a save commits, mark pending uploads the worker already finished as
// ready (#634: the job can finish before the editor saves the row). Never
// fails the save — a miss here only leaves the row pending, as before.
async function reconcileAfterSave(postId) {
  try {
    await reconcilePendingMedia(pool, postId);
  } catch (err) {
    logger.warn({ err: err.message, postId }, `[media] reconcile after save failed — post=${postId}`);
  }
}

// Inserts one travel memory (and its media) with the given client, inside the
// caller's transaction; returns its id. body is CreateTravelSchema's output.
// isSample (#616) is for the dev seeding code only (utils/devSeed.js): no
// request schema has an is_sample field, so the API can't set it.
export async function insertTravel(client, body, { isSample = false } = {}) {
  const { title, location, notes, media_items, lat, lng, post_date, publish } = body;
  const latVal      = lat  != null ? parseFloat(lat)  : null;
  const lngVal      = lng  != null ? parseFloat(lng)  : null;
  const postDateVal = post_date || null;
  const publishedAt = publish ? new Date() : null;

  const slug = await findUniqueSlug(client, slugify(title, 'travel'));

  const firstMedia = media_items && media_items.length ? media_items[0] : null;
  const insert = await client.query(
    `INSERT INTO posts
       (post_type, title, slug, body_markdown, post_date, published_at,
        location, media_url, media_type, lat, lng, is_sample)
     VALUES ('travel', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     RETURNING id`,
    [title.trim(), slug, notes?.trim() || '', postDateVal, publishedAt,
     location?.trim() || null,
     firstMedia?.url || null, firstMedia?.type || null,
     latVal, lngVal, isSample]
  );
  const postId = insert.rows[0].id;

  if (media_items && media_items.length) {
    await replaceMedia(client, postId, media_items);
  }
  return postId;
}

// Public: published travel posts
router.get('/', travelRateLimit, resolveUser, publicCache(60), async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT ${TRAVEL_COLS_PUBLIC}
       FROM posts p
       WHERE p.post_type = 'travel' AND p.published_at IS NOT NULL
       ORDER BY p.post_date DESC, p.created_at DESC`
    );
    res.json(result.rows);
  } catch (err) {
    logger.error({ err }, '[travel] Request failed');
    next(err);
  }
});

// Admin: all travel posts including drafts
router.get('/all', travelRateLimit, resolveUser, authenticateOrTestRunner, noStore, async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT ${TRAVEL_COLS}
       FROM posts p
       WHERE p.post_type = 'travel'
       ORDER BY p.post_date DESC, p.created_at DESC`
    );
    res.json(result.rows);
  } catch (err) {
    logger.error({ err }, '[travel] Request failed');
    next(err);
  }
});

// Admin: single travel post by id (includes drafts)
router.get('/admin/:id', travelRateLimit, resolveUser, authenticateOrTestRunner, async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT ${TRAVEL_COLS} FROM posts p WHERE p.id = $1 AND p.post_type = 'travel'`,
      [req.params.id]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Memory not found' });
    res.json(result.rows[0]);
  } catch (err) {
    logger.error({ err }, '[travel] Request failed');
    next(err);
  }
});

// Public: single published travel post by id
router.get('/:id', travelRateLimit, resolveUser, publicCache(300), async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT ${TRAVEL_COLS_PUBLIC} FROM posts p
       WHERE p.id = $1 AND p.post_type = 'travel' AND p.published_at IS NOT NULL`,
      [req.params.id]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Memory not found' });
    res.json(result.rows[0]);
  } catch (err) {
    logger.error({ err }, '[travel] Request failed');
    next(err);
  }
});

// Admin: create travel post
router.post('/', travelRateLimit, resolveUser, authenticateOrTestRunner, validate(CreateTravelSchema), async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { title, publish } = req.body;
    // title guaranteed present by validate()
    const postId = await insertTravel(client, req.body);
    await client.query('COMMIT');
    await reconcileAfterSave(postId);

    const result = await pool.query(
      `SELECT ${TRAVEL_COLS} FROM posts p WHERE p.id = $1`, [postId]
    );
    await logAudit(req, 'travel.create', 'travel', postId, { title: title.trim(), published: !!publish });
    res.status(201).json(result.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    logger.error({ err }, '[travel] Request failed');
    next(err);
  } finally {
    client.release();
  }
});

// Admin: update travel post
router.put('/:id', travelRateLimit, resolveUser, authenticateOrTestRunner, validate(UpdateTravelSchema), async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { title, location, notes, media_items, lat, lng, post_date, publish } = req.body;
    // title guaranteed present by validate()

    const existing = await client.query(
      `SELECT * FROM posts WHERE id = $1 AND post_type = 'travel'`,
      [req.params.id]
    );
    if (!existing.rows.length) {
      // Roll back the open transaction before returning — otherwise `finally`
      // releases the client to the pool mid-transaction (#522 H2).
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Memory not found' });
    }

    const latVal      = lat  != null ? parseFloat(lat)  : null;
    const lngVal      = lng  != null ? parseFloat(lng)  : null;
    const postDateVal  = post_date || null;

    let { published_at } = existing.rows[0];
    if (publish && !published_at) published_at = new Date();
    if (publish === false) published_at = null;

    const firstMedia = media_items && media_items.length ? media_items[0] : null;
    await client.query(
      `UPDATE posts SET
         title=$1, body_markdown=$2, post_date=$3, published_at=$4,
         location=$5, media_url=$6, media_type=$7, lat=$8, lng=$9,
         updated_at=NOW()
       WHERE id=$10 AND post_type='travel'`,
      [title.trim(), notes?.trim() || '', postDateVal, published_at,
       location?.trim() || null,
       firstMedia?.url || null, firstMedia?.type || null,
       latVal, lngVal, req.params.id]
    );

    if (media_items !== undefined) {
      await replaceMedia(client, req.params.id, media_items);
    }

    await client.query('COMMIT');
    if (media_items !== undefined) await reconcileAfterSave(req.params.id);

    const result = await pool.query(
      `SELECT ${TRAVEL_COLS} FROM posts p WHERE p.id = $1`, [req.params.id]
    );
    const updated = result.rows[0];
    const wasPublished = !!existing.rows[0].published_at;
    const nowPublished = !!updated?.published_at;
    const auditAction  = !wasPublished && nowPublished ? 'travel.publish'
                       : wasPublished && !nowPublished ? 'travel.unpublish'
                       : 'travel.update';
    await logAudit(req, auditAction, 'travel', req.params.id, { title: title?.trim() });
    res.json(updated);
  } catch (err) {
    await client.query('ROLLBACK');
    logger.error({ err }, '[travel] Request failed');
    next(err);
  } finally {
    client.release();
  }
});

// Admin: delete travel post (CASCADE removes post_media rows)
router.delete('/:id', travelRateLimit, resolveUser, authenticateOrTestRunner, async (req, res, next) => {
  try {
    const result = await pool.query(
      `DELETE FROM posts WHERE id = $1 AND post_type = 'travel' RETURNING id, title`,
      [req.params.id]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Memory not found' });
    await logAudit(req, 'travel.delete', 'travel', result.rows[0].id, { title: result.rows[0].title });
    res.json({ deleted: true });
  } catch (err) {
    logger.error({ err }, '[travel] Request failed');
    next(err);
  }
});

// ── CSV import ────────────────────────────────────────────────────────────────

const CSV_MAX_BYTES = 1 * 1024 * 1024; // 1 MB

// Combined CSV + photos import upload. The "file" field (the CSV itself) and
// the "photos" field (media files) need different validation and destinations,
// so storage/fileFilter branch on file.fieldname (#511). The CSV's 1 MB limit
// is enforced in the route handler, not here — multer's fileSize limit is a
// single value shared by every field in the request.
const importUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, file, cb) => {
      cb(null, file.fieldname === 'photos' ? UPLOADS_ORIGINAL_DIR : os.tmpdir());
    },
    filename: (_req, file, cb) => {
      // CodeQL (js/path-injection): don't derive the CSV's on-disk extension
      // from the client-supplied filename, even though fileFilter already
      // gates it to .csv — hardcode it so the generated path never traces
      // back to user input at all, for the field whose file we later
      // fs.readFileSync/unlink directly in the route handler.
      if (file.fieldname === 'file') {
        cb(null, `${Date.now()}-${Math.round(Math.random() * 1e6)}.csv`);
        return;
      }
      // "photos" field: fileFilter (below) has already confirmed
      // file.mimetype is a MEDIA_ALLOWED_MIME member by the time storage
      // runs, so map from that instead of the client-supplied filename's
      // extension — same rationale as the "file" branch above (#511).
      const ext = MEDIA_EXTENSION_BY_MIME[file.mimetype] ?? '';
      cb(null, `${Date.now()}-${Math.round(Math.random() * 1e6)}${ext}`);
    },
  }),
  limits: { fileSize: MEDIA_MAX_FILE_SIZE },
  fileFilter: (_req, file, cb) => {
    if (file.fieldname === 'file') {
      const ext = path.extname(file.originalname).toLowerCase();
      return ext === '.csv'
        ? cb(null, true)
        : cb(new Error('Only .csv files are accepted — file must have a .csv extension'));
    }
    if (file.fieldname === 'photos') {
      return MEDIA_ALLOWED_MIME.has(file.mimetype)
        ? cb(null, true)
        : cb(new Error('File type not allowed'));
    }
    cb(new Error('Unexpected field'));
  },
});

// Parse CSV text into { headers: string[], rows: object[], unclosedQuoteLine }.
// Each row is a plain object keyed by lowercase header name.
//
// One pass over the whole text (#635): a quoted field may contain commas,
// escaped quotes ("") and line breaks, as Excel and Google Sheets write
// multi-line notes. (Splitting into lines first cut such a note in two and
// imported its second half as a separate memory.) CRLF, CR and LF all end a
// record outside quotes, and are stored as LF inside them. Fields are trimmed;
// blank lines and a UTF-8 byte-order mark (Excel's "CSV UTF-8") are ignored.
// unclosedQuoteLine is the line a quote opened on and never closed, else null.
export function parseCSV(text) {
  // Type guard (CodeQL js/loop-bound-injection): a non-string value with a
  // crafted .length property would make the loop below effectively unbounded.
  if (typeof text !== 'string') return { headers: [], rows: [], unclosedQuoteLine: null };
  const src = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

  const records = [];
  let fields   = [];
  let current  = '';
  let inQuotes = false;
  let line     = 1;
  let quoteLine = null;
  const endRecord = () => {
    fields.push(current.trim());
    // A blank (or whitespace-only) line is one empty field: skip it
    if (fields.length > 1 || fields[0] !== '') records.push(fields);
    fields  = [];
    current = '';
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\n') line++;
    if (inQuotes) {
      if (ch === '"' && src[i + 1] === '"') {
        // Escaped quote inside a quoted field
        current += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes  = true;
      quoteLine = line;
    } else if (ch === ',') {
      fields.push(current.trim());
      current = '';
    } else if (ch === '\n') {
      endRecord();
    } else {
      current += ch;
    }
  }
  if (current !== '' || fields.length) endRecord();

  if (!records.length) return { headers: [], rows: [], unclosedQuoteLine: inQuotes ? quoteLine : null };
  const headers = records[0].map(h => h.toLowerCase());
  const rows    = records.slice(1).map(values => {
    const obj = {};
    headers.forEach((h, i) => { obj[h] = values[i] ?? ''; });
    return obj;
  });
  return { headers, rows, unclosedQuoteLine: inQuotes ? quoteLine : null };
}

const CSV_TEMPLATE_HEADERS = 'title,location,notes,post_date,lat,lng,publish,photos';

// ── Bulk photo upload ─────────────────────────────────────────────────────────

const MAX_BULK_FILES = 20; // reasonable per-request cap

// Remove files multer already wrote to disk when the request is rejected
// after upload (unknown memory, DB failure). Non-fatal: failures are logged.
function removeUploadedFiles(files, reason) {
  for (const file of files) {
    if (!file.path) continue;
    fs.unlink(file.path, unlinkErr => {
      if (unlinkErr) logger.warn({ err: unlinkErr.message, file: file.filename, reason }, '[travel/bulk-upload] failed to remove orphaned file');
    });
  }
}

// Insert post_media rows for each uploaded file and enqueue processing jobs.
// Shared between the per-memory bulk-upload route and the CSV-import route
// (#511) — both attach a batch of already-multer-saved files to a post.
async function attachMediaFiles(postId, files, startOrderIdx) {
  const uploaded = [];
  const errors   = [];
  const boss     = getBoss();
  let orderIdx   = startOrderIdx;

  for (const file of files) {
    const url = `/uploads/original/${file.filename}`;
    try {
      await pool.query(
        `INSERT INTO post_media (post_id, media_url, media_type, media_status, order_index)
         VALUES ($1, $2, $3, 'pending', $4)`,
        [postId, url, file.mimetype, orderIdx],
      );
      orderIdx++;

      try {
        if (boss) {
          const jobId = await boss.send(
            MEDIA_JOB_NAME,
            { filePath: file.path, mimeType: file.mimetype },
            { retryLimit: 3, retryDelay: 0, retryBackoff: true },
          );
          if (jobId) {
            logger.info({ file: file.filename, mime: file.mimetype, jobId, postId }, '[media-attach] job enqueued');
          } else {
            logger.warn({ file: file.filename }, '[media-attach] boss.send returned null — queue may not exist yet');
          }
        } else {
          logger.warn({ file: file.filename }, '[media-attach] boss not ready — skipping job enqueue');
        }
      } catch (jobErr) {
        logger.error({ err: jobErr.message, file: file.filename }, '[media-attach] failed to enqueue job');
      }

      uploaded.push({ url, type: file.mimetype, status: 'pending' });
    } catch (err) {
      logger.error({ err: err.message, file: file.filename, postId }, '[media-attach] failed to insert media row');
      removeUploadedFiles([file], 'insert failed');
      errors.push({ file: file.originalname, error: 'Failed to save file — see server logs' });
    }
  }

  return { uploaded, errors };
}

// Admin: bulk upload photos/videos to an existing travel memory.
// Accepts multipart/form-data with a "photos" field (up to MAX_BULK_FILES files).
// Response: { uploaded: [{ url, type, status }], errors: [{ file, error }] }
router.post('/:id/photos/bulk', travelRateLimit, resolveUser, authenticate, wrapMulter(mediaUpload.array('photos', MAX_BULK_FILES)), async (req, res, next) => {
  const { id } = req.params;
  const rawFiles = req.files;
  if (rawFiles != null && !Array.isArray(rawFiles)) {
    logger.warn({ postId: id, filesType: typeof rawFiles }, '[travel/bulk-upload] Invalid files payload type');
    return res.status(400).json({ error: 'Invalid files payload' });
  }
  const files = Array.isArray(rawFiles) ? rawFiles : [];

  logger.info({ postId: id, fileCount: files.length }, '[travel/bulk-upload] Received bulk upload request');

  if (!files.length) {
    return res.status(400).json({ error: 'No files received' });
  }

  // Reject malformed ids up front — posts.id is a UUID, so passing a
  // non-UUID string straight to Postgres would raise 22P02 and surface
  // as a 500 instead of a clean 404.
  if (!UUID_RE.test(id)) {
    logger.warn({ postId: id }, '[travel/bulk-upload] Invalid memory id — not a UUID');
    removeUploadedFiles(files, 'invalid id');
    return res.status(404).json({ error: 'Memory not found' });
  }

  // Verify the travel memory exists before writing any rows
  try {
    const check = await pool.query(
      `SELECT id FROM posts WHERE id = $1 AND post_type = 'travel'`,
      [id],
    );
    if (!check.rows.length) {
      logger.warn({ postId: id }, '[travel/bulk-upload] Travel memory not found');
      removeUploadedFiles(files, 'memory not found');
      return res.status(404).json({ error: 'Memory not found' });
    }
  } catch (err) {
    logger.error({ err: err.message, postId: id }, '[travel/bulk-upload] Failed to verify travel memory');
    removeUploadedFiles(files, 'memory check failed');
    return next(err);
  }

  // Determine starting order_index (append after existing media)
  let orderIdx = 0;
  try {
    const orderResult = await pool.query(
      `SELECT COALESCE(MAX(order_index), -1) AS max_idx FROM post_media WHERE post_id = $1`,
      [id],
    );
    orderIdx = (orderResult.rows[0]?.max_idx ?? -1) + 1;
  } catch (err) {
    logger.warn({ err: err.message, postId: id }, '[travel/bulk-upload] Failed to get order_index — defaulting to 0');
  }

  const { uploaded, errors } = await attachMediaFiles(id, files, orderIdx);

  // Set posts.media_url / posts.media_type to the first uploaded file if none exists yet
  if (uploaded.length) {
    await pool.query(
      `UPDATE posts
       SET media_url  = COALESCE(media_url, $1),
           media_type = COALESCE(media_type, $2)
       WHERE id = $3`,
      [uploaded[0].url, uploaded[0].type, id],
    ).catch(err => logger.error({ err: err.message, postId: id }, '[travel/bulk-upload] failed to update primary media'));
  }

  await logAudit(req, 'travel.bulk_upload', 'travel', id, { uploaded: uploaded.length, errors: errors.length }).catch(() => {});
  logger.info({ postId: id, uploaded: uploaded.length, errors: errors.length }, '[travel/bulk-upload] Complete');

  res.json({ uploaded, errors });
});

// ── CSV import ────────────────────────────────────────────────────────────────

// Admin: bulk-import travel entries from a CSV file.
// Accepts multipart/form-data with a single "file" field (must be .csv, max 1 MB).
// Response: { imported: N, skipped: N, errors: [{ row: N, reason: string }] }
router.post('/import', travelRateLimit, resolveUser, authenticate,
  wrapMulter(importUpload.fields([{ name: 'file', maxCount: 1 }, { name: 'photos', maxCount: 500 }])),
  async (req, res, next) => {
  const csvFile = req.files?.file?.[0];
  if (!csvFile) return res.status(400).json({ error: 'No CSV file received' });

  // CodeQL (js/path-injection): multer file objects are modelled as tainted
  // by req regardless of how their on-disk filename was generated, so
  // normalize + verify containment within the expected temp directory
  // before any fs.* use — the pattern this rule's own remediation guidance
  // recommends — rather than using csvFile.path directly. path.resolve()
  // (no symlink resolution, no filesystem access) is sufficient here since
  // the file's directory and generated filename are both fully
  // server-controlled; nothing about this path depends on file.originalname.
  const csvTmpDir = path.resolve(os.tmpdir());
  const csvPath = path.resolve(csvFile.path);
  if (!csvPath.startsWith(csvTmpDir + path.sep)) {
    logger.error({ path: csvPath }, '[travel/import] CSV upload path outside expected directory');
    return res.status(500).json({ error: 'Internal error processing upload' });
  }

  if (csvFile.size > CSV_MAX_BYTES) {
    fs.unlink(csvPath, () => {});
    return res.status(400).json({ error: `CSV file exceeds the ${CSV_MAX_BYTES} byte limit` });
  }

  const photoFiles = req.files?.photos ?? [];

  let photoManifest = [];
  if (req.body.photoManifest) {
    try {
      photoManifest = JSON.parse(req.body.photoManifest);
    } catch {
      fs.unlink(csvPath, () => {});
      removeUploadedFiles(photoFiles, 'invalid photoManifest JSON');
      return res.status(400).json({ error: 'photoManifest must be valid JSON' });
    }
  }
  if (!Array.isArray(photoManifest) || photoManifest.length !== photoFiles.length ||
      !photoManifest.every(p => typeof p === 'string' && p.length > 0 && p.length <= 4096)) {
    fs.unlink(csvPath, () => {});
    removeUploadedFiles(photoFiles, 'photoManifest mismatch');
    return res.status(400).json({ error: 'photoManifest must be a JSON array of strings matching the number of uploaded photos' });
  }

  // Map relative path -> uploaded file, for matching against each CSV row's
  // photos column. Multiple CSV rows could (in principle) reference the same
  // relative path; each row gets its own copy attached since attachMediaFiles
  // inserts a fresh post_media row per call.
  const photoByPath = new Map();
  photoFiles.forEach((file, i) => photoByPath.set(photoManifest[i], file));

  const csvText = fs.readFileSync(csvPath, 'utf8');
  fs.unlink(csvPath, () => {});
  const { headers, rows, unclosedQuoteLine } = parseCSV(csvText);
  logger.info({ bytes: csvFile.size, records: rows.length, headers, photos: photoFiles.length },
    `[travel-import] parsed CSV — rows=${rows.length} photos=${photoFiles.length}`);

  // An unclosed quote swallows the rest of the file into one field; importing
  // that would save garbage, so reject the file and say where to look.
  if (unclosedQuoteLine) {
    logger.warn({ line: unclosedQuoteLine }, `[travel-import] rejected — unclosed quote opened on line ${unclosedQuoteLine}`);
    removeUploadedFiles(photoFiles, 'CSV has an unclosed quote');
    return res.status(400).json({
      error: `Invalid CSV — a quote opened on line ${unclosedQuoteLine} is never closed`,
    });
  }

  if (!headers.includes('title')) {
    logger.warn({ headers }, '[travel/import] CSV missing required title column');
    return res.status(400).json({
      error: 'Invalid CSV format — required "title" column not found in header row',
      expected: CSV_TEMPLATE_HEADERS,
    });
  }

  logger.info({ rowCount: rows.length }, '[travel/import] Starting CSV import');

  let imported = 0;
  let skipped  = 0;
  const errors = [];

  for (let i = 0; i < rows.length; i++) {
    const row    = rows[i];
    const rowNum = i + 2; // header is row 1; data starts at row 2

    const title = String(row.title ?? '').trim();
    if (!title) {
      skipped++;
      errors.push({ row: rowNum, reason: 'title is required' });
      continue;
    }

    let postDate = String(row.post_date ?? '').trim() || null;
    if (postDate) {
      // Accept DD/MM/YYYY (Excel default) and normalise to YYYY-MM-DD
      const dmyMatch = postDate.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
      if (dmyMatch) postDate = `${dmyMatch[3]}-${dmyMatch[2]}-${dmyMatch[1]}`;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(postDate)) {
        skipped++;
        errors.push({ row: rowNum, reason: `post_date "${row.post_date}" must be YYYY-MM-DD or DD/MM/YYYY` });
        continue;
      }
    }

    const latRaw = String(row.lat ?? '').trim();
    const lngRaw = String(row.lng ?? '').trim();
    const lat    = latRaw ? parseFloat(latRaw) : null;
    const lng    = lngRaw ? parseFloat(lngRaw) : null;
    if ((latRaw && isNaN(lat)) || (lngRaw && isNaN(lng))) {
      skipped++;
      errors.push({ row: rowNum, reason: 'lat and lng must be valid decimal numbers' });
      continue;
    }

    const location    = String(row.location ?? '').trim() || null;
    const notes       = String(row.notes ?? '').trim() || '';
    const publishRaw  = String(row.publish ?? '').trim().toLowerCase();
    const publishedAt = publishRaw === 'true' ? new Date() : null;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const slug = await findUniqueSlug(client, slugify(title, 'travel'));
      await client.query(
        `INSERT INTO posts
           (post_type, title, slug, body_markdown, post_date, published_at, location, lat, lng)
         VALUES ('travel', $1, $2, $3, $4, $5, $6, $7, $8)`,
        [title, slug, notes, postDate, publishedAt, location, lat, lng]
      );
      await client.query('COMMIT');
      imported++;

      const rowPhotoNames = String(row.photos ?? '').split(';').map(s => s.trim()).filter(Boolean);
      if (rowPhotoNames.length) {
        const matchedFiles = [];
        for (const name of rowPhotoNames) {
          const file = photoByPath.get(name);
          if (file) {
            matchedFiles.push(file);
            photoByPath.delete(name); // consumed — prevents double-attach if two rows list the same name
          } else {
            errors.push({ row: rowNum, reason: `photo "${name}" was not found among the uploaded files` });
          }
        }
        if (matchedFiles.length) {
          const idResult = await pool.query(
            `SELECT id FROM posts WHERE slug = $1 AND post_type = 'travel'`, [slug],
          );
          const newPostId = idResult.rows[0]?.id;
          if (newPostId) {
            const { errors: attachErrors } = await attachMediaFiles(newPostId, matchedFiles, 0);
            for (const ae of attachErrors) errors.push({ row: rowNum, reason: `photo "${ae.file}": ${ae.error}` });
          }
        }
      }
    } catch (err) {
      await client.query('ROLLBACK');
      skipped++;
      logger.warn({ err, rowNum, title }, '[travel/import] Row insert failed');
      errors.push({ row: rowNum, reason: err.message });
    } finally {
      client.release();
    }
  }

  if (photoByPath.size) {
    removeUploadedFiles([...photoByPath.values()], 'not referenced by any CSV row');
  }

  await logAudit(req, 'travel.import', 'travel', null, { imported, skipped, total: rows.length });
  logger.info({ imported, skipped, total: rows.length }, '[travel/import] CSV import complete');

  res.json({ imported, skipped, errors });
});

// Admin: delete a single media item from post_media
router.delete('/:id/media/:mediaId', travelRateLimit, resolveUser, authenticate, async (req, res, next) => {
  const client = await pool.connect();
  try {
    // DELETE + posts.media_url resync must be atomic — wrap in a transaction
    // and audit like every other travel mutation (#522 L11).
    await client.query('BEGIN');
    const result = await client.query(
      `DELETE FROM post_media WHERE id = $1 AND post_id = $2 RETURNING id, media_url`,
      [req.params.mediaId, req.params.id]
    );
    if (!result.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Media item not found' });
    }

    const first = await client.query(
      `SELECT media_url, media_type FROM post_media WHERE post_id = $1 ORDER BY order_index, created_at LIMIT 1`,
      [req.params.id]
    );
    await client.query(
      'UPDATE posts SET media_url = $1, media_type = $2 WHERE id = $3',
      [first.rows[0]?.media_url || null, first.rows[0]?.media_type || null, req.params.id]
    );

    await client.query('COMMIT');

    await logAudit(req, 'travel.media_delete', 'travel', req.params.id, { mediaId: req.params.mediaId });
    res.json({ deleted: true });
  } catch (err) {
    await client.query('ROLLBACK');
    logger.error({ err }, '[travel] Request failed');
    next(err);
  } finally {
    client.release();
  }
});

export default router;
