/**
 * Deploy refuses when the deploy daemon is not running (#606): with no fresh
 * .daemon-features heartbeat, POST /deploy and /deploy/rollback return 503 and
 * queue nothing; /deploy/status says whether the daemon is running.
 * Real temp queue folder; git and the trigger write are mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { mkdtempSync, writeFileSync, readdirSync, rmSync, utimesSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const ADMIN_SECRET = 'test-admin-secret-32-chars-minimum!';
const SHA = 'abcdef0123456789abcdef0123456789abcdef01';

const { originalEnv } = vi.hoisted(() => {
  const originalEnv = process.env.DEPLOY_ENV;
  process.env.DEPLOY_ENV = 'dev';
  return { originalEnv };
});

vi.mock('../../db/pool.js', () => ({ pool: { query: vi.fn().mockResolvedValue({ rows: [] }) } }));
vi.mock('../../utils/audit.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../utils/shell.js', () => ({
  spawnPromise: vi.fn().mockImplementation((_cmd, args) => {
    if (args.includes('--sort=-committerdate')) return Promise.resolve('  origin/dev\n  origin/main\n');
    if (args.includes('rev-parse') && args.includes('--abbrev-ref')) return Promise.resolve('dev\n');
    if (args.includes('rev-list') && args.includes('--count')) return Promise.resolve('0\n');
    if (args.includes('log') && args.includes('--format=%H')) return Promise.resolve(`${SHA}\n`);
    return Promise.resolve(`${SHA}\n`);
  }),
  spawnStream: vi.fn().mockImplementation(() => (async function* () {})()),
}));
vi.mock('../../utils/deployQueue.js', async (importOriginal) => ({
  ...(await importOriginal()),
  writeQueueTrigger: vi.fn().mockResolvedValue(undefined),
  tailLogFile: vi.fn().mockImplementation(async function* () {
    yield '║  ✅  DEPLOY COMPLETE — dev — 2026-12-25 18:00:00';
  }),
}));

import { createApp } from '../../app.js';
import { writeQueueTrigger } from '../../utils/deployQueue.js';
import { logger } from '../../utils/logger.js';

const app = createApp();
const auth = () => `Bearer ${jwt.sign({ userId: 1 }, ADMIN_SECRET)}`;
const ERROR = 'Deploy daemon not running: nothing would process this deploy';

let queueDir;
function heartbeat(ageSeconds) {
  const f = join(queueDir, '.daemon-features');
  writeFileSync(f, 'deploy_options=1\noptions_queue=opts\ninstance=0123abcd\npid=1\n');
  const t = (Date.now() - ageSeconds * 1000) / 1000;
  utimesSync(f, t, t);
}
const triggers = () => readdirSync(queueDir).filter((n) => !n.startsWith('.'));

beforeEach(() => {
  process.env.JWT_SECRET = ADMIN_SECRET;
  queueDir = mkdtempSync(join(tmpdir(), 'deploy-daemon-'));
  process.env.DEPLOY_QUEUE_DIR = queueDir;
  vi.clearAllMocks();
});
afterEach(() => {
  delete process.env.JWT_SECRET;
  delete process.env.DEPLOY_QUEUE_DIR;
  rmSync(queueDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});
afterAll(() => {
  if (originalEnv === undefined) delete process.env.DEPLOY_ENV;
  else process.env.DEPLOY_ENV = originalEnv;
});

// No heartbeat file at all: the daemon may be running but unable to write it
// (full disk, permissions) or never started. Plain deploys and rollback (the
// recovery path) still queue, as before #606; a warning is logged.
describe('no heartbeat file → plain deploy and rollback still queue', () => {
  it('deploy queues, with a warning naming the missing heartbeat', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const res = await request(app).post('/deploy').set('Authorization', auth()).send({ branch: 'dev' });
    expect(res.status).toBe(200);
    expect(writeQueueTrigger).toHaveBeenCalledWith('dev', expect.objectContaining({ branch: 'dev' }));
    expect(warn.mock.calls.some(([, msg]) => /\[deploy\] deploy queued without a daemon heartbeat/.test(msg))).toBe(true);
  });

  it('rollback queues', async () => {
    const res = await request(app).post('/deploy/rollback').set('Authorization', auth()).send({ sha: SHA });
    expect(res.status).toBe(200);
    expect(writeQueueTrigger).toHaveBeenCalledWith('dev', expect.objectContaining({ rollbackSha: SHA }));
  });
});

describe('daemon stopped cleanly (no heartbeat file, .daemon-stopped marker) → 503, nothing queued', () => {
  it('deploy and rollback are refused', async () => {
    writeFileSync(join(queueDir, '.daemon-stopped'), 'stopped=2026-12-25T12:00:00Z\npid=1\n');
    const warn = vi.spyOn(logger, 'warn');
    const res = await request(app).post('/deploy').set('Authorization', auth()).send({ branch: 'dev' });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: ERROR, reason: 'not-running' });
    const rb = await request(app).post('/deploy/rollback').set('Authorization', auth()).send({ sha: SHA });
    expect(rb.status).toBe(503);
    expect(writeQueueTrigger).not.toHaveBeenCalled();
    expect(warn.mock.calls.some(([, msg]) => /reason=daemon-not-running heartbeat_age=missing/.test(msg))).toBe(true);
  });

  it('a fresh heartbeat wins over a leftover marker', async () => {
    writeFileSync(join(queueDir, '.daemon-stopped'), 'stopped=x\n');
    heartbeat(5);
    const res = await request(app).post('/deploy').set('Authorization', auth()).send({ branch: 'dev' });
    expect(res.status).toBe(200);
  });
});

describe('daemon stopped (stale heartbeat) → 503, nothing queued', () => {
  it('rollback with a 6-minute-old heartbeat', async () => {
    heartbeat(360);
    const res = await request(app).post('/deploy/rollback').set('Authorization', auth()).send({ sha: SHA });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: ERROR, reason: 'not-running' });
    expect(writeQueueTrigger).not.toHaveBeenCalled();
    expect(triggers()).toEqual([]);
  });

  it('heartbeat 6 minutes old', async () => {
    heartbeat(360);
    const warn = vi.spyOn(logger, 'warn');
    const res = await request(app).post('/deploy').set('Authorization', auth()).send({ branch: 'dev' });
    expect(res.status).toBe(503);
    expect(writeQueueTrigger).not.toHaveBeenCalled();
    expect(warn.mock.calls.some(([, msg]) => /reason=daemon-not-running heartbeat_age=360/.test(msg))).toBe(true);
  });
});

describe('daemon running → queues as before', () => {
  it('deploy with a 5-second-old heartbeat', async () => {
    heartbeat(5);
    const res = await request(app).post('/deploy').set('Authorization', auth()).send({ branch: 'dev' });
    expect(res.status).toBe(200);
    expect(writeQueueTrigger).toHaveBeenCalledWith('dev', { rollbackSha: null, branch: 'dev', runId: expect.any(String) });
  });

  it('rollback with a 5-second-old heartbeat', async () => {
    heartbeat(5);
    const res = await request(app).post('/deploy/rollback').set('Authorization', auth()).send({ sha: SHA });
    expect(res.status).toBe(200);
    expect(writeQueueTrigger).toHaveBeenCalledWith('dev', expect.objectContaining({ rollbackSha: SHA }));
  });
});

describe('GET /deploy/status reports the daemon', () => {
  it('running with a fresh heartbeat', async () => {
    heartbeat(5);
    const res = await request(app).get('/deploy/status').set('Authorization', auth());
    expect(res.body.daemon).toEqual({ running: true, heartbeat_age_seconds: 5, reason: 'ok' });
  });

  it('no heartbeat file → running false, reason no-heartbeat', async () => {
    const res = await request(app).get('/deploy/status').set('Authorization', auth());
    expect(res.body.daemon).toEqual({ running: false, heartbeat_age_seconds: null, reason: 'no-heartbeat' });
  });

  it('stale heartbeat → reason not-running', async () => {
    heartbeat(360);
    const res = await request(app).get('/deploy/status').set('Authorization', auth());
    expect(res.body.daemon).toEqual({ running: false, heartbeat_age_seconds: 360, reason: 'not-running' });
  });
});
