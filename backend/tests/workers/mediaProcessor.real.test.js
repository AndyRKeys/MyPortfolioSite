/**
 * The media worker with the real sharp and ffmpeg (#634), on throwaway files.
 * Only the database is faked. The fixtures are made here, so no binary files
 * are committed. The ffmpeg test is skipped where ffmpeg isn't installed (the
 * backend image has it).
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'child_process';
import fs   from 'fs';
import os   from 'os';
import path from 'path';

vi.mock('../../db/pool.js', () => ({
  pool: { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 1 }) },
}));

// paths.js reads UPLOADS_DIR when first imported
const uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-real-'));
process.env.UPLOADS_DIR = uploadsDir;
for (const sub of ['original', 'full', 'thumb']) fs.mkdirSync(path.join(uploadsDir, sub));

const sharp = (await import('sharp')).default;
const { processJob } = await import('../../workers/mediaProcessor.js');

const hasFfmpeg = (() => {
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; }
})();

afterAll(() => fs.rmSync(uploadsDir, { recursive: true, force: true }));

const RED  = { r: 255, g: 0, b: 0 };
const BLUE = { r: 0, g: 0, b: 255 };

// The colour at (x, y) of an image file, as { r, g, b }
async function pixel(file, x, y) {
  const { data, info } = await sharp(file).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const i = (y * info.width + x) * info.channels;
  return { r: data[i], g: data[i + 1], b: data[i + 2] };
}
const near = (a, b) => Math.abs(a.r - b.r) < 60 && Math.abs(a.g - b.g) < 60 && Math.abs(a.b - b.b) < 60;

describe('image orientation (EXIF)', () => {
  // A 600×400 landscape JPEG, left half red and right half blue, tagged
  // Orientation 6 ("rotate 90° clockwise to display"), as a phone writes a
  // portrait photo. Displayed correctly it is 400×600 with red on top.
  const original = path.join(uploadsDir, 'original', 'portrait.jpg');

  beforeAll(async () => {
    const half = (colour) => sharp({ create: { width: 300, height: 400, channels: 3, background: colour } }).png().toBuffer();
    await sharp({ create: { width: 600, height: 400, channels: 3, background: RED } })
      .composite([{ input: await half(BLUE), left: 300, top: 0 }])
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toFile(original);
    expect((await sharp(original).metadata()).orientation).toBe(6);
  });

  it('writes the full-size WebP upright: portrait dimensions, red on top', async () => {
    await processJob({ data: { filePath: original, mimeType: 'image/jpeg' } });
    const full = path.join(uploadsDir, 'full', 'portrait.webp');
    const meta = await sharp(full).metadata();
    expect([meta.width, meta.height]).toEqual([400, 600]);
    expect(meta.orientation ?? 1).toBe(1);
    expect(near(await pixel(full, 200, 10), RED)).toBe(true);
    expect(near(await pixel(full, 200, 590), BLUE)).toBe(true);
  });

  it('writes the square thumb upright too: red at the top, blue at the bottom', async () => {
    const thumb = path.join(uploadsDir, 'thumb', 'portrait.webp');
    const meta = await sharp(thumb).metadata();
    expect([meta.width, meta.height]).toEqual([400, 400]);
    // Unrotated, the left edge would be red top to bottom
    expect(near(await pixel(thumb, 5, 5), RED)).toBe(true);
    expect(near(await pixel(thumb, 5, 394), BLUE)).toBe(true);
  });
});

describe.skipIf(!hasFfmpeg)('video thumbnail with ffmpeg', () => {
  const original = path.join(uploadsDir, 'original', 'clip.mp4');
  const thumb    = path.join(uploadsDir, 'thumb', 'clip.jpg');

  beforeAll(() => {
    execFileSync('ffmpeg', ['-nostdin', '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=10',
      '-t', '2', '-pix_fmt', 'yuv420p', original]);
  });

  // Before #634 ffmpeg asked "Overwrite? [y/N]" and waited for an answer on
  // stdin that never came, so a retry hung until the job expired.
  it('overwrites a thumb left by an earlier attempt instead of hanging', async () => {
    fs.writeFileSync(thumb, 'left over from a failed attempt');
    const started = Date.now();
    await processJob({ data: { filePath: original, mimeType: 'video/mp4' } });
    expect(Date.now() - started).toBeLessThan(15000);
    const meta = await sharp(thumb).metadata();
    expect(meta.format).toBe('jpeg');
    expect([meta.width, meta.height]).toEqual([160, 120]);
  }, 20000);
});
