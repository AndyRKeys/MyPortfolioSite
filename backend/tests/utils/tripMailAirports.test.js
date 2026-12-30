/**
 * Airport codes read from a forwarded flight email in code (#731, PR #764;
 * the airport-code part of #770): utils/tripMailAirports.js. Emails are made up.
 */
import { describe, it, expect } from 'vitest';
import { emailAirportCodes, CODE_STOPLIST } from '../../utils/tripMailAirports.js';
import { lookupAirport } from '../../utils/airports.js';

const read = (text, subject = '') => emailAirportCodes(subject, text);

describe('emailAirportCodes: pairs', () => {
  it.each([
    ['LHR → AUH'], ['LHR -> AUH'], ['LHR - AUH'], ['LHR – AUH'], ['LHR — AUH'], ['LHR > AUH'],
    ['LHR to AUH'], ['LHR To AUH'], ['LHR/AUH'], ['LHR-AUH'], ['LHR ✈ AUH'],
  ])('"%s" gives departure and arrival', (route) => {
    expect(read(`Your trip\nEY20 ${route} 21:30\n`)).toMatchObject({ start: 'LHR', end: 'AUH', legsSeen: 1 });
  });

  it('a pair of bracketed codes: "(LHR) → (AUH)"', () => {
    expect(read('London (LHR) → (AUH) Abu Dhabi')).toMatchObject({ start: 'LHR', end: 'AUH', legsSeen: 1 });
  });

  it('times beside the separator: "LHR 21:30 → 08:35 AUH", "LHR 21:30 - 08:35 AUH"', () => {
    expect(read('EY20 LHR 21:30 → 08:35 AUH')).toMatchObject({ start: 'LHR', end: 'AUH', legsSeen: 1 });
    expect(read('EY20 LHR 21:30 - 08:35 AUH')).toMatchObject({ start: 'LHR', end: 'AUH', legsSeen: 1 });
  });

  it('a pair in the subject counts', () => {
    expect(read('Thank you for booking', 'Fwd: Booking confirmed LHR → AUH')).toMatchObject({ start: 'LHR', end: 'AUH' });
  });

  it('a return: the first pair is the outbound leg, and both legs are counted', () => {
    const text = 'Outbound\nLHR → AUH Sat 12 Mar\nReturn\nAUH → LHR Sun 20 Mar\nSummary: LHR → AUH';
    expect(read(text)).toEqual({ start: 'LHR', end: 'AUH', legsSeen: 2 });
  });

  it('a connection: the first pair, two legs', () => {
    expect(read('LHR → DOH → AUH')).toEqual({ start: 'LHR', end: 'DOH', legsSeen: 2 });
  });

  it('a pair with a code not in the table is not a pair', () => {
    expect(read('QQQ → ZZZ')).toEqual({ start: null, end: null, legsSeen: 0 });
  });

  it('a pair beats labels and bracketed codes earlier in the email', () => {
    const text = 'Arrival: Dubai (DXB)\nLHR → AUH';
    expect(read(text)).toMatchObject({ start: 'LHR', end: 'AUH' });
  });

  it('stoplist words make no pair with a dash, "to" or a slash', () => {
    expect(read('Open MON - FRI, pay the TAX to PAY, ADT/INF')).toEqual({ start: null, end: null, legsSeen: 0 });
  });

  it('an arrow pairs even a code that is also a word (Seattle, SEA)', () => {
    expect(read('SEA → LAX')).toMatchObject({ start: 'SEA', end: 'LAX' });
  });
});

describe('emailAirportCodes: labels and single codes', () => {
  it('names with bracketed codes: the first two in order', () => {
    const text = 'London Heathrow (LHR) 21:30\nAbu Dhabi [AUH] 08:35';
    expect(read(text)).toEqual({ start: 'LHR', end: 'AUH', legsSeen: 0 });
  });

  it('labels on the same line choose the ends, whatever the order', () => {
    const text = 'Arrival: Abu Dhabi AUH 08:35\nDeparture: London LHR 21:30';
    expect(read(text)).toMatchObject({ start: 'LHR', end: 'AUH' });
  });

  it('From … To on one line', () => {
    expect(read('Your flight EY20 from London LHR to Abu Dhabi AUH')).toMatchObject({ start: 'LHR', end: 'AUH' });
  });

  it('a label on another line does not count', () => {
    expect(read('Departure\nLHR\nArrival\nAUH')).toEqual({ start: null, end: null, legsSeen: 0 });
  });

  it('a terminal marks a code: "LHR T3", "AUH Terminal 1"', () => {
    expect(read('LHR T3 21:30\nAUH Terminal 1 08:35')).toMatchObject({ start: 'LHR', end: 'AUH' });
  });

  it('one labelled end and a bracketed other: the label wins its end, the other fills the rest', () => {
    expect(read('Abu Dhabi (AUH)\nDeparts: London LHR')).toMatchObject({ start: 'LHR', end: 'AUH' });
  });

  it('the model smoke check\'s email (From: … (LHR), Terminal 5 / To: … (LIS))', () => {
    const text = 'Flight EX 1234\nFrom: London Heathrow (LHR), Terminal 5\nTo: Lisbon Humberto Delgado (LIS), Terminal 1';
    expect(read(text)).toEqual({ start: 'LHR', end: 'LIS', legsSeen: 0 });
  });

  it('a bare code with no pattern is not used', () => {
    expect(read('Your flight LHR AUH')).toEqual({ start: null, end: null, legsSeen: 0 });
  });
});

describe('emailAirportCodes: the stoplist', () => {
  it('lists upper-case words that are also codes in the table', () => {
    for (const word of ['THE', 'PAY', 'TAX', 'FEE', 'VAT', 'MAX', 'SEA', 'MON', 'JAN']) expect(CODE_STOPLIST.has(word)).toBe(true);
    expect(lookupAirport('PAY')).not.toBeNull();   // the reason it is listed
  });

  it('THE, PAY, ADT and EUR are not codes on a label line', () => {
    const text = 'From THE desk: PAY to EUR 120 ADT\nDeparture PAY\nArrival THE';
    expect(read(text)).toEqual({ start: null, end: null, legsSeen: 0 });
  });

  it('a stoplist word in brackets is a code, if the table has it', () => {
    expect(lookupAirport('PAY')).not.toBeNull();
    expect(read('Pay airport (PAY)\nLondon (LHR)')).toMatchObject({ start: 'PAY', end: 'LHR' });
  });

  it('passenger types and currencies are never codes, even in brackets', () => {
    expect(read('1 Adult (ADT) 1 Infant (INF) total (GBP) (THB)')).toEqual({ start: null, end: null, legsSeen: 0 });
  });
});

describe('emailAirportCodes: odd input', () => {
  it.each([[null], [undefined], [''], [123]])('%s → nothing', (text) => {
    expect(emailAirportCodes(text, text)).toEqual({ start: null, end: null, legsSeen: 0 });
  });

  it('lower case and codes inside words are not codes', () => {
    expect(read('lhr → auh, xLHRx (MAUHE)')).toEqual({ start: null, end: null, legsSeen: 0 });
  });

  it('the same code twice is never both ends', () => {
    expect(read('Departs London (LHR)\nArrives London (LHR)')).toMatchObject({ start: 'LHR', end: null });
  });
});
