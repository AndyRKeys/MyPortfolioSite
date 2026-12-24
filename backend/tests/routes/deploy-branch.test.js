/**
 * POST /deploy branch selection and Fetch ownership (#627) — dev environment.
 *
 * Dev deploys the branch chosen in the admin dropdown: it must look safe and be
 * on origin's branch list, or the request is refused with 400 and NOTHING is
 * queued (the branch name reaches a shell script on the host). Fetch runs git
 * as the repo owner, never root, and refuses if .git already holds files owned
 * by someone else. Prod behaviour is in deploy-branch-prod.test.js.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const ADMIN_SECRET = 'test-admin-secret-32-chars-minimum!';

// Must be set before routes/deploy.js is imported: it reads DEPLOY_ENV at load.
// This suite also runs inside the deployed prod container, so force dev here.
const { gitState, originalEnv } = vi.hoisted(() => {
  const originalEnv = process.env.DEPLOY_ENV;
  process.env.DEPLOY_ENV = 'dev';
  return { gitState: { foreign: '' }, originalEnv };
});

vi.mock('../../db/pool.js', () => ({
  pool: { query: vi.fn().mockResolvedValue({ rows: [] }) },
}));

vi.mock('../../utils/audit.js', () => ({
  logAudit: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../utils/shell.js', () => ({
  spawnPromise: vi.fn().mockImplementation((cmd, args) => {
    if (cmd === 'find') return Promise.resolve(gitState.foreign);
    if (args.includes('--sort=-committerdate')) return Promise.resolve(
      '  origin/HEAD -> origin/main\n  origin/dev\n  origin/main\n  origin/feature/issue-627-x\n'
    );
    return Promise.resolve('');
  }),
  spawnStream: vi.fn().mockImplementation(() => (async function* () { yield 'From github.com:x/y'; })()),
}));

// Real newRunId / RUN_ID_RE / MAX_WAIT_MS (#632); queue + tail mocked
vi.mock('../../utils/deployQueue.js', async (importOriginal) => ({
  ...(await importOriginal()),
  writeQueueTrigger: vi.fn().mockResolvedValue(undefined),
  tailLogFile: vi.fn().mockImplementation(async function* () {
    yield '║  ✅  DEPLOY COMPLETE — dev — 2026-12-22 18:00:00';
  }),
}));

vi.mock('fs/promises', async (importOriginal) => {
  const orig = await importOriginal();
  // The repo folder is owned by the host user (uid/gid 1000), as on the server
  const access = vi.fn().mockResolvedValue(undefined);
  const stat   = vi.fn().mockResolvedValue({ size: 0, uid: 1000, gid: 1000 });
  return { ...orig, default: { ...orig, access, stat }, access, stat };
});

import { createApp } from '../../app.js';
import { writeQueueTrigger } from '../../utils/deployQueue.js';
import { spawnStream } from '../../utils/shell.js';
import { logAudit } from '../../utils/audit.js';

const app = createApp();
const auth = () => `Bearer ${jwt.sign({ userId: 1 }, ADMIN_SECRET)}`;
const deploy = (body) => request(app).post('/deploy').set('Authorization', auth()).send(body);

beforeEach(() => {
  process.env.JWT_SECRET = ADMIN_SECRET;
  gitState.foreign = '';
  vi.clearAllMocks();
});

afterEach(() => {
  delete process.env.JWT_SECRET;
  vi.restoreAllMocks();
});

afterAll(() => {
  if (originalEnv === undefined) delete process.env.DEPLOY_ENV;
  else process.env.DEPLOY_ENV = originalEnv;
});

describe('POST /deploy on dev — branch selection (#627)', () => {
  it('queues the selected branch when it is on origin', async () => {
    const res = await deploy({ branch: 'feature/issue-627-x' });
    expect(res.status).toBe(200);
    expect(writeQueueTrigger).toHaveBeenCalledWith('dev', { rollbackSha: null, branch: 'feature/issue-627-x', runId: expect.any(String) });
  });

  it('records the branch in the deploy.start audit entry', async () => {
    await deploy({ branch: 'feature/issue-627-x' });
    expect(logAudit).toHaveBeenCalledWith(
      expect.anything(), 'deploy.start', 'deploy', null,
      expect.objectContaining({ branch: 'feature/issue-627-x' }),
    );
  });

  it('defaults to dev when no branch is sent (e.g. the deploy webhook)', async () => {
    const res = await deploy(undefined);
    expect(res.status).toBe(200);
    expect(writeQueueTrigger).toHaveBeenCalledWith('dev', { rollbackSha: null, branch: 'dev', runId: expect.any(String) });
  });

  it('allows main, which is on origin even though the dropdown hides it', async () => {
    const res = await deploy({ branch: 'main' });
    expect(res.status).toBe(200);
    expect(writeQueueTrigger).toHaveBeenCalledWith('dev', { rollbackSha: null, branch: 'main', runId: expect.any(String) });
  });

  it('returns 400 and queues nothing for a branch that is not on origin', async () => {
    const res = await deploy({ branch: 'feature/does-not-exist' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/not found on origin/i);
    expect(writeQueueTrigger).not.toHaveBeenCalled();
  });

  it.each([
    ['path traversal',          '../../etc/passwd'],
    ['double dot',              'feature/a..b'],
    ['leading dash (option)',   '--rollback'],
    ['shell metacharacters',    'dev;rm -rf /'],
    ['command substitution',    '$(id)'],
    ['space',                   'dev branch'],
    ['newline',                 'dev\nmain'],
    ['HEAD pseudo-branch line', 'HEAD -> origin/main'],
  ])('returns 400 and queues nothing for an unsafe name: %s', async (_label, branch) => {
    const res = await deploy({ branch });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/invalid branch/i);
    expect(writeQueueTrigger).not.toHaveBeenCalled();
  });

  it('returns 400 and queues nothing when branch is not a string', async () => {
    const res = await deploy({ branch: ['dev'] });
    expect(res.status).toBe(400);
    expect(writeQueueTrigger).not.toHaveBeenCalled();
  });
});

describe('POST /deploy/fetch — runs git as the repo owner (#627)', () => {
  it('runs git fetch as the repo owner uid/gid with a minimal env when the backend is root', async () => {
    vi.spyOn(process, 'getuid').mockReturnValue(0);
    const res = await request(app).post('/deploy/fetch').set('Authorization', auth());
    expect(res.status).toBe(200);
    expect(spawnStream).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = spawnStream.mock.calls[0];
    expect(cmd).toBe('git');
    expect(args).toEqual(['fetch', 'origin']);
    expect(opts).toMatchObject({ uid: 1000, gid: 1000, env: { HOME: '/tmp' } });
    // Secrets from the backend's environment are not passed to git
    expect(opts.env.JWT_SECRET).toBeUndefined();
  });

  it('refuses to fetch and names the chown fix when .git has files owned by someone else', async () => {
    vi.spyOn(process, 'getuid').mockReturnValue(0);
    gitState.foreign = '/repo/.git/logs/refs/remotes/origin/x\n/repo/.git/FETCH_HEAD\n';
    const res = await request(app).post('/deploy/fetch').set('Authorization', auth());
    expect(res.status).toBe(200);
    expect(spawnStream).not.toHaveBeenCalled();
    expect(res.text).toContain('"type":"error"');
    expect(res.text).toContain('2 file(s) in .git are not owned');
    expect(res.text).toContain('sudo chown -R 1000:1000 ~/MyPortfolioSite-dev/.git');
  });

  it('does not switch identity when the backend is not root', async () => {
    vi.spyOn(process, 'getuid').mockReturnValue(1000);
    await request(app).post('/deploy/fetch').set('Authorization', auth());
    const [, , opts] = spawnStream.mock.calls[0];
    expect(opts.uid).toBeUndefined();
    expect(opts.env).toBeUndefined();
  });
});
