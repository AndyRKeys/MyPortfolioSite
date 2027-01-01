/**
 * Flight blocks read in code (#776, added after the dev run). An airline
 * e-ticket PDF in a column layout prints each flight as one block: a route
 * heading ('Sampleton ✈ Exampleville'), a table header, a line of two clock
 * times (departure, arrival), a line starting with the flight number, a line
 * with the departure date (and the arrival date), then the cities and
 * airports. A small model given that block can still answer no legs, so
 * when the flights pass's answer gives none, utils/tripMailPasses.js reads
 * the blocks here instead, and the legs go through flightsValue and the
 * model path's checks exactly as a model answer would.
 *
 * The blocks are the model's own (pdfBlocks, kept by isKeptBlock), except
 * that a block holding only a route line (and perhaps a table header) joins
 * the next block on its page: the times line is a heading of its own, so a
 * table header between the two headings cuts the flight in two. A leg needs,
 * between one route line and the next (or the block's end), all of:
 *   - the route line: two place names around ✈ or → (a dash is never one;
 *     a second arrow, a connection under one number, is not read);
 *   - a flight's context: ✈, or → with the word 'flight' in the section
 *     (a table header or a label), and no word of a transfer, train, ferry
 *     or stay (pick-up, drop-off, train, platform, station, hotel,
 *     check-out, room, night…): a voucher or rail ticket with two times and
 *     a number of a flight number's shape is never a flight;
 *   - exactly one line with exactly two clock times: departure, arrival;
 *   - exactly one flight number (isFlightNumber), at the start of a line or
 *     after 'Flight';
 *   - a date the checks' text prints (printedDateOf): the first date of the
 *     first line holding one; a later date on that line is the arrival date.
 * A block whose legs can't all be read that way (two routes and one flight
 * number, a times line before the first route) gives none: never a guess.
 * A place's airport code only when the block prints it next to the place
 * ('Sampleton (ZQA)'); the leg then names the code, as a model would.
 *
 * Pure functions, no model and no logging (PDF text is never logged).
 */
import { printedDates, parseClockTime } from './tripMailDates.js';
import { isFlightNumber } from './tripMailFields.js';
import { pdfBlocks, isKeptBlock } from './tripMailPdfFocus.js';
import { printedDateOf } from './tripMailPassFlights.js';

const ARROW_RE = /✈\uFE0F?|→/u;
const ROUTE_RE = /^(.*?\p{L}.*?)\s*(✈\uFE0F?|→)\s*(.*?\p{L}.*?)$/u;
// The word flight (a table header 'Flight  Aircraft', a label 'Flight ZZ 123')
const FLIGHT_WORD_RE = /(?<!\p{L})flights?(?!\p{L})/iu;
// Words of a transfer, a train, a ferry or a stay: a section holding one is never a flight
// (a voucher 'Pick-up 08:30  Drop-off 09:15' beside the guest's flight number, a train's 'ES 9014')
const NOT_FLIGHT_RE = /(?<!\p{L})(?:transfers?|pick[- ]?ups?|drop[- ]?offs?|shuttles?|taxis?|drivers?|chauffeurs?|minibus(?:es)?|buses|bus|trains?|rail(?:way)?s?|platforms?|carriages?|stations?|ferr(?:y|ies)|sailings?|hotels?|check[- ]?outs?|rooms?|nights?|guest ?houses?|hostels?|lodges?|apartments?|accommodation)(?!\p{L})/iu;
// A clock time (a dotted one only with am/pm, so a price or 10.15% never is)
const TIME_RE = /(?<![\d.:])\d{1,2}([:.])\d{2}(?:\s*([ap]\.?m\.?)(?![\p{L}]))?(?![\d%]|[.:]\d)/giu;
const NUMBER = String.raw`((?:[A-Z]{2}|[A-Z]\d|\d[A-Z]) ?\d{1,4})(?![A-Za-z0-9])`;
const NUMBER_START_RE = new RegExp(`^\\s*${NUMBER}`);
const NUMBER_AFTER_RE = new RegExp(`(?<!\\p{L})(?:[Ff]light|FLIGHT)(?:\\s*(?:[Nn]o\\.?|NO\\.?|[Nn]umber|NUMBER))?\\s*[:#]?\\s*${NUMBER}`, 'u');
const CODED_RE = /^(.*?)\s*[([]\s*([A-Z]{3})\s*[)\]]$/;

const textOfLine = (l) => String(l?.text ?? '');
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const normNumber = (n) => n.replace(/\s+/g, '').toUpperCase();

// ── Line readers

const routeOf = (text) => {
  const m = ROUTE_RE.exec(text.trim());
  // a second arrow (a connection 'A ✈ B ✈ C' under one number) is not read
  if (!m || ARROW_RE.test(m[1]) || ARROW_RE.test(m[3])) return null;
  return { from: m[1].trim(), to: m[3].trim(), plane: m[2] !== '→' };
};

// The line's two clock times as [departs, arrives], else null (none, one, or three or more)
function timesOf(text) {
  const times = [];
  for (const m of text.matchAll(TIME_RE)) {
    const time = (m[1] === ':' || m[2]) ? parseClockTime(m[0]) : null;
    if (time) times.push(time);
  }
  return times.length === 2 ? times : null;
}

function numberOf(text) {
  const m = NUMBER_START_RE.exec(text) ?? NUMBER_AFTER_RE.exec(text);
  return m && isFlightNumber(m[1]) ? m[1] : null;
}

// The same leg (flight number, date and departure) once, first kept
function uniqueLegs(legs) {
  const seen = new Set();
  return legs.filter((leg) => {
    const key = `${normNumber(leg.flight_number)}|${leg.date}|${leg.departs}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ── Blocks

const isRouteOnly = (block) => {
  const texts = block.lines.map(textOfLine);
  return texts.some(routeOf) && !texts.some(timesOf) && !texts.some(numberOf);
};

// The blocks with each route-only block joined to the next block on its page
function joinRouteHeadings(blocks) {
  const out = [];
  let pending = null;
  for (const block of blocks) {
    const current = pending && pending.page === block.page ? { page: block.page, lines: [...pending.lines, ...block.lines] } : block;
    if (pending && current === block) out.push(pending);
    pending = null;
    if (isRouteOnly(current)) pending = current;
    else out.push(current);
  }
  if (pending) out.push(pending);
  return out;
}

// A place and the code printed next to it in the section, as the leg names it
function placeOf(side, sectionText) {
  const coded = CODED_RE.exec(side);
  if (coded) return coded[2];
  const next = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(side)}\\s*[([]\\s*([A-Z]{3})\\s*[)\\]]`, 'u').exec(sectionText);
  return next ? next[1] : side;
}

// One section (a route line to the next): its leg, or null when it isn't read whole
function legOf(texts, { text, receivedAt }) {
  const route = routeOf(texts[0]);
  const times = texts.map(timesOf).filter(Boolean);
  const numbers = [...new Map(texts.map(numberOf).filter(Boolean).map((n) => [normNumber(n), n])).values()];
  if (!route || times.length !== 1 || numbers.length !== 1) return null;
  // a flight's context: a plane route, or an arrow with the word flight; never a transfer, train or stay
  const sectionWords = texts.join('\n');
  if (!route.plane && !FLIGHT_WORD_RE.test(sectionWords)) return null;
  if (NOT_FLIGHT_RE.test(sectionWords)) return null;
  const dates = texts.map((t) => [...printedDates(t, receivedAt)]).find((list) => list.length) ?? [];
  const date = dates.length ? printedDateOf(dates[0], text, receivedAt) : null;
  if (!date) return null;
  const sectionText = texts.join('\n');
  const leg = {
    flight_number: numbers[0],
    from: placeOf(route.from, sectionText),
    to: placeOf(route.to, sectionText),
    date,
    departs: times[0][0],
    arrives: times[0][1],
  };
  const arrival = dates[1] ? printedDateOf(dates[1], text, receivedAt) : null;
  if (arrival && arrival > date) leg.arrival_date = arrival;
  return leg;
}

// A joined block's legs, one per route line, or [] when any can't be read
function blockLegs(block, opts) {
  const texts = block.lines.map(textOfLine);
  const starts = texts.map((t, i) => (routeOf(t) ? i : -1)).filter((i) => i >= 0);
  if (!starts.length) return [];
  const before = texts.slice(0, starts[0]);
  if (before.some(timesOf) || before.some(numberOf)) return [];
  const legs = starts.map((start, i) => legOf(texts.slice(start, starts[i + 1] ?? texts.length), opts));
  return legs.every(Boolean) ? legs : [];
}

/**
 * The flight legs one PDF's blocks (pdfBlocks) print, in order, each in the
 * flights answer's shape ({ flight_number, from, to, date ('YYYY-MM-DD'),
 * departs, arrives, and arrival_date when a later one is printed }). text is
 * the checks' text (a date it doesn't print is never used); receivedAt gives
 * the year of a date printed without one. The same leg printed twice is one.
 */
export function flightBlockLegs(blocks, { text = '', receivedAt } = {}) {
  return uniqueLegs(joinRouteHeadings(blocks ?? []).filter(isKeptBlock).flatMap((block) => blockLegs(block, { text, receivedAt })));
}

/** The flight legs every read PDF prints, each PDF on its own blocks, in PDF order, the same leg once. */
export function pdfFlightLegs(pdfs, opts) {
  return uniqueLegs((pdfs ?? []).flatMap((pdf) => flightBlockLegs(pdfBlocks(pdf), opts)));
}
