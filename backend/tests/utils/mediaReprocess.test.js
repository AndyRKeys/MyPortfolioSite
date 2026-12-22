/**
 * reprocessStuckMedia (#634) with a stub database and real files in a
 * throwaway uploads dir. tests/db/travelMedia.db.test.js runs it against real
 * PostgreSQL too.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import fs   from 'fs';
import os   from 'os';
import path from 'path';

const uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-reprocess-'));
process.env.UPLOADS_DIR = uploadsDir;

const { reprocessStuckMedia } = await import('../../utils/mediaReprocess.js');

const touch = (...parts) => fs.writeFileSync(path.join(uploadsDir, ...parts), 'x');

function stubDb(stuck) {
  const db = { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 1 }) };
  db.query.mockResolvedValueOnce({ rows: stuck });
  return db;
}
const updates = (db) => db.query.mock.calls.slice(1).map(([sql, params]) => [sql.split(' ')[1], params[2], params[3]]);

beforeEach(() => {
  fs.rmSync(uploadsDir, { recursive: true, force: true });
  for (const sub of ['original', 'full', 'thumb']) fs.mkdirSync(path.join(uploadsDir, sub), { recursive: true });
});
afterAll(() => fs.rmSync(uploadsDir, { recursive: true, force: true }));

describe('reprocessStuckMedia', () => {
  const STUCK = [
    { media_url: '/uploads/original/done.jpg', media_type: 'image/jpeg' },
    { media_url: '/uploads/original/todo.mp4', media_type: null },
    { media_url: '/uploads/original/bad.jpg',  media_type: 'image/jpeg' },
    { media_url: '/uploads/original/gone.jpg', media_type: 'image/jpeg' },
    { media_url: 'https://example.com/x.jpg',  media_type: 'image/jpeg' },
  ];
  beforeEach(() => {
    touch('full', 'done.webp'); touch('thumb', 'done.webp');
    touch('original', 'todo.mp4'); touch('original', 'bad.jpg');
  });

  it('passes the age to the query and reports what it did per upload', async () => {
    const db = stubDb(STUCK);
    const processJob = vi.fn(async ({ data }) => {
      if (data.filePath.endsWith('bad.jpg')) throw new Error('Input file is corrupt');
    });

    const results = await reprocessStuckMedia({ db, olderThanMinutes: 30, processJob });

    expect(db.query.mock.calls[0][1]).toEqual([30]);
    expect(results).toEqual([
      { mediaUrl: '/uploads/original/done.jpg', action: 'ready-from-disk' },
      { mediaUrl: '/uploads/original/todo.mp4', action: 'reprocessed' },
      { mediaUrl: '/uploads/original/bad.jpg',  action: 'failed', detail: 'Input file is corrupt' },
      { mediaUrl: '/uploads/original/gone.jpg', action: 'missing-original' },
      { mediaUrl: 'https://example.com/x.jpg',  action: 'skipped', detail: 'not an /uploads/original/ upload' },
    ]);
    // The MIME type falls back to the extension when the row has none
    expect(processJob.mock.calls.map(([job]) => job.data)).toEqual([
      { filePath: path.join(uploadsDir, 'original', 'todo.mp4'), mimeType: 'video/mp4' },
      { filePath: path.join(uploadsDir, 'original', 'bad.jpg'),  mimeType: 'image/jpeg' },
    ]);
    expect(updates(db)).toEqual([
      ['posts', 'ready', '/uploads/original/done.jpg'], ['post_media', 'ready', '/uploads/original/done.jpg'],
      ['posts', 'error', '/uploads/original/gone.jpg'], ['post_media', 'error', '/uploads/original/gone.jpg'],
    ]);
  });

  it('changes nothing and runs no job in a dry run', async () => {
    const db = stubDb(STUCK);
    const processJob = vi.fn();
    const results = await reprocessStuckMedia({ db, olderThanMinutes: 15, dryRun: true, processJob });
    expect(results.map((r) => r.action)).toEqual(['ready-from-disk', 'reprocessed', 'reprocessed', 'missing-original', 'skipped']);
    expect(processJob).not.toHaveBeenCalled();
    expect(db.query).toHaveBeenCalledTimes(1);
  });
});
