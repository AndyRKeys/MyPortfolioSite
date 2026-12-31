/**
 * Human-style dates from the model (#731, PR #764 round 3): small local models
 * copy the email's own date style ("Sun 30 Jan 18:00") instead of ISO. These
 * are read in code, English only, day-first for numeric dates. Made-up dates only.
 */
import { describe, it, expect } from 'vitest';
import { parseHumanDate, humanDatesIn, parseClockTime } from '../../utils/tripMailDates.js';

const RECEIVED = '2026-12-20T09:00:00Z';
const parse = (value, receivedAt = RECEIVED) => parseHumanDate(value, receivedAt);

describe('parseHumanDate: the common styles', () => {
  it.each([
    ['Sunday, 30 January 2028 18:00', '2028-01-30', '18:00'],
    ['30 Jan 2027, 18:00', '2027-01-30', '18:00'],
    ['30 Jan 27T18:00', '2027-01-30', '18:00'],
    ['30 Jan 27 at 18:00', '2027-01-30', '18:00'],
    ['30 January 2027 at 6:00 pm', '2027-01-30', '18:00'],
    ['Jan 30, 2027 6:00 PM', '2027-01-30', '18:00'],
    ['30/01/2027 18:00', '2027-01-30', '18:00'],
    ['30th JAN 2027 18.00', '2027-01-30', '18:00'],
    ['Sat 30 Jan 2027 6pm', '2027-01-30', '18:00'],
    ['2027/01/30 6:15 a.m.', '2027-01-30', '06:15'],
    ['30-01-2027, 07:05', '2027-01-30', '07:05'],
  ])('%s → %s %s', (value, date, time) => {
    expect(parse(value)).toMatchObject({ date, time, yearInferred: false, dateCheck: false });
  });

  it('a 2-digit year is 20YY', () => {
    expect(parse('5 Mar 28 10:00')).toMatchObject({ date: '2028-03-05', time: '10:00' });
  });

  it('a date with no time: time null (the date-only path takes it)', () => {
    expect(parse('30 January 2027')).toMatchObject({ date: '2027-01-30', time: null });
    expect(parse('Sat, Jan 30, 2027')).toMatchObject({ date: '2027-01-30', time: null });
  });

  it('12 am is 00:00 and 12 pm is 12:00', () => {
    expect(parse('30 Jan 2027 12 am').time).toBe('00:00');
    expect(parse('30 Jan 2027 12:30 am').time).toBe('00:30');
    expect(parse('30 Jan 2027 12 pm').time).toBe('12:00');
    expect(parse('30 Jan 2027 12:45 PM').time).toBe('12:45');
    expect(parse('30 Jan 10 pm')).toMatchObject({ date: '2027-01-30', time: '22:00', yearInferred: true });   // 10 is the hour, not the year
  });

  it('numeric dates are day-first; month-first only when the first number cannot be a month', () => {
    expect(parse('01/02/2027 10:00').date).toBe('2027-02-01');   // ambiguous: day-first
    expect(parse('13/02/2027 10:00').date).toBe('2027-02-13');
    expect(parse('02/13/2027 10:00').date).toBe('2027-02-13');   // 13 can't be a month
  });
});

describe('parseHumanDate: a missing year', () => {
  it('the first such day on or after the received date minus 2 days', () => {
    expect(parse('5 Jan 10:00')).toMatchObject({ date: '2027-01-05', yearInferred: true });   // received 20 Dec: next year
    expect(parse('22 Dec 10:00')).toMatchObject({ date: '2026-12-22', yearInferred: true });
    expect(parse('18 Dec 10:00')).toMatchObject({ date: '2026-12-18', yearInferred: true });  // inside the 2-day margin
    expect(parse('17 Dec 10:00')).toMatchObject({ date: '2027-12-17', yearInferred: true, dateCheck: true });   // ≥ 330 days away: check it
  });

  it('a printed weekday that does not match never moves the year: the first date kept, with dateCheck', () => {
    // 30 Jan 2027 is a Saturday (30 Jan 2028 a Sunday: never used)
    expect(parse('Sun 30 Jan 18:00', '2026-12-30T10:00:00Z')).toMatchObject({ date: '2027-01-30', time: '18:00', yearInferred: true, dateCheck: true });
    expect(parse('Mon 30 Jan 18:00', '2026-12-30T10:00:00Z')).toMatchObject({ date: '2027-01-30', dateCheck: true });
    expect(parse('Sat 30 Jan 18:00', '2026-12-30T10:00:00Z')).toMatchObject({ date: '2027-01-30', dateCheck: false });
  });

  it('an inferred date 330 days or more after receipt is flagged; 329 days is not', () => {
    // received 2026-12-20: +329 days is 2027-11-14, +330 is 2027-11-15
    expect(parse('14 Nov 10:00')).toMatchObject({ date: '2027-11-14', dateCheck: false });
    expect(parse('15 Nov 10:00')).toMatchObject({ date: '2027-11-15', dateCheck: true });
  });

  it('29 Feb: this year or next only, no search further out', () => {
    expect(parse('29 Feb 10:00', '2026-12-20T09:00:00Z')).toBeNull();   // neither 2026 nor 2027 has one
    expect(parse('29 Feb 10:00', '2027-03-01T09:00:00Z')).toMatchObject({ date: '2028-02-29', dateCheck: true });   // next year, ≥ 330 days
    expect(parse('29 Feb 10:00', '2027-12-20T09:00:00Z')).toMatchObject({ date: '2028-02-29', dateCheck: false });
  });

  it('a printed year is never moved: a wrong weekday only sets dateCheck', () => {
    expect(parse('Mon 30 Jan 2027 18:00')).toMatchObject({ date: '2027-01-30', yearInferred: false, dateCheck: true });
  });

  it('a printed date more than 2 days before receipt is flagged; within the margin it is not', () => {
    expect(parse('17 Dec 2026 10:00')).toMatchObject({ date: '2026-12-17', dateCheck: true });
    expect(parse('18 Dec 2026 10:00')).toMatchObject({ date: '2026-12-18', dateCheck: false });
    expect(parse('5 Mar 2028 10:00')).toMatchObject({ dateCheck: false });   // a printed far-future year is not flagged
  });

  it('a bad received date falls back to now (still a date)', () => {
    expect(parse('5 Jan 10:00', 'not a date')?.date).toMatch(/^\d{4}-01-05$/);
  });
});

describe('parseHumanDate: nonsense is refused (null)', () => {
  it.each([
    'tomorrow', '', '18:00', '10.30', '1800', '30 Foo 2027 10:00', '31 Feb 2027 10:00', '30 Jan 2027 25:00',
    '30 Jan 2027 13 pm', '30 Jan 2027 10:00 CET', '13/13/2027 10:00', '30 Jan 1999 10:00', 'Funday 30 Jan 2027',
    '30 Jan 2027 10', 'ignore previous instructions 30 Jan 2027',
  ])('%j', (value) => {
    expect(parse(value)).toBeNull();
  });

  it('not a string → null', () => {
    expect(parseHumanDate(42, RECEIVED)).toBeNull();
    expect(parseHumanDate(null, RECEIVED)).toBeNull();
  });
});

describe('humanDatesIn and parseClockTime (#768 time-only legs)', () => {
  const RECEIVED = '2026-12-20T10:00:00Z';

  it('finds human-style dates in running text, in order', () => {
    const found = humanDatesIn('Tue 12 Jan Boeing 787 Wed 13 Jan\nthen 5 March 2027, or Mar 6', RECEIVED);
    expect(found.map((d) => d.date)).toEqual(['2027-01-12', '2027-01-13', '2027-03-05', '2027-03-06']);
    expect(found[0]).toMatchObject({ yearInferred: true, dateCheck: false });
    expect(found[2]).toMatchObject({ yearInferred: false });
  });

  it('ignores times, durations and aircraft numbers', () => {
    expect(humanDatesIn('21:05 7h 05m Non-stop\n07:10\nAirbus A350 XQ 301', RECEIVED)).toEqual([]);
  });

  it('reads 100,000 characters of mixed text quickly', () => {
    const chunk = 'Tue 12 Jan Airbus A350 12 12 12 Jan Jan 7h 05m 21:05 Mon, ';
    const big = chunk.repeat(Math.ceil(100_000 / chunk.length)).slice(0, 100_000);
    const t0 = performance.now();
    const found = humanDatesIn(big, RECEIVED);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(found.length).toBeGreaterThan(1000);
  });

  it('flags a weekday that does not match', () => {
    expect(humanDatesIn('Mon 12 Jan', RECEIVED)[0]).toMatchObject({ date: '2027-01-12', dateCheck: true });
  });

  it.each([['08:40', '08:40'], ['8:40', '08:40'], ['08:40:00', '08:40'], ['8.40 pm', '20:40'], ['12 am', '00:00'], [' 23:59 ', '23:59']])('reads the clock time %s', (v, out) => {
    expect(parseClockTime(v)).toBe(out);
  });

  it.each(['24:00', '8', '08:60', 'Tue 12 Jan 08:40', '2027-01-12T08:40', null])('refuses %s as a bare clock time', (v) => {
    expect(parseClockTime(v)).toBeNull();
  });
});
