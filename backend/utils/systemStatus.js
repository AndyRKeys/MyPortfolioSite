/**
 * Server resources for the admin Stats page: CPU, load, memory, swap and
 * uptime, read from /proc.
 *
 * Containers share the host's kernel, so the backend's /proc/stat, loadavg,
 * meminfo and uptime describe the whole server (ak-home-server), not just this
 * container. No mounts, no host script, no Docker access. Glances and Home
 * Assistant (#348) watch the same figures remotely; this is the on-site copy.
 *
 * { generatedAt, cpu, load, memory, swap, uptime, alerts, errors }
 *   alerts  'memory' | 'swap' | 'load', in that order, when past the limits in
 *           constants.js. The dashboard warns on any. A recent boot is shown
 *           (uptime.recentBoot) but is never an alert.
 *   errors  parts that couldn't be read ('cpu' | 'load' | 'memory' | 'uptime');
 *           each is null and the rest still answer. memory and swap come from
 *           the same file, so an unreadable meminfo nulls both under 'memory'.
 */
import fsPromises from 'fs/promises';
import path from 'path';

import {
  SYSTEM_CPU_SAMPLE_MS, SYSTEM_MEMORY_ALERT_PERCENT, SYSTEM_SWAP_ALERT_PERCENT,
  SYSTEM_LOAD_ALERT_PER_CORE, SYSTEM_RECENT_BOOT_MS,
} from './constants.js';

const pct = (part, whole) => (whole > 0 ? Math.round((part / whole) * 100) : 0);
const round2 = (n) => Math.round(n * 100) / 100;
const defaultSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// ── /proc/stat: core count and the aggregate CPU line's busy/total ticks
function parseStat(text) {
  const lines = text.split('\n');
  const agg = lines.find((l) => /^cpu\s/.test(l));
  if (!agg) throw new Error('no cpu line');
  const f = agg.trim().split(/\s+/).slice(1, 9).map(Number);
  if (f.length < 4 || f.some((n) => !Number.isFinite(n))) throw new Error('bad cpu line');
  const idle = f[3] + (f[4] || 0); // idle + iowait
  const total = f.reduce((a, b) => a + b, 0);
  const cores = lines.filter((l) => /^cpu\d+\s/.test(l)).length;
  return { cores, idle, total };
}

async function readCpu(procDir, sampleMs, sleep) {
  const file = path.join(procDir, 'stat');
  const a = parseStat(await fsPromises.readFile(file, 'utf8'));
  await sleep(sampleMs);
  const b = parseStat(await fsPromises.readFile(file, 'utf8'));
  const dTotal = b.total - a.total;
  const usedPercent = dTotal > 0 ? pct(dTotal - (b.idle - a.idle), dTotal) : null;
  return { cores: b.cores, usedPercent };
}

async function readLoad(procDir, cores) {
  const [one, five, fifteen] = (await fsPromises.readFile(path.join(procDir, 'loadavg'), 'utf8'))
    .trim().split(/\s+/).slice(0, 3).map(Number);
  if (![one, five, fifteen].every(Number.isFinite)) throw new Error('bad loadavg');
  return { one, five, fifteen, perCore: cores > 0 ? round2(five / cores) : null };
}

async function readMemory(procDir) {
  const kb = {};
  for (const line of (await fsPromises.readFile(path.join(procDir, 'meminfo'), 'utf8')).split('\n')) {
    const m = /^(\w+):\s+(\d+)\s*kB/.exec(line);
    if (m) kb[m[1]] = Number(m[2]);
  }
  if (!Number.isFinite(kb.MemTotal) || !Number.isFinite(kb.MemAvailable)) throw new Error('bad meminfo');
  const totalBytes = kb.MemTotal * 1024;
  const availableBytes = kb.MemAvailable * 1024;
  const usedBytes = totalBytes - availableBytes;
  const swapTotal = (kb.SwapTotal || 0) * 1024;
  const swapUsed = Math.max(0, swapTotal - (kb.SwapFree || 0) * 1024);
  return {
    memory: { totalBytes, availableBytes, usedBytes, usedPercent: pct(usedBytes, totalBytes) },
    swap: { totalBytes: swapTotal, usedBytes: swapUsed, usedPercent: pct(swapUsed, swapTotal) },
  };
}

async function readUptime(procDir, now) {
  const seconds = Math.floor(Number((await fsPromises.readFile(path.join(procDir, 'uptime'), 'utf8')).trim().split(/\s+/)[0]));
  if (!Number.isFinite(seconds) || seconds < 0) throw new Error('bad uptime');
  return {
    seconds,
    bootedAt: new Date(now - seconds * 1000).toISOString(),
    recentBoot: seconds * 1000 < SYSTEM_RECENT_BOOT_MS,
  };
}

export async function readSystem({
  procDir = '/proc', now = Date.now(), sampleMs = SYSTEM_CPU_SAMPLE_MS, sleep = defaultSleep,
} = {}) {
  const errors = [];
  const attempt = async (name, fn) => {
    try { return await fn(); } catch { errors.push(name); return null; }
  };
  const cpu = await attempt('cpu', () => readCpu(procDir, sampleMs, sleep));
  const load = await attempt('load', () => readLoad(procDir, cpu?.cores ?? 0));
  const mem = await attempt('memory', () => readMemory(procDir));
  const uptime = await attempt('uptime', () => readUptime(procDir, now));

  const alerts = [];
  if (mem && mem.memory.usedPercent >= SYSTEM_MEMORY_ALERT_PERCENT) alerts.push('memory');
  if (mem && mem.swap.totalBytes > 0 && mem.swap.usedPercent >= SYSTEM_SWAP_ALERT_PERCENT) alerts.push('swap');
  if (load && Number.isFinite(load.perCore) && load.perCore >= SYSTEM_LOAD_ALERT_PER_CORE) alerts.push('load');

  return {
    generatedAt: new Date(now).toISOString(),
    cpu, load, memory: mem?.memory ?? null, swap: mem?.swap ?? null, uptime, alerts, errors,
  };
}
