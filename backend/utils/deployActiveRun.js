/**
 * The deploy or rollback in progress on this site, for GET /deploy/status
 * (#738): the Deploy page picks it up again after a refresh, or on another
 * device. Read from what the daemon already leaves behind, so any installed
 * daemon works: its run markers in the deploy log (#632) and the queue folder.
 */
import fsPromises from 'fs/promises';
import path from 'path';
import { RUN_ID_RE, SENTINEL_RE, ANSI_RE, MAX_WAIT_MS, DAEMON_FEATURES_FILE } from './deployQueue.js';
import { readRecentDeployLog } from './deployLogParser.js';
import { isSafeBranchName } from './repoGit.js';
import { logger } from './logger.js';

// Whole-line patterns: the same text inside other output (a commit message) is not a marker
const MARKER_RE = /^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\] \[deploy-daemon\] run=(\S+) env=(dev|prod) kind=(deploy|rollback)$/;
const BRANCH_RE = /^\[[^\]]+\] \[deploy-daemon\] (?:switching|deploy) env=(?:dev|prod) branch=(\S+)/;
const TRIGGER_RE = /^(\d{10,16})-(dev|prod)\.(?:json|opts)$/;

const safeBranch = (b) => (isSafeBranchName(b) ? b : null);

async function readSmallFile(file) {
  const fh = await fsPromises.open(file, 'r');
  try {
    return { text: await fh.readFile('utf8'), mtimeMs: (await fh.stat()).mtimeMs };
  } finally {
    await fh.close();
  }
}

// The last run in the log that has no end banner, or null
function lastOpenRun(text, env) {
  let run = null;
  for (const raw of text.split('\n')) {
    const line = raw.replace(ANSI_RE, '').trimEnd();
    const m = MARKER_RE.exec(line);
    if (m) {
      run = m[3] === env && RUN_ID_RE.test(m[2])
        ? { run_id: m[2], state: 'running', kind: m[4], branch: null, started_at: m[1] } : null;
    } else if (run && SENTINEL_RE.test(line)) {
      run = null;
    } else if (run && !run.branch) {
      run.branch = safeBranch(BRANCH_RE.exec(line)?.[1]);
    }
  }
  return run;
}

// A run cut off by a crash or a reboot never gets an end banner. It is over if
// the daemon is stopped, the log has been quiet for as long as a run may take,
// or this daemon started after it (log times are the host's local time, UTC;
// a host on summer time would only make a dead run look alive until it is quiet).
async function isAlive(run, { logPath, queueDir, daemon, now }) {
  if (daemon.reason === 'not-running') return { alive: false, reason: 'daemon-stopped' };
  const fh = await fsPromises.open(logPath, 'r');
  try {
    if (now - (await fh.stat()).mtimeMs > MAX_WAIT_MS) return { alive: false, reason: 'log-quiet' };
  } finally {
    await fh.close();
  }
  const features = await readSmallFile(path.join(queueDir, DAEMON_FEATURES_FILE)).catch(() => null);
  const daemonStarted = Date.parse(features?.text.match(/^started=(\S+)$/m)?.[1] ?? '');
  if (daemonStarted > Date.parse(`${run.started_at.replace(' ', 'T')}Z`)) return { alive: false, reason: 'daemon-restarted' };
  return { alive: true };
}

async function oldestQueued(env, queueDir) {
  const names = (await fsPromises.readdir(queueDir)).filter((n) => TRIGGER_RE.exec(n)?.[2] === env).sort();
  for (const name of names) {
    let trigger;
    // Being written, or just taken by the daemon: the next status has it
    try { trigger = JSON.parse((await readSmallFile(path.join(queueDir, name))).text); } catch { continue; }
    if (!RUN_ID_RE.test(trigger?.run_id ?? '')) continue;
    const rollback = Boolean(trigger.rollback_sha);
    return { run_id: trigger.run_id, state: 'queued', kind: rollback ? 'rollback' : 'deploy',
      branch: rollback ? null : safeBranch(trigger.branch), started_at: null };
  }
  return null;
}

/**
 * { run_id, state: 'running' | 'queued', kind: 'deploy' | 'rollback', branch, started_at }
 * or null. daemon: from readDaemonLiveness(). Never throws: the status route
 * must answer without it.
 */
export async function readActiveRun({ env, logPath, queueDir = process.env.DEPLOY_QUEUE_DIR || '/deploy-queue', daemon, now = Date.now() }) {
  try {
    const run = lastOpenRun(await readRecentDeployLog(logPath), env);
    if (run) {
      const { alive, reason } = await isAlive(run, { logPath, queueDir, daemon, now });
      if (alive) return run;
      logger.info({ runId: run.run_id, reason }, `[deploy-status] run has no end banner but is over — reason=${reason}, not shown as active`);
    }
    return daemon.reason === 'not-running' ? null : await oldestQueued(env, queueDir);
  } catch (err) {
    logger.warn({ err: err.message, code: err.code }, '[deploy-status] could not read the active run — shown as none');
    return null;
  }
}
