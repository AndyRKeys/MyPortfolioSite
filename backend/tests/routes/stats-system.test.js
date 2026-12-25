/**
 * GET /api/stats/system: admin-only server resources (CPU, load, memory,
 * swap, uptime). systemStatus.js's reader is mocked; its own tests cover it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const SECRET = 'test-admin-secret-32-chars-minimum!';

vi.mock('../../db/pool.js', () => ({ pool: { query: vi.fn().mockResolvedValue({ rows: [] }) } }));
vi.mock('../../utils/audit.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../utils/systemStatus.js', () => ({ readSystem: vi.fn() }));

import { createApp } from '../../app.js';
import { readSystem } from '../../utils/systemStatus.js';
import { logger } from '../../utils/logger.js';

const app  = createApp();
const auth = () => `Bearer ${jwt.sign({ userId: 1 }, SECRET)}`;
const VIEW = {
  generatedAt: '2026-12-25T12:00:00.000Z',
  cpu: { cores: 4, usedPercent: 12 }, load: { one: 0.5, five: 0.4, fifteen: 0.3, perCore: 0.1 },
  memory: { totalBytes: 100, availableBytes: 60, usedBytes: 40, usedPercent: 40 },
  swap: { totalBytes: 10, usedBytes: 0, usedPercent: 0 },
  uptime: { seconds: 100, bootedAt: '2026-12-25T11:58:20.000Z', recentBoot: true }, alerts: [], errors: [],
};

beforeEach(() => {
  process.env.JWT_SECRET = SECRET;
  vi.clearAllMocks();
  readSystem.mockResolvedValue(VIEW);
});
afterEach(() => { delete process.env.JWT_SECRET; });

describe('GET /stats/system', () => {
  it('401 without an admin login, and reads nothing', async () => {
    const res = await request(app).get('/stats/system');
    expect(res.status).toBe(401);
    expect(readSystem).not.toHaveBeenCalled();
  });

  it('200 with the figures, never cached by the browser', async () => {
    const res = await request(app).get('/stats/system').set('Authorization', auth());
    expect(res.status).toBe(200);
    expect(res.body).toEqual(VIEW);
    expect(res.headers['cache-control']).toMatch(/no-store/);
  });

  it('logs a warning naming the alerts when any are raised', async () => {
    readSystem.mockResolvedValue({ ...VIEW, alerts: ['memory', 'load'] });
    const warn = vi.spyOn(logger, 'warn');
    await request(app).get('/stats/system').set('Authorization', auth());
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ alerts: ['memory', 'load'] }), '[stats/system] alert');
  });

  it('500 with a plain message if the reader throws', async () => {
    readSystem.mockRejectedValue(new Error('boom'));
    const res = await request(app).get('/stats/system').set('Authorization', auth());
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Could not read server resources' });
  });
});
