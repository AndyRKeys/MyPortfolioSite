/**
 * PDF text lines (#760): pdfjs-style text items rebuilt into lines in reading
 * order, with each line's relative size and a heading mark. Made-up text only.
 */
import { describe, it, expect } from 'vitest';
import { linesFromItems, pagesToText, createPageCap, MIN_TEXT_CHARS } from '../../utils/tripMailPdfLines.js';

// A text item; width defaults to 5 per character, height to 10.
const item = (str, x, y, extra = {}) => ({
  str, x, y, height: 10, width: str.length * 5, fontName: 'g_d0_f1', ...extra,
});
const texts = (lines) => lines.map((line) => line.text);

describe('linesFromItems', () => {
  it('groups items on one baseline into one line, left to right', () => {
    const lines = linesFromItems([
      item('B', 50, 700),
      item('A', 10, 700.8, { width: 20 }),   // ends at 30: a word gap before B
    ]);
    expect(lines).toEqual([{ text: 'A B', size: 1, heading: false }]);
  });

  it('orders lines top to bottom', () => {
    const lines = linesFromItems([
      item('second', 10, 680),
      item('first', 10, 700),
      item('between', 10, 690.5),   // 9.5 and 10.5 away: over 40 % of 10 from both
    ]);
    expect(texts(lines)).toEqual(['first', 'between', 'second']);
  });

  it('keeps table columns apart', () => {
    expect(texts(linesFromItems([
      item('Flight', 10, 700, { width: 30 }),
      item('Departs', 200, 700),
    ]))).toEqual(['Flight  Departs']);
    // A normal word gap (3 against a character width of 5) is one space.
    expect(texts(linesFromItems([
      item('Day', 10, 700),
      item('three', 28, 700),
    ]))).toEqual(['Day three']);
    // Touching items (gap 0.5, under 0.15 × 5) join with no space.
    expect(texts(linesFromItems([
      item('Fli', 10, 700),
      item('ght', 25.5, 700),
    ]))).toEqual(['Flight']);
  });

  it('keeps a space trimmed from the end of an item', () => {
    // 'Day ' is 20 wide including its space, so 'three' touches it.
    expect(texts(linesFromItems([
      item('Day ', 10, 700),
      item('three', 30, 700),
    ]))).toEqual(['Day three']);
  });

  it('keeps a space trimmed from the start of an item', () => {
    expect(texts(linesFromItems([
      item('to', 10, 700),
      item(' LHR', 20, 700),
    ]))).toEqual(['to LHR']);
  });

  it('marks headings by size', () => {
    const lines = linesFromItems([
      item('Big title', 10, 760, { height: 13 }),
      item('Medium line', 10, 740, { height: 12 }),
      item('Body text on the page', 10, 720),
      item('More body text here', 10, 700),
      item('And a last body line', 10, 680),
    ]);
    expect(lines[0]).toEqual({ text: 'Big title', size: 1.3, heading: true });
    expect(lines[1]).toEqual({ text: 'Medium line', size: 1.2, heading: false });
    expect(lines[2]).toEqual({ text: 'Body text on the page', size: 1, heading: false });
  });

  it('marks short bold lines as headings', () => {
    const lines = linesFromItems([
      item('Day 3 · Riverton', 10, 720, { bold: true }),
      item('x'.repeat(81), 10, 700, { bold: true }),
      item('Plain short line', 10, 680),
    ]);
    expect(lines.map((line) => line.heading)).toEqual([true, false, false]);
  });

  it('is not a bold heading when only part of the line is bold', () => {
    const lines = linesFromItems([
      item('Hotel:', 10, 700, { bold: true }),
      item('Harbour View Inn', 45, 700),
    ]);
    expect(lines).toEqual([{ text: 'Hotel: Harbour View Inn', size: 1, heading: false }]);
  });

  it('ignores empty and whitespace items', () => {
    const lines = linesFromItems([
      item('', 10, 720),
      item('   ', 10, 700),
      item('Kept', 10, 680),
      item(' ', 40, 680),
    ]);
    expect(texts(lines)).toEqual(['Kept']);
  });

  it('an empty page gives []', () => {
    expect(linesFromItems([])).toEqual([]);
    expect(linesFromItems([item(' ', 10, 700)])).toEqual([]);
  });
});

describe('pagesToText', () => {
  const pages = [
    { number: 1, lines: [{ text: 'l1' }, { text: 'l2' }] },
    { number: 2, lines: [{ text: 'l3' }] },
  ];

  it('pagesToText joins pages and cuts', () => {
    expect(pagesToText(pages, 1000)).toEqual({ text: 'l1\nl2\n\nl3', cut: 0 });
    // 'l1\nl2\n\nl3' is 9 characters: 5 kept, 4 dropped.
    expect(pagesToText(pages, 5)).toEqual({ text: 'l1\nl2', cut: 4 });
  });

  it('pagesToText leaves out pages with no lines', () => {
    const withBlank = [pages[0], { number: 2, lines: [] }, { number: 3, lines: [{ text: 'l3' }] }];
    expect(pagesToText(withBlank, 1000)).toEqual({ text: 'l1\nl2\n\nl3', cut: 0 });
  });
});

describe('createPageCap', () => {
  const lines = (...texts) => texts.map((text) => ({ text, size: 1, heading: false }));
  const fill = (cap, pages) => pages.forEach((p, i) => cap.add(i + 1, p));

  it('keeps everything under the cap and counts it as pagesToText joins it', () => {
    const cap = createPageCap(1000);
    fill(cap, [lines('l1', 'l2'), [], lines('l3')]);
    expect(cap.pages.map((p) => p.number)).toEqual([1, 2, 3]);
    expect(pagesToText(cap.pages, 1000)).toEqual({ text: 'l1\nl2\n\nl3', cut: 0 });
    expect(cap.total).toBe(9);
  });

  it('stops adding lines at the cap, cuts the last line and still counts the rest', () => {
    const pages = [lines('alpha', 'bravo'), lines('charlie'), lines('delta')];
    const full = pagesToText(pages.map((l, i) => ({ number: i + 1, lines: l })), Infinity).text;
    for (const max of [0, 3, 5, 6, 8, 11, 12, 13, 15, 20, full.length]) {
      const cap = createPageCap(max);
      fill(cap, pages);
      const { text } = pagesToText(cap.pages, Infinity);
      expect(text.length).toBeLessThanOrEqual(max);
      expect(full.startsWith(text)).toBe(true);
      expect(cap.total).toBe(full.length);
      // every page read is still listed, the ones past the cap empty
      expect(cap.pages).toHaveLength(3);
    }
    const cap = createPageCap(9);
    fill(cap, pages);
    expect(cap.pages.map((p) => p.lines.map((l) => l.text))).toEqual([['alpha', 'bra'], [], []]);
    expect(cap.pages[0].lines[1]).toMatchObject({ size: 1, heading: false });
  });

  it('MIN_TEXT_CHARS is 20', () => {
    expect(MIN_TEXT_CHARS).toBe(20);
  });
});
