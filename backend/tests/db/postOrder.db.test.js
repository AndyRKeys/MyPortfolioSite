/**
 * Post list order on real PostgreSQL (#679).
 *
 * Posts inserted in one transaction share created_at (now() is fixed per
 * transaction), as the 35 regenerated AI dev blog posts did. The lists must
 * still come out in post date order, the same way on every load.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { readFile } from 'fs/promises';
import { api, pool } from './helpers.js';

const titles = (res) => res.body.map((p) => p.title);

// Insert in a scrambled order, in ONE transaction, so every row shares created_at
async function seed(postType, rows) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const [title, postDate, published] of rows) {
      await client.query(
        `INSERT INTO posts (post_type, title, slug, body_markdown, post_date, published_at)
         VALUES ($1, $2, $3, 'body', $4, $5)`,
        [postType, title, `${postType}-${title.toLowerCase().replace(/\W+/g, '-')}`, postDate, published ? new Date() : null],
      );
    }
    await client.query('COMMIT');
  } finally {
    client.release();
  }
}

const SCRAMBLED = [
  ['Day 2', '2026-05-03', true],
  ['Day 35', '2026-12-25', false],
  ['Day 1', '2026-05-02', true],
  ['Day 17', '2026-05-27', false],
  ['Day 34', '2026-12-24', true],
];
const NEWEST_FIRST = ['Day 35', 'Day 34', 'Day 17', 'Day 2', 'Day 1'];

beforeEach(async () => {
  await pool.query(await readFile(new URL('../../db/schema.sql', import.meta.url), 'utf8'));
  await pool.query('TRUNCATE posts CASCADE');
});
afterAll(() => pool.end());

describe.each([
  ['ai-blog', '/ai-blog'],
  ['blog', '/posts'],
])('%s lists', (postType, base) => {
  beforeEach(() => seed(postType, SCRAMBLED));

  it('rows really do share created_at (the case that broke)', async () => {
    const { rows } = await pool.query('SELECT count(DISTINCT created_at)::int AS n FROM posts');
    expect(rows[0].n).toBe(1);
  });

  it('the admin list (drafts too) is in post date order, newest first', async () => {
    expect(titles(await api('get', `${base}/all`).expect(200))).toEqual(NEWEST_FIRST);
  });

  it('the public list is in post date order, newest first', async () => {
    expect(titles(await api('get', base).expect(200))).toEqual(['Day 34', 'Day 2', 'Day 1']);
  });

  it('two posts on the same date keep the same order on every load', async () => {
    await seed(postType, [['Same A', '2026-06-01', true], ['Same B', '2026-06-01', true]]);
    const first = titles(await api('get', `${base}/all`).expect(200));
    for (let i = 0; i < 5; i++) {
      expect(titles(await api('get', `${base}/all`).expect(200))).toEqual(first);
    }
  });

  it('a post with no date falls back to its published or created date', async () => {
    await pool.query('TRUNCATE posts CASCADE');
    await seed(postType, [['Dated old', '2020-01-01', false]]);
    await pool.query(
      `INSERT INTO posts (post_type, title, slug, body_markdown, post_date) VALUES ($1, 'Undated', $2, 'body', NULL)`,
      [postType, `${postType}-undated`],
    );
    expect(titles(await api('get', `${base}/all`).expect(200))).toEqual(['Undated', 'Dated old']);
  });
});
