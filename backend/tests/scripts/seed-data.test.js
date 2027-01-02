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
import {
  CreateBookingSchema, SegmentDetailsSchemas, BookingReviewFlagsSchema, SegmentReviewFlagsSchema, flagFitsKind,
} from '../../middleware/validate.js';
import { ukDate } from '../../utils/ukDate.js';
import { nightsCovered } from '../../utils/tripSegments.js';

// Whole days from today's UK date to a YYYY-MM-DD date (negative = past)
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
const daysFromToday = (date) => daysBetween(ukDate(), date);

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

// ── Trips (#731, segments #768)

describe('sample trips', () => {
  const trips = TRIP_SAMPLES.map((sample) => ({ sample, body: SAMPLE_KINDS.trip.toBody(sample) }));
  const bodiesOf = ({ sample, body }) => sampleBookingBodies(sample, body.start_date);
  const future = trips.find(({ body }) => daysFromToday(body.start_date) > 0);
  const futureBookings = bodiesOf(future);
  const tour = futureBookings.find((b) => b.type === 'tour');

  it('are one past and one future trip, each with bookings', () => {
    expect(TRIP_SAMPLES).toHaveLength(2);
    expect(trips.filter(({ body }) => daysFromToday(body.end_date) < 0)).toHaveLength(1);
    expect(trips.filter(({ body }) => daysFromToday(body.start_date) > 0)).toHaveLength(1);
    for (const { sample } of trips) expect(sample.bookings.length, sample.title).toBeGreaterThanOrEqual(4);
  });

  it('every booking passes the create schema, with nothing stripped', () => {
    for (const trip of trips) {
      for (const booking of bodiesOf(trip)) {
        const parsed = CreateBookingSchema.safeParse(booking);
        expect(parsed.success, `${trip.sample.title} / ${booking.title}: ${parsed.error?.message}`).toBe(true);
        expect(parsed.data, booking.title).toEqual(booking);   // toEqual: every key given comes back, unchanged
        for (const s of booking.segments) {
          expect(SegmentDetailsSchemas[s.kind].parse(s.details ?? {}), booking.title).toEqual(s.details ?? {});
        }
      }
    }
  });

  it('every segment falls inside its trip\'s dates', () => {
    for (const trip of trips) {
      const { start_date: from, end_date: to } = trip.body;
      for (const b of bodiesOf(trip)) {
        for (const s of b.segments) {
          for (const date of [s.start_date, s.end_date].filter(Boolean)) {
            expect(date >= from && date <= to, `${b.title} ${date}`).toBe(true);
          }
        }
      }
    }
  });

  it('the future trip shows several zones and map markers, and every booking type', () => {
    const segments = futureBookings.flatMap((b) => b.segments);
    expect(new Set(segments.flatMap((s) => [s.start_tz, s.end_tz]).filter(Boolean)).size).toBeGreaterThanOrEqual(2);
    expect(segments.filter((s) => s.start_place?.lat != null && s.start_place?.lng != null).length).toBeGreaterThanOrEqual(3);
    expect(new Set(futureBookings.map((b) => b.type))).toEqual(new Set(['flight', 'stay', 'transport', 'car', 'activity', 'tour']));
  });

  it('the future trip has a return flight: one booking, two flights with numbers, seats and check-in', () => {
    const flight = futureBookings.find((b) => b.type === 'flight' && b.segments.length === 2);
    expect(flight).toBeDefined();
    for (const s of flight.segments) {
      expect(s.kind).toBe('flight');
      expect(s.start_time).toMatch(/^\d\d:\d\d$/);
      expect(s.details).toMatchObject({ flight_number: expect.any(String), seat: expect.any(String), checkin_opens: expect.any(String) });
    }
    expect(flight.segments[0].start_place.name).toBe(flight.segments[1].end_place.name);   // home where it set out
  });

  it('the tour has a timed joining meeting, three date-only stays with city and hotel, a flight and a date-only transfer', () => {
    const kinds = (kind) => tour.segments.filter((s) => s.kind === kind);
    expect(tour.segments[0]).toMatchObject({ kind: 'activity', start_time: expect.any(String) });
    expect(kinds('stay')).toHaveLength(3);
    for (const s of kinds('stay')) {
      expect(s).toMatchObject({ end_date: expect.any(String), start_place: { name: expect.any(String), city: expect.any(String) } });
      expect([s.start_time, s.end_time]).toEqual([undefined, undefined]);
    }
    expect(kinds('flight')).toHaveLength(1);
    expect(kinds('flight')[0]).toMatchObject({ start_time: expect.any(String), end_time: expect.any(String) });
    expect(kinds('transport')).toHaveLength(1);
    expect([kinds('transport')[0].start_time, kinds('transport')[0].end_time]).toEqual([undefined, undefined]);
  });

  it('the tour\'s stays cover consecutive nights, with no gap or overlap', () => {
    const stays = tour.segments.filter((s) => s.kind === 'stay');
    for (let i = 1; i < stays.length; i++) expect(stays[i].start_date, `stay ${i}`).toBe(stays[i - 1].end_date);
    for (const s of stays) expect(s.end_date > s.start_date).toBe(true);
  });

  it('the tour\'s day lines are on several days, each inside the booking', () => {
    const first = tour.segments[0].start_date;
    const last = tour.segments.flatMap((s) => [s.start_date, s.end_date]).filter(Boolean).sort().at(-1);
    const span = daysBetween(first, last);
    expect(tour.days.length).toBeGreaterThanOrEqual(3);
    for (const { offset } of tour.days) expect(offset >= 0 && offset <= span, `offset ${offset} of ${span}`).toBe(true);
  });

  // Nothing may set off a push, a reminder or a zone change on dev by itself:
  // the longest lead window is 7 days and the upcoming window 30 (#731)
  it('is safe on dev: no trip covers today or tomorrow, and every segment and check-in is past or over 30 days ahead', () => {
    for (const trip of trips) {
      const { sample, body } = trip;
      const covers = (offset) => daysFromToday(body.start_date) <= offset && daysFromToday(body.end_date) >= offset;
      expect(covers(0) || covers(1), sample.title).toBe(false);
      expect(daysFromToday(body.start_date) < 0 || daysFromToday(body.start_date) > 31, sample.title).toBe(true);
      for (const b of bodiesOf(trip)) {
        for (const s of b.segments) {
          for (const date of [s.start_date, s.details?.checkin_opens?.slice(0, 10)].filter(Boolean)) {
            const d = daysFromToday(date);
            // a local date a day either side covers any zone offset
            expect(d < -1 || d > 31, `${b.title} ${date}`).toBe(true);
          }
        }
      }
    }
  });

  it('one booking is a draft as if emailed, with booking and segment review flags the server accepts (#731, #768)', () => {
    const drafts = trips.flatMap(({ sample }) => sample.bookings.filter((b) => b.draft));
    expect(drafts).toHaveLength(1);
    const [draft] = drafts;
    const { booking, segments } = draft.draft.flags;
    expect(BookingReviewFlagsSchema.parse(booking)).toEqual(booking);
    expect(segments).toHaveLength(draft.segments.length);
    expect(booking.length + segments.flat().length).toBeGreaterThanOrEqual(2);
    segments.forEach((flags, i) => {
      expect(SegmentReviewFlagsSchema.parse(flags)).toEqual(flags);
      for (const f of flags) expect(flagFitsKind(f.field, draft.segments[i].kind), f.field).toBe(true);
    });
  });

  // #759: the Tokyo sample shows the transport seat and coach, and one gap notice
  it('the airport train has a seat and coach', () => {
    const train = futureBookings.find((b) => b.title === 'Airport train to Kansai');
    expect(train.segments[0]).toMatchObject({ kind: 'transport', details: { seat: '12A', coach: '7' } });
  });

  it('the Shinjuku hotel ends on day 3, leaving night 3 as the one uncovered night', () => {
    const { start_date: tripStart, end_date: tripEnd } = future.body;
    const shinjuku = futureBookings.find((b) => b.title === 'Hotel in Shinjuku');
    expect(daysBetween(tripStart, shinjuku.segments[0].end_date)).toBe(3);
    // The spec's night rule: a confirmed stay's nightsCovered, or a flight or
    // transport under way over the night (its start date <= night < its end date)
    const confirmed = futureBookings.filter((b) => !future.sample.bookings.find((s) => s.title === b.title).draft);
    const segments = confirmed.flatMap((b) => b.segments);
    const covered = (night) => segments.some((s) => (s.kind === 'stay' && nightsCovered(s).includes(night))
      || (['flight', 'transport'].includes(s.kind) && s.end_date && s.start_date <= night && night < s.end_date));
    const uncovered = [];
    for (let i = 0; i < daysBetween(tripStart, tripEnd); i++) {
      const night = new Date(Date.parse(`${tripStart}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10);
      if (!covered(night)) uncovered.push(i);
    }
    expect(uncovered).toEqual([3]);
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
        for (const date of b.segments.flatMap((s) => [s.start_date, s.end_date]).filter(Boolean)) {
          expect(date >= body.start_date && date <= body.end_date, `${b.title} ${date}`).toBe(true);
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
