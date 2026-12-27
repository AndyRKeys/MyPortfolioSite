/**
 * The run in progress, for the Deploy page after a refresh (#738). Real temp
 * log and queue files; the times are fixed so nothing depends on the clock.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { readActiveRun } from '../../utils/deployActiveRun.js';

const ID1 = '11111111-aaaa-4aaa-8aaa-111111111111';
const ID2 = '22222222-bbbb-4bbb-8bbb-222222222222';
const NOW = Date.parse('2026-12-27T14:05:00Z');
const RUNNING = { running: true, reason: 'ok' };

const marker = (id, { env = 'dev', kind = 'deploy', at = '14:01:25' } = {}) => `[2026-12-27 ${at}] [deploy-daemon] run=${id} env=${env} kind=${kind}`;
const branchLine = (b) => `[2026-12-27 14:01:25] [deploy-daemon] switching env=dev branch=${b} repo=/x`;
const end = (word) => `║  ✅  DEPLOY ${word} — dev — 2026-12-27 14:04:00  ║`;

let dir, log, queueDir;
const writeLog = async (lines, { mtime = NOW - 5000, file = log } = {}) => {
  await fs.writeFile(file, lines.join('\n') + '\n');
  await fs.utimes(file, new Date(mtime), new Date(mtime));
};
const trigger = (ts, payload, ext = 'json', env = 'dev') => fs.writeFile(path.join(queueDir, `${ts}-${env}.${ext}`), JSON.stringify(payload));
const active = (opts = {}) => readActiveRun({ env: 'dev', logPath: log, queueDir, daemon: RUNNING, now: NOW, ...opts });

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'active-run-'));
  log = path.join(dir, 'dev-deploy.log');
  queueDir = path.join(dir, 'queue');
  await fs.mkdir(queueDir);
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

describe('running', () => {
  it('is the last marker with no end banner, with its branch and start time', async () => {
    await writeLog([marker(ID1), end('COMPLETE'), marker(ID2), branchLine('feature/x'), 'building']);
    expect(await active()).toEqual({ run_id: ID2, state: 'running', kind: 'deploy', branch: 'feature/x', started_at: '2026-12-27 14:01:25' });
  });

  it.each(['COMPLETE', 'FAILED', 'ROLLED BACK', 'DRY RUN'])('is nothing once the run ended with %s', async (word) => {
    await writeLog([marker(ID1), 'x', end(word), 'after the banner']);
    expect(await active()).toBeNull();
  });

  it('reports a rollback, which has no branch', async () => {
    await writeLog([marker(ID1, { kind: 'rollback' }), 'x']);
    expect(await active()).toMatchObject({ run_id: ID1, kind: 'rollback', branch: null });
  });

  it('finds a run whose marker was rotated into <log>.1', async () => {
    await writeLog([marker(ID1), 'x'], { file: `${log}.1` });
    await writeLog(['still going']);
    expect(await active()).toMatchObject({ run_id: ID1 });
  });

  it('ignores marker text inside other output, unsafe branches and a run without an ID', async () => {
    await writeLog([`  commit message: [deploy-daemon] run=${ID1} env=dev kind=deploy`]);
    expect(await active()).toBeNull();
    await writeLog([marker(ID1), branchLine('../../etc;rm')]);
    expect(await active()).toMatchObject({ run_id: ID1, branch: null });
    await writeLog([marker('-'), 'x']);
    expect(await active()).toBeNull();
  });

  it('is nothing without a log', async () => {
    expect(await active()).toBeNull();
  });
});

describe('a run that died without an end banner', () => {
  it('is not active once the log has been quiet for 15 minutes', async () => {
    await writeLog([marker(ID1), 'x'], { mtime: NOW - 16 * 60_000 });
    expect(await active()).toBeNull();
  });

  it('is not active while the daemon is stopped', async () => {
    await writeLog([marker(ID1), 'x']);
    expect(await active({ daemon: { running: false, reason: 'not-running' } })).toBeNull();
    expect(await active({ daemon: { running: false, reason: 'no-heartbeat' } })).toMatchObject({ run_id: ID1 });
  });

  it('is not active if the daemon started after it', async () => {
    await writeLog([marker(ID1), 'x']);
    await fs.writeFile(path.join(queueDir, '.daemon-features'), 'instance=a\nstarted=2026-12-27T14:03:00Z\n');
    expect(await active()).toBeNull();
    await fs.writeFile(path.join(queueDir, '.daemon-features'), 'instance=a\nstarted=2026-12-27T09:00:00Z\n');
    expect(await active()).toMatchObject({ run_id: ID1 });
  });
});

describe('queued', () => {
  it('is the oldest trigger for this site', async () => {
    await trigger(1798380000002, { env: 'dev', run_id: ID2, branch: 'later' });
    await trigger(1798380000001, { env: 'dev', run_id: ID1, branch: 'feature/x' }, 'opts');
    await trigger(1798380000000, { env: 'prod', run_id: 'prod-prod-prod' }, 'json', 'prod');
    expect(await active()).toEqual({ run_id: ID1, state: 'queued', kind: 'deploy', branch: 'feature/x', started_at: null });
  });

  it('comes after a run that is going', async () => {
    await writeLog([marker(ID1), 'x']);
    await trigger(1798380000001, { env: 'dev', run_id: ID2, rollback_sha: 'abc1234' });
    expect(await active()).toMatchObject({ run_id: ID1, state: 'running' });
  });

  it('skips half-written files and bad IDs', async () => {
    await fs.writeFile(path.join(queueDir, '1798380000001-dev.json'), '{"env":"dev"');
    await trigger(1798380000002, { env: 'dev', run_id: '<script>' });
    await trigger(1798380000003, { env: 'dev', run_id: ID1, rollback_sha: 'abc1234' });
    expect(await active()).toMatchObject({ run_id: ID1, state: 'queued', kind: 'rollback', branch: null });
  });
});
