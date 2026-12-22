/**
 * POST /deploy on prod (#627): always deploys main. Any branch sent — even a
 * real one on origin — is ignored, never queued.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const ADMIN_SECRET = 'test-admin-secret-32-chars-minimum!';

// Must be set before routes/deploy.js is imported: it reads DEPLOY_ENV at load
const { originalEnv } = vi.hoisted(() => {
  const originalEnv = process.env.DEPLOY_ENV;
  process.env.DEPLOY_ENV = 'prod';
  return { originalEnv };
});

vi.mock('../../db/pool.js', () => ({
  pool: { query: vi.fn().mockResolvedValue({ rows: [] }) },
}));

vi.mock('../../utils/shell.js', () => ({
  spawnPromise: vi.fn().mockImplementation((_cmd, args) => {
    if (args.includes('--sort=-committerdate')) return Promise.resolve('  origin/dev\n  origin/main\n  origin/feature/x\n');
    return Promise.resolve('');
  }),
  spawnStream: vi.fn().mockImplementation(() => (async function* () {})()),
}));

// Real newRunId / RUN_ID_RE / MAX_WAIT_MS (#632); queue + tail mocked
vi.mock('../../utils/deployQueue.js', async (importOriginal) => ({
  ...(await importOriginal()),
  writeQueueTrigger: vi.fn().mockResolvedValue(undefined),
  tailLogFile: vi.fn().mockImplementation(async function* () {
    yield '║  ✅  DEPLOY COMPLETE — prod — 2026-12-22 18:00:00';
  }),
}));

vi.mock('fs/promises', async (importOriginal) => {
  const orig = await importOriginal();
  const access = vi.fn().mockResolvedValue(undefined);
  const stat   = vi.fn().mockResolvedValue({ size: 0 });
  return { ...orig, default: { ...orig, access, stat }, access, stat };
});

import { createApp } from '../../app.js';
import { writeQueueTrigger } from '../../utils/deployQueue.js';

const app = createApp();
const deploy = (body) => request(app)
  .post('/deploy')
  .set('Authorization', `Bearer ${jwt.sign({ userId: 1 }, ADMIN_SECRET)}`)
  .send(body);

beforeEach(() => { process.env.JWT_SECRET = ADMIN_SECRET; vi.clearAllMocks(); });
afterEach(() => { delete process.env.JWT_SECRET; });
afterAll(() => {
  if (originalEnv === undefined) delete process.env.DEPLOY_ENV;
  else process.env.DEPLOY_ENV = originalEnv;
});

describe('POST /deploy on prod — always main (#627)', () => {
  it('queues main when no branch is sent', async () => {
    const res = await deploy(undefined);
    expect(res.status).toBe(200);
    expect(writeQueueTrigger).toHaveBeenCalledWith('prod', { rollbackSha: null, branch: 'main', runId: expect.any(String) });
  });

  it.each(['dev', 'feature/x', 'not-on-origin', '../../etc/passwd'])(
    'ignores branch=%s and queues main', async (branch) => {
      const res = await deploy({ branch });
      expect(res.status).toBe(200);
      expect(writeQueueTrigger).toHaveBeenCalledTimes(1);
      expect(writeQueueTrigger).toHaveBeenCalledWith('prod', { rollbackSha: null, branch: 'main', runId: expect.any(String) });
    });
});
