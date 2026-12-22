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
import { logger }        from '../utils/logger.js';
import { logAudit }      from '../utils/audit.js';
import { writeQueueTrigger, tailLogFile } from '../utils/deployQueue.js';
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

// Byte offset at which the current (or most recent) deploy started in DEPLOY_LOG.
// Used by GET /stream so the frontend can resume after a container restart.
let currentDeployFromByte = 0;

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
  res.setHeader('Cache-Control', 'no-cache');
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

// Writes a queue trigger and streams the deploy log file as SSE.
// The host daemon picks up the trigger within ~2s and writes to DEPLOY_LOG.
async function streamQueuedDeploy(res, env, { rollbackSha = null, branch = null } = {}) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection',    'keep-alive');
  res.flushHeaders();

  const send = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);

  // Snapshot log size before triggering so tail starts from this run's output only
  let fromByte = 0;
  try {
    fromByte = (await fs.stat(DEPLOY_LOG)).size;
  } catch { /* log may not exist yet — tail from 0 */ }
  currentDeployFromByte = fromByte;

  await writeQueueTrigger(env, { rollbackSha, branch });
  send({ type: 'started', fromByte });
  // 'info' (not 'line'): this message is synthetic — not in the log file — so
  // the frontend must not count it when computing how many lines to skip on
  // resume after a container restart.
  const what = rollbackSha ? `rollback to ${rollbackSha.slice(0, 7)}` : `branch ${branch}`;
  send({ type: 'info', text: `[admin] Deploy queued (${env}, ${what}) — daemon will pick it up within ~2s…` });

  const ac = new AbortController();
  res.on('close', () => ac.abort());

  // SSE comment heartbeat: keeps intermediaries (nginx proxy_read_timeout,
  // default 60s) from dropping the connection during quiet log periods —
  // e.g. while the daemon has not yet picked up the trigger. Comment lines
  // (leading ':') are ignored by SSE clients and our frontend parser.
  const heartbeat = setInterval(() => res.write(': hb\n\n'), 15_000);

  try {
    for await (const line of tailLogFile(DEPLOY_LOG, fromByte, ac.signal)) {
      send({ type: 'line', text: line });
    }
    send({ type: 'done' });
  } catch (err) {
    send({ type: 'error', text: err.message });
  } finally {
    clearInterval(heartbeat);
  }
  res.end();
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
    });
  }
});

// ── GET /api/deploy/stream ────────────────────────────────────────────────────
// Resume streaming the in-progress deploy log after a container restart.
// Tails from currentDeployFromByte — set when the deploy was triggered —
// so the frontend reconnects to exactly this run without passing a byte offset.

router.get('/stream', deployReadLimit, authenticateDeploy, async (req, res) => {
  const fromByte = Math.max(0, parseInt(req.query.fromByte) || 0);

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection',    'keep-alive');
  res.flushHeaders();

  const send = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);
  const ac   = new AbortController();
  res.on('close', () => ac.abort());

  const heartbeat = setInterval(() => res.write(': hb\n\n'), 15_000);
  try {
    for await (const line of tailLogFile(DEPLOY_LOG, fromByte, ac.signal)) {
      send({ type: 'line', text: line });
    }
    send({ type: 'done' });
  } catch (err) {
    send({ type: 'error', text: err.message });
  } finally {
    clearInterval(heartbeat);
  }
  res.end();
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
      logger.warn({ requested: wanted }, `[deploy] prod ignores requested branch=${wanted} — deploying main`);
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

router.post('/', deployWriteLimit, authenticateDeploy, async (req, res) => {
  const resolved = await resolveDeployBranch(req.body?.branch);
  if (resolved.error) {
    return res.status(resolved.status).json({ error: resolved.error });
  }
  const { branch } = resolved;
  if (!await queueDirExists()) {
    return res.status(400).json({ error: 'Deploy queue not mounted — check DEPLOY_QUEUE_DIR and docker-compose.yml' });
  }
  await logAudit(req, 'deploy.start', 'deploy', null, { env: DEPLOY_ENV, branch });
  logger.info({ env: DEPLOY_ENV, branch }, `[deploy] queued env=${DEPLOY_ENV} branch=${branch}`);
  await streamQueuedDeploy(res, DEPLOY_ENV, { branch });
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

  await logAudit(req, 'deploy.rollback', 'deploy', null, { env: DEPLOY_ENV, sha });
  logger.info({ env: DEPLOY_ENV, sha }, `[deploy] queued rollback env=${DEPLOY_ENV} sha=${sha}`);
  await streamQueuedDeploy(res, DEPLOY_ENV, { rollbackSha: sha });
});

export default router;
