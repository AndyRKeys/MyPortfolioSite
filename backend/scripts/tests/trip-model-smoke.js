#!/usr/bin/env node
// Trips model smoke check (#731): does the local model still read a booking
// email? Runs the real extractBookings (real Ollama with the model settings in
// force: the Settings page's, else TRIPS_OLLAMA_MODEL else OLLAMA_MODEL, #772;
// with its focused passes, #776) on five made-up emails, inside
// the backend container, and judges the first booking. The third is an
// e-ticket whose flight is only in its PDF, and the fourth a 4-day tour
// whose days are only in its PDF, in an OCR-style plain DAY N layout; each
// PDF is read first by the real readPdfs (the sandboxed reader, #760), as the
// mail check does. The fifth is a guesthouse stay in prose:
//
//   docker compose exec backend node scripts/tests/trip-model-smoke.js
//
// The dev deploy runs it after its tests, warning only (check_trip_model_smoke
// in scripts/deploy/deploy-lib-tests.sh). One line per email, field names only,
// never a value from the email or the answer:
//
//   [trip-model-smoke] model=granite4.2:3b think=off timeout_ms=60000 settings=env   (saved: the Settings page's)
//   [trip-model-smoke] flight ok ms=4210
//   [trip-model-smoke] hotel miss ms=3900 missing=end
//   [trip-model-smoke] e-ticket-pdf ok ms=6120          (missing=pdf: the PDF didn't read)
//   [trip-model-smoke] tour-pdf miss ms=30110 missing=stays
//   [trip-model-smoke] guesthouse ok ms=5020
//   [trip-model-smoke] note — model can't think, retried without — model=…   (think=on only; still a pass)
//   [trip-model-smoke] status=miss passed=3 total=5
//
// Exit 0: all read right. 1: a miss (a wrong field, a plain draft or the tour
// fallback, a PDF that didn't read, an error or over the email's time limit:
// its worst-case model calls (the case's calls) × the model timeout in force
// (the Settings page's, else TRIPS_OLLAMA_TIMEOUT_MS), plus 45 s (30 s slack and the 15 s PDF read,
// #760)). 2: Ollama unreachable, or the model isn't pulled there. The deploy
// wrapper allows the sum of all five (23 calls × the timeout + 5 × 45 s) plus
// 30 s, at least 300 s (_trip_smoke_budget_s), with the timeout this script
// prints first when run with --timeout-ms:
//
//   docker compose exec backend node scripts/tests/trip-model-smoke.js --timeout-ms
//   timeout_ms=300000 settings=saved
import { pathToFileURL } from 'node:url';
import { extractBookings, ollamaSettings, modelCannotThink } from '../../utils/tripMailExtract.js';
import { readTripsModelEnv } from '../../utils/tripsModelSettings.js';
import { readPdfs as readPdfsReal } from '../../utils/tripMailPdf.js';
// tests/ is in the image (backend/.dockerignore keeps it): this script needs it
import { makePdf } from '../../tests/helpers/makePdf.js';

const PREFIX = '[trip-model-smoke]';
// 30 s slack plus the PDF reader's 15 s parse cap (#760)
const SLACK_MS = 45_000;
const PROBE_TIMEOUT_MS = 5_000;

// ── The emails (made up: no real booking, airline or hotel)

// The e-ticket's first page: its one flight
const ETICKET_PAGE = [
  { text: 'E-TICKET', x: 60, y: 790, size: 20, bold: true },
  { text: 'Passenger: A Traveller', x: 60, y: 760 },
  { text: 'Sampleton → Exampleville', x: 60, y: 720, size: 16, bold: true },
  { text: '07:15      09:05', x: 60, y: 696, size: 14, bold: true },
  { text: 'ZZ 4821   Economy', x: 60, y: 676 },
  { text: 'Tue 18 Mar 2031      Tue 18 Mar 2031', x: 60, y: 662 },
  { text: 'Sampleton      Exampleville', x: 60, y: 648 },
  { text: 'Sampleton International      Exampleville Field', x: 60, y: 634 },
];

// Two pages of made-up small print, no travel signals
const RULE_PAGES = [
  ['Cabin baggage', 'One small bag per passenger must fit under the seat in front.',
    'Larger bags go in the hold for a fee set at booking.', 'Liquids must be in a clear bag of no more than one litre.'],
  ['Conditions of carriage', 'Tickets cannot be passed to another person.',
    'Refunds follow the fare rules shown when the ticket was bought.', 'Please keep this page with your ticket.'],
].map(([heading, ...body]) => [
  { text: heading, x: 60, y: 790, size: 16, bold: true },
  ...body.map((text, i) => ({ text, x: 60, y: 760 - i * 16 })),
]);

// The tour's itinerary: a title, then 4 days as an OCR'd scan prints them
// (DAY N as plain lines, not headings), one boat, 3 towns for the nights
const TOUR_PAGES = [
  [
    { text: 'Sample Isles Walking Tour', x: 60, y: 790, size: 18, bold: true },
    { text: 'Your itinerary', x: 60, y: 760 },
    { text: 'DAY 1', x: 60, y: 730 },
    { text: 'Arrive in Portwick and meet your guide. Night at the Quay House, Portwick.', x: 60, y: 714 },
    { text: 'DAY 2', x: 60, y: 690 },
    { text: 'Coastal walk around the Portwick headland. Night at the Quay House, Portwick.', x: 60, y: 674 },
  ],
  [
    { text: 'DAY 3', x: 60, y: 790 },
    { text: 'Morning boat from Portwick to Elmsey. Night at the Elmsey Inn, Elmsey.', x: 60, y: 774 },
    { text: 'DAY 4', x: 60, y: 750 },
    { text: 'Walk across Elmsey to Northby. Night at Northby Farm, Northby.', x: 60, y: 734 },
  ],
];

// Each case's calls: its worst case of model calls (#776). The single
// question and its leg-dates question (2), then either the tour reader's day
// questions (one per Day block, at most 20) for a short tour and the flights
// pass once to fill a leg (1), or, with no booking read, the day questions,
// the flights pass on a flight signal and the items pass on a stay, car or
// activity signal (2 each, with their own leg-dates question). The test
// works them out from the emails' signals.
export const CASES = [
  {
    name: 'flight',
    email: {
      subject: 'Fwd: Your flight booking QZ7K4M',
      text: [
        'Thank you for booking with Example Air.',
        'Booking reference: QZ7K4M',
        'Flight EX 1234',
        'From: London Heathrow (LHR), Terminal 5',
        'To: Lisbon Humberto Delgado (LIS), Terminal 1',
        'Departs: Sunday 14 March 2027 at 09:40 local time',
        'Arrives: Sunday 14 March 2027 at 12:25 local time',
        'Passenger: A Traveller, Seat 14C',
      ].join('\n'),
    },
    calls: 4,
    expect: {
      type: 'flight', reference: 'QZ7K4M', start: { date: '2027-03-14' },
      details: { departure_airport: 'LHR', arrival_airport: 'LIS' },
    },
  },
  {
    name: 'hotel',
    email: {
      subject: 'Fwd: Your stay at the Harbour View Hotel',
      text: [
        'Your reservation is confirmed.',
        'Harbour View Hotel, Rua do Exemplo 12, Porto, Portugal',
        'Confirmation number: HV-58213',
        'Check-in: Monday 15 March 2027',
        'Check-out: Thursday 18 March 2027',
        '1 double room, 3 nights',
      ].join('\n'),
    },
    calls: 4,
    // Dates only: date-only check-in and check-out, no time assumed (#768)
    expect: {
      type: 'stay', reference: 'HV-58213',
      start: { date: '2027-03-15', time: null }, end: { date: '2027-03-18', time: null },
    },
  },
  {
    // An e-ticket layout (#760): a route heading, the times, the flight
    // number, the dates, the cities and their airports, then pages of rules.
    // Invented places, a ZZ flight number and a far-off date. Helvetica can't
    // write ✈, so the route is drawn with →, which the travel blocks also read.
    name: 'e-ticket-pdf',
    email: { subject: 'Fwd: Your e-ticket', text: 'Your e-ticket is attached.' },
    pdf: () => makePdf({ pages: [ETICKET_PAGE, ...RULE_PAGES] }),
    calls: 4,
    expect: { start: { date: '2031-03-18' }, details: { flight_number: 'ZZ 4821' } },
  },
  {
    // A tour (#776): its body prints only the dates; its 4 days, one boat
    // and 3 towns are in its PDF. Read by the tour reader's day questions.
    name: 'tour-pdf',
    email: { subject: 'Fwd: Your walking tour', text: 'Your tour itinerary is attached.\nDates: 12 May 2031 - 15 May 2031' },
    pdf: () => makePdf({ pages: TOUR_PAGES }),
    calls: 7,
    expect: { type: 'tour', stays: 3, town: 'Portwick' },
  },
  {
    // A stay in prose, no fixed layout, no times (#776)
    name: 'guesthouse',
    email: {
      subject: 'Fwd: See you soon',
      text: [
        'Dear A Traveller,',
        'Thank you for choosing to stay with us at Bramblewood Guest House in Little Exampleton.',
        'We look forward to welcoming you on Friday 6 June 2031, and we have you with us for four nights, until Tuesday 10 June 2031.',
        'Breakfast is served in the garden room, and do let us know if you need directions.',
        'Warm wishes, the Bramblewood team',
      ].join('\n'),
    },
    calls: 4,
    expect: { type: 'stay', start: { date: '2031-06-06' } },
  },
];

// ── Judging one answer

const refKey = (v) => String(v ?? '').replace(/[^a-z0-9]/gi, '').toUpperCase();

// Whether a segment's side matches { date, time? } (time left out: any time)
const sideIs = (segment, side, want) => segment?.[`${side}_date`] === want.date
  && (!('time' in want) || (segment[`${side}_time`] ?? null) === want.time);

// The model's readings: the single question's, or the focused passes' (#776)
const MODEL_METHODS = new Set(['model', 'passes']);
const cityKey = (v) => String(v ?? '').trim().toLowerCase();

// The names of the fields the first booking got wrong ([] when right), on
// its first segment, or for a tour on its stays. Names only. type and
// reference are judged when the case names them; a flight number is
// compared as a reference is ('ZZ 4821' is 'ZZ4821'); stays is the number
// of stay segments, town the first stay's city (case ignored).
export function missingFields({ expect: want }, result) {
  if (!MODEL_METHODS.has(result?.method)) return ['method'];
  const b = result.bookings?.[0]?.booking ?? {};
  const s = b.segments?.[0] ?? {};
  const stays = (b.segments ?? []).filter((x) => x.kind === 'stay');
  const missing = [];
  if ('type' in want && b.type !== want.type) missing.push('type');
  if ('reference' in want && refKey(b.reference) !== refKey(want.reference)) missing.push('reference');
  if ('stays' in want && stays.length !== want.stays) missing.push('stays');
  if ('town' in want && (!stays.length || cityKey(stays[0].start_place?.city) !== cityKey(want.town))) missing.push('town');
  if (want.start && !sideIs(s, 'start', want.start)) missing.push('start');
  if (want.end && !sideIs(s, 'end', want.end)) missing.push('end');
  for (const [key, value] of Object.entries(want.details ?? {})) {
    const got = s.details?.[key];
    const same = key === 'flight_number' ? got != null && refKey(got) === refKey(value) : got === value;
    if (!same) missing.push(key);
  }
  return missing;
}

// ── Running

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { timeout: true })), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * An email's time limit: its worst-case model calls × the model timeout
 * (thinking may need a longer one) plus 45 s (30 s slack and the PDF
 * reader's 15 s, #760).
 */
export function smokeTimeoutMs(calls, env = process.env) {
  return calls * ollamaSettings(env).timeoutMs + SLACK_MS;
}

// A case's email as the mail check hands it to extractBookings: with its PDF
// read when it has one (null when the PDF didn't read: a miss on pdf)
async function caseEmail(c, readPdfs) {
  if (!c.pdf) return c.email;
  const read = await readPdfs([{ bytes: c.pdf() }]);
  return read.results?.length ? { ...c.email, pdfs: read.results } : null;
}

// Exit code: 0 all read right, 1 a miss, 2 Ollama not there. extract, probe
// and readPdfs are injected so the unit test needs no model.
// timeoutMs: the model timeout; each email gets calls × it + slackMs.
// settings: where the model settings came from (saved|env, #772), on the first line when given.
export async function runSmoke({ extract, probe, readPdfs = readPdfsReal, log = console.log, timeoutMs = ollamaSettings().timeoutMs, slackMs = SLACK_MS, model, think = false, cannotThink = () => false, settings }) {
  log(`${PREFIX} model=${model} think=${think ? 'on' : 'off'} timeout_ms=${timeoutMs}${settings ? ` settings=${settings}` : ''}`);
  const reach = await probe();
  if (!reach.ok) {
    log(`${PREFIX} status=unavailable reason=${reach.reason}`);
    return 2;
  }
  let passed = 0;
  for (const c of CASES) {
    const started = Date.now();
    let missing;
    try {
      missing = await withTimeout(Promise.resolve().then(async () => {
        const email = await caseEmail(c, readPdfs);
        return email ? missingFields(c, await extract(email)) : ['pdf'];
      }), c.calls * timeoutMs + slackMs);
    } catch (err) {
      // the error's message may quote the email: only its kind is printed
      missing = [err?.timeout ? 'timeout' : 'error'];
    }
    const ms = Date.now() - started;
    if (missing.length) log(`${PREFIX} ${c.name} miss ms=${ms} missing=${missing.join(',')}`);
    else { passed += 1; log(`${PREFIX} ${c.name} ok ms=${ms}`); }
  }
  // think=on with a model that can't think: the reader retried without (still a pass), said once
  if (think && cannotThink(model)) log(`${PREFIX} note — model can't think, retried without — model=${model}`);
  const status = passed === CASES.length ? 'ok' : 'miss';
  log(`${PREFIX} status=${status} passed=${passed} total=${CASES.length}`);
  return status === 'ok' ? 0 : 1;
}

// ── Ollama as the mail check uses it

// Ollama answers and has the model pulled ('llama3.1' means 'llama3.1:latest')
async function probeOllama(env = process.env) {
  const { host, model } = ollamaSettings(env);
  const want = model.includes(':') ? model : `${model}:latest`;
  let tags;
  try {
    const res = await fetch(`${host}/api/tags`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    if (!res.ok) return { ok: false, reason: 'unreachable' };
    tags = await res.json();
  } catch {
    return { ok: false, reason: 'unreachable' };
  }
  const names = (tags?.models ?? []).map((m) => m?.name ?? m?.model);
  return names.includes(want) ? { ok: true } : { ok: false, reason: 'model-missing' };
}

/**
 * The script: the model settings as the mail check reads them (the Settings
 * page's, else TRIPS_OLLAMA_*, #772; the .env values if the database can't
 * be read), then the five emails. --timeout-ms prints only
 * `timeout_ms=N settings=saved|env` and exits 0: the deploy wrapper's limit
 * (_trip_smoke_budget_s) follows the timeout in force.
 */
export async function smokeMain({
  argv = [], env = process.env, db, readModelEnv = readTripsModelEnv, log = console.log,
  extract = extractBookings, probe = probeOllama, readPdfs = readPdfsReal,
}) {
  const modelEnv = await readModelEnv(db, env);
  const { model, think, timeoutMs } = ollamaSettings(modelEnv);
  const settings = modelEnv.TRIPS_OLLAMA_SETTINGS === 'saved' ? 'saved' : 'env';
  if (argv.includes('--timeout-ms')) {
    log(`timeout_ms=${timeoutMs} settings=${settings}`);
    return 0;
  }
  return runSmoke({
    extract: (email) => extract(email, { env: modelEnv }), probe: () => probe(modelEnv), readPdfs, log,
    timeoutMs, model, think, settings, cannotThink: modelCannotThink,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // The pool only when run (the unit test injects a db)
  let code = 1;
  let pool;
  try {
    ({ pool } = await import('../../db/pool.js'));
    code = await smokeMain({ argv: process.argv.slice(2), db: pool });
  } catch (err) {
    console.log(`${PREFIX} crashed — err=${err?.name ?? 'Error'} code=${err?.code ?? 'none'}`);
  } finally {
    await pool?.end().catch(() => {});
  }
  process.exit(code);
}
