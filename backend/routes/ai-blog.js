import { Router } from 'express';
import { pool } from '../db/pool.js';
import { authenticate } from '../middleware/authenticate.js';
import { resolveUser } from '../middleware/resolveUser.js';
import { rateLimit } from 'express-rate-limit';
import { rateLimiterOptions } from '../middleware/rateLimiter.js';
import { slugify, findUniqueSlug } from '../utils/slugify.js';
import { validate, CreatePostSchema, UpdatePostSchema, AiDraftsScheduleSchema } from '../middleware/validate.js';
import { logger } from '../utils/logger.js';
import { EXCERPT_LENGTH, POST_LIST_ORDER, POSTS_RATE_WINDOW_MS, POSTS_RATE_LIMIT } from '../utils/constants.js';
import { publicCache, noStore } from '../middleware/cacheHeaders.js';
import { logAudit } from '../utils/audit.js';
import { generateAiBlogPost, composeDraftTitle } from '../utils/aiGenerate.js';
import { readDevDays, dayNumberFor, ukDate, logDayNumber } from '../utils/aiDraftsCommits.js';
import { readDraftSettings, saveDraftSettings, DRAFTS_TIMEZONE } from '../utils/aiDraftsSettings.js';
import { startGenerateJob, getGenerateJob, runningGenerateJob, finishGenerateJob, failGenerateJob } from '../utils/aiGenerateJobs.js';
import { scheduleDraftsJob, getDraftsJob, runScheduledDraft, isDraftRunning } from '../scheduler.js';

const router = Router();

// Shares the posts rate-limit constants — same traffic profile, same abuse
// surface. Admin is exempt via exemptIfTrusted (inline JWT check).
const aiBlogRateLimit = rateLimit(rateLimiterOptions({
  windowMs: POSTS_RATE_WINDOW_MS,
  limit:    POSTS_RATE_LIMIT,
  keyType:  'ai-blog',
}));

// ── AI generation constants (system prompt lives in utils/aiGenerate.js)

// ── Helpers

async function insertAiBlogPost(title, body_markdown, post_date, published_at) {
  const slug   = await findUniqueSlug(pool, slugify(title));
  const result = await pool.query(
    `INSERT INTO posts (post_type, title, slug, body_markdown, post_date, published_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    ['ai-blog', title.trim(), slug, body_markdown || '', post_date, published_at]
  );
  return result.rows[0];
}

// What the AI Dev Blog page shows for the nightly drafts (#605)
async function draftsView() {
  const s = await readDraftSettings();
  const job = getDraftsJob();
  const next = s.enabled ? job.nextRunAt : null;
  return {
    enabled:   s.enabled,
    time:      s.time,
    timezone:  DRAFTS_TIMEZONE,
    source:    s.source,
    nextRunAt: next instanceof Date ? next.toISOString() : null,
    lastRun:   s.lastRun,
    running:   isDraftRunning(),
  };
}

// Generate with AI in the background (#703). Never throws: the outcome is
// stored on the job for GET /generate/:jobId.
async function runGenerateJob(jobId, context) {
  const started = Date.now();
  try {
    // Today's real dev-day number (#696), or none: never a guessed one
    const today = ukDate(new Date());
    const history = await readDevDays();
    const dayNumber = dayNumberFor(today, history.days);
    logDayNumber({ date: today, dayNumber, source: history.source, caller: 'route', devDays: history.days.length });
    const { title, body_markdown, provider } = await generateAiBlogPost(context, 'route', { dayNumber });
    const ms = Date.now() - started;
    if (!finishGenerateJob(jobId, { title: composeDraftTitle(title, dayNumber), body_markdown, dayNumber, provider })) {
      logger.warn({ jobId, provider, ms }, `[ai-blog/generate] finished too late, result dropped — jobId=${jobId} provider=${provider} ms=${ms}`);
      return;
    }
    logger.info({ jobId, provider, ms, dayNumber }, `[ai-blog/generate] finished — jobId=${jobId} provider=${provider} ms=${ms}`);
  } catch (err) {
    const ms = Date.now() - started;
    // Same meanings the route had before #703: 503 no provider, 502 provider error
    let code = 500;
    let reason = 'Generation failed unexpectedly — see the backend logs.';
    let provider = 'unknown';
    if (err.message?.includes('No AI provider available')) { code = 503; reason = err.message; provider = 'none'; }
    else if (err.message?.includes('AI generation failed')) { code = 502; reason = err.message; provider = 'anthropic'; }
    failGenerateJob(jobId, reason, code);
    logger.error({ jobId, provider, ms, code, err: err.message }, `[ai-blog/generate] failed — jobId=${jobId} provider=${provider} ms=${ms} code=${code}`);
  }
}

// ── Routes

// Public: list published AI dev blog posts
router.get('/', aiBlogRateLimit, resolveUser, publicCache(60), async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT id, title, slug, post_date, published_at, created_at,
              left(body_markdown, ${EXCERPT_LENGTH}) AS excerpt
       FROM posts
       WHERE post_type = 'ai-blog' AND published_at IS NOT NULL
       ORDER BY ${POST_LIST_ORDER}`
    );
    res.json(result.rows);
  } catch (err) {
    logger.error({ err }, '[ai-blog] Request failed');
    next(err);
  }
});

// Admin: list all AI dev blog posts (drafts + published)
router.get('/all', aiBlogRateLimit, resolveUser, authenticate, noStore, async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT id, title, slug, post_date, published_at, created_at,
              left(body_markdown, ${EXCERPT_LENGTH}) AS excerpt
       FROM posts
       WHERE post_type = 'ai-blog'
       ORDER BY ${POST_LIST_ORDER}`
    );
    res.json(result.rows);
  } catch (err) {
    logger.error({ err }, '[ai-blog] Request failed');
    next(err);
  }
});

// Admin: single AI dev blog post by id (includes drafts)
router.get('/admin/:id', aiBlogRateLimit, resolveUser, authenticate, async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT id, title, slug, body_markdown, post_date, published_at, created_at
       FROM posts WHERE id = $1 AND post_type = 'ai-blog'`,
      [req.params.id]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Entry not found' });
    res.json(result.rows[0]);
  } catch (err) {
    logger.error({ err }, '[ai-blog] Request failed');
    next(err);
  }
});

// Admin: nightly AI drafts switch and time (#605). Registered before /:slug
// and PUT /:id so "schedule" is never taken for a slug or an id.
router.get('/schedule', aiBlogRateLimit, resolveUser, authenticate, noStore, async (req, res, next) => {
  try {
    res.json(await draftsView());
  } catch (err) {
    logger.error({ err: err.message }, '[ai-drafts] could not read the schedule settings');
    next(err);
  }
});

router.put('/schedule', aiBlogRateLimit, resolveUser, authenticate, noStore, validate(AiDraftsScheduleSchema), async (req, res, next) => {
  const { enabled, time } = req.body;
  try {
    const before = await readDraftSettings();
    await saveDraftSettings({ enabled, time });
    if (getDraftsJob().time !== time) scheduleDraftsJob(time);
    logger.info(
      { enabled, time, previous: { enabled: before.enabled, time: before.time, source: before.source } },
      '[ai-drafts] setting changed by admin',
    );
    await logAudit(req, 'ai_blog.schedule_update', 'ai-blog', null, {
      enabled, time, previous: { enabled: before.enabled, time: before.time, source: before.source },
    });
    res.json(await draftsView());
  } catch (err) {
    logger.error({ err: err.message, enabled, time }, '[ai-drafts] could not save the schedule settings');
    next(err);
  }
});

// Admin: Draft now (#696) — run the nightly drafts job straight away. It runs
// even when the nightly switch is off (the switch controls the schedule, not
// the button). Generation can take minutes (Ollama, then Anthropic), longer
// than nginx waits for a reply, so the run is started and the route answers
// 202 at once; the card polls GET /schedule until running is false and shows
// lastRun. One run at a time: 409 while a run (timer or button) is going.
router.post('/schedule/run-now', aiBlogRateLimit, resolveUser, authenticate, noStore, async (req, res, next) => {
  try {
    if (isDraftRunning()) {
      logger.warn('[ai-drafts] draft now refused — a run is already in progress');
      return res.status(409).json({ error: 'A drafts run is already in progress. Wait for it to finish.' });
    }
    const startedAt = new Date();
    // Not awaited: runScheduledDraft sets its running flag before its first
    // await, so a second request from here on gets the 409 above
    runScheduledDraft({ now: startedAt, trigger: 'button' })
      .then(({ result }) => logger.info({ result, startedAt: startedAt.toISOString() }, `[ai-drafts] draft now finished — result=${result}`))
      .catch((err) => logger.error({ err: err.message }, '[ai-drafts] draft now crashed — see the run lines above'));
    logger.info({ startedAt: startedAt.toISOString() }, '[ai-drafts] draft now started by admin');
    await logAudit(req, 'ai_blog.draft_now', 'ai-blog', null, { startedAt: startedAt.toISOString() });
    res.status(202).json({ started: true, startedAt: startedAt.toISOString(), ...(await draftsView()) });
  } catch (err) {
    logger.error({ err: err.message }, '[ai-drafts] draft now could not start');
    next(err);
  }
});

// Public: single AI dev blog post by slug
router.get('/:slug', aiBlogRateLimit, resolveUser, publicCache(300), async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT id, title, slug, body_markdown, post_date, published_at, created_at
       FROM posts
       WHERE slug = $1 AND post_type = 'ai-blog' AND published_at IS NOT NULL`,
      [req.params.slug]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Entry not found' });
    res.json(result.rows[0]);
  } catch (err) {
    logger.error({ err }, '[ai-blog] Request failed');
    next(err);
  }
});

// Admin: create AI dev blog post
router.post('/', aiBlogRateLimit, resolveUser, authenticate, validate(CreatePostSchema), async (req, res, next) => {
  try {
    const { title, body_markdown, post_date, publish } = req.body;
    const publishedAt = publish ? new Date() : null;
    const postDateVal  = post_date || null;
    const result = await insertAiBlogPost(title, body_markdown, postDateVal, publishedAt);
    await logAudit(req, 'ai_blog.create', 'ai-blog', result.id, { title: result.title, published: !!publishedAt });
    res.status(201).json(result);
  } catch (err) {
    logger.error({ err }, '[ai-blog] Request failed');
    next(err);
  }
});

// Admin: update AI dev blog post
router.put('/:id', aiBlogRateLimit, resolveUser, authenticate, validate(UpdatePostSchema), async (req, res, next) => {
  try {
    const { title, body_markdown, post_date, publish } = req.body;

    const existing = await pool.query(
      `SELECT * FROM posts WHERE id = $1 AND post_type = 'ai-blog'`,
      [req.params.id]
    );
    if (!existing.rows.length) return res.status(404).json({ error: 'Entry not found' });

    let { slug, published_at } = existing.rows[0];
    if (existing.rows[0].title !== title.trim()) {
      slug = await findUniqueSlug(pool, slugify(title), { excludeId: req.params.id });
    }
    if (publish && !published_at) published_at = new Date();
    if (publish === false) published_at = null;

    // COALESCE keeps the stored body when body_markdown is omitted from a
    // partial PUT (e.g. the publish/unpublish toggle) — never wipe it (#522 H1).
    const result = await pool.query(
      `UPDATE posts
       SET title=$1, slug=$2, body_markdown=COALESCE($3, body_markdown), post_date=$4, published_at=$5, updated_at=NOW()
       WHERE id=$6 AND post_type='ai-blog'
       RETURNING *`,
      [title.trim(), slug, body_markdown ?? null, post_date || null, published_at, req.params.id]
    );
    const updated = result.rows[0];
    const wasPublished = !!existing.rows[0].published_at;
    const nowPublished = !!updated.published_at;
    const auditAction  = !wasPublished && nowPublished ? 'ai_blog.publish'
                       : wasPublished && !nowPublished ? 'ai_blog.unpublish'
                       : 'ai_blog.update';
    await logAudit(req, auditAction, 'ai-blog', updated.id, { title: updated.title });
    res.json(updated);
  } catch (err) {
    logger.error({ err }, '[ai-blog] Request failed');
    next(err);
  }
});

// Admin: Generate with AI (#703) — a draft via Ollama (primary) or the
// Anthropic API (fallback), for the form; nothing is saved. Generation can
// take minutes (git fetch up to 30 s, then Ollama, then Anthropic, each up to
// AI_GENERATE_TIMEOUT_MS), longer than nginx waits for a reply, so the route
// starts a job and answers 202 { jobId } at once; the page polls
// GET /generate/:jobId. One generation at a time: 409 with the running jobId.
router.post('/generate', aiBlogRateLimit, resolveUser, authenticate, noStore, async (req, res, next) => {
  const { context } = req.body || {};
  try {
    const running = runningGenerateJob();
    if (running) {
      logger.warn({ jobId: running.id }, `[ai-blog/generate] refused — jobId=${running.id} is still running`);
      return res.status(409).json({ error: 'A draft is already being generated. Wait for it to finish.', jobId: running.id });
    }
    const job = startGenerateJob();
    // Not awaited: the job is marked running before this line, so a second
    // request from here on gets the 409 above
    runGenerateJob(job.id, context || null);
    logger.info({ jobId: job.id, withContext: !!context }, `[ai-blog/generate] started — jobId=${job.id}`);
    // The context text is never logged or audited: only whether there was one
    await logAudit(req, 'ai_blog.generate', 'ai-blog', null, { jobId: job.id, withContext: !!context });
    res.status(202).json({ jobId: job.id, status: 'running' });
  } catch (err) {
    logger.error({ err: err.message }, '[ai-blog/generate] could not start');
    next(err);
  }
});

// Admin: a Generate with AI job (#703): running, done (the draft) or failed
// (reason, and code 503 no provider / 502 provider error / 500 unexpected /
// 504 given up). 404 when unknown or expired (or the backend restarted).
router.get('/generate/:jobId', aiBlogRateLimit, resolveUser, authenticate, noStore, (req, res) => {
  const job = getGenerateJob(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Generation job not found or expired.' });
  if (job.status === 'done') {
    const { title, body_markdown, dayNumber, provider } = job;
    return res.json({ status: 'done', title, body_markdown, dayNumber, provider });
  }
  if (job.status === 'failed') return res.json({ status: 'failed', reason: job.reason, code: job.code });
  res.json({ status: 'running', startedAt: new Date(job.startedAt).toISOString() });
});

// Admin: delete AI dev blog post
router.delete('/:id', aiBlogRateLimit, resolveUser, authenticate, async (req, res, next) => {
  try {
    const result = await pool.query(
      `DELETE FROM posts WHERE id = $1 AND post_type = 'ai-blog' RETURNING id, title`,
      [req.params.id]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Entry not found' });
    await logAudit(req, 'ai_blog.delete', 'ai-blog', result.rows[0].id, { title: result.rows[0].title });
    res.json({ deleted: true });
  } catch (err) {
    logger.error({ err }, '[ai-blog] Request failed');
    next(err);
  }
});

export default router;
