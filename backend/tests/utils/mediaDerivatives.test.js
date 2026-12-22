/**
 * Derivative paths, the "already processed?" check, and the post-save
 * reconcile that fixes travel-editor uploads stuck 'pending' (#634).
 * Real files in a throwaway uploads dir; the database is a stub.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import fs   from 'fs';
import os   from 'os';
import path from 'path';

const uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-deriv-'));
process.env.UPLOADS_DIR = uploadsDir;

const {
  derivativesFor, existingDerivatives, originalNameFromUrl, setMediaResult, reconcilePendingMedia,
} = await import('../../utils/mediaDerivatives.js');

const touch = (...parts) => fs.writeFileSync(path.join(uploadsDir, ...parts), 'x');

beforeEach(() => {
  fs.rmSync(uploadsDir, { recursive: true, force: true });
  for (const sub of ['original', 'full', 'thumb']) fs.mkdirSync(path.join(uploadsDir, sub), { recursive: true });
});
afterAll(() => fs.rmSync(uploadsDir, { recursive: true, force: true }));

describe('derivativesFor', () => {
  it('gives an image a WebP full and thumb', () => {
    expect(derivativesFor('1700-42.jpg', 'image/jpeg')).toEqual({
      isImage:   true,
      fullPath:  path.join(uploadsDir, 'full',  '1700-42.webp'),
      thumbPath: path.join(uploadsDir, 'thumb', '1700-42.webp'),
      fullUrl:   '/uploads/full/1700-42.webp',
      thumbUrl:  '/uploads/thumb/1700-42.webp',
    });
  });

  it('gives a video a .jpg thumb only', () => {
    expect(derivativesFor('1700-42.mp4', 'video/mp4')).toMatchObject({
      isImage: false, fullPath: null, fullUrl: null, thumbUrl: '/uploads/thumb/1700-42.jpg',
    });
  });

  it('falls back to the extension when there is no MIME type', () => {
    expect(derivativesFor('a.PNG', null).isImage).toBe(true);
    expect(derivativesFor('a.mov', undefined).isImage).toBe(false);
  });
});

describe('originalNameFromUrl', () => {
  it.each([
    ['/uploads/original/1700-42.jpg', '1700-42.jpg'],
    ['/uploads/original/../../etc/passwd', null],
    ['/uploads/original/a/b.jpg', null],
    ['https://example.com/x.jpg', null],
    ['/resources/images/sample.jpg', null],
    [undefined, null],
  ])('%s → %s', (url, name) => expect(originalNameFromUrl(url)).toBe(name));
});

describe('existingDerivatives', () => {
  it('returns the URLs when both image derivatives are on disk', async () => {
    touch('full', 'p.webp'); touch('thumb', 'p.webp');
    expect(await existingDerivatives('/uploads/original/p.jpg', 'image/jpeg'))
      .toEqual({ fullUrl: '/uploads/full/p.webp', thumbUrl: '/uploads/thumb/p.webp' });
  });

  it('returns null while the thumb is still missing (worker mid-way)', async () => {
    touch('full', 'p.webp');
    expect(await existingDerivatives('/uploads/original/p.jpg', 'image/jpeg')).toBeNull();
  });

  it('needs only the .jpg thumb for a video', async () => {
    touch('thumb', 'v.jpg');
    expect(await existingDerivatives('/uploads/original/v.mp4', 'video/mp4'))
      .toEqual({ fullUrl: null, thumbUrl: '/uploads/thumb/v.jpg' });
  });

  it('ignores URLs that are not our uploads', async () => {
    expect(await existingDerivatives('https://example.com/p.jpg', 'image/jpeg')).toBeNull();
  });
});

describe('setMediaResult', () => {
  it('updates posts and post_media by media_url and returns the row counts', async () => {
    const db = { query: vi.fn().mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValueOnce({ rowCount: 2 }) };
    const counts = await setMediaResult(db, '/uploads/original/p.jpg', { fullUrl: 'f', thumbUrl: 't', status: 'ready' });
    expect(counts).toEqual({ posts: 1, postMedia: 2 });
    expect(db.query.mock.calls.map((c) => c[1])).toEqual([
      ['f', 't', 'ready', '/uploads/original/p.jpg'],
      ['f', 't', 'ready', '/uploads/original/p.jpg'],
    ]);
    expect(db.query.mock.calls[0][0]).toMatch(/^UPDATE posts /);
    expect(db.query.mock.calls[1][0]).toMatch(/^UPDATE post_media /);
  });
});

describe('reconcilePendingMedia', () => {
  it('marks only the pending uploads whose derivatives exist as ready', async () => {
    touch('full', 'done.webp'); touch('thumb', 'done.webp');
    const db = { query: vi.fn().mockResolvedValue({ rowCount: 1, rows: [] }) };
    db.query.mockResolvedValueOnce({ rows: [
      { media_url: '/uploads/original/done.jpg', media_type: 'image/jpeg' },
      { media_url: '/uploads/original/busy.jpg', media_type: 'image/jpeg' },
    ] });

    expect(await reconcilePendingMedia(db, 'post-1')).toEqual({ pending: 2, marked: 1 });

    const [selectSql, selectParams] = db.query.mock.calls[0];
    expect(selectSql).toMatch(/media_status = 'pending'/);
    expect(selectParams).toEqual(['post-1', '/uploads/original/%']);
    const updates = db.query.mock.calls.slice(1);
    expect(updates).toHaveLength(2); // posts + post_media for done.jpg only
    for (const [, params] of updates) {
      expect(params).toEqual(['/uploads/full/done.webp', '/uploads/thumb/done.webp', 'ready', '/uploads/original/done.jpg']);
    }
  });

  it('does nothing when the post has no pending uploads', async () => {
    const db = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    expect(await reconcilePendingMedia(db, 'post-1')).toEqual({ pending: 0, marked: 0 });
    expect(db.query).toHaveBeenCalledTimes(1);
  });
});
