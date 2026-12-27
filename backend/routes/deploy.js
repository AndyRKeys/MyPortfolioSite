import { Router }        from 'express';
import fs                from 'fs/promises';
import { rateLimit }     from 'express-rate-limit';
import { rateLimiterOptions } from '../middleware/rateLimiter.js';
import { authenticateDeploy } from '../middleware/authenticateDeploy.js';
import { spawnStream } from '../utils/shell.js';
import {
  gitSpawnOptions, runRepoGit, checkGitOwnership, isSafeBranchName,
} from '../utils/repoGit.js';
import { parseDeployRuns, readRecentDeployLog } from '../utils/deployLogParser.js';
import { readDaemonLiveness } from '../utils/jobStatus.js';
import { readActiveRun } from '../utils/deployActiveRun.js';
import { logger }        from '../utils/logger.js';
import { logAudit }      from '../utils/audit.js';
import {
  writeQueueTrigger, tailLogFile, newRunId, RUN_ID_RE, MAX_WAIT_MS, MARKER_WAIT_MS,
  parseDeployOptions, deployOptionsFor, daemonOptionsStatus, readHostScriptsRecord,
} from '../utils/deployQueue.js';
import {
  DEPLOY_READ_RATE_WINDOW_MS,  DEPLOY_READ_RATE_LIMIT,
  DEPLOY_WRITE_RATE_WINDOW_MS, DEPLOY_WRITE_RATE_LIMIT,
} from '../utils/constants.js';

const router   = Router();

// ── Branch list cache ─────────────────────────────────────────────────────────
// Avoids shelling out on every click; TTL matches typical git fetch cadence.
let branchCache = null; // { data: { branches: string[] }, expiresAt: number }

// Limiter precedes authenticateDeploy on every route so CodeQL's
// js/missing-rate-limiting detector sees it before the authorization step.
const deployReadLimit = rateLimit(rateLimiterOptions({
  windowMs: DEPLOY_READ_RATE_WINDOW_MS,
  limit:    DEPLOY_READ_RATE_LIMIT,
  keyType:  'deploy-read',
}));

const deployWriteLimit = rateLimit(rateLimiterOptions({
  windowMs: DEPLOY_WRITE_RATE_WINDOW_MS,
  limit:    DEPLOY_WRITE_RATE_LIMIT,
  keyType:  'deploy-write',
}));

const REPO_DIR        = process.env.REPO_DIR || '/repo';
const DEPLOY_ENV      = process.env.DEPLOY_ENV;
const DEPLOY_LOG      = `/app/logs/${DEPLOY_ENV}-deploy.log`;
const DEPLOY_BRANCH   = DEPLOY_ENV === 'prod' ? 'main' : 'dev';

// 7–40 hex chars — covers both short and full SHAs
const SHA_RE    = /^[0-9a-f]{7,40}$/i;

async function queueDirExists() {
  // Read env var at call time so tests can override it without module reload
  const dir = process.env.DEPLOY_QUEUE_DIR || '/deploy-queue';
  return fs.access(dir).then(() => true).catch(() => false);
}

// All git commands run as the repo owner, never root (#627) — see repoGit.js.
const git = (args) => runRepoGit(REPO_DIR, args);

async function recentSHAs() {
  const out = await git(['log', '--format=%H', '-20', `origin/${DEPLOY_BRANCH}`]);
  return out.trim().split('\n').filter(Boolean);
}

// Every branch on origin, newest first, without the "origin/" prefix or HEAD.
// Shared by GET /branches (dropdown) and POST / (deploy validation) so a
// branch can be deployed only if the dropdown could have listed it.
async function remoteBranches() {
  const out = await git(['branch', '-r', '--sort=-committerdate']);
  return out.trim().split('\n')
    .map(b => b.trim().replace(/^origin\//, ''))
    .filter(b => b && !/^HEAD( |$)/.test(b));
}

// Generic SSE streamer for async iterables (used by /fetch)
async function streamToSSE(res, iter) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-store');  // behind the admin login (#549)
  res.setHeader('Connection',    'keep-alive');
  res.flushHeaders();

  const send = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);

  let ok = true;
  try {
    for await (const line of iter) {
      send({ type: 'line', text: line });
    }
    send({ type: 'done' });
  } catch (err) {
    ok = false;
    send({ type: 'error', text: err.message });
  }
  res.end();
  return ok;
}

// ── Queued deploys (#487, #632)
// queueDeploy writes the trigger; streamDeployLog streams this run's part of
// the deploy log as SSE. They are separate so that a trigger that can't be
// written is a plain JSON 500 before any SSE header is sent, and so that the
// audit row is written only for a deploy that really was queued.

// The two tail limits (#629 review): waiting for the daemon to start this
// run, and the run itself, counted from its marker.
const RUN_LIMIT_MINUTES    = Math.round(MAX_WAIT_MS / 60_000);
const MARKER_LIMIT_MINUTES = Math.round(MARKER_WAIT_MS / 60_000);
// Sent once if this run's marker hasn't appeared after this long: the daemon
// is probably finishing another deploy first (#632), or isn't running.
const WAITING_NOTICE_MS = 30_000;

async function queueDeploy(env, { rollbackSha = null, branch = null, options = [] } = {}) {
  // Snapshot log size before triggering so tail starts from this run's output only
  let fromByte = 0;
  try {
    fromByte = (await fs.stat(DEPLOY_LOG)).size;
  } catch { /* log may not exist yet — tail from 0 */ }

  const runId = newRunId();
  // No options: the same call (and trigger) as before #616
  await writeQueueTrigger(env, { rollbackSha, branch, runId, ...(options.length ? { options } : {}) });
  return { fromByte, runId };
}

function sseHeaders(res) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-store');  // behind the admin login (#549)
  res.setHeader('Connection',    'keep-alive');
  res.flushHeaders();
}

// Tails DEPLOY_LOG for one run and ends the SSE response with exactly one of:
//   {type:'done', status}            the run's end banner (ok|failed|rolled_back)
//   {type:'error', code:'timeout', limit}  limit 'marker': the daemon never
//                                    started the run; 'run': no end banner
//                                    within the run limit after it started
// and nothing if the client went away. Shared by POST / , /rollback, /stream.
async function streamDeployLog(res, { fromByte, runId = null, intro = [] }) {
  sseHeaders(res);
  const send = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);
  for (const event of intro) send(event);

  const ac = new AbortController();
  res.on('close', () => ac.abort());

  // SSE comment heartbeat: keeps intermediaries (nginx proxy_read_timeout,
  // default 60s) from dropping the connection during quiet log periods —
  // e.g. while the daemon has not yet picked up the trigger. Comment lines
  // (leading ':') are ignored by SSE clients and our frontend parser.
  const heartbeat = setInterval(() => res.write(': hb\n\n'), 15_000);

  const outcome = {};
  let linesSent = 0;
  const waiting = setTimeout(() => {
    if (linesSent === 0 && !outcome.sawRun) {
      logger.info({ runId }, '[deploy-stream] run not started after 30s — daemon busy with another deploy or stopped');
      send({ type: 'info', text: '[admin] Waiting for the deploy daemon — another deploy may still be running; this one starts when it ends…' });
    }
  }, WAITING_NOTICE_MS);

  try {
    for await (const line of tailLogFile(DEPLOY_LOG, fromByte, ac.signal, { runId, outcome })) {
      linesSent++;
      send({ type: 'line', text: line });
    }
    if (outcome.reason === 'sentinel') {
      logger.info({ runId, status: outcome.status }, `[deploy-stream] run ended status=${outcome.status}`);
      send({ type: 'done', status: outcome.status });
    } else if (outcome.reason === 'timeout') {
      send({
        type: 'error',
        code: 'timeout',
        limit: outcome.limit,
        text: outcome.limit === 'run'
          ? `Run limit reached: no end banner ${RUN_LIMIT_MINUTES} min after this deploy started — it may still be running. Refresh the page later and check Deploy history.`
          : `Wait limit reached: the deploy daemon did not start this request within ${MARKER_LIMIT_MINUTES} min — it may be stopped or stuck behind another deploy. On the server: journalctl -u deploy-daemon -n 50`,
      });
    }
    // 'aborted': the client has gone — nothing to send
  } catch (err) {
    logger.error({ err: err.message, runId }, '[deploy-stream] tail failed');
    send({ type: 'error', text: err.message });
  } finally {
    clearInterval(heartbeat);
    clearTimeout(waiting);
  }
  res.end();
}

// Queue, audit, then stream. A failed queue write is a JSON 500 with no audit
// row and nothing left behind (#632).
async function queueAndStream(req, res, { action, auditDetail, rollbackSha = null, branch = null, options = [] }) {
  let queued;
  try {
    queued = await queueDeploy(DEPLOY_ENV, { rollbackSha, branch, options });
  } catch (err) {
    logger.error({ err: err.message, code: err.code, env: DEPLOY_ENV },
      `[deploy] queue write failed env=${DEPLOY_ENV} — nothing queued`);
    return res.status(500).json({
      error: `Could not queue the ${rollbackSha ? 'rollback' : 'deploy'} (${err.code || err.message}) — check the deploy-queue folder on the server`,
    });
  }
  const { fromByte, runId } = queued;
  await logAudit(req, action, 'deploy', null, { ...auditDetail, run_id: runId });
  const optionText = options.length ? options.join(',') : 'none';
  const what = rollbackSha
    ? `rollback to ${rollbackSha.slice(0, 7)}`
    : `branch ${branch}${options.length ? `, options: ${options.join(', ').replaceAll('_', ' ')}` : ''}`;
  logger.info({ env: DEPLOY_ENV, branch, sha: rollbackSha, runId, options },
    `[deploy] queued env=${DEPLOY_ENV} ${rollbackSha ? `rollback sha=${rollbackSha}` : `branch=${branch} options=${optionText}`} run=${runId}`);

  await streamDeployLog(res, {
    fromByte,
    runId,
    intro: [
      { type: 'started', fromByte, runId },
      // 'info' (not 'line'): this message is synthetic — not in the log file — so
      // the frontend must not count it when computing how many lines to skip on
      // resume after a container restart.
      { type: 'info', text: `[admin] Deploy queued (${DEPLOY_ENV}, ${what}) — daemon will pick it up within ~2s…` },
    ],
  });
}

// ── GET /api/deploy/branches ──────────────────────────────────────────────────

router.get('/branches', deployReadLimit, authenticateDeploy, async (req, res) => {
  const now = Date.now();
  if (branchCache && branchCache.expiresAt > now) {
    logger.info('[deploy-branches] cache hit');
    return res.json(branchCache.data);
  }

  logger.info('[deploy-branches] fetching remote branch list');
  try {
    const branches = (await remoteBranches())
      .filter(b => b !== 'main')
      .slice(0, 20);

    const data = { branches };
    branchCache = { data, expiresAt: now + 60_000 };
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: 'Failed to list branches', detail: err.message });
  }
});

// ── GET /api/deploy/status ────────────────────────────────────────────────────

// Which deploy options the page may offer here (#616), and whether the
// running daemon applies them: .daemon-features present, naming the option
// queue, and refreshed by the daemon's heartbeat within the last minute.
// options_reason (ok | missing | old-daemon | stale) lets the page say why not.
// daemon_options (#652): which of them this daemon applies (an older one
// knows fewer); the page greys out the rest. host_scripts (#652): where the
// installed host scripts came from (null when there is no record).
// active_run (#738): the deploy or rollback running or queued here, or null, so
// the page can follow it again (GET /stream?runId=) after a refresh.
async function optionsStatus() {
  const [daemon, hostScripts, live] = await Promise.all([daemonOptionsStatus(), readHostScriptsRecord(), readDaemonLiveness()]);
  const activeRun = await readActiveRun({ env: DEPLOY_ENV, logPath: DEPLOY_LOG, daemon: live });
  return {
    deploy_options: deployOptionsFor(DEPLOY_ENV), options_supported: daemon.supported, options_reason: daemon.reason,
    daemon_options: daemon.supported ? daemon.options : [],
    host_scripts: hostScripts,
    daemon: { running: live.running, heartbeat_age_seconds: live.heartbeatAgeSeconds, reason: live.reason },
    active_run: activeRun,
  };
}

// ── Daemon liveness gate (#606)
// A deploy or rollback queued while the daemon is stopped would sit in the
// queue and the page would wait 30 minutes for a run that never starts. Refuse
// it up front when the heartbeat (.daemon-features, refreshed every 10 s) is
// older than JOB_DAEMON_STALE_MS: the file outlives a stopped daemon, even a
// reboot, so stale means stopped. A MISSING file is let through with a warning:
// the daemon may be running but unable to write it, and refusing would also
// block rollback, the recovery path. A missing queue folder is left to the
// existing "not mounted" 400, its real cause.
const DAEMON_DOWN_ERROR = 'Deploy daemon not running: nothing would process this deploy';
async function refuseIfDaemonDown(res, kind) {
  const live = await readDaemonLiveness();
  if (live.reason === 'no-heartbeat') {
    logger.warn({ env: DEPLOY_ENV, kind }, `[deploy] ${kind} queued without a daemon heartbeat — .daemon-features missing (daemon old, never started, or cannot write it); see RUNBOOK Deploy daemon`);
    return false;
  }
  if (live.running || live.reason === 'no-queue') return false;
  logger.warn({ env: DEPLOY_ENV, kind, daemonReason: live.reason, heartbeatAgeSeconds: live.heartbeatAgeSeconds },
    `[deploy] ${kind} refused — reason=daemon-not-running heartbeat_age=${live.heartbeatAgeSeconds ?? 'missing'} daemon=${live.reason}, nothing queued`);
  res.status(503).json({ error: DAEMON_DOWN_ERROR, reason: live.reason });
  return true;
}

// The 409 text for each reason options can't be queued
const OPTIONS_REFUSED = {
  'missing':    'The deploy daemon on the server has not said it applies deploy options (it is too old or not running), so nothing was queued.',
  'old-daemon': 'The deploy daemon on the server is too old to apply deploy options, so nothing was queued.',
  'stale':      'The deploy daemon on the server has not checked in for over a minute (stopped, or replaced by an older one), so deploy options were refused and nothing was queued.',
};

router.get('/status', deployReadLimit, authenticateDeploy, async (req, res) => {
  try {
    await git(['fetch', 'origin', DEPLOY_BRANCH]).catch((err) => {
      logger.warn({ err: err.message }, '[deploy-status] git fetch failed — behind count may be stale');
    });

    const [branch, fullSha, message, date, behindRaw] = await Promise.all([
      git(['rev-parse', '--abbrev-ref', 'HEAD']),
      git(['rev-parse', 'HEAD']),
      git(['log', '-1', '--format=%s', 'HEAD']),
      git(['log', '-1', '--format=%ci', 'HEAD']),
      git(['rev-list', '--count', `HEAD..origin/${DEPLOY_BRANCH}`]).catch(() => '0'),
    ]);

    const behind = parseInt(behindRaw.trim(), 10) || 0;
    res.json({
      env:        DEPLOY_ENV,
      branch:     branch.trim(),
      head:       { sha: fullSha.trim().slice(0, 7), full_sha: fullSha.trim(), message: message.trim(), date: date.trim() },
      behind,
      up_to_date: behind === 0,
      can_deploy: await queueDirExists(),
      ...await optionsStatus(),
    });
  } catch (err) {
    res.status(200).json({
      env:       DEPLOY_ENV,
      branch:    'unknown',
      head:      { sha: '?', full_sha: '?', message: 'Git unavailable', date: '' },
      behind:    0,
      up_to_date: false,
      can_deploy: false,
      git_error: err.message,
      ...await optionsStatus(),
    });
  }
});

// ── GET /api/deploy/stream ────────────────────────────────────────────────────
// Resume streaming the in-progress deploy log after a container restart.
// ?runId= (#632) follows exactly that run: the tail reads the current log from
// byte 0 and skips to the run's marker, so a rotation in between can't lose it.
// Without runId (older page) it tails from ?fromByte= as before.

router.get('/stream', deployReadLimit, authenticateDeploy, async (req, res) => {
  const rawRunId = typeof req.query.runId === 'string' ? req.query.runId : '';
  if (rawRunId && !RUN_ID_RE.test(rawRunId)) {
    return res.status(400).json({ error: 'Invalid runId' });
  }
  const runId    = rawRunId || null;
  const fromByte = runId ? 0 : Math.max(0, parseInt(req.query.fromByte) || 0);
  logger.info({ runId, fromByte }, '[deploy-stream] resume requested');
  await streamDeployLog(res, { fromByte, runId });
});

// ── GET /api/deploy/history ───────────────────────────────────────────────────

router.get('/history', deployReadLimit, authenticateDeploy, async (req, res) => {
  try {
    const branchParam = typeof req.query.branch === 'string' ? req.query.branch : undefined;

    if (branchParam !== undefined && !isSafeBranchName(branchParam)) {
      return res.status(400).json({ error: 'Invalid branch name' });
    }

    const resolvedBranch = branchParam || DEPLOY_BRANCH;

    const gitOut = await git(['log', '--format=%H|%h|%s|%ci', '-20', `origin/${resolvedBranch}`])
      .catch(() => '');

    const commits = gitOut.trim().split('\n').filter(Boolean).map(line => {
      const [sha, short_sha, message, date] = line.split('|');
      return { sha, short_sha, message, date };
    });

    let deploy_runs = [];
    try {
      // Bounded read: tail of the log, plus <log>.1 just after a rotation (#559)
      const raw = await readRecentDeployLog(DEPLOY_LOG);
      deploy_runs = parseDeployRuns(raw);
    } catch { /* log file may not exist yet */ }

    res.json({ commits, deploy_runs, branch: resolvedBranch });
  } catch {
    res.json({ commits: [], deploy_runs: [] });
  }
});

// ── POST /api/deploy/fetch ────────────────────────────────────────────────────

// Runs git as the repo owner (#627): a root fetch here once left 79 root-owned
// files in .git that broke the host's deploy scripts. If such files are
// already there, refuse and name the chown fix instead of making it worse.

async function* failWith(message) {
  throw new Error(message);
}

router.post('/fetch', deployWriteLimit, authenticateDeploy, async (req, res) => {
  await logAudit(req, 'deploy.fetch', 'deploy', null, { env: DEPLOY_ENV });
  const ownershipProblem = await checkGitOwnership(REPO_DIR, DEPLOY_ENV);
  if (ownershipProblem) {
    await streamToSSE(res, failWith(ownershipProblem));
    return;
  }
  const opts = await gitSpawnOptions(REPO_DIR);
  logger.info({ uid: opts.uid ?? process.getuid?.() }, '[deploy-fetch] running git fetch origin');
  const ok = await streamToSSE(res, spawnStream('git', ['fetch', 'origin'], opts));
  if (ok) {
    // Invalidate the branch list cache so a just-fetched branch shows up
    // immediately in the admin branch selector (#522 M17).
    branchCache = null;
    logger.info('[deploy-fetch] fetch succeeded — branch cache cleared');
  } else {
    logger.warn('[deploy-fetch] fetch failed — branch cache left intact');
  }
});

// ── POST /api/deploy ──────────────────────────────────────────────────────────

// Body: { branch? } (#627). Dev deploys the given branch (default dev) at its
// latest commit on origin; prod always deploys main and ignores any branch.
// The branch must look safe AND be on origin's branch list — it reaches a
// shell script on the host, which re-checks it (deploy-daemon.sh).

// Resolves the branch to deploy, or { status, error } to refuse with.
async function resolveDeployBranch(requested) {
  if (requested !== undefined && requested !== null && typeof requested !== 'string') {
    return { status: 400, error: 'Invalid branch name' };
  }
  const wanted = (requested || '').trim();

  if (DEPLOY_ENV === 'prod') {
    if (wanted && wanted !== 'main') {
      logger.warn({ requested: wanted }, '[deploy] prod ignores the requested branch — deploying main');
    }
    return { branch: 'main' };
  }
  if (!wanted) return { branch: DEPLOY_BRANCH };

  if (!isSafeBranchName(wanted)) {
    logger.warn({ requested: wanted }, '[deploy] refused — invalid branch name');
    return { status: 400, error: 'Invalid branch name' };
  }
  let known;
  try {
    known = await remoteBranches();
  } catch (err) {
    logger.error({ err: err.message }, '[deploy] refused — could not list remote branches');
    return { status: 500, error: 'Could not list remote branches' };
  }
  if (!known.includes(wanted)) {
    logger.warn({ requested: wanted, known: known.length }, '[deploy] refused — branch not on origin');
    return { status: 400, error: `Branch '${wanted}' not found on origin — press Fetch if it was just pushed` };
  }
  return { branch: wanted };
}

// Body: { branch?, options? } — options (#616) is { seed?, dry_run?,
// skip_regression?, skip_vitest?, skip_browser? (#742), install_host_scripts? (#652) }, each true/false. Only known options, allowed in this env
// (DEPLOY_OPTIONS in deployQueue.js): anything else is a 400 and nothing is
// queued. The daemon checks them again before passing any flag to deploy.sh.
router.post('/', deployWriteLimit, authenticateDeploy, async (req, res) => {
  const parsed = parseDeployOptions(req.body?.options, DEPLOY_ENV);
  if (parsed.error) {
    logger.warn({ env: DEPLOY_ENV, error: parsed.error }, '[deploy] refused — invalid deploy options, nothing queued');
    return res.status(400).json({ error: parsed.error });
  }
  const { options } = parsed;
  if (options.length) {
    const daemon = await daemonOptionsStatus();
    if (!daemon.supported) {
      logger.warn({ env: DEPLOY_ENV, options, reason: daemon.reason, ageSeconds: daemon.ageSeconds },
        `[deploy] options refused — daemon features ${daemon.reason} age=${daemon.ageSeconds ?? '-'}s, nothing queued`);
      return res.status(409).json({
        error: `${OPTIONS_REFUSED[daemon.reason] || OPTIONS_REFUSED.missing} Untick the options to deploy without them, or check the daemon (docs/RUNBOOK.md, Deploy daemon).`,
        reason: daemon.reason,
      });
    }
    // #652: a daemon older than an option would refuse the whole run; say so now
    const unsupported = options.filter((name) => !daemon.options.includes(name));
    if (unsupported.length) {
      logger.warn({ env: DEPLOY_ENV, options, unsupported, instance: daemon.instance, daemonOptions: daemon.options },
        `[deploy] options refused — daemon instance=${daemon.instance} does not apply ${unsupported.join(',')}, nothing queued`);
      return res.status(409).json({
        error: `The deploy daemon on the server is too old for: ${unsupported.join(', ').replaceAll('_', ' ')}, so nothing was queued. Untick it, or install the newer daemon (docs/RUNBOOK.md, Deploy daemon).`,
        reason: 'option-unsupported',
      });
    }
    logger.info({ env: DEPLOY_ENV, options, instance: daemon.instance, ageSeconds: daemon.ageSeconds },
      `[deploy] options allowed — daemon features fresh age=${daemon.ageSeconds}s instance=${daemon.instance}`);
  }
  if (await refuseIfDaemonDown(res, 'deploy')) return;
  const resolved = await resolveDeployBranch(req.body?.branch);
  if (resolved.error) {
    return res.status(resolved.status).json({ error: resolved.error });
  }
  const { branch } = resolved;
  if (!await queueDirExists()) {
    return res.status(400).json({ error: 'Deploy queue not mounted — check DEPLOY_QUEUE_DIR and docker-compose.yml' });
  }
  await queueAndStream(req, res, {
    action: 'deploy.start', auditDetail: { env: DEPLOY_ENV, branch, ...(options.length ? { options } : {}) }, branch, options,
  });
});

// ── POST /api/deploy/rollback ─────────────────────────────────────────────────

router.post('/rollback', deployWriteLimit, authenticateDeploy, async (req, res) => {
  const { sha } = req.body || {};

  if (!sha || !SHA_RE.test(sha)) {
    return res.status(400).json({ error: 'Invalid SHA format' });
  }

  const known = await recentSHAs().catch(() => []);
  const valid = known.some(s => s === sha || s.startsWith(sha) || sha === s.slice(0, sha.length));
  if (!valid) {
    return res.status(400).json({ error: 'SHA not found in recent commit history — rollback rejected' });
  }

  if (!await queueDirExists()) {
    return res.status(400).json({ error: 'Deploy queue not mounted — check DEPLOY_QUEUE_DIR and docker-compose.yml' });
  }
  if (await refuseIfDaemonDown(res, 'rollback')) return;

  await queueAndStream(req, res, {
    action: 'deploy.rollback', auditDetail: { env: DEPLOY_ENV, sha }, rollbackSha: sha,
  });
});

export default router;
