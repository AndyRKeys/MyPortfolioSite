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
    ['LHR to AUH'], ['LHR To AUH'], ['LHR-AUH'], ['LHR ✈ AUH'], ['LHR → AUH EY 12'], ['LHR → AUH T3'], ['LHR → AUH MON 12 JAN'],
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
    expect(read(text)).toMatchObject({ start: 'LHR', end: 'AUH', legsSeen: 2 });
  });

  it('a connection: the first pair, two legs', () => {
    expect(read('LHR → DOH → AUH')).toMatchObject({ start: 'LHR', end: 'DOH', legsSeen: 2 });
  });

  it('a pair with a code not in the table is not a pair', () => {
    expect(read('QQQ → ZZZ')).toMatchObject({ start: null, end: null, legsSeen: 0 });
  });

  it('a pair beats labels and bracketed codes earlier in the email', () => {
    const text = 'Arrival: Dubai (DXB)\nLHR → AUH';
    expect(read(text)).toMatchObject({ start: 'LHR', end: 'AUH' });
  });

  it('stoplist words make no pair with a dash, "to" or a slash', () => {
    expect(read('Open MON - FRI, pay the TAX to PAY, ADT/INF')).toMatchObject({ start: null, end: null, legsSeen: 0 });
  });

  it('an arrow pairs even a code that is also a word (Seattle, SEA)', () => {
    expect(read('SEA → LAX')).toMatchObject({ start: 'SEA', end: 'LAX' });
  });
});

describe('emailAirportCodes: labels and single codes', () => {
  it('names with bracketed codes: the first two in order', () => {
    const text = 'London Heathrow (LHR) 21:30\nAbu Dhabi [AUH] 08:35';
    expect(read(text)).toMatchObject({ start: 'LHR', end: 'AUH', legsSeen: 0 });
  });

  it('labels on the same line choose the ends, whatever the order', () => {
    const text = 'Arrival: Abu Dhabi AUH 08:35\nDeparture: London LHR 21:30';
    expect(read(text)).toMatchObject({ start: 'LHR', end: 'AUH' });
  });

  it('From: … To: labels, or From/To starting a line', () => {
    expect(read('From: London LHR\nTo: Abu Dhabi AUH')).toMatchObject({ start: 'LHR', end: 'AUH' });
    expect(read('From London LHR\nTo Abu Dhabi AUH')).toMatchObject({ start: 'LHR', end: 'AUH' });
    expect(read('Dep: LHR 10:35 Arr: AUH 21:00')).toMatchObject({ start: 'LHR', end: 'AUH' });
  });

  it('lower-case from and to in prose are not labels', () => {
    expect(read('Your flight EY20 from London LHR to Abu Dhabi AUH')).toMatchObject({ start: null, end: null, legsSeen: 0 });
  });

  it('a label on another line does not count', () => {
    expect(read('Departure\nLHR\nArrival\nAUH')).toMatchObject({ start: null, end: null, legsSeen: 0 });
  });

  it('a terminal marks a code: "LHR T3", "AUH Terminal 1"', () => {
    expect(read('LHR T3 21:30\nAUH Terminal 1 08:35')).toMatchObject({ start: 'LHR', end: 'AUH' });
  });

  it('one labelled end and a bracketed other: the label wins its end, the other fills the rest', () => {
    expect(read('Abu Dhabi (AUH)\nDeparts: London LHR')).toMatchObject({ start: 'LHR', end: 'AUH' });
  });

  it('the model smoke check\'s email (From: … (LHR), Terminal 5 / To: … (LIS))', () => {
    const text = 'Flight EX 1234\nFrom: London Heathrow (LHR), Terminal 5\nTo: Lisbon Humberto Delgado (LIS), Terminal 1';
    expect(read(text)).toMatchObject({ start: 'LHR', end: 'LIS', legsSeen: 0 });
  });

  it('a bare code with no pattern is not used', () => {
    expect(read('Your flight LHR AUH')).toMatchObject({ start: null, end: null, legsSeen: 0 });
  });
});

describe('emailAirportCodes: the stoplist', () => {
  it('lists upper-case words that are also codes in the table', () => {
    for (const word of ['THE', 'PAY', 'TAX', 'FEE', 'VAT', 'MAX', 'SEA', 'MON', 'JAN', 'ETD', 'MRS', 'DUE', 'PDF', 'KGS']) {
      expect(CODE_STOPLIST.has(word)).toBe(true);
    }
    expect(lookupAirport('PAY')).not.toBeNull();   // the reason it is listed
  });

  it('THE, PAY, ADT and EUR are not codes on a label line', () => {
    const text = 'From THE desk: PAY to EUR 120 ADT\nDeparture PAY\nArrival THE';
    expect(read(text)).toMatchObject({ start: null, end: null, legsSeen: 0 });
  });

  it('a stoplist word in brackets is a code, if the table has it', () => {
    expect(lookupAirport('PAY')).not.toBeNull();
    expect(read('Pay airport (PAY)\nLondon (LHR)')).toMatchObject({ start: 'PAY', end: 'LHR' });
  });

  it('passenger types and currencies are never codes, even in brackets', () => {
    expect(read('1 Adult (ADT) 1 Infant (INF) total (GBP) (THB)')).toMatchObject({ start: null, end: null, legsSeen: 0 });
  });
});

describe('emailAirportCodes: odd input', () => {
  it.each([[null], [undefined], [''], [123]])('%s → nothing', (text) => {
    expect(emailAirportCodes(text, text)).toMatchObject({ start: null, end: null, legsSeen: 0 });
  });

  it('lower case and codes inside words are not codes', () => {
    expect(read('lhr → auh, xLHRx (MAUHE)')).toMatchObject({ start: null, end: null, legsSeen: 0 });
  });

  it('the same code twice is never both ends', () => {
    expect(read('Departs London (LHR)\nArrives London (LHR)')).toMatchObject({ start: 'LHR', end: null });
  });
});

// ── The review's probes (scratchpad probe/p1.mjs, p2.mjs): false positives found in review

describe('emailAirportCodes: the review\'s probes', () => {
  const none = { start: null, end: null };
  it.each([
    ['etihadCaps', 'YOUR ITINERARY\nLONDON HEATHROW (LHR) → ABU DHABI (AUH)\nEY 12 Thu 12 Jan 21:30 T4\nEconomy Smart 23KG 1 ADT\nTotal GBP 650.00', { start: 'LHR', end: 'AUH', legsSeen: 1 }],
    ['sanFran', 'LONDON HEATHROW (LHR) → SAN FRANCISCO (SFO)\nBA 285', { start: 'LHR', end: 'SFO' }],
    ['newYork', 'LONDON (LHR) → NEW YORK (JFK)\nBA 117', { start: 'LHR', end: 'JFK' }],
    ['losAng', 'LHR → LOS ANGELES (LAX)', { start: 'LHR', end: 'LAX' }],
    ['abuDash', 'London LHR - ABU DHABI AUH', none],
    ['abuTo', 'Flight from London LHR to ABU DHABI', none],
    ['fwdHdr', '---------- Forwarded message ---------\nFrom: Emirates <do-not-reply@emirates.com>\nTo: ANDY KEYS\nSubject: Your booking\n\nDubai (DXB) to London Gatwick (LGW)', { start: 'DXB', end: 'LGW', legsSeen: 1 }],
    ['welcomeTo', 'Welcome to Emirates, MRS JANE DOE\nYour flight EK 5 departs 10:35', none],
    ['toJoe', 'To: JOE BLOGGS\nFrom: ANN SMITH', none],
    ['etd', 'Departure ETD 10:35 Thu\nArrival ETA 18:40', none],
    ['tz', 'Departs 10:35 GMT London Heathrow\nArrives 18:40 IST Istanbul', none],   // IST after a time is the clock (round 5)
    ['returnLeg', 'Outbound: LHR → AUH 12 Jan\nReturn: AUH → LHR 20 Jan', { start: 'LHR', end: 'AUH', legsSeen: 2 }],
    ['headerThenReturn', 'Subject line\nLHR - AUH - LHR\nOutbound LHR 21:30 → 08:35 AUH\nReturn AUH 02:10 → 06:30 LHR', { start: 'LHR', end: 'AUH', legsSeen: 2 }],
    // the first pair in the email wins (the reconcile step keeps a model code printed strongly)
    ['subjReturnFirst', 'Your return flight AUH → LHR\n\nOutbound: LHR → AUH 12 Jan\nReturn: AUH → LHR 20 Jan', { start: 'AUH', end: 'LHR', legsSeen: 2 }],
    ['nameSlash', 'Passenger: LEE/ANN MRS\nDubai (DXB) → Manchester (MAN)', { start: 'DXB', end: 'MAN', legsSeen: 1 }],
    ['nameSlashOnly', 'Passenger: KIM/BOB MR\nFlight EK 17 Dubai to Manchester', none],
    ['nameDash', 'Passenger: LEE - ANN MRS', none],
    ['fareSlash', 'Fare: ECO/FLY Smart\nDXB to LHR', { start: 'DXB', end: 'LHR', legsSeen: 1 }],
    ['baBags', 'Hand baggage: 1 x 23KG\nCheck-in: T5 opens 3 hrs before\nLondon Heathrow (LHR) Terminal 5 to Madrid (MAD) Terminal 4S', { start: 'LHR', end: 'MAD' }],
    ['currency', 'Total (AED) 2,300\nTaxes (GBP) 120\nFrom AED 1,200\nTotal (QAR) 900 (SAR) (AUD) (CHF)', none],
    ['totalDue', 'Amount DUE to pay: 1,200\nFrom LHR', { start: 'LHR', end: null }],
    ['viaDoh', 'LHR → DOH → BKK', { start: 'LHR', end: 'DOH', legsSeen: 2 }],
    ['sentence', 'Thank you for booking with us. YOU are going to SEA soon', none],
    ['dayHead', 'Departing SUN 12 JAN 10:35 from LHR', { start: 'LHR', end: null }],
    ['colon', 'Dep: LHR 10:35 Arr: AUH 21:00', { start: 'LHR', end: 'AUH' }],
    ['tablelines', 'Flight EY 12\nLHR\n21:30\nAUH\n08:35', none],
    ['dash_date', 'EY 12 LHR 21:30 - 08:35 AUH', { start: 'LHR', end: 'AUH', legsSeen: 1 }],
    ['em', 'MAN – DXB – BKK', { start: 'MAN', end: 'DXB', legsSeen: 2 }],
    ['html', 'Etihad Airways - Booking confirmed - REF ABCDEF - Status OK', none],
    ['car', 'Your CAR to the airport (LHR) is booked', { start: 'LHR', end: null }],
    ['pdfTo', 'Download PDF to print. Flight LHR → AUH', { start: 'LHR', end: 'AUH' }],
    ['statusAirline', 'Smart BAG 23KG. Departs: OK LHR 10:35', { start: 'LHR', end: null }],
    ['kos', 'Kos (KGS)\nLondon (LGW)', { start: 'KGS', end: 'LGW' }],
    ['tzWords', 'Departs 10:35 BST, arrives 18:40 CET EST GST MST JST WET', none],
    ['labelThenName', 'Departure: JOE BLOGGS\nArrival: ANN SMITH', none],
    ['skipNotCity', 'LHR → AUH then (DXB)', { start: 'LHR', end: 'AUH' }],
  ])('%s', (_, text, want) => {
    expect(read(text)).toMatchObject(want);
  });

  it('the subject is read first: a pair there beats one in the body', () => {
    expect(read('Outbound: LHR → AUH', 'Your return AUH → LHR')).toMatchObject({ start: 'AUH', end: 'LHR' });
  });

  it('returns the codes printed strongly (brackets, terminals, labels, pairs)', () => {
    const { strong } = read('London (LHR) T5\nvia DXB\nArrival: AUH');
    expect(strong).toEqual(expect.arrayContaining(['LHR', 'AUH']));
    expect(strong).not.toContain('DXB');
  });
});

describe('emailAirportCodes: long input stays fast (probe p2)', () => {
  const unit = 'Departure from LHR T3 (AUH) → DXB - MAN to BKK / SIN 10:35 ';
  it.each([
    ['oneLine', unit.repeat(Math.ceil(200000 / unit.length))],
    ['manyLines', `${unit}\n`.repeat(Math.ceil(200000 / unit.length))],
    ['capsNoCodes', 'ABC DEF GHI JKL MNO PQR STU VWX '.repeat(6500)],
    ['arrowsSpaces', `LHR${' '.repeat(5000)}→`.repeat(40)],
    ['labels', `${'to from depart arrive '.repeat(10)}LHR `.repeat(800)],
    ['timesOnly', 'LHR 10:35 10:35 10:35 '.repeat(9000)],
  ])('%s: under 0.4 s', (_, text) => {
    const t = performance.now();
    emailAirportCodes('', text);
    expect(performance.now() - t).toBeLessThan(400);
  });
});

// ── Round 5: clock words after a time are time zones, never codes

describe('emailAirportCodes: time zones after a time', () => {
  it.each([
    ['Arrives 18:40 IST', 'Arrives 18:40 IST'],
    ['Departs 10:35 GMT', 'Departs 10:35 GMT'],
    ['6:00 pm EST', 'Departure: 6:00 pm EST'],
    ['a pair partner', 'LHR 21:30 → 08:35 IST'],
    ['Maastricht after a time', 'Arrival 14:05 MST'],
  ])('%s: not a code', (_, text) => {
    expect(read(text)).toMatchObject({ start: null, end: null });
  });

  it('Istanbul (IST) and Maastricht (MST) in brackets are codes', () => {
    expect(read('Istanbul (IST)\nMaastricht (MST)')).toMatchObject({ start: 'IST', end: 'MST' });
  });

  it('clock words that are minor airports are never codes, even in brackets', () => {
    expect(read('Departs 10:35 (EST)\nArrives (GMT) [CET] (BST) (JST) (WET) (SGT) (ICT) (PDT)')).toMatchObject({ start: null, end: null });
  });

  it('Phuket (HKT) is still a code in brackets, but not after a time', () => {
    expect(read('Phuket (HKT)\nLondon (LHR)')).toMatchObject({ start: 'HKT', end: 'LHR' });
    expect(read('Departs 09:00 HKT')).toMatchObject({ start: null });
  });

  it('a code after a time that is not a clock word is still read', () => {
    expect(read('EY 12 LHR 21:30 - 08:35 AUH')).toMatchObject({ start: 'LHR', end: 'AUH' });
  });
});

// ── Batch review (PR #764): Gulf time in brackets, a zone bracketed after a
// time, and "to" only as a whole word

describe('emailAirportCodes: batch review fixes', () => {
  it.each([
    ['Gulf time in brackets after a time', 'Arrival 09:00 [GST] Dubai'],
    ['Arabia time in brackets', 'Departure 23:10 (AST) Riyadh'],
    ['Gulf time on its own in brackets', 'All times (GST)'],
    ['Istanbul time zone in brackets after a time', 'Arrives 18:40 (IST)'],
  ])('%s: not a code', (_, text) => {
    expect(read(text)).toMatchObject({ start: null, end: null });
  });

  it('Istanbul in brackets after a name is still a code', () => {
    expect(read('London (LHR) → Istanbul (IST)')).toMatchObject({ start: 'LHR', end: 'IST' });
  });

  it('the Etihad layout with Gulf time keeps its route', () => {
    expect(read('LONDON HEATHROW (LHR) → ABU DHABI (AUH)\nDeparture 21:30 [GMT]\nArrival 08:35 [GST]'))
      .toMatchObject({ start: 'LHR', end: 'AUH' });
  });

  it('"to" must be a whole word: "Today\'s deals" is no separator', () => {
    expect(read("MAN Today's deals (BKK)")).not.toMatchObject({ start: 'MAN', end: 'BKK' });
  });

  it('"to" as a word still joins a pair', () => {
    expect(read('Your flight\nLHR to AUH 21:30')).toMatchObject({ start: 'LHR', end: 'AUH' });
  });
});
