/**
 * Travel blocks of a PDF (#760, PR 1 addendum). A small local model given a
 * whole e-ticket loses its one flight among pages of baggage rules, payment
 * details and notices, so it is given only the blocks that look like travel.
 *
 * Blocks: a read PDF's lines (utils/tripMailPdfLines.js) are cut at every
 * page break and at every heading line; a heading right after another
 * heading (a route heading, then the times line also marked by size) stays
 * in the same block, so one flight is never split from its own times. A
 * `Day N` heading always starts a block, even right after a title heading
 * (a heading under it, such as the day's town, stays in its block), and so
 * does a `Day N` line on its own that isn't marked by size ('DAY 1', 'Day 3 ·
 * Town'): a scanned itinerary's OCR'd day lines rarely are.
 *
 * Signals, all read in code: a clock time ('time'), a date ('date',
 * printedDates), a flight number ('flight', isFlightNumber), an airport code
 * or name in the airport table ('airport'), an arrow between two place names
 * ('route'), a booking word such as depart, check-in or hotel ('word'), and a
 * booking reference with its label ('reference', emailReference). A block
 * with at least 2 different kinds is kept, and so is one holding a
 * reference. A tour's days are never dropped: when 2 blocks or more start
 * with a `Day N` heading, every such block is kept, whatever its signals
 * (a plain day of sightseeing has few). focusPdf joins the kept blocks as pagesToText joins pages (a
 * blank line between blocks); when none is kept the PDF goes in whole, so a
 * layout these signals don't know loses nothing. Code checks never use this:
 * they read the full text.
 *
 * Pure functions: no logging here (PDF text is never logged).
 */
import { printedDates, parseClockTime } from './tripMailDates.js';
import { isFlightNumber, emailReference } from './tripMailFields.js';
import { lookupAirport, airportCodeForName, airportCodeForAlias, aliasCodesPrinted } from './airports.js';
import { CODE_STOPLIST } from './tripMailAirports.js';
import { pdfText, PDF_LIMITS } from './tripMailPdf.js';

const MIN_KINDS = 2;
const MIN_DAY_BLOCKS = 2;
const DAY_HEADING_RE = /^day\s*\d{1,2}\b/i;
// A Day N line not marked by size: 'DAY 1' alone, or followed by a separator
// ('Day 3 · Town', 'DAY 4: …'), never a sentence ('Day 3 you ride …'). OCR
// word boxes follow letter shapes, so a scanned itinerary's day lines are
// rarely tall enough to be headings.
const DAY_LINE_RE = /^day\s*\d{1,2}(?:\s*$|\s*[·:|\-–—])/i;

// A line that starts a tour itinerary's day: a Day N heading, or a Day N line on its own
const isDayHeading = (l) => {
  const text = String(l?.text ?? '').trim();
  return l?.heading ? DAY_HEADING_RE.test(text) : DAY_LINE_RE.test(text);
};

// ── Blocks

/** The PDF's blocks in reading order: [{ page (1-based), lines }]. */
export function pdfBlocks(result) {
  const blocks = [];
  for (const [i, page] of (result?.pages ?? []).entries()) {
    let current = null;
    let prevHeading = false;
    for (const l of page.lines ?? []) {
      if (!current || (l.heading && !prevHeading) || isDayHeading(l)) {
        current = { page: page.number ?? i + 1, lines: [] };
        blocks.push(current);
      }
      current.lines.push(l);
      prevHeading = Boolean(l.heading);
    }
  }
  return blocks;
}

// ── Signals

// A clock time: 10:15, 8.40 pm (a dotted time only with am/pm, so 10.15% or a price is never one)
const TIME_RE = /(?<![\d.:])\d{1,2}([:.])\d{2}(?:\s*([ap]\.?m\.?)(?![\p{L}]))?(?![\d%]|[.:]\d)/giu;
// A flight number as printed: two letters (space optional), or a letter and a digit with a space ('U2 8123')
const FLIGHT_RE = /(?<![A-Za-z0-9])(?:[A-Z]{2} ?|[A-Z]\d |\d[A-Z] )\d{1,4}(?![A-Za-z0-9])/g;
const BRACKET_CODE_RE = /[([]\s*([A-Z]{3})\s*[)\]]/g;
const ROUTE_RE = /[\p{L})]\s*(?:✈\uFE0F?|→|->|⟶|➝|➔|➜)\s*[\p{L}(]/u;
const WORD_RE = /\b(?:depart\w*|arriv\w*|check[- ]?in|check[- ]?out|pick[- ]?up|drop[- ]?off|flights?|trains?|hotels?|reference|confirmation)\b/i;

const isCode = (code) => !CODE_STOPLIST.has(code) && Boolean(lookupAirport(code));

function hasTime(text) {
  for (const m of text.matchAll(TIME_RE)) {
    if ((m[1] === ':' || m[2]) && parseClockTime(m[0])) return true;
  }
  return false;
}

// A table cell is a line's text between column gaps (two spaces or more)
function hasAirport(text, cells) {
  for (const m of text.matchAll(BRACKET_CODE_RE)) if (isCode(m[1])) return true;
  if (aliasCodesPrinted(text).length) return true;
  return cells.some((cell) => (/^[A-Z]{3}$/.test(cell) && isCode(cell))
    || (/\s/.test(cell) && Boolean(airportCodeForName(cell) || airportCodeForAlias(cell))));
}

/** The kinds of travel signal a block holds. */
export function blockSignals(block) {
  const lines = (block?.lines ?? []).map((l) => String(l.text ?? ''));
  const text = lines.join('\n');
  const cells = lines.flatMap((l) => l.split(/\s{2,}/)).map((c) => c.trim()).filter(Boolean);
  const kinds = new Set();
  if (hasTime(text)) kinds.add('time');
  if (printedDates(text).size) kinds.add('date');
  if ([...text.matchAll(FLIGHT_RE)].some((m) => isFlightNumber(m[0]))) kinds.add('flight');
  if (hasAirport(text, cells)) kinds.add('airport');
  if (ROUTE_RE.test(text)) kinds.add('route');
  if (WORD_RE.test(text)) kinds.add('word');
  if (emailReference(text)) kinds.add('reference');
  return kinds;
}

/** Whether a block goes to the model: 2 signal kinds or more, or a booking reference. */
export function isKeptBlock(block) {
  const kinds = blockSignals(block);
  return kinds.size >= MIN_KINDS || kinds.has('reference');
}

/** Whether a block starts with a Day N heading or line (a tour itinerary's day). */
export const isDayBlock = (block) => isDayHeading(block?.lines?.[0]);

// ── Focus

/**
 * The text the model is given for one read PDF: { text, blocks (total),
 * kept, keptBlocks (the kept blocks themselves, for the viewer's marks) }.
 * text is the kept blocks joined (lines by \n, blocks by a blank line), cut
 * at the reader's character cap, or the whole PDF (pdfText) when none is kept.
 */
export function focusPdf(result) {
  const blocks = pdfBlocks(result);
  const tour = blocks.filter(isDayBlock).length >= MIN_DAY_BLOCKS;
  const keptBlocks = blocks.filter((b) => (tour && isDayBlock(b)) || isKeptBlock(b));
  if (!keptBlocks.length) return { text: pdfText(result), blocks: blocks.length, kept: 0, keptBlocks };
  const text = keptBlocks.map((b) => b.lines.map((l) => l.text).join('\n')).join('\n\n').slice(0, PDF_LIMITS.maxChars);
  return { text, blocks: blocks.length, kept: keptBlocks.length, keptBlocks };
}
