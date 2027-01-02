/**
 * The focused passes (#776): what utils/tripMailExtract.js asks the local
 * model when its single question on a forwarded booking didn't read it. A
 * small model can answer the full booking schema for a short email, but not
 * for a long e-ticket or a 13-day itinerary, so it is asked small questions
 * instead. They run only in these cases, so an email that reads today is
 * read exactly as before, with the same model calls:
 *
 * When the single question gives no booking (runPasses):
 *   1. the tour reader, when the PDFs (or the body) hold 2 or more Day
 *      blocks: one day question per chunk (num_ctx 4096, at most 20, and no
 *      new question after 600 s in all; later days keep their heading as
 *      their day line), assembled into one tour booking
 *      (utils/tripMailTour.js);
 *   2. the flights pass, when the body or a kept non-day PDF block holds a
 *      flight number or a route heading (blockSignals): every flight leg
 *      (utils/tripMailPassFlights.js), read by the model path's own checks;
 *      when the model's answer gives no usable leg (empty, not JSON or a
 *      model error), the PDFs' flight blocks read in code
 *      (utils/tripMailFlightBlocks.js) take its place, through the same
 *      checks (source=blocks, flight_blocks=N on the marker); with the
 *      passes stopped, the blocks are still read, with no question
 *      (outcome=stopped);
 *   3. the items pass, unless the tour gave a booking, when the body or a
 *      kept non-day PDF block holds a stay, car or activity word with a date:
 *      every stay, car hire and activity (utils/tripMailPassItems.js), read
 *      the same way.
 *   All bookings found, in that order; with several, none keeps the
 *   email's printed reference (whose it is can't be known).
 *
 * When the single question gives bookings (improveBookings):
 *   - a tour booking (with 2 or more Day chunks) that has at most one
 *     segment, or a segment on a stand-in date (date-missing): the tour
 *     reader runs, and its booking replaces that one when it has more
 *     segments (a tour read with its dated stays costs no day questions);
 *   - a flight booking with a leg on a stand-in date (date-missing), with no
 *     departure time, or with no airport code and a fallback zone: the
 *     flights pass runs once, and fills only those empty fields on the legs
 *     its flight numbers match (fillFlights). Nothing read is replaced. A
 *     leg to fill that the answer lacks may be filled from the flight
 *     blocks read in code (after a model error too, and with the passes
 *     stopped, with no question).
 *
 * The first pass model call that throws (a timeout, Ollama down) stops every
 * later pass and day question for that email (withStop): no long waits on a
 * model that is down. The flight blocks read in code ask no model, so they
 * still run. The single question's own error doesn't stop them (a
 * timeout on the big question is what the small ones can survive).
 *
 * The model's answers are data, checked in code by the modules above. Logs
 * carry counts and outcomes only: a debug line per model call
 * (`pass=flights|items|tour-day outcome=… legs=N|items=N|day=N ms=N`, the
 * flights line ending ` source=model|blocks`), the
 * tour's unread and misnumbered days as counts, and the marker note
 * (passesNote). Never a town, name, flight number, reference or date.
 */
import { logger } from './logger.js';
import { localInstant } from './tripTime.js';
import { lookupAirport } from './airports.js';
import { blockSignals, isKeptBlock, isDayBlock, pdfBlocks } from './tripMailPdfFocus.js';
import { buildFlightsPrompt, flightsValue, isPrinted } from './tripMailPassFlights.js';
import { pdfFlightLegs } from './tripMailFlightBlocks.js';
import { buildItemsPrompt, itemsValue } from './tripMailPassItems.js';
import { dayChunks, buildDayPrompt, readDay, assembleTour, DAY_CTX } from './tripMailTour.js';
import { ZONE_REASONS } from './tripMailText.js';
import { CreateBookingSchema } from '../middleware/validate.js';

const LOG = '[trips/mail] extract —';
export const DAY_QUESTIONS_MAX = 20;
export const TOUR_TIME_MS = 600_000;
const MIN_DAY_CHUNKS = 2;

// A stay, car hire or activity word (the items pass needs one beside a date)
const ITEM_WORD_RE = /\b(?:check[- ]?in|check[- ]?out|pick[- ]?up|drop[- ]?off|hotels?|guest ?houses?|lodges?|lodging|hostels?|apartments?|rentals?|car hire|hire car|activit(?:y|ies)|excursions?)\b/i;
const ZONE_FLAGS = new Set(Object.values(ZONE_REASONS));

// ── Signals

const blockText = (block) => block.lines.map((l) => String(l.text ?? '')).join('\n');

/**
 * Which passes the email has signals for: { flight, items }. Read on the
 * body as one block and on each PDF's kept blocks that aren't Day blocks.
 */
export function passSignals({ bodyText = '', pdfs = [] } = {}) {
  const body = { lines: String(bodyText ?? '').split('\n').map((text) => ({ text })) };
  const blocks = [body, ...pdfs.flatMap((pdf) => pdfBlocks(pdf).filter((b) => !isDayBlock(b) && isKeptBlock(b)))];
  let flight = false;
  let items = false;
  for (const block of blocks) {
    const kinds = blockSignals(block);
    if (kinds.has('flight') || kinds.has('route')) flight = true;
    if (kinds.has('date') && ITEM_WORD_RE.test(blockText(block))) items = true;
  }
  return { flight, items };
}

// ── The model calls

// ctx with its ollama wrapped: the first call that throws marks the model
// down (logged once), and every later call throws at once without asking
function withStop(ctx) {
  const state = { down: false };
  const ollama = async (prompt, opts) => {
    if (state.down) throw new Error('model down');
    try {
      return await ctx.ollama(prompt, opts);
    } catch (err) {
      state.down = true;
      logger.debug(`${LOG} passes stopped — reason=model-error err=${err?.name ?? 'Error'}`);
      throw err;
    }
  };
  return { ...ctx, ollama, isDown: () => state.down };
}

// One flights or items question: its checked value (null when none), one
// debug line. fallback(result), when given, may put legs read in code in
// place of the model's (result.source 'blocks'); the line keeps the model's
// outcome and counts what is used, with its source
async function askPass(name, prompt, read, { ollama, now }, fallback = null) {
  const started = now();
  let result;
  try {
    result = read(await ollama(prompt));
  } catch {
    result = { outcome: 'model-error', value: null };
  }
  if (fallback) result = fallback(result);
  const count = name === 'flights' ? `legs=${result.legs ?? 0}` : `items=${result.items ?? 0}`;
  const source = name === 'flights' ? ` source=${result.source ?? 'model'}` : '';
  logger.debug(`${LOG} pass=${name} outcome=${result.outcome} ${count} ms=${now() - started}${source}`);
  return result;
}

// ── The flight blocks (utils/tripMailFlightBlocks.js)

// An answer with no usable legs: empty, not JSON, or a model error (the block reader asks no model)
const answeredNothing = (result) => !result.value;

// The PDFs' flight blocks read in code, checked by flightsValue as a model answer: its segments ([] when none)
function blockSegments(ctx) {
  const legs = pdfFlightLegs(ctx.pdfs, { text: ctx.emailText, receivedAt: ctx.receivedAt });
  if (!legs.length) return [];
  // counts only: ends given an airport code (none for a city with several and no airport named) and a city
  const ends = legs.flatMap((l) => [[l.departure_airport, l.from_city], [l.arrival_airport, l.to_city]]);
  logger.debug(`${LOG} flight blocks — legs=${legs.length} ends=${ends.length} codes=${ends.filter(([code]) => code).length} cities=${ends.filter(([, city]) => city).length}`);
  return flightsValue(JSON.stringify({ legs }), { text: ctx.emailText, receivedAt: ctx.receivedAt, fromBlocks: true }).value?.bookings[0].segments ?? [];
}

// The model's answer, else (none usable) the blocks' legs in its place: { ...answer, source, blocks }
function withBlockLegs(ctx) {
  return (result) => {
    if (!answeredNothing(result)) return result;
    const segments = blockSegments(ctx);
    if (!segments.length) return result;
    return { outcome: result.outcome, legs: segments.length, value: { bookings: [{ type: 'flight', segments }] }, source: 'blocks', blocks: segments.length };
  };
}

// With the passes stopped (a model call threw), the flight blocks alone,
// with no question: the fallback's answer, logged as outcome=stopped, or
// null when the blocks give no leg
function blocksWhenStopped(fallback) {
  const result = fallback({ outcome: 'stopped', value: null });
  if (!result.value) return null;
  logger.debug(`${LOG} pass=flights outcome=stopped legs=${result.legs} ms=0 source=blocks`);
  return result;
}

// Every segment read from the flight blocks is flagged for the owner to check (layout-read)
const LAYOUT_FLAG = { field: 'start_date', reason: 'layout-read' };
const withLayoutFlag = (flags) => (flags.some((f) => f.reason === LAYOUT_FLAG.reason) ? flags : [...flags, LAYOUT_FLAG]);
const layoutFlagged = (entry) => ({ ...entry, flags: { ...entry.flags, segments: entry.flags.segments.map(withLayoutFlag) } });

const askFlights = (ctx, fallback = null) => askPass('flights', buildFlightsPrompt({ subject: ctx.subject, text: ctx.modelText, budget: ctx.budget }),
  (raw) => flightsValue(raw, { text: ctx.emailText, receivedAt: ctx.receivedAt }), ctx, fallback);
const askItems = (ctx) => askPass('items', buildItemsPrompt({ subject: ctx.subject, text: ctx.modelText, budget: ctx.budget }),
  (raw) => itemsValue(raw, { text: ctx.emailText, receivedAt: ctx.receivedAt }), ctx);

// Repeated and missing printed day numbers, as counts
function numberingNote(chunks) {
  const numbers = chunks.map((c) => c.day).filter((n) => n != null);
  const seen = new Set(numbers);
  const dup = numbers.length - seen.size;
  let missing = 0;
  for (let n = 1; n <= chunks.length; n += 1) if (!seen.has(n)) missing += 1;
  return dup || missing ? ` days_dup=${dup} days_missing=${missing}` : '';
}

/**
 * The tour's days read a question at a time: { days (readDay's day per
 * chunk, null when unread or unusable), asked, read (days with a town) }.
 * At most DAY_QUESTIONS_MAX questions, none started after TOUR_TIME_MS or
 * once isDown() (the model threw).
 */
export async function readTourDays(chunks, { ollama, now, isDown }) {
  const started = now();
  const days = chunks.map(() => null);
  let asked = 0;
  let stop = null;
  for (const [i, chunk] of chunks.entries()) {
    if (i >= DAY_QUESTIONS_MAX) { stop = 'cap'; break; }
    if (now() - started >= TOUR_TIME_MS) { stop = 'time'; break; }
    if (isDown?.()) { stop = 'model-error'; break; }
    const t0 = now();
    let outcome;
    try {
      const answer = readDay(await ollama(buildDayPrompt(chunk), { ctx: DAY_CTX }), chunk);
      outcome = answer.outcome;
      days[i] = answer.day;
    } catch {
      outcome = 'model-error';
    }
    asked += 1;
    logger.debug(`${LOG} pass=tour-day outcome=${outcome} day=${i + 1} ms=${now() - t0}`);
  }
  const read = days.filter((d) => d?.town).length;
  const unread = stop ? ` days_unread=${chunks.length - asked} reason=${stop}` : '';
  logger.debug(`${LOG} tour — days=${chunks.length} asked=${asked} days_read=${read}${unread}${numberingNote(chunks)}`);
  return { days, asked, read };
}

// The tour reader's booking ({ booking, flags }, unfiled when its dates are
// only the received date), or null, and the days read
async function tourEntry(chunks, ctx) {
  const { days, read } = await readTourDays(chunks, ctx);
  const tour = assembleTour({ chunks, days, text: ctx.emailText, subject: ctx.subject, provider: ctx.provider, receivedAt: ctx.receivedAt, pdfs: ctx.pdfs });
  if (!tour) return { entry: null, read };
  const entry = { booking: tour.booking, flags: tour.flags };
  if (tour.flags.segments.flat().some((f) => f.reason === 'date-missing')) entry.unfiled = true;
  return { entry, read };
}

// ── The note

/**
 * The marker's note: ' passes=… flight_blocks=N filled=N days=N days_read=N',
 * each part only when it applies (flight_blocks: legs the flight blocks
 * supplied, read in code).
 */
export function passesNote({ ran = [], flightBlocks = 0, filled = null, days = null, daysRead = null } = {}) {
  if (!ran.length) return '';
  return ` passes=${ran.join(',')}${flightBlocks ? ` flight_blocks=${flightBlocks}` : ''}${filled != null ? ` filled=${filled}` : ''}${daysRead != null ? ` days=${days} days_read=${daysRead}` : ''}`;
}

// ── No booking: the passes

/**
 * The passes for an email the single question gave no booking for:
 * { bookings (tour, flights, items, in that order), note }. ctx: subject,
 * bodyText, emailText (the checks' text), modelText (the model's), pdfs,
 * receivedAt, budget, provider (the sender as provider), ollama, now, and
 * readBookings(value, ollama, { blockRead }) (the model path's checks on a
 * pass's value, with the pass's ollama for its leg-dates question: its
 * bookings, or []; blockRead: the value is the flight blocks', so each
 * leg's airport codes and cities are kept as read, with no email code).
 */
export async function runPasses(given) {
  const ctx = withStop(given);
  const ran = [];
  const bookings = [];
  const chunks = dayChunks({ pdfs: ctx.pdfs, bodyText: ctx.bodyText });
  let daysRead = null;
  let tourFound = false;
  let flightBlocks = 0;
  if (chunks.length >= MIN_DAY_CHUNKS) {
    ran.push('tour');
    const tour = await tourEntry(chunks, ctx);
    daysRead = tour.read;
    if (tour.entry) {
      bookings.push(tour.entry);
      tourFound = true;
    }
  }
  const signals = passSignals(ctx);
  if (signals.flight) {
    // stopped: no question, but the flight blocks are still read in code
    const answer = ctx.isDown() ? blocksWhenStopped(withBlockLegs(ctx)) : await askFlights(ctx, withBlockLegs(ctx));
    if (answer) {
      ran.push('flights');
      flightBlocks = answer.blocks ?? 0;
      if (answer.value) {
        // block legs' airports are the block reader's (blockRead): never an email code printed elsewhere
        const fromBlocks = answer.source === 'blocks';
        const read = await ctx.readBookings(answer.value, ctx.ollama, { blockRead: fromBlocks });
        bookings.push(...(fromBlocks ? read.map(layoutFlagged) : read));
      }
    }
  }
  if (signals.items && !tourFound && !ctx.isDown()) {
    ran.push('items');
    const answer = await askItems(ctx);
    if (answer.value) bookings.push(...await ctx.readBookings(answer.value, ctx.ollama));
  }
  // the passes' values carry no reference of their own: each booking's is the
  // email's printed one, whose it is can't be known with several (as fromModelOutput)
  if (bookings.length > 1) {
    for (const entry of bookings) {
      if (entry.booking.reference === undefined) continue;
      entry.booking = { ...entry.booking };
      delete entry.booking.reference;
    }
  }
  return { bookings, note: passesNote({ ran, flightBlocks, days: chunks.length, daysRead }) };
}

// ── Bookings read: fill what's missing

const DATE_TIME_RE = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}))?$/;
const TIME_RE = /^\d{2}:\d{2}$/;
const normNumber = (n) => String(n ?? '').replace(/\s+/g, '').toUpperCase();

// A pass value's local as { date, time } (either may be null)
function partsOf(local) {
  if (typeof local !== 'string') return { date: null, time: null };
  const m = DATE_TIME_RE.exec(local);
  if (m) return { date: m[1], time: m[2] ?? null };
  return { date: null, time: TIME_RE.test(local) ? local : null };
}

const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
const hasFlag = (flags, field, reason) => flags.some((f) => f.field === field && f.reason === reason);
const instant = (date, time, tz) => localInstant(`${date}T${time ?? '00:00'}`, tz);

const AIRPORT_ENDS = [['start', 'departure_airport'], ['end', 'arrival_airport']];

// A flight leg the flights pass can fill: a stand-in date, no departure
// time, or an end with no code and a fallback zone
function legGaps(segment, flags) {
  if (segment.kind !== 'flight') return false;
  if (hasFlag(flags, 'start_date', 'date-missing') || segment.start_time == null) return true;
  return AIRPORT_ENDS.some(([end, key]) => !segment.details?.[key] && hasFlag(flags, `${end}_tz`, ZONE_REASONS.fallback));
}

const needsFill = (entry) => entry.booking.type === 'flight'
  && entry.booking.segments.some((s, i) => legGaps(s, entry.flags.segments[i] ?? []));

// The flight numbers of the legs fillFlights could fill
const gapNumbers = (entries) => entries.filter(needsFill).flatMap((entry) => entry.booking.segments
  .filter((s, i) => legGaps(s, entry.flags.segments[i] ?? []))
  .map((s) => normNumber(s.details?.flight_number))
  .filter(Boolean));

// The model's legs plus the flight blocks' legs for gaps it gave no leg for
// (after a model error too): { ...answer, source, blocks }
function withBlockGaps(ctx, entries) {
  return (result) => {
    const modelLegs = result.value?.bookings[0].segments ?? [];
    const given = new Set(modelLegs.map((l) => normNumber(l.details?.flight_number)).filter(Boolean));
    const missing = new Set(gapNumbers(entries).filter((n) => !given.has(n)));
    if (!missing.size) return result;
    const added = blockSegments(ctx).filter((l) => missing.has(normNumber(l.details?.flight_number)));
    if (!added.length) return result;
    const segments = [...modelLegs, ...added];
    return { outcome: result.outcome, legs: segments.length, value: { bookings: [{ type: 'flight', segments }] }, source: 'blocks', blocks: added.length, layoutLegs: new Set(added) };
  };
}

// One segment with its empty fields filled from the pass's leg: { segment,
// flags, filled } (filled 0 when nothing could be)
function fillSegment(original, originalFlags, leg, emailText, layout = false) {
  const segment = structuredClone(original);
  let flags = [...originalFlags];
  const drop = (test) => { flags = flags.filter((f) => !test(f)); };
  let filled = 0;

  // an empty airport code the pass gives, printed and in the table (a block leg's is read at that
  // end, printed there or named in its column: layout); that end's zone from the table when it has
  // none or the fallback (its zone flags then dropped); and an empty city a block leg's route prints
  let arrivalTz = lookupAirport(segment.details?.arrival_airport)?.tz ?? null;
  for (const [end, key] of AIRPORT_ENDS) {
    const city = layout ? leg[`${end}_place`]?.city : null;
    if (city && !segment[`${end}_place`]?.city) {
      segment[`${end}_place`] = { ...segment[`${end}_place`], city };
      filled += 1;
    }
    const code = leg.details?.[key];
    if (segment.details?.[key] || !code || !(layout || isPrinted(code, emailText))) continue;
    const airport = lookupAirport(code);
    if (!airport) continue;
    segment.details = { ...segment.details, [key]: code };
    drop((f) => f.field === `details.${key}`);
    // a block leg's code from the city's only airport or a short name is a guess, flagged as the model path flags it
    if (layout && ['city', 'alias'].includes(leg.details?.[`${key}_from`])) flags.push({ field: `details.${key}`, reason: 'code-from-city' });
    if (end === 'end') arrivalTz = airport.tz;
    // the zone only where there is none or it is the fallback: a zone read from the email stays
    const tzField = `${end}_tz`;
    const replaceable = segment[tzField] == null || hasFlag(flags, tzField, ZONE_REASONS.fallback);
    if ((end === 'start' || segment.end_date != null) && replaceable) {
      segment[tzField] = airport.tz;
      drop((f) => f.field === tzField && ZONE_FLAGS.has(f.reason));
    }
    filled += 1;
  }

  // the date, for a stand-in (the end moves with it)
  const start = partsOf(leg.start_local);
  const end = partsOf(leg.end_local);
  if (hasFlag(flags, 'start_date', 'date-missing') && start.date) {
    const shift = daysBetween(segment.start_date, start.date);
    segment.start_date = start.date;
    if (segment.end_date) segment.end_date = addDays(segment.end_date, shift);
    drop((f) => f.reason === 'date-missing');
    filled += 1;
  }

  // the times, only for the same day's leg
  if (!start.date || start.date === segment.start_date) {
    if (segment.start_time == null && start.time) {
      segment.start_time = start.time;
      filled += 1;
    }
    if (segment.end_time == null && end.time) {
      const endDate = end.date ?? (segment.start_time && end.time < segment.start_time ? addDays(segment.start_date, 1) : segment.start_date);
      const endTz = segment.end_tz ?? arrivalTz;
      if (endTz && (segment.end_date == null || segment.end_date === endDate)) {
        segment.end_date = endDate;
        segment.end_time = end.time;
        segment.end_tz = endTz;
        filled += 1;
      }
    }
  }
  return { segment, flags, filled };
}

// An end before its start can't be saved (the route checks it in SQL). With
// a time missing at either end only the dates compare: midnight in two zones
// is no real instant
function endBeforeStart(s) {
  if (s.end_date == null) return false;
  if (s.start_time == null || s.end_time == null) return s.end_date < s.start_date;
  const from = instant(s.start_date, s.start_time, s.start_tz);
  const to = instant(s.end_date, s.end_time, s.end_tz);
  return from != null && to != null && to < from;
}

// Whether segment a starts before b: by instant when both are timed, else by
// local date (an untimed leg's midnight is no real time to order by)
function startsBefore(a, b) {
  if (a.start_time != null && b.start_time != null) {
    const from = instant(a.start_date, a.start_time, a.start_tz);
    const to = instant(b.start_date, b.start_time, b.start_tz);
    if (from != null && to != null) return from < to;
  }
  return a.start_date < b.start_date;
}

// The segments' new order (indexes): the legs not moved in their order, each
// moved leg (a stand-in given its date) put back before the first of them it
// starts before, else last
function placeMoved(segments, movedList) {
  const moved = new Set(movedList);
  const order = segments.map((s, i) => i).filter((i) => !moved.has(i));
  for (const i of movedList) {
    const at = order.findIndex((j) => !moved.has(j) && startsBefore(segments[i], segments[j]));
    order.splice(at === -1 ? order.length : at, 0, i);
  }
  return order;
}

/**
 * Fills the empty fields of the flight bookings' legs from the flights
 * pass's legs (matched by flight number, spaces and case ignored): a
 * stand-in date (its date-missing flag cleared), the departure and arrival
 * times, and an empty airport code printed in emailText and in the airport
 * table (that end's zone then from the table when it had none or the
 * fallback, its zone flag cleared; a zone read otherwise stays). A leg in layoutLegs (the flight blocks') gives its
 * code unprinted (the block reader may read it from an airport's name in
 * that end's column) and an empty place city from its route. A
 * segment whose filled form fails the schema, or ends before it starts,
 * is kept as it was. A segment filled from a leg in layoutLegs (read from
 * the flight blocks) is flagged layout-read. The legs keep their order: only
 * a leg whose date was filled moves, into time order among the rest (never a
 * re-sort, which would put an untimed stand-in at local midnight, before the
 * leg it stands beside). { bookings (new entries), filled (fields filled) }.
 */
export function fillFlights(entries, legs, emailText, layoutLegs = new Set()) {
  let filled = 0;
  const bookings = entries.map((entry) => {
    if (!needsFill(entry)) return entry;
    const segments = [...entry.booking.segments];
    const segmentFlags = [...entry.flags.segments];
    let changed = 0;
    segments.forEach((s, i) => {
      const number = normNumber(s.details?.flight_number);
      const leg = number && legs.find((l) => normNumber(l.details?.flight_number) === number);
      if (!leg || !legGaps(s, segmentFlags[i] ?? [])) return;
      const fill = fillSegment(s, segmentFlags[i] ?? [], leg, emailText, layoutLegs.has(leg));
      if (!fill.filled || endBeforeStart(fill.segment)) return;
      const parsed = CreateBookingSchema.safeParse({ ...entry.booking, segments: segments.map((x, j) => (j === i ? fill.segment : x)) });
      if (!parsed.success) return;
      segments[i] = parsed.data.segments[i];
      segmentFlags[i] = layoutLegs.has(leg) ? withLayoutFlag(fill.flags) : fill.flags;
      changed += fill.filled;
    });
    if (!changed) return entry;
    filled += changed;
    // only a leg whose date moved changes place; every other leg keeps the
    // single question's order (a stand-in sits beside the leg it came from,
    // which a re-sort at local midnight would break)
    const moved = segments.map((s, i) => i).filter((i) => segments[i].start_date !== entry.booking.segments[i].start_date);
    const order = placeMoved(segments, moved);
    const next = {
      ...entry,
      booking: { ...entry.booking, segments: order.map((i) => segments[i]) },
      flags: { ...entry.flags, segments: order.map((i) => segmentFlags[i]) },
    };
    if (next.unfiled && !next.flags.segments.flat().some((f) => f.reason === 'date-missing')) delete next.unfiled;
    return next;
  });
  return { bookings, filled };
}

const isDateMissing = (f) => f.reason === 'date-missing';

/**
 * The tour reader's entry as it replaces a model-read tour. With no printed
 * range its days sit on the received date (date-missing, unfiled); when the
 * read tour's first segment has a real start date, every segment moves onto
 * it (day offsets count from the first segment, so they stay), date-missing
 * is cleared and the first start date is flagged date-check. A provider the
 * model read is kept over the sender's.
 */
function onReadStart(entry, read) {
  const readFirst = read.booking.segments[0];
  const readDated = readFirst?.start_date && !(read.flags.segments[0] ?? []).some(isDateMissing);
  const provider = read.booking.provider ?? entry.booking.provider;
  const booking = { ...entry.booking, ...(provider && { provider }) };
  if (!readDated || !entry.flags.segments.flat().some(isDateMissing)) return { ...entry, booking };
  const shift = daysBetween(booking.segments[0].start_date, readFirst.start_date);
  booking.segments = booking.segments.map((s) => ({
    ...s,
    start_date: addDays(s.start_date, shift),
    ...(s.end_date && { end_date: addDays(s.end_date, shift) }),
  }));
  const segments = entry.flags.segments.map((list) => list.filter((f) => !isDateMissing(f)));
  if (!segments[0].some((f) => f.field === 'start_date' && f.reason === 'date-check')) {
    segments[0] = [...segments[0], { field: 'start_date', reason: 'date-check' }];
  }
  const next = { ...entry, booking, flags: { ...entry.flags, segments } };
  delete next.unfiled;
  logger.debug(`${LOG} tour — rebased=1 shift_days=${shift}`);
  return next;
}

/**
 * The passes for an email the single question read: a one-segment or
 * stand-in-dated tour replaced by the tour reader's longer one, flight legs' empty fields filled by the
 * flights pass. { bookings, note } (the note '' when nothing ran). ctx as
 * runPasses'.
 */
export async function improveBookings(entries, given) {
  const ctx = withStop(given);
  const ran = [];
  let bookings = entries;
  let filled = null;
  let daysRead = null;
  let flightBlocks = 0;
  const chunks = dayChunks({ pdfs: ctx.pdfs, bodyText: ctx.bodyText });
  const shortTour = (e) => e.booking.type === 'tour'
    && (e.booking.segments.length <= 1 || e.flags.segments.flat().some((f) => f.reason === 'date-missing'));
  if (chunks.length >= MIN_DAY_CHUNKS && bookings.some(shortTour)) {
    ran.push('tour');
    const tour = await tourEntry(chunks, ctx);
    daysRead = tour.read;
    const i = bookings.findIndex(shortTour);
    if (tour.entry && tour.entry.booking.segments.length > bookings[i].booking.segments.length) {
      const replacement = onReadStart(tour.entry, bookings[i]);
      bookings = bookings.map((e, j) => (j === i ? replacement : e));
    }
  }
  if (bookings.some(needsFill)) {
    // stopped: no question, but the flight blocks are still read in code
    const answer = ctx.isDown() ? blocksWhenStopped(withBlockGaps(ctx, bookings)) : await askFlights(ctx, withBlockGaps(ctx, bookings));
    if (answer) {
      ran.push('flights');
      flightBlocks = answer.blocks ?? 0;
      const legs = answer.value?.bookings[0].segments ?? [];
      ({ bookings, filled } = fillFlights(bookings, legs, ctx.emailText, answer.layoutLegs));
    }
  }
  return { bookings, note: passesNote({ ran, flightBlocks, filled, days: chunks.length, daysRead }) };
}
