/**
 * tailLogFile outcomes and run IDs, writeQueueTrigger run_id (#632), deploy options (#616).
 *
 * Real temp files: what matters is what the tail sees as the daemon appends.
 *  - with a runId, lines and banners before "[deploy-daemon] run=<id>" are
 *    another run's, so an overlapping deploy's COMPLETE banner can't end
 *    this stream
 *  - the outcome object says sentinel (with status), timeout or aborted
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  tailLogFile, writeQueueTrigger, newRunId, RUN_ID_RE, parseDeployOptions, deployOptionsFor,
} from '../../utils/deployQueue.js';

let dir;
let log;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'deployrun-'));
  log = path.join(dir, 'dev-deploy.log');
});
afterEach(async () => {
  delete process.env.DEPLOY_QUEUE_DIR;
  await fs.chmod(dir, 0o700).catch(() => {});
  await fs.rm(dir, { recursive: true, force: true });
});

const RUN_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const RUN_B = 'bbbbbbbb-0000-4000-8000-000000000002';
const marker = (id) => `[2026-12-22 18:00:00] [deploy-daemon] run=${id} env=dev kind=deploy\n`;
const banner = (word, icon = '✅') => `║  ${icon}  DEPLOY ${word} — dev — 2026-12-22 18:00:30 ║\n`;

async function collect(gen) {
  const out = [];
  for await (const line of gen) out.push(line);
  return out;
}
const tick = (ms = 200) => new Promise(r => setTimeout(r, ms));

describe('tailLogFile run IDs (#632)', () => {
  it('ignores an overlapping run\'s COMPLETE banner and follows its own run', async () => {
    await fs.writeFile(log, marker(RUN_A) + '[deploy:build] run A building\n');
    const fromByte = (await fs.stat(log)).size;               // B queued while A runs
    const outcome  = {};
    const lines    = collect(tailLogFile(log, fromByte, undefined, { runId: RUN_B, outcome }));

    await tick();
    await fs.appendFile(log, '[deploy:test] run A tests\n' + banner('COMPLETE'));  // A ends
    await tick();
    await fs.appendFile(log, marker(RUN_B) + '[deploy-daemon] refused … reason=x\n' + banner('FAILED', '❌'));

    const got = await lines;
    expect(got[0]).toMatch(`run=${RUN_B}`);
    expect(got.join('\n')).not.toMatch(/run A/);
    expect(got.at(-1)).toMatch(/DEPLOY FAILED/);
    expect(outcome).toMatchObject({ reason: 'sentinel', status: 'failed', sawRun: true });
  });

  it('a different run ID that merely starts with ours is not our marker', async () => {
    const outcome = {};
    const lines = collect(tailLogFile(log, 0, undefined, { runId: 'cccccccc', outcome, markerWaitMs: 800 }));
    await fs.writeFile(log, marker('cccccccc-longer') + banner('COMPLETE'));
    expect(await lines).toEqual([]);
    expect(outcome).toMatchObject({ reason: 'timeout', sawRun: false });
  });

  it('resuming from byte 0 finds the marker already in the file', async () => {
    await fs.writeFile(log, banner('COMPLETE') + marker(RUN_A) + '[deploy:build] step\n' + banner('ROLLED BACK', '↩️'));
    const outcome = {};
    const got = await collect(tailLogFile(log, 0, undefined, { runId: RUN_A, outcome }));
    expect(got).toHaveLength(3);
    expect(outcome).toMatchObject({ reason: 'sentinel', status: 'rolled_back' });
  });

  it('without a runId it behaves as before (first banner ends it, status ok)', async () => {
    await fs.writeFile(log, '[deploy:build] step\n' + banner('COMPLETE'));
    const outcome = {};
    const got = await collect(tailLogFile(log, 0, undefined, { outcome }));
    expect(got).toHaveLength(2);
    expect(outcome).toMatchObject({ reason: 'sentinel', status: 'ok', sawRun: true });
  });
});

describe('tailLogFile outcome: timeout and abort are not "done" (#632)', () => {
  it('reports timeout when no end banner arrives in time', async () => {
    await fs.writeFile(log, '[deploy:build] still going\n');
    const outcome = {};
    const got = await collect(tailLogFile(log, 0, undefined, { outcome, maxWaitMs: 400 }));
    expect(got).toEqual(['[deploy:build] still going']);
    expect(outcome.reason).toBe('timeout');
    expect(outcome.status).toBeUndefined();
  });

  it('reports aborted when the client goes away', async () => {
    const ac = new AbortController();
    const outcome = {};
    const lines = collect(tailLogFile(log, 0, ac.signal, { outcome }));
    await tick();
    ac.abort();
    await lines;
    expect(outcome.reason).toBe('aborted');
  });
});

describe('tailLogFile: separate wait and run limits (#629 review)', () => {
  it('a run queued behind a long deploy is not timed out: the run limit starts at its marker', async () => {
    // Run limit 600 ms, but the run starts only after ~900 ms of waiting
    const outcome = {};
    const lines = collect(tailLogFile(log, 0, undefined, { runId: RUN_B, outcome, maxWaitMs: 600, markerWaitMs: 5000 }));
    await fs.writeFile(log, marker(RUN_A) + '[deploy:build] run A building\n');
    await tick(900);
    await fs.appendFile(log, banner('COMPLETE') + marker(RUN_B) + '[deploy:build] run B\n');
    await tick(300);
    await fs.appendFile(log, banner('COMPLETE'));
    const got = await lines;
    expect(got.at(-1)).toMatch(/DEPLOY COMPLETE/);
    expect(outcome).toMatchObject({ reason: 'sentinel', status: 'ok', sawRun: true });
  });

  it('never started: timeout names the wait limit', async () => {
    const outcome = {};
    await collect(tailLogFile(log, 0, undefined, { runId: RUN_A, outcome, maxWaitMs: 60_000, markerWaitMs: 400 }));
    expect(outcome).toMatchObject({ reason: 'timeout', sawRun: false, limit: 'marker' });
  });

  it('started but no end banner: timeout names the run limit', async () => {
    const outcome = {};
    const lines = collect(tailLogFile(log, 0, undefined, { runId: RUN_A, outcome, maxWaitMs: 400, markerWaitMs: 60_000 }));
    await fs.writeFile(log, marker(RUN_A) + '[deploy:build] still going\n');
    expect(await lines).toHaveLength(2);
    expect(outcome).toMatchObject({ reason: 'timeout', sawRun: true, limit: 'run' });
  });

  it('without a runId the run limit counts from the start', async () => {
    const outcome = {};
    await collect(tailLogFile(log, 0, undefined, { outcome, maxWaitMs: 300, markerWaitMs: 60_000 }));
    expect(outcome).toMatchObject({ reason: 'timeout', limit: 'run' });
  });
});

describe('tailLogFile: run markers survive a log rotation (#629 review)', () => {
  it('resume by runId finds the marker in <log>.1 and continues in the new log', async () => {
    await fs.writeFile(`${log}.1`, banner('COMPLETE') + marker(RUN_A) + '[deploy-daemon] switching env=dev\n');
    await fs.writeFile(log, '[log-rotate] rotated\n[deploy:build] step\n' + banner('COMPLETE'));
    const outcome = {};
    const got = await collect(tailLogFile(log, 0, undefined, { runId: RUN_A, outcome }));
    expect(got[0]).toMatch(`run=${RUN_A}`);
    expect(got).toContain('[deploy:build] step');
    expect(outcome).toMatchObject({ reason: 'sentinel', status: 'ok', sawRun: true });
  });

  it('resume ends on a banner already in <log>.1', async () => {
    await fs.writeFile(`${log}.1`, marker(RUN_A) + '[deploy-daemon] refused\n' + banner('FAILED', '❌'));
    await fs.writeFile(log, marker(RUN_B) + banner('COMPLETE'));
    const outcome = {};
    const got = await collect(tailLogFile(log, 0, undefined, { runId: RUN_A, outcome }));
    expect(got.join('\n')).not.toMatch(RUN_B);
    expect(outcome).toMatchObject({ reason: 'sentinel', status: 'failed' });
  });

  it('live tail: a marker written just before a rotation is read from <log>.1', async () => {
    await fs.writeFile(log, 'old run output\n');
    const fromByte = (await fs.stat(log)).size;
    const outcome = {};
    const lines = collect(tailLogFile(log, fromByte, undefined, { runId: RUN_A, outcome }));
    await tick();                                    // tail has seen the old inode
    // Marker and rotation land between two polls: rename the file, start a new one
    await fs.appendFile(log, marker(RUN_A));
    await fs.rename(log, `${log}.1`);
    await fs.writeFile(log, '[deploy:build] after rotation\n' + banner('COMPLETE'));
    const got = await lines;
    expect(got[0]).toMatch(`run=${RUN_A}`);
    expect(got).toContain('[deploy:build] after rotation');
    expect(outcome).toMatchObject({ reason: 'sentinel', status: 'ok', sawRun: true });
  });
});

describe('writeQueueTrigger run_id (#632)', () => {
  it('writes run_id into the trigger', async () => {
    process.env.DEPLOY_QUEUE_DIR = dir;
    const runId = newRunId();
    expect(runId).toMatch(RUN_ID_RE);
    await writeQueueTrigger('dev', { branch: 'dev', runId });
    const [file] = (await fs.readdir(dir)).filter(f => f.endsWith('-dev.json'));
    const payload = JSON.parse(await fs.readFile(path.join(dir, file), 'utf8'));
    expect(payload).toMatchObject({ env: 'dev', branch: 'dev', run_id: runId });
  });

  it('throws when the queue folder is missing, so the route can refuse', async () => {
    process.env.DEPLOY_QUEUE_DIR = path.join(dir, 'missing');
    await expect(writeQueueTrigger('dev', { branch: 'dev', runId: newRunId() })).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('deploy options (#616)', () => {
  it('a dry run ends the stream on its DRY RUN banner, with status dry_run', async () => {
    await fs.writeFile(log, marker(RUN_A) + '[deploy:dry-run] status=ok\n' + banner('DRY RUN', '🧪'));
    const outcome = {};
    const got = await collect(tailLogFile(log, 0, undefined, { runId: RUN_A, outcome }));
    expect(got.at(-1)).toMatch(/DEPLOY DRY RUN/);
    expect(outcome).toMatchObject({ reason: 'sentinel', status: 'dry_run' });
  });

  it('writeQueueTrigger writes options as { name: true }, and none as no field', async () => {
    process.env.DEPLOY_QUEUE_DIR = dir;
    const withOptions = await writeQueueTrigger('dev', { branch: 'dev', runId: RUN_A, options: ['seed', 'dry_run'] });
    expect(withOptions.options).toEqual({ seed: true, dry_run: true });
    const [file] = (await fs.readdir(dir)).filter((f) => f.endsWith('.json'));
    expect(JSON.parse(await fs.readFile(path.join(dir, file), 'utf8')).options).toEqual({ seed: true, dry_run: true });
    const without = await writeQueueTrigger('dev', { branch: 'dev', runId: RUN_B });
    expect(without).not.toHaveProperty('options');
    const rollback = await writeQueueTrigger('dev', { rollbackSha: 'abc1234', options: ['dry_run'] });
    expect(rollback).not.toHaveProperty('options');
  });

  it('parseDeployOptions: only known booleans, allowed in the env, in a fixed order', () => {
    expect(parseDeployOptions(undefined, 'dev')).toEqual({ options: [] });
    expect(parseDeployOptions({ skip_regression: true, seed: true }, 'dev')).toEqual({ options: ['seed', 'skip_regression'] });
    expect(parseDeployOptions({ dry_run: true }, 'prod')).toEqual({ options: ['dry_run'] });
    expect(parseDeployOptions({ seed: true }, 'prod').error).toMatch(/not available on prod/);
    expect(parseDeployOptions({ nope: true }, 'dev').error).toMatch(/Unknown deploy option/);
    expect(parseDeployOptions({ seed: 'yes' }, 'dev').error).toMatch(/true or false/);
    expect(parseDeployOptions([], 'dev').error).toMatch(/object/);
    expect(deployOptionsFor('dev')).toEqual(['seed', 'dry_run', 'skip_regression']);
    expect(deployOptionsFor('prod')).toEqual(['dry_run']);
  });
});
