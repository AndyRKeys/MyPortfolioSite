/**
 * PDF text lines (#760). pdfjs gives a page as loose text items, each with a
 * position (x, and y growing upward as in PDF space), a height and a width.
 * linesFromItems rebuilds them into lines in reading order, top to bottom and
 * left to right, and gives each line its size relative to the page's body
 * size and a heading mark, so a later pass can cut a tour itinerary into days.
 *
 * Lines: items whose y is within 40 % of their height of the line's first
 * item join that line. Gaps: more than 3 average character widths is a table
 * column (two spaces), under 0.15 is one word split in two (no space), else
 * one space. Body size: the character-weighted median item height of the
 * page. Heading: the line's median height at least 1.25× body size, or every
 * item bold (the caller decides bold from the font's real name) and the line
 * at most 80 characters. In practice headings are by size only in PR 1:
 * getTextContent gives pdfjs's own font ids, not the fonts' real names, so
 * bold can't be read through it.
 *
 * pagesToText joins pages for the booking reader and cuts at a character cap.
 * createPageCap does the same cut while the pages are read (in the reader
 * child, so no text past the cap ever leaves it) and counts every character.
 * MIN_TEXT_CHARS: under this many characters over all pages, a PDF has no text.
 * Pure functions: no logging here (PDF text is never logged).
 */

const LINE_TOLERANCE = 0.4;      // × item height
const COLUMN_GAP = 3;            // × average character width: two spaces
const TOUCHING_GAP = 0.15;       // × average character width: no space
const HEADING_SIZE = 1.25;       // × body size
const BOLD_HEADING_MAX_CHARS = 80;
export const MIN_TEXT_CHARS = 20;

// ── Helpers
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// The height at which half the page's characters are smaller.
function bodySize(items) {
  const sorted = [...items].sort((a, b) => a.height - b.height);
  const total = sorted.reduce((sum, it) => sum + it.str.length, 0);
  let seen = 0;
  for (const it of sorted) {
    seen += it.str.length;
    if (seen * 2 >= total) return it.height;
  }
  return 0;
}

function groupLines(items) {
  const sorted = [...items].sort((a, b) => b.y - a.y);
  const lines = [];
  let current = null;
  for (const it of sorted) {
    if (current && Math.abs(it.y - current.y) <= LINE_TOLERANCE * it.height) {
      current.items.push(it);
    } else {
      current = { y: it.y, items: [it] };
      lines.push(current);
    }
  }
  return lines.map((line) => line.items.sort((a, b) => a.x - b.x));
}

// Widths cover the untrimmed string, so character width and gaps use it too;
// whitespace trimmed from either side of a gap still counts as a space.
function lineText(items) {
  const chars = items.reduce((sum, it) => sum + it.rawLength, 0);
  const charWidth = items.reduce((sum, it) => sum + it.width, 0) / chars;
  let text = items[0].str;
  for (let i = 1; i < items.length; i++) {
    const prev = items[i - 1];
    const gap = items[i].x - (prev.x + prev.width);
    if (gap > COLUMN_GAP * charWidth) text += '  ';
    else if (prev.trailingSpace || items[i].leadingSpace || gap >= TOUCHING_GAP * charWidth) text += ' ';
    text += items[i].str;
  }
  return text;
}

// ── Lines
export function linesFromItems(items) {
  const kept = items
    .filter((it) => typeof it.str === 'string' && it.str.trim() !== '')
    .map((it) => ({
      ...it,
      str: it.str.trim(),
      rawLength: it.str.length,
      leadingSpace: /^\s/.test(it.str),
      trailingSpace: /\s$/.test(it.str),
    }));
  if (kept.length === 0) return [];
  const body = bodySize(kept);
  return groupLines(kept).map((lineItems) => {
    const text = lineText(lineItems);
    const size = body > 0
      ? Math.round((median(lineItems.map((it) => it.height)) / body) * 100) / 100
      : 1;
    const bold = lineItems.every((it) => it.bold === true);
    const heading = size >= HEADING_SIZE || (bold && text.length <= BOLD_HEADING_MAX_CHARS);
    return { text, size, heading };
  });
}

// ── Text for the reader
export function pagesToText(pages, maxChars) {
  const full = pages
    .filter((page) => page.lines.length > 0)
    .map((page) => page.lines.map((line) => line.text).join('\n'))
    .join('\n\n');
  if (full.length <= maxChars) return { text: full, cut: 0 };
  return { text: full.slice(0, maxChars), cut: full.length - maxChars };
}

// ── Cut while reading
// add(number, lines) for each page read, in order. Lines are kept while the
// text, joined the way pagesToText joins it (\n between lines, \n\n between
// pages with text), fits in maxChars; the line that doesn't fit is cut to
// the room left, and later lines are dropped (a cap that falls on a line or
// page break keeps the text before it: up to 2 characters short). Every page read stays listed
// (past the cap with no lines). total counts all the text, kept or not.
export function createPageCap(maxChars) {
  const pages = [];
  let total = 0;
  let kept = 0;
  let full = false;
  return {
    add(number, lines) {
      const out = [];
      lines.forEach((line, i) => {
        const gap = i > 0 ? 1 : (total > 0 ? 2 : 0);
        total += gap + line.text.length;
        if (full) return;
        const room = maxChars - kept - gap;
        if (line.text.length <= room) {
          out.push(line);
          kept += gap + line.text.length;
          return;
        }
        if (room > 0) {
          out.push({ ...line, text: line.text.slice(0, room) });
          kept += gap + room;
        }
        full = true;
      });
      pages.push({ number, lines: out });
    },
    get pages() { return pages; },
    get total() { return total; },
  };
}
