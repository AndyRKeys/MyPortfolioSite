import { Router }    from 'express';
import { rateLimit } from 'express-rate-limit';

import { rateLimiterOptions } from '../middleware/rateLimiter.js';
import { exemptIfServiceAccount } from '../utils/serviceKey.js';
import { authenticate }       from '../middleware/authenticate.js';
import { noStore }            from '../middleware/cacheHeaders.js';
import { validate, AiLabResumeSchema } from '../middleware/validate.js';
import { logger }             from '../utils/logger.js';
import { logAudit }           from '../utils/audit.js';
import { readStatus, writeTrigger, readResult, RUN_ID_RE } from '../utils/aiLabQueue.js';
import {
  AI_LAB_READ_RATE_WINDOW_MS,  AI_LAB_READ_RATE_LIMIT,
  AI_LAB_WRITE_RATE_WINDOW_MS, AI_LAB_WRITE_RATE_LIMIT,
} from '../utils/constants.js';

// AI lab (#642): wake / resume / kill the host's Claude session through the daemon's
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
      session:        info.online && status ? status.session : { name: 'claude', running: false, windows: [] },
      remote_control: info.online && status ? status.remote_control : false,
      // A stale daemon still shows its last list (marked offline); a missing one has none
      recent:         status ? status.recent : [],
    });
  } catch (err) {
    next(err);
  }
});

// ── POST /ai-lab/wake ─────────────────────────────────────────────────────────

router.post('/wake', aiLabWriteLimit, authenticate, async (req, res, next) => {
  try {
    if (!(await requireOnlineDaemon(res, 'wake'))) return;
    let queued;
    try {
      queued = await writeTrigger('wake', { env: process.env.DEPLOY_ENV });
    } catch (err) {
      return queueFailed(res, err, 'wake');
    }
    await logAudit(req, 'ai_lab.wake', 'ai_lab', null, { run_id: queued.run_id });
    logger.info({ run_id: queued.run_id }, `[ai-lab] queued wake run=${queued.run_id} env=${process.env.DEPLOY_ENV || 'unknown'}`);
    res.status(202).json({ run_id: queued.run_id });
  } catch (err) {
    next(err);
  }
});

// ── POST /ai-lab/kill ─────────────────────────────────────────────────────────

// Kill switch: stops the tmux session (and every window in it). Idempotent —
// an already-stopped session is not an error. Nothing restarts it; Wake starts
// it again. No session id: there is one session, not one per conversation.
router.post('/kill', aiLabWriteLimit, authenticate, async (req, res, next) => {
  try {
    if (!(await requireOnlineDaemon(res, 'kill'))) return;
    let queued;
    try {
      queued = await writeTrigger('kill', { env: process.env.DEPLOY_ENV });
    } catch (err) {
      return queueFailed(res, err, 'kill');
    }
    await logAudit(req, 'ai_lab.kill', 'ai_lab', null, { run_id: queued.run_id });
    logger.info({ run_id: queued.run_id }, `[ai-lab] queued kill run=${queued.run_id} env=${process.env.DEPLOY_ENV || 'unknown'}`);
    res.status(202).json({ run_id: queued.run_id });
  } catch (err) {
    next(err);
  }
});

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
