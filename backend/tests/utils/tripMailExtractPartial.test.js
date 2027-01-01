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
    expect(result.marker).toMatch(/shape_start=99 aaaaa 9999, 99:99aa aaa passes=flights filled=0 bookings=1 segments=1 dates_standin=1$/);
    expect(allLogs()).not.toMatch(/March|10:30/);
  });

  it('a stay with a readable end and no neighbour: the night before its end, the end kept without its time (I1)', async () => {
    const stay = { kind: 'stay', start_local: 'on arrival', end_local: '2026-12-18T11:00', start_place: { name: 'Sample Inn', city: 'Lisbon', country: 'PT' } };
    const result = await run(models({ bookings: [{ type: 'stay', title: 'Sample Inn', segments: [stay] }] }));
    const [{ booking, flags, unfiled }] = result.bookings;
    valid(booking);
    expect(booking.segments.map(when)).toEqual([['stay', '2026-12-17', null, '2026-12-18', null]]);
    expect(flags.segments[0]).toContainEqual(MISSING('start_date'));
    expect(flags.segments[0]).not.toContainEqual(MISSING('end_date'));
    expect(unfiled).toBeUndefined();   // not the received date: filed as usual
    expect(booking.notes).toBe('Time read: ends 11:00');   // M2: the clock the stand-in dropped
  });

  const RETURN_TEXT = 'Reference QZX4TP. EY 62 LHR AUH 1 March 2027 08:40 - 19:40. Return EY 61 AUH LHR arrives 10 March 2027 14:00.';
  const out = { kind: 'flight', start_local: '2027-03-01T08:40', end_local: '2027-03-01T19:40', details: { flight_number: 'EY 62', departure_airport: 'LHR', arrival_airport: 'AUH' } };
  const back = (start, end) => ({ kind: 'flight', start_local: start, end_local: end, details: { flight_number: 'EY 61', departure_airport: 'AUH', arrival_airport: 'LHR' } });

  it('a flight with a readable end: its start is that end\'s day, never the previous leg\'s or the received date (I1)', async () => {
    const result = await run(models({ bookings: [{ type: 'flight', title: 'x', reference: 'QZX4TP', segments: [out, back('soon', '2027-03-10T14:00')] }] }), { text: RETURN_TEXT });
    const [{ booking, unfiled }] = result.bookings;
    valid(booking);
    expect(booking.segments.map(when)).toEqual([
      ['EY 62', '2027-03-01', '08:40', '2027-03-01', '19:40'],
      ['EY 61', '2027-03-10', null, '2027-03-10', null],
    ]);
    expect(unfiled).toBeUndefined();
    const lone = await run(models({ bookings: [{ type: 'flight', title: 'x', segments: [back('TBC', '2027-03-10T14:00')] }] }), { text: RETURN_TEXT });
    expect(lone.bookings[0].booking.segments.map(when)).toEqual([['EY 61', '2027-03-10', null, '2027-03-10', null]]);
    expect(lone.bookings[0].unfiled).toBeUndefined();
  });

  it('a stay after a flight takes the flight\'s landing day when that is before its last night; else the night before its end (I1)', async () => {
    const stay = (end) => ({ kind: 'stay', start_local: 'on arrival', end_local: end, start_place: { name: 'Sample Inn', city: 'Abu Dhabi', country: 'AE' } });
    const reply = (end) => ({ bookings: [{ type: 'other', title: 'Trip', reference: 'QZX4TP', segments: [out, stay(end)] }] });
    const r1 = await run(models(reply('2027-03-05')), { text: RETURN_TEXT });
    expect(r1.bookings[0].booking.segments.map(when)[1]).toEqual(['stay', '2027-03-01', null, '2027-03-05', null]);
    const r2 = await run(models(reply('2027-03-01')), { text: RETURN_TEXT });
    // the landing day is after the last night (end − 1): the last night, which sorts before the flight
    expect(r2.bookings[0].booking.segments.map(when)[0]).toEqual(['stay', '2027-02-28', null, '2027-03-01', null]);
  });

  it('a first segment on a received-date stand-in leaves the booking unfiled (I1)', async () => {
    const result = await run(models(reply(TIME_ONLY), timeout()));
    expect(result.bookings[0].unfiled).toBe(true);
  });

  it('the clocks a stand-in drops are kept in the notes, one line per segment (M2)', async () => {
    const result = await run(models(reply(TIME_ONLY), timeout()));
    expect(result.bookings[0].booking.notes.split('\n')).toEqual([
      'Time read: 21:05, ends 07:10 (XQ 301)', 'Time read: 09:20, ends 21:40 (XQ 845)',
      'Time read: 23:15, ends 02:35 (XQ 846)', 'Time read: 08:00, ends 12:45 (XQ 302)',
    ]);
    for (const s of result.bookings[0].booking.segments) expect(s.start_time).toBeNull();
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

describe('the model\'s provider on a saved booking', () => {
  it('has its whitespace collapsed, in the provider and the title built from it', async () => {
    const car = { type: 'car', title: 'Car', provider: 'Example\n\n  Cars', reference: 'QZX4TP', start_local: '2027-01-14T10:00', end_local: '2027-01-17T09:00', start_place: { name: 'Desk', city: 'Lisbon', country: 'PT' } };
    const result = await run(models(car));
    const [{ booking }] = result.bookings;
    expect(booking.provider).toBe('Example Cars');
    expect(booking.title).not.toMatch(/\s{2}|\n/);
    expect(booking.title).toContain('Example Cars');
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

  it('a guessed type of other and a stand-in date together is no booking: the plain draft instead (I4)', async () => {
    const newsletter = await extractBookings({ subject: 'Summer sale!', text: 'Big summer sale on hotels in London. 20% off.', receivedAt: RECEIVED },
      { ollama: models({ type: 'promotion', title: 'Summer sale', start_place: { name: 'London' } }) });
    expect(newsletter.method).toBe('none');
    const listed = await run(models({ bookings: [{ title: 'Offer', segments: [{ kind: 'other', start_local: 'soon', start_place: { name: 'Sample Hall' } }] }] }));
    expect(listed.method).toBe('none');
    // a type its segments give (activity) is no guess of other: kept
    const kept = await run(models({ bookings: [{ type: 'promo', title: 'Tour', segments: [{ kind: 'activity', start_local: 'TBC', start_place: { name: 'Harbour tour' } }] }] }));
    expect(kept.method).toBe('model');
    expect(kept.bookings[0].booking.type).toBe('activity');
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

describe('which references merge (I3)', () => {
  const two = (ref, text) => run(models({ bookings: [
    { type: 'activity', title: 'Alpha', reference: ref, start_local: '2027-03-03T10:00', start_place: { name: 'Alpha' } },
    { type: 'activity', title: 'Beta', reference: ref, start_local: '2027-04-09T10:00', start_place: { name: 'Beta' } },
  ] }), { text });

  it.each(['HOTEL', 'FLIGHT', 'TICKET', 'ROOM', 'BOOKING', 'RESERVATION', 'ORDER'])('a word like %s never merges', async (word) => {
    const result = await two(word, `${word} Alpha 3 March 2027. ${word} Beta 9 April 2027.`);
    expect(result.bookings).toHaveLength(2);
  });

  it('a reference printed only inside a longer number, or only in small letters, never merges', async () => {
    expect((await two('34567', 'Call 0123456789. Alpha 3 March 2027. Beta 9 April 2027.')).bookings).toHaveLength(2);
    expect((await two('ABCDEF', 'Your code abcdef. Alpha 3 March 2027.')).bookings).toHaveLength(2);
  });

  it.each(['BOOKING CONFIRMATION', 'BOOKINGCONFIRMATION', 'YOUR ITINERARY', 'E TICKET RECEIPT'])('a letters-only key is never matched across spaces: %s keeps the bookings apart', async (ref) => {
    const result = await two(ref, 'BOOKING CONFIRMATION. YOUR ITINERARY. E TICKET RECEIPT. Alpha 3 March 2027. Beta 9 April 2027.');
    expect(result.bookings).toHaveLength(2);
  });

  it('a whole printed token merges, spaced or not, and an all-capitals one printed so', async () => {
    expect((await two('QZX4TP', 'Ref: QZX 4TP. Alpha and Beta.')).bookings).toHaveLength(1);
    expect((await two('abcdef', 'Reference ABCDEF. Alpha and Beta.')).bookings).toHaveLength(1);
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
    expect(result.marker).toMatch(/method=none reason=model-no-booking .*kept=provider,reference,notes kept_lines=4 passes=flights bookings=1 segments=1 segment_dropped=4$/);
    expect(allLogs()).not.toMatch(/XQ ?\d|QZX4TP|MAN|Example Airways/);
  });

  it('a salvaged reference must look like one and be printed as a token; a provider\'s whitespace is collapsed (M1)', async () => {
    const result = await extractBookings({ subject: 'Thank you', text: 'Thank you for booking with us.', receivedAt: RECEIVED },
      { ollama: models({ bookings: [{ type: 'flight', provider: 'Example\n  Air', reference: 'Thank you', segments: [{ kind: 'jet' }] }] }) });
    expect(result.method).toBe('none');
    const [{ booking }] = result.bookings;
    expect(booking.provider).toBe('Example Air');
    expect(booking).not.toHaveProperty('reference');
  });

  it('a spaced capitals phrase is never a salvaged reference; a spaced one with a digit is', async () => {
    const salvage = (ref, text) => extractBookings({ subject: 'Thanks', text, receivedAt: RECEIVED },
      { ollama: models({ bookings: [{ type: 'journey', reference: ref, segments: [{ kind: 'jet' }] }] }) });
    const phrase = await salvage('BOOKING CONFIRMATION', 'BOOKING CONFIRMATION for your trip.');
    expect(phrase.bookings[0].booking).not.toHaveProperty('reference');
    const spaced = await salvage('QZX4TP', 'Reference QZX 4TP for your trip.');
    expect(spaced.bookings[0].booking.reference).toBe('QZX4TP');
  });

  it('kept_lines counts the lines kept after the notes cut (M3)', async () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ start_local: '21:05', details: { flight_number: `XQ ${100 + i}`, departure_airport: 'MAN', arrival_airport: 'DOH' } }));
    const result = await run(models({ bookings: [{ type: 'journey', segments: many }] }));
    const lines = result.bookings[0].booking.notes.split('\n').length;
    expect(result.marker).toMatch(new RegExp(` kept_lines=${lines} `));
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
