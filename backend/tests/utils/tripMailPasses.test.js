/**
 * The focused passes on a booking the single question read (#776,
 * utils/tripMailPasses.js): filling a flight leg's empty fields must never
 * move the legs it didn't change. Made-up itinerary only
 * (tests/fixtures/trip-mail/flight-legs-sameday.txt): two legs a day, the
 * second leg of each day on a stand-in date with no times.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

vi.mock('../../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { extractBookings } from '../../utils/tripMailExtract.js';
import { fillFlights } from '../../utils/tripMailPasses.js';
import { scoreEmail } from '../../utils/tripMailBench.js';

const text = readFileSync(fileURLToPath(new URL('../fixtures/trip-mail/flight-legs-sameday.txt', import.meta.url)), 'utf8');
const RECEIVED = '2026-12-20T10:15:00Z';
const leg = (number, from, to, start, end) => ({
  kind: 'flight', start_local: start, end_local: end, details: { flight_number: number, departure_airport: from, arrival_airport: to },
});
const REPLY = { bookings: [{ type: 'flight', title: 'Flight', provider: 'Example Airways', reference: 'QZX9AB', segments: [
  leg('XQ 101', 'MAN', 'AMS', '07:00', '09:20'), leg('XQ 203', 'AMS', 'CPH', '11:00', '12:30'),
  leg('XQ 204', 'CPH', 'AMS', '14:00', '15:30'), leg('XQ 102', 'AMS', 'MAN', '17:10', '17:30'),
] }] };
// legs 2 and 4 get dates the email never prints: refused, so each stands in on its neighbour's date, untimed
const DATES = { legs: [
  { leg: 1, start_date: '2027-01-12', end_date: '2027-01-12' }, { leg: 2, start_date: '2027-01-13', end_date: '2027-01-13' },
  { leg: 3, start_date: '2027-01-16', end_date: '2027-01-16' }, { leg: 4, start_date: '2027-01-17', end_date: '2027-01-17' },
] };
const models = (flights) => vi.fn(async (prompt) => {
  if (prompt.startsWith('You list the flight legs')) return JSON.stringify(flights);
  if (prompt.startsWith('You find the dates of travel legs')) return JSON.stringify(DATES);
  return JSON.stringify(REPLY);
});
const read = (ollama, passes) => extractBookings({ subject: 'Fwd: Your Example Airways itinerary', text, receivedAt: RECEIVED }, { ollama, passes });
const order = (result) => result.bookings[0].booking.segments.map((s) => s.details.flight_number);

afterEach(() => vi.clearAllMocks());

describe('filling a read flight booking never reorders the legs it kept', () => {
  it('the stand-in legs confirmed by date only: same legs, same order, as the single question', async () => {
    // the flights pass prints each stand-in leg's date but no time
    const flights = { legs: [{ flight_number: 'XQ 203', date: 'Tue 12 Jan' }, { flight_number: 'XQ 102', date: 'Sat 16 Jan' }] };
    const single = await read(models(flights), false);
    const multi = await read(models(flights), true);
    expect(order(single)).toEqual(['XQ 101', 'XQ 203', 'XQ 204', 'XQ 102']);
    expect(multi.marker).toMatch(/ passes=flights filled=2 /);
    expect(order(multi)).toEqual(order(single));
    // scored as the benchmark does, the single reading as the key: nothing lost
    const key = single.bookings.map((b) => b.booking);
    const score = scoreEmail(multi.bookings.map((b) => b.booking), key);
    for (const counts of Object.values(score.fields)) expect(counts.wrong + counts.missing).toBe(0);
  });

  it('the stand-in legs filled with their times: still in time order', async () => {
    const flights = { legs: [
      { flight_number: 'XQ 203', date: 'Tue 12 Jan', departs: '11:00', arrives: '12:30' },
      { flight_number: 'XQ 102', date: 'Sat 16 Jan', departs: '17:10', arrives: '17:30' },
    ] };
    const multi = await read(models(flights), true);
    expect(order(multi)).toEqual(['XQ 101', 'XQ 203', 'XQ 204', 'XQ 102']);
    expect(multi.bookings[0].booking.segments.map((s) => s.start_time)).toEqual(['07:00', '11:00', '14:00', '17:10']);
  });
});

describe('fillFlights', () => {
  const seg = (number, date, time, from, to) => ({
    kind: 'flight', title: number, start_date: date, start_time: time, start_tz: 'Europe/London', end_date: date, end_time: null, end_tz: 'Europe/London',
    details: { flight_number: number, departure_airport: from, arrival_airport: to },
  });
  const STANDIN = [{ field: 'start_date', reason: 'date-missing' }];
  const entry = (segments, flags) => ({ booking: { type: 'flight', title: 'Flight', segments }, flags: { booking: [], segments: flags } });

  it('an untimed stand-in confirmed on its own date keeps its place after its timed neighbour', () => {
    const e = entry([seg('XQ 101', '2027-01-12', '07:00', 'MAN', 'LHR'), seg('XQ 203', '2027-01-12', null, 'LHR', 'MAN')], [[], STANDIN]);
    const { bookings, filled } = fillFlights([e], [{ kind: 'flight', start_local: '2027-01-12', details: { flight_number: 'XQ 203' } }], text);
    expect(filled).toBe(1);
    expect(bookings[0].booking.segments.map((s) => s.details.flight_number)).toEqual(['XQ 101', 'XQ 203']);
    expect(bookings[0].flags.segments).toEqual([[], []]);
  });

  it('a stand-in moved to a later date goes after the legs before that date; the rest keep their order', () => {
    const e = entry([
      seg('XQ 101', '2027-01-12', '07:00', 'MAN', 'LHR'), seg('XQ 203', '2027-01-12', null, 'LHR', 'MAN'), seg('XQ 204', '2027-01-16', '14:00', 'MAN', 'LHR'),
    ], [[], STANDIN, []]);
    const { bookings } = fillFlights([e], [{ kind: 'flight', start_local: '2027-01-17', details: { flight_number: 'XQ 203' } }], '17 Jan 2027');
    expect(bookings[0].booking.segments.map((s) => [s.details.flight_number, s.start_date])).toEqual([
      ['XQ 101', '2027-01-12'], ['XQ 204', '2027-01-16'], ['XQ 203', '2027-01-17'],
    ]);
  });
  it('an end with no code and a fallback zone, filled from a block leg\'s airport: code, zone and city, the flag dropped', () => {
    const FALLBACK = { field: 'start_tz', reason: 'zone-fallback' };
    const model = { ...seg('XQ 481', '2031-01-13', '08:05', undefined, 'NRT'), start_place: { name: 'Milan' } };
    delete model.details.departure_airport;
    const e = entry([model], [[FALLBACK]]);
    // the block reader's leg: the code from the airport name in its column, never printed as a code
    const blockLeg = { kind: 'flight', start_local: '2031-01-13T08:05', start_place: { name: 'MXP', city: 'Milan' },
      details: { flight_number: 'XQ 481', departure_airport: 'MXP' } };
    const printed = 'Milan  Tokyo\nMalpensa International Airport  Narita International Airport\nXQ 481  13 Jan 2031';
    // not a layout leg: an unprinted code is never filled
    expect(fillFlights([e], [blockLeg], printed).filled).toBe(0);
    const { bookings, filled } = fillFlights([e], [blockLeg], printed, new Set([blockLeg]));
    expect(filled).toBeGreaterThan(0);
    const [s] = bookings[0].booking.segments;
    expect(s.details.departure_airport).toBe('MXP');
    expect(s.start_tz).toBe('Europe/Rome');
    expect(s.start_place.city).toBe('Milan');
    expect(bookings[0].flags.segments[0]).not.toContainEqual(FALLBACK);
    expect(bookings[0].flags.segments[0]).toContainEqual({ field: 'start_date', reason: 'layout-read' });
  });
  it('a block leg\'s code fills only an empty or fallback zone; a zone read from the email stays', () => {
    const blockLeg = { kind: 'flight', start_local: '2031-01-13T08:05', details: { flight_number: 'XQ 481', departure_airport: 'MXP', departure_airport_from: 'name' } };
    // no code and an offset zone read from the email (so a gap only by its missing time)
    const offset = { ...seg('XQ 481', '2031-01-13', null, undefined, 'NRT'), start_tz: 'Etc/GMT-1' };
    delete offset.details.departure_airport;
    const kept = fillFlights([entry([offset], [[{ field: 'start_tz', reason: 'zone-offset' }]])], [blockLeg], '', new Set([blockLeg]));
    const [s] = kept.bookings[0].booking.segments;
    expect(s.details.departure_airport).toBe('MXP');
    expect(s.start_tz).toBe('Etc/GMT-1');
    expect(kept.bookings[0].flags.segments[0]).toContainEqual({ field: 'start_tz', reason: 'zone-offset' });
  });

  it('a block leg\'s code from the city\'s only airport or a short name is flagged code-from-city when filled', () => {
    const blockLeg = { kind: 'flight', start_local: '2031-01-13T08:05', details: { flight_number: 'XQ 481', departure_airport: 'DBV', departure_airport_from: 'city' } };
    const model = seg('XQ 481', '2031-01-13', '08:05', undefined, 'DMK');
    delete model.details.departure_airport;
    const { bookings } = fillFlights([entry([model], [[{ field: 'start_tz', reason: 'zone-fallback' }]])], [blockLeg], '', new Set([blockLeg]));
    const [s] = bookings[0].booking.segments;
    expect(s.details).toEqual({ flight_number: 'XQ 481', departure_airport: 'DBV', arrival_airport: 'DMK' });
    expect(s.start_tz).toBe('Europe/Zagreb');
    expect(bookings[0].flags.segments[0]).toContainEqual({ field: 'details.departure_airport', reason: 'code-from-city' });
  });
});
