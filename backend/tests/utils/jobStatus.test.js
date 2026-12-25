/**
 * Scheduled job status (#606): status files in ~/logs, the deploy daemon's
 * heartbeat and queue, the served certificate and the AI drafts setting become
 * ok / fail / unknown / off rows. Real temp folders, a fixed clock and a stub
 * certificate probe; no network.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import net from 'net';

import { readJobStatuses, readDaemonLiveness, readStatusFile, probeServedCert } from '../../utils/jobStatus.js';

const NOW = Date.parse('2026-12-25T12:00:00Z');
const H = 60 * 60 * 1000;
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

let logsDir;
let queueDir;
const certOk = async () => ({ validTo: 'Mar 24 12:00:00 2027 GMT', daysLeft: 89 });

function backup(over = {}) {
  return {
    version: 1, job: 'backup', finished_at: iso(NOW - 10 * H), result: 'ok', failed_parts: '', exit_code: 0,
    db_bytes: 1000, uploads_bytes: 5000, uploads_files: 3, backup_dir_bytes: 9000, backup_files: 6, disk_free_bytes: 123456,
    ...over,
  };
}
function devCert(over = {}) {
  return { version: 1, job: 'dev-cert-renew', finished_at: iso(NOW - 8 * H), result: 'ok', days_left: 60, reason: '', ...over };
}
const writeJson = (name, obj) => writeFileSync(join(logsDir, name), typeof obj === 'string' ? obj : JSON.stringify(obj));
const touchAt = (file, ms) => utimesSync(file, ms / 1000, ms / 1000);
function heartbeat(ageMs) {
  const f = join(queueDir, '.daemon-features');
  writeFileSync(f, 'deploy_options=1\noptions_queue=opts\ninstance=1-abc\n');
  touchAt(f, NOW - ageMs);
}
function trigger(ageMs, ext = '.json', env = 'dev') {
  const ts = NOW - ageMs;
  writeFileSync(join(queueDir, `${ts}-${env}${ext}`), '{}');
}
function monitorLog(ageMs) {
  const f = join(logsDir, 'monitor.log');
  writeFileSync(f, 'x');
  touchAt(f, NOW - ageMs);
}

const env = (over = {}) => ({ DEPLOY_ENV: 'prod', SITE_HOST: 'andykeys.me', AI_BLOG_SCHEDULE: '59 23 * * *', ...over });
const read = (over = {}) => readJobStatuses({ now: NOW, logsDir, queueDir, certProbe: certOk, env: env(), ...over });
const row = (res, id) => res.jobs.find((j) => j.id === id);

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'jobs-'));
  logsDir = join(root, 'logs');
  queueDir = join(root, 'queue');
  mkdirSync(logsDir);
  mkdirSync(queueDir);
});
afterEach(() => { rmSync(join(logsDir, '..'), { recursive: true, force: true }); });

describe('readStatusFile', () => {
  it('returns the data for a valid file', async () => {
    writeJson('backup-status.json', backup());
    const r = await readStatusFile(join(logsDir, 'backup-status.json'), { now: NOW });
    expect(r.status).toBe('ok');
    expect(r.data.db_bytes).toBe(1000);
  });
  it('missing file → missing', async () => {
    expect((await readStatusFile(join(logsDir, 'nope.json'), { now: NOW })).status).toBe('missing');
  });
  it.each([
    ['truncated JSON', '{"version":1,"result":"ok"'],
    ['not an object', '[1,2]'],
    ['wrong version', JSON.stringify(backup({ version: 2 }))],
    ['unknown result', JSON.stringify(backup({ result: 'maybe' }))],
    ['bad time', JSON.stringify(backup({ finished_at: 'yesterday' }))],
    ['time 2 h in the future', JSON.stringify(backup({ finished_at: iso(NOW + 2 * H) }))],
  ])('%s → unreadable', async (_name, text) => {
    writeJson('backup-status.json', text);
    expect((await readStatusFile(join(logsDir, 'backup-status.json'), { now: NOW })).status).toBe('unreadable');
  });
});

describe('rows and their order', () => {
  it('prod: backup, ai-drafts, tls-cert, monitor, deploy-daemon (no dev-cert)', async () => {
    const res = await read();
    expect(res.jobs.map((j) => j.id)).toEqual(['backup', 'ai-drafts', 'tls-cert', 'monitor', 'deploy-daemon']);
    expect(res.env).toBe('prod');
    expect(res.generatedAt).toBe(new Date(NOW).toISOString());
  });
  it('dev adds dev-cert last', async () => {
    const res = await read({ env: env({ DEPLOY_ENV: 'dev' }) });
    expect(res.jobs.map((j) => j.id)).toEqual(['backup', 'ai-drafts', 'tls-cert', 'monitor', 'deploy-daemon', 'dev-cert']);
  });
  it('every row has id, label, state, reason, lastRunAt and details', async () => {
    for (const j of (await read()).jobs) {
      expect(Object.keys(j).sort()).toEqual(['details', 'id', 'label', 'lastRunAt', 'reason', 'state']);
    }
  });
});

describe('backup row', () => {
  it('good and recent → ok with sizes in details', async () => {
    writeJson('backup-status.json', backup());
    const r = row(await read(), 'backup');
    expect(r).toMatchObject({ state: 'ok', label: 'Prod backup', lastRunAt: iso(NOW - 10 * H) });
    expect(r.details).toMatchObject({ dbBytes: 1000, uploadsBytes: 5000, uploadsFiles: 3 });
  });
  it('failed → fail with failed parts', async () => {
    writeJson('backup-status.json', backup({ result: 'failed', failed_parts: 'db', db_bytes: null }));
    const r = row(await read(), 'backup');
    expect(r).toMatchObject({ state: 'fail', reason: 'failed' });
    expect(r.details.failedParts).toBe('db');
  });
  it('worked but 27 hours ago → fail stale', async () => {
    writeJson('backup-status.json', backup({ finished_at: iso(NOW - 27 * H) }));
    expect(row(await read(), 'backup')).toMatchObject({ state: 'fail', reason: 'stale' });
  });
  it('missing → unknown missing, never ok', async () => {
    expect(row(await read(), 'backup')).toMatchObject({ state: 'unknown', reason: 'missing' });
  });
  it('garbage → unknown unreadable', async () => {
    writeJson('backup-status.json', '{oops');
    expect(row(await read(), 'backup')).toMatchObject({ state: 'unknown', reason: 'unreadable' });
  });
  it('on dev the row says it covers prod only', async () => {
    writeJson('backup-status.json', backup());
    expect(row(await read({ env: env({ DEPLOY_ENV: 'dev' }) }), 'backup').details.note).toBe('Covers prod only');
    expect(row(await read(), 'backup').details.note).toBeUndefined();
  });
});

describe('ai-drafts row (#605 not built: configuration only)', () => {
  it('valid schedule → unknown, no result recorded, schedule shown', async () => {
    const r = row(await read(), 'ai-drafts');
    expect(r).toMatchObject({ state: 'unknown', reason: 'no-result-recorded', label: 'AI blog drafts' });
    expect(r.details.schedule).toBe('59 23 * * *');
  });
  it.each([['off'], [''], ['not a cron'], [undefined]])('%s → off, no schedule shown', async (value) => {
    const r = row(await read({ env: env({ AI_BLOG_SCHEDULE: value }) }), 'ai-drafts');
    expect(r.state).toBe('off');
    expect(r.details.schedule).toBeUndefined();
  });
});

describe('tls-cert row', () => {
  it('89 days left → ok', async () => {
    expect(row(await read(), 'tls-cert')).toMatchObject({ state: 'ok', details: { daysLeft: 89 } });
  });
  it('under 14 days → fail expiring', async () => {
    const r = row(await read({ certProbe: async () => ({ validTo: 'x', daysLeft: 13 }) }), 'tls-cert');
    expect(r).toMatchObject({ state: 'fail', reason: 'expiring' });
  });
  it('probe fails → unknown unreachable, other rows still present', async () => {
    const res = await read({ certProbe: async () => { throw new Error('timeout'); } });
    expect(row(res, 'tls-cert')).toMatchObject({ state: 'unknown', reason: 'unreachable' });
    expect(res.jobs).toHaveLength(5);
  });
  it('probes nginx on 443 for prod and 3001 for dev, with the site name', async () => {
    const calls = [];
    const probe = async (opts) => { calls.push(opts); return { validTo: 'x', daysLeft: 50 }; };
    await read({ certProbe: probe });
    await read({ certProbe: probe, env: env({ DEPLOY_ENV: 'dev', SITE_HOST: 'dev.andykeys.me' }) });
    expect(calls[0]).toMatchObject({ host: 'nginx', port: 443, servername: 'andykeys.me' });
    expect(calls[1]).toMatchObject({ host: 'nginx', port: 3001, servername: 'dev.andykeys.me' });
  });
});

describe('monitor row', () => {
  it('log written an hour ago → ok', async () => {
    monitorLog(H);
    expect(row(await read(), 'monitor')).toMatchObject({ state: 'ok', label: 'Server health monitor' });
  });
  it('no log → unknown not-installed (grey, not red)', async () => {
    expect(row(await read(), 'monitor')).toMatchObject({ state: 'unknown', reason: 'not-installed' });
  });
  it('log older than 26 hours → unknown stale', async () => {
    monitorLog(27 * H);
    expect(row(await read(), 'monitor')).toMatchObject({ state: 'unknown', reason: 'stale' });
  });
});

describe('deploy-daemon row and readDaemonLiveness', () => {
  it('fresh heartbeat, empty queue → ok', async () => {
    heartbeat(5000);
    expect(row(await read(), 'deploy-daemon')).toMatchObject({ state: 'ok' });
    expect(await readDaemonLiveness({ now: NOW, queueDir })).toMatchObject({ running: true, heartbeatAgeSeconds: 5, queued: 0, oldestQueuedSeconds: null, reason: 'ok' });
  });
  it('no heartbeat → fail not-running', async () => {
    expect(row(await read(), 'deploy-daemon')).toMatchObject({ state: 'fail', reason: 'not-running' });
    expect(await readDaemonLiveness({ now: NOW, queueDir })).toMatchObject({ running: false, heartbeatAgeSeconds: null, reason: 'not-running' });
  });
  it('heartbeat 6 minutes old → fail not-running', async () => {
    heartbeat(6 * 60 * 1000);
    expect(row(await read(), 'deploy-daemon')).toMatchObject({ state: 'fail', reason: 'not-running' });
  });
  it('heartbeat 10 minutes in the future → unknown clock-skew', async () => {
    heartbeat(-10 * 60 * 1000);
    expect(row(await read(), 'deploy-daemon')).toMatchObject({ state: 'unknown', reason: 'clock-skew' });
    expect((await readDaemonLiveness({ now: NOW, queueDir })).running).toBe(false);
  });
  it('stale heartbeat and a request waiting 3 minutes → fail (not-running wins)', async () => {
    heartbeat(6 * 60 * 1000); trigger(3 * 60 * 1000);
    expect(row(await read(), 'deploy-daemon')).toMatchObject({ state: 'fail', reason: 'not-running' });
  });
  it('fresh heartbeat and a request waiting 3 minutes (behind a running deploy) → ok', async () => {
    heartbeat(5000); trigger(3 * 60 * 1000);
    const r = row(await read(), 'deploy-daemon');
    expect(r.state).toBe('ok');
    expect(r.details).toMatchObject({ queued: 1, oldestQueuedSeconds: 180 });
  });
  it('fresh heartbeat but a request waiting 31 minutes → fail queue-stuck', async () => {
    heartbeat(5000); trigger(31 * 60 * 1000);
    expect(row(await read(), 'deploy-daemon')).toMatchObject({ state: 'fail', reason: 'queue-stuck' });
  });
  it('counts .json and .opts triggers only, not dotfiles or temp files', async () => {
    heartbeat(5000); trigger(1000); trigger(2000, '.opts'); writeFileSync(join(queueDir, '.host-scripts'), 'x'); writeFileSync(join(queueDir, 'x.tmp'), 'x');
    expect((await readDaemonLiveness({ now: NOW, queueDir })).queued).toBe(2);
  });
  it('queue folder missing → unknown no-queue', async () => {
    rmSync(queueDir, { recursive: true });
    expect(row(await read(), 'deploy-daemon')).toMatchObject({ state: 'unknown', reason: 'no-queue' });
  });
});

describe('dev-cert row (dev only)', () => {
  const dev = (over) => read({ env: env({ DEPLOY_ENV: 'dev' }), ...over });
  it('good, recent, 60 days left → ok', async () => {
    writeJson('dev-cert-status.json', devCert());
    expect(row(await dev(), 'dev-cert')).toMatchObject({ state: 'ok', details: { daysLeft: 60 } });
  });
  it('failed → fail with the step that failed', async () => {
    writeJson('dev-cert-status.json', devCert({ result: 'failed', reason: 'certbot' }));
    expect(row(await dev(), 'dev-cert')).toMatchObject({ state: 'fail', reason: 'failed', details: { step: 'certbot' } });
  });
  it('under 14 days left → fail expiring', async () => {
    writeJson('dev-cert-status.json', devCert({ days_left: 10 }));
    expect(row(await dev(), 'dev-cert')).toMatchObject({ state: 'fail', reason: 'expiring' });
  });
  it('27 hours old → fail stale', async () => {
    writeJson('dev-cert-status.json', devCert({ finished_at: iso(NOW - 27 * H) }));
    expect(row(await dev(), 'dev-cert')).toMatchObject({ state: 'fail', reason: 'stale' });
  });
  it('missing → unknown missing', async () => {
    expect(row(await dev(), 'dev-cert')).toMatchObject({ state: 'unknown', reason: 'missing' });
  });
});

describe('anyFailed', () => {
  it('false when nothing is red (unknown and off do not count)', async () => {
    heartbeat(5000); monitorLog(H); writeJson('backup-status.json', backup());
    expect((await read({ env: env({ AI_BLOG_SCHEDULE: 'off' }) })).anyFailed).toBe(false);
  });
  it('true when any row failed', async () => {
    expect((await read()).anyFailed).toBe(true); // no heartbeat → deploy-daemon fails
  });
});

describe('probeServedCert (real socket)', () => {
  it('gives up on a server that accepts but never answers the TLS handshake', async () => {
    const sockets = [];
    const server = net.createServer((sock) => { sockets.push(sock); }); // never writes
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    const started = Date.now();
    try {
      await expect(probeServedCert({ host: '127.0.0.1', port, servername: 'x.test', timeoutMs: 200 })).rejects.toThrow(/timeout/);
      expect(Date.now() - started).toBeLessThan(1500);
    } finally {
      sockets.forEach((s) => s.destroy());
      await new Promise((r) => server.close(r));
    }
  });

  it('rejects at once when nothing listens', async () => {
    const server = net.createServer();
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    await new Promise((r) => server.close(r));
    await expect(probeServedCert({ host: '127.0.0.1', port, servername: 'x.test', timeoutMs: 2000 })).rejects.toThrow();
  });
});
