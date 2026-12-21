/**
 * Deploy-log rotation support (#559).
 *
 * - tailLogFile keeps streaming when deploy.sh renames the log to .1 and starts
 *   a new file AFTER the admin console snapshotted fromByte (old, larger file).
 * - readRecentDeployLog reads only the tail of the log and falls back to .1
 *   when the current file holds too few complete runs.
 *
 * Real temp files: the behaviour under test is how fs sees a rename/truncate.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { tailLogFile } from '../../utils/deployQueue.js';
import { readRecentDeployLog, parseDeployRuns } from '../../utils/deployLogParser.js';

let dir;
let log;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'deploylog-'));
  log = path.join(dir, 'dev-deploy.log');
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const run = (n, status = 'COMPLETE') => [
  `║  🚀 Dev Deploy — 2026-12-20 10:0${n}:00 ║`,
  `[deploy:git] step=1 run=${n}`,
  `║  ${status === 'COMPLETE' ? '✅' : '❌'}  DEPLOY ${status} — dev — 2026-12-20 10:0${n}:30 ║`,
].join('\n') + '\n';

async function collect(gen, max = 50) {
  const out = [];
  for await (const line of gen) {
    out.push(line);
    if (out.length >= max) break;
  }
  return out;
}

describe('tailLogFile follows rotation (#559)', () => {
  it('streams the new file from byte 0 after the log is renamed to .1', async () => {
    await fs.writeFile(log, 'x'.repeat(4096) + '\n');          // old, big file
    const fromByte = (await fs.stat(log)).size;                 // admin console snapshot
    const ac = new AbortController();
    const lines = collect(tailLogFile(log, fromByte, ac.signal));

    await new Promise(r => setTimeout(r, 200));                 // tail is polling the old file
    await fs.rename(log, `${log}.1`);                           // deploy.sh rotates
    await fs.writeFile(log, '[deploy:log-rotate] step=1 rotated\n');
    await fs.appendFile(log, run(1));                           // this run's output, ends with the sentinel

    const got = await lines;
    expect(got[0]).toBe('[deploy:log-rotate] step=1 rotated');
    expect(got).toContain('[deploy:git] step=1 run=1');
    expect(got.at(-1)).toMatch(/DEPLOY COMPLETE/);
    expect(got.join('\n')).not.toMatch(/xxxx/);                // nothing from the old file
  });

  it('restarts from byte 0 when the file is truncated below the offset', async () => {
    await fs.writeFile(log, 'y'.repeat(2048) + '\n');
    const lines = collect(tailLogFile(log, 2049));
    await new Promise(r => setTimeout(r, 200));
    await fs.writeFile(log, run(2));                            // truncate + rewrite in place
    const got = await lines;
    expect(got).toContain('[deploy:git] step=1 run=2');
    expect(got.at(-1)).toMatch(/DEPLOY COMPLETE/);
  });

  it('still reads only new bytes when there is no rotation', async () => {
    await fs.writeFile(log, run(1));
    const fromByte = (await fs.stat(log)).size;
    const lines = collect(tailLogFile(log, fromByte));
    await new Promise(r => setTimeout(r, 200));
    await fs.appendFile(log, run(2));
    const got = await lines;
    expect(got).toContain('[deploy:git] step=1 run=2');
    expect(got).not.toContain('[deploy:git] step=1 run=1');
  });
});

describe('readRecentDeployLog (#559)', () => {
  it('reads only the tail of a large log, dropping the partial first line', async () => {
    await fs.writeFile(log, 'z'.repeat(10_000) + '\n' + run(1) + run(2) + run(3));
    const text = await readRecentDeployLog(log, { maxBytes: 600, minRuns: 2 });
    expect(text.length).toBeLessThanOrEqual(600);
    expect(text).not.toMatch(/zzz/);
    expect(parseDeployRuns(text, 2).map(r => r.started_at)).toEqual(['2026-12-20 10:03:00', '2026-12-20 10:02:00']);
  });

  it('prepends <log>.1 when the current file has fewer than minRuns runs (just rotated)', async () => {
    await fs.writeFile(`${log}.1`, run(1) + run(2));
    await fs.writeFile(log, run(3, 'FAILED'));
    const runs = parseDeployRuns(await readRecentDeployLog(log), 2);
    expect(runs.map(r => [r.started_at, r.status])).toEqual([
      ['2026-12-20 10:03:00', 'failed'],
      ['2026-12-20 10:02:00', 'ok'],
    ]);
  });

  it('returns the current tail alone when there is no .1, and "" when no log exists', async () => {
    await fs.writeFile(log, run(1));
    expect(parseDeployRuns(await readRecentDeployLog(log), 2)).toHaveLength(1);
    expect(await readRecentDeployLog(path.join(dir, 'missing.log'))).toBe('');
  });
});
