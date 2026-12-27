/**
 * Nightly AI blog draft job (#500, #605).
 *
 * One node-cron job, registered at boot and rescheduled in-process when the
 * admin saves a new time (PUT /api/ai-blog/schedule) — no restart needed.
 * The switch and time live in app_settings (utils/aiDraftsSettings.js);
 * AI_BLOG_SCHEDULE is only the starting value until something is saved.
 *
 * The job is registered even when switched off: each run re-reads the
 * settings before calling GitHub or the AI model, and logs that it skipped.
 * It runs in UK time (Europe/London), so summer time is handled.
 *
 * Each run covers the whole UK day it runs on, plus any older activity since
 * the last run (24 hours on the first, at most 7 days), so moving the time
 * never misses activity and Draft now after deleting a day's draft redoes it.
 * Drafts are never auto-published.
 *
 * The admin's Draft now button (#696) runs the same job straight away
 * (trigger=button): it ignores the switch, and one run at a time is enforced
 * across the timer and the button. Titles are "Day N — …" with the real
 * dev-day number from git (utils/aiDraftsCommits.js), never the model's.
 *
 * Log prefix: [ai-drafts]
 */

import cron from 'node-cron';
import { pool }                from './db/pool.js';
import { logger }              from './utils/logger.js';
import { generateAiBlogPost, composeDraftTitle, seriesSlug } from './utils/aiGenerate.js';
import { slugify, findUniqueSlug } from './utils/slugify.js';
import { GITHUB_REPO }         from './utils/constants.js';
import {
  readDraftSettings, recordDraftRun, envDefault, timeToCron, DRAFTS_TIMEZONE,
} from './utils/aiDraftsSettings.js';
import {
  collectDraftCommits, readDevDays, devDayForWindow, logDayNumber, SMALL_DAY_MAX_COMMITS,
} from './utils/aiDraftsCommits.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const FIRST_RUN_WINDOW_MS = DAY_MS;
const MAX_WINDOW_MS = 7 * DAY_MS;

// ── Activity context

/**
 * Collect git commits (origin/dev, else the local checkout — see
 * utils/aiDraftsCommits.js) and merged GitHub PRs between since and until.
 * Returns { text, commitCount, commitSource }, or null if there was no activity.
 * Failures are non-fatal: log a warning and carry on with what was found.
 */
async function buildActivityContext(since, until) {
  const sinceIso = since.toISOString();
  const untilIso = until.toISOString();

  // Commits from origin/dev (fetched), else the local checkout (#682)
  const { commits, source: commitSource } = await collectDraftCommits(since, until);

  let mergedPrs = [];
  try {
    const token   = process.env.GITHUB_TOKEN;
    const headers = { 'User-Agent': 'MyPortfolioSite-scheduler', Accept: 'application/vnd.github+json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const url  = `https://api.github.com/repos/${GITHUB_REPO}/pulls?state=closed&sort=updated&direction=desc&per_page=100`;
    const res  = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
    if (res.ok) {
      const prs = await res.json();
      mergedPrs = prs.filter((pr) => {
        const merged = pr.merged_at ? Date.parse(pr.merged_at) : NaN;
        return merged > since.getTime() && merged <= until.getTime();
      }).map((pr) => `#${pr.number}: ${pr.title}`);
    } else {
      logger.warn({ status: res.status }, '[ai-drafts] GitHub API non-OK — skipping PR context');
    }
  } catch (err) {
    logger.warn({ err: err.message }, '[ai-drafts] GitHub API call failed — skipping PR context');
  }

  const commitCount = commits ? commits.split('\n').length : 0;
  const prCount     = mergedPrs.length;
  logger.info({ commitSource, commitCount, prCount, since: sinceIso, until: untilIso },
    `[ai-drafts] activity collected — ${commitCount} commit(s) from ${commitSource}, ${prCount} merged PR(s)`);

  if (!commits && prCount === 0) return null;

  const parts = [`Activity from ${sinceIso} to ${untilIso}.`];
  if (commits)     parts.push(`Commits:\n${commits}`);
  if (prCount > 0) parts.push(`Merged PRs:\n${mergedPrs.join('\n')}`);
  return { text: parts.join('\n\n'), commitCount, commitSource };
}

// ── Internal helper ───────────────────────────────────────────────────────────

/**
 * Insert a new AI blog post draft (published_at = null) into the DB.
 * Used only by the scheduler — the route handles its own persistence
 * through the admin UI after the user reviews the generated draft.
 */
const ukDate = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: DRAFTS_TIMEZONE }).format(d); // YYYY-MM-DD

// The instant the UK day containing `d` began (00:00 GMT or 00:00 BST).
export function ukMidnight(d) {
  const utcMidnight = Date.parse(`${ukDate(d)}T00:00:00Z`);
  const ukHour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: DRAFTS_TIMEZONE, hour: '2-digit', hourCycle: 'h23' }).format(utcMidnight));
  return new Date(utcMidnight - ukHour * 60 * 60 * 1000);
}

async function saveDraft(title, body_markdown, postDate, slugBase) {
  const slug   = await findUniqueSlug(pool, slugBase || slugify(title || 'untitled-draft'));
  const result = await pool.query(
    `INSERT INTO posts (post_type, title, slug, body_markdown, post_date, published_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, title, slug`,
    ['ai-blog', (title || 'Untitled Draft').trim(), slug, body_markdown || '', postDate, null],
  );
  return result.rows[0];
}

// ── Scheduler

let draftsTask = null;   // the one registered job
let draftsTime = null;   // its HH:MM
let running = false;     // a run in progress (across reschedules)

/**
 * (Re)register the drafts job at time (HH:MM, UK). Stops and destroys the
 * old job first, so there is never more than one. Throws on a bad time and
 * leaves the current job alone.
 */
export function scheduleDraftsJob(time) {
  const expression = timeToCron(time);
  const previous = draftsTime;
  if (draftsTask) {
    draftsTask.stop();
    draftsTask.destroy?.();
  }
  draftsTask = cron.schedule(expression, () => runScheduledDraft({ trigger: 'schedule' }), {
    timezone: DRAFTS_TIMEZONE, name: 'ai-drafts', noOverlap: true,
  });
  draftsTime = time;
  const nextRunAt = draftsTask.getNextRun?.()?.toISOString?.() ?? null;
  if (previous) logger.info({ from: previous, to: time, nextRunAt }, '[ai-drafts] rescheduled');
  else logger.info({ time, timezone: DRAFTS_TIMEZONE, nextRunAt }, '[ai-drafts] job scheduled');
  return draftsTask;
}

/** { time, nextRunAt } of the registered job (nextRunAt: Date or null). */
export function getDraftsJob() {
  return { time: draftsTime, nextRunAt: draftsTask?.getNextRun?.() ?? null };
}

/**
 * Register the drafts job at boot from the saved settings (or the env
 * default). Never throws: if the DB can't be read, schedules the env time
 * and lets each run re-check.
 */
export async function startScheduler() {
  let time;
  try {
    const s = await readDraftSettings();
    time = s.time;
    logger.info({ source: s.source, enabled: s.enabled, time: s.time },
      `[ai-drafts] schedule loaded from ${s.source}${s.enabled ? '' : ' — switched off, runs will be skipped'}`);
  } catch (err) {
    const d = envDefault(process.env.AI_BLOG_SCHEDULE);
    time = d.time;
    logger.warn({ err: err.message, enabled: d.enabled, time },
      '[ai-drafts] could not read settings from db at boot — scheduling the env default; each run re-checks the db');
  }
  try {
    return scheduleDraftsJob(time);
  } catch (err) {
    logger.error({ err: err.message }, '[ai-drafts] could not register the job — nightly drafts will not run');
    return null;
  }
}

/** True while a run (timer or Draft now button) is in progress. */
export function isDraftRunning() {
  return running;
}

/**
 * The run itself. Returns { result } (also recorded for the admin pages).
 * trigger: 'schedule' (the timer) or 'button' (Draft now, #696). A button
 * run ignores the switch and the stale-time check. `running` is set before
 * the first await, so a caller that checked isDraftRunning() and then
 * called this can't race another run.
 */
export async function runScheduledDraft({ now = new Date(), trigger = 'schedule' } = {}) {
  if (running) {
    logger.warn({ trigger }, `[ai-drafts] run skipped — the previous run is still going (trigger=${trigger})`);
    return { result: 'overlap' };
  }
  running = true;
  try {
    return await runOnce(now, trigger);
  } finally {
    running = false;
  }
}

async function runOnce(now, trigger) {
  let settings;
  try {
    settings = await readDraftSettings();
  } catch (err) {
    logger.error({ err: err.message }, '[ai-drafts] run skipped — could not read settings from db');
    await recordDraftRun({ result: 'settings-unreadable', at: now, error: err.message });
    return { result: 'settings-unreadable' };
  }

  if (trigger === 'schedule' && draftsTime && settings.time !== draftsTime) {
    // Fired at a time that is no longer the saved one (e.g. saved while the
    // boot read failed): move to the saved time and let that run do the work
    logger.warn({ scheduled: draftsTime, saved: settings.time }, '[ai-drafts] run skipped — job was at an old time, rescheduling');
    scheduleDraftsJob(settings.time);
    return { result: 'rescheduled' };
  }

  if (!settings.enabled && trigger === 'button') {
    logger.info({ trigger }, '[ai-drafts] switched off, but Draft now runs anyway — the switch only controls the schedule');
  } else if (!settings.enabled) {
    logger.info({ source: settings.source }, '[ai-drafts] run skipped — switched off');
    await recordDraftRun({ result: 'off', at: now });
    return { result: 'off' };
  }

  // Posts are one per dev day, so a run always covers the whole UK day it runs
  // on (a deleted draft is redone by Draft now), plus anything older a missed
  // or failed run left uncovered (7-day cap).
  const floor = now.getTime() - MAX_WINDOW_MS;
  const sinceLastRun = settings.coveredUntil
    ? Math.max(settings.coveredUntil.getTime(), floor)
    : now.getTime() - FIRST_RUN_WINDOW_MS;
  const since = new Date(Math.min(sinceLastRun, ukMidnight(now).getTime()));
  logger.info({ trigger, since: since.toISOString(), until: now.toISOString(), source: settings.source },
    `[ai-drafts] run started — trigger=${trigger}`);

  try {
    const activity = await buildActivityContext(since, now);
    if (!activity) {
      logger.info('[ai-drafts] run finished — no git or PR activity, no draft');
      await recordDraftRun({ result: 'no-activity', at: now, coveredUntil: now });
      return { result: 'no-activity' };
    }
    // Real day number (#696): the latest dev day in the window, read from the
    // ref collectDraftCommits just fetched (no second fetch)
    const { text: context, commitCount, commitSource } = activity;
    const history = commitSource === 'none'
      ? { days: [], source: 'none' }
      : await readDevDays({ fetch: false });
    const { date: postDate, dayNumber } = devDayForWindow(history.days, since, now);
    logDayNumber({ date: postDate, dayNumber, source: history.source, caller: 'scheduler', devDays: history.days.length });
    const smallDay = commitCount > 0 && commitCount <= SMALL_DAY_MAX_COMMITS;
    if (smallDay) logger.info({ commitCount }, '[ai-drafts] small day — asking for a short post');

    let { title, body_markdown } = await generateAiBlogPost(context, 'scheduler', { dayNumber, smallDay });
    if (!title) {
      // Model didn't return a TITLE: line — derive from first commit subject.
      const firstCommit = context.match(/^[a-f0-9]+ (.+)$/m);
      const subject     = firstCommit
        ? firstCommit[1].replace(/^(feat|fix|refactor|chore|docs|test|style)(\([^)]+\))?:\s*/i, '')
        : null;
      title = subject
        ? (dayNumber ? subject.slice(0, 60) : `Dev Session — ${subject.slice(0, 60)}`)
        : (dayNumber ? '' : `Dev Session — ${ukDate(now)}`);
      logger.info({ title }, '[ai-drafts] model did not return a title — derived fallback from commit context');
    }
    title = composeDraftTitle(title, dayNumber);
    const draft = await saveDraft(title, body_markdown, postDate, dayNumber ? seriesSlug(dayNumber, postDate) : null);
    logger.info({ trigger, draftId: draft.id, slug: draft.slug, dayNumber }, '[ai-drafts] run finished — draft saved, review and publish via admin panel');
    await recordDraftRun({ result: 'saved', at: now, draftId: draft.id, coveredUntil: now });
    return { result: 'saved', draftId: draft.id };
  } catch (err) {
    logger.error({ trigger, err: err.message }, '[ai-drafts] run failed — draft was not saved');
    await recordDraftRun({ result: 'failed', at: now, error: err.message });
    return { result: 'failed' };
  }
}

// ── Workspace routines (#552): their own daily job, registered at boot by server.js
export { startRoutinesJob } from './utils/routinesJob.js';

// ── Push reminders (#549 part 3): the once-a-minute tick, registered at boot by server.js
export { startRemindersJob } from './utils/remindersJob.js';
