import { describe, it, expect, vi, beforeEach } from 'vitest';
import path from 'path';

// ── Mocks ────────────────────────────────────────────────────────────────────

vi.mock('../../db/pool.js', () => ({
  pool: { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 1 }) },
}));

vi.mock('sharp', () => ({
  default: vi.fn(() => ({
    rotate:  vi.fn().mockReturnThis(),
    resize:  vi.fn().mockReturnThis(),
    webp:    vi.fn().mockReturnThis(),
    toFile:  vi.fn().mockResolvedValue({}),
  })),
}));

// execFile(cmd, args, options, callback) — the callback is always last
vi.mock('child_process', () => ({
  execFile: vi.fn((...args) => args[args.length - 1](null, '', '')),
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, mkdirSync: vi.fn() };
});

process.env.JWT_SECRET   = 'test-secret-test-secret-test-secret-32';
process.env.UPLOADS_DIR  = '/tmp/test-uploads';

// ── Import under test ────────────────────────────────────────────────────────

const { processJob, registerMediaWorker } = await import('../../workers/mediaProcessor.js');
const { pool }       = await import('../../db/pool.js');
const sharp          = (await import('sharp')).default;
const { execFile }   = await import('child_process');
const { logger }     = await import('../../utils/logger.js');
const { FFMPEG_TIMEOUT_MS } = await import('../../utils/constants.js');

beforeEach(() => {
  vi.clearAllMocks();
  pool.query.mockResolvedValue({ rows: [], rowCount: 1 });
});

// ── Image processing ─────────────────────────────────────────────────────────

describe('processJob — image', () => {
  const imageJob = {
    data: { filePath: '/tmp/test-uploads/original/test.jpg', mimeType: 'image/jpeg' },
  };

  it('calls sharp twice (full + thumb)', async () => {
    await processJob(imageJob);
    expect(sharp).toHaveBeenCalledTimes(2);
  });

  it('updates both posts and post_media with full_url, thumb_url, and ready status', async () => {
    await processJob(imageJob);
    const calls = pool.query.mock.calls;
    const updateCalls = calls.filter(c => String(c[0]).includes('full_url'));
    expect(updateCalls.length).toBe(2); // posts + post_media
    updateCalls.forEach(([_sql, params]) => {
      expect(params[0]).toMatch(/^\/uploads\/full\//);
      expect(params[1]).toMatch(/^\/uploads\/thumb\//);
      expect(params[2]).toBe('ready');
    });
  });

  it('does not call ffmpeg for images', async () => {
    await processJob(imageJob);
    expect(execFile).not.toHaveBeenCalled();
  });

  // #634: without .rotate() the EXIF orientation is dropped, not applied
  it('auto-orients (rotate with no angle) before resizing, in both pipelines', async () => {
    await processJob(imageJob);
    for (const { value: pipeline } of sharp.mock.results) {
      expect(pipeline.rotate).toHaveBeenCalledWith();
      expect(pipeline.rotate.mock.invocationCallOrder[0])
        .toBeLessThan(pipeline.resize.mock.invocationCallOrder[0]);
    }
    expect(sharp.mock.results).toHaveLength(2);
  });

  it('writes the derivatives under full/ and thumb/ as <basename>.webp', async () => {
    await processJob(imageJob);
    const targets = sharp.mock.results.map(({ value }) => value.toFile.mock.calls[0][0]);
    expect(targets).toEqual([
      path.join('/tmp/test-uploads', 'full',  'test.webp'),
      path.join('/tmp/test-uploads', 'thumb', 'test.webp'),
    ]);
  });
});

// ── Unmatched update (#634) ──────────────────────────────────────────────────

describe('processJob — no row to update yet', () => {
  it('logs "[media] update matched 0 rows" with the media URL and still succeeds', async () => {
    pool.query.mockResolvedValue({ rows: [], rowCount: 0 });
    const warn = vi.spyOn(logger, 'warn');
    await processJob({ data: { filePath: '/tmp/test-uploads/original/early.jpg', mimeType: 'image/jpeg' } });
    const messages = warn.mock.calls.map((c) => c[1]);
    expect(messages.some((m) => m.startsWith('[media] update matched 0 rows — media_url=/uploads/original/early.jpg'))).toBe(true);
    warn.mockRestore();
  });

  it('does not warn when a row was updated', async () => {
    const warn = vi.spyOn(logger, 'warn');
    await processJob({ data: { filePath: '/tmp/test-uploads/original/linked.jpg', mimeType: 'image/jpeg' } });
    expect(warn.mock.calls.filter((c) => String(c[1]).includes('matched 0 rows'))).toHaveLength(0);
    warn.mockRestore();
  });
});

// ── Video processing ─────────────────────────────────────────────────────────

describe('processJob — video', () => {
  const videoJob = {
    data: { filePath: '/tmp/test-uploads/original/clip.mp4', mimeType: 'video/mp4' },
  };

  it('calls ffmpeg to extract a frame', async () => {
    await processJob(videoJob);
    expect(execFile).toHaveBeenCalledWith(
      'ffmpeg',
      expect.arrayContaining(['-ss', '1', '-vframes', '1']),
      expect.any(Object),
      expect.any(Function),
    );
  });

  // #634: a retry found the .jpg from the first attempt and waited at
  // "Overwrite? [y/N]" until pg-boss expired the job
  it('overwrites without prompting, never reads stdin, and has a timeout', async () => {
    await processJob(videoJob);
    const [, args, options] = execFile.mock.calls[0];
    expect(args).toContain('-y');
    expect(args).toContain('-nostdin');
    expect(args[args.length - 1]).toBe(path.join('/tmp/test-uploads', 'thumb', 'clip.jpg'));
    expect(options.timeout).toBe(FFMPEG_TIMEOUT_MS);
    expect(FFMPEG_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it('fails the job (marking it error) when ffmpeg is killed by the timeout', async () => {
    execFile.mockImplementationOnce((...args) => {
      const err = Object.assign(new Error('Command failed: ffmpeg'), { killed: true, signal: 'SIGKILL' });
      args[args.length - 1](err, '', '');
    });
    await expect(processJob(videoJob)).rejects.toThrow('Command failed');
    const errorCalls = pool.query.mock.calls.filter(c => c[1] && c[1][2] === 'error');
    expect(errorCalls.length).toBe(2);
  });

  it('does not call sharp for video', async () => {
    await processJob(videoJob);
    expect(sharp).not.toHaveBeenCalled();
  });

  it('sets thumb_url but leaves full_url null in DB', async () => {
    await processJob(videoJob);
    const calls = pool.query.mock.calls;
    const updateCalls = calls.filter(c => String(c[0]).includes('thumb_url'));
    expect(updateCalls.length).toBe(2);
    updateCalls.forEach(([_sql, params]) => {
      expect(params[0]).toBeNull();                    // full_url
      expect(params[1]).toMatch(/^\/uploads\/thumb\//); // thumb_url
      expect(params[2]).toBe('ready');
    });
  });
});

// ── Worker registration (pg-boss batch handling, v10 to v12) ─────────────────

describe('registerMediaWorker', () => {
  it('creates the queue then registers a worker', async () => {
    const boss = { createQueue: vi.fn().mockResolvedValue(), work: vi.fn().mockResolvedValue() };
    await registerMediaWorker(boss);
    expect(boss.createQueue).toHaveBeenCalled();
    expect(boss.work).toHaveBeenCalled();
    // createQueue must run before work (queue must exist before subscribing)
    expect(boss.createQueue.mock.invocationCallOrder[0])
      .toBeLessThan(boss.work.mock.invocationCallOrder[0]);
  });

  it('unwraps the pg-boss job batch (array) before processing', async () => {
    let handler;
    const boss = {
      createQueue: vi.fn().mockResolvedValue(),
      work: vi.fn((_name, _opts, cb) => { handler = cb; return Promise.resolve(); }),
    };
    await registerMediaWorker(boss);

    // pg-boss (v10 to v12) hands the callback an ARRAY of jobs — this is the regression
    // that broke every upload with "Cannot destructure property 'filePath'".
    await handler([
      { data: { filePath: '/tmp/test-uploads/original/a.jpg', mimeType: 'image/jpeg' } },
    ]);

    // Two sharp calls (full + thumb) prove the single job inside the batch was processed.
    expect(sharp).toHaveBeenCalledTimes(2);
  });
});

// ── Error handling ────────────────────────────────────────────────────────────

describe('processJob — error handling', () => {
  it('sets media_status to error when sharp throws', async () => {
    sharp.mockImplementationOnce(() => ({
      rotate: vi.fn().mockReturnThis(),
      resize: vi.fn().mockReturnThis(),
      webp:   vi.fn().mockReturnThis(),
      toFile: vi.fn().mockRejectedValue(new Error('sharp failed')),
    }));

    await expect(processJob({
      data: { filePath: '/tmp/test-uploads/original/bad.jpg', mimeType: 'image/jpeg' },
    })).rejects.toThrow('sharp failed');

    const errorCalls = pool.query.mock.calls.filter(c => c[1] && c[1][2] === 'error');
    expect(errorCalls.length).toBeGreaterThan(0);
  });
});
