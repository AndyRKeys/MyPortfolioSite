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
 *   - a flight's context, by structure only: ✈ in the route, a table header
 *     whose first column is Flight ('Flight  Aircraft  Class'), or the
 *     flight number labelled directly ('Flight: ZZ 123' starting a line or
 *     a column); 'flight' in prose ('Arriving flight', 'your flight') never;
 *   - exactly one line holding two clock times and nothing else (spacing, a
 *     dash or an arrow): departure, arrival ('Collect 10:00  Return 17:00'
 *     is never one);
 *   - exactly one flight number (isFlightNumber), at the start of a line or
 *     labelled as above;
 *   - as a second guard, no word of a transfer, car hire, train, ferry or
 *     stay in the block (pick-up, car, hire, collect, coach, resort, meet,
 *     arrivals hall, train, platform, hotel, check-out, room, night…; not
 *     drop-off, which tickets print for bags, nor return: return flights).
 *   - both route ends airports (isAirportEnd): a table code printed with
 *     the place, a city the airport table knows (one airport or several),
 *     an airport's name, or an airport in that end's column of a two-column
 *     line in the section; a hotel, resort or city centre never is;
 *   - the times line at most 3 lines from the flight number line, and under
 *     no other header: a words-only line right above it must name departure,
 *     arrival or the flight ('Bag drop  Opens  Closes' never does) and name
 *     no opening, closing, lounge, bag, check-in, boarding, gate or parking
 *     times ('Departure lounge  Opens  Closes' never is the flight's);
 *   - two different airports: ends that resolve to the same one (an
 *     inter-terminal transfer 'LHR → LHR') are no flight.
 * The stop words are checked over the whole block, its heading too. Day
 * blocks (a tour itinerary's days, isDayBlock) are never read. Every leg
 * read here is flagged layout-read by utils/tripMailPasses.js.
 *   - a date the checks' text prints (printedDateOf): the first date of the
 *     first line holding one; a later date on that line is the arrival date.
 * A block whose legs can't all be read that way (two routes and one flight
 * number, a times line before the first route) gives none: never a guess.
 * A place's name is the route's text, or the code the block prints next to
 * it ('Sampleton (ZQA)'), as a model would name it. Each end's airport
 * (departure_airport, arrival_airport) is, in order: a code printed at that
 * end; the end's own text naming an airport; an airport named on the lines
 * below, in a row labelled for that end (Departure/From, Arrival/To) or in
 * that end's column (a terminal after it left out), and, when the table
 * knows the end's city, only one of that city's airports (endAirports); else
 * the city's only airport. A city with several airports and none named gets
 * no code (one is never guessed): its zone then comes from the city when its
 * airports share one. <key>_from says where each code came from (printed,
 * name, alias, city: the last two are flagged code-from-city). from_city /
 * to_city are the route's city text, trimmed.
 *
 * Pure functions, no model and no logging (PDF text is never logged).
 */
import { printedDates, parseClockTime } from './tripMailDates.js';
import { isFlightNumber } from './tripMailFields.js';
import { pdfBlocks, isKeptBlock, isDayBlock } from './tripMailPdfFocus.js';
import { printedDateOf } from './tripMailPassFlights.js';
import { lookupAirport, isAirportCity, airportCodeForName, airportCodeForAlias, airportCodeForCity, airportCodesForCity } from './airports.js';

const ARROW_RE = /✈\uFE0F?|→/u;
const ROUTE_RE = /^(.*?\p{L}.*?)\s*(✈\uFE0F?|→)\s*(.*?\p{L}.*?)$/u;
// A table header whose first column is Flight ('Flight  Aircraft  Class')
const FLIGHT_HEADER_RE = /^flights?$/i;
// Words of a transfer, car hire, train, ferry or stay: a section holding one is never a flight, a
// second guard behind the structure rules ('drop-off' left out: a ticket's 'Bag drop-off closes …')
const NOT_FLIGHT_RE = /(?<!\p{L})(?:transfers?|pick[- ]?ups?|shuttles?|cars?|hire|rentals?|vehicles?|collect(?:ion)?s?|coach(?:es)?|resorts?|meet|meeting points?|arrivals? hall|taxis?|drivers?|chauffeurs?|minibus(?:es)?|buses|bus|trains?|rail(?:way)?s?|platforms?|carriages?|stations?|ferr(?:y|ies)|sailings?|hotels?|check[- ]?outs?|rooms?|nights?|guest ?houses?|hostels?|lodges?|apartments?|accommodation)(?!\p{L})/iu;
// A words-only line above the times that names them as a flight's ('Departs  Arrives', 'Flight  Aircraft')
const TIMES_HEADER_RE = /(?<!\p{L})(?:dep(?:arts?|arture|arting)?|arr(?:ives?|ival|iving)?|take[- ]?off|lands?|landing|flights?)(?!\p{L})/iu;
// ...and names no other times a ticket prints near a flight ('Departure lounge  Opens  Closes',
// 'Bag drop at departure', 'Check-in for departure', 'Parking from departure  In  Out', a gate's)
const OTHER_TIMES_HEADER_RE = /(?<!\p{L})(?:opens?|opening|closes?|closing|lounges?|bags?|baggage|check[- ]?ins?|boarding|gates?|parking)(?!\p{L})/iu;
// Lines the times line may sit from the flight-number line ('ZZ 123 …' straight after the times, or a
// boarding pass's 'Boarding 07:35  Gate closes 07:50' and 'Departs  Arrives' between them)
const TIMES_NEAR = 3;
// A clock time (a dotted one only with am/pm, so a price or 10.15% never is)
const TIME_RE = /(?<![\d.:])\d{1,2}([:.])\d{2}(?:\s*([ap]\.?m\.?)(?![\p{L}]))?(?![\d%]|[.:]\d)/giu;
const NUMBER = String.raw`((?:[A-Z]{2}|[A-Z]\d|\d[A-Z]) ?\d{1,4})(?![A-Za-z0-9])`;
const NUMBER_START_RE = new RegExp(`^\\s*${NUMBER}`);
// A flight number labelled directly, the label starting the line or a column ('Flight ZZ 123',
// 'Flight: ZZ 123', 'Flight No. ZZ 123'); never 'flight' in prose ('Arriving flight ZZ 123')
const NUMBER_LABEL_RE = new RegExp(`(?:^|\\s{2,})(?:[Ff]light|FLIGHT)(?:\\s*(?:[Nn]o\\.?|NO\\.?|[Nn]umber|NUMBER))?\\s*[:#]?\\s*${NUMBER}`, 'u');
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

// A line of two clock times and nothing else (spacing, a dash or an arrow between) as
// [departs, arrives], else null: 'Collect 10:00  Return 17:00' or '09:00 to 13:00 drive' never
function timesOf(text) {
  const times = [];
  for (const m of text.matchAll(TIME_RE)) {
    const time = (m[1] === ':' || m[2]) ? parseClockTime(m[0]) : null;
    if (time) times.push(time);
  }
  if (times.length !== 2) return null;
  return /^[\s\-–—→>]*$/u.test(text.replace(TIME_RE, '')) ? times : null;
}

// The line's flight number: { number, labelled }, else null
function numberEntry(text) {
  const start = NUMBER_START_RE.exec(text);
  if (start && isFlightNumber(start[1])) return { number: start[1], labelled: false };
  const label = NUMBER_LABEL_RE.exec(text);
  return label && isFlightNumber(label[1]) ? { number: label[1], labelled: true } : null;
}

function numberOf(text) {
  return numberEntry(text)?.number ?? null;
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

// ── Airports

const cellsOf = (line) => line.trim().split(/\s{2,}/).map((c) => c.trim()).filter(Boolean);

// A text's airport code: a table code (bare or in brackets), else the airport its name or short name names
function airportCodeOfText(textValue, city) {
  const t = textValue.trim();
  if (/^[A-Z]{3}$/.test(t) && lookupAirport(t)) return t;
  const coded = /[([]\s*([A-Z]{3})\s*[)\]]/.exec(t);
  if (coded && lookupAirport(coded[1])) return coded[1];
  return airportCodeForName(t, city) || airportCodeForAlias(t) || null;
}

// A text naming an airport the table has: a code (bare or in brackets), the airport's name (with
// the end's city in front if given), or a common short name
const isAirportText = (textValue, city) => Boolean(airportCodeOfText(textValue, city));

/**
 * Whether a route end (index 0 from, 1 to) is an airport: a table code
 * printed with it, a city the table knows (one airport or several), an
 * airport's name, or an airport in that end's column of a two-column line
 * in the section (a column ticket prints the airports under the cities). A
 * hotel, resort or city centre never is.
 */
function isAirportEnd(side, index, texts) {
  const city = (CODED_RE.exec(side)?.[1] ?? side).trim();
  const code = placeOf(side, texts.join('\n'));
  if (/^[A-Z]{3}$/.test(code) && lookupAirport(code)) return true;
  if (isAirportCity(city) || isAirportText(side, null)) return true;
  return texts.some((line) => {
    const cells = cellsOf(line);
    return cells.length === 2 && isAirportText(cells[index], city);
  });
}

/**
 * The one airport a route end (index 0 from, 1 to) resolves to, as isAirportEnd finds it: a code
 * printed with it, its own name, that end's column of a two-column line, else its city's only
 * airport; null when it can't be told. Used only to reject a route whose ends are one airport
 * (Task 7's rule, unchanged); the leg's own codes come from endAirports.
 */
function endCode(side, index, texts) {
  const city = (CODED_RE.exec(side)?.[1] ?? side).trim();
  const code = placeOf(side, texts.join('\n'));
  if (/^[A-Z]{3}$/.test(code) && lookupAirport(code)) return code;
  const own = airportCodeOfText(side, null);
  if (own) return own;
  for (const line of texts) {
    const cells = cellsOf(line);
    const found = cells.length === 2 ? airportCodeOfText(cells[index], city) : null;
    if (found) return found;
  }
  return airportCodeForCity(city);
}

// ── Each end's airport for the leg

// A column cell without a terminal after the airport's name ('Narita International Airport
// Terminal 2', 'Linate Airport, T1'): the name alone is what the table knows
const TERMINAL_TAIL_RE = /[\s,]+(?:(?:[Tt]erminal|TERMINAL|[Tt]erm\.?)\s*[A-Z0-9]{1,2}|T\s*(?:\d{1,2}|[A-Z]\d))\s*$/u;
const withoutTerminal = (cell) => cell.replace(TERMINAL_TAIL_RE, '').trim();
// A row labelled for one end, whatever its column ('Departure  Sampleton Airport', 'To: ZQB')
const START_LABEL_RE = /^\s*(?:dep(?:art(?:s|ure|ing)?)?|from|origin)(?![\p{L}])\s*:?\s*/iu;
const END_LABEL_RE = /^\s*(?:arr(?:ive|ives|ival|iving)?|to|destination)(?![\p{L}])\s*:?\s*/iu;

// An end's city as the route line prints it, a code printed with it left out; null for a bare code
function cityOf(side) {
  const city = (CODED_RE.exec(side)?.[1] ?? side).trim();
  return city && !/^[A-Z]{3}$/.test(city) ? city : null;
}

// A text's airport with where it came from: { code, from: printed|name|alias }, else null
function airportOfText(textValue, city) {
  const t = textValue.trim();
  if (/^[A-Z]{3}$/.test(t) && lookupAirport(t)) return { code: t, from: 'printed' };
  const coded = /[([]\s*([A-Z]{3})\s*[)\]]/.exec(t);
  if (coded && lookupAirport(coded[1])) return { code: coded[1], from: 'printed' };
  const named = airportCodeForName(t, city);
  if (named) return { code: named, from: 'name' };
  const alias = airportCodeForAlias(t);
  return alias ? { code: alias, from: 'alias' } : null;
}

/**
 * Each route end's airport for the leg, as [{ code, from }] (code null when
 * it can't be told; from printed, name, alias or city), in order:
 *   1. a code printed at that end ('Sampleton (ZQA)', or the end a code);
 *   2. the end's own text naming an airport ('London Heathrow');
 *   3. an airport named (or coded) on the lines below: a row labelled
 *      Departure/From for the start and Arrival/To for the end, whatever its
 *      column; an unlabelled row by its columns (a two-column line cell by
 *      cell; a wider one when exactly two cells name airports). When the
 *      table knows an end's city, that end takes only one of the city's own
 *      airports: a name belonging to the other end's city goes to that end,
 *      one belonging to neither is ignored. An end whose city the table
 *      doesn't know (a made-up one) takes its column's airport, but never the
 *      airport the other end already has;
 *   4. else the city's only airport (from city).
 * A city with several airports and none named gets no code: never a guess.
 */
function endAirports(route, texts) {
  const sides = [route.from, route.to];
  const cities = sides.map((side) => (CODED_RE.exec(side)?.[1] ?? side).trim());
  const known = cities.map((city) => (isAirportCity(city) ? airportCodesForCity(city) : null));
  const sectionText = texts.join('\n');
  const ends = sides.map((side) => {
    const printed = placeOf(side, sectionText);
    if (/^[A-Z]{3}$/.test(printed) && lookupAirport(printed)) return { code: printed, from: 'printed' };
    return airportOfText(side, null) ?? { code: null, from: null };
  });
  const fits = (i, found) => !known[i] || known[i].has(found.code);
  const give = (i, found) => {
    if (!found || ends[i].code || !fits(i, found)) return;
    if (!known[i] && ends[1 - i].code === found.code) return;
    ends[i] = found;
  };
  // an unlabelled cell's airport: a known city's own airport goes to that end (both, as placed);
  // else, by its place, to an end whose city the table doesn't know
  const place = (found, at) => {
    if (!found) return;
    const owners = [0, 1].filter((i) => known[i]?.has(found.code));
    if (owners.length === 1) give(owners[0], found);
    else if (owners.length === 2 || !known[at]) give(at, found);
  };
  for (const line of texts.slice(1)) {
    if (ends.every((e) => e.code)) break;
    const label = START_LABEL_RE.test(line) ? 0 : END_LABEL_RE.test(line) ? 1 : -1;
    if (label >= 0) {
      const rest = line.replace(label === 0 ? START_LABEL_RE : END_LABEL_RE, '');
      const found = cellsOf(rest).map(withoutTerminal).map((cell) => airportOfText(cell, cities[label])).find((f) => f && fits(label, f));
      give(label, found);
      continue;
    }
    const cells = cellsOf(line).map(withoutTerminal);
    if (cells.length === 2) {
      cells.forEach((cell, i) => place(airportOfText(cell, cities[i]), i));
      continue;
    }
    if (cells.length < 2) continue;
    const named = cells.map((cell) => [0, 1].map((i) => airportOfText(cell, cities[i])).find(Boolean)).filter(Boolean);
    if (named.length === 2) named.forEach((found, i) => place(found, i));
  }
  return ends.map((e, i) => {
    if (e.code) return e;
    const only = airportCodeForCity(cities[i]);
    return only ? { code: only, from: 'city' } : { code: null, from: null };
  });
}

// One section (a route line to the next): its leg, or null when it isn't read whole
function legOf(texts, { text, receivedAt }) {
  const route = routeOf(texts[0]);
  const timesAt = texts.map((t, i) => (timesOf(t) ? i : -1)).filter((i) => i >= 0);
  const numbersAt = texts.map((t, i) => (numberOf(t) ? i : -1)).filter((i) => i >= 0);
  const numbers = [...new Map(numbersAt.map((i) => numberOf(texts[i])).map((n) => [normNumber(n), n])).values()];
  if (!route || timesAt.length !== 1 || numbers.length !== 1) return null;
  const times = [timesOf(texts[timesAt[0]])];
  // the times belong to the flight: near its number line, and under no other header ('Bag drop  Opens  Closes')
  if (!numbersAt.some((i) => Math.abs(i - timesAt[0]) <= TIMES_NEAR)) return null;
  const above = timesAt[0] > 0 ? texts[timesAt[0] - 1] : null;
  if (above && !routeOf(above) && !/\d/.test(above) && /\p{L}/u.test(above)
    && (!TIMES_HEADER_RE.test(above) || OTHER_TIMES_HEADER_RE.test(above))) return null;
  // both ends airports: a transfer to a hotel or resort is never a flight
  if (!isAirportEnd(route.from, 0, texts) || !isAirportEnd(route.to, 1, texts)) return null;
  // and two airports: a route whose ends are the same airport (an inter-terminal transfer) is none
  const fromCode = endCode(route.from, 0, texts);
  if (fromCode && fromCode === endCode(route.to, 1, texts)) return null;
  // a flight's context, by structure only: a plane route, a table header whose first column is
  // Flight, or a flight number labelled directly; and no transfer, car hire, train or stay word
  const header = texts.some((t) => {
    const cells = t.trim().split(/\s{2,}/);
    return cells.length >= 2 && FLIGHT_HEADER_RE.test(cells[0]);
  });
  const labelled = texts.some((t) => numberEntry(t)?.labelled);
  if (!route.plane && !header && !labelled) return null;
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
  const [dep, arr] = endAirports(route, texts);
  if (dep.code) Object.assign(leg, { departure_airport: dep.code, departure_airport_from: dep.from });
  if (arr.code) Object.assign(leg, { arrival_airport: arr.code, arrival_airport_from: arr.from });
  const [fromCity, toCity] = [cityOf(route.from), cityOf(route.to)];
  if (fromCity) leg.from_city = fromCity;
  if (toCity) leg.to_city = toCity;
  const arrival = dates[1] ? printedDateOf(dates[1], text, receivedAt) : null;
  if (arrival && arrival > date) leg.arrival_date = arrival;
  return leg;
}

// A joined block's legs, one per route line, or [] when any can't be read
function blockLegs(block, opts) {
  const texts = block.lines.map(textOfLine);
  // a transfer, car hire, train, ferry or stay word anywhere in the block, its heading too: none
  if (NOT_FLIGHT_RE.test(texts.join('\n'))) return [];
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
 * departs, arrives, and arrival_date when a later one is printed }), with
 * departure_airport / arrival_airport when resolved and from_city / to_city
 * (read by flightsValue with fromBlocks). text is the checks' text (a date
 * it doesn't print is never used); receivedAt gives the year of a date
 * printed without one. The same leg printed twice is one.
 */
export function flightBlockLegs(blocks, { text = '', receivedAt } = {}) {
  return uniqueLegs(joinRouteHeadings(blocks ?? []).filter((b) => isKeptBlock(b) && !isDayBlock(b)).flatMap((block) => blockLegs(block, { text, receivedAt })));
}

/** The flight legs every read PDF prints, each PDF on its own blocks, in PDF order, the same leg once. */
export function pdfFlightLegs(pdfs, opts) {
  return uniqueLegs((pdfs ?? []).flatMap((pdf) => flightBlockLegs(pdfBlocks(pdf), opts)));
}
