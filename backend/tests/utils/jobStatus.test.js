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
import { REQUIRED_ENV } from '../../utils/validateEnv.js';

const NOW = Date.parse('2026-12-25T12:00:00Z');
const H = 60 * 60 * 1000;
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

let logsDir;
let queueDir;
let aiLabDir;
const certOk = async () => ({ validTo: 'Mar 24 12:00:00 2027 GMT', daysLeft: 89 });

function backup(over = {}) {
  return {
    version: 1, job: 'backup', finished_at: iso(NOW - 10 * H), result: 'ok', failed_parts: '', exit_code: 0,
    db_bytes: 1000, uploads_bytes: 5000, uploads_files: 3, backup_dir_bytes: 9000, backup_files: 6, disk_free_bytes: 123456,
    ...over,
  };
}
function containers(over = {}) {
  return { version: 1, job: 'containers', finished_at: iso(NOW - 2 * 60 * 1000), result: 'ok', total: 7, running: 7, problems: '', ...over };
}
function logRotate(over = {}) {
  return { version: 1, job: 'log-rotate', finished_at: iso(NOW - 9 * H), result: 'ok', exit_code: 0, ...over };
}
function aiLabStatus(ageMs, over = {}) {
  const f = join(aiLabDir, 'status.json');
  writeFileSync(f, JSON.stringify({ mode: 'remote', session: { name: 'claude', running: true, windows: ['main', 'n-1'] }, ...over }));
  touchAt(f, NOW - ageMs);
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

// A complete environment, so the Settings row is green unless a test changes it
const fullEnv = () => ({ ...Object.fromEntries(REQUIRED_ENV.map((k) => [k, 'x'])), SMTP_HOST: 'h', SMTP_USER: 'u', SMTP_PASS: 'p' });
const env = (over = {}) => ({ ...fullEnv(), DEPLOY_ENV: 'prod', SITE_HOST: 'andykeys.me', AI_BLOG_SCHEDULE: '59 23 * * *', ...over });
// The AI drafts settings (#605) come from app_settings; a stub stands in for the DB
const drafts = (over = {}) => ({ enabled: true, time: '23:59', source: 'env', lastRun: null, coveredUntil: null, ...over });
const draftsReader = (over = {}) => async () => drafts(over);
// The routines job's schedule and last run (#552) also come from app_settings
const routinesStatus = (lastRun = null, schedule = {}) => async () => ({
  schedule: { enabled: true, time: '00:05', cron: '5 0 * * *', source: 'default', ...schedule }, lastRun,
});
// Login security status (#684) comes from audit_log and app_settings; a stub stands in
const securityStatus = async () => ({ counts: { failed: 0, blocked: 0, rateLimited: 0 }, last: null, lastSend: null });
// The trips mail check's last run (#731) comes from app_settings too
const tripsMailStatus = (lastRun = null) => async () => lastRun;
const read = (over = {}) => readJobStatuses({
  now: NOW, logsDir, queueDir, aiLabDir, certProbe: certOk, env: env(), aiDrafts: draftsReader(), routines: routinesStatus(), security: securityStatus,
  tripsMail: tripsMailStatus(), ...over,
});
const row = (res, id) => res.jobs.find((j) => j.id === id);

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'jobs-'));
  logsDir = join(root, 'logs');
  queueDir = join(root, 'queue');
  aiLabDir = join(root, 'ai-lab-queue');
  mkdirSync(logsDir);
  mkdirSync(queueDir);
  mkdirSync(aiLabDir);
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
  it('prod: backup, ai-drafts, routines, tls-cert, deploy-daemon, containers, ai-lab, log-rotate (no dev-cert)', async () => {
    const res = await read();
    expect(res.jobs.map((j) => j.id)).toEqual(['backup', 'ai-drafts', 'routines', 'trips-mail', 'tls-cert', 'deploy-daemon', 'containers', 'ai-lab', 'log-rotate', 'security', 'settings']);
    expect(res.env).toBe('prod');
    expect(res.generatedAt).toBe(new Date(NOW).toISOString());
  });
  it('dev adds dev-cert last', async () => {
    const res = await read({ env: env({ DEPLOY_ENV: 'dev' }) });
    expect(res.jobs.map((j) => j.id)).toEqual(['backup', 'ai-drafts', 'routines', 'trips-mail', 'tls-cert', 'deploy-daemon', 'containers', 'ai-lab', 'log-rotate', 'security', 'settings', 'dev-cert']);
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

describe('ai-drafts row (#605: the portal setting and the last run)', () => {
  it('on, nothing run yet → unknown, no result recorded, time shown', async () => {
    const r = row(await read(), 'ai-drafts');
    expect(r).toMatchObject({ state: 'unknown', reason: 'no-result-recorded', label: 'AI blog drafts', lastRunAt: null });
    expect(r.details).toMatchObject({ time: '23:59', source: 'env' });
  });
  it('switched off in the portal → off (env value ignored)', async () => {
    const r = row(await read({ aiDrafts: draftsReader({ enabled: false, source: 'db' }) }), 'ai-drafts');
    expect(r).toMatchObject({ state: 'off', reason: 'off' });
  });
  it('the env var alone no longer decides: env off but saved on → not off', async () => {
    const r = row(await read({ env: env({ AI_BLOG_SCHEDULE: 'off' }), aiDrafts: draftsReader({ source: 'db' }) }), 'ai-drafts');
    expect(r.state).not.toBe('off');
  });
  it('last run saved a draft → ok with when', async () => {
    const at = iso(NOW - 12 * H);
    const r = row(await read({ aiDrafts: draftsReader({ lastRun: { result: 'saved', at, draftId: 'd1' } }) }), 'ai-drafts');
    expect(r).toMatchObject({ state: 'ok', reason: 'ok', lastRunAt: at, details: { lastResult: 'saved' } });
  });
  it('last run found no activity → ok, no-activity', async () => {
    const r = row(await read({ aiDrafts: draftsReader({ lastRun: { result: 'no-activity', at: iso(NOW - H) } }) }), 'ai-drafts');
    expect(r).toMatchObject({ state: 'ok', reason: 'no-activity' });
  });
  it('last run failed → fail, counts towards anyFailed', async () => {
    const res = await read({ aiDrafts: draftsReader({ lastRun: { result: 'failed', at: iso(NOW - H), error: 'No AI provider available' } }) });
    expect(row(res, 'ai-drafts')).toMatchObject({ state: 'fail', reason: 'failed', details: { error: 'No AI provider available' } });
    expect(res.anyFailed).toBe(true);
  });
  it('last run could not read the settings → fail', async () => {
    const r = row(await read({ aiDrafts: draftsReader({ lastRun: { result: 'settings-unreadable', at: iso(NOW - H) } }) }), 'ai-drafts');
    expect(r).toMatchObject({ state: 'fail', reason: 'settings-unreadable' });
  });
  it('on again after an "off" run → no result recorded yet', async () => {
    const r = row(await read({ aiDrafts: draftsReader({ lastRun: { result: 'off', at: iso(NOW - H) } }) }), 'ai-drafts');
    expect(r).toMatchObject({ state: 'unknown', reason: 'no-result-recorded' });
  });
  it('settings unreadable now → unknown, other rows still present', async () => {
    const res = await read({ aiDrafts: async () => { throw new Error('ECONNREFUSED'); } });
    expect(row(res, 'ai-drafts')).toMatchObject({ state: 'unknown', reason: 'settings-unreadable' });
    expect(row(res, 'backup')).toBeTruthy();
  });
});

describe('routines row (#552: the daily Workspace routines job)', () => {
  const ran = (over = {}) => ({ result: 'ok', at: iso(NOW - 2 * H), trigger: 'schedule', checked: 3, due: 1, created: 1, ...over });

  it('nothing run yet → unknown, no result recorded, time shown', async () => {
    const r = row(await read(), 'routines');
    expect(r).toMatchObject({ state: 'unknown', reason: 'no-result-recorded', label: 'Workspace routines', lastRunAt: null });
    expect(r.details).toMatchObject({ time: '00:05', source: 'default' });
  });
  it('ran in the last 26 hours → ok with what it did', async () => {
    const r = row(await read({ routines: routinesStatus(ran()) }), 'routines');
    expect(r).toMatchObject({ state: 'ok', reason: 'ok', lastRunAt: iso(NOW - 2 * H), details: { created: 1, checked: 3 } });
  });
  it('last ran 27 hours ago → fail stale', async () => {
    const res = await read({ routines: routinesStatus(ran({ at: iso(NOW - 27 * H) })) });
    expect(row(res, 'routines')).toMatchObject({ state: 'fail', reason: 'stale' });
    expect(res.anyFailed).toBe(true);
  });
  it('last run failed → fail with the error', async () => {
    const r = row(await read({ routines: routinesStatus({ result: 'failed', at: iso(NOW - H), error: 'ECONNREFUSED' }) }), 'routines');
    expect(r).toMatchObject({ state: 'fail', reason: 'failed', details: { error: 'ECONNREFUSED' } });
  });
  it('WORKSPACE_ROUTINE_SCHEDULE=off → off', async () => {
    const r = row(await read({ routines: routinesStatus(ran(), { enabled: false, time: null, source: 'off' }) }), 'routines');
    expect(r).toMatchObject({ state: 'off', reason: 'off' });
  });
  it('status unreadable → unknown, other rows still present', async () => {
    const res = await read({ routines: async () => { throw new Error('ECONNREFUSED'); } });
    expect(row(res, 'routines')).toMatchObject({ state: 'unknown', reason: 'settings-unreadable' });
    expect(row(res, 'backup')).toBeTruthy();
  });
});

describe('trips-mail row (#731: the 5-minute Trips mail check)', () => {
  const ran = (over = {}) => ({ at: iso(NOW - 4 * 60 * 1000), result: 'ok', counts: { checked: 2, imported: 1, rejected: 1, unreadable: 0, duplicate: 0 }, ...over });

  it('nothing run yet → unknown, no result recorded', async () => {
    expect(row(await read(), 'trips-mail')).toMatchObject({ state: 'unknown', reason: 'no-result-recorded', label: 'Trips mail', lastRunAt: null });
  });
  it('ran in the last 20 minutes → ok with its counts', async () => {
    const r = row(await read({ tripsMail: tripsMailStatus(ran()) }), 'trips-mail');
    expect(r).toMatchObject({ state: 'ok', reason: 'ok', lastRunAt: iso(NOW - 4 * 60 * 1000), details: { checked: 2, imported: 1, rejected: 1 } });
  });
  it('last ran 21 minutes ago → fail, its own stale reason', async () => {
    const res = await read({ tripsMail: tripsMailStatus(ran({ at: iso(NOW - 21 * 60 * 1000) })) });
    expect(row(res, 'trips-mail')).toMatchObject({ state: 'fail', reason: 'stale-mail' });
    expect(res.anyFailed).toBe(true);
  });
  it('last run failed → fail', async () => {
    expect(row(await read({ tripsMail: tripsMailStatus(ran({ result: 'failed' })) }), 'trips-mail')).toMatchObject({ state: 'fail', reason: 'failed' });
  });
  it('a token that worked and was then refused → fail, its own token-refused reason (red, not Off)', async () => {
    const res = await read({ tripsMail: tripsMailStatus(ran({ result: 'failed', reason: 'token-refused' })) });
    expect(row(res, 'trips-mail')).toMatchObject({ state: 'fail', reason: 'token-refused' });
    expect(res.anyFailed).toBe(true);
  });
  it('not configured (no Mail.Read yet) → off, however old', async () => {
    const r = row(await read({ tripsMail: tripsMailStatus(ran({ result: 'not-configured', at: iso(NOW - 3 * H) })) }), 'trips-mail');
    expect(r).toMatchObject({ state: 'off', reason: 'mail-not-configured' });
  });
  it('status unreadable → unknown, other rows still present', async () => {
    const res = await read({ tripsMail: async () => { throw new Error('ECONNREFUSED'); } });
    expect(row(res, 'trips-mail')).toMatchObject({ state: 'unknown', reason: 'settings-unreadable' });
    expect(row(res, 'backup')).toBeTruthy();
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
    expect(res.jobs).toHaveLength(11);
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

describe('containers row', () => {
  it('fresh file, all running → ok with counts', async () => {
    writeJson('containers-status.json', containers());
    expect(row(await read(), 'containers')).toMatchObject({
      state: 'ok', reason: 'ok', label: 'Containers', details: { total: 7, running: 7, problems: '' },
    });
  });
  it('a container down → fail containers-down, naming it', async () => {
    writeJson('containers-status.json', containers({ result: 'failed', running: 6, problems: 'ollama:exited' }));
    expect(row(await read(), 'containers')).toMatchObject({ state: 'fail', reason: 'containers-down', details: { running: 6, problems: 'ollama:exited' } });
  });
  it('last check over 15 minutes ago → fail stale-check (the cron stopped)', async () => {
    writeJson('containers-status.json', containers({ finished_at: iso(NOW - 16 * 60 * 1000) }));
    expect(row(await read(), 'containers')).toMatchObject({ state: 'fail', reason: 'stale-check' });
  });
  it('no file → unknown missing (grey: cron not installed yet)', async () => {
    expect(row(await read(), 'containers')).toMatchObject({ state: 'unknown', reason: 'missing' });
  });
  it('problems text is capped and only kept as a string', async () => {
    writeJson('containers-status.json', containers({ result: 'failed', problems: 'x'.repeat(500) }));
    expect(row(await read(), 'containers').details.problems).toHaveLength(200);
    writeJson('containers-status.json', containers({ result: 'failed', problems: { evil: 1 } }));
    expect(row(await read(), 'containers').details.problems).toBe('');
  });
});

describe('log-rotate row', () => {
  it('ran last night → ok', async () => {
    writeJson('log-rotate-status.json', logRotate());
    expect(row(await read(), 'log-rotate')).toMatchObject({ state: 'ok', label: 'Log rotation', lastRunAt: iso(NOW - 9 * H) });
  });
  it('failed → fail failed', async () => {
    writeJson('log-rotate-status.json', logRotate({ result: 'failed', exit_code: 1 }));
    expect(row(await read(), 'log-rotate')).toMatchObject({ state: 'fail', reason: 'failed' });
  });
  it('over 26 hours ago → fail stale', async () => {
    writeJson('log-rotate-status.json', logRotate({ finished_at: iso(NOW - 27 * H) }));
    expect(row(await read(), 'log-rotate')).toMatchObject({ state: 'fail', reason: 'stale' });
  });
  it('no file → unknown missing', async () => {
    expect(row(await read(), 'log-rotate')).toMatchObject({ state: 'unknown', reason: 'missing' });
  });
});

describe('ai-lab row', () => {
  it('daemon checked in 10 s ago → ok, with the Claude session and window count', async () => {
    aiLabStatus(10 * 1000);
    expect(row(await read(), 'ai-lab')).toMatchObject({
      state: 'ok', label: 'AI Lab daemon', details: { heartbeatAgeSeconds: 10, sessionRunning: true, windows: 2 },
    });
  });
  it('Claude stopped on purpose is still ok (the daemon is what must run)', async () => {
    aiLabStatus(10 * 1000, { session: { running: false, windows: [] } });
    expect(row(await read(), 'ai-lab')).toMatchObject({ state: 'ok', details: { sessionRunning: false, windows: 0 } });
  });
  it('no check-in for over a minute → fail not-running-1m', async () => {
    aiLabStatus(2 * 60 * 1000);
    expect(row(await read(), 'ai-lab')).toMatchObject({ state: 'fail', reason: 'not-running-1m' });
  });
  it('no status file → unknown missing', async () => {
    expect(row(await read(), 'ai-lab')).toMatchObject({ state: 'unknown', reason: 'missing' });
  });
  it('queue folder not mounted → unknown not-configured', async () => {
    expect(row(await read({ aiLabDir: join(aiLabDir, 'nope') }), 'ai-lab')).toMatchObject({ state: 'unknown', reason: 'not-configured' });
  });
  it('garbage status file → unknown unreadable', async () => {
    writeFileSync(join(aiLabDir, 'status.json'), '{"mode":');
    expect(row(await read(), 'ai-lab')).toMatchObject({ state: 'unknown', reason: 'unreadable' });
  });
});

describe('deploy-daemon row and readDaemonLiveness', () => {
  it('fresh heartbeat, empty queue → ok', async () => {
    heartbeat(5000);
    expect(row(await read(), 'deploy-daemon')).toMatchObject({ state: 'ok' });
    expect(await readDaemonLiveness({ now: NOW, queueDir })).toMatchObject({ running: true, heartbeatAgeSeconds: 5, queued: 0, oldestQueuedSeconds: null, reason: 'ok' });
  });
  it('no heartbeat file but a .daemon-stopped marker → fail not-running', async () => {
    writeFileSync(join(queueDir, '.daemon-stopped'), 'stopped=x\n');
    expect(row(await read(), 'deploy-daemon')).toMatchObject({ state: 'fail', reason: 'not-running' });
    expect(await readDaemonLiveness({ now: NOW, queueDir })).toMatchObject({ running: false, heartbeatAgeSeconds: null, reason: 'not-running', queued: 0 });
  });
  it('no heartbeat file → fail no-heartbeat (still red on Stats)', async () => {
    expect(row(await read(), 'deploy-daemon')).toMatchObject({ state: 'fail', reason: 'no-heartbeat' });
    expect(await readDaemonLiveness({ now: NOW, queueDir })).toMatchObject({ running: false, heartbeatAgeSeconds: null, reason: 'no-heartbeat' });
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

describe('settings row', () => {
  it('a complete environment → ok', async () => {
    expect(row(await read(), 'settings')).toMatchObject({ state: 'ok', label: 'Settings (env vars)' });
  });
  it('no way to send email → fail, and counts towards anyFailed', async () => {
    heartbeat(5000); writeJson('backup-status.json', backup()); writeJson('containers-status.json', containers()); aiLabStatus(5000);
    const res = await read({ env: env({ AI_BLOG_SCHEDULE: 'off', SMTP_USER: '', SMTP_PASS: '' }) });
    expect(row(res, 'settings')).toMatchObject({ state: 'fail', reason: 'email-not-set' });
    expect(res.anyFailed).toBe(true);
  });
});

describe('anyFailed', () => {
  it('false when nothing is red (unknown and off do not count)', async () => {
    heartbeat(5000); writeJson('backup-status.json', backup()); writeJson('containers-status.json', containers()); aiLabStatus(5000);
    expect((await read({ env: env({ AI_BLOG_SCHEDULE: 'off' }) })).anyFailed).toBe(false);
  });
  it('true when any row failed', async () => {
    expect((await read()).anyFailed).toBe(true); // no heartbeat → deploy-daemon fails
  });
});

describe('tls-cert row: the certificate is validated, not just dated', () => {
  const failWith = (code) => async () => { const e = new Error(`tls ${code}`); e.code = code; throw e; };
  it('expired → fail expired', async () => {
    expect(row(await read({ certProbe: failWith('CERT_HAS_EXPIRED') }), 'tls-cert')).toMatchObject({ state: 'fail', reason: 'expired', details: { code: 'CERT_HAS_EXPIRED' } });
  });
  it.each(['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_NOT_YET_VALID'])(
    '%s → fail invalid, naming the code', async (code) => {
      expect(row(await read({ certProbe: failWith(code) }), 'tls-cert')).toMatchObject({ state: 'fail', reason: 'invalid', details: { code } });
    });
  it('a connection error is still unknown unreachable', async () => {
    expect(row(await read({ certProbe: failWith('ECONNREFUSED') }), 'tls-cert')).toMatchObject({ state: 'unknown', reason: 'unreachable' });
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
