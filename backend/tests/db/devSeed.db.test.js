/**
 * Dev sample data on real PostgreSQL (#616): the is_sample migration, adding
 * twice, removing only sample rows (the owner's own items stay, even with a
 * sample's title), sample tags, the older-copies clean-up, the routes, and
 * that the normal API can't set or clear is_sample.
 */
import { describe, it, expect, beforeEach, afterAll, afterEach } from 'vitest';
import { readFile } from 'fs/promises';
import {
  api, pool, resetWorkspace, createTask, createNote, createSnippet, createBookmark, createRoutine, auditRows,
} from './helpers.js';
import { makeDueTasks } from '../../utils/workspaceRoutines.js';
import { ukDate } from '../../utils/ukDate.js';
import {
  addSampleData, removeSampleData, countSampleData, listOlderCopies, removeOlderCopies, SeedBusyError,
} from '../../utils/devSeed.js';
import {
  BLOG_POSTS, TRAVEL_MEMORIES, WORKSPACE_TASKS, WORKSPACE_NOTES, WORKSPACE_SNIPPETS, WORKSPACE_BOOKMARKS,
  WORKSPACE_ROUTINES, TRIP_SAMPLES,
} from '../../scripts/seed-data.js';

const TOTAL = BLOG_POSTS.length + TRAVEL_MEMORIES.length + WORKSPACE_TASKS.length + WORKSPACE_NOTES.length
  + WORKSPACE_SNIPPETS.length + WORKSPACE_BOOKMARKS.length + WORKSPACE_ROUTINES.length + TRIP_SAMPLES.length;
const BOOKINGS = TRIP_SAMPLES.reduce((n, t) => n + t.bookings.length, 0);
const SEGMENTS = TRIP_SAMPLES.reduce((n, t) => n + t.bookings.reduce((m, b) => m + b.segments.length, 0), 0);
const ROUTINE_SAMPLE = { interval_unit: 'week', interval_count: 1, next_due: '2027-01-01' };
const one = async (sql, params = []) => (await pool.query(sql, params)).rows[0];
const count = async (sql, params = []) => (await one(sql, params)).n;

const originalEnv = process.env.DEPLOY_ENV;
beforeEach(async () => {
  await resetWorkspace();
  await pool.query('TRUNCATE posts CASCADE');
  process.env.DEPLOY_ENV = 'dev';
});
afterEach(() => { process.env.DEPLOY_ENV = originalEnv; });
afterAll(() => pool.end());

async function ownTrip(name) {
  return one(`INSERT INTO trips (name, start_date, end_date) VALUES ($1, '2027-03-01', '2027-03-04') RETURNING id`, [name]);
}

async function ownBooking(tripId, title = 'My own booking') {
  const booking = await one(`INSERT INTO trip_bookings (trip_id, type, title) VALUES ($1, 'other', $2) RETURNING id`, [tripId, title]);
  await pool.query(`INSERT INTO trip_segments (booking_id, position, kind, start_date, start_time, start_tz)
    VALUES ($1, 0, 'other', '2027-03-01', '10:00', 'Europe/London')`, [booking.id]);
  return booking;
}

async function ownPost(type, title) {
  return one(`INSERT INTO posts (post_type, title, slug) VALUES ($1, $2, $3) RETURNING id`,
    [type, title, `own-${Math.random().toString(36).slice(2)}`]);
}

describe('migration 006', () => {
  it('applies twice, adds is_sample NOT NULL DEFAULT false, and marks no existing row', async () => {
    await ownPost('blog', BLOG_POSTS[0].title);          // a row with a sample's title
    await createTask({ title: WORKSPACE_TASKS[0].title, tags: ['home'] });
    for (const t of ['posts', 'workspace_tasks', 'workspace_notes', 'workspace_tags']) {
      await pool.query(`ALTER TABLE ${t} DROP COLUMN is_sample`);
    }
    const sql = await readFile(new URL('../../db/migrations/006_sample_data_flag.sql', import.meta.url), 'utf8');
    await pool.query(sql);
    await pool.query(sql);
    const cols = (await pool.query(`SELECT table_name, data_type, is_nullable, column_default
      FROM information_schema.columns WHERE column_name = 'is_sample' ORDER BY table_name`)).rows;
    // The snippet, bookmark (migration 007) and routine (008) tables have it from the start
    expect(cols).toEqual(['posts', 'trips', 'workspace_bookmarks', 'workspace_notes', 'workspace_routines', 'workspace_snippets', 'workspace_tags', 'workspace_tasks'].map((table_name) => ({
      table_name, data_type: 'boolean', is_nullable: 'NO', column_default: 'false',
    })));
    expect(await count('SELECT count(*)::int AS n FROM posts WHERE is_sample')).toBe(0);
    expect(await count('SELECT count(*)::int AS n FROM workspace_tasks WHERE is_sample')).toBe(0);
    expect(await count('SELECT count(*)::int AS n FROM workspace_tags WHERE is_sample')).toBe(0);
  });
});

describe('migration 012', () => {
  it('applies twice, adds trips.is_sample NOT NULL DEFAULT false, and marks no existing trip', async () => {
    await ownTrip(TRIP_SAMPLES[0].title);
    await pool.query('ALTER TABLE trips DROP COLUMN is_sample');
    const sql = await readFile(new URL('../../db/migrations/012_trips_sample.sql', import.meta.url), 'utf8');
    await pool.query(sql);
    await pool.query(sql);
    expect(await one(`SELECT data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_name = 'trips' AND column_name = 'is_sample'`)).toEqual({ data_type: 'boolean', is_nullable: 'NO', column_default: 'false' });
    expect(await count('SELECT count(*)::int AS n FROM trips WHERE is_sample')).toBe(0);
  });
});

describe('adding', () => {
  it('adds every sample, flagged, and passes its own read-back', async () => {
    const r = await addSampleData();
    expect(r).toMatchObject({ added: TOTAL, skipped: 0, failed: 0, wrong: 0, check: 'ok', due_now: 6 });
    expect(r.by_type).toEqual({
      blog:   { added: BLOG_POSTS.length, skipped: 0, failed: 0 },
      travel: { added: TRAVEL_MEMORIES.length, skipped: 0, failed: 0 },
      task:   { added: WORKSPACE_TASKS.length, skipped: 0, failed: 0 },
      note:   { added: WORKSPACE_NOTES.length, skipped: 0, failed: 0 },
      snippet:  { added: WORKSPACE_SNIPPETS.length, skipped: 0, failed: 0 },
      bookmark: { added: WORKSPACE_BOOKMARKS.length, skipped: 0, failed: 0 },
      routine:  { added: WORKSPACE_ROUTINES.length, skipped: 0, failed: 0 },
      trip:     { added: TRIP_SAMPLES.length, skipped: 0, failed: 0 },
    });
    expect(await count('SELECT count(*)::int AS n FROM posts WHERE NOT is_sample')).toBe(0);
    expect(await countSampleData()).toEqual({
      blog: 18, travel: 8, other_posts: 0, tasks: 14, notes: 6, snippets: 6, bookmarks: 6, routines: 4, tags: 4,
      trips: 2, trip_bookings: BOOKINGS, total: TOTAL,
    });
    // Snippet bodies are saved exactly as listed, HTML included
    const html = WORKSPACE_SNIPPETS.find((x) => x.body.includes('<script>'));
    expect(await count('SELECT count(*)::int AS n FROM workspace_snippets WHERE body = $1', [html.body])).toBe(1);
    // Published and draft as listed; done tasks done; pinned notes pinned
    expect(await count(`SELECT count(*)::int AS n FROM posts WHERE post_type = 'blog' AND published_at IS NULL`)).toBe(3);
    expect(await count('SELECT count(*)::int AS n FROM workspace_tasks WHERE done AND completed_at IS NOT NULL')).toBe(2);
    expect(await count('SELECT count(*)::int AS n FROM workspace_notes WHERE pinned')).toBe(2);
  });

  it('adds each sample trip once, flagged, with its bookings confirmed and manual but for the sample draft (#731)', async () => {
    await addSampleData();
    const trips = (await pool.query(`SELECT t.name, t.is_sample, count(b.id)::int AS bookings,
        count(*) FILTER (WHERE b.status = 'draft' AND b.source = 'email')::int AS drafts,
        bool_and(b.status = 'draft' OR (b.status = 'confirmed' AND b.source = 'manual' AND b.review_flags IS NULL)) AS confirmed_manual,
        (SELECT count(*)::int FROM trip_segments s JOIN trip_bookings sb ON sb.id = s.booking_id WHERE sb.trip_id = t.id) AS segments
      FROM trips t LEFT JOIN trip_bookings b ON b.trip_id = t.id GROUP BY t.id ORDER BY t.start_date`)).rows;
    expect(trips).toEqual(TRIP_SAMPLES.map((t) => ({
      name: t.title, is_sample: true, bookings: t.bookings.length, drafts: t.bookings.filter((b) => b.draft).length, confirmed_manual: true,
      segments: t.bookings.reduce((n, b) => n + b.segments.length, 0),
    })));
    // Only the emailed draft's segments carry flags
    expect(await count(`SELECT count(*)::int AS n FROM trip_segments s JOIN trip_bookings b ON b.id = s.booking_id
      WHERE s.review_flags IS NOT NULL AND b.status <> 'draft'`)).toBe(0);
    // The sample draft carries its booking and segment review flags, so the page's flagged look can be checked on dev
    const sampleDraft = TRIP_SAMPLES.flatMap((t) => t.bookings).find((b) => b.draft);
    const { drafts } = (await api('get', '/trips')).body;
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ title: sampleDraft.title, status: 'draft', source: 'email', review_flags: sampleDraft.draft.flags.booking });
    expect(drafts[0].segments.map((s) => s.review_flags)).toEqual(sampleDraft.draft.flags.segments);
    // Read back through the app: the return flight's two legs, in order, keep their zones and check-in times
    const future = await one('SELECT id FROM trips ORDER BY start_date DESC LIMIT 1');
    const { body } = await api('get', `/trips/${future.id}`);
    expect(body.bookings.every((b) => b.trip_id === future.id)).toBe(true);
    const flight = body.bookings.find((b) => b.type === 'flight');
    expect(flight.segments).toMatchObject([
      { position: 0, kind: 'flight', start_tz: 'Europe/London', end_tz: 'Asia/Tokyo', details: { checkin_opens: expect.any(String) } },
      { position: 1, kind: 'flight', start_tz: 'Asia/Tokyo', end_tz: 'Europe/London', details: { checkin_opens: expect.any(String) } },
    ]);
    // The tour keeps its day lines, and its stays are date-only
    const tourSample = TRIP_SAMPLES.flatMap((t) => t.bookings).find((b) => b.type === 'tour');
    const tour = body.bookings.find((b) => b.type === 'tour');
    expect(tour.days).toEqual(tourSample.days);
    expect(tour.segments.map((s) => s.kind)).toEqual(tourSample.segments.map((s) => s.kind));
    expect(tour.segments.filter((s) => s.kind === 'stay').every((s) => s.start_time === null && s.end_time === null)).toBe(true);
  });

  it('skips a sample trip whose name is already there, and adds none of its bookings', async () => {
    const own = await ownTrip(TRIP_SAMPLES[0].title);
    const r = await addSampleData();
    expect(r.by_type.trip).toEqual({ added: 1, skipped: 1, failed: 0 });
    expect(await count('SELECT count(*)::int AS n FROM trip_bookings WHERE trip_id = $1', [own.id])).toBe(0);
    expect(await count('SELECT count(*)::int AS n FROM trips WHERE name = $1', [TRIP_SAMPLES[0].title])).toBe(1);
  });

  it('fails the check if a sample trip is there twice', async () => {
    await ownTrip(TRIP_SAMPLES[1].title);
    await ownTrip(TRIP_SAMPLES[1].title);
    const r = await addSampleData();
    expect(r.check).toBe('failed');
    expect(r.problems).toContain(`Trip "${TRIP_SAMPLES[1].title}" is there 2 times, expected once`);
  });

  it('adds nothing the second time', async () => {
    await addSampleData();
    const r = await addSampleData();
    expect(r).toMatchObject({ added: 0, skipped: TOTAL, failed: 0, check: 'ok' });
    expect((await countSampleData()).total).toBe(TOTAL);
    expect(await count('SELECT count(*)::int AS n FROM trips')).toBe(TRIP_SAMPLES.length);
    expect(await count('SELECT count(*)::int AS n FROM trip_bookings')).toBe(BOOKINGS);
    expect(await count('SELECT count(*)::int AS n FROM trip_segments')).toBe(SEGMENTS);
  });

  it('skips a title that is already there, flagged or not, and adds only what is missing', async () => {
    await ownPost('blog', BLOG_POSTS[0].title);
    await createTask({ title: WORKSPACE_TASKS[0].title });
    const r = await addSampleData();
    expect(r.added).toBe(TOTAL - 2);
    expect(r.items.filter((i) => i.status === 'skipped').map((i) => i.title))
      .toEqual([BLOG_POSTS[0].title, WORKSPACE_TASKS[0].title]);
    expect(await count('SELECT count(*)::int AS n FROM posts WHERE title = $1', [BLOG_POSTS[0].title])).toBe(1);
  });

  it('reports extra copies of a post as a warning, not a failure', async () => {
    await addSampleData();
    await ownPost('blog', BLOG_POSTS[1].title);
    const r = await addSampleData();
    expect(r.check).toBe('ok');
    expect(r.warnings).toEqual([`Blog "${BLOG_POSTS[1].title}" is there 2 times`]);
  });

  it('fails the check if a task is there twice', async () => {
    await createTask({ title: WORKSPACE_TASKS[2].title });
    await createTask({ title: WORKSPACE_TASKS[2].title });
    const r = await addSampleData();
    expect(r.check).toBe('failed');
    expect(r.problems).toContain(`Task "${WORKSPACE_TASKS[2].title}" is there 2 times, expected once`);
  });

  it('flags only the tags it creates: an existing tag of the owner\'s stays theirs', async () => {
    await createTask({ title: 'Own task', tags: ['Home'] });
    await addSampleData();
    const tags = (await pool.query('SELECT name, is_sample FROM workspace_tags ORDER BY lower(name)')).rows;
    expect(tags).toEqual([
      { name: 'Home', is_sample: false },
      { name: 'reference', is_sample: true },
      { name: 'server', is_sample: true },
      { name: 'site', is_sample: true },
    ]);
  });

  it('refuses to run alongside another add or remove', async () => {
    const holder = await pool.connect();
    try {
      await holder.query('SELECT pg_advisory_lock($1)', [6160616]);
      await expect(addSampleData()).rejects.toBeInstanceOf(SeedBusyError);
      await expect(removeSampleData()).rejects.toBeInstanceOf(SeedBusyError);
    } finally {
      await holder.query('SELECT pg_advisory_unlock($1)', [6160616]);
      holder.release();
    }
    expect((await addSampleData()).added).toBe(TOTAL);
  });
});

describe('removing', () => {
  it('deletes only sample rows: own items with a sample\'s title stay, one of each type', async () => {
    await addSampleData();
    const ownBlog   = await ownPost('blog', BLOG_POSTS[0].title);
    const ownTravel = await ownPost('travel', TRAVEL_MEMORIES[0].title);
    const ownTask   = await createTask({ title: WORKSPACE_TASKS[0].title, tags: ['server'] });
    const ownNote   = await createNote({ title: WORKSPACE_NOTES[0].title, tags: ['mine'] });
    const ownSnippet  = await createSnippet({ title: WORKSPACE_SNIPPETS[0].title, body: 'mine' });
    const ownBookmark = await createBookmark({ title: WORKSPACE_BOOKMARKS[0].title, url: 'https://mine.example' });
    const ownRoutine  = await createRoutine({ ...ROUTINE_SAMPLE, title: WORKSPACE_ROUTINES[0].title });
    const ownTripRow  = await ownTrip(TRIP_SAMPLES[0].title);
    const ownBookingRow = await ownBooking(ownTripRow.id);

    expect(await countSampleData()).toMatchObject({ blog: 18, travel: 8, tasks: 14, notes: 6, snippets: 6, bookmarks: 6, routines: 4, tags: 3, trips: 2, trip_bookings: BOOKINGS, total: TOTAL });
    const removed = await removeSampleData();
    expect(removed).toEqual({ blog: 18, travel: 8, other_posts: 0, tasks: 14, notes: 6, snippets: 6, bookmarks: 6, routines: 4, tags: 3, trips: 2, trip_bookings: BOOKINGS, total: TOTAL });
    // The sample trips' bookings and segments went with them; the owner's trip of the same name, its booking and segment stay
    expect((await pool.query('SELECT id FROM trips')).rows).toEqual([{ id: ownTripRow.id }]);
    expect((await pool.query('SELECT id FROM trip_bookings')).rows).toEqual([{ id: ownBookingRow.id }]);
    expect((await pool.query('SELECT booking_id FROM trip_segments')).rows).toEqual([{ booking_id: ownBookingRow.id }]);

    expect((await pool.query('SELECT id FROM posts ORDER BY post_type')).rows.map((r) => r.id)).toEqual([ownBlog.id, ownTravel.id]);
    expect((await pool.query('SELECT id FROM workspace_tasks')).rows).toEqual([{ id: ownTask.id }]);
    expect((await pool.query('SELECT id FROM workspace_notes')).rows).toEqual([{ id: ownNote.id }]);
    expect((await pool.query('SELECT id FROM workspace_snippets')).rows).toEqual([{ id: ownSnippet.id }]);
    expect((await pool.query('SELECT id FROM workspace_bookmarks')).rows).toEqual([{ id: ownBookmark.id }]);
    expect((await pool.query('SELECT id FROM workspace_routines')).rows).toEqual([{ id: ownRoutine.id }]);
    // 'server' is a sample tag still used by the owner's task: it stays, linked
    const tags = (await pool.query('SELECT name FROM workspace_tags ORDER BY name')).rows.map((r) => r.name);
    expect(tags).toEqual(['mine', 'server']);
    expect((await api('get', `/workspace/tasks/${ownTask.id}`)).body.tags.map((t) => t.name)).toEqual(['server']);
    // No tag links left pointing at deleted items
    expect(await count(`SELECT count(*)::int AS n FROM workspace_item_tags l
      WHERE NOT EXISTS (SELECT 1 FROM workspace_tasks WHERE id = l.item_id)
        AND NOT EXISTS (SELECT 1 FROM workspace_notes WHERE id = l.item_id)
        AND NOT EXISTS (SELECT 1 FROM workspace_snippets WHERE id = l.item_id)
        AND NOT EXISTS (SELECT 1 FROM workspace_bookmarks WHERE id = l.item_id)
        AND NOT EXISTS (SELECT 1 FROM workspace_routines WHERE id = l.item_id)`)).toBe(0);
    expect(await countSampleData()).toMatchObject({ total: 0, tags: 0 });
  });

  it('takes the tasks a sample routine made with it, but not those of the owner\'s routines (#552)', async () => {
    await addSampleData();
    const own = await createRoutine({ ...ROUTINE_SAMPLE, title: 'My own routine', next_due: ukDate() });
    const made = await makeDueTasks(ukDate());   // the sample due today, and the owner's
    expect(made.created).toHaveLength(2);
    expect(await count('SELECT count(*)::int AS n FROM workspace_tasks WHERE routine_id IS NOT NULL AND is_sample')).toBe(1);
    expect((await countSampleData()).tasks).toBe(15);
    await removeSampleData();
    expect((await pool.query('SELECT routine_id FROM workspace_tasks')).rows).toEqual([{ routine_id: own.id }]);
  });

  it('removes nothing when there is nothing flagged', async () => {
    await ownPost('blog', BLOG_POSTS[0].title);
    expect((await removeSampleData()).total).toBe(0);
    expect(await count('SELECT count(*)::int AS n FROM posts')).toBe(1);
  });
});

describe('older copies (seeded before #616)', () => {
  it('lists unflagged items with a sample title, extra copies included, and removes only confirmed ones that still match', async () => {
    const a  = await ownPost('blog', BLOG_POSTS[0].title);
    const a2 = await ownPost('blog', BLOG_POSTS[0].title);                   // the slug-1 copy
    const t  = await ownPost('travel', TRAVEL_MEMORIES[0].title);
    const task = await createTask({ title: WORKSPACE_TASKS[0].title, tags: ['home'] });
    const note = await createNote({ title: WORKSPACE_NOTES[0].title });
    const snippet = await createSnippet({ title: WORKSPACE_SNIPPETS[0].title, body: 'x', tags: ['home'] });
    const bookmark = await createBookmark({ title: WORKSPACE_BOOKMARKS[0].title, url: 'https://x.example' });
    const routine = await createRoutine({ ...ROUTINE_SAMPLE, title: WORKSPACE_ROUTINES[0].title, tags: ['home'] });
    const mine = await ownPost('blog', 'My own post');
    const myTrip = await ownPost('travel', 'My Trip');
    const oldTrip = await ownTrip(TRIP_SAMPLES[1].title);
    await ownBooking(oldTrip.id);
    const myOwnTrip = await ownTrip('My own trip');
    await addSampleData();                                                   // flagged ones aren't older copies
    const flagged = await one('SELECT id FROM posts WHERE is_sample LIMIT 1');

    const listed = await listOlderCopies();
    expect(listed.counts).toEqual({ blog: 2, travel: 1, task: 1, note: 1, snippet: 1, bookmark: 1, routine: 1, trip: 1, total: 9 });
    expect(listed.items.map((i) => i.id).sort()).toEqual([a.id, a2.id, t.id, task.id, note.id, snippet.id, bookmark.id, routine.id, oldTrip.id].sort());
    expect(listed.items.find((i) => i.id === oldTrip.id)).toEqual({ type: 'trip', id: oldTrip.id, title: TRIP_SAMPLES[1].title, slug: null });

    const res = await removeOlderCopies([
      ...listed.items.map(({ type, id }) => ({ type, id })),
      { type: 'blog', id: mine.id },          // not a sample title: never removed
      { type: 'travel', id: myTrip.id },
      { type: 'blog', id: flagged.id },       // flagged: Remove's job, not this one's
      { type: 'note', id: a.id },             // wrong type for that id
      { type: 'trip', id: myOwnTrip.id },     // not a sample name
    ]);
    expect(res).toEqual({ removed: { blog: 2, travel: 1, task: 1, note: 1, snippet: 1, bookmark: 1, routine: 1, trip: 1, total: 9 }, ignored: 5 });
    expect((await pool.query('SELECT name FROM trips WHERE NOT is_sample')).rows).toEqual([{ name: 'My own trip' }]);
    expect(await count('SELECT count(*)::int AS n FROM trip_bookings WHERE trip_id = $1', [oldTrip.id])).toBe(0);
    // The older copy's booking took its segment with it; only flagged samples' segments are left
    expect(await count(`SELECT count(*)::int AS n FROM trip_segments s JOIN trip_bookings b ON b.id = s.booking_id
      JOIN trips t ON t.id = b.trip_id WHERE NOT t.is_sample`)).toBe(0);
    expect(await count('SELECT count(*)::int AS n FROM posts WHERE id = ANY($1)', [[mine.id, myTrip.id, flagged.id]])).toBe(3);
    expect(await count(`SELECT count(*)::int AS n FROM workspace_item_tags WHERE item_id = ANY($1)`, [[task.id, snippet.id, routine.id]])).toBe(0);
    expect((await listOlderCopies()).counts.total).toBe(0);
  });
});

describe('the normal API cannot set or clear is_sample', () => {
  it('ignores is_sample on create, for every type', async () => {
    const blog   = await api('post', '/posts').send({ title: 'B', is_sample: true });
    const travel = await api('post', '/travel').send({ title: 'T', is_sample: true });
    const task   = await api('post', '/workspace/tasks').send({ title: 'K', is_sample: true, tags: ['newtag'] });
    const note   = await api('post', '/workspace/notes').send({ title: 'N', is_sample: true });
    const snippet  = await api('post', '/workspace/snippets').send({ title: 'S', body: 'ls', is_sample: true });
    const bookmark = await api('post', '/workspace/bookmarks').send({ title: 'B', url: 'https://a.example', is_sample: true });
    const trip = await api('post', '/trips').send({ name: 'T', start_date: '2027-03-01', end_date: '2027-03-02', is_sample: true });
    expect([blog.status, travel.status, task.status, note.status, snippet.status, bookmark.status, trip.status]).toEqual([201, 201, 201, 201, 201, 201, 201]);
    expect(await count('SELECT count(*)::int AS n FROM trips WHERE is_sample')).toBe(0);
    expect(await count('SELECT count(*)::int AS n FROM workspace_snippets WHERE is_sample')).toBe(0);
    expect(await count('SELECT count(*)::int AS n FROM workspace_bookmarks WHERE is_sample')).toBe(0);
    expect(await count('SELECT count(*)::int AS n FROM posts WHERE is_sample')).toBe(0);
    expect(await count('SELECT count(*)::int AS n FROM workspace_tasks WHERE is_sample')).toBe(0);
    expect(await count('SELECT count(*)::int AS n FROM workspace_notes WHERE is_sample')).toBe(0);
    expect(await count('SELECT count(*)::int AS n FROM workspace_tags WHERE is_sample')).toBe(0);
  });

  it('ignores is_sample on update, so a sample stays removable', async () => {
    await addSampleData();
    const blog = await one(`SELECT id, title FROM posts WHERE is_sample AND post_type = 'blog' LIMIT 1`);
    const travel = await one(`SELECT id, title FROM posts WHERE is_sample AND post_type = 'travel' LIMIT 1`);
    const task = await one('SELECT id FROM workspace_tasks WHERE is_sample LIMIT 1');
    const note = await one('SELECT id FROM workspace_notes WHERE is_sample LIMIT 1');
    expect((await api('put', `/posts/${blog.id}`).send({ title: blog.title, is_sample: false })).status).toBe(200);
    expect((await api('put', `/travel/${travel.id}`).send({ title: travel.title, is_sample: false })).status).toBe(200);
    expect((await api('patch', `/workspace/tasks/${task.id}`).send({ priority: 'low', is_sample: false })).status).toBe(200);
    expect((await api('patch', `/workspace/notes/${note.id}`).send({ body_md: 'x', is_sample: false })).status).toBe(200);
    const snippet = await one('SELECT id FROM workspace_snippets WHERE is_sample LIMIT 1');
    const bookmark = await one('SELECT id FROM workspace_bookmarks WHERE is_sample LIMIT 1');
    expect((await api('patch', `/workspace/snippets/${snippet.id}`).send({ body: 'x', is_sample: false })).status).toBe(200);
    expect((await api('patch', `/workspace/bookmarks/${bookmark.id}`).send({ title: 'x', is_sample: false })).status).toBe(200);
    const trip = await one('SELECT id FROM trips WHERE is_sample LIMIT 1');
    expect((await api('patch', `/trips/${trip.id}`).send({ note: 'x', is_sample: false })).status).toBe(200);
    expect((await countSampleData()).total).toBe(TOTAL);
  });
});

describe('routes on real PostgreSQL', () => {
  it('add, add again, count, remove — with seed.add / seed.remove in the activity log', async () => {
    const first = await api('post', '/dev/seed');
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ added: TOTAL, skipped: 0, check: 'ok' });
    expect((await api('post', '/dev/seed')).body).toMatchObject({ added: 0, skipped: TOTAL });
    const counts = await api('get', '/dev/seed');
    expect(counts.body).toEqual({
      env: 'dev',
      sample: {
        blog: 18, travel: 8, other_posts: 0, tasks: 14, notes: 6, snippets: 6, bookmarks: 6, routines: 4, tags: 4,
        trips: 2, trip_bookings: BOOKINGS, total: TOTAL,
      },
      older_copies: { blog: 0, travel: 0, task: 0, note: 0, snippet: 0, bookmark: 0, routine: 0, trip: 0, total: 0 },
    });
    const removed = await api('delete', '/dev/seed');
    expect(removed.body.removed).toMatchObject({ total: TOTAL, tags: 4 });
    const actions = (await auditRows()).map((r) => r.action);
    expect(actions).toEqual(['seed.add', 'seed.add', 'seed.remove']);
    expect((await auditRows())[0].detail).toMatchObject({ added: TOTAL, skipped: 0, check: 'ok' });
  });

  it('removes confirmed older copies through the route', async () => {
    const old = await ownPost('travel', TRAVEL_MEMORIES[1].title);
    const listed = await api('get', '/dev/seed/older-copies');
    expect(listed.body.items).toEqual([{ type: 'travel', id: old.id, title: TRAVEL_MEMORIES[1].title, slug: expect.any(String) }]);
    const res = await api('delete', '/dev/seed/older-copies').send({ items: [{ type: 'travel', id: old.id }] });
    expect(res.body).toEqual({ removed: { blog: 0, travel: 1, task: 0, note: 0, snippet: 0, bookmark: 0, routine: 0, trip: 0, total: 1 }, ignored: 0 });
    expect((await auditRows()).at(-1)).toMatchObject({ action: 'seed.remove', detail: { kind: 'older-copies', ignored: 0 } });
  });

  it('is 404 off dev, and removes nothing', async () => {
    await addSampleData();
    process.env.DEPLOY_ENV = 'prod';
    expect((await api('delete', '/dev/seed')).status).toBe(404);
    expect((await api('post', '/dev/seed')).status).toBe(404);
    expect((await countSampleData()).total).toBe(TOTAL);
  });
});
