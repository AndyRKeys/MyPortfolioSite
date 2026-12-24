/**
 * Travel-editor uploads on real PostgreSQL (#634): the job can finish before
 * the memory is saved, and the save must still end up 'ready'. Also the
 * re-processing of rows already stuck 'pending'. Real sharp, real files in a
 * throwaway uploads dir.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import fs   from 'fs';
import os   from 'os';
import path from 'path';

// paths.js reads UPLOADS_DIR when first imported, so set it before the app loads
const uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'travel-media-db-'));
process.env.UPLOADS_DIR = uploadsDir;

const sharp = (await import('sharp')).default;
const { api, pool, resetWorkspace } = await import('./helpers.js');
const { processJob } = await import('../../workers/mediaProcessor.js');
const { reprocessStuckMedia } = await import('../../utils/mediaReprocess.js');

const original = (name) => path.join(uploadsDir, 'original', name);
const url      = (name) => `/uploads/original/${name}`;

// A small real JPEG "uploaded" to original/
const upload = (name) => sharp({ create: { width: 64, height: 48, channels: 3, background: '#3366cc' } })
  .jpeg().toFile(original(name));

const mediaRows = async () => (await pool.query(
  'SELECT media_url, media_status, full_url, thumb_url FROM post_media ORDER BY media_url')).rows;

beforeAll(() => {
  for (const sub of ['original', 'full', 'thumb']) fs.mkdirSync(path.join(uploadsDir, sub), { recursive: true });
});
beforeEach(async () => {
  await resetWorkspace();
  await pool.query('TRUNCATE posts CASCADE');
});
afterAll(async () => {
  fs.rmSync(uploadsDir, { recursive: true, force: true });
  await pool.end();
});

describe('travel editor: upload processed before the save', () => {
  it('a new memory saved after the job finished is ready, not stuck pending', async () => {
    await upload('early.jpg');
    // The job runs first: no post_media row exists yet, so its UPDATE matches nothing
    await processJob({ data: { filePath: original('early.jpg'), mimeType: 'image/jpeg' } });

    const res = await api('post', '/travel').send({
      title: 'Lisbon', media_items: [{ url: url('early.jpg'), type: 'image/jpeg' }],
    });
    expect(res.status).toBe(201);
    expect(res.body.media[0]).toMatchObject({
      url: url('early.jpg'), media_status: 'ready',
      full_url: '/uploads/full/early.webp', thumb_url: '/uploads/thumb/early.webp',
    });
    expect(await mediaRows()).toEqual([{
      media_url: url('early.jpg'), media_status: 'ready',
      full_url: '/uploads/full/early.webp', thumb_url: '/uploads/thumb/early.webp',
    }]);
  });

  it('adding a processed upload to an existing memory (PUT) marks it ready too', async () => {
    const created = await api('post', '/travel').send({ title: 'Porto' });
    await upload('later.jpg');
    await processJob({ data: { filePath: original('later.jpg'), mimeType: 'image/jpeg' } });

    const res = await api('put', `/travel/${created.body.id}`).send({
      title: 'Porto', media_items: [{ url: url('later.jpg'), type: 'image/jpeg' }],
    });
    expect(res.status).toBe(200);
    expect(res.body.media[0].media_status).toBe('ready');
  });

  it('an upload still processing stays pending, and the worker marks it ready once the row exists', async () => {
    await upload('slow.jpg');
    const res = await api('post', '/travel').send({
      title: 'Faro', media_items: [{ url: url('slow.jpg'), type: 'image/jpeg' }],
    });
    expect(res.body.media[0].media_status).toBe('pending');

    await processJob({ data: { filePath: original('slow.jpg'), mimeType: 'image/jpeg' } });
    expect((await mediaRows())[0]).toMatchObject({ media_status: 'ready', thumb_url: '/uploads/thumb/slow.webp' });
  });
});

describe('re-processing uploads already stuck pending', () => {
  async function stuckRow(name, minutesAgo = 60) {
    const { rows } = await pool.query(
      `INSERT INTO posts (post_type, title, slug) VALUES ('travel', $1, $1) RETURNING id`, [`stuck-${name}`]);
    await pool.query(
      `INSERT INTO post_media (post_id, media_url, media_type, media_status, created_at)
       VALUES ($1, $2, 'image/jpeg', 'pending', NOW() - make_interval(mins => $3))`,
      [rows[0].id, url(name), minutesAgo]);
  }

  it('marks ready from disk, processes again, marks a missing original error, and leaves recent rows', async () => {
    await upload('raced.jpg');
    await processJob({ data: { filePath: original('raced.jpg'), mimeType: 'image/jpeg' } }); // derivatives exist
    await stuckRow('raced.jpg');
    await upload('neverdone.jpg');
    await stuckRow('neverdone.jpg');
    await stuckRow('gone.jpg');
    await upload('fresh.jpg');
    await stuckRow('fresh.jpg', 1);

    const dry = await reprocessStuckMedia({ db: pool, olderThanMinutes: 15, dryRun: true, processJob });
    expect(dry.map((r) => [r.mediaUrl, r.action])).toEqual([
      [url('gone.jpg'), 'missing-original'],
      [url('neverdone.jpg'), 'reprocessed'],
      [url('raced.jpg'), 'ready-from-disk'],
    ]);
    expect((await mediaRows()).every((r) => r.media_status === 'pending')).toBe(true); // dry run changed nothing

    const results = await reprocessStuckMedia({ db: pool, olderThanMinutes: 15, processJob });
    expect(results.map((r) => r.action)).toEqual(['missing-original', 'reprocessed', 'ready-from-disk']);
    expect((await mediaRows()).map((r) => [r.media_url, r.media_status])).toEqual([
      [url('fresh.jpg'), 'pending'],
      [url('gone.jpg'), 'error'],
      [url('neverdone.jpg'), 'ready'],
      [url('raced.jpg'), 'ready'],
    ]);
    expect(fs.existsSync(path.join(uploadsDir, 'thumb', 'neverdone.webp'))).toBe(true);

    // Running it again finds nothing old and pending
    expect(await reprocessStuckMedia({ db: pool, olderThanMinutes: 15, processJob })).toEqual([]);
  });
});
