/**
 * OCR words as PDF text items (#760). Made-up Tesseract TSV (no real tour,
 * town or name): the items it gives must rebuild into lines, with a bigger
 * word marked as a heading, exactly as for a text PDF.
 */
import { describe, it, expect } from 'vitest';
import { tsvToItems } from '../../utils/tripMailOcr.js';
import { linesFromItems } from '../../utils/tripMailPdfLines.js';

const HEADER = 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext';
const row = (level, left, top, width, height, conf, text = '') =>
  [level, 1, 1, 1, 1, 1, left, top, width, height, conf, text].join('\t');

// A page 1000 px high: a big heading, then two lines of body text
const TSV = [
  HEADER,
  row(1, 0, 0, 800, 1000, -1),
  row(2, 100, 100, 500, 200, -1),
  row(4, 100, 100, 400, 60, -1),
  row(5, 100, 100, 110, 60, 96.5, 'Day'),
  row(5, 230, 100, 30, 60, 95.1, '1'),
  row(5, 280, 100, 300, 60, 91.0, 'Sampleton'),
  row(4, 100, 200, 400, 30, -1),
  row(5, 100, 200, 120, 30, 93.2, 'Walking'),
  row(5, 235, 200, 60, 30, 92.4, 'tour'),
  row(5, 310, 200, 120, 30, 90.7, 'included'),
  row(5, 100, 250, 90, 30, 88.0, 'Dinner'),
  row(5, 205, 250, 30, 30, 87.0, 'at'),
  row(5, 250, 250, 100, 30, 86.0, 'hotel'),
  row(5, 400, 250, 40, 30, -1, ''),
  '',
].join('\n');

describe('tsvToItems', () => {
  it('keeps word rows only, with y growing upward', () => {
    const items = tsvToItems(TSV, 1000);
    expect(items).toHaveLength(9);
    expect(items[0]).toEqual({ str: 'Day', x: 100, y: 840, height: 60, width: 110, fontName: 'ocr' });
    expect(items.every((it) => it.fontName === 'ocr')).toBe(true);
  });

  it('gives items linesFromItems turns into lines, the bigger one a heading', () => {
    const lines = linesFromItems(tsvToItems(TSV, 1000));
    expect(lines.map((l) => l.text)).toEqual(['Day 1 Sampleton', 'Walking tour included', 'Dinner at hotel']);
    expect(lines[0].heading).toBe(true);
    expect(lines.slice(1).every((l) => l.heading === false)).toBe(true);
  });

  it('drops words with a negative confidence and blank words', () => {
    const tsv = [HEADER, row(5, 10, 10, 50, 20, -1, 'ghost'), row(5, 70, 10, 50, 20, 0, 'kept'), row(5, 130, 10, 50, 20, 50, '  ')].join('\n');
    expect(tsvToItems(tsv, 100).map((it) => it.str)).toEqual(['kept']);
  });

  it('gives nothing for empty or malformed output', () => {
    expect(tsvToItems('', 100)).toEqual([]);
    expect(tsvToItems(undefined, 100)).toEqual([]);
    expect(tsvToItems(HEADER, 100)).toEqual([]);
    expect(tsvToItems('not\ta\ttsv\n5\t1\t2', 100)).toEqual([]);
    expect(tsvToItems([HEADER, row(5, 'x', 10, 50, 20, 90, 'bad')].join('\n'), 100)).toEqual([]);
  });
});
