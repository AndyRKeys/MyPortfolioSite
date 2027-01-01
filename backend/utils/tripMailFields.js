/**
 * Fields of a forwarded booking email read in code (#731, PR #764 round 7),
 * for any email, beside what the model reads (utils/tripMailExtract.js):
 *   forwardedSender  the display name on the forwarded block's From line
 *                    ('From: Aurigny <…@…>'), or Proton's 'On …, <name>
 *                    <…@…> wrote:'; never the address. The mail check's own
 *                    sender is the owner, who forwarded it;
 *   emailReference   a booking reference after 'Booking', 'Confirmation' or
 *                    'Reservation' (optionally 'reference', 'number', 'no.' or
 *                    'code'), on the same line or, after a colon, the next.
 *                    5 to 12 capitals or digits, with a digit unless the label
 *                    is 'reference', 'number' or 'code' with ':' or '#'; never a
 *                    phone (0 then 9+ digits), PIN, receipt or card number;
 *   airlineCodeFor   the two-character code of a known airline's name;
 *   emailFlightNumber the first flight number printed with that airline's
 *                    code (or, for an airline not known here, a two-letter
 *                    code within a few characters of its name, with no space
 *                    before the number unless the name is right before it);
 *                    never a postcode (LS19 7TU), a time or a price (AU 120.00);
 *   cleanFare        null for a routing or refund word in the fare field
 *                    (Non-stop, Direct, Refundable, 1 stop…).
 * Pure functions, no logging: the caller logs where a value came from,
 * never the value.
 */

import { isBookingSite } from './tripMailTitle.js';
import { lookupAirport } from './airports.js';

const NAME_MAX = 80;

// ── The forwarded sender

const ADDRESS = String.raw`[ \t]*(?:mailto:)?[^\s@<>[\]()]+@[^\s<>[\]()]+[ \t]*`;
const FROM_RE = new RegExp(String.raw`^[ \t>]*From:[ \t]*"?([^"\n<[@]{1,${NAME_MAX}}?)"?[ \t]*[<[(]${ADDRESS}[>\])]`, 'm');
const WROTE_RE = new RegExp(String.raw`\bOn [^\n]{0,160}?,[ \t]*"?([^",\n<[@]{1,${NAME_MAX}}?)"?[ \t]*[<[]${ADDRESS}[>\]][ \t]*\n?[ \t]*wrote:`);

// A date and time a forward header may leave before the name, as Proton's
// "On Tuesday, dd/mm/yy at hh:mm <name> <address> wrote:" does (no comma after the time)
// (no comma after the time). A month is a whole word, full or three letters;
// a date with its year may stand alone, a bare day and month only with a time.
const MONTH_WORD = String.raw`\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b\.?`;
const DAY_WORD = String.raw`\d{1,2}(?:st|nd|rd|th)?`;
const YEAR_DATE = String.raw`(?:\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}|${DAY_WORD}\s+${MONTH_WORD}\s+\d{2,4}|${MONTH_WORD}\s+${DAY_WORD},?\s+\d{4})`;
const BARE_DATE = String.raw`(?:${DAY_WORD}\s+${MONTH_WORD}|${MONTH_WORD}\s+${DAY_WORD})`;
const STAMP_TIME = String.raw`\d{1,2}[:.]\d{2}(?:\s*[ap]\.?m\.?)?`;
const AT_TIME = String.raw`\s*,?\s*(?:at\s+)?(${STAMP_TIME})`;
// [stamp, time?]: a dated stamp with an optional time, or a bare day and month with its time; then a space or the end
const STAMP_RE = new RegExp(String.raw`^(?:${YEAR_DATE}(?:${AT_TIME})?|${BARE_DATE}${AT_TIME})(?=\s|$)`, 'i');

const FROM_ALL_RE = new RegExp(FROM_RE.source, 'gm');
const WROTE_ALL_RE = new RegExp(WROTE_RE.source, 'g');
const SENDER_TEXT_MAX = 20_000;

/**
 * The forwarded block's sender display name, or null when none is printed
 * with an address. In a forward chain the innermost (last) one wins: the
 * original sender, not a person who forwarded it on.
 */
export function forwardedSender(text) {
  if (typeof text !== 'string' || !text) return null;
  const t = text.slice(0, SENDER_TEXT_MAX);
  const found = [...t.matchAll(FROM_ALL_RE), ...t.matchAll(WROTE_ALL_RE)].sort((a, b) => b.index - a.index)[0];
  const name = found?.[1].replace(/\s+/g, ' ').trim();
  if (!name) return null;
  // a date and time before the name are dropped; what is left must be a name,
  // with no digits. A date with no time there is no sender's name: none.
  const stamp = STAMP_RE.exec(name);
  if (!stamp) return name;
  if (!stamp[1] && !stamp[2]) return null;
  const rest = name.slice(stamp[0].length).replace(/^\s*,?\s*(?:at\s+)?/i, '').trim();
  return rest && !/\d/.test(rest) ? rest : null;
}

// Words in a company's name, never a person's
const BRAND_WORDS = /\b(?:airways|airlines?|air|travel|tours?|hotels?|booking|resorts?|hostels?|rail|ferries|holidays|cruises|adventures)\b/i;

/**
 * The sender's name when it can be a provider, else null: a known booking
 * site, a name with a brand word (Airways, Air, Travel, Tours, Hotel(s),
 * Booking, Resort, Hostel, Rail, Ferries, Holidays…) or a single word
 * (Aurigny, Jet2.com). Never two or more plain words, which may be a person.
 */
export function senderAsProvider(name) {
  if (typeof name !== 'string' || !name.trim()) return null;
  const n = name.trim();
  if (isBookingSite(n) || BRAND_WORDS.test(n) || !/\s/.test(n)) return n;
  return null;
}

// ── The booking reference

const REF_RE = /\b(?:booking|confirmation|reservation)(?:[ \t]+(reference|number|no\.?|code))?(?:[ \t]+is)?([ \t]*[:#][ \t]*\n?[ \t]*(?:#[ \t]?)?|[ \t]+#?)([A-Za-z0-9]{1,20})(?![A-Za-z0-9])/gi;
const REF_VALUE_RE = /^[A-Z0-9]{5,12}$/;
// capital words that follow a label but are not references
const NOT_REFS = new Set(['CONFIRMED', 'CONFIRMATION', 'REFERENCE', 'NUMBER', 'DETAILS', 'BOOKING', 'RESERVATION',
  'CANCELLED', 'CANCELED', 'SUMMARY', 'UPDATE', 'UPDATED', 'RECEIVED', 'COMPLETE', 'REQUEST', 'STATUS', 'CHANGED', 'AMENDED']);

/** The booking reference the email prints, or null. */
export function emailReference(text) {
  if (typeof text !== 'string' || !text) return null;
  for (const m of text.matchAll(REF_RE)) {
    const [, word, sep, value] = m;
    if (!REF_VALUE_RE.test(value) || NOT_REFS.has(value)) continue;
    // a value with no digit is a header word (BOOKING INFORMATION) unless an
    // explicit label and a : or # say it is the reference (QX7RTA)
    const explicit = /^(?:reference|number|code)$/i.test(word ?? '') && /[:#]/.test(sep);
    if (!/\d/.test(value) && !explicit) continue;
    if (/^0\d{9,}$/.test(value)) continue;   // a phone number
    return value;
  }
  return null;
}

// ── Flight numbers

// Known airlines: a phrase in the folded name → its code(s). Thai only as
// the whole name or Thai Airways (Thai Lion Air and Thai Smile are others).
const AIRLINES = [
  [/\betihad\b/, 'EY'], [/\bemirates\b/, 'EK'], [/\bqatar\b/, 'QR'], [/\bbritish airways\b/, 'BA'],
  [/\bvietnam airlines\b/, 'VN'], [/^thai$|\bthai airways\b/, 'TG'], [/\baurigny\b/, 'GR'], [/\beasyjet\b/, 'U2'],
  [/\bryanair\b/, 'FR'], [/\bjet2\b/, 'LS'], [/\blao airlines\b/, 'QV'], [/\bbangkok airways\b/, 'PG'],
  [/\bair ?asia\b/, ['FD', 'AK']], [/\bsingapore airlines\b/, 'SQ'], [/\bcathay pacific\b/, 'CX'], [/^klm\b|\bklm royal dutch\b/, 'KL'],
  [/\bair france\b/, 'AF'], [/\blufthansa\b/, 'LH'], [/\bturkish airlines\b/, 'TK'],
];

const foldName = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// Every code of a known airline's name, else []
function airlineCodes(name) {
  if (typeof name !== 'string' || !name.trim()) return [];
  const folded = foldName(name);
  const hit = AIRLINES.find(([re]) => re.test(folded));
  return hit ? [hit[1]].flat() : [];
}

/** A known airline's code ('EY'), its codes when it has several (AirAsia), else null. */
export function airlineCodeFor(name) {
  const codes = airlineCodes(name);
  if (!codes.length) return null;
  return codes.length === 1 ? codes[0] : codes;
}

const FLIGHT_NO_RE = /^(?:[A-Z]{2}|[A-Z]\d|\d[A-Z])\s?\d{1,4}$/i;
const PRINTED_NO_RE = /(?<![A-Za-z0-9])([A-Z]{2}|[A-Z]\d|\d[A-Z])[ \t]?(\d{1,4})(?![A-Za-z0-9])/g;
const NEAR_NAME = 30;   // characters between an unknown airline's name and its code

/** Whether a value has a flight number's shape ('EY 62', 'GR0123', 'U2 8123'). */
export function isFlightNumber(value) {
  return typeof value === 'string' && FLIGHT_NO_RE.test(value.trim());
}

const NOT_AFTER_RE = /^(?:\s\d[A-Z]{2}\b|[.:,]\d)/;

// For an airline not in the list, a match counts when its code is two
// letters, near the airline's name, and written with no space before the
// number unless the name comes right before it ('Example Air JQ 501')
function unknownAirlineNumber(text, spans, m) {
  const [printed, code] = m;
  if (!/^[A-Z]{2}$/.test(code)) return false;
  const end = m.index + printed.length;
  const spaced = /\s/.test(printed);
  return spans.some(([from, to]) => {
    if (spaced) return m.index >= to && /^\s{1,3}$/.test(text.slice(to, m.index));
    return (m.index >= to && m.index - to <= NEAR_NAME) || (end <= from && from - end <= NEAR_NAME);
  });
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Where an unknown airline's name is printed, as [start, end] ranges
function nameSpans(text, airline) {
  const name = typeof airline === 'string' ? airline.trim() : '';
  if (name.length < 3) return [];
  return [...text.matchAll(new RegExp(escapeRe(name), 'gi'))].map((m) => [m.index, m.index + m[0].length]);
}

/**
 * The first flight number the email prints for this airline, as printed
 * ('EY 62'), or null. With digits (the model gave only '62'), only a printed
 * number with those digits counts.
 */
export function emailFlightNumber(text, airline, { digits = null } = {}) {
  if (typeof text !== 'string' || !text) return null;
  const codes = airlineCodes(airline);
  const spans = codes.length ? [] : nameSpans(text, airline);
  if (!codes.length && !spans.length) return null;
  for (const m of text.matchAll(PRINTED_NO_RE)) {
    const [printed, code, number] = m;
    if (digits != null && Number(number) !== Number(digits)) continue;
    const end = m.index + printed.length;
    // a postcode's first half (LS19 7TU, BA1 1AA), a time or a price (AU 120.00, EY 12:30)
    if (NOT_AFTER_RE.test(text.slice(end, end + 5))) continue;
    if (codes.length ? codes.includes(code) : unknownAirlineNumber(text, spans, m)) return printed;
  }
  return null;
}

// ── Fares

const ROUTING_RE = /^(?:non[\s-]?stop|direct|(?:non[\s-]?)?refundable|free[\s-]?changes?|\d+[\s-]*stops?)$/i;

const DASHES_RE = /[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g;
// Routing words and durations inside a fare ("Economy · Non-stop", "7h 05m Non-stop")
const ROUTING_WORDS_RE = /\b(?:non[\s-]?stop|direct|\d+[\s-]*stops?)(?:[\s-]+flights?)?\b|\b\d{1,2}\s*h(?:\s*\d{1,2}\s*m)?\b/gi;
// "via AUH" (and any "and DOH", "& SIN" or ", BKK" after it that the airport
// table knows: "via DXB and ECO class" keeps "ECO class"): connections' airport codes, never a fare
const VIA_CODE_RE = /\b[Vv][Ii][Aa]\s+[A-Z]{3}((?:\s*(?:,|&|\band\b)\s*[A-Z]{3}\b)*)/g;
const MORE_CODE_RE = /\s*(?:,|&|\band\b)\s*([A-Z]{3})\b/y;
function withoutViaCodes(text) {
  return text.replace(VIA_CODE_RE, (all, more) => {
    // keep the "and XXX" parts from the first that isn't an airport on
    MORE_CODE_RE.lastIndex = 0;
    let used = 0;
    for (let m = MORE_CODE_RE.exec(more); m && lookupAirport(m[1]); m = MORE_CODE_RE.exec(more)) used = MORE_CODE_RE.lastIndex;
    return ` ${more.slice(used)}`;
  });
}
const EDGE_PUNCT_RE = /^[\s,·|/;:+&-]+|[\s,·|/;:+&-]+$/g;

/**
 * The fare, or null when it is a routing or refund word, not a fare name.
 * Routing words (Non-stop however dashed, Nonstop, Direct, N stops, with or
 * without "flight") and durations are never a fare: removed, and the rest
 * kept only when it still holds a word ("Economy · Non-stop" → "Economy").
 */
export function cleanFare(fare) {
  if (typeof fare !== 'string') return fare ?? null;
  const t = fare.replace(DASHES_RE, '-').trim();
  if (ROUTING_RE.test(t)) return null;
  const rest = withoutViaCodes(t).replace(ROUTING_WORDS_RE, ' ').replace(/\s+/g, ' ').replace(EDGE_PUNCT_RE, '').trim();
  if (!/\p{L}/u.test(rest)) return null;
  return rest === t ? fare : rest;
}
