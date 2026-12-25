/**
 * GET /api/stats/jobs (#606): admin-only scheduled job status.
 * jobStatus.js is mocked; its own tests cover the rows.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const SECRET = 'test-admin-secret-32-chars-minimum!';

vi.mock('../../db/pool.js', () => ({ pool: { query: vi.fn().mockResolvedValue({ rows: [] }) } }));
vi.mock('../../utils/audit.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../utils/jobStatus.js', () => ({ readJobStatuses: vi.fn() }));

import { createApp } from '../../app.js';
import { readJobStatuses } from '../../utils/jobStatus.js';
import { logger } from '../../utils/logger.js';

const app  = createApp();
const auth = () => `Bearer ${jwt.sign({ userId: 1 }, SECRET)}`;

const VIEW = {
  env: 'prod', generatedAt: '2026-12-25T12:00:00.000Z', anyFailed: true,
  jobs: [
    { id: 'backup', label: 'Prod backup', state: 'ok', reason: 'ok', lastRunAt: '2026-12-25T02:00:00Z', details: {} },
    { id: 'deploy-daemon', label: 'Deploy daemon', state: 'fail', reason: 'not-running', lastRunAt: null, details: {} },
  ],
};

beforeEach(() => {
  process.env.JWT_SECRET = SECRET;
  vi.clearAllMocks();
  readJobStatuses.mockResolvedValue(VIEW);
});
afterEach(() => { delete process.env.JWT_SECRET; });

describe('GET /stats/jobs', () => {
  it('401 without an admin login, and reads nothing', async () => {
    const res = await request(app).get('/stats/jobs');
    expect(res.status).toBe(401);
    expect(readJobStatuses).not.toHaveBeenCalled();
  });

  it('200 with the job rows for an admin', async () => {
    const res = await request(app).get('/stats/jobs').set('Authorization', auth());
    expect(res.status).toBe(200);
    expect(res.body).toEqual(VIEW);
  });

  it('is never cached by the browser or a proxy', async () => {
    const res = await request(app).get('/stats/jobs').set('Authorization', auth());
    expect(res.headers['cache-control']).toMatch(/no-store/);
  });

  it('logs the outcome with each row state', async () => {
    const info = vi.spyOn(logger, 'info');
    await request(app).get('/stats/jobs').set('Authorization', auth());
    const call = info.mock.calls.find(([, msg]) => msg === '[stats/jobs] served');
    expect(call?.[0]).toEqual({ anyFailed: true, states: { backup: 'ok', 'deploy-daemon': 'fail' } });
    info.mockRestore();
  });

  it('500 with a plain error when the status cannot be read, and logs why', async () => {
    readJobStatuses.mockRejectedValue(new Error('EIO'));
    const error = vi.spyOn(logger, 'error');
    const res = await request(app).get('/stats/jobs').set('Authorization', auth());
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Could not read job status' });
    expect(error.mock.calls.some(([obj, msg]) => msg === '[stats/jobs] failed' && obj.err === 'EIO')).toBe(true);
    error.mockRestore();
  });
});
