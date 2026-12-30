/**
 * A flight's airport codes read from the forwarded email in code (#731,
 * PR #764: the airport-code part of #770). Small local models put the wrong
 * thing in the code fields (a fare type, "Smart") or leave them out when
 * they've named the airport, so the email's own codes are found here and
 * reconciled with the model's in utils/tripMailExtract.js (applyAirports).
 *
 * A code is exactly three upper-case letters, a whole word, in the airport
 * table, and in a strong pattern:
 *   a pair      'LHR → DXB', '->', '>', '✈' (an arrow), or 'LHR - DXB', '–',
 *               '—', 'to', '/' (a word or dash);
 *   brackets    '(LHR)', '[LHR]';
 *   a terminal  'LHR T3', 'LHR Terminal 3';
 *   a label     after Depart(s/ure/ing), From, Origin, Leaving (departure) or
 *               Arriv(e/es/al/ing), To, Destination (arrival), on the same
 *               line, within 50 characters and with no other code between.
 * A bare code with no pattern is not used. Words that are also codes
 * (CODE_STOPLIST: THE, PAY, TAX, MON, JAN…) count only in brackets, with a
 * terminal or beside an arrow; passenger types and currencies (NEVER_CODES:
 * ADT, INF, GBP…) never count.
 *
 * The ends: the first pair (departure, arrival); else the first code
 * labelled for each end, any end still empty taking the next strong code in
 * document order. One booking per email (#768 changes that): legsSeen counts
 * the distinct pairs, so a return or a connection shows as 2. Pure functions,
 * no logging: the caller logs where each code came from, never a code.
 */
import { lookupAirport } from './airports.js';

// Upper-case words in booking emails that are also codes in the table (and a
// few that aren't, in case a refresh adds them)
export const CODE_STOPLIST = new Set([
  'THE', 'AND', 'FOR', 'YOU', 'ARE', 'CAN', 'NOT', 'ALL', 'OUR', 'NEW', 'PAY', 'TAX', 'FEE', 'VAT', 'BAG', 'MAX', 'MIN',
  'REF', 'SMS', 'APP', 'WEB', 'OUT', 'RET', 'DEP', 'ARR', 'AIR', 'SEA', 'CAR', 'BUS', 'VIA', 'NON', 'ONE', 'TWO',
  'SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP',
  'OCT', 'NOV', 'DEC',
  // fare families, cabins and other booking words that collide with the table
  'STD', 'FLX', 'PLS', 'BAS', 'LIT', 'GRP', 'PRM', 'YES', 'AGE', 'KID', 'SAV', 'CLS', 'FLY', 'PER', 'VIP', 'BOX',
  'FAR', 'CAB', 'GBR', 'UAE', 'ECO', 'BIZ',
]);

// Never a code, even in brackets: passenger types, currencies, weights, references
const NEVER_CODES = new Set(['ADT', 'CHD', 'INF', 'PAX', 'USD', 'EUR', 'GBP', 'AED', 'THB', 'VND', 'KGS', 'PNR', 'TKT']);

const TOKEN_RE = /(?<![\p{L}\p{N}])[A-Z]{3}(?![\p{L}\p{N}])/gu;
// A time beside the separator is allowed: 'LHR 21:30 → 08:35 AUH'
const TIME = String.raw`(?:\d{1,2}[:.]\d{2}\s*)?`;
const ARROW_PAIR_RE = new RegExp(String.raw`^\s*[)\]]?\s*${TIME}(?:→|➔|⟶|->|=>|>|✈)\s*${TIME}[([]?\s*([A-Z]{3})(?![\p{L}\p{N}])`, 'u');
const WORD_PAIR_RE = new RegExp(String.raw`^\s*${TIME}(?:-|–|—|[Tt][Oo]|\/)\s*${TIME}([A-Z]{3})(?![\p{L}\p{N}])`, 'u');
const TERMINAL_RE = /^\s*(?:T\s?\d{1,2}|Terminal\s*[A-Z0-9])(?![\p{L}\p{N}])/iu;
const LABEL_RE = /(?<![\p{L}])(depart(?:s|ure|ing)?|from|origin|leaving|arriv(?:e|es|al|ing)|to|destination)(?![\p{L}])/giu;
const LABEL_REACH = 50;

const isCode = (t) => Boolean(t) && !NEVER_CODES.has(t) && lookupAirport(t) !== null;
const isPlainCode = (t) => isCode(t) && !CODE_STOPLIST.has(t);

// 'dep' or 'arr' for a label that leads to this token on its line, else null
function labelFor(line, index) {
  const before = line.slice(Math.max(0, index - LABEL_REACH - 20), index);
  const labels = [...before.matchAll(LABEL_RE)];
  const last = labels.at(-1);
  if (!last) return null;
  const between = before.slice(last.index + last[0].length);
  if (between.length > LABEL_REACH) return null;
  if ((between.match(TOKEN_RE) ?? []).some(isCode)) return null;
  return /^(?:depart|from|origin|leaving)/i.test(last[1]) ? 'dep' : 'arr';
}

// Every strong code and pair, in document order
function scan(text) {
  const pairs = [];
  const singles = [];
  const labelled = { dep: [], arr: [] };
  for (const line of text.split('\n')) {
    let pairTail = null; // the second code of the pair just found: the next token
    for (const m of line.matchAll(TOKEN_RE)) {
      const code = m[0];
      const tail = pairTail === code;
      pairTail = null;
      if (!isCode(code)) continue;
      const plain = !CODE_STOPLIST.has(code);
      const after = line.slice(m.index + 3);
      const before = line.slice(0, m.index);
      const arrow = ARROW_PAIR_RE.exec(after);
      const word = arrow ? null : WORD_PAIR_RE.exec(after);
      let strong = tail;
      const to = arrow && isCode(arrow[1]) && arrow[1] !== code ? arrow[1]
        : word && plain && isPlainCode(word[1]) && word[1] !== code ? word[1] : null;
      if (to) { pairs.push([code, to]); pairTail = to; strong = true; }
      if (/[([]\s*$/.test(before) && /^\s*[)\]]/.test(after)) strong = true;
      if (TERMINAL_RE.test(after)) strong = true;
      if (plain) {
        const label = labelFor(line, m.index);
        if (label) { labelled[label].push(code); strong = true; }
      }
      if (strong) singles.push(code);
    }
  }
  return { pairs, singles, labelled };
}

/**
 * The departure and arrival codes the email prints, each null when it doesn't
 * show one in a strong pattern, and how many distinct legs (pairs) it shows.
 * @returns {{ start: string|null, end: string|null, legsSeen: number }}
 */
export function emailAirportCodes(subject, text) {
  const all = [subject, text].filter((s) => typeof s === 'string').join('\n');
  const { pairs, singles, labelled } = scan(all);
  const legsSeen = new Set(pairs.map(([a, b]) => `${a}>${b}`)).size;
  if (pairs.length) return { start: pairs[0][0], end: pairs[0][1], legsSeen };
  let start = labelled.dep[0] ?? null;
  let end = labelled.arr.find((c) => c !== start) ?? null;
  if (!start) start = singles.find((c) => c !== end) ?? null;
  if (!end) end = singles.find((c) => c !== start) ?? null;
  return { start, end, legsSeen };
}
