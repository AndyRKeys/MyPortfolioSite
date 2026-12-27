/**
 * Deploy options on dev (#616): POST /deploy { options } — Add sample data
 * (--seed), Dry run (--dry-run), Skip regression tests (--skip-regression).
 *
 * Only known options, each a real boolean, each allowed on dev; anything else
 * is a 400 and NOTHING is queued (options reach a shell script on the host,
 * which checks them again). Options are queued only when the running daemon
 * says it applies them (.daemon-features in the queue folder, naming the option
 * queue and refreshed by its heartbeat within a minute): an older daemon would
 * ignore them, and a ticked Dry run would deploy for real.
 * Install host scripts (#652, --install-host-scripts): dev only, and only
 * when the daemon lists it in its options= line (a #616 daemon has none and
 * would refuse the run): otherwise a 409, nothing queued.
 * Prod is in deploy-options-prod.test.js.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { mkdtempSync, writeFileSync, rmSync, utimesSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const ADMIN_SECRET = 'test-admin-secret-32-chars-minimum!';

// Must be set before routes/deploy.js is imported: it reads DEPLOY_ENV at load.
const { originalEnv } = vi.hoisted(() => {
  const originalEnv = process.env.DEPLOY_ENV;
  process.env.DEPLOY_ENV = 'dev';
  return { originalEnv };
});

vi.mock('../../db/pool.js', () => ({ pool: { query: vi.fn().mockResolvedValue({ rows: [] }) } }));
vi.mock('../../utils/audit.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../utils/shell.js', () => ({
  spawnPromise: vi.fn().mockImplementation((_cmd, args) => {
    if (args.includes('--sort=-committerdate')) return Promise.resolve('  origin/dev\n  origin/main\n  origin/feature/x\n');
    if (args.includes('rev-parse') && args.includes('--abbrev-ref')) return Promise.resolve('dev\n');
    if (args.includes('rev-list')) return Promise.resolve('0\n');
    return Promise.resolve('abc1234\n');
  }),
  spawnStream: vi.fn().mockImplementation(() => (async function* () {})()),
}));
vi.mock('../../utils/deployQueue.js', async (importOriginal) => ({
  ...(await importOriginal()),
  writeQueueTrigger: vi.fn().mockResolvedValue(undefined),
  tailLogFile: vi.fn().mockImplementation(async function* () {
    yield '║  ✅  DEPLOY COMPLETE — dev — 2026-12-22 18:00:00';
  }),
}));
vi.mock('fs/promises', async (importOriginal) => {
  const orig = await importOriginal();
  const access = vi.fn().mockResolvedValue(undefined);
  const stat   = vi.fn().mockResolvedValue({ size: 0, uid: 1000, gid: 1000 });
  return { ...orig, default: { ...orig, access, stat }, access, stat };
});

import { createApp } from '../../app.js';
import { writeQueueTrigger } from '../../utils/deployQueue.js';
import { logAudit } from '../../utils/audit.js';
import { logger } from '../../utils/logger.js';

const app = createApp();
const auth = () => `Bearer ${jwt.sign({ userId: 1 }, ADMIN_SECRET)}`;
const deploy = (body) => request(app).post('/deploy').set('Authorization', auth()).send(body);

let queueDir;
const FRESH = 'deploy_options=1\noptions_queue=opts\ninstance=0123abcd\npid=1\n';
// A daemon from #652 on: lists the options it applies
const FRESH_652 = `${FRESH}options=seed,dry_run,skip_regression,skip_vitest,skip_browser,install_host_scripts\n`;
const DEV_OPTIONS = ['seed', 'dry_run', 'skip_regression', 'skip_vitest', 'skip_browser', 'install_host_scripts'];
const SHA = 'abcdef0123456789abcdef0123456789abcdef01';
const hostRecord = (text) => writeFileSync(join(queueDir, '.host-scripts'), text);
const daemonFeatures = (text) => writeFileSync(join(queueDir, '.daemon-features'), text);
// Backdate the features file, as a daemon that stopped beating would leave it
const ageFeatures = (seconds) => {
  const t = (Date.now() - seconds * 1000) / 1000;
  utimesSync(join(queueDir, '.daemon-features'), t, t);
};

beforeEach(() => {
  process.env.JWT_SECRET = ADMIN_SECRET;
  queueDir = mkdtempSync(join(tmpdir(), 'deploy-options-'));
  process.env.DEPLOY_QUEUE_DIR = queueDir;
  daemonFeatures(FRESH);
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

describe('POST /deploy on dev — options accepted (#616)', () => {
  it.each([
    [{ seed: true }, ['seed']],
    [{ dry_run: true }, ['dry_run']],
    [{ skip_regression: true }, ['skip_regression']],
    [{ skip_regression: true, seed: true, dry_run: true }, ['seed', 'dry_run', 'skip_regression']],
    [{ seed: true, dry_run: false }, ['seed']],
  ])('%j queues options %j', async (options, names) => {
    const res = await deploy({ branch: 'dev', options });
    expect(res.status).toBe(200);
    expect(writeQueueTrigger).toHaveBeenCalledWith('dev', { rollbackSha: null, branch: 'dev', runId: expect.any(String), options: names });
  });

  it('records the options in the audit entry and the [deploy] log line', async () => {
    const info = vi.spyOn(logger, 'info');
    await deploy({ branch: 'feature/x', options: { seed: true, dry_run: true } });
    expect(logAudit).toHaveBeenCalledWith(expect.anything(), 'deploy.start', 'deploy', null,
      expect.objectContaining({ branch: 'feature/x', options: ['seed', 'dry_run'] }));
    expect(info.mock.calls.some(([, msg]) => /^\[deploy\] queued env=dev branch=feature\/x options=seed,dry_run run=/.test(msg))).toBe(true);
  });

  it('says which options were queued in the first stream message', async () => {
    const res = await deploy({ branch: 'dev', options: { dry_run: true } });
    expect(res.text).toContain('options: dry run');
  });

  it.each([
    ['no options field', undefined],
    ['options null', null],
    ['options {}', {}],
    ['all false', { seed: false, dry_run: false, skip_regression: false, install_host_scripts: false }],
  ])('%s: queues exactly as before #616 (no options in the trigger)', async (_label, options) => {
    const res = await deploy({ branch: 'dev', options });
    expect(res.status).toBe(200);
    expect(writeQueueTrigger).toHaveBeenCalledWith('dev', { rollbackSha: null, branch: 'dev', runId: expect.any(String) });
    expect(logAudit.mock.calls[0][4]).not.toHaveProperty('options');
  });
});

describe('POST /deploy on dev — options refused, nothing queued (#616)', () => {
  it.each([
    ['an unknown option', { reboot: true }, /Unknown deploy option 'reboot'/],
    ['quiet (internal only)', { quiet: true }, /Unknown deploy option 'quiet'/],
    ['rollback (has its own buttons)', { rollback: true }, /Unknown deploy option 'rollback'/],
    ['a prototype key', JSON.parse('{"__proto__":true}'), /Unknown deploy option '__proto__'/],
    ['a string value', { seed: 'true' }, /must be true or false/],
    ['a number value', { dry_run: 1 }, /must be true or false/],
    ['a null value', { skip_regression: null }, /must be true or false/],
    ['a flag as a value', { seed: '--rollback abc' }, /must be true or false/],
    ['an array', ['seed'], /must be an object/],
    ['a string', '--seed', /must be an object/],
    ['true', true, /must be an object/],
  ])('%s → 400', async (_label, options, message) => {
    const res = await request(app).post('/deploy').set('Authorization', auth())
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ branch: 'dev', options }));
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(message);
    expect(writeQueueTrigger).not.toHaveBeenCalled();
    expect(logAudit).not.toHaveBeenCalled();
  });

  it('409 and nothing queued when there is no features file (pre-#616 daemon, or none running)', async () => {
    rmSync(join(queueDir, '.daemon-features'));
    const res = await deploy({ branch: 'dev', options: { dry_run: true } });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ reason: 'missing' });
    expect(res.body.error).toMatch(/has not said it applies deploy options/);
    expect(writeQueueTrigger).not.toHaveBeenCalled();
  });

  it.each([
    ['no deploy_options=1', 'options_queue=opts\ninstance=0123abcd\n'],
    ['the first #616 daemon (no options_queue=opts)', 'deploy_options=1\npid=1\nstarted=x\n'],
    ['no instance id', 'deploy_options=1\noptions_queue=opts\n'],
  ])('409 old-daemon when the file has %s', async (_label, text) => {
    daemonFeatures(text);
    const res = await deploy({ branch: 'dev', options: { seed: true } });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ reason: 'old-daemon' });
    expect(res.body.error).toMatch(/too old to apply deploy options/);
    expect(writeQueueTrigger).not.toHaveBeenCalled();
  });

  it('409 stale when the heartbeat stopped (file older than a minute), and says so in the log', async () => {
    const warn = vi.spyOn(logger, 'warn');
    ageFeatures(120);
    const res = await deploy({ branch: 'dev', options: { dry_run: true } });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ reason: 'stale' });
    expect(res.body.error).toMatch(/has not checked in for over a minute/);
    expect(writeQueueTrigger).not.toHaveBeenCalled();
    expect(warn.mock.calls.some(([, msg]) => /^\[deploy\] options refused — daemon features stale age=1[12]\ds/.test(msg))).toBe(true);
  });

  it('a file stamped far in the future is stale too', async () => {
    ageFeatures(-300);
    expect((await deploy({ branch: 'dev', options: { dry_run: true } })).status).toBe(409);
  });

  it('a heartbeat 30 seconds ago is fresh: options queued, and the decision logged', async () => {
    const info = vi.spyOn(logger, 'info');
    ageFeatures(30);
    const res = await deploy({ branch: 'dev', options: { dry_run: true } });
    expect(res.status).toBe(200);
    expect(writeQueueTrigger).toHaveBeenCalledWith('dev', expect.objectContaining({ options: ['dry_run'] }));
    expect(info.mock.calls.some(([, msg]) => /^\[deploy\] options allowed — daemon features fresh age=3\ds instance=0123abcd/.test(msg))).toBe(true);
  });

  // Too old for options (60 s) but the daemon still counts as running (5 min, #606)
  it('a file too old for options does not stop a deploy without options', async () => {
    ageFeatures(90);
    const res = await deploy({ branch: 'dev' });
    expect(res.status).toBe(200);
    expect(writeQueueTrigger).toHaveBeenCalledWith('dev', { rollbackSha: null, branch: 'dev', runId: expect.any(String) });
  });

  it('an old daemon (no options= line) still deploys when no option is ticked', async () => {
    daemonFeatures('instance=0123abcd\n');
    const res = await deploy({ branch: 'dev', options: { seed: false } });
    expect(res.status).toBe(200);
    expect(writeQueueTrigger).toHaveBeenCalledWith('dev', { rollbackSha: null, branch: 'dev', runId: expect.any(String) });
  });

  // #606: no features file at all means no daemon is beating, so nothing would run it
  // No file at all: let through (the daemon may be unable to write it); a stale one is refused (deploy-daemon.test.js)
  it('no features file: a deploy without options still queues, as before #606', async () => {
    rmSync(join(queueDir, '.daemon-features'));
    const res = await deploy({ branch: 'dev', options: { seed: false } });
    expect(res.status).toBe(200);
    expect(writeQueueTrigger).toHaveBeenCalledWith('dev', { rollbackSha: null, branch: 'dev', runId: expect.any(String) });
  });

  it('401 without a login, before anything is read', async () => {
    const res = await request(app).post('/deploy').send({ options: { seed: true } });
    expect(res.status).toBe(401);
    expect(writeQueueTrigger).not.toHaveBeenCalled();
  });
});

describe('GET /deploy/status — options for the page (#616)', () => {
  it('lists the dev options and says the daemon applies them', async () => {
    const res = await request(app).get('/deploy/status').set('Authorization', auth());
    expect(res.body).toMatchObject({ env: 'dev', deploy_options: DEV_OPTIONS, options_supported: true, options_reason: 'ok' });
  });

  it('options_supported is false without the features file', async () => {
    rmSync(join(queueDir, '.daemon-features'));
    const res = await request(app).get('/deploy/status').set('Authorization', auth());
    expect(res.body).toMatchObject({ deploy_options: DEV_OPTIONS, options_supported: false, options_reason: 'missing', daemon_options: [] });
  });

  it('#652: daemon_options — a #616 daemon applies the first three only, a newer one all of them', async () => {
    let res = await request(app).get('/deploy/status').set('Authorization', auth());
    expect(res.body.daemon_options).toEqual(['seed', 'dry_run', 'skip_regression']);
    daemonFeatures(FRESH_652);
    res = await request(app).get('/deploy/status').set('Authorization', auth());
    expect(res.body.daemon_options).toEqual(DEV_OPTIONS);
  });

  it('options_supported is false, reason stale, when the heartbeat stopped', async () => {
    ageFeatures(90);
    const res = await request(app).get('/deploy/status').set('Authorization', auth());
    expect(res.body).toMatchObject({ options_supported: false, options_reason: 'stale' });
  });
});

describe('Skip backend and browser tests (#742)', () => {
  it('are queued in a fixed order with a daemon that lists them', async () => {
    daemonFeatures(FRESH_652);
    const res = await deploy({ branch: 'feature/x', options: { skip_browser: true, skip_vitest: true } });
    expect(res.status).toBe(200);
    expect(writeQueueTrigger).toHaveBeenCalledWith('dev', expect.objectContaining({ options: ['skip_vitest', 'skip_browser'] }));
  });

  it('409 from an older daemon: nothing queued', async () => {
    const res = await deploy({ branch: 'feature/x', options: { skip_browser: true } });
    expect(res.status).toBe(409);
    expect(writeQueueTrigger).not.toHaveBeenCalled();
  });
});

describe('Install host scripts (#652)', () => {
  it('queued with a daemon that lists it, as a plain name (the daemon maps it to its fixed flag)', async () => {
    daemonFeatures(FRESH_652);
    const res = await deploy({ branch: 'feature/x', options: { install_host_scripts: true } });
    expect(res.status).toBe(200);
    expect(writeQueueTrigger).toHaveBeenCalledWith('dev', { rollbackSha: null, branch: 'feature/x', runId: expect.any(String), options: ['install_host_scripts'] });
    expect(res.text).toContain('options: install host scripts');
  });

  it('appears in the audit entry with the branch', async () => {
    daemonFeatures(FRESH_652);
    await deploy({ branch: 'feature/x', options: { install_host_scripts: true, dry_run: true } });
    expect(logAudit).toHaveBeenCalledWith(expect.anything(), 'deploy.start', 'deploy', null,
      expect.objectContaining({ env: 'dev', branch: 'feature/x', options: ['dry_run', 'install_host_scripts'] }));
  });

  it('409 option-unsupported from a #616 daemon (no options= line): nothing queued, logged', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const res = await deploy({ branch: 'dev', options: { install_host_scripts: true, seed: true } });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ reason: 'option-unsupported' });
    expect(res.body.error).toMatch(/too old for: install host scripts/);
    expect(writeQueueTrigger).not.toHaveBeenCalled();
    expect(logAudit).not.toHaveBeenCalled();
    expect(warn.mock.calls.some(([, msg]) => /^\[deploy\] options refused — daemon instance=0123abcd does not apply install_host_scripts, nothing queued/.test(msg))).toBe(true);
  });

  it('the older daemon still takes the options it knows', async () => {
    const res = await deploy({ branch: 'dev', options: { seed: true, install_host_scripts: false } });
    expect(res.status).toBe(200);
    expect(writeQueueTrigger).toHaveBeenCalledWith('dev', expect.objectContaining({ options: ['seed'] }));
  });

  it.each([
    ['a string', 'true'],
    ['a number', 1],
    ['null', null],
    ['a branch name', 'feature/x'],
  ])('%s as the value → 400, nothing queued', async (_label, value) => {
    daemonFeatures(FRESH_652);
    const res = await request(app).post('/deploy').set('Authorization', auth())
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ branch: 'dev', options: { install_host_scripts: value } }));
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/must be true or false/);
    expect(writeQueueTrigger).not.toHaveBeenCalled();
  });

  it('401 without a login, nothing queued', async () => {
    daemonFeatures(FRESH_652);
    const res = await request(app).post('/deploy').send({ options: { install_host_scripts: true } });
    expect(res.status).toBe(401);
    expect(writeQueueTrigger).not.toHaveBeenCalled();
  });

  it('status: host_scripts is null with no install record', async () => {
    const res = await request(app).get('/deploy/status').set('Authorization', auth());
    expect(res.body.host_scripts).toBeNull();
  });

  it('status: host_scripts names the branch and commit, released only for main', async () => {
    hostRecord(`installer=claude-session\nbranch=feature/x\ncommit=${SHA}\ninstalled_at=2026-12-24T10:00:00Z\n`);
    let res = await request(app).get('/deploy/status').set('Authorization', auth());
    expect(res.body.host_scripts).toEqual({ installer: 'claude-session', branch: 'feature/x', commit: SHA, installed_at: '2026-12-24T10:00:00Z', state: 'complete', released: false });
    hostRecord(`installer=claude-session\nbranch=main\ncommit=${SHA}\ninstalled_at=2026-12-24T11:00:00Z\n`);
    res = await request(app).get('/deploy/status').set('Authorization', auth());
    expect(res.body.host_scripts).toMatchObject({ branch: 'main', released: true });
    // #652 review: a refresh that stopped part-way is a warning even on main
    hostRecord(`installer=claude-session\nbranch=main\ncommit=${SHA}\nstate=partial\n`);
    res = await request(app).get('/deploy/status').set('Authorization', auth());
    expect(res.body.host_scripts).toMatchObject({ branch: 'main', state: 'partial', released: false });
  });

  it('status: an unreadable record is left out, never passed through', async () => {
    hostRecord('branch=<img src=x onerror=alert(1)>\n');
    const res = await request(app).get('/deploy/status').set('Authorization', auth());
    expect(res.body.host_scripts).toBeNull();
  });
});

describe('POST /deploy/rollback ignores options (#616)', () => {
  it('queues a plain rollback', async () => {
    const res = await request(app).post('/deploy/rollback').set('Authorization', auth())
      .send({ sha: 'abc1234', options: { dry_run: true } });
    expect(res.status).toBe(200);
    expect(writeQueueTrigger).toHaveBeenCalledWith('dev', { rollbackSha: 'abc1234', branch: null, runId: expect.any(String) });
  });
});
