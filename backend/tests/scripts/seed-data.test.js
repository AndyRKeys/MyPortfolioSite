/**
 * The one sample-data list (#616): every item passes the admin API's create
 * schema (what devSeed.js checks before saving), and titles — how "already
 * there" is decided — are unique within each type.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  BLOG_POSTS, TRAVEL_MEMORIES, WORKSPACE_TASKS, WORKSPACE_NOTES, WORKSPACE_SNIPPETS, WORKSPACE_BOOKMARKS,
  WORKSPACE_ROUTINES, TRIP_SAMPLES,
} from '../../scripts/seed-data.js';
import { SAMPLE_KINDS, SAMPLE_TYPES, sampleBookingBodies, day } from '../../utils/devSeed.js';
import { CreateBookingSchema, SegmentDetailsSchemas, SegmentReviewFlagsSchema } from '../../middleware/validate.js';
import { ukDate } from '../../utils/ukDate.js';

// Whole days from today's UK date to a YYYY-MM-DD date (negative = past)
const daysFromToday = (date) => Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${ukDate()}T00:00:00Z`)) / 86_400_000);

describe('sample data list', () => {
  it('has the documented counts', () => {
    expect([BLOG_POSTS.length, TRAVEL_MEMORIES.length, WORKSPACE_TASKS.length, WORKSPACE_NOTES.length]).toEqual([18, 8, 14, 6]);
    expect(BLOG_POSTS.filter((p) => !p.publish)).toHaveLength(3);
    expect(TRAVEL_MEMORIES.filter((p) => !p.publish)).toHaveLength(2);
    expect(WORKSPACE_NOTES.filter((n) => n.pinned)).toHaveLength(2);
    expect([WORKSPACE_SNIPPETS.length, WORKSPACE_BOOKMARKS.length]).toEqual([6, 6]);
    expect(WORKSPACE_ROUTINES).toHaveLength(4);
    expect(WORKSPACE_ROUTINES.filter((r) => r.active === false)).toHaveLength(1);
  });

  it('no routine shares a title with a sample task: its task takes the routine\'s title (#552)', () => {
    const taskTitles = new Set(WORKSPACE_TASKS.map((t) => t.title));
    for (const r of WORKSPACE_ROUTINES) expect(taskTitles.has(r.title), r.title).toBe(false);
  });

  it('snippets are saved exactly as listed, and one holds HTML to show it stays text (#551)', () => {
    for (const sample of WORKSPACE_SNIPPETS) {
      expect(SAMPLE_KINDS.snippet.schema.parse(SAMPLE_KINDS.snippet.toBody(sample)).body).toBe(sample.body);
    }
    expect(WORKSPACE_SNIPPETS.some((x) => x.body.includes('<script>'))).toBe(true);
  });

  it('devSeed covers every type, in order', () => {
    expect(SAMPLE_TYPES).toEqual(['blog', 'travel', 'task', 'note', 'snippet', 'bookmark', 'routine', 'trip']);
  });

  it.each(SAMPLE_TYPES)('every %s passes the create schema, as given', (type) => {
    const kind = SAMPLE_KINDS[type];
    for (const sample of kind.items) {
      const parsed = kind.schema.safeParse(kind.toBody(sample));
      expect(parsed.success, `${type} "${sample.title}": ${parsed.error?.message}`).toBe(true);
      expect(parsed.data.title ?? parsed.data.name).toBe(sample.title);   // no trimming changes the skip key (a trip's is its name)
    }
  });

  it.each(SAMPLE_TYPES)('%s titles are unique', (type) => {
    const titles = SAMPLE_KINDS[type].items.map((i) => i.title);
    expect(new Set(titles).size).toBe(titles.length);
  });

  it('tasks say which group they land in, and done ones are in done', () => {
    for (const t of WORKSPACE_TASKS) {
      expect(['overdue', 'today', 'later', 'none', 'done']).toContain(t.group);
      expect(t.group === 'done').toBe(Boolean(t.done));
    }
    expect(WORKSPACE_TASKS.filter((t) => !t.done && t.due !== undefined && t.due <= 0)).toHaveLength(6);   // "Due now"
  });

  it('no sample carries is_sample: only the seeding code sets it', () => {
    for (const type of SAMPLE_TYPES) {
      for (const sample of SAMPLE_KINDS[type].items) expect(sample).not.toHaveProperty('is_sample');
    }
  });
});

// ── Trips (#731)

describe('sample trips', () => {
  const trips = TRIP_SAMPLES.map((sample) => ({ sample, body: SAMPLE_KINDS.trip.toBody(sample) }));

  it('are one past and one future trip, each with bookings', () => {
    expect(TRIP_SAMPLES).toHaveLength(2);
    expect(trips.filter(({ body }) => daysFromToday(body.end_date) < 0)).toHaveLength(1);
    expect(trips.filter(({ body }) => daysFromToday(body.start_date) > 0)).toHaveLength(1);
    for (const { sample } of trips) expect(sample.bookings.length, sample.title).toBeGreaterThanOrEqual(4);
  });

  it('every booking passes the create schema, with nothing stripped from its details', () => {
    for (const { sample, body } of trips) {
      for (const booking of sampleBookingBodies(sample, body.start_date)) {
        const parsed = CreateBookingSchema.safeParse(booking);
        expect(parsed.success, `${sample.title} / ${booking.title}: ${parsed.error?.message}`).toBe(true);
        expect(parsed.data.details).toEqual(booking.details);
        expect(SegmentDetailsSchemas[booking.type].parse(booking.details ?? {})).toEqual(booking.details ?? {});
      }
    }
  });

  it('every booking falls inside its trip\'s dates', () => {
    for (const { sample, body } of trips) {
      for (const b of sampleBookingBodies(sample, body.start_date)) {
        for (const local of [b.start_local, b.end_local].filter(Boolean)) {
          expect(local.slice(0, 10) >= body.start_date && local.slice(0, 10) <= body.end_date, `${b.title} ${local}`).toBe(true);
        }
      }
    }
  });

  it('the future trip shows several zones and map markers, and a flight with its number, seat and check-in', () => {
    const future = trips.find(({ body }) => daysFromToday(body.start_date) > 0);
    const bookings = sampleBookingBodies(future.sample, future.body.start_date);
    expect(new Set(bookings.flatMap((b) => [b.start_tz, b.end_tz]).filter(Boolean)).size).toBeGreaterThanOrEqual(2);
    expect(bookings.filter((b) => b.start_place?.lat != null && b.start_place?.lng != null).length).toBeGreaterThanOrEqual(3);
    expect(new Set(bookings.map((b) => b.type))).toEqual(new Set(['flight', 'stay', 'transport', 'car', 'activity']));
    const flight = bookings.find((b) => b.type === 'flight');
    expect(flight.details).toMatchObject({ flight_number: expect.any(String), seat: expect.any(String), checkin_opens: expect.any(String) });
  });

  // Nothing may set off a push, a reminder or a zone change on dev by itself:
  // the longest lead window is 7 days and the upcoming window 30 (#731)
  it('is safe on dev: no trip covers today or tomorrow, and every time is past or over 30 days ahead', () => {
    for (const { sample, body } of trips) {
      const covers = (offset) => daysFromToday(body.start_date) <= offset && daysFromToday(body.end_date) >= offset;
      expect(covers(0) || covers(1), sample.title).toBe(false);
      expect(daysFromToday(body.start_date) < 0 || daysFromToday(body.start_date) > 31, sample.title).toBe(true);
      for (const b of sampleBookingBodies(sample, body.start_date)) {
        for (const local of [b.start_local, b.details?.checkin_opens].filter(Boolean)) {
          const d = daysFromToday(local.slice(0, 10));
          // a local date a day either side covers any zone offset
          expect(d < -1 || d > 31, `${b.title} ${local}`).toBe(true);
        }
      }
    }
  });

  it('one booking is a draft as if emailed, with review flags the server accepts (#731, migration 014)', () => {
    const drafts = trips.flatMap(({ sample }) => sample.bookings.filter((b) => b.draft));
    expect(drafts).toHaveLength(1);
    const { flags } = drafts[0].draft;
    expect(flags.length).toBeGreaterThanOrEqual(2);
    expect(SegmentReviewFlagsSchema.parse(flags)).toEqual(flags);
  });

  it('bookings use obviously fake references', () => {
    for (const { sample } of trips) {
      for (const b of sample.bookings) if (b.reference) expect(b.reference, b.title).toMatch(/^SAMPLE\d+$/);
    }
  });
});

// The dev deploy of 2026-12-30 rolled back at 23:03 UK time: 70 days of
// 24-hour blocks back from then crossed the October clock change and landed
// on the wrong UK date, so the Lisbon sample came out a day short (#731)
describe('sample dates count calendar days from today\'s UK date', () => {
  afterEach(() => vi.useRealTimers());

  it('late in the evening across a clock change', () => {
    vi.useFakeTimers({ now: new Date('2026-12-30T23:03:00Z'), toFake: ['Date'] });
    expect(day(0)).toBe('2026-12-30');
    expect(day(-70)).toBe('2026-10-21');
    expect(day(-66)).toBe('2026-10-25');
    for (const sample of TRIP_SAMPLES) {
      const body = SAMPLE_KINDS.trip.toBody(sample);
      for (const b of sampleBookingBodies(sample, body.start_date)) {
        for (const local of [b.start_local, b.end_local].filter(Boolean)) {
          expect(local.slice(0, 10) >= body.start_date && local.slice(0, 10) <= body.end_date, `${b.title} ${local}`).toBe(true);
        }
      }
    }
  });

  it('just after midnight in summer time', () => {
    vi.useFakeTimers({ now: new Date('2026-07-01T23:30:00Z'), toFake: ['Date'] });
    expect(day(0)).toBe('2026-07-02');
    expect(day(-70)).toBe('2026-04-23');
  });
});
