/**
 * A flight's airport codes read from the forwarded email in code (#731,
 * PR #764: the airport-code part of #770). Small local models put the wrong
 * thing in the code fields (a fare type, "Smart") or leave them out when
 * they've named the airport, so the email's own codes are found here and
 * reconciled with the model's in utils/tripMailExtract.js (reconcileCodes).
 *
 * The subject is read first, then the text. A code is exactly three
 * upper-case letters, a whole word, in the airport table, and in a strong
 * pattern:
 *   a pair      an arrow ('LHR → DXB', '->', '>', '✈'), or a dash or 'to'
 *               ('LHR - DXB', '–', '—', 'LHR to DXB'); a time may sit beside
 *               the separator ('LHR 21:30 → 08:35 AUH'), and the separator
 *               may skip a city name up to a bracketed code
 *               ('LONDON (LHR) → ABU DHABI (AUH)'). A slash never pairs
 *               (LEE/ANN is a passenger). The second code is not a code when
 *               an upper-case word follows it (ABU DHABI, NEW YORK, SAN
 *               FRANCISCO), except a stoplist word or an airline code with
 *               its number (EY 12); a pair followed by MR, MRS, MS, MISS,
 *               MSTR or DR is a name;
 *   brackets    '(LHR)', '[LHR]';
 *   a terminal  'LHR T3', 'LHR Terminal 3';
 *   a label     after Depart(s/ure/ing), Origin, Leaving (departure) or
 *               Arriv(e/es/al/ing), Destination (arrival), any case; or
 *               From, Dep (departure), To, Arr (arrival), case-sensitive,
 *               followed by ':' or starting the line. On the same line,
 *               within 50 characters, with no other code between, and not
 *               followed by an upper-case word (To: JOE BLOGGS is a name).
 * A bare code with no pattern is not used. Words that are also codes
 * (CODE_STOPLIST: THE, PAY, MON, GMT, MRS…) count only in brackets, with a
 * terminal or beside an arrow; passenger types, currencies and clock words
 * that are minor airports (NEVER_CODES: ADT, INF, GBP, QAR, GMT, EST…) never
 * count. A clock word straight after a time ('18:40 IST', '6:00 pm EST') is
 * the time zone, never a code, even Istanbul (IST), Maastricht (MST) or
 * Phuket (HKT), which count elsewhere ('Istanbul (IST)').
 *
 * The ends: the first pair, a bracketed or arrow pair before any dash or
 * 'to' pair (departure, arrival); else the first code labelled for each end,
 * any end still empty taking the next strong code in document order. One
 * booking per email (#768 changes that): legsSeen counts the distinct pairs
 * of that rank, so a return or a connection shows as 2, and a connection
 * gives its first leg (LHR → DOH → BKK is LHR, DOH). strong lists every code
 * printed in a strong pattern, so a model's code printed so is kept.
 * Linear in the text: each code looks only a few characters back and about
 * 80 ahead. Pure functions, no logging: the caller logs where each code came
 * from, never a code.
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
  // clocks, times, titles, totals and the like (review, PR #764); the clock
  // words that are minor airports are NEVER_CODES, and Istanbul (IST),
  // Maastricht (MST) and Phuket (HKT) are kept as codes except after a time
  'MST', 'HKT', 'ETD', 'ETA', 'STA', 'ATD', 'ATA', 'MRS', 'DUE',
  'TOT', 'AMT', 'INC', 'LTD', 'PDF', 'COM', 'ORG', 'FAQ', 'HRS', 'DAY', 'APT', 'TER', 'RES', 'SEG', 'BKG',
  'KGS',   // kilograms, but also Kos: '(KGS)' still counts
]);

// Never a code, even in brackets: passenger types, currencies, references.
// MAD (Madrid) and PEN (Penang) are left out on purpose.
const NEVER_CODES = new Set([
  'ADT', 'CHD', 'INF', 'PAX', 'PNR', 'TKT',
  'USD', 'EUR', 'GBP', 'AED', 'THB', 'VND', 'QAR', 'SAR', 'AUD', 'CAD', 'CHF', 'SGD', 'HKD', 'ZAR', 'CNY', 'BHD',
  'OMR', 'NOK', 'DKK', 'PLN', 'TRY', 'MYR', 'IDR', 'PHP', 'MXN', 'BRL', 'ARS', 'CLP',
  // clock words that are only minor airports (round 5)
  'GMT', 'BST', 'CET', 'EST', 'EDT', 'CST', 'PST', 'PDT', 'JST', 'WET', 'SGT', 'ICT',
  // Gulf and Arabia time, printed by UAE and Gulf airlines; as airports only
  // Gustavus AK and Astoria OR (batch review, PR #764)
  'GST', 'AST',
  // more currencies that are only minor airports (round 7): kip, riel, kyat,
  // rupee, won, krona, forint, leu, lev, hryvnia. The rest of the round's list
  // (LKR, JPY, INR, TWD, NZD, CZK, SEK, EGP, KES, NGN) isn't in the table, and
  // none of the list is a major airport, so none was left out
  'LAK', 'KHR', 'MMK', 'NPR', 'KRW', 'ISK', 'HUF', 'RON', 'BGN', 'UAH',
  'LKR', 'JPY', 'INR', 'TWD', 'NZD', 'CZK', 'SEK', 'EGP', 'KES', 'NGN',
]);

// Clock words: straight after a time ('18:40 IST', '6:00 pm EST') they are
// the time zone, never a code, whatever the pattern
const CLOCK_WORDS = new Set([
  'GMT', 'BST', 'CET', 'EST', 'EDT', 'CST', 'PST', 'PDT', 'JST', 'WET', 'SGT', 'ICT', 'IST', 'MST', 'HKT', 'AST', 'GST',
  'UTC', 'MSK', 'WIB', 'PHT', 'KST', 'EET', 'AET',
]);
// a bracket may sit between the time and the word: '18:40 (IST)' is a zone
const AFTER_TIME_RE = /\d{1,2}[:.]\d{2}\s*(?:[ap]\.?m\.?)?\s*[([]?\s*$/i;
const clockAfterTime = (code, line, index) => CLOCK_WORDS.has(code) && AFTER_TIME_RE.test(line.slice(Math.max(0, index - 14), index));

const W = String.raw`(?![\p{L}\p{N}])`;
const TIME = String.raw`(?:\d{1,2}[:.]\d{2}\s*)?`;
const ARROW = '(?:→|➔|⟶|->|=>|>|✈)';
const DASH_TO = '(?:-|–|—|[Tt][Oo](?![\\p{L}]))';
const TOKEN_RE = /(?<![\p{L}\p{N}])[A-Z]{3}(?![\p{L}\p{N}])/gu;
// the separator, skipping a city name, up to a bracketed code
const BRACKET_PAIR_RE = new RegExp(String.raw`^\s*[)\]]?\s*${TIME}(${ARROW}|${DASH_TO})\s*${TIME}([^\n()[\]→]{0,40}?)[([]\s*([A-Z]{3})\s*[)\]]`, 'u');
const ARROW_PAIR_RE = new RegExp(String.raw`^\s*[)\]]?\s*${TIME}${ARROW}\s*${TIME}[([]?\s*([A-Z]{3})${W}`, 'u');
const ARROW_ONLY_RE = new RegExp(`^${ARROW}$`, 'u');
const WORD_PAIR_RE = new RegExp(String.raw`^\s*${TIME}${DASH_TO}\s*${TIME}([A-Z]{3})${W}`, 'u');
const TERMINAL_RE = /^\s*(?:T\s?\d{1,2}|Terminal\s*[A-Z0-9])(?![\p{L}\p{N}])/iu;
const TITLE_RE = /^\s*(?:MR|MRS|MS|MISS|MSTR|DR)(?![\p{L}\p{N}])/u;
const NEXT_WORD_RE = /^\s+([A-Z]{2,})(?![\p{L}\p{N}])(\s?\d)?/u;
const LABEL_RE = /(?<![\p{L}])(depart(?:s|ure|ing)?|origin|leaving|arriv(?:e|es|al|ing)|destination)(?![\p{L}])/giu;
const SHORT_LABEL_RE = /(?<![\p{L}])(From|To|Dep|Arr)(?![\p{L}])(\s*:)?/gu;
const LABEL_REACH = 50;
const BACK = 8;    // characters looked at before a code
const AHEAD = 80;  // characters looked at after one

const known = new Map();
function inTable(t) {
  if (!known.has(t)) known.set(t, lookupAirport(t) !== null);
  return known.get(t);
}
const isCode = (t) => Boolean(t) && !NEVER_CODES.has(t) && inTable(t);
const isPlainCode = (t) => isCode(t) && !CODE_STOPLIST.has(t);

// Whether what follows a pair's second code says it was a word, not a code:
// a city name in capitals (ABU DHABI) or a title (LEE - ANN MRS). A stoplist
// word (MON, JAN), 'OK' or an airline code with its number (EY 12) is fine.
function notAPartner(rest) {
  if (TITLE_RE.test(rest)) return true;
  const m = NEXT_WORD_RE.exec(rest);
  if (!m) return false;
  const [, word, digit] = m;
  if (CODE_STOPLIST.has(word) || NEVER_CODES.has(word) || word === 'OK') return false;
  return !(word.length === 2 && digit);
}

// The pair a code starts, as { to, rank } (rank 2: an arrow or a bracketed
// code; 1: a dash or 'to'), or null. bracketed: the first code is in brackets.
function pairFrom(code, after, bracketed) {
  const clock = (to, end) => clockAfterTime(to, after, end - 3);
  const plain = !CODE_STOPLIST.has(code);
  const b = BRACKET_PAIR_RE.exec(after);
  if (b && isCode(b[3]) && b[3] !== code && !clock(b[3], b[0].lastIndexOf(b[3]) + 3)) {
    // a code in the skipped text is fine only as part of a city name (ABU DHABI)
    const skipped = [...b[2].matchAll(TOKEN_RE)].some((t) => isPlainCode(t[0]) && !notAPartner(b[2].slice(t.index + 3)));
    const arrow = ARROW_ONLY_RE.test(b[1]);
    if (!skipped && (arrow || plain)) return { to: b[3], rank: 2, direct: !b[2].trim() };
  }
  const a = ARROW_PAIR_RE.exec(after);
  if (a && isCode(a[1]) && a[1] !== code && !clock(a[1], a[0].length) && !notAPartner(after.slice(a[0].length))) return { to: a[1], rank: 2, direct: true };
  const w = a ? null : WORD_PAIR_RE.exec(after);
  if (w && plain && isPlainCode(w[1]) && w[1] !== code && !clock(w[1], w[0].length) && !notAPartner(after.slice(w[0].length))) {
    return { to: w[1], rank: bracketed ? 2 : 1, direct: true };
  }
  return null;
}

// 'dep' or 'arr' for a label that leads to the code at index on its line, else null
function labelFor(line, index) {
  const from = Math.max(0, index - LABEL_REACH - 20);
  const before = line.slice(from, index);
  const found = [];
  for (const m of before.matchAll(LABEL_RE)) found.push({ at: m.index, end: m.index + m[0].length, word: m[1] });
  for (const m of before.matchAll(SHORT_LABEL_RE)) {
    const at = from + m.index;
    const startsLine = at < 20 && /^\s*$/.test(line.slice(0, at));
    if (m[2] || startsLine) found.push({ at: m.index, end: m.index + m[0].length, word: m[1] });
  }
  if (!found.length) return null;
  const last = found.reduce((x, y) => (y.at > x.at ? y : x));
  const between = before.slice(last.end);
  if (between.length > LABEL_REACH) return null;
  if ((between.match(TOKEN_RE) ?? []).some(isPlainCode)) return null;
  return /^(?:depart|origin|leaving|from|dep)/i.test(last.word) ? 'dep' : 'arr';
}

// ── Codes in columns (round 7)
//
// A table laid out in columns comes through as plain text with each cell on
// its own line or side by side: 'LHR AUH' alone on a line is a pair (both
// plain codes) when a times line or another codes line is within 2 lines (a
// banner like HOT TUB or SPA BAR has neither); it ranks like a dash or 'to'
// pair, so an arrow or bracket pair beats it. So is a time line followed by a code
// line, twice or more within a block ('14:35\nLPQ\n…\n19:55\nSGN'): the
// block's first and last such codes are the departure and arrival. A block
// ends after BLOCK_GAP lines without another time-and-code.
const COLUMN_PAIR_RE = /^\s*([A-Z]{3})\s+([A-Z]{3})\s*$/;
const TIME_LINE_RE = /^\s*\d{1,2}[:.]\d{2}\s*(?:[ap]\.?m\.?)?\s*$/i;
const CODE_LINE_RE = /^\s*([A-Z]{3})\s*$/;
// one to four times alone on a line: '21:30', '21:30 08:35', '21:30 - 08:35'
const TIMES_LINE_RE = /^\s*(?:\d{1,2}[:.]\d{2}\s*(?:[ap]\.?m\.?)?\s*(?:[-–—]\s*)?){1,4}$/i;
const BLOCK_GAP = 8;
const COLUMN_REACH = 2;

const isCodesLine = (line) => {
  const c = COLUMN_PAIR_RE.exec(line);
  if (c) return isPlainCode(c[1]) && isPlainCode(c[2]);
  const one = CODE_LINE_RE.exec(line);
  return Boolean(one) && isPlainCode(one[1]);
};

// Whether a times line or another codes line is within COLUMN_REACH lines of line i
function anchored(lines, i) {
  for (let j = Math.max(0, i - COLUMN_REACH); j <= Math.min(lines.length - 1, i + COLUMN_REACH); j += 1) {
    if (j !== i && (TIMES_LINE_RE.test(lines[j]) || isCodesLine(lines[j]))) return true;
  }
  return false;
}

function columnPairs(lines) {
  const pairs = [];
  let block = [];
  const close = () => {
    const [from, to] = [block[0]?.code, block.at(-1)?.code];
    if (block.length >= 2 && from !== to) pairs.push({ from, to, rank: 2, at: block[0].at });
    block = [];
  };
  lines.forEach((line, i) => {
    const c = COLUMN_PAIR_RE.exec(line);
    if (c && c[1] !== c[2] && isPlainCode(c[1]) && isPlainCode(c[2]) && anchored(lines, i)) pairs.push({ from: c[1], to: c[2], rank: 1, at: i });
    const code = i > 0 && TIME_LINE_RE.test(lines[i - 1]) ? CODE_LINE_RE.exec(line)?.[1] : null;
    if (!code || !isPlainCode(code)) return;
    if (block.length && i - block.at(-1).at > BLOCK_GAP) close();
    block.push({ code, at: i });
  });
  close();
  return pairs;
}

// Every strong code and pair, in document order
function scan(text) {
  const pairs = [];
  const singles = [];
  const labelled = { dep: [], arr: [] };
  const lines = text.split('\n');
  const columns = columnPairs(lines);
  for (const p of columns) singles.push(p.from, p.to);
  lines.forEach((line, i) => {
    for (const p of columns) if (p.at === i) pairs.push({ from: p.from, to: p.to, rank: p.rank });
    let pairTail = null; // the second code of the pair just found, when it is the next token
    for (const m of line.matchAll(TOKEN_RE)) {
      const code = m[0];
      const tail = pairTail === code;
      pairTail = null;
      if (!isCode(code) || clockAfterTime(code, line, m.index)) continue;
      const plain = !CODE_STOPLIST.has(code);
      const before = line.slice(Math.max(0, m.index - BACK), m.index);
      const after = line.slice(m.index + 3, m.index + 3 + AHEAD);
      const bracketed = /[([]\s*$/.test(before) && /^\s*[)\]]/.test(after);
      let strong = tail || bracketed || TERMINAL_RE.test(after);
      const pair = pairFrom(code, after, bracketed);
      if (pair) {
        pairs.push({ from: code, to: pair.to, rank: pair.rank });
        if (pair.direct) pairTail = pair.to;
        strong = true;
      }
      // a labelled code followed by a capitalised word is a name (To: JOE BLOGGS)
      const label = plain && !notAPartner(after) ? labelFor(line, m.index) : null;
      if (label) {
        labelled[label].push(code);
        strong = true;
      }
      if (strong) singles.push(code);
    }
  });
  return { pairs, singles, labelled };
}

/**
 * The departure and arrival codes the email prints, each null when it doesn't
 * show one in a strong pattern; how many distinct legs (pairs) it shows; and
 * every code it prints in a strong pattern.
 * @returns {{ start: string|null, end: string|null, legsSeen: number, strong: string[] }}
 */
export function emailAirportCodes(subject, text) {
  const all = [subject, text].filter((s) => typeof s === 'string').join('\n');
  const { pairs, singles, labelled } = scan(all);
  const strong = [...new Set(singles)];
  const top = Math.max(0, ...pairs.map((p) => p.rank));
  const ranked = pairs.filter((p) => p.rank === top);
  const legsSeen = new Set(ranked.map((p) => `${p.from}>${p.to}`)).size;
  if (ranked.length) return { start: ranked[0].from, end: ranked[0].to, legsSeen, strong };
  let start = labelled.dep[0] ?? null;
  let end = labelled.arr.find((c) => c !== start) ?? null;
  if (!start) start = singles.find((c) => c !== end) ?? null;
  if (!end) end = singles.find((c) => c !== start) ?? null;
  return { start, end, legsSeen, strong };
}
