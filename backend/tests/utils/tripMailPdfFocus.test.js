/**
 * utils/tripMailPdfFocus.js (#760): a read PDF cut into blocks, each scored
 * by travel signals, and only the travel blocks given to the model.
 * Made-up layouts only (invented places, ZZ flight numbers, far-future dates).
 */
import { describe, it, expect } from 'vitest';
import { pdfBlocks, blockSignals, focusPdf, isKeptBlock, isDayBlock } from '../../utils/tripMailPdfFocus.js';
import { pdfText } from '../../utils/tripMailPdf.js';

const line = (text, heading = false, size = heading ? 1.6 : 1) => ({ text, size, heading });
const body = (...texts) => texts.map((t) => line(t));
function pdfResult(pages) {
  const shaped = pages.map((lines, i) => ({ number: i + 1, lines }));
  const chars = shaped.filter((p) => p.lines.length).map((p) => p.lines.map((l) => l.text).join('\n')).join('\n\n').length;
  return { ok: true, pages: shaped, pageCount: pages.length, readPages: pages.length, chars, cut: 0 };
}
const block = (...texts) => ({ page: 1, lines: texts.map((t) => line(t)) });

// An e-ticket like the owner's: a page of notices, one flight, two pages of rules
const FLIGHT_LINES = [
  line('Sampleton ✈ Exampleville', true, 1.8),
  line('10:15  11:30', true, 1.5),
  line('ZZ 104  Airbus A320  Economy'),
  line('Wed, 13 Jan 2027  1h 15m  Wed, 13 Jan 2027'),
  line('Sampleton  Exampleville'),
  line('Sampleton International  Exampleville International'),
  line('Booking status: Confirmed'),
];
const NOTICES = [
  line('Important information', true),
  ...body(
    'Please read these notices before you travel with us.',
    'Passengers must carry valid photo identification at all times.',
    'Our flight crew may refuse boarding to anyone who is unwell.',
  ),
];
const RULES_1 = [
  line('Baggage rules', true),
  ...body('Cabin bags must fit the sizer at the gate.', 'Liquids over 100 ml go in the hold.', 'Sports equipment is charged at the airport desk.'),
];
const RULES_2 = [
  line('Payment and changes', true),
  ...body('Card payment was taken in full.', 'A change fee applies to every name correction.', 'Fares valid until Fri 22 Jan 2027.'),
];
const TICKET = pdfResult([NOTICES, FLIGHT_LINES, RULES_1, RULES_2]);

describe('pdfBlocks', () => {
  it('a page break always starts a block', () => {
    const blocks = pdfBlocks(pdfResult([body('one', 'two'), body('three')]));
    expect(blocks.map((b) => [b.page, b.lines.map((l) => l.text)])).toEqual([[1, ['one', 'two']], [2, ['three']]]);
  });

  it('a heading line starts a block; a heading right after a heading stays in it', () => {
    const blocks = pdfBlocks(pdfResult([[line('intro'), ...FLIGHT_LINES, line('Next heading', true), line('after')]]));
    expect(blocks.map((b) => b.lines[0].text)).toEqual(['intro', 'Sampleton ✈ Exampleville', 'Next heading']);
    expect(blocks[1].lines.map((l) => l.text)).toEqual(FLIGHT_LINES.map((l) => l.text));
  });

  it('a tour itinerary: each Day N heading starts a block', () => {
    const days = Array.from({ length: 13 }, (_, i) => [line(`Day ${i + 1}  Example Valley`, true), line('Breakfast and dinner included.')]);
    const tour = pdfResult([[line('Your Sample Tours itinerary', true), line('Starts 3 Mar 2031')], days.slice(0, 7).flat(), days.slice(7).flat()]);
    const blocks = pdfBlocks(tour);
    expect(blocks).toHaveLength(14);
    expect(blocks.slice(1).map((b) => b.lines[0].text)).toEqual(days.map((d) => d[0].text));
    expect(blocks.map((b) => b.page)).toEqual([1, ...Array(7).fill(2), ...Array(6).fill(3)]);
  });

  it('pages with no lines give no block', () => {
    expect(pdfBlocks(pdfResult([[], body('only')]))).toHaveLength(1);
  });
});

describe('blockSignals', () => {
  const kinds = (...texts) => [...blockSignals(block(...texts))].sort();

  it('finds each kind on one line', () => {
    expect(kinds('Departs 10:15')).toEqual(['time', 'word']);
    expect(kinds('8.40 pm')).toEqual(['time']);
    expect(kinds('Wed, 13 Jan 2027')).toEqual(['date']);
    expect(kinds('2031-03-03')).toEqual(['date']);
    expect(kinds('ZZ 104  Airbus A320')).toEqual(['flight']);
    expect(kinds('London Heathrow (LHR)')).toEqual(['airport']);
    expect(kinds('LHR  AUH')).toEqual(['airport']);
    expect(kinds('Heathrow Airport')).toEqual(['airport']);
    expect(kinds('Sampleton ✈ Exampleville')).toEqual(['route']);
    expect(kinds('Sampleton → Exampleville')).toEqual(['route']);
    expect(kinds('Hotel check-in')).toEqual(['word']);
    expect(kinds('Booking reference: ZZ4Q7K')).toEqual(['reference', 'word']);
  });

  it('near misses are not signals', () => {
    expect(kinds('Page 1')).toEqual([]);
    expect(kinds('Save 10.15% today')).toEqual([]);
    expect(kinds('Prices from 12.50')).toEqual([]);
    expect(kinds('THE END')).toEqual([]);
    expect(kinds('A 12/01 score')).toEqual([]);
    expect(kinds('Booking status: Confirmed')).toEqual([]);
    expect(kinds('Sampleton International')).toEqual([]);
    expect(kinds('Airbus A320')).toEqual([]);
    expect(kinds('U2 8123')).toEqual(['flight']);
  });
});

describe('focusPdf', () => {
  it('an e-ticket keeps exactly the flight block', () => {
    const { keptBlocks, ...focus } = focusPdf(TICKET);
    expect(focus).toEqual({ text: FLIGHT_LINES.map((l) => l.text).join('\n'), blocks: 4, kept: 1 });
    expect(keptBlocks.map((b) => b.lines[0])).toEqual([FLIGHT_LINES[0]]);
  });

  it('a booking reference block is kept too, joined with a blank line', () => {
    const withRef = pdfResult([[line('Your e-ticket', true), line('Booking reference: ZZ4Q7K')], FLIGHT_LINES, RULES_1]);
    const focus = focusPdf(withRef);
    expect(focus.blocks).toBe(3);
    expect(focus.kept).toBe(2);
    expect(focus.text).toBe(`Your e-ticket\nBooking reference: ZZ4Q7K\n\n${FLIGHT_LINES.map((l) => l.text).join('\n')}`);
  });

  it('one signal kind is not enough', () => {
    expect(isKeptBlock({ page: 1, lines: NOTICES })).toBe(false);   // "flight" only
    expect(isKeptBlock({ page: 4, lines: RULES_2 })).toBe(false);   // a date only
    expect(isKeptBlock({ page: 2, lines: FLIGHT_LINES })).toBe(true);
  });

  it('only prose: nothing kept, the whole PDF', () => {
    const prose = pdfResult([NOTICES, RULES_1]);
    expect(focusPdf(prose)).toEqual({ text: pdfText(prose), blocks: 2, kept: 0, keptBlocks: [] });
  });

  it('a tour\'s days are never dropped: every Day N block is kept, plain days too', () => {
    const tour = pdfResult([
      [line('Welcome to your tour', true), line('We are glad you chose us.')],
      [line('Day 1  Arrival in Example Valley', true), line('Meet your guide in the lobby.')],
      [line('DAY 2: Old Town walk', true), line('A morning stroll through the market.')],
      [line('Day 3  Lakeside', true), line('Free afternoon by the water.')],
    ]);
    const focus = focusPdf(tour);
    expect(focus.blocks).toBe(4);
    expect(focus.kept).toBe(3);
    expect(focus.keptBlocks.map((b) => b.page)).toEqual([2, 3, 4]);
    expect(focus.text).not.toContain('glad you chose us');
    expect(focus.text).toContain('A morning stroll through the market.');
  });

  it('one Day 1 heading among boilerplate is not kept by the day rule', () => {
    const one = pdfResult([NOTICES, [line('Day 1  Example Valley', true), line('A morning stroll through the market.')], RULES_1]);
    expect(focusPdf(one)).toMatchObject({ blocks: 3, kept: 0, text: pdfText(one) });
  });

  it('a title heading right above Day 1: Day 1 is its own block, kept with the others', () => {
    const tour = pdfResult([
      [line('Example Valley Explorer', true), line('Day 1  Arrival', true), line('Meet your guide in the lobby.')],
      [line('Day 2  Old Town walk', true), line('A morning stroll through the market.')],
      [line('Day 3  Lakeside', true), line('Free afternoon by the water.')],
    ]);
    const focus = focusPdf(tour);
    expect(focus.blocks).toBe(4);
    expect(focus.kept).toBe(3);
    expect(focus.keptBlocks.map((b) => b.lines[0].text)).toEqual(['Day 1  Arrival', 'Day 2  Old Town walk', 'Day 3  Lakeside']);
    expect(focus.text).not.toContain('Example Valley Explorer');
  });

  it('a place-name heading right under Day 3 stays in the Day block', () => {
    const blocks = pdfBlocks(pdfResult([[line('Day 3', true), line('Lakeside Village', true), line('Free afternoon.')]]));
    expect(blocks).toHaveLength(1);
    expect(blocks[0].lines.map((l) => l.text)).toEqual(['Day 3', 'Lakeside Village', 'Free afternoon.']);
  });

  it('a scanned itinerary: DAY N lines on their own start days, kept, even when OCR marks no heading', () => {
    const scan = pdfResult([
      [line('01/01/2031, 09:00  Example Valley Ride'), line('Itinerary', true),
        line('DAY 1'), line('SAMPLETON (D)'), line('Meet the guide team late afternoon.'),
        line('DAY 2'), line('RURAL CYCLING TO EXAMPLE VILLAGE (B, L) 42KM'), line('A quiet ride past rice fields.')],
      [line('01/01/2031, 09:00  Example Valley Ride'),
        line('Day 3 · Lakeside'), line('Free afternoon by the water.'),
        line('Day 4 you ride back to town.')],
    ]);
    const focus = focusPdf(scan);
    // each page's print line (a date and a time) is kept by its own signals
    expect(focus.keptBlocks.map((b) => b.lines[0].text).filter((t) => /^day/i.test(t)))
      .toEqual(['DAY 1', 'DAY 2', 'Day 3 · Lakeside']);
    expect(focus.text).toContain('A quiet ride past rice fields.');
    expect(focus.text).toContain('Meet the guide team late afternoon.');
    expect(focus.text).toContain('Day 4 you ride back to town.');   // a sentence stays in Day 3's block
  });

  it('a Day N line that is not a heading does not count', () => {
    const plain = pdfResult([[line('Day 1  walk'), line('Day 2  rest')], [line('Day 3  walk')]]);
    expect(focusPdf(plain).kept).toBe(0);
  });
});

describe('isDayBlock', () => {
  it('a block starting with a Day heading or an OCR\'d DAY N line; never a sentence', () => {
    expect(isDayBlock({ page: 1, lines: [line('Day 3  Example Valley', true)] })).toBe(true);
    expect(isDayBlock(block('DAY 4', 'Drive to Testford.'))).toBe(true);
    expect(isDayBlock(block('Day 3 you ride to Testford.'))).toBe(false);
    expect(isDayBlock({ page: 1, lines: [] })).toBe(false);
  });
});
