/**
 * Deploy options on prod (#616): only Dry run. Add sample data, Skip
 * regression tests and Install host scripts (#652) are dev only: a 400, and
 * nothing queued.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const ADMIN_SECRET = 'test-admin-secret-32-chars-minimum!';

const { originalEnv } = vi.hoisted(() => {
  const originalEnv = process.env.DEPLOY_ENV;
  process.env.DEPLOY_ENV = 'prod';
  return { originalEnv };
});

vi.mock('../../db/pool.js', () => ({ pool: { query: vi.fn().mockResolvedValue({ rows: [] }) } }));
vi.mock('../../utils/audit.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../utils/shell.js', () => ({
  spawnPromise: vi.fn().mockResolvedValue('main\n'),
  spawnStream: vi.fn().mockImplementation(() => (async function* () {})()),
}));
vi.mock('../../utils/deployQueue.js', async (importOriginal) => ({
  ...(await importOriginal()),
  writeQueueTrigger: vi.fn().mockResolvedValue(undefined),
  tailLogFile: vi.fn().mockImplementation(async function* () {
    yield '║  🧪  DEPLOY DRY RUN — prod — 2026-12-22 18:00:00';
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
const auth = () => `Bearer ${jwt.sign({ userId: 1 }, ADMIN_SECRET)}`;
const deploy = (body) => request(app).post('/deploy').set('Authorization', auth()).send(body);

let queueDir;
beforeEach(() => {
  process.env.JWT_SECRET = ADMIN_SECRET;
  queueDir = mkdtempSync(join(tmpdir(), 'deploy-options-prod-'));
  process.env.DEPLOY_QUEUE_DIR = queueDir;
  writeFileSync(join(queueDir, '.daemon-features'), 'deploy_options=1\noptions_queue=opts\ninstance=0123abcd\n');
  vi.clearAllMocks();
});
afterEach(() => {
  delete process.env.JWT_SECRET;
  delete process.env.DEPLOY_QUEUE_DIR;
  rmSync(queueDir, { recursive: true, force: true });
});
afterAll(() => {
  if (originalEnv === undefined) delete process.env.DEPLOY_ENV;
  else process.env.DEPLOY_ENV = originalEnv;
});

describe('POST /deploy on prod — options (#616)', () => {
  it('queues a dry run of main', async () => {
    const res = await deploy({ options: { dry_run: true } });
    expect(res.status).toBe(200);
    expect(writeQueueTrigger).toHaveBeenCalledWith('prod', { rollbackSha: null, branch: 'main', runId: expect.any(String), options: ['dry_run'] });
  });

  it.each(['seed', 'skip_regression', 'skip_vitest', 'skip_browser', 'install_host_scripts'])('refuses %s with 400 and queues nothing', async (name) => {
    const res = await deploy({ options: { [name]: true } });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(`Deploy option '${name}' is not available on prod`);
    expect(writeQueueTrigger).not.toHaveBeenCalled();
  });

  it('refuses a dev-only option even when false (it is not an option here)', async () => {
    expect((await deploy({ options: { seed: false } })).status).toBe(400);
    expect(writeQueueTrigger).not.toHaveBeenCalled();
  });

  it('#652: refuses install_host_scripts even from a daemon that applies it, true or false', async () => {
    writeFileSync(join(queueDir, '.daemon-features'),
      'deploy_options=1\noptions_queue=opts\noptions=seed,dry_run,skip_regression,skip_vitest,skip_browser,install_host_scripts\ninstance=0123abcd\n');
    for (const value of [true, false]) {
      const res = await deploy({ options: { install_host_scripts: value } });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Deploy option 'install_host_scripts' is not available on prod");
    }
    expect(writeQueueTrigger).not.toHaveBeenCalled();
  });

  it('offers only dry_run on the status', async () => {
    const res = await request(app).get('/deploy/status').set('Authorization', auth());
    expect(res.body).toMatchObject({ env: 'prod', deploy_options: ['dry_run'], options_supported: true });
  });
});
