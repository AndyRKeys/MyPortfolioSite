/**
 * Airport codes read from a forwarded flight email, round 7 of PR #764
 * (#731): codes in columns, a bracket straight after a word, and currencies
 * that are never codes. Emails are made up.
 */
import { describe, it, expect } from 'vitest';
import { emailAirportCodes } from '../../utils/tripMailAirports.js';

const read = (text, subject = '') => emailAirportCodes(subject, text);

describe('emailAirportCodes: codes in columns', () => {
  it('two known codes alone on a line are a pair', () => {
    expect(read('Your flight\nEY 18\nLHR AUH\n21:30 08:35\n')).toMatchObject({ start: 'LHR', end: 'AUH', legsSeen: 1 });
  });

  it('two codes on a line with other words are not a column pair', () => {
    expect(read('We fly LHR AUH tonight')).toMatchObject({ start: null, end: null });
  });

  it('a stoplist or never-code word alone with a code is not a pair', () => {
    expect(read('THE AUH')).toMatchObject({ start: null, end: null });
    expect(read('LHR GBP')).toMatchObject({ start: null, end: null });
  });

  it('a time line then a code line, twice: the first and last codes are the ends', () => {
    const text = 'Depart\n14:35\nLPQ\nLuang Prabang\nArrive\n19:55\nSGN\nHo Chi Minh City\n';
    expect(read(text)).toMatchObject({ start: 'LPQ', end: 'SGN', legsSeen: 1 });
  });

  it('a time and code once is not a pair', () => {
    expect(read('Depart at\n14:35\nLPQ\n')).toMatchObject({ end: null });
  });

  it('two blocks of time and code lines are two legs', () => {
    const text = '14:35\nLPQ\n19:55\nSGN\n\nReturn flight\nPassenger details\nSeat 12A\nBaggage 20kg\nMeals\nNotes\nMore\nEven more\nLast\nFinal\nThe end\nTail\n'
      + '08:10\nSGN\n10:05\nLPQ\n';
    expect(read(text)).toMatchObject({ start: 'LPQ', end: 'SGN', legsSeen: 2 });
  });

  it('a bracketed code straight after a word counts: "INTERNATIONAL(LPQ)"', () => {
    const text = 'LUANG PRABANG INTERNATIONAL(LPQ) → TAN SON NHAT INTERNATIONAL(SGN)';
    expect(read(text)).toMatchObject({ start: 'LPQ', end: 'SGN' });
    expect(read('From: LUANG PRABANG INTERNATIONAL(LPQ)').strong).toContain('LPQ');
  });
});

describe('emailAirportCodes: currencies that are never codes (round 7)', () => {
  // all are airports in the table (minor ones): a price never names one
  it.each(['LAK', 'KHR', 'MMK', 'NPR', 'KRW', 'ISK', 'HUF', 'RON', 'BGN', 'UAH'])('%s in brackets is not a code', (cur) => {
    expect(read(`Total (${cur}) 1,200,000`)).toMatchObject({ start: null, end: null, strong: [] });
  });

  it('a price pair "LAK → KHR" is not a route', () => {
    expect(read('LAK → KHR rate')).toMatchObject({ start: null, end: null });
  });
});

describe('emailAirportCodes: column pairs need a time or code nearby (batch review)', () => {
  it.each(['HOT TUB', 'BIG FAN', 'SPA BAR', 'ASK BOB', 'HOT TUB\nEY 12', 'Relax\nSPA BAR\nOpen daily'])('a banner %j gives nothing', (text) => {
    expect(read(text)).toMatchObject({ start: null, end: null });
  });

  it('a codes line beside a times line still pairs, either side', () => {
    expect(read('LHR AUH\n21:30 08:35')).toMatchObject({ start: 'LHR', end: 'AUH' });
    expect(read('21:30\n\nLHR AUH')).toMatchObject({ start: 'LHR', end: 'AUH' });
  });

  it('a codes line beside another code line pairs', () => {
    expect(read('LHR AUH\nAUH BKK')).toMatchObject({ start: 'LHR', end: 'AUH', legsSeen: 2 });
  });

  it('a codes line three lines from a time does not pair', () => {
    expect(read('LHR AUH\nx\ny\n21:30')).toMatchObject({ start: null, end: null });
  });

  it('an arrow pair beats a column pair', () => {
    expect(read('LHR AUH\n21:30 08:35\nConnection DOH → BKK')).toMatchObject({ start: 'DOH', end: 'BKK' });
  });
});
