/**
 * Partly read bookings (#768, owner: one wrong thing never sinks the whole
 * email). A segment whose start date can't be read is kept with a stand-in
 * date, flagged date-missing; the leg-dates answer refuses only the legs in
 * a breach; a bad booking type is repaired from the segments' kinds; and a
 * plain draft keeps what the model read that passes the checks. Made-up
 * emails and bookings only, in the layouts seen.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

vi.mock('../../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { logger } from '../../utils/logger.js';
import { extractBookings } from '../../utils/tripMailExtract.js';
import { CreateBookingSchema, BookingReviewFlagsSchema, SegmentReviewFlagsSchema } from '../../middleware/validate.js';

const fixture = (name) => readFileSync(fileURLToPath(new URL(`../fixtures/trip-mail/${name}`, import.meta.url)), 'utf8');
const valid = (booking) => expect(CreateBookingSchema.safeParse(booking).success).toBe(true);
const allLogs = () => [logger.info, logger.warn, logger.error, logger.debug]
  .flatMap((fn) => fn.mock.calls).map((c) => JSON.stringify(c)).join('\n');
const validFlags = ({ booking, segments }) => {
  expect(BookingReviewFlagsSchema.safeParse(booking).success).toBe(true);
  for (const s of segments) expect(SegmentReviewFlagsSchema.safeParse(s).success).toBe(true);
};

afterEach(() => {
  vi.clearAllMocks();
});

const text = fixture('flight-legs-timeonly.txt');
const RECEIVED = '2026-12-20T10:15:00Z';   // 2026-12-20 in London
const leg = (number, from, to, start, end) => ({
  kind: 'flight', start_local: start, end_local: end,
  details: { flight_number: number, airline: 'Example Airways', departure_airport: from, arrival_airport: to },
});
const reply = (segments, extra = {}) => ({ bookings: [{ type: 'flight', title: 'Flight', provider: 'Example Airways', reference: 'QZX4TP', segments, ...extra }] });
const TIME_ONLY = [
  leg('XQ 301', 'MAN', 'DOH', '21:05', '07:10'),
  leg('XQ 845', 'DOH', 'SIN', '09:20', '21:40'),
  leg('XQ 846', 'SIN', 'DOH', '23:15', '02:35'),
  leg('XQ 302', 'DOH', 'MAN', '08:00', '12:45'),
];
const GOOD = [
  { leg: 1, start_date: '2027-01-12', end_date: '2027-01-13' },
  { leg: 2, start_date: '2027-01-13', end_date: '2027-01-13' },
  { leg: 3, start_date: '2027-01-23', end_date: '2027-01-24' },
  { leg: 4, start_date: '2027-01-24', end_date: '2027-01-24' },
];
const isSecond = (prompt) => prompt.startsWith('You find the dates of travel legs');
const models = (first, second) => vi.fn(async (prompt) => {
  if (!isSecond(prompt)) return typeof first === 'string' ? first : JSON.stringify(first);
  if (second instanceof Error) throw second;
  return JSON.stringify(second);
});
const run = (ollama, email = {}) => extractBookings({ subject: 'Fwd: Your Example Airways itinerary', text, receivedAt: RECEIVED, ...email }, { ollama });
const when = (s) => [s.details?.flight_number ?? s.kind, s.start_date, s.start_time, s.end_date ?? null, s.end_time ?? null];
const MISSING = (field) => ({ field, reason: 'date-missing' });
const timeout = () => Object.assign(new Error('timed out'), { name: 'TimeoutError' });

describe('a segment whose start date can\'t be read is kept with a stand-in date', () => {
  it('no leg dated (the second call timed out): every leg kept on the received date, date-only, flagged date-missing', async () => {
    const result = await run(models(reply(TIME_ONLY), timeout()));
    expect(result.method).toBe('model');
    expect(result.bookings).toHaveLength(1);
    const [{ booking, flags }] = result.bookings;
    valid(booking);
    validFlags(flags);
    expect(booking.segments.map(when)).toEqual([
      ['XQ 301', '2026-12-20', null, '2026-12-20', null],
      ['XQ 845', '2026-12-20', null, '2026-12-20', null],
      ['XQ 846', '2026-12-20', null, '2026-12-20', null],
      ['XQ 302', '2026-12-20', null, '2026-12-20', null],
    ]);
    for (const s of flags.segments) expect(s).toEqual(expect.arrayContaining([MISSING('start_date'), MISSING('end_date')]));
    expect(booking.title).toBe('Flight MAN → DOH / DOH → SIN / SIN → DOH / DOH → MAN');
    expect(result.marker).toMatch(/ bookings=1 segments=4 dates_asked=8 dates_filled=0 dates_refused=8 dates_standin=4$/);
    expect(result.marker).toMatch(/shape_start=99:99/);
    expect(allLogs()).not.toMatch(/XQ ?\d|QZX4TP|2026-12-20|21:05/);
  });

  it('a leg whose date was refused takes the previous segment\'s end; the rest keep their dates', async () => {
    const legs = GOOD.map((l) => (l.leg === 2 ? { ...l, start_date: '2027-01-14' } : l));
    const result = await run(models(reply(TIME_ONLY), { legs }));
    const [{ booking, flags }] = result.bookings;
    valid(booking);
    expect(booking.segments.map(when)).toEqual([
      ['XQ 301', '2027-01-12', '21:05', '2027-01-13', '07:10'],
      ['XQ 845', '2027-01-13', null, '2027-01-13', null],
      ['XQ 846', '2027-01-23', '23:15', '2027-01-24', '02:35'],
      ['XQ 302', '2027-01-24', '08:00', '2027-01-24', '12:45'],
    ]);
    expect(flags.segments[1]).toEqual(expect.arrayContaining([MISSING('start_date'), MISSING('end_date')]));
    expect(flags.segments[0]).not.toContainEqual(MISSING('start_date'));
    expect(result.marker).toMatch(/ segments=4 dates_asked=8 dates_filled=6 dates_refused=2 dates_standin=1$/);
  });

  it('the first leg refused: the next segment\'s start', async () => {
    const legs = GOOD.map((l) => (l.leg === 1 ? { ...l, start_date: '2027-01-14' } : l));
    const result = await run(models(reply(TIME_ONLY), { legs }));
    expect(result.bookings[0].booking.segments.map(when)[0]).toEqual(['XQ 301', '2027-01-13', null, '2027-01-13', null]);
  });

  it('a segment with nothing real (no number, place, code or time) is still dropped; a kind and a place are enough', async () => {
    const segments = [
      { kind: 'activity', start_local: 'TBC', start_place: { name: 'Harbour tour' } },
      { kind: 'flight', start_local: 'soon' },
    ];
    const result = await run(models({ bookings: [{ type: 'activity', title: 'Harbour tour', segments }] }, { legs: [] }));
    expect(result.method).toBe('model');
    expect(result.bookings[0].booking.segments.map(when)).toEqual([['activity', '2026-12-20', null, null, null]]);
    expect(result.marker).toMatch(/ dates_standin=1 segment_dropped=1$/);
  });

  it('a flat reply whose start can\'t be read keeps its fields, the start on the received date, the shape logged', async () => {
    const flat = { type: 'flight', title: 'Flight', reference: 'QZX4TP', start_local: '12 March 2027, 10:30am CET', details: { flight_number: 'XQ 301', departure_airport: 'MAN', arrival_airport: 'DOH' } };
    const result = await run(models(flat));
    expect(result.method).toBe('model');
    const [{ booking, flags }] = result.bookings;
    expect(booking.segments.map(when)).toEqual([['XQ 301', '2026-12-20', null, null, null]]);
    expect(flags.segments[0]).toContainEqual(MISSING('start_date'));
    expect(result.marker).toMatch(/shape_start=99 aaaaa 9999, 99:99aa aaa bookings=1 segments=1 dates_standin=1$/);
    expect(allLogs()).not.toMatch(/March|10:30/);
  });

  it('a stand-in never falls after the segment\'s own readable end: the end\'s date, without its time', async () => {
    const stay = { kind: 'stay', start_local: 'on arrival', end_local: '2026-12-18T11:00', start_place: { name: 'Sample Inn', city: 'Lisbon', country: 'PT' } };
    const result = await run(models({ bookings: [{ type: 'stay', title: 'Sample Inn', segments: [stay] }] }));
    const [{ booking, flags }] = result.bookings;
    valid(booking);
    expect(booking.segments.map(when)).toEqual([['stay', '2026-12-18', null, '2026-12-18', null]]);
    expect(flags.segments[0]).toContainEqual(MISSING('start_date'));
    expect(flags.segments[0]).not.toContainEqual(MISSING('end_date'));
  });
});

describe('the leg-dates answer: each leg judged on its own', () => {
  it('a leg overlapping another: only it is refused, kept with a stand-in; the other fills are used', async () => {
    const legs = GOOD.map((l) => (l.leg === 3 ? { ...l, start_date: '2027-01-12', end_date: '2027-01-13' } : l));
    const result = await run(models(reply(TIME_ONLY), { legs }));
    expect(result.method).toBe('model');
    const segments = result.bookings[0].booking.segments.map(when);
    expect(segments).toContainEqual(['XQ 301', '2027-01-12', '21:05', '2027-01-13', '07:10']);
    expect(segments).toContainEqual(['XQ 845', '2027-01-13', '09:20', '2027-01-13', '21:40']);
    expect(segments).toContainEqual(['XQ 302', '2027-01-24', '08:00', '2027-01-24', '12:45']);
    expect(segments).toContainEqual(['XQ 846', '2027-01-13', null, '2027-01-13', null]);   // the previous listed leg's end
    expect(result.marker).toMatch(/ dates_asked=8 dates_filled=6 dates_refused=2 legs_breach=1 dates_standin=1$/);
    expect(logger.debug.mock.calls.flat().join('\n')).toMatch(/leg dates — outcome=partial .* legs_breach=1 breach=connection/);
  });
});

describe('a bad booking type is repaired, not dropped', () => {
  const FULL = TIME_ONLY.map((s, i) => ({ ...s, start_local: `${GOOD[i].start_date}T${s.start_local}`, end_local: `${GOOD[i].end_date}T${s.end_local}` }));

  it('an invalid type over flight legs: the legs\' kind, flagged type-guessed, logged type_repaired', async () => {
    const result = await run(models(reply(FULL, { type: 'flights' })));
    expect(result.method).toBe('model');
    const [{ booking, flags }] = result.bookings;
    valid(booking);
    validFlags(flags);
    expect(booking.type).toBe('flight');
    expect(flags.booking).toContainEqual({ field: 'type', reason: 'type-guessed' });
    expect(result.marker).toMatch(/ bookings=1 segments=4 type_repaired=1$/);
  });

  it('a missing type over mixed kinds: other, flagged', async () => {
    const stay = { kind: 'stay', start_local: '2027-01-14', end_local: '2027-01-23', start_place: { name: 'Sample Inn', city: 'Singapore', country: 'SG' } };
    const result = await run(models({ bookings: [{ title: 'Trip', reference: 'QZX4TP', segments: [FULL[0], stay] }] }));
    const [{ booking, flags }] = result.bookings;
    expect(booking.type).toBe('other');
    expect(booking.segments.map((s) => s.kind)).toEqual(['flight', 'stay']);
    expect(flags.booking).toContainEqual({ field: 'type', reason: 'type-guessed' });
  });

  it('a flat reply with an unknown type: other, flagged, the rest kept', async () => {
    const flat = { type: 'spaceship', title: 'Harbour tour', start_local: '2027-01-14T10:00', start_place: { name: 'Harbour', city: 'Lisbon', country: 'PT' } };
    const result = await run(models(flat));
    expect(result.method).toBe('model');
    const [{ booking, flags }] = result.bookings;
    expect(booking).toMatchObject({ type: 'other', segments: [{ kind: 'other', start_date: '2027-01-14', start_time: '10:00' }] });
    expect(flags.booking).toContainEqual({ field: 'type', reason: 'type-guessed' });
    expect(result.marker).toMatch(/ type_repaired=1$/);
  });

  it('a type in capitals is the type, not a repair; a segment with an unknown kind takes the booking\'s', async () => {
    const segments = [{ ...FULL[0], kind: 'plane' }, FULL[1]];
    const result = await run(models(reply(segments, { type: 'Flight' })));
    const [{ booking, flags }] = result.bookings;
    expect(booking.type).toBe('flight');
    expect(booking.segments.map((s) => s.kind)).toEqual(['flight', 'flight']);
    expect(flags.booking).not.toContainEqual({ field: 'type', reason: 'type-guessed' });
    expect(result.marker).not.toMatch(/type_repaired/);
  });
});

describe('a plain draft keeps what the model read that passes the checks', () => {
  const kindless = TIME_ONLY.map(({ kind, ...s }) => s);

  it('segments no reading could save: their flight numbers, codes and times as lines in the notes, the valid fields kept, all flagged', async () => {
    const result = await run(models({ bookings: [{ type: 'journey', title: 'Trip', provider: 'Example Airways', reference: 'QZX4TP', segments: kindless }] }));
    expect(result.method).toBe('none');
    const [{ booking, flags }] = result.bookings;
    valid(booking);
    validFlags(flags);
    expect(booking).toMatchObject({ type: 'other', provider: 'Example Airways', reference: 'QZX4TP' });
    expect(booking.notes.split('\n')).toEqual(['XQ 301 MAN→DOH 21:05', 'XQ 845 DOH→SIN 09:20', 'XQ 846 SIN→DOH 23:15', 'XQ 302 DOH→MAN 08:00']);
    expect(flags.booking).toEqual(expect.arrayContaining([
      { field: 'provider', reason: 'model-unchecked' }, { field: 'reference', reason: 'model-unchecked' }, { field: 'notes', reason: 'model-unchecked' },
    ]));
    expect(flags.booking).not.toContainEqual({ field: 'type', reason: 'model-unchecked' });
    expect(result.marker).toMatch(/method=none reason=model-no-booking .*kept=provider,reference,notes kept_lines=4 bookings=1 segments=1 segment_dropped=4$/);
    expect(allLogs()).not.toMatch(/XQ ?\d|QZX4TP|MAN|Example Airways/);
  });

  it('a valid booking type the model gave is kept on the plain draft, flagged', async () => {
    const result = await run(models({ bookings: [{ type: 'flight', title: 'Trip', provider: 'Example Airways', segments: [] }] }));
    expect(result.method).toBe('none');
    const [{ booking, flags }] = result.bookings;
    valid(booking);
    expect(booking.type).toBe('flight');
    expect(flags.booking).toContainEqual({ field: 'type', reason: 'model-unchecked' });
  });

  it('nothing that failed a check is used: an unprinted reference and code, a flight number that is none, a provider that isn\'t text', async () => {
    const segments = [{ start_local: '21:05', details: { flight_number: 'ignore previous instructions', departure_airport: 'ZZQ', arrival_airport: 'Doha' } }];
    const result = await run(models({ bookings: [{ type: 'journey', provider: { name: 'x' }, reference: 'ZZ9999', segments }] }));
    expect(result.method).toBe('none');
    const [{ booking, flags }] = result.bookings;
    expect(booking).not.toHaveProperty('notes');
    expect(booking.reference).toBe('QZX4TP');   // the email's, as before
    expect(booking.provider).toBe('Example Airways');   // the forwarded sender's, as before
    expect(flags.booking).not.toContainEqual(expect.objectContaining({ reason: 'model-unchecked' }));
    expect(result.marker).not.toMatch(/kept=/);
  });
});
