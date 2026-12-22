/**
 * Deploy stream outcomes (#632) — POST /deploy, POST /deploy/rollback and
 * GET /deploy/stream must never report a deploy as done unless its own end
 * banner was seen:
 *  - a tail timeout is an error event (code 'timeout'), not 'done'
 *  - 'done' carries the run's status (ok | failed | rolled_back)
 *  - every request gets a run ID, put in the trigger and handed to the tail,
 *    so an overlapping run's banner can't end this request's stream
 *  - a trigger that can't be written is a plain JSON 500: no SSE, no audit row
 * The tail itself (marker matching, timeout) is in tests/utils/deployQueueRun.test.js.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const ADMIN_SECRET = 'test-admin-secret-32-chars-minimum!';

const { tailState, originalEnv } = vi.hoisted(() => {
  const originalEnv = process.env.DEPLOY_ENV;
  process.env.DEPLOY_ENV = 'dev';
  // What the mocked tail yields and how it says it ended
  return { tailState: { lines: [], outcome: {} }, originalEnv };
});

vi.mock('../../db/pool.js', () => ({
  pool: { query: vi.fn().mockResolvedValue({ rows: [] }) },
}));

vi.mock('../../utils/audit.js', () => ({
  logAudit: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../utils/shell.js', () => ({
  spawnPromise: vi.fn().mockImplementation((_cmd, args) => {
    if (args.includes('--sort=-committerdate')) return Promise.resolve('  origin/dev\n  origin/main\n');
    if (args.includes('--format=%H')) return Promise.resolve('abc1234def5678901234567890123456789012345\n');
    return Promise.resolve('');
  }),
  spawnStream: vi.fn().mockImplementation(() => (async function* () {})()),
}));

vi.mock('../../utils/deployQueue.js', async (importOriginal) => ({
  ...(await importOriginal()),
  writeQueueTrigger: vi.fn().mockResolvedValue(undefined),
  tailLogFile: vi.fn().mockImplementation(async function* (_path, _from, _signal, opts = {}) {
    for (const line of tailState.lines) yield line;
    Object.assign(opts.outcome ?? {}, tailState.outcome);
  }),
}));

vi.mock('fs/promises', async (importOriginal) => {
  const orig = await importOriginal();
  const access = vi.fn().mockResolvedValue(undefined);
  const stat   = vi.fn().mockResolvedValue({ size: 4321, uid: 1000, gid: 1000 });
  return { ...orig, default: { ...orig, access, stat }, access, stat };
});

import { createApp } from '../../app.js';
import { writeQueueTrigger, tailLogFile, RUN_ID_RE } from '../../utils/deployQueue.js';
import { logAudit } from '../../utils/audit.js';

const app  = createApp();
const auth = () => `Bearer ${jwt.sign({ userId: 1 }, ADMIN_SECRET)}`;
const deploy   = (body = { branch: 'dev' }) => request(app).post('/deploy').set('Authorization', auth()).send(body);
const rollback = () => request(app).post('/deploy/rollback').set('Authorization', auth()).send({ sha: 'abc1234' });

function events(text) {
  return text.split('\n')
    .filter(l => l.startsWith('data: '))
    .map(l => JSON.parse(l.slice(6)));
}

beforeEach(() => {
  process.env.JWT_SECRET = ADMIN_SECRET;
  tailState.lines   = ['║  ✅  DEPLOY COMPLETE — dev — 2026-12-22 18:00:00'];
  tailState.outcome = { reason: 'sentinel', status: 'ok', sawRun: true };
  vi.clearAllMocks();
});

afterEach(() => {
  delete process.env.JWT_SECRET;
});

afterAll(() => {
  if (originalEnv === undefined) delete process.env.DEPLOY_ENV;
  else process.env.DEPLOY_ENV = originalEnv;
});

describe('stream end: done only for this run\'s end banner (#632 case 1)', () => {
  it('sends done with status ok after a COMPLETE banner', async () => {
    const ev = events((await deploy()).text);
    expect(ev.at(-1)).toEqual({ type: 'done', status: 'ok' });
  });

  it('sends done with status failed after a FAILED banner (e.g. a daemon refusal)', async () => {
    tailState.lines   = ['[deploy-daemon] refused …', '║  ❌  DEPLOY FAILED — dev — 2026-12-22 18:00:00'];
    tailState.outcome = { reason: 'sentinel', status: 'failed', sawRun: true };
    const ev = events((await deploy()).text);
    expect(ev.at(-1)).toEqual({ type: 'done', status: 'failed' });
  });

  it('sends an error, not done, when the tail times out before the daemon starts the run', async () => {
    tailState.lines   = [];
    tailState.outcome = { reason: 'timeout', sawRun: false, limit: 'marker' };
    const ev = events((await deploy()).text);
    expect(ev.some(e => e.type === 'done')).toBe(false);
    expect(ev.at(-1)).toMatchObject({ type: 'error', code: 'timeout', limit: 'marker' });
    // Names the wait limit (#629 review), not the run limit
    expect(ev.at(-1).text).toMatch(/^Wait limit reached: the deploy daemon did not start this request within 30 min.*journalctl -u deploy-daemon/);
  });

  it('sends an error, not done, when the run started but no end banner came', async () => {
    tailState.lines   = ['[deploy-daemon] run=x env=dev kind=deploy', '[deploy:build] step=3'];
    tailState.outcome = { reason: 'timeout', sawRun: true, limit: 'run' };
    const ev = events((await deploy()).text);
    expect(ev.some(e => e.type === 'done')).toBe(false);
    expect(ev.at(-1)).toMatchObject({ type: 'error', code: 'timeout', limit: 'run' });
    expect(ev.at(-1).text).toMatch(/^Run limit reached: no end banner 15 min after this deploy started.*may still be running/);
  });

  it('a rollback stream times out the same way', async () => {
    tailState.lines   = [];
    tailState.outcome = { reason: 'timeout', sawRun: false, limit: 'marker' };
    const ev = events((await rollback()).text);
    expect(ev.some(e => e.type === 'done')).toBe(false);
    expect(ev.at(-1)).toMatchObject({ type: 'error', code: 'timeout' });
  });

  it('a rollback that ends ROLLED BACK reports status rolled_back', async () => {
    tailState.outcome = { reason: 'sentinel', status: 'rolled_back', sawRun: true };
    const ev = events((await rollback()).text);
    expect(ev.at(-1)).toEqual({ type: 'done', status: 'rolled_back' });
  });
});

describe('run IDs: overlapping deploys can\'t share a result (#632 case 2)', () => {
  it('puts one run ID in the trigger, the tail, the started event and the audit row', async () => {
    const ev = events((await deploy({ branch: 'dev' })).text);
    const { runId } = writeQueueTrigger.mock.calls[0][1];
    expect(runId).toMatch(RUN_ID_RE);
    expect(tailLogFile.mock.calls[0][3]).toMatchObject({ runId });
    expect(ev[0]).toEqual({ type: 'started', fromByte: 4321, runId });
    expect(logAudit).toHaveBeenCalledWith(
      expect.anything(), 'deploy.start', 'deploy', null,
      expect.objectContaining({ branch: 'dev', run_id: runId }),
    );
  });

  it('two requests get different run IDs', async () => {
    await deploy();
    await deploy();
    const [a, b] = writeQueueTrigger.mock.calls.map(c => c[1].runId);
    expect(a).not.toBe(b);
  });

  it('a rollback carries a run ID too', async () => {
    await rollback();
    const { runId, rollbackSha } = writeQueueTrigger.mock.calls[0][1];
    expect(rollbackSha).toBe('abc1234');
    expect(runId).toMatch(RUN_ID_RE);
    expect(tailLogFile.mock.calls[0][3]).toMatchObject({ runId });
  });

  it('GET /stream?runId= resumes that run, reading the log from byte 0', async () => {
    const runId = '0b7e6f2c-1d2a-4c3b-9a8e-123456789abc';
    const res = await request(app).get(`/deploy/stream?runId=${runId}&fromByte=999`).set('Authorization', auth());
    expect(res.status).toBe(200);
    expect(tailLogFile.mock.calls[0][1]).toBe(0);
    expect(tailLogFile.mock.calls[0][3]).toMatchObject({ runId });
    expect(events(res.text).at(-1)).toEqual({ type: 'done', status: 'ok' });
  });

  it('GET /stream without runId (older page) still tails from fromByte', async () => {
    await request(app).get('/deploy/stream?fromByte=999').set('Authorization', auth());
    expect(tailLogFile.mock.calls[0][1]).toBe(999);
    expect(tailLogFile.mock.calls[0][3]).toMatchObject({ runId: null });
  });

  it('GET /stream rejects a malformed runId with 400', async () => {
    const res = await request(app).get('/deploy/stream?runId=../../etc').set('Authorization', auth());
    expect(res.status).toBe(400);
    expect(tailLogFile).not.toHaveBeenCalled();
  });
});

describe('queue write failure is a plain error (#632 case 3)', () => {
  const eacces = () => Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });

  it('POST /deploy returns JSON 500, no SSE, no audit row, no tail', async () => {
    writeQueueTrigger.mockRejectedValueOnce(eacces());
    const res = await deploy();
    expect(res.status).toBe(500);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body.error).toMatch(/Could not queue the deploy \(EACCES\)/);
    expect(logAudit).not.toHaveBeenCalled();
    expect(tailLogFile).not.toHaveBeenCalled();
  });

  it('POST /deploy/rollback returns JSON 500 the same way', async () => {
    writeQueueTrigger.mockRejectedValueOnce(Object.assign(new Error('no space'), { code: 'ENOSPC' }));
    const res = await rollback();
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/Could not queue the rollback \(ENOSPC\)/);
    expect(logAudit).not.toHaveBeenCalled();
    expect(tailLogFile).not.toHaveBeenCalled();
  });

  it('the audit row is written only after the trigger is queued', async () => {
    const order = [];
    writeQueueTrigger.mockImplementationOnce(async () => { order.push('queue'); });
    logAudit.mockImplementationOnce(async () => { order.push('audit'); });
    await deploy();
    expect(order).toEqual(['queue', 'audit']);
  });
});
