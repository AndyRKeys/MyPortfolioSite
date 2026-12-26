/**
 * Fill-and-renumber plan for the AI dev blog series on real PostgreSQL (#697).
 *
 * The dev days are given as data (the shape readDevDays returns); the posts
 * are real rows. Checks: gap dates found, renumbering of title and slug,
 * published rows block the run, non-series slugs untouched, one
 * transaction, and an idempotent second run.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { readFile } from 'fs/promises';
import { pool } from '../../db/pool.js';
import { planDevDaysFix, applyDevDaysFix, renumberTitle } from '../../utils/aiBlogDevDays.js';

// Dev days: 05-02, 05-03, 05-26 (missing from the series), 05-27, 07-02 (missing), 07-03
const DAYS = ['2026-05-02', '2026-05-03', '2026-05-26', '2026-05-27', '2026-07-02', '2026-07-03', '2026-12-26'];
const history = {
  source: 'origin/dev',
  days: DAYS,
  commitsByDay: new Map([['2026-05-26', ['aaa1111 fix: one small thing']], ['2026-07-02', ['bbb2222 docs: a note', 'ccc3333 fix: typo']]]),
};

async function addPost(slug, title, date, published = false) {
  const { rows } = await pool.query(
    `INSERT INTO posts (post_type, title, slug, body_markdown, post_date, published_at)
     VALUES ('ai-blog', $1, $2, 'body', $3, $4) RETURNING id`,
    [title, slug, date, published ? new Date() : null],
  );
  return rows[0].id;
}

const posts = async () => (await pool.query(
  `SELECT title, slug, post_date::text AS date, published_at IS NOT NULL AS published
     FROM posts WHERE post_type = 'ai-blog' ORDER BY slug`)).rows;

async function applyAll(plan) {
  const drafts = new Map(plan.inserts.map((x) => [x.date, { title: `Day ${x.dayNumber} — Small day`, body_markdown: 'small' }]));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await applyDevDaysFix(client, plan, drafts);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

beforeEach(async () => {
  await pool.query(await readFile(new URL('../../db/schema.sql', import.meta.url), 'utf8'));
  await pool.query('TRUNCATE posts CASCADE');
  // The series as seeded: numbered without 05-26 and 07-02
  await addPost('ai-dev-day-1-2026-05-02', 'Day 1 — Starting out', '2026-05-02', true);
  await addPost('ai-dev-day-2-2026-05-03', 'Day 2 — Second go', '2026-05-03', true);
  await addPost('ai-dev-day-3-2026-05-27', 'Day 3 — After the gap', '2026-05-27');
  await addPost('ai-dev-day-4-2026-07-03', 'Day 4 — Later', '2026-07-03');
  // Not the series: never touched
  await addPost('day-24-wrapping-up-holiday-release', 'Day 24 — Wrapping up holiday release', '2026-12-25');
  await addPost('pairing-with-claude', 'Pairing with Claude', '2026-06-01');
});
afterAll(() => pool.end());

describe('planDevDaysFix', () => {
  it('finds the gap dates inside the series range, numbered from the dev days', async () => {
    const plan = await planDevDaysFix(pool, history);
    expect(plan.range).toEqual({ first: '2026-05-02', last: '2026-07-03' });
    expect(plan.inserts.map((x) => [x.date, x.dayNumber, x.slug, x.commits.length])).toEqual([
      ['2026-05-26', 3, 'ai-dev-day-3-2026-05-26', 1],
      ['2026-07-02', 5, 'ai-dev-day-5-2026-07-02', 2],
    ]);
    // 12-26 is after the last series post: the nightly job's, not this script's
    expect(plan.inserts.some((x) => x.date === '2026-12-26')).toBe(false);
  });

  it('renumbers title and slug of series rows after the gaps, leaves correct ones alone', async () => {
    const plan = await planDevDaysFix(pool, history);
    expect(plan.renames.map((c) => [c.oldSlug, c.newSlug, c.oldTitle, c.newTitle])).toEqual([
      ['ai-dev-day-3-2026-05-27', 'ai-dev-day-4-2026-05-27', 'Day 3 — After the gap', 'Day 4 — After the gap'],
      ['ai-dev-day-4-2026-07-03', 'ai-dev-day-6-2026-07-03', 'Day 4 — Later', 'Day 6 — Later'],
    ]);
    expect(plan.blocked).toEqual([]);
    expect(plan.conflicts).toEqual([]);
  });

  it('applies in one transaction; non-series rows untouched; a second run plans nothing', async () => {
    await applyAll(await planDevDaysFix(pool, history));
    expect(await posts()).toEqual([
      { title: 'Day 1 — Starting out', slug: 'ai-dev-day-1-2026-05-02', date: '2026-05-02', published: true },
      { title: 'Day 2 — Second go', slug: 'ai-dev-day-2-2026-05-03', date: '2026-05-03', published: true },
      { title: 'Day 3 — Small day', slug: 'ai-dev-day-3-2026-05-26', date: '2026-05-26', published: false },
      { title: 'Day 4 — After the gap', slug: 'ai-dev-day-4-2026-05-27', date: '2026-05-27', published: false },
      { title: 'Day 5 — Small day', slug: 'ai-dev-day-5-2026-07-02', date: '2026-07-02', published: false },
      { title: 'Day 6 — Later', slug: 'ai-dev-day-6-2026-07-03', date: '2026-07-03', published: false },
      { title: 'Day 24 — Wrapping up holiday release', slug: 'day-24-wrapping-up-holiday-release', date: '2026-12-25', published: false },
      { title: 'Pairing with Claude', slug: 'pairing-with-claude', date: '2026-06-01', published: false },
    ]);
    const again = await planDevDaysFix(pool, history);
    expect(again.inserts).toEqual([]);
    expect(again.renames).toEqual([]);
  });

  it('a published row that would change blocks the plan and lists it', async () => {
    await pool.query(`UPDATE posts SET published_at = NOW() WHERE slug = 'ai-dev-day-3-2026-05-27'`);
    const plan = await planDevDaysFix(pool, history);
    expect(plan.blocked.map((c) => c.oldSlug)).toEqual(['ai-dev-day-3-2026-05-27']);
  });

  it('applying refuses to rename a published row even if asked (rolls back, nothing changed)', async () => {
    const plan = await planDevDaysFix(pool, history);
    await pool.query(`UPDATE posts SET published_at = NOW() WHERE slug = 'ai-dev-day-4-2026-07-03'`);
    const before = await posts();
    await expect(applyAll(plan)).rejects.toThrow(/matched 0 rows/);
    expect(await posts()).toEqual(before);
  });

  it('two series rows for one date, or a wanted slug already taken, are conflicts', async () => {
    await addPost('ai-dev-day-9-2026-05-27', 'Day 9 — Duplicate', '2026-05-27');
    const plan = await planDevDaysFix(pool, history);
    expect(plan.conflicts).toEqual(expect.arrayContaining([
      expect.objectContaining({ date: '2026-05-27', reason: expect.stringContaining('more than one') }),
    ]));
  });

  it('a series row on a day with no commit is skipped and listed, not renumbered', async () => {
    await addPost('ai-dev-day-5-2026-06-15', 'Day 5 — No commits', '2026-06-15');
    const plan = await planDevDaysFix(pool, history);
    expect(plan.skipped.map((s) => s.slug)).toEqual(['ai-dev-day-5-2026-06-15']);
    expect(plan.renames.some((c) => c.oldSlug === 'ai-dev-day-5-2026-06-15')).toBe(false);
  });
});

describe('renumberTitle', () => {
  it('changes only a leading "Day N"', () => {
    expect(renumberTitle('Day 17 — Something', 18)).toBe('Day 18 — Something');
    expect(renumberTitle('Pairing with Claude', 3)).toBeNull();
    expect(renumberTitle('Notes on Day 4', 5)).toBeNull();
  });
});
