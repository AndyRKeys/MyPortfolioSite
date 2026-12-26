/**
 * One-off fill-and-renumber of the AI dev blog series (#697).
 *
 * The series uses slugs `ai-dev-day-<N>-<YYYY-MM-DD>`. A dev day is any UK
 * date with a commit on dev (#696, utils/aiDraftsCommits.js), so:
 *   - a dev day between the first and last series post with no series post
 *     gets a short "small day" draft (an insert);
 *   - a series post whose N is not the real number for its date gets the
 *     right N in its slug and in its title's leading "Day N" (a rename).
 *
 * Only rows whose slug matches the series pattern are ever read for a change.
 * Published rows are never changed: if any row a rename would touch is
 * published, the plan is blocked and nothing is written. Running it again
 * after it has been applied plans nothing.
 *
 * Used by scripts/ai-blog-dev-days.js. Log prefix: [ai-blog-dev-days]
 */

export const SERIES_SLUG_RE = /^ai-dev-day-(\d+)-(\d{4}-\d{2}-\d{2})$/;
const TITLE_DAY_RE = /^(\s*Day\s+)\d+/i;

/** title with its leading "Day <n>" set to dayNumber; null if it has none. */
export function renumberTitle(title, dayNumber) {
  return TITLE_DAY_RE.test(title) ? title.replace(TITLE_DAY_RE, `$1${dayNumber}`) : null;
}

const seriesSlug = (n, date) => `ai-dev-day-${n}-${date}`;

/**
 * Work out what would change. db: a pool or a client (inside a transaction,
 * lock = true takes row locks). history: readDevDays() output.
 * Returns { renames, inserts, blocked, conflicts, skipped, range }.
 */
export async function planDevDaysFix(db, history, { lock = false } = {}) {
  const { rows } = await db.query(
    `SELECT id, title, slug, post_date, published_at
       FROM posts
      WHERE post_type = 'ai-blog' AND slug ~ '^ai-dev-day-[0-9]+-[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      ORDER BY slug${lock ? ' FOR UPDATE' : ''}`,
  );
  const days = history.days;
  const series = rows.map((r) => {
    const [, n, date] = SERIES_SLUG_RE.exec(r.slug);
    return { ...r, n: Number(n), date };
  }).sort((a, b) => a.date.localeCompare(b.date) || a.n - b.n);

  const plan = { renames: [], inserts: [], blocked: [], conflicts: [], skipped: [], range: null };
  if (!series.length) return plan;
  const first = series[0].date;
  const last = series.at(-1).date;
  plan.range = { first, last };

  // Two series rows for one date would both want the same slug
  const byDate = new Map();
  for (const r of series) byDate.set(r.date, [...(byDate.get(r.date) || []), r]);
  for (const [date, list] of byDate) {
    if (list.length > 1) plan.conflicts.push({ date, reason: 'more than one series post for this date', slugs: list.map((r) => r.slug) });
  }

  for (const r of series) {
    const i = days.indexOf(r.date);
    if (i === -1) {
      plan.skipped.push({ id: r.id, slug: r.slug, reason: 'no commit on dev that day — not a dev day, left alone' });
      continue;
    }
    const n = i + 1;
    if (n === r.n) continue;
    const newTitle = renumberTitle(r.title, n);
    const change = {
      id: r.id, date: r.date, from: r.n, to: n, published: !!r.published_at,
      oldSlug: r.slug, newSlug: seriesSlug(n, r.date),
      oldTitle: r.title, newTitle: newTitle ?? r.title, titleKept: newTitle === null,
    };
    plan.renames.push(change);
    if (change.published) plan.blocked.push(change);
  }

  // Dev days inside the series' range with no series post
  for (let i = 0; i < days.length; i++) {
    const date = days[i];
    if (date < first || date > last || byDate.has(date)) continue;
    plan.inserts.push({
      date, dayNumber: i + 1, slug: seriesSlug(i + 1, date),
      commits: history.commitsByDay?.get(date) ?? [],
    });
  }

  // A new slug already held by a row the plan does not rename away
  const renamedAway = new Set(plan.renames.map((c) => c.oldSlug));
  const wanted = [...plan.renames.map((c) => c.newSlug), ...plan.inserts.map((x) => x.slug)];
  if (wanted.length) {
    const taken = await db.query('SELECT slug FROM posts WHERE slug = ANY($1)', [wanted]);
    for (const { slug } of taken.rows) {
      if (!renamedAway.has(slug)) plan.conflicts.push({ slug, reason: 'slug already used by another post' });
    }
  }
  return plan;
}

/** Comparable summary of a plan, to check it did not change under the lock. */
export const planKey = (plan) => JSON.stringify({
  r: plan.renames.map((c) => [c.id, c.newSlug, c.newTitle]),
  i: plan.inserts.map((x) => x.slug),
});

/**
 * Write a plan with client, which the caller has in a transaction.
 * drafts: Map date → { title, body_markdown } for every insert.
 * Renames go via a temporary slug first so that no two rows ever hold the
 * same slug mid-way, whatever the order.
 */
export async function applyDevDaysFix(client, plan, drafts) {
  for (const c of plan.renames) {
    await client.query(
      `UPDATE posts SET slug = $1, updated_at = NOW() WHERE id = $2 AND post_type = 'ai-blog' AND published_at IS NULL`,
      [`${c.oldSlug}-renumbering-${c.id}`, c.id],
    );
  }
  for (const c of plan.renames) {
    const res = await client.query(
      `UPDATE posts SET slug = $1, title = $2, updated_at = NOW()
        WHERE id = $3 AND post_type = 'ai-blog' AND published_at IS NULL`,
      [c.newSlug, c.newTitle, c.id],
    );
    if (res.rowCount !== 1) throw new Error(`rename of ${c.oldSlug} matched ${res.rowCount} rows — rolled back`);
  }
  for (const x of plan.inserts) {
    const d = drafts.get(x.date);
    if (!d) throw new Error(`no draft generated for ${x.date} — rolled back`);
    await client.query(
      `INSERT INTO posts (post_type, title, slug, body_markdown, post_date, published_at)
       VALUES ('ai-blog', $1, $2, $3, $4, NULL)`,
      [d.title, x.slug, d.body_markdown || '', x.date],
    );
  }
}
