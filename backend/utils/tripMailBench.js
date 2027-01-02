// The trip mail benchmark's matching and scoring (#760), pure: the reader's
// bookings for one email (create bodies, nested places) against the bookings
// the owner accepted from it (stored rows, flat place columns). The script,
// backend/scripts/trip-mail-bench.js, prints only what formatEmailLine and
// formatTotals return: counts, never a value.

// ── The answer key

// Confirmed (accepted) email bookings whose email is in the mail log, one
// email after another; drafts and hand-entered bookings never. $1 is one log
// id, or null for every email. Segments come from bookingsWithSegments
// (utils/trips.js).
export const KEY_SQL = `
  SELECT l.id AS log_id, l.message_id, b.id, b.type, b.reference, b.provider
  FROM trip_bookings b
  JOIN trip_mail_log l ON l.message_id = b.source_message_id
  WHERE b.source = 'email' AND b.status = 'confirmed'
    AND ($1::uuid IS NULL OR l.id = $1::uuid)
  ORDER BY l.created_at, l.id, b.created_at, b.id`;

/** The key rows grouped by email, in order: [{ logId, messageId, bookings }]. */
export function groupKey(bookings) {
  const byLog = new Map();
  for (const { log_id: logId, message_id: messageId, ...booking } of bookings) {
    if (!byLog.has(logId)) byLog.set(logId, { logId, messageId, bookings: [] });
    byLog.get(logId).bookings.push(booking);
  }
  return [...byLog.values()];
}

// ── Fields

export const SCORED = {
  booking: ['type', 'reference', 'provider'],
  segment: ['kind', 'start_date', 'start_time', 'end_date', 'end_time', 'start_tz', 'end_tz',
    'start_city', 'end_city', 'flight_number', 'departure_airport', 'arrival_airport'],
};
const FIELDS = [...SCORED.booking, ...SCORED.segment];

// A value as compared: null when absent or blank, else trimmed text
function clean(v) {
  if (v == null) return null;
  const s = (v instanceof Date ? v.toISOString() : String(v)).trim();
  return s === '' ? null : s;
}
const asDate = (v) => clean(v)?.slice(0, 10) ?? null;
const asTime = (v) => clean(v)?.slice(0, 5) ?? null;   // '09:05:00' and '09:05' alike
const asCity = (v) => clean(v)?.toLowerCase() ?? null;

// One segment's scored fields; a side's city from a stored row (the flat
// start_city / end_city column) or a body (the nested start_place / end_place)
function segmentFields(s) {
  const city = (side) => s[`${side}_city`] ?? s[`${side}_place`]?.city;
  const d = s.details ?? {};
  return {
    kind: clean(s.kind),
    start_date: asDate(s.start_date),
    start_time: asTime(s.start_time),
    end_date: asDate(s.end_date),
    end_time: asTime(s.end_time),
    start_tz: clean(s.start_tz),
    end_tz: clean(s.end_tz),
    start_city: asCity(city('start')),
    end_city: asCity(city('end')),
    flight_number: clean(d.flight_number),
    departure_airport: clean(d.departure_airport),
    arrival_airport: clean(d.arrival_airport),
  };
}
const bookingFields = (b) => ({ type: clean(b.type), reference: clean(b.reference), provider: clean(b.provider) });

// ── Matching

// Pairs predicted with key items: by each of `keys` in turn (a function giving
// a match key, or null for none), then, with byPosition, what is left in order
function pairUp(predicted, key, keys, { byPosition = false } = {}) {
  const leftP = [...predicted];
  const leftK = [...key];
  const pairs = [];
  for (const keyOf of keys) {
    for (const p of [...leftP]) {
      const kp = keyOf(p);
      if (kp == null) continue;
      const i = leftK.findIndex((k) => keyOf(k) === kp);
      if (i === -1) continue;
      pairs.push([p, leftK[i]]);
      leftK.splice(i, 1);
      leftP.splice(leftP.indexOf(p), 1);
    }
  }
  if (byPosition) {
    while (leftP.length && leftK.length) pairs.push([leftP.shift(), leftK.shift()]);
  }
  return { pairs, missing: leftK, extra: leftP };
}

const refKey = (b) => clean(b.reference)?.toUpperCase() ?? null;
const firstDateAndType = (b) => {
  const date = asDate(b.segments?.[0]?.start_date);
  const type = clean(b.type);
  return date && type ? `${date}|${type}` : null;
};
const kindAndDate = (s) => {
  const kind = clean(s.kind);
  const date = asDate(s.start_date);
  return kind && date ? `${kind}|${date}` : null;
};

/** Predicted bookings to key ones: by equal reference, then by first-segment start date and type. */
export function matchBookings(predicted, key) {
  return pairUp(predicted, key, [refKey, firstDateAndType]);
}

// ── Scoring

const zero = () => ({ right: 0, wrong: 0, missing: 0, extra: 0 });
const emptyFields = () => Object.fromEntries(FIELDS.map((f) => [f, zero()]));

/** An all-zero score, to add emails into. */
export function emptyTotal() {
  return { bookings: { matched: 0, key: 0 }, segments: { matched: 0, key: 0 }, fields: emptyFields() };
}

// Each field of two value sets (either may be null: unmatched) by outcome:
// { right, wrong, missing, extra } lists of field names; a field absent on
// both is in none. The one rule scoring and --detail both use
function fieldNames(predicted, key) {
  const out = { right: [], wrong: [], missing: [], extra: [] };
  for (const f of Object.keys(predicted ?? key)) {
    const p = predicted?.[f] ?? null;
    const k = key?.[f] ?? null;
    if (p == null && k == null) continue;
    if (k == null) out.extra.push(f);
    else if (p == null) out.missing.push(f);
    else out[p === k ? 'right' : 'wrong'].push(f);
  }
  return out;
}

const OUTCOMES = ['right', 'wrong', 'missing', 'extra'];

// Counts each field of two value sets into fields (by fieldNames)
function tally(fields, predicted, key) {
  const names = fieldNames(predicted, key);
  for (const c of OUTCOMES) for (const f of names[c]) fields[f][c]++;
}

/**
 * Walks one email's pairs, as scored: visit.booking(p, k) for each booking
 * pair (either side null when unmatched), then visit.segment(p, k, ps, ks)
 * for each segment pair of it (ps or ks null when unmatched; an unmatched
 * booking's segments all unmatched). Bookings by matchBookings, segments by
 * kind and start date, then by order.
 */
function walkPairs(predicted, key, visit) {
  const m = matchBookings(predicted, key);
  for (const [p, k] of m.pairs) {
    visit.booking(p, k);
    const segs = pairUp(p.segments ?? [], k.segments ?? [], [kindAndDate], { byPosition: true });
    for (const [ps, ks] of segs.pairs) visit.segment(p, k, ps, ks);
    for (const ks of segs.missing) visit.segment(p, k, null, ks);
    for (const ps of segs.extra) visit.segment(p, k, ps, null);
  }
  for (const k of m.missing) {
    visit.booking(null, k);
    for (const ks of k.segments ?? []) visit.segment(null, k, null, ks);
  }
  for (const p of m.extra) {
    visit.booking(p, null);
    for (const ps of p.segments ?? []) visit.segment(p, null, ps, null);
  }
}

/**
 * One email's score: bookings and segments matched out of the key's, and per
 * field right (equal), wrong (both set, different), missing (only the key has
 * it) or extra (only the reading has it); a field absent on both isn't
 * counted. Unmatched bookings and segments count all their fields as missing
 * or extra.
 */
export function scoreEmail(predicted, key) {
  const score = emptyTotal();
  score.bookings.key = key.length;
  score.segments.key = key.reduce((n, b) => n + (b.segments?.length ?? 0), 0);
  walkPairs(predicted, key, {
    booking: (p, k) => {
      if (p && k) score.bookings.matched++;
      tally(score.fields, p && bookingFields(p), k && bookingFields(k));
    },
    segment: (p, k, ps, ks) => {
      if (ps && ks) score.segments.matched++;
      tally(score.fields, ps && segmentFields(ps), ks && segmentFields(ks));
    },
  });
  return score;
}

/** Adds one score into a running total (changed in place, and returned). */
export function addScores(total, one) {
  for (const part of ['bookings', 'segments']) {
    total[part].matched += one[part].matched;
    total[part].key += one[part].key;
  }
  for (const f of FIELDS) {
    for (const c of ['right', 'wrong', 'missing', 'extra']) total.fields[f][c] += one.fields[f][c];
  }
  return total;
}

// ── Output (counts only)

const counted = (c) => c.right + c.wrong + c.missing + c.extra;
const sumFields = (fields) => FIELDS.reduce((acc, f) => {
  acc.right += fields[f].right;
  acc.counted += counted(fields[f]);
  return acc;
}, { right: 0, counted: 0 });

/** `#N method=… pdfs=N[ pdf_fail=N] bookings a/b segments a/b fields r/t s=1.2` (pdf_fail only when over 0) */
export function formatEmailLine(n, { method, pdfs, pdfFail = 0, score, seconds }) {
  const f = sumFields(score.fields);
  // the method's own name ('template:aurigny'): letters, digits, '_', '-' and ':' only
  const name = String(method ?? '').replace(/[^\w:-]/g, '').slice(0, 24) || 'none';
  const fail = Number(pdfFail) > 0 ? ` pdf_fail=${Number(pdfFail)}` : '';
  return `#${n} method=${name} pdfs=${Number(pdfs) || 0}${fail} bookings ${score.bookings.matched}/${score.bookings.key}`
    + ` segments ${score.segments.matched}/${score.segments.key} fields ${f.right}/${f.counted} s=${(Number(seconds) || 0).toFixed(1)}`;
}

/** One `field right/counted` line per scored field, then `overall N.N%`. */
export function formatTotals(total) {
  const lines = FIELDS.map((f) => `${f} ${total.fields[f].right}/${counted(total.fields[f])}`);
  const all = sumFields(total.fields);
  lines.push(`overall ${(all.counted ? (100 * all.right) / all.counted : 0).toFixed(1)}%`);
  return lines;
}

// ── Detail for one email (counts and names only)

const namesPart = (names) => OUTCOMES
  .map((c) => `${c}=${names[c].length ? names[c].join(',') : '-'}`).join(' ');

// A segment's review flags as field:reason (names the code sets, never a value)
const flagNames = (flags) => {
  const list = (Array.isArray(flags) ? flags : [])
    .map((f) => `${String(f?.field ?? '').replace(/[^\w.]/g, '')}:${String(f?.reason ?? '').replace(/[^\w-]/g, '')}`);
  return list.length ? list.join(',') : '-';
};

// The marker's count tokens only (passes run, fields filled, blocks and dates counted): never a shape, code or place
const MARKER_TOKENS = ['method', 'passes', 'flight_blocks', 'filled', 'days', 'days_read', 'tour_fallback',
  'bookings', 'segments', 'dates_asked', 'dates_filled', 'dates_refused', 'dates_standin', 'legs_breach'];
const TOKEN_RE = new RegExp(`(?:^|\\s)(${MARKER_TOKENS.join('|')})=([\\w:,-]+)`, 'g');
const safeToken = (name, value) => (name === 'method' || name === 'passes' ? /^[a-z:,_-]+$/.test(value) : /^\d+$/.test(value));

/**
 * One email in detail, for --detail: the marker's count tokens, then per
 * booking pair its field names by outcome, and per segment pair its
 * positions (predicted p=, key k=, 1-based; '-' when unmatched), field names
 * by outcome and its review flags as field:reason (an unmatched booking or
 * segment too, every field missing or extra). Walked and classified exactly
 * as scoreEmail (walkPairs, fieldNames), so the lines sum to its score.
 * Names and positions only, never a value. entries: the reader's
 * { booking, flags }; key as scoreEmail.
 */
export function detailLines(entries, key, marker = '') {
  const lines = [];
  const tokens = [...String(marker).matchAll(TOKEN_RE)].filter(([, n, v]) => safeToken(n, v)).map(([, n, v]) => `${n}=${v}`);
  lines.push(`detail marker ${tokens.length ? tokens.join(' ') : '-'}`);
  const predicted = entries.map((e) => e.booking);
  const flagsOf = (b) => entries[predicted.indexOf(b)]?.flags?.segments ?? [];
  const pos = (list, item) => (item ? list.indexOf(item) + 1 : '-');
  walkPairs(predicted, key, {
    booking: (p, k) => {
      const names = namesPart(fieldNames(p && bookingFields(p), k && bookingFields(k)));
      lines.push(`detail booking p=${pos(predicted, p)} k=${pos(key, k)} ${names}`);
    },
    segment: (p, k, ps, ks) => {
      const names = namesPart(fieldNames(ps && segmentFields(ps), ks && segmentFields(ks)));
      const flags = ps ? flagNames(flagsOf(p)[(p.segments ?? []).indexOf(ps)]) : '-';
      lines.push(`detail booking p=${pos(predicted, p)} k=${pos(key, k)} segment p=${pos(p?.segments ?? [], ps)} k=${pos(k?.segments ?? [], ks)} ${names} flags=${flags}`);
    },
  });
  return lines;
}
