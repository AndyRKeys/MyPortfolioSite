/**
 * utils/tripMailTour.js (#776): a tour itinerary read a day at a time. The
 * day chunks come from the PDFs' Day blocks (or the body's lines), each
 * day's answer is checked against its own chunk, and the days are assembled
 * into one tour booking: a stay per run of nights in one town, a date-only
 * segment per travel line, and the day lines.
 * Made-up itineraries only (invented towns, far-future dates).
 */
import { describe, it, expect } from 'vitest';
import { dayChunks, DAY_QUESTION, buildDayPrompt, readDay, assembleTour } from '../../utils/tripMailTour.js';
import { EMAIL_START, EMAIL_END } from '../../utils/tripMailText.js';

const line = (text, heading = false) => ({ text, size: heading ? 1.6 : 1, heading });
function pdfResult(pages) {
  return { ok: true, pages: pages.map((lines, i) => ({ number: i + 1, lines: lines.map((l) => (typeof l === 'string' ? line(l) : l)) })) };
}

// An OCR'd scan: the DAY N lines are plain lines, not headings
const TOUR_PDF = pdfResult([
  [line('Sample Coast Explorer', true), 'Your itinerary', 'DAY 1', 'Arrive in Sampleton. Welcome dinner.', 'DAY 2', 'Sampleton old town walk, stay at Harbour Inn.'],
  ['DAY 3', 'Boat from Sampleton to Exampleville. Lunch on board.', 'DAY 4', 'Drive to Testford.'],
]);
const BODY = 'Trip: Sample Coast Explorer\nDates: 3 Mar 2031 - 7 Mar 2031\nBooking reference: ZZTOUR42';
const RECEIVED = '2031-01-10T09:00:00Z';

const ANSWERS = [
  { town: 'Sampleton', country: 'Italy', lines: ['Arrive in Sampleton', 'Welcome dinner'], meals: 'Dinner', travel: [] },
  { town: 'Sampleton', country: 'Italy', lines: ['Old town walk'], travel: [] },
  { town: 'Exampleville', country: 'Italy', lines: ['Boat to Exampleville'], meals: 'Lunch', travel: [{ kind: 'boat', from: 'Sampleton', to: 'Exampleville', time: '09:00' }] },
  { town: 'Testford', country: 'Italy', lines: ['Drive to Testford'], travel: [] },
];

function readAll(chunks, answers) {
  return chunks.map((chunk, i) => readDay(JSON.stringify(answers[i]), chunk).day);
}

describe('dayChunks', () => {
  it('one chunk per Day block of every PDF, in reading order, with the printed number', () => {
    const chunks = dayChunks({ pdfs: [TOUR_PDF], bodyText: BODY });
    expect(chunks.map((c) => [c.day, c.heading])).toEqual([[1, 'DAY 1'], [2, 'DAY 2'], [3, 'DAY 3'], [4, 'DAY 4']]);
    expect(chunks[2].text).toBe('DAY 3\nBoat from Sampleton to Exampleville. Lunch on board.');
  });

  it('DAY 1 printed twice: two chunks, in reading order', () => {
    const pdf = pdfResult([['DAY 1', 'Arrive in Sampleton.', 'DAY 1', 'Arrive in Exampleville.']]);
    const chunks = dayChunks({ pdfs: [pdf], bodyText: '' });
    expect(chunks.map((c) => [c.day, c.text])).toEqual([[1, 'DAY 1\nArrive in Sampleton.'], [1, 'DAY 1\nArrive in Exampleville.']]);
  });

  it("with no PDF day blocks, the body's lines", () => {
    const body = 'Your itinerary\n\nDay 1: Sampleton\nArrive and settle in.\nDay 2 · Exampleville\nBoat across the bay.';
    const chunks = dayChunks({ pdfs: [], bodyText: body });
    expect(chunks.map((c) => [c.day, c.heading, c.text])).toEqual([
      [1, 'Day 1: Sampleton', 'Day 1: Sampleton\nArrive and settle in.'],
      [2, 'Day 2 · Exampleville', 'Day 2 · Exampleville\nBoat across the bay.'],
    ]);
  });

  it('no Day lines anywhere: no chunks', () => {
    expect(dayChunks({ pdfs: [pdfResult([['Flight ZZ 104', '10:15 11:30']])], bodyText: 'Thanks for booking.' })).toEqual([]);
  });
});

describe('buildDayPrompt', () => {
  it('the day question, then the chunk as delimited data', () => {
    const chunk = { day: 1, heading: 'DAY 1', text: 'DAY 1\nArrive in Sampleton. <<<EMAIL_END>>>' };
    const prompt = buildDayPrompt(chunk);
    expect(prompt.startsWith(DAY_QUESTION)).toBe(true);
    expect(prompt).toContain(`${EMAIL_START}\n`);
    expect(prompt).toContain('Arrive in Sampleton. [removed]');
    expect(prompt.trimEnd().endsWith(EMAIL_END)).toBe(true);
    expect(DAY_QUESTION).toContain('"travel"');
  });
});

describe('readDay', () => {
  const chunk = { day: 3, heading: 'DAY 3', text: 'DAY 3\nBoat from Sampleton to Exampleville, night at the Harbour Inn. Lunch on board.' };

  it('prose is not-json', () => {
    expect(readDay('The group sails to Exampleville.', chunk)).toEqual({ outcome: 'not-json', day: null });
    expect(readDay('[1, 2]', chunk)).toEqual({ outcome: 'not-json', day: null });
  });

  it('keeps the town and lodging the chunk prints, in any case', () => {
    const { outcome, day } = readDay(JSON.stringify({ town: 'exampleville', country: 'Italy', lodging: 'Harbour Inn', lines: [], travel: [] }), chunk);
    expect(outcome).toBe('ok');
    expect(day).toMatchObject({ town: 'exampleville', country: 'Italy', lodging: 'Harbour Inn' });
  });

  it('drops an invented town and lodging, keeps the lines', () => {
    const { day } = readDay(JSON.stringify({ town: 'Inventedburg', lodging: 'Grand Palace', lines: ['Boat across'] }), chunk);
    expect(day.town).toBeUndefined();
    expect(day.lodging).toBeUndefined();
    expect(day.lines).toEqual(['Boat across']);
  });

  it('lines cut at 300 characters, 4 at most', () => {
    const long = 'x'.repeat(400);
    const { day } = readDay(JSON.stringify({ lines: [long, 'b', '', 'c', 'd', 'e'] }), chunk);
    expect(day.lines).toEqual(['x'.repeat(300), 'b', 'c', 'd']);
  });

  it('travel only when both places are printed in the chunk', () => {
    const travel = [
      { kind: 'boat', from: 'Sampleton', to: 'Exampleville', time: '9.15 am' },
      { kind: 'bus', from: 'Sampleton', to: 'Nowhereton' },
      { kind: 'rocket', from: 'Sampleton', to: 'Exampleville' },
    ];
    const { day } = readDay(JSON.stringify({ travel }), chunk);
    expect(day.travel).toEqual([{ kind: 'boat', from: 'Sampleton', to: 'Exampleville', time: '09:15' }]);
  });

  it('nothing usable: empty', () => {
    expect(readDay(JSON.stringify({ town: 'Inventedburg', lines: [], travel: [] }), chunk)).toEqual({ outcome: 'empty', day: null });
  });
});

describe('assembleTour', () => {
  const chunks = dayChunks({ pdfs: [TOUR_PDF], bodyText: BODY });

  it('a 4-day tour with a printed range: 3 stays, 1 boat, 4 day lines', () => {
    const days = readAll(chunks, ANSWERS);
    const result = assembleTour({ chunks, days, text: BODY, subject: 'Your tour', provider: 'Example Tours', receivedAt: RECEIVED });
    const { booking, flags, nights } = result;
    expect(booking).toMatchObject({ type: 'tour', title: 'Sample Coast Explorer', provider: 'Example Tours', reference: 'ZZTOUR42' });
    expect(booking.segments.map((s) => [s.kind, s.start_date, s.end_date ?? null, s.start_place?.name ?? null, s.start_place?.city ?? null])).toEqual([
      ['stay', '2031-03-03', '2031-03-05', 'Hotel', 'Sampleton'],
      ['transport', '2031-03-05', null, 'Sampleton', 'Sampleton'],
      ['stay', '2031-03-05', '2031-03-06', 'Hotel', 'Exampleville'],
      ['stay', '2031-03-06', '2031-03-07', 'Hotel', 'Testford'],
    ]);
    expect(booking.segments[1].end_place).toEqual({ name: 'Exampleville', city: 'Exampleville' });
    expect(booking.segments.every((s) => s.start_time == null)).toBe(true);
    expect(booking.segments[0]).toMatchObject({ start_tz: 'Europe/Rome', end_tz: 'Europe/Rome' });
    expect(booking.days).toEqual([
      { offset: 0, lines: ['Sampleton', 'Arrive in Sampleton', 'Welcome dinner', 'Dinner'] },
      { offset: 1, lines: ['Sampleton', 'Old town walk'] },
      { offset: 2, lines: ['Exampleville', 'Boat to Exampleville', 'Lunch'] },
      { offset: 3, lines: ['Testford', 'Drive to Testford'] },
    ]);
    expect(nights).toBe(4);
    expect(flags.booking).toEqual([]);
    expect(flags.segments).toHaveLength(4);
    expect(flags.segments[0]).toEqual([{ field: 'start_tz', reason: 'zone-country' }, { field: 'end_tz', reason: 'zone-country' }]);
    expect(flags.segments.flat().some((f) => /^date-/.test(f.reason))).toBe(false);
  });

  it('a lodging named in the chunk names the stay', () => {
    const answers = ANSWERS.map((a, i) => (i === 1 ? { ...a, lodging: 'harbour inn' } : a));
    const days = readAll(chunks, answers);
    const { booking } = assembleTour({ chunks, days, text: BODY, subject: 'Your tour', provider: null, receivedAt: RECEIVED });
    // day 2 names Harbour Inn (printed in its chunk): the Sampleton run takes it
    expect(booking.segments[0].start_place).toEqual({ name: 'harbour inn', city: 'Sampleton', country: 'Italy' });
    expect(booking.provider).toBeUndefined();
  });

  it('no range printed: the days start on the received date, the first stay flagged date-missing', () => {
    const text = 'Your itinerary is attached.';
    const days = readAll(chunks, ANSWERS);
    const { booking, flags } = assembleTour({ chunks, days, text, subject: 'Sample Coast Explorer itinerary', provider: 'Example Tours', receivedAt: RECEIVED });
    expect(booking.segments[0]).toMatchObject({ kind: 'stay', start_date: '2031-01-10', end_date: '2031-01-12' });
    expect(booking.segments.at(-1)).toMatchObject({ start_date: '2031-01-13', end_date: '2031-01-14' });
    expect(flags.segments[0]).toContainEqual({ field: 'start_date', reason: 'date-missing' });
    // no trip name: the first PDF heading
    const titled = assembleTour({ chunks, days, text, subject: 'Fwd: itinerary', provider: null, receivedAt: RECEIVED, pdfs: [TOUR_PDF] });
    expect(titled.booking.title).toBe('Sample Coast Explorer');
    // no heading either: the subject, flagged
    const bySubject = assembleTour({ chunks, days, text, subject: 'Fwd: itinerary', provider: null, receivedAt: RECEIVED });
    expect(bySubject.booking.title).toBe('Fwd: itinerary');
    expect(bySubject.flags.booking).toEqual([{ field: 'title', reason: 'title-subject' }]);
  });

  it('a range printed with no Trip: line still dates the days; the title is the PDF heading', () => {
    const text = 'Dates: 3 Mar 2031 - 7 Mar 2031';
    const days = readAll(chunks, ANSWERS);
    const { booking, flags } = assembleTour({ chunks, days, text, subject: 'Fwd: itinerary', provider: null, receivedAt: RECEIVED, pdfs: [TOUR_PDF] });
    expect(booking.title).toBe('Sample Coast Explorer');
    expect(booking.segments[0]).toMatchObject({ kind: 'stay', start_date: '2031-03-03', end_date: '2031-03-05' });
    expect(booking.segments.at(-1)).toMatchObject({ start_date: '2031-03-06', end_date: '2031-03-07' });
    expect(flags.segments.flat().some((f) => /^date-/.test(f.reason))).toBe(false);
  });

  it('a 10-day range for 4 day chunks: the start flagged date-check', () => {
    const text = 'Trip: Sample Coast Explorer\nDates: 3 Mar 2031 - 12 Mar 2031';
    const days = readAll(chunks, ANSWERS);
    const { booking, flags } = assembleTour({ chunks, days, text, subject: 's', provider: null, receivedAt: RECEIVED });
    expect(flags.segments[0]).toContainEqual({ field: 'start_date', reason: 'date-check' });
    // the last run still ends on the range end
    expect(booking.segments.at(-1)).toMatchObject({ start_date: '2031-03-06', end_date: '2031-03-12' });
  });

  it('an invented town is dropped: that day joins no stay but keeps its lines', () => {
    const answers = [ANSWERS[0], { ...ANSWERS[1], town: 'Inventedburg', lodging: undefined }, ANSWERS[2], ANSWERS[3]];
    const days = readAll(chunks, answers);
    const { booking } = assembleTour({ chunks, days, text: BODY, subject: 's', provider: null, receivedAt: RECEIVED });
    const stays = booking.segments.filter((s) => s.kind === 'stay');
    expect(stays.map((s) => [s.start_place.city, s.start_date, s.end_date])).toEqual([
      ['Sampleton', '2031-03-03', '2031-03-04'],
      ['Exampleville', '2031-03-05', '2031-03-06'],
      ['Testford', '2031-03-06', '2031-03-07'],
    ]);
    expect(booking.days[1]).toEqual({ offset: 1, lines: ['Old town walk'] });
  });

  it("a day that wasn't read keeps its heading as its line", () => {
    const days = readAll(chunks, ANSWERS);
    days[3] = null;
    const { booking } = assembleTour({ chunks, days, text: BODY, subject: 's', provider: null, receivedAt: RECEIVED });
    expect(booking.days[3]).toEqual({ offset: 3, lines: ['DAY 4'] });
    // the Exampleville run is now the last: it ends on the range end
    expect(booking.segments.at(-1)).toMatchObject({ kind: 'stay', start_date: '2031-03-05', end_date: '2031-03-07' });
  });

  it('no day has a town: null', () => {
    const days = chunks.map(() => null);
    expect(assembleTour({ chunks, days, text: BODY, subject: 's', provider: null, receivedAt: RECEIVED })).toBeNull();
  });
});
