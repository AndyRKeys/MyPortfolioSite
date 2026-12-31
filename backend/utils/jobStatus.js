/**
 * Scheduled job status for the admin Stats page (#606).
 *
 * Each job becomes one row: { id, label, state, reason, lastRunAt, details }.
 *   state  ok | fail | unknown | off — only fail turns the dashboard warning on.
 *          A missing or unreadable status never reads as ok.
 *   reason a short code the page turns into words (stale, missing, …).
 * Ages are worked out here, at request time, so a job that stopped running
 * altogether turns red. Read-only: nothing here starts or changes a job.
 *
 * Sources (no new mounts): status files the host jobs write to ~/logs
 * (/app/logs, read-only), the deploy daemon's heartbeat and queue in
 * /deploy-queue, the certificate nginx is serving, the AI drafts settings and
 * last run in app_settings (#605), the Workspace routines job's last run in
 * app_settings (#552), the AI Lab daemon's status.json in /ai-lab-queue (#642),
 * login security alerts: audit_log and the last alert send in app_settings (#684),
 * and the Trips mail check's last run in app_settings (#731).
 */
import fsPromises from 'fs/promises';
import path from 'path';
import tls from 'tls';

import { logger } from './logger.js';
import { DAEMON_FEATURES_FILE, MARKER_WAIT_MS } from './deployQueue.js';
import { readStatus as readAiLabStatus, queueDir as aiLabQueueDir } from './aiLabQueue.js';
import { envRow } from './envStatus.js';
import { readDraftSettings } from './aiDraftsSettings.js';
import { readRoutinesJobStatus } from './routinesJob.js';
import { readSecurityStatus, alertChannels } from './securityAlerts.js';
import { readTripMailStatus } from './tripMailJob.js';
import {
  JOB_BACKUP_MAX_AGE_MS, JOB_DEV_CERT_MAX_AGE_MS, JOB_ROUTINES_MAX_AGE_MS, JOB_LOG_ROTATE_MAX_AGE_MS, JOB_CONTAINERS_MAX_AGE_MS, JOB_TRIPS_MAIL_MAX_AGE_MS,
  JOB_CERT_WARN_DAYS, JOB_DAEMON_STALE_MS,
  JOB_CLOCK_SKEW_MS, JOB_CERT_PROBE_TIMEOUT_MS,
} from './constants.js';

const DEFAULT_LOGS_DIR = '/app/logs';
const defaultQueueDir = () => process.env.DEPLOY_QUEUE_DIR || '/deploy-queue';
const TRIGGER_RE = /^(\d{10,16})-[a-z]+\.(json|opts)$/;
// Left by deploy-daemon.sh on a clean stop, removed when it starts
const DAEMON_STOPPED_FILE = '.daemon-stopped';

const jobRow = (id, label, state, reason, lastRunAt = null, details = {}) =>
  ({ id, label, state, reason, lastRunAt, details });

// ── Status files

/**
 * Reads one host job's status file. { status: 'ok', data } | { status: 'missing' }
 * | { status: 'unreadable' }. A file is unreadable unless it is a version 1
 * object with result ok/failed and a finished_at that parses and is not in
 * the future, so a half-written or hand-edited file never looks like success.
 */
export async function readStatusFile(file, { now = Date.now() } = {}) {
  let text;
  try {
    text = await fsPromises.readFile(file, 'utf8');
  } catch (err) {
    return { status: err.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
  let data;
  try { data = JSON.parse(text); } catch { return { status: 'unreadable' }; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { status: 'unreadable' };
  if (data.version !== 1 || !['ok', 'failed'].includes(data.result)) return { status: 'unreadable' };
  const finished = Date.parse(data.finished_at);
  if (!Number.isFinite(finished) || finished - now > JOB_CLOCK_SKEW_MS) return { status: 'unreadable' };
  return { status: 'ok', data, finishedMs: finished };
}

const numOrNull = (v) => (Number.isFinite(v) ? v : null);

async function backupRow({ logsDir, now, env }) {
  const details = env.DEPLOY_ENV === 'dev' ? { note: 'Covers prod only' } : {};
  const file = await readStatusFile(path.join(logsDir, 'backup-status.json'), { now });
  if (file.status !== 'ok') return jobRow('backup', 'Prod backup', 'unknown', file.status, null, details);
  const d = file.data;
  Object.assign(details, {
    dbBytes: numOrNull(d.db_bytes), uploadsBytes: numOrNull(d.uploads_bytes), uploadsFiles: numOrNull(d.uploads_files),
    backupDirBytes: numOrNull(d.backup_dir_bytes), backupFiles: numOrNull(d.backup_files), diskFreeBytes: numOrNull(d.disk_free_bytes),
  });
  if (d.result === 'failed') {
    details.failedParts = typeof d.failed_parts === 'string' ? d.failed_parts.slice(0, 40) : '';
    return jobRow('backup', 'Prod backup', 'fail', 'failed', d.finished_at, details);
  }
  if (now - file.finishedMs > JOB_BACKUP_MAX_AGE_MS) return jobRow('backup', 'Prod backup', 'fail', 'stale', d.finished_at, details);
  return jobRow('backup', 'Prod backup', 'ok', 'ok', d.finished_at, details);
}

async function devCertRow({ logsDir, now }) {
  const label = 'Dev certificate renewal';
  const file = await readStatusFile(path.join(logsDir, 'dev-cert-status.json'), { now });
  if (file.status !== 'ok') return jobRow('dev-cert', label, 'unknown', file.status);
  const d = file.data;
  const details = { daysLeft: Number.isInteger(d.days_left) ? d.days_left : null };
  if (d.result === 'failed') {
    details.step = typeof d.reason === 'string' ? d.reason.slice(0, 40) : '';
    return jobRow('dev-cert', label, 'fail', 'failed', d.finished_at, details);
  }
  if (now - file.finishedMs > JOB_DEV_CERT_MAX_AGE_MS) return jobRow('dev-cert', label, 'fail', 'stale', d.finished_at, details);
  if (details.daysLeft !== null && details.daysLeft < JOB_CERT_WARN_DAYS) return jobRow('dev-cert', label, 'fail', 'expiring', d.finished_at, details);
  return jobRow('dev-cert', label, 'ok', 'ok', d.finished_at, details);
}

// ── Containers (container-check.sh status-file, cron every 5 minutes)
// Every always/unless-stopped container on the host, dev and prod alike.

async function containersRow({ logsDir, now }) {
  const label = 'Containers';
  const file = await readStatusFile(path.join(logsDir, 'containers-status.json'), { now });
  if (file.status !== 'ok') return jobRow('containers', label, 'unknown', file.status);
  const d = file.data;
  const details = {
    total: Number.isInteger(d.total) ? d.total : null,
    running: Number.isInteger(d.running) ? d.running : null,
    problems: typeof d.problems === 'string' ? d.problems.slice(0, 200) : '',
  };
  if (d.result === 'failed') return jobRow('containers', label, 'fail', 'containers-down', d.finished_at, details);
  if (now - file.finishedMs > JOB_CONTAINERS_MAX_AGE_MS) return jobRow('containers', label, 'fail', 'stale-check', d.finished_at, details);
  return jobRow('containers', label, 'ok', 'ok', d.finished_at, details);
}

// ── Ops log rotation (rotate-ops-logs.sh, cron 03:17)

async function logRotateRow({ logsDir, now }) {
  const label = 'Log rotation';
  const file = await readStatusFile(path.join(logsDir, 'log-rotate-status.json'), { now });
  if (file.status !== 'ok') return jobRow('log-rotate', label, 'unknown', file.status);
  const d = file.data;
  if (d.result === 'failed') return jobRow('log-rotate', label, 'fail', 'failed', d.finished_at);
  if (now - file.finishedMs > JOB_LOG_ROTATE_MAX_AGE_MS) return jobRow('log-rotate', label, 'fail', 'stale', d.finished_at);
  return jobRow('log-rotate', label, 'ok', 'ok', d.finished_at);
}

// ── AI Lab daemon (claude-lab, #642): its status.json, refreshed every ~15 s
// Only the daemon has to run; Claude itself can be stopped on purpose.

async function aiLabRow({ now, aiLabDir }) {
  const label = 'AI Lab daemon';
  const st = await readAiLabStatus({ now, dir: aiLabDir });
  if (st.reason === 'not-configured') return jobRow('ai-lab', label, 'unknown', 'not-configured');
  if (st.reason === 'missing') return jobRow('ai-lab', label, 'unknown', 'missing');
  if (st.reason === 'invalid') return jobRow('ai-lab', label, 'unknown', 'unreadable');
  const details = {
    heartbeatAgeSeconds: Number.isFinite(st.ageSeconds) ? st.ageSeconds : null,
    sessionRunning: st.status?.session?.running === true,
    windows: st.status?.session?.windows?.length ?? 0,
  };
  if (!st.online) return jobRow('ai-lab', label, 'fail', 'not-running-1m', null, details);
  return jobRow('ai-lab', label, 'ok', 'ok', null, details);
}

// ── AI drafts (#605): the portal switch and time, and the last run's result
// Read from app_settings; AI_BLOG_SCHEDULE only matters until the admin saves.

const DRAFT_RESULT_REASON = { 'saved': 'ok', 'no-activity': 'no-activity' };

async function aiDraftsRow({ aiDrafts }) {
  const label = 'AI blog drafts';
  let s;
  try {
    s = await aiDrafts();
  } catch (err) {
    logger.warn({ err: err.message }, '[stats/jobs] could not read the AI drafts settings');
    return jobRow('ai-drafts', label, 'unknown', 'settings-unreadable');
  }
  const details = { time: s.time, source: s.source };
  if (!s.enabled) return jobRow('ai-drafts', label, 'off', 'off', null, details);
  const run = s.lastRun;
  if (!run || run.result === 'off') return jobRow('ai-drafts', label, 'unknown', 'no-result-recorded', null, details);
  details.lastResult = run.result;
  if (DRAFT_RESULT_REASON[run.result]) return jobRow('ai-drafts', label, 'ok', DRAFT_RESULT_REASON[run.result], run.at, details);
  if (run.error) details.error = String(run.error).slice(0, 200);
  const reason = run.result === 'settings-unreadable' ? 'settings-unreadable' : 'failed';
  return jobRow('ai-drafts', label, 'fail', reason, run.at, details);
}

// ── Workspace routines (#552): the daily job's last run, from app_settings
// It also runs at every boot, so a deploy refreshes it.

async function routinesRow({ routines, now }) {
  const label = 'Workspace routines';
  let s;
  try {
    s = await routines();
  } catch (err) {
    logger.warn({ err: err.message }, '[stats/jobs] could not read the routines job status');
    return jobRow('routines', label, 'unknown', 'settings-unreadable');
  }
  const details = { time: s.schedule.time, source: s.schedule.source };
  if (!s.schedule.enabled) return jobRow('routines', label, 'off', 'off', null, details);
  const run = s.lastRun;
  if (!run) return jobRow('routines', label, 'unknown', 'no-result-recorded', null, details);
  if (run.result === 'failed') {
    if (run.error) details.error = String(run.error).slice(0, 200);
    return jobRow('routines', label, 'fail', 'failed', run.at, details);
  }
  details.created = Number.isInteger(run.created) ? run.created : null;
  details.checked = Number.isInteger(run.checked) ? run.checked : null;
  const at = Date.parse(run.at);
  if (!Number.isFinite(at) || now - at > JOB_ROUTINES_MAX_AGE_MS) return jobRow('routines', label, 'fail', 'stale', run.at, details);
  return jobRow('routines', label, 'ok', 'ok', run.at, details);
}

// ── Trips mail check (#731): every 5 minutes, its last run from app_settings
// Off until the refresh token has Mail.Read (not configured); red when it
// failed (token-refused: a token that worked was later refused) or hasn't run
// for 20 minutes.

async function tripsMailRow({ tripsMail, now }) {
  const label = 'Trips mail';
  let run;
  try {
    run = await tripsMail();
  } catch (err) {
    logger.warn({ err: err.message }, '[stats/jobs] could not read the trips mail check status');
    return jobRow('trips-mail', label, 'unknown', 'settings-unreadable');
  }
  if (!run) return jobRow('trips-mail', label, 'unknown', 'no-result-recorded');
  const c = run.counts && typeof run.counts === 'object' ? run.counts : {};
  const details = Object.fromEntries(['checked', 'imported', 'rejected', 'unreadable', 'duplicate']
    .map((k) => [k, Number.isInteger(c[k]) ? c[k] : null]));
  if (run.result === 'not-configured') return jobRow('trips-mail', label, 'off', 'mail-not-configured', run.at, details);
  if (run.result === 'failed') return jobRow('trips-mail', label, 'fail', run.reason === 'token-refused' ? 'token-refused' : 'failed', run.at, details);
  const at = Date.parse(run.at);
  if (!Number.isFinite(at) || now - at > JOB_TRIPS_MAIL_MAX_AGE_MS) return jobRow('trips-mail', label, 'fail', 'stale-mail', run.at, details);
  return jobRow('trips-mail', label, 'ok', 'ok', run.at, details);
}

// ── Security: login alerts (#684)
// Failed, blocked and rate-limited login attempts in the last 24 hours, the last
// one, and whether alerts can be sent (push #549, webhook, email). Red only when alerts can't get through
// (attempts alone never turn it red: the alert itself tells the owner).

async function securityRow({ security, env }) {
  const label = 'Security (login alerts)';
  let s;
  try {
    s = await security();
  } catch (err) {
    logger.warn({ err: err.message }, '[stats/jobs] could not read the login security status');
    return jobRow('security', label, 'unknown', 'audit-unreadable');
  }
  const channels = alertChannels(env);
  const details = {
    failed24h: s.counts.failed, blocked24h: s.counts.blocked, rateLimited24h: s.counts.rateLimited,
    lastAction: s.last?.action ?? null, lastReason: s.last?.reason ?? null, lastMethod: s.last?.method ?? null,
    channels: [channels.push === 'ok' && 'push', channels.webhook === 'ok' && 'webhook', channels.email && 'email'].filter(Boolean),
    lastSendResult: s.lastSend?.result ?? null, lastSendChannel: s.lastSend?.channel ?? null, lastSendAt: s.lastSend?.at ?? null,
    lastSendDelivered: Array.isArray(s.lastSend?.delivered) ? s.lastSend.delivered.map(String) : null,
  };
  if (s.lastSend?.webhookError) details.webhookError = String(s.lastSend.webhookError).slice(0, 40);
  if (s.lastSend?.pushError) details.pushError = String(s.lastSend.pushError).slice(0, 40);
  const row = (state, reason) => jobRow('security', label, state, reason, s.last?.at ?? null, details);
  if (channels.push === 'invalid') return row('fail', 'push-invalid');
  if (channels.webhook === 'invalid') return row('fail', 'webhook-invalid');
  if (!details.channels.length) return row('fail', 'no-channel');
  if (s.lastSend?.result === 'failed') return row('fail', 'alert-failed');
  if (s.lastSend?.pushError && channels.push === 'ok') return row('fail', 'push-failed');
  if (s.lastSend?.webhookError && channels.webhook === 'ok') return row('fail', 'webhook-failed');
  return row('ok', 'ok');
}

// ── TLS certificate

/**
 * Expiry of the certificate a TLS server presents, validated the way a browser
 * would (trusted chain, servername matches, in date). A certificate that fails
 * validation rejects with Node's TLS error code (e.g. CERT_HAS_EXPIRED).
 */
export function probeServedCert({ host, port, servername, timeoutMs = JOB_CERT_PROBE_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port, servername });
    const done = (fn, value) => { socket.destroy(); fn(value); };
    socket.setTimeout(timeoutMs, () => done(reject, new Error(`timeout after ${timeoutMs} ms`)));
    socket.once('error', (err) => done(reject, err));
    socket.once('secureConnect', () => {
      const validTo = socket.getPeerCertificate()?.valid_to;
      const ms = Date.parse(validTo);
      if (!Number.isFinite(ms)) return done(reject, new Error('no certificate expiry'));
      done(resolve, { validTo, daysLeft: Math.floor((ms - Date.now()) / 86_400_000) });
    });
  });
}

// Node's codes for a certificate that was received but failed validation
const isCertError = (code) => typeof code === 'string'
  && (code.startsWith('CERT_') || code.startsWith('UNABLE_TO_') || code.includes('SELF_SIGNED') || code === 'ERR_TLS_CERT_ALTNAME_INVALID');

async function tlsCertRow({ env, certProbe }) {
  const target = { host: 'nginx', port: env.DEPLOY_ENV === 'dev' ? 3001 : 443, servername: env.SITE_HOST };
  try {
    const { validTo, daysLeft } = await certProbe(target);
    const state = daysLeft < JOB_CERT_WARN_DAYS ? 'fail' : 'ok';
    return jobRow('tls-cert', 'TLS certificate', state, state === 'fail' ? 'expiring' : 'ok', null, { daysLeft, validTo });
  } catch (err) {
    if (isCertError(err.code)) {
      const reason = err.code === 'CERT_HAS_EXPIRED' ? 'expired' : 'invalid';
      logger.warn({ host: target.host, port: target.port, servername: target.servername, code: err.code }, `[stats/jobs] certificate ${reason}`);
      return jobRow('tls-cert', 'TLS certificate', 'fail', reason, null, { code: err.code });
    }
    logger.warn({ host: target.host, port: target.port, err: err.message }, '[stats/jobs] certificate probe failed');
    return jobRow('tls-cert', 'TLS certificate', 'unknown', 'unreachable');
  }
}

// ── Deploy daemon

/**
 * Is the deploy daemon alive, and is its queue moving? The daemon refreshes
 * .daemon-features every 10 s (deploy-daemon.sh, start_heartbeat) and removes
 * it when it stops. Read through a file handle: deploy route tests mock
 * fs/promises.stat.
 * { running, heartbeatAgeSeconds, queued, oldestQueuedSeconds, reason }
 * reason: ok | not-running (heartbeat stale: the daemon stopped) |
 *         no-heartbeat (no file and no .daemon-stopped marker: never started,
 *         too old, or running but can't write it) |
 *         clock-skew | no-queue
 */
export async function readDaemonLiveness({ now = Date.now(), queueDir = defaultQueueDir() } = {}) {
  let names;
  try { names = await fsPromises.readdir(queueDir); } catch {
    return { running: false, heartbeatAgeSeconds: null, queued: 0, oldestQueuedSeconds: null, reason: 'no-queue' };
  }
  const stamps = names.map((n) => TRIGGER_RE.exec(n)?.[1]).filter(Boolean).map(Number);
  const queued = stamps.length;
  const oldestQueuedSeconds = queued ? Math.max(0, Math.round((now - Math.min(...stamps)) / 1000)) : null;

  let ageMs = null;
  let fh;
  try {
    fh = await fsPromises.open(path.join(queueDir, DAEMON_FEATURES_FILE), 'r');
    ageMs = now - (await fh.stat()).mtimeMs;
  } catch { /* missing: not running */ } finally {
    await fh?.close().catch(() => {});
  }
  const heartbeatAgeSeconds = ageMs === null ? null : Math.round(ageMs / 1000);
  let reason = 'ok';
  // A clean stop deletes the features file and leaves .daemon-stopped, so
  // no file + marker means stopped; no file alone may be a write failure
  let stoppedMarker = false;
  if (ageMs === null) {
    try { await (await fsPromises.open(path.join(queueDir, DAEMON_STOPPED_FILE), 'r')).close(); stoppedMarker = true; } catch { /* no marker */ }
  }
  if (ageMs === null) reason = stoppedMarker ? 'not-running' : 'no-heartbeat';
  else if (ageMs > JOB_DAEMON_STALE_MS) reason = 'not-running';
  else if (ageMs < -JOB_CLOCK_SKEW_MS) reason = 'clock-skew';
  return { running: reason === 'ok', heartbeatAgeSeconds, queued, oldestQueuedSeconds, reason };
}

async function daemonRow({ now, queueDir }) {
  const live = await readDaemonLiveness({ now, queueDir });
  const details = { heartbeatAgeSeconds: live.heartbeatAgeSeconds, queued: live.queued, oldestQueuedSeconds: live.oldestQueuedSeconds };
  const row = (state, reason) => jobRow('deploy-daemon', 'Deploy daemon', state, reason, null, details);
  if (live.reason === 'no-queue') return row('unknown', 'no-queue');
  if (live.reason === 'clock-skew') return row('unknown', 'clock-skew');
  if (live.reason === 'not-running' || live.reason === 'no-heartbeat') return row('fail', live.reason);
  // A request queued behind a running deploy waits minutes; the daemon only
  // deletes a trigger when it starts it. Stuck = longer than the deploy page waits.
  const oldestMs = (live.oldestQueuedSeconds ?? 0) * 1000;
  if (oldestMs > MARKER_WAIT_MS) return row('fail', 'queue-stuck');
  return row('ok', 'ok');
}

// ── All rows

/** { env, generatedAt, anyFailed, jobs } — rows in a fixed order; dev-cert on dev only. */
export async function readJobStatuses({
  now = Date.now(), logsDir = DEFAULT_LOGS_DIR, queueDir = defaultQueueDir(), aiLabDir = aiLabQueueDir(),
  certProbe = probeServedCert, env = process.env, aiDrafts = () => readDraftSettings({ env }),
  routines = () => readRoutinesJobStatus({ env }), security = () => readSecurityStatus(),
  tripsMail = () => readTripMailStatus(),
} = {}) {
  const ctx = { now, logsDir, queueDir, aiLabDir, certProbe, env, aiDrafts, routines, security, tripsMail };
  const tasks = [backupRow(ctx), aiDraftsRow(ctx), routinesRow(ctx), tripsMailRow(ctx), tlsCertRow(ctx), daemonRow(ctx), containersRow(ctx), aiLabRow(ctx), logRotateRow(ctx), securityRow(ctx), envRow(env)];
  if (env.DEPLOY_ENV === 'dev') tasks.push(devCertRow(ctx));
  const jobs = await Promise.all(tasks);
  for (const j of jobs) {
    if (j.state === 'fail' || j.state === 'unknown') {
      // settings: names only (details never hold values), so which vars is safe to log
      const names = j.id === 'settings' ? { missing: j.details.missing, partial: j.details.partial } : {};
      logger.warn({ job: j.id, state: j.state, reason: j.reason, ...names }, '[stats/jobs] job not ok');
    }
  }
  return { env: env.DEPLOY_ENV || 'unknown', generatedAt: new Date(now).toISOString(), anyFailed: jobs.some((j) => j.state === 'fail'), jobs };
}

