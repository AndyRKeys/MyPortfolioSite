/**
 * Fill the missing dev days and renumber the AI dev blog series (#697).
 *
 * A dev day is any UK date with a commit on dev (#696). The regenerated
 * series skipped some of them, so later posts are numbered too low. This:
 *   - writes a short unpublished "small day" draft for each dev day between
 *     the first and last series post that has none, from that day's commits
 *     (the normal AI path: Ollama first, then Anthropic);
 *   - renumbers series posts (slug ai-dev-day-<N>-<YYYY-MM-DD>) whose N is
 *     wrong: the slug and the title's leading "Day N".
 * Other AI blog posts are never touched. Published posts are never changed:
 * if a rename would touch one, nothing is written and it exits 1.
 *
 * Usage (inside the backend container; see docs/RUNBOOK.md):
 *   node scripts/ai-blog-dev-days.js            # dry run: print the plan, change nothing
 *   node scripts/ai-blog-dev-days.js --apply    # generate the drafts, then write all in one transaction
 *
 * Day numbers come from origin/dev (fetched first); it refuses to run on
 * the local checkout's log, which on prod is main. Safe to run again: a
 * second run plans nothing.
 *
 * Exit codes: 0 done (or nothing to do), 1 blocked or failed, 2 bad usage
 * or git unreadable.
 */

process.env.LOG_LEVEL = process.env.AI_BLOG_DEV_DAYS_LOG_LEVEL || 'warn';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const unknown = args.filter((a) => a !== '--apply');
if (unknown.length) {
  console.log(`[ai-blog-dev-days] unknown argument(s): ${unknown.join(' ')} — use no arguments (dry run) or --apply`);
  process.exit(2);
}

const { pool } = await import('../db/pool.js');
const { readDevDays } = await import('../utils/aiDraftsCommits.js');
const { generateAiBlogPost, composeDraftTitle } = await import('../utils/aiGenerate.js');
const { planDevDaysFix, applyDevDaysFix, planKey } = await import('../utils/aiBlogDevDays.js');

const say = (line) => console.log(`[ai-blog-dev-days] ${line}`);

function printPlan(plan, history) {
  say(`dev days on ${history.source}: ${history.days.length} (first ${history.days[0] ?? '—'}, last ${history.days.at(-1) ?? '—'})`);
  if (!plan.range) { say('no series posts (slug ai-dev-day-<N>-<YYYY-MM-DD>) found'); return; }
  say(`series posts span ${plan.range.first} … ${plan.range.last}`);
  for (const x of plan.inserts) {
    say(`  INSERT Day ${x.dayNumber} ${x.date} slug=${x.slug} — ${x.commits.length} commit(s): ${x.commits.slice(0, 3).join(' | ')}`);
  }
  for (const c of plan.renames) {
    say(`  RENAME Day ${c.from} → Day ${c.to} ${c.date}${c.published ? ' [PUBLISHED]' : ''}`);
    say(`         slug  ${c.oldSlug} → ${c.newSlug}`);
    say(`         title ${c.oldTitle} → ${c.newTitle}${c.titleKept ? ' (no leading "Day N" — title kept)' : ''}`);
  }
  for (const s of plan.skipped) say(`  SKIP   ${s.slug} — ${s.reason}`);
  for (const c of plan.conflicts) say(`  CONFLICT ${c.slug ?? c.date} — ${c.reason}${c.slugs ? `: ${c.slugs.join(', ')}` : ''}`);
  say(`plan — inserts=${plan.inserts.length} renames=${plan.renames.length} skipped=${plan.skipped.length} blocked=${plan.blocked.length} conflicts=${plan.conflicts.length}`);
}

async function main() {
  const history = await readDevDays();
  if (history.source !== 'origin/dev') {
    say(`refusing: could not read origin/dev (source=${history.source}) — day numbers would be wrong. Check the [ai-drafts] warning above and the repo's network access.`);
    return 2;
  }
  const plan = await planDevDaysFix(pool, history);
  printPlan(plan, history);

  if (plan.blocked.length) {
    say(`refusing: ${plan.blocked.length} published post(s) would change — nothing written. Unpublish them first or fix by hand:`);
    for (const c of plan.blocked) say(`  ${c.oldSlug} (id ${c.id}) "${c.oldTitle}"`);
    return 1;
  }
  if (plan.conflicts.length) {
    say('refusing: slug conflicts (listed above) — nothing written');
    return 1;
  }
  if (!plan.inserts.length && !plan.renames.length) {
    say('nothing to do — the series already matches the dev days');
    return 0;
  }
  if (!apply) {
    say('dry run — nothing changed. Re-run with --apply to write.');
    return 0;
  }

  // Generate every draft before touching the DB: one failure writes nothing
  const drafts = new Map();
  for (const x of plan.inserts) {
    const context = `Activity on ${x.date} (UK).\n\nCommits:\n${x.commits.join('\n')}`;
    say(`generating small-day draft Day ${x.dayNumber} (${x.date}, ${x.commits.length} commit(s))…`);
    const { title, body_markdown } = await generateAiBlogPost(context, 'dev-days-script', { dayNumber: x.dayNumber, smallDay: true });
    drafts.set(x.date, { title: composeDraftTitle(title || 'A small day', x.dayNumber), body_markdown });
    say(`  → "${drafts.get(x.date).title}"`);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const again = await planDevDaysFix(client, history, { lock: true });
    if (planKey(again) !== planKey(plan) || again.blocked.length || again.conflicts.length) {
      await client.query('ROLLBACK');
      say('refusing: the posts changed while the drafts were generated — nothing written. Run it again.');
      return 1;
    }
    await applyDevDaysFix(client, plan, drafts);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  say(`applied — inserted=${plan.inserts.length} renamed=${plan.renames.length} (all unpublished drafts; review them in the admin AI Dev Blog page)`);
  return 0;
}

let code = 1;
try {
  code = await main();
} catch (err) {
  say(`failed — nothing written: ${err.message}`);
  code = 1;
} finally {
  await pool.end().catch(() => {});
}
process.exit(code);
