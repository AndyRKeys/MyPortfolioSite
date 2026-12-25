/**
 * GET /api/stats/storage (#534): admin-only, cached for STORAGE_CACHE_MS.
 * storageStatus.js's reader is mocked; its own tests cover the parts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const SECRET = 'test-admin-secret-32-chars-minimum!';

vi.mock('../../db/pool.js', () => ({ pool: { query: vi.fn().mockResolvedValue({ rows: [] }) } }));
vi.mock('../../utils/audit.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../utils/storageStatus.js', () => ({ readStorage: vi.fn() }));

import { createApp } from '../../app.js';
import { readStorage } from '../../utils/storageStatus.js';
import { resetStorageCache } from '../../routes/stats.js';
import { logger } from '../../utils/logger.js';

const app  = createApp();
const auth = () => `Bearer ${jwt.sign({ userId: 1 }, SECRET)}`;
const VIEW = {
  env: 'dev', generatedAt: '2026-12-25T12:00:00.000Z',
  disk: { totalBytes: 100, usedBytes: 70, freeBytes: 30, usedPercent: 70 },
  database: { name: 'portfolio_dev', bytes: 5 }, uploads: { bytes: 6, files: 1, skipped: 0 }, backups: null, errors: [],
};

beforeEach(() => {
  process.env.JWT_SECRET = SECRET;
  vi.clearAllMocks();
  resetStorageCache();
  readStorage.mockResolvedValue(VIEW);
});
afterEach(() => { delete process.env.JWT_SECRET; vi.useRealTimers(); });

describe('GET /stats/storage', () => {
  it('401 without an admin login, and reads nothing', async () => {
    const res = await request(app).get('/stats/storage');
    expect(res.status).toBe(401);
    expect(readStorage).not.toHaveBeenCalled();
  });

  it('200 with the storage parts, not cached on the first call', async () => {
    const res = await request(app).get('/stats/storage').set('Authorization', auth());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ...VIEW, cached: false });
    expect(res.headers['cache-control']).toMatch(/no-store/);
  });

  it('a second call within 5 minutes comes from the cache', async () => {
    await request(app).get('/stats/storage').set('Authorization', auth());
    const res = await request(app).get('/stats/storage').set('Authorization', auth());
    expect(res.body.cached).toBe(true);
    expect(readStorage).toHaveBeenCalledTimes(1);
  });

  it('reads again after 5 minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-12-25T12:00:00Z'));
    await request(app).get('/stats/storage').set('Authorization', auth());
    vi.setSystemTime(Date.parse('2026-12-25T12:05:01Z'));
    const res = await request(app).get('/stats/storage').set('Authorization', auth());
    expect(res.body.cached).toBe(false);
    expect(readStorage).toHaveBeenCalledTimes(2);
  });

  it('logs errors, cached, file count and skipped', async () => {
    const info = vi.spyOn(logger, 'info');
    await request(app).get('/stats/storage').set('Authorization', auth());
    const call = info.mock.calls.find(([, msg]) => msg === '[stats/storage] served');
    expect(call?.[0]).toEqual({ errors: [], cached: false, uploadsFiles: 1, skipped: 0 });
    info.mockRestore();
  });

  it('500 only when the reader itself throws', async () => {
    readStorage.mockRejectedValue(new Error('boom'));
    const res = await request(app).get('/stats/storage').set('Authorization', auth());
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Could not read storage' });
  });
});
