/**
 * Server resources for the admin Stats page: CPU, load, memory, swap and
 * uptime read from /proc. Containers share the host's kernel, so the
 * backend's /proc shows the whole server. A fake /proc folder and an injected
 * sleep (which writes the second CPU sample); no real /proc.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { readSystem } from '../../utils/systemStatus.js';

const NOW = Date.parse('2026-12-25T12:00:00Z');
const GIB = 1024 * 1024 * 1024;
let proc;

// /proc/stat: aggregate line then one line per core
// fields: user nice system idle iowait irq softirq steal
const stat = (user, idle, cores = 4) =>
  [`cpu  ${user} 0 0 ${idle} 0 0 0 0 0 0`, ...Array.from({ length: cores }, (_, i) => `cpu${i} 1 0 0 1 0 0 0 0 0 0`), 'intr 1'].join('\n');
const meminfo = ({ totalKb = 32 * 1024 * 1024, availKb = 24 * 1024 * 1024, swapTotalKb = 8 * 1024 * 1024, swapFreeKb = 8 * 1024 * 1024 } = {}) =>
  `MemTotal: ${totalKb} kB\nMemFree: 100 kB\nMemAvailable: ${availKb} kB\nSwapTotal: ${swapTotalKb} kB\nSwapFree: ${swapFreeKb} kB\n`;
const put = (name, text) => writeFileSync(join(proc, name), text);

function healthy() {
  put('stat', stat(1000, 9000));
  put('loadavg', '0.50 0.80 0.60 2/700 123\n');
  put('meminfo', meminfo());
  put('uptime', `${3 * 86400 + 7200}.50 1000.00\n`);
}
// The second CPU sample: 250 more busy ticks out of 1000
const sleepThen = (text) => async () => { put('stat', text); };
const read = (over = {}) => readSystem({ procDir: proc, now: NOW, sleep: sleepThen(stat(1250, 9750)), ...over });

beforeEach(() => { proc = mkdtempSync(join(tmpdir(), 'proc-')); healthy(); });
afterEach(() => { rmSync(proc, { recursive: true, force: true }); });

describe('readSystem', () => {
  it('reads CPU, load, memory, swap and uptime', async () => {
    const v = await read();
    expect(v.cpu).toEqual({ cores: 4, usedPercent: 25 });
    expect(v.load).toEqual({ one: 0.5, five: 0.8, fifteen: 0.6, perCore: 0.2 });
    expect(v.memory).toEqual({ totalBytes: 32 * GIB, availableBytes: 24 * GIB, usedBytes: 8 * GIB, usedPercent: 25 });
    expect(v.swap).toEqual({ totalBytes: 8 * GIB, usedBytes: 0, usedPercent: 0 });
    expect(v.uptime).toEqual({ seconds: 3 * 86400 + 7200, bootedAt: new Date(NOW - (3 * 86400 + 7200) * 1000).toISOString(), recentBoot: false });
    expect(v.alerts).toEqual([]);
    expect(v.errors).toEqual([]);
    expect(v.generatedAt).toBe(new Date(NOW).toISOString());
  });

  it('memory 90% used or more → alert memory', async () => {
    put('meminfo', meminfo({ availKb: 3 * 1024 * 1024 }));
    const v = await read();
    expect(v.memory.usedPercent).toBe(91);
    expect(v.alerts).toEqual(['memory']);
  });

  it('swap 50% used or more → alert swap', async () => {
    put('meminfo', meminfo({ swapFreeKb: 4 * 1024 * 1024 }));
    expect((await read()).alerts).toEqual(['swap']);
  });

  it('no swap at all → 0%, no alert', async () => {
    put('meminfo', meminfo({ swapTotalKb: 0, swapFreeKb: 0 }));
    const v = await read();
    expect(v.swap).toEqual({ totalBytes: 0, usedBytes: 0, usedPercent: 0 });
    expect(v.alerts).toEqual([]);
  });

  it('5-minute load of 2 per core or more → alert load', async () => {
    put('loadavg', '9.00 8.00 7.00 5/700 123\n');
    const v = await read();
    expect(v.load.perCore).toBe(2);
    expect(v.alerts).toEqual(['load']);
  });

  it('several at once are all listed, in a fixed order', async () => {
    put('meminfo', meminfo({ availKb: 1024, swapFreeKb: 0 }));
    put('loadavg', '20.00 20.00 20.00 5/700 123\n');
    expect((await read()).alerts).toEqual(['memory', 'swap', 'load']);
  });

  it('booted under 24 hours ago → recentBoot (shown, never an alert)', async () => {
    put('uptime', '3600.00 100.00\n');
    const v = await read();
    expect(v.uptime.recentBoot).toBe(true);
    expect(v.alerts).toEqual([]);
  });

  it('CPU fully idle between samples → 0%; no ticks between samples → null', async () => {
    expect((await read({ sleep: sleepThen(stat(1000, 10000)) })).cpu.usedPercent).toBe(0);
    expect((await read({ sleep: sleepThen(stat(1000, 9000)) })).cpu.usedPercent).toBeNull();
  });

  it('a part that cannot be read is null and listed in errors; the rest still answer', async () => {
    rmSync(join(proc, 'loadavg'));
    put('meminfo', 'garbage');
    const v = await read();
    expect(v.load).toBeNull();
    expect(v.memory).toBeNull();
    expect(v.swap).toBeNull();
    expect(v.errors).toEqual(['load', 'memory']);
    expect(v.cpu.cores).toBe(4);
    expect(v.uptime.seconds).toBe(3 * 86400 + 7200);
    expect(v.alerts).toEqual([]);
  });

  it('waits the CPU sample time it is given', async () => {
    let waited = null;
    await read({ sampleMs: 123, sleep: async (ms) => { waited = ms; put('stat', stat(1250, 9750)); } });
    expect(waited).toBe(123);
  });
});
