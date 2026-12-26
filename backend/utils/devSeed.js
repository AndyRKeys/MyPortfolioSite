/**
 * Dev sample data (#616): add, count and remove the sample posts, travel
 * memories, Workspace tasks, notes, snippets, bookmarks and routines listed in
 * scripts/seed-data.js.
 *
 * Used by the dev-only routes in routes/dev-seed.js (the Deploy page) and by
 * scripts/seed-dev.js (seed-dev-data.sh, Seed-DevData.ps1, deploy.sh --seed),
 * so every way of seeding adds the same items the same way.
 *
 * Adding validates each sample with the admin API's create schema and saves
 * it with the route's own insert function, plus { isSample: true }. That
 * option is the only way is_sample is ever set: no request schema has the
 * field. A sample whose title is already there is skipped (#614), flagged or
 * not, so adding twice adds nothing.
 *
 * Removing deletes only rows WHERE is_sample, so the owner's own items stay,
 * even one with a sample's title. Sample tags go once nothing else uses them.
 *
 * Older copies: items seeded before #616 have no flag. listOlderCopies() finds
 * unflagged items whose title is on the sample list; removeOlderCopies()
 * deletes only the ids it is given that still match that rule, so nothing the
 * owner wasn't shown can go.
 *
 * Add and remove take a PostgreSQL advisory lock, so two clicks (or a click
 * during a deploy's --seed) can't run at once and add an item twice.
 */
import { pool } from '../db/pool.js';
import { withTransaction } from '../db/transaction.js';
import {
  CreatePostSchema, CreateTravelSchema, CreateTaskSchema, CreateNoteSchema,
  CreateSnippetSchema, CreateBookmarkSchema, CreateRoutineSchema,
} from '../middleware/validate.js';
import { insertPost } from '../routes/posts.js';
import { insertTravel } from '../routes/travel.js';
import { insertTask, getTask, findDueTasks } from '../routes/workspace/tasks.js';
import { insertNote, getNote } from '../routes/workspace/notes.js';
import { insertSnippet, getSnippet } from '../routes/workspace/snippets.js';
import { insertBookmark, getBookmark } from '../routes/workspace/bookmarks.js';
import { insertRoutine, getRoutine } from '../routes/workspace/routines.js';
import {
  BLOG_POSTS, TRAVEL_MEMORIES, WORKSPACE_TASKS, WORKSPACE_NOTES, WORKSPACE_SNIPPETS, WORKSPACE_BOOKMARKS,
  WORKSPACE_ROUTINES,
} from '../scripts/seed-data.js';
import { ukDate } from './ukDate.js';

// Any fixed number: the advisory lock key for add/remove (#616)
const SEED_LOCK_KEY = 616_0616;

// The UK date `days` from today, as YYYY-MM-DD
function day(days) {
  return ukDate(new Date(Date.now() + days * 24 * 60 * 60 * 1000));
}

// One entry per kind of sample item. `titles` reads how many rows of this
// kind have each of the given titles; `save` adds one validated item.
export const SAMPLE_KINDS = {
  blog: {
    label: 'Blog',
    items: BLOG_POSTS,
    schema: CreatePostSchema,
    titlesSql: `SELECT title, count(*)::int AS n FROM posts WHERE post_type = 'blog' AND title = ANY($1) GROUP BY title`,
    toBody: ({ title, body_markdown, post_date, publish }) => ({ title, body_markdown, post_date, publish }),
    save: (body) => insertPost('blog', body.title, body.body_markdown, body.post_date || null,
      body.publish ? new Date() : null, { isSample: true }),
  },
  travel: {
    label: 'Travel',
    items: TRAVEL_MEMORIES,
    schema: CreateTravelSchema,
    titlesSql: `SELECT title, count(*)::int AS n FROM posts WHERE post_type = 'travel' AND title = ANY($1) GROUP BY title`,
    toBody: ({ title, location, notes, lat, lng, post_date, publish }) => ({ title, location, notes, lat, lng, post_date, publish }),
    save: (body) => withTransaction((client) => insertTravel(client, body, { isSample: true })),
  },
  task: {
    label: 'Task',
    items: WORKSPACE_TASKS,
    schema: CreateTaskSchema,
    titlesSql: 'SELECT title, count(*)::int AS n FROM workspace_tasks WHERE title = ANY($1) GROUP BY title',
    toBody: ({ title, details, priority, tags, due }) => ({
      title, details, priority, tags, due_date: due === undefined ? null : day(due),
    }),
    save: (body, sample) => withTransaction((client) => insertTask(client, body, { isSample: true, done: Boolean(sample.done) })),
  },
  note: {
    label: 'Note',
    items: WORKSPACE_NOTES,
    schema: CreateNoteSchema,
    titlesSql: 'SELECT title, count(*)::int AS n FROM workspace_notes WHERE title = ANY($1) GROUP BY title',
    toBody: ({ title, body_md, tags, pinned }) => ({ title, body_md, tags, pinned }),
    save: (body) => withTransaction((client) => insertNote(client, body, { isSample: true })),
  },
  snippet: {
    label: 'Snippet',
    items: WORKSPACE_SNIPPETS,
    schema: CreateSnippetSchema,
    titlesSql: 'SELECT title, count(*)::int AS n FROM workspace_snippets WHERE title = ANY($1) GROUP BY title',
    toBody: ({ title, body, language, description, tags }) => ({ title, body, language, description, tags }),
    save: (body) => withTransaction((client) => insertSnippet(client, body, { isSample: true })),
  },
  bookmark: {
    label: 'Bookmark',
    items: WORKSPACE_BOOKMARKS,
    schema: CreateBookmarkSchema,
    titlesSql: 'SELECT title, count(*)::int AS n FROM workspace_bookmarks WHERE title = ANY($1) GROUP BY title',
    toBody: ({ title, url, description, tags }) => ({ title, url, description, tags }),
    save: (body) => withTransaction((client) => insertBookmark(client, body, { isSample: true })),
  },
  // A sample routine's tasks (made later by the daily job) are flagged too,
  // so Remove takes them with it
  routine: {
    label: 'Routine',
    items: WORKSPACE_ROUTINES,
    schema: CreateRoutineSchema,
    titlesSql: 'SELECT title, count(*)::int AS n FROM workspace_routines WHERE title = ANY($1) GROUP BY title',
    toBody: ({ title, details, interval_unit, interval_count, due, lead_days, active, tags }) => ({
      title, details, interval_unit, interval_count, next_due: day(due), lead_days, active, tags,
    }),
    save: (body) => withTransaction((client) => insertRoutine(client, body, { isSample: true })),
  },
};

// Workspace kinds: each must be there exactly once after adding, with its tags
const WORKSPACE_TYPES = new Set(['task', 'note', 'snippet', 'bookmark', 'routine']);
const GET_ITEM = { note: getNote, snippet: getSnippet, bookmark: getBookmark, routine: getRoutine };

export const SAMPLE_TYPES = Object.keys(SAMPLE_KINDS);

const titlesOf = (kind) => kind.items.map((i) => i.title);

async function titleCounts(kind, db = pool) {
  const { rows } = await db.query(kind.titlesSql, [titlesOf(kind)]);
  return new Map(rows.map((r) => [r.title, r.n]));
}

// Thrown when another add/remove holds the lock; routes answer 409
export class SeedBusyError extends Error {
  constructor() {
    super('Sample data is already being added or removed — try again in a moment');
    this.status = 409;
  }
}

async function withSeedLock(fn) {
  const client = await pool.connect();
  try {
    const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [SEED_LOCK_KEY]);
    if (!rows[0]?.locked) throw new SeedBusyError();
    try {
      return await fn();
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [SEED_LOCK_KEY]).catch(() => {});
    }
  } finally {
    client.release();
  }
}

const sortedNames = (names) => names.map((n) => n.toLowerCase()).sort().join(',');
const groupOf = (task) => (task.done ? 'done' : task.due_state);

// Read-back after adding: each task, note, snippet and bookmark once; the ones
// added now in the right group / pinned state / tags (#548, #550, #551, #552). Posts and memories only need
// to be there: dev may still hold older copies (see listOlderCopies), which
// are reported, not failed, so a deploy's --seed isn't red because of them.
async function checkAfterAdd(addedNow) {
  const problems = [];
  const warnings = [];
  for (const [type, kind] of Object.entries(SAMPLE_KINDS)) {
    const counts = await titleCounts(kind);
    for (const sample of kind.items) {
      const n = counts.get(sample.title) || 0;
      if (n === 0) problems.push(`${kind.label} "${sample.title}" is missing`);
      else if (n > 1 && WORKSPACE_TYPES.has(type)) problems.push(`${kind.label} "${sample.title}" is there ${n} times, expected once`);
      else if (n > 1) warnings.push(`${kind.label} "${sample.title}" is there ${n} times`);
    }
  }
  for (const { type, id, sample } of addedNow) {
    if (type === 'task') {
      const task = await getTask(id);
      if (task && groupOf(task) !== sample.group) problems.push(`Task "${sample.title}" shows as ${groupOf(task)}, expected ${sample.group}`);
    } else if (GET_ITEM[type]) {
      const item = await GET_ITEM[type](id);
      const { label } = SAMPLE_KINDS[type];
      const pinned = Boolean(sample.pinned);
      if (type === 'note' && item && item.pinned !== pinned) problems.push(`Note "${sample.title}" is ${item.pinned ? 'pinned' : 'not pinned'}, expected ${pinned ? 'pinned' : 'not pinned'}`);
      else if (item && sortedNames(item.tags.map((t) => t.name)) !== sortedNames(sample.tags || [])) {
        problems.push(`${label} "${sample.title}" has tags [${item.tags.map((t) => t.name).join(', ')}], expected [${(sample.tags || []).join(', ')}]`);
      }
    }
  }
  return { problems, warnings };
}

/**
 * Adds every sample item that isn't there yet.
 * Returns { added, skipped, failed, wrong, check, due_now, by_type, items, problems, warnings }
 *   items: [{ type, title, status: 'added' | 'skipped' | 'failed', error? }]
 *   check: 'ok' unless something couldn't be added or isn't where it should be
 */
export async function addSampleData() {
  return withSeedLock(async () => {
    const result = { added: 0, skipped: 0, failed: 0, by_type: {}, items: [] };
    const addedNow = [];
    for (const [type, kind] of Object.entries(SAMPLE_KINDS)) {
      const tally = { added: 0, skipped: 0, failed: 0 };
      const before = await titleCounts(kind);
      for (const sample of kind.items) {
        if (before.has(sample.title)) {
          tally.skipped++;
          result.items.push({ type, title: sample.title, status: 'skipped' });
          continue;
        }
        try {
          const body = kind.schema.parse(kind.toBody(sample));
          const saved = await kind.save(body, sample);
          const id = typeof saved === 'object' ? saved.id : saved;
          addedNow.push({ type, id, sample });
          tally.added++;
          result.items.push({ type, title: sample.title, status: 'added' });
        } catch (err) {
          tally.failed++;
          result.items.push({ type, title: sample.title, status: 'failed', error: err.message });
        }
      }
      result.by_type[type] = tally;
      result.added   += tally.added;
      result.skipped += tally.skipped;
      result.failed  += tally.failed;
    }
    const { problems, warnings } = await checkAfterAdd(addedNow);
    result.problems = [
      ...result.items.filter((i) => i.status === 'failed').map((i) => `${SAMPLE_KINDS[i.type].label} "${i.title}" couldn't be added — ${i.error}`),
      ...problems,
    ];
    result.warnings = warnings;
    result.wrong    = problems.length;
    result.check    = result.failed || problems.length ? 'failed' : 'ok';
    result.due_now  = (await findDueTasks(ukDate())).length;
    return result;
  });
}

// Sample tags that would be left unused once the sample items are gone
const REMOVABLE_TAGS = `
  FROM workspace_tags g
  WHERE g.is_sample AND NOT EXISTS (
    SELECT 1 FROM workspace_item_tags l
    WHERE l.tag_id = g.id AND NOT (
      (l.item_type = 'task' AND l.item_id IN (SELECT id FROM workspace_tasks WHERE is_sample)) OR
      (l.item_type = 'note' AND l.item_id IN (SELECT id FROM workspace_notes WHERE is_sample)) OR
      (l.item_type = 'snippet' AND l.item_id IN (SELECT id FROM workspace_snippets WHERE is_sample)) OR
      (l.item_type = 'bookmark' AND l.item_id IN (SELECT id FROM workspace_bookmarks WHERE is_sample)) OR
      (l.item_type = 'routine' AND l.item_id IN (SELECT id FROM workspace_routines WHERE is_sample))))`;

/**
 * How many sample items there are now: what Remove would delete.
 * Returns { blog, travel, other_posts, tasks, notes, snippets, bookmarks, routines, tags, total }
 */
export async function countSampleData() {
  const { rows } = await pool.query(`
    SELECT
      (SELECT count(*) FROM posts WHERE is_sample AND post_type = 'blog')::int   AS blog,
      (SELECT count(*) FROM posts WHERE is_sample AND post_type = 'travel')::int AS travel,
      (SELECT count(*) FROM posts WHERE is_sample AND post_type NOT IN ('blog', 'travel'))::int AS other_posts,
      (SELECT count(*) FROM workspace_tasks WHERE is_sample)::int AS tasks,
      (SELECT count(*) FROM workspace_notes WHERE is_sample)::int AS notes,
      (SELECT count(*) FROM workspace_snippets WHERE is_sample)::int AS snippets,
      (SELECT count(*) FROM workspace_bookmarks WHERE is_sample)::int AS bookmarks,
      (SELECT count(*) FROM workspace_routines WHERE is_sample)::int AS routines,
      (SELECT count(*) ${REMOVABLE_TAGS})::int AS tags`);
  const c = rows[0];
  return { ...c, total: c.blog + c.travel + c.other_posts + c.tasks + c.notes + c.snippets + c.bookmarks + c.routines };
}

/**
 * Deletes every sample item (is_sample), their tag links, and sample tags
 * nothing else uses. One transaction: all or nothing.
 * Returns { blog, travel, other_posts, tasks, notes, snippets, bookmarks, routines, tags, total }
 */
export async function removeSampleData() {
  return withSeedLock(() => withTransaction(async (client) => {
    const posts = (await client.query('DELETE FROM posts WHERE is_sample RETURNING post_type')).rows;
    const taskIds = (await client.query('DELETE FROM workspace_tasks WHERE is_sample RETURNING id')).rows.map((r) => r.id);
    const noteIds = (await client.query('DELETE FROM workspace_notes WHERE is_sample RETURNING id')).rows.map((r) => r.id);
    await client.query(`DELETE FROM workspace_item_tags WHERE item_type = 'task' AND item_id = ANY($1::uuid[])`, [taskIds]);
    const snippetIds = (await client.query('DELETE FROM workspace_snippets WHERE is_sample RETURNING id')).rows.map((r) => r.id);
    const bookmarkIds = (await client.query('DELETE FROM workspace_bookmarks WHERE is_sample RETURNING id')).rows.map((r) => r.id);
    const routineIds = (await client.query('DELETE FROM workspace_routines WHERE is_sample RETURNING id')).rows.map((r) => r.id);
    await client.query(`DELETE FROM workspace_item_tags WHERE item_type = 'note' AND item_id = ANY($1::uuid[])`, [noteIds]);
    await client.query(`DELETE FROM workspace_item_tags WHERE item_type = 'snippet' AND item_id = ANY($1::uuid[])`, [snippetIds]);
    await client.query(`DELETE FROM workspace_item_tags WHERE item_type = 'bookmark' AND item_id = ANY($1::uuid[])`, [bookmarkIds]);
    await client.query(`DELETE FROM workspace_item_tags WHERE item_type = 'routine' AND item_id = ANY($1::uuid[])`, [routineIds]);
    const tags = (await client.query(`DELETE FROM workspace_tags g
      WHERE g.is_sample AND NOT EXISTS (SELECT 1 FROM workspace_item_tags l WHERE l.tag_id = g.id) RETURNING id`)).rowCount;
    const blog   = posts.filter((p) => p.post_type === 'blog').length;
    const travel = posts.filter((p) => p.post_type === 'travel').length;
    const removed = {
      blog, travel, other_posts: posts.length - blog - travel,
      tasks: taskIds.length, notes: noteIds.length, snippets: snippetIds.length, bookmarks: bookmarkIds.length,
      routines: routineIds.length, tags,
    };
    removed.total = posts.length + taskIds.length + noteIds.length + snippetIds.length + bookmarkIds.length + routineIds.length;
    return removed;
  }));
}

// ── Older copies: unflagged items with a sample's title (seeded before #616)

const OLDER = {
  blog:   { table: 'posts', cols: 'id, title, slug, created_at', extra: `AND post_type = 'blog'`,   tagType: null },
  travel: { table: 'posts', cols: 'id, title, slug, created_at', extra: `AND post_type = 'travel'`, tagType: null },
  task:   { table: 'workspace_tasks', cols: 'id, title, NULL AS slug, created_at', extra: '', tagType: 'task' },
  note:   { table: 'workspace_notes', cols: 'id, title, NULL AS slug, created_at', extra: '', tagType: 'note' },
  snippet:  { table: 'workspace_snippets', cols: 'id, title, NULL AS slug, created_at', extra: '', tagType: 'snippet' },
  bookmark: { table: 'workspace_bookmarks', cols: 'id, title, NULL AS slug, created_at', extra: '', tagType: 'bookmark' },
  routine:  { table: 'workspace_routines', cols: 'id, title, NULL AS slug, created_at', extra: '', tagType: 'routine' },
};

/**
 * Lists unflagged items whose title is on the sample list, extra copies
 * (slug-1, slug-2 …) included. Returns { items: [{ type, id, title, slug }], counts }
 */
export async function listOlderCopies() {
  const items = [];
  const counts = {};
  for (const type of SAMPLE_TYPES) {
    const o = OLDER[type];
    const { rows } = await pool.query(
      `SELECT ${o.cols} FROM ${o.table} WHERE NOT is_sample ${o.extra} AND title = ANY($1) ORDER BY title, created_at`,
      [titlesOf(SAMPLE_KINDS[type])],
    );
    counts[type] = rows.length;
    for (const r of rows) items.push({ type, id: r.id, title: r.title, slug: r.slug });
  }
  counts.total = items.length;
  return { items, counts };
}

/**
 * Deletes the given older copies, but only those that are still unflagged and
 * still have a sample's title: an id the owner wasn't shown, or one whose item
 * was renamed since, is left alone. items: [{ type, id }] (validated by the route).
 * Returns { removed: { blog, travel, task, note, snippet, bookmark, routine, total }, ignored }
 */
export async function removeOlderCopies(items) {
  return withSeedLock(() => withTransaction(async (client) => {
    const removed = { total: 0 };
    for (const type of SAMPLE_TYPES) {
      const o = OLDER[type];
      const ids = [...new Set(items.filter((i) => i.type === type).map((i) => i.id))];
      removed[type] = 0;
      if (!ids.length) continue;
      const { rows } = await client.query(
        `DELETE FROM ${o.table} WHERE id = ANY($1::uuid[]) AND NOT is_sample ${o.extra} AND title = ANY($2) RETURNING id`,
        [ids, titlesOf(SAMPLE_KINDS[type])],
      );
      if (o.tagType && rows.length) {
        await client.query('DELETE FROM workspace_item_tags WHERE item_type = $1 AND item_id = ANY($2::uuid[])',
          [o.tagType, rows.map((r) => r.id)]);
      }
      removed[type] = rows.length;
      removed.total += rows.length;
    }
    const asked = new Set(items.map((i) => `${i.type}:${i.id}`)).size;
    return { removed, ignored: asked - removed.total };
  }));
}
