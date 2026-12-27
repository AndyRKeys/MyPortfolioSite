import { Router }    from 'express';
import { rateLimit } from 'express-rate-limit';

import { rateLimiterOptions } from '../middleware/rateLimiter.js';
import { exemptIfServiceAccount } from '../utils/serviceKey.js';
import { authenticate }       from '../middleware/authenticate.js';
import { noStore }            from '../middleware/cacheHeaders.js';
import { validate, AiLabResumeSchema, AiLabCloseSchema } from '../middleware/validate.js';
import { logger }             from '../utils/logger.js';
import { logAudit }           from '../utils/audit.js';
import { readStatus, writeTrigger, readResult, RUN_ID_RE } from '../utils/aiLabQueue.js';
import { fetchRepoView }      from '../utils/githubLab.js';
import { fetchDependabotAlerts, emptyView as emptyDependabotView } from '../utils/dependabotLab.js';
import {
  AI_LAB_READ_RATE_WINDOW_MS,  AI_LAB_READ_RATE_LIMIT,
  AI_LAB_WRITE_RATE_WINDOW_MS, AI_LAB_WRITE_RATE_LIMIT,
  AI_LAB_GITHUB_CACHE_MS,      AI_LAB_GITHUB_CACHE_ANON_MS,
} from '../utils/constants.js';

// AI lab (#642): wake / new / resume / close / kill the host's Claude session through the daemon's
// queue folder. No prompt text, folder or command ever comes from the browser,
// and session titles are shown to the admin only: never logged, never audited.
const router = Router();

router.use(noStore);

// Limiter precedes authenticate on every route so CodeQL's
// js/missing-rate-limiting detector sees it before the authorization step.
const aiLabReadLimit = rateLimit(rateLimiterOptions({
  windowMs: AI_LAB_READ_RATE_WINDOW_MS,
  limit:    AI_LAB_READ_RATE_LIMIT,
  keyType:  'ai-lab-read',
}));

// The default skip exempts any valid admin JWT, which is the only caller that passes authenticate,
// so the write limit would never apply. Exempt the service account only, as the auth routes do (#415).
const aiLabWriteLimit = rateLimit(rateLimiterOptions({
  windowMs: AI_LAB_WRITE_RATE_WINDOW_MS,
  limit:    AI_LAB_WRITE_RATE_LIMIT,
  keyType:  'ai-lab-write',
  skip:     exemptIfServiceAccount,
}));

// ── Shared checks ─────────────────────────────────────────────────────────────

// Send the refusal and return null unless the queue is mounted and the daemon is beating
// The daemon refuses triggers from a site not in its ALLOW_ENVS (dev and prod share the
// queue); checked here too so the page can say so at once. A daemon that does not
// publish the list is left to decide for itself.
function envAllowed(status) {
  const allowed = status?.allow_envs;
  return !Array.isArray(allowed) || allowed.includes(process.env.DEPLOY_ENV);
}

async function requireOnlineDaemon(res, action) {
  const info = await readStatus();
  if (!info.configured) {
    logger.warn({ action, reason: info.reason }, '[ai-lab] refused: queue not configured');
    res.status(503).json({ error: 'Queue not configured — check AI_LAB_QUEUE_DIR and docker-compose.yml' });
    return null;
  }
  if (!info.online) {
    logger.warn({ action, reason: info.reason, age_seconds: info.ageSeconds }, '[ai-lab] refused: daemon not running');
    res.status(409).json({ error: 'The AI lab daemon is not running — see RUNBOOK §9' });
    return null;
  }
  if (!envAllowed(info.status)) {
    logger.warn({ action, env: process.env.DEPLOY_ENV || 'unknown', allow_envs: info.status.allow_envs },
      '[ai-lab] refused: this site is not in the daemon\'s ALLOW_ENVS');
    res.status(403).json({ error: `This site (${process.env.DEPLOY_ENV || 'unknown'}) may not control the Claude session — ALLOW_ENVS in ~/.config/claude-session/config` });
    return null;
  }
  return info;
}

function queueFailed(res, err, action) {
  logger.error({ action, err: err.message, code: err.code }, '[ai-lab] queue write failed — nothing queued');
  return res.status(500).json({ error: 'Could not queue the request' });
}

// ── GET /ai-lab/status ────────────────────────────────────────────────────────

// Always 200 so the page can render the offline state; titles stay in the response only
router.get('/status', aiLabReadLimit, authenticate, async (_req, res, next) => {
  try {
    const info   = await readStatus();
    const status = info.status;
    res.json({
      configured: info.configured,
      daemon: { online: info.online, reason: info.reason, age_seconds: info.ageSeconds ?? null },
      mode:           status?.mode ?? null,
      session:        info.online && status ? status.session : { name: 'claude', running: false, windows: [], window_list: [] },
      remote_control: info.online && status ? status.remote_control : false,
      env_allowed:    envAllowed(status),
      // A stale daemon still shows its last list (marked offline); a missing one has none
      recent:         status ? status.recent : [],
    });
  } catch (err) {
    next(err);
  }
});

// ── GET /ai-lab/github

// Open issues and PRs for GITHUB_REPO, read live from GitHub (#654) and held in memory
// briefly: nothing is stored. Takes no input from the browser. Works on dev and prod
// alike, since it only reads GitHub. Titles, labels and branch names are never logged.
let githubCache    = null; // { view, expiresAt }
let githubInFlight = null; // the running cold-cache fetch, shared by concurrent requests

/** Clears the in-memory GitHub view (tests). */
export function resetGithubCache() {
  githubCache    = null;
  githubInFlight = null;
}

// A rate-limited view (some PR details refused for the rate limit) waits the long TTL
// even with a token, so refreshing cannot drain the budget the public homepage widget
// shares. Any other partial view is retried after the short TTL. A failure is never
// cached, so the next request tries GitHub again.
function githubTtl(view, authenticated) {
  if (view.rateLimited) return AI_LAB_GITHUB_CACHE_ANON_MS;
  if (view.partial) return AI_LAB_GITHUB_CACHE_MS;
  return authenticated ? AI_LAB_GITHUB_CACHE_MS : AI_LAB_GITHUB_CACHE_ANON_MS;
}

// One fetch at a time: a request that arrives while one runs awaits the same promise.
function loadGithubView(token, authenticated) {
  if (!githubInFlight) {
    githubInFlight = fetchRepoView({ token })
      .then((view) => {
        githubCache = { view, expiresAt: Date.now() + githubTtl(view, authenticated) };
        return view;
      })
      .finally(() => { githubInFlight = null; });
  } else {
    logger.info({ authenticated }, '[ai-lab/github] joined in-flight fetch');
  }
  return githubInFlight;
}

router.get('/github', aiLabReadLimit, authenticate, async (_req, res) => {
  const token         = process.env.GITHUB_READ_TOKEN?.trim() || undefined;
  const authenticated = Boolean(token);

  if (githubCache && Date.now() < githubCache.expiresAt) {
    logger.info({ cached: true, authenticated }, '[ai-lab/github] served');
    return res.json({ ...githubCache.view, cached: true });
  }

  try {
    const view = await loadGithubView(token, authenticated);
    logger.info({ cached: false, authenticated }, '[ai-lab/github] served');
    res.json({ ...view, cached: false });
  } catch (err) {
    // err.message holds only API paths and numbers, never titles or branch names
    logger.warn(
      { status: err.status, rateLimited: Boolean(err.rateLimited), err: err.message },
      '[ai-lab/github] GitHub unavailable',
    );
    res.status(502).json({
      error: err.rateLimited ? 'GitHub rate limit reached — set GITHUB_READ_TOKEN' : 'Could not reach GitHub',
    });
  }
});

// ── GET /ai-lab/dependabot

// Open Dependabot alerts for GITHUB_REPO, read live from GitHub (#695) and held in memory
// for AI_LAB_GITHUB_CACHE_MS: nothing is stored. Takes no input from the browser. Needs
// GITHUB_READ_TOKEN with "Dependabot alerts: read-only"; with no token GitHub is never
// asked. Package names and advisory text are never logged, only counts by severity.
let dependabotCache    = null; // { view, expiresAt }
let dependabotInFlight = null; // the running cold-cache fetch, shared by concurrent requests

/** Clears the in-memory Dependabot view (tests). */
export function resetDependabotCache() {
  dependabotCache    = null;
  dependabotInFlight = null;
}

// One fetch at a time: a request that arrives while one runs awaits the same promise.
// The ok and no_access views are both cached; a failure never is.
function loadDependabotView(token) {
  if (!dependabotInFlight) {
    dependabotInFlight = fetchDependabotAlerts({ token })
      .then((view) => {
        dependabotCache = { view, expiresAt: Date.now() + AI_LAB_GITHUB_CACHE_MS };
        return view;
      })
      .finally(() => { dependabotInFlight = null; });
  } else {
    logger.info('[ai-lab/dependabot] joined in-flight fetch');
  }
  return dependabotInFlight;
}

function dependabotServed(view, cached) {
  logger.info({ state: view.state, cached, counts: view.counts, total: view.total }, '[ai-lab/dependabot] served');
}

router.get('/dependabot', aiLabReadLimit, authenticate, async (_req, res) => {
  const token = process.env.GITHUB_READ_TOKEN?.trim() || undefined;

  if (!token) {
    const view = emptyDependabotView('no_token');
    dependabotServed(view, false);
    return res.json({ ...view, cached: false });
  }

  if (dependabotCache && Date.now() < dependabotCache.expiresAt) {
    dependabotServed(dependabotCache.view, true);
    return res.json({ ...dependabotCache.view, cached: true });
  }

  try {
    const view = await loadDependabotView(token);
    dependabotServed(view, false);
    res.json({ ...view, cached: false });
  } catch (err) {
    // err.message holds only the API path and status, never package names or advisory text
    const reason = err.rateLimited
      ? 'GitHub rate limit reached — try again later'
      : `Could not reach GitHub (${err.githubStatus ? `HTTP ${err.githubStatus}` : 'no response'})`;
    logger.warn(
      { githubStatus: err.githubStatus ?? null, rateLimited: Boolean(err.rateLimited), err: err.message, reason },
      '[ai-lab/dependabot] GitHub unavailable',
    );
    res.status(502).json({ error: reason });
  }
});

// ── POST /ai-lab/wake, /ai-lab/new, /ai-lab/kill ─────────────────────────────

// Actions that carry no input: the daemon decides everything from its own settings.
//   wake  starts the session if it is not running (never replaces one)
//   new   opens a fresh conversation in its own window, in the configured folder (#642 follow-up)
//   kill  stops the tmux session and every window in it. Idempotent; nothing restarts it.
function queueAction(action) {
  return async (req, res, next) => {
    try {
      if (!(await requireOnlineDaemon(res, action))) return;
      let queued;
      try {
        queued = await writeTrigger(action, { env: process.env.DEPLOY_ENV });
      } catch (err) {
        return queueFailed(res, err, action);
      }
      await logAudit(req, `ai_lab.${action}`, 'ai_lab', null, { run_id: queued.run_id });
      logger.info({ run_id: queued.run_id }, `[ai-lab] queued ${action} run=${queued.run_id} env=${process.env.DEPLOY_ENV || 'unknown'}`);
      res.status(202).json({ run_id: queued.run_id });
    } catch (err) {
      next(err);
    }
  };
}

router.post('/wake', aiLabWriteLimit, authenticate, queueAction('wake'));
router.post('/new',  aiLabWriteLimit, authenticate, queueAction('new'));
router.post('/kill', aiLabWriteLimit, authenticate, queueAction('kill'));

// ── POST /ai-lab/resume ───────────────────────────────────────────────────────

router.post('/resume', aiLabWriteLimit, authenticate, validate(AiLabResumeSchema), async (req, res, next) => {
  try {
    const info = await requireOnlineDaemon(res, 'resume');
    if (!info) return;
    const { session_id: sessionId } = req.body;

    // The id must come from the daemon's own fresh list, never from the browser alone
    const entry = info.status.recent.find((r) => r.id === sessionId);
    if (!entry) {
      logger.warn({ session_id: sessionId }, '[ai-lab] refused resume: session not in the recent list');
      return res.status(404).json({ error: 'Session not in the recent list' });
    }
    if (entry.open) {
      logger.warn({ session_id: sessionId }, '[ai-lab] refused resume: conversation already open');
      return res.status(409).json({ error: 'That conversation is already open in the Claude session' });
    }

    let queued;
    try {
      queued = await writeTrigger('resume', { env: process.env.DEPLOY_ENV, session_id: sessionId });
    } catch (err) {
      return queueFailed(res, err, 'resume');
    }
    await logAudit(req, 'ai_lab.resume', 'ai_lab', sessionId, { run_id: queued.run_id });
    logger.info({ run_id: queued.run_id, session_id: sessionId },
      `[ai-lab] queued resume run=${queued.run_id} session=${sessionId} env=${process.env.DEPLOY_ENV || 'unknown'}`);
    res.status(202).json({ run_id: queued.run_id });
  } catch (err) {
    next(err);
  }
});

// ── POST /ai-lab/close ────────────────────────────────────────────────────────

// Close one window of the session (#642 follow-up), leaving the others running. The
// window id must be in the daemon's own fresh list; the daemon checks tmux again.
router.post('/close', aiLabWriteLimit, authenticate, validate(AiLabCloseSchema), async (req, res, next) => {
  try {
    const info = await requireOnlineDaemon(res, 'close');
    if (!info) return;
    const { window_id: windowId } = req.body;

    const entry = (info.status.session.window_list || []).find((w) => w.id === windowId);
    if (!info.status.session.running || !entry) {
      logger.warn({ window_id: windowId }, '[ai-lab] refused close: window not in the session');
      return res.status(404).json({ error: 'That window is not open in the Claude session' });
    }

    let queued;
    try {
      queued = await writeTrigger('close', { env: process.env.DEPLOY_ENV, window_id: windowId });
    } catch (err) {
      return queueFailed(res, err, 'close');
    }
    await logAudit(req, 'ai_lab.close', 'ai_lab', windowId, { run_id: queued.run_id, window: entry.name });
    logger.info({ run_id: queued.run_id, window_id: windowId, window: entry.name },
      `[ai-lab] queued close run=${queued.run_id} window=${windowId} (${entry.name}) env=${process.env.DEPLOY_ENV || 'unknown'}`);
    res.status(202).json({ run_id: queued.run_id });
  } catch (err) {
    next(err);
  }
});

// ── GET /ai-lab/runs/:runId ───────────────────────────────────────────────────

// 200 with the daemon's result once written, 202 { pending: true } until then
router.get('/runs/:runId', aiLabReadLimit, authenticate, async (req, res, next) => {
  try {
    const { runId } = req.params;
    if (!RUN_ID_RE.test(runId)) return res.status(400).json({ error: 'Invalid run id' });
    const result = await readResult(runId);
    if (!result) return res.status(202).json({ pending: true });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

export default router;
