/**
 * utils/tripMailBench.js (#760): matching the reader's bookings to the
 * accepted ones and scoring them, for the dev-only benchmark. Pure: no
 * database, Graph or model. Made-up data.
 */
import { describe, it, expect } from 'vitest';
import {
  SCORED, matchBookings, scoreEmail, emptyTotal, addScores, formatEmailLine, formatTotals, detailLines,
} from '../../utils/tripMailBench.js';

// A stored (key) segment: flat place columns, times as the reads give them
const keySeg = (o = {}) => ({
  kind: 'flight', start_date: '2027-03-10', start_time: '09:05', start_tz: 'Europe/London',
  end_date: '2027-03-10', end_time: '11:40', end_tz: 'Europe/Paris',
  start_city: 'Sampleton', end_city: 'Exampleville',
  details: { flight_number: 'ZZ 101', departure_airport: 'AAA', arrival_airport: 'BBB' }, ...o,
});
// A predicted (create body) segment: nested places
const predSeg = (o = {}) => ({
  kind: 'flight', start_date: '2027-03-10', start_time: '09:05', start_tz: 'Europe/London',
  end_date: '2027-03-10', end_time: '11:40', end_tz: 'Europe/Paris',
  start_place: { name: 'A', city: 'Sampleton' }, end_place: { name: 'B', city: 'Exampleville' },
  details: { flight_number: 'ZZ 101', departure_airport: 'AAA', arrival_airport: 'BBB' }, ...o,
});
const keyB = (o = {}) => ({ id: o.id ?? 'k1', type: 'flight', reference: 'QX1234', provider: 'Sample Air', segments: [keySeg()], ...o });
const predB = (o = {}) => ({ type: 'flight', title: 'T', reference: 'QX1234', provider: 'Sample Air', segments: [predSeg()], ...o });

describe('SCORED', () => {
  it('lists the booking and segment fields scored', () => {
    expect(SCORED).toEqual({
      booking: ['type', 'reference', 'provider'],
      segment: ['kind', 'start_date', 'start_time', 'end_date', 'end_time', 'start_tz', 'end_tz',
        'start_city', 'end_city', 'flight_number', 'departure_airport', 'arrival_airport'],
    });
  });
});

describe('matchBookings', () => {
  it('matches by equal reference, whatever the order', () => {
    const k1 = keyB({ id: 'k1', reference: 'AAA111' });
    const k2 = keyB({ id: 'k2', reference: 'BBB222' });
    const p1 = predB({ reference: 'BBB222' });
    const p2 = predB({ reference: 'AAA111' });
    const m = matchBookings([p1, p2], [k1, k2]);
    expect(m.pairs).toEqual([[p1, k2], [p2, k1]]);
    expect(m.missing).toEqual([]);
    expect(m.extra).toEqual([]);
  });

  it('matches by first-segment start date and type when there is no reference', () => {
    const k1 = keyB({ id: 'k1', reference: null, type: 'stay', segments: [keySeg({ kind: 'stay', start_date: '2027-03-11' })] });
    const k2 = keyB({ id: 'k2', reference: null, segments: [keySeg({ start_date: '2027-03-10' })] });
    const p1 = predB({ reference: null, segments: [predSeg({ start_date: '2027-03-10' })] });
    const p2 = predB({ reference: null, type: 'stay', segments: [predSeg({ kind: 'stay', start_date: '2027-03-11' })] });
    const m = matchBookings([p1, p2], [k1, k2]);
    expect(m.pairs).toEqual([[p1, k2], [p2, k1]]);
  });

  it('counts a key booking the reader missed and an extra one it made up', () => {
    const k1 = keyB({ id: 'k1', reference: 'AAA111' });
    const k2 = keyB({ id: 'k2', reference: null, type: 'car', segments: [keySeg({ kind: 'car', start_date: '2027-04-01' })] });
    const p1 = predB({ reference: 'AAA111' });
    const p2 = predB({ reference: null, type: 'activity', segments: [predSeg({ kind: 'activity', start_date: '2027-04-02' })] });
    const m = matchBookings([p1, p2], [k1, k2]);
    expect(m.pairs).toEqual([[p1, k1]]);
    expect(m.missing).toEqual([k2]);
    expect(m.extra).toEqual([p2]);
    const s = scoreEmail([p1, p2], [k1, k2]);
    expect(s.bookings).toEqual({ matched: 1, key: 2 });
    expect(s.segments).toEqual({ matched: 1, key: 2 });
    expect(s.fields.type).toEqual({ right: 1, wrong: 0, missing: 1, extra: 1 });
  });
});

describe('scoreEmail', () => {
  it('matches segments by kind and start date across a reordering', () => {
    const key = [keyB({ segments: [
      keySeg({ start_date: '2027-03-10', start_city: 'One' }),
      keySeg({ start_date: '2027-03-12', start_city: 'Two' }),
    ] })];
    const pred = [predB({ segments: [
      predSeg({ start_date: '2027-03-12', start_place: { city: 'two ' } }),
      predSeg({ start_date: '2027-03-10', start_place: { city: 'One' } }),
    ] })];
    const s = scoreEmail(pred, key);
    expect(s.segments).toEqual({ matched: 2, key: 2 });
    expect(s.fields.start_city).toEqual({ right: 2, wrong: 0, missing: 0, extra: 0 });
    expect(s.fields.start_date).toEqual({ right: 2, wrong: 0, missing: 0, extra: 0 });
  });

  it('falls back to position for segments that match by nothing else', () => {
    const key = [keyB({ segments: [keySeg({ start_date: '2027-03-10' }), keySeg({ start_date: '2027-03-12' })] })];
    const pred = [predB({ segments: [predSeg({ start_date: '2027-03-10' }), predSeg({ start_date: '2027-03-13' })] })];
    const s = scoreEmail(pred, key);
    expect(s.segments).toEqual({ matched: 2, key: 2 });
    expect(s.fields.start_date).toEqual({ right: 1, wrong: 1, missing: 0, extra: 0 });
  });

  it("takes the key's HH:MM:SS time as equal to a predicted HH:MM", () => {
    const key = [keyB({ segments: [keySeg({ start_time: '09:05:00' })] })];
    const pred = [predB({ segments: [predSeg({ start_time: '09:05' })] })];
    expect(scoreEmail(pred, key).fields.start_time).toEqual({ right: 1, wrong: 0, missing: 0, extra: 0 });
  });

  it('does not count a field absent on both sides', () => {
    const key = [keyB({ provider: null, segments: [keySeg({ end_time: null, details: {} })] })];
    const pred = [predB({ provider: undefined, segments: [predSeg({ end_time: undefined, details: undefined })] })];
    const s = scoreEmail(pred, key);
    expect(s.fields.provider).toEqual({ right: 0, wrong: 0, missing: 0, extra: 0 });
    expect(s.fields.end_time).toEqual({ right: 0, wrong: 0, missing: 0, extra: 0 });
    expect(s.fields.flight_number).toEqual({ right: 0, wrong: 0, missing: 0, extra: 0 });
  });

  it('counts right, wrong, missing and extra per field', () => {
    const key = [keyB({ provider: 'Sample Air', segments: [keySeg({ end_tz: null, start_tz: 'Europe/London' })] })];
    const pred = [predB({ provider: null, segments: [predSeg({ end_tz: 'Europe/Paris', start_tz: 'Europe/Dublin' })] })];
    const s = scoreEmail(pred, key);
    expect(s.fields.provider).toEqual({ right: 0, wrong: 0, missing: 1, extra: 0 });
    expect(s.fields.end_tz).toEqual({ right: 0, wrong: 0, missing: 0, extra: 1 });
    expect(s.fields.start_tz).toEqual({ right: 0, wrong: 1, missing: 0, extra: 0 });
    expect(s.fields.reference).toEqual({ right: 1, wrong: 0, missing: 0, extra: 0 });
  });
});

describe('totals and lines', () => {
  const score = () => scoreEmail([predB()], [keyB()]);

  it('adds scores up', () => {
    const total = emptyTotal();
    addScores(total, score());
    addScores(total, score());
    expect(total.bookings).toEqual({ matched: 2, key: 2 });
    expect(total.segments).toEqual({ matched: 2, key: 2 });
    expect(total.fields.start_date).toEqual({ right: 2, wrong: 0, missing: 0, extra: 0 });
  });

  it('formats one email line, counts only', () => {
    const s = {
      bookings: { matched: 1, key: 1 }, segments: { matched: 2, key: 2 },
      fields: { ...emptyTotal().fields, kind: { right: 21, wrong: 1, missing: 1, extra: 1 } },
    };
    expect(formatEmailLine(3, { method: 'model', pdfs: 1, score: s, seconds: 14.24 }))
      .toBe('#3 method=model pdfs=1 bookings 1/1 segments 2/2 fields 21/24 s=14.2');
    expect(formatEmailLine(4, { method: 'model', pdfs: 0, pdfFail: 1, score: s, seconds: 2 }))
      .toBe('#4 method=model pdfs=0 pdf_fail=1 bookings 1/1 segments 2/2 fields 21/24 s=2.0');
    // a template's name keeps its colon; anything else is stripped
    expect(formatEmailLine(5, { method: 'template:aurigny', pdfs: 0, score: s, seconds: 0 }))
      .toBe('#5 method=template:aurigny pdfs=0 bookings 1/1 segments 2/2 fields 21/24 s=0.0');
    expect(formatEmailLine(6, { method: 'tem plate/<x>', pdfs: 0, score: s, seconds: 0 })).toMatch(/^#6 method=templatex /);
  });

  it('formats the totals: one line per field, then overall', () => {
    const total = emptyTotal();
    total.fields.start_date = { right: 11, wrong: 1, missing: 0, extra: 0 };
    total.fields.type = { right: 2, wrong: 0, missing: 0, extra: 0 };
    total.fields.reference = { right: 1, wrong: 0, missing: 1, extra: 0 };
    const lines = formatTotals(total);
    expect(lines).toEqual([
      'type 2/2', 'reference 1/2', 'provider 0/0',
      'kind 0/0', 'start_date 11/12', 'start_time 0/0', 'end_date 0/0', 'end_time 0/0', 'start_tz 0/0', 'end_tz 0/0',
      'start_city 0/0', 'end_city 0/0', 'flight_number 0/0', 'departure_airport 0/0', 'arrival_airport 0/0',
      'overall 87.5%',
    ]);
    expect(formatTotals(emptyTotal()).at(-1)).toBe('overall 0.0%');
  });
});

describe('detailLines (--detail, #776)', () => {
  const s = (number, time) => ({ kind: 'flight', start_date: '2027-05-02', start_time: time, start_tz: 'Europe/London', details: { flight_number: number } });
  const key = [{ type: 'flight', reference: 'QX1', provider: null, segments: [s('ZZ 1', '07:00'), s('ZZ 2', null)] }];

  it('two same-day legs in swapped order: positions and wrong field names show it, never a value', () => {
    const entries = [{ booking: { type: 'flight', reference: 'QX1', segments: [s('ZZ 2', null), s('ZZ 1', '07:00')] },
      flags: { booking: [], segments: [[{ field: 'start_date', reason: 'date-check' }], []] } }];
    const lines = detailLines(entries, key, 'x — method=model passes=flights filled=1 bookings=1 segments=2');
    expect(lines).toEqual([
      'detail marker method=model passes=flights filled=1 bookings=1 segments=2',
      'detail booking p=1 k=1 right=type,reference wrong=- missing=- extra=-',
      'detail booking p=1 k=1 segment p=1 k=1 right=kind,start_date,start_tz wrong=flight_number missing=start_time extra=- flags=start_date:date-check',
      'detail booking p=1 k=1 segment p=2 k=2 right=kind,start_date,start_tz wrong=flight_number missing=- extra=start_time flags=-',
    ]);
    expect(lines.join('\n')).not.toMatch(/ZZ|QX1|2027|07:00|London/);
  });

  it('drops marker tokens that aren\'t counts, and strips odd characters from flags', () => {
    const entries = [{ booking: { type: 'flight', segments: [s('ZZ 1', '07:00')] }, flags: { segments: [[{ field: 'start_date', reason: 'date check<b>' }]] } }];
    const lines = detailLines(entries, [], 'method=model filled=ZZ1 passes=Flights segments=1 ref=QX1');
    expect(lines[0]).toBe('detail marker method=model segments=1');
    expect(lines[1]).toBe('detail booking p=1 k=- right=- wrong=- missing=- extra=type');
    expect(lines[2]).toMatch(/^detail booking p=1 k=- segment p=1 k=- right=- wrong=- missing=- extra=kind,start_date,start_time,start_tz,flight_number flags=start_date:datecheckb$/);
    const paired = detailLines(entries, key);
    expect(paired.find((l) => / segment p=1 /.test(l))).toMatch(/ flags=start_date:datecheckb$/);
    expect(paired.some((l) => /ZZ|QX1/.test(l))).toBe(false);
  });
});

describe('detailLines agrees with scoreEmail (one rule, one walk)', () => {
  // the file's fixtures: reordered and positional segments, unmatched bookings both ways, absent and differing fields
  const CASES = [
    [[predB()], [keyB()]],
    [[predB({ reference: 'BBB222' }), predB({ reference: null, type: 'activity', segments: [predSeg({ kind: 'activity', start_date: '2027-04-02' })] })],
      [keyB({ reference: 'BBB222' }), keyB({ id: 'k2', reference: null, type: 'car', segments: [keySeg({ kind: 'car', start_date: '2027-04-01' })] })]],
    [[predB({ segments: [predSeg({ start_date: '2027-03-12', start_place: { city: 'two ' } }), predSeg({ start_date: '2027-03-10' })] })],
      [keyB({ segments: [keySeg({ start_date: '2027-03-10', start_city: 'One' }), keySeg({ start_date: '2027-03-12', start_city: 'Two' })] })]],
    [[predB({ segments: [predSeg({ start_date: '2027-03-10' }), predSeg({ start_date: '2027-03-13' }), predSeg({ start_date: '2027-03-20' })] })],
      [keyB({ segments: [keySeg({ start_date: '2027-03-10' }), keySeg({ start_date: '2027-03-12' })] })]],
    [[predB({ provider: null, segments: [predSeg({ end_tz: 'Europe/Paris', start_tz: 'Europe/Dublin', end_time: undefined, details: undefined })] })],
      [keyB({ provider: 'Sample Air', segments: [keySeg({ end_tz: null, start_tz: 'Europe/London' }), keySeg({ start_date: '2027-03-15' })] })]],
  ];
  const fromLines = (lines) => {
    const counts = Object.fromEntries(['right', 'wrong', 'missing', 'extra'].map((c) => [c, {}]));
    for (const line of lines.slice(1)) {
      for (const [, c, list] of line.matchAll(/ (right|wrong|missing|extra)=(\S+)/g)) {
        if (list === '-') continue;
        for (const f of list.split(',')) counts[c][f] = (counts[c][f] ?? 0) + 1;
      }
    }
    return counts;
  };

  it.each(CASES.map((c, i) => [i + 1, ...c]))('case %i: each field\'s right/wrong/missing/extra in the lines sum to the score', (_, pred, key) => {
    const score = scoreEmail(pred, key);
    const counts = fromLines(detailLines(pred.map((booking) => ({ booking, flags: {} })), key));
    let right = 0;
    for (const [f, c] of Object.entries(score.fields)) {
      for (const o of ['right', 'wrong', 'missing', 'extra']) expect(counts[o][f] ?? 0, `${f} ${o}`).toBe(c[o]);
      right += c.right;
    }
    const lineRight = Object.values(counts.right).reduce((a, b) => a + b, 0);
    expect(lineRight).toBe(right);
    expect(formatEmailLine(1, { method: 'model', pdfs: 0, score, seconds: 0 })).toContain(` fields ${right}/`);
  });
});
