/** GET /deploy/status carries the active run (#738); finding it is tests/utils/deployActiveRun.test.js. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const SECRET = 'test-admin-secret-32-chars-minimum!';
const git = vi.hoisted(() => ({ fail: false }));

vi.mock('../../db/pool.js', () => ({ pool: { query: vi.fn().mockResolvedValue({ rows: [] }) } }));
vi.mock('../../utils/shell.js', () => ({
  spawnPromise: vi.fn().mockImplementation(() => (git.fail ? Promise.reject(new Error('no git')) : Promise.resolve('x\n'))),
  spawnStream: vi.fn(),
}));
vi.mock('../../utils/deployActiveRun.js', () => ({ readActiveRun: vi.fn() }));

import { createApp } from '../../app.js';
import { readActiveRun } from '../../utils/deployActiveRun.js';

const app = createApp();
const RUN = { run_id: '11111111-aaaa-4aaa-8aaa-111111111111', state: 'running', kind: 'deploy', branch: 'dev', started_at: '2026-12-27 14:01:25' };
const status = () => request(app).get('/deploy/status').set('Authorization', `Bearer ${jwt.sign({ userId: 1 }, SECRET)}`);

beforeEach(() => { process.env.JWT_SECRET = SECRET; git.fail = false; readActiveRun.mockReset(); });
afterEach(() => { delete process.env.JWT_SECRET; });

describe('GET /deploy/status active_run (#738)', () => {
  it('is the run in progress, even when git is unavailable mid-deploy', async () => {
    readActiveRun.mockResolvedValue(RUN);
    expect((await status()).body.active_run).toEqual(RUN);
    git.fail = true;
    const res = await status();
    expect(res.body.git_error).toBeTruthy();
    expect(res.body.active_run).toEqual(RUN);
  });

  it('is null when nothing is running', async () => {
    readActiveRun.mockResolvedValue(null);
    expect((await status()).body.active_run).toBeNull();
  });

  it('needs a login', async () => {
    expect((await request(app).get('/deploy/status')).status).toBe(401);
    expect(readActiveRun).not.toHaveBeenCalled();
  });
});
