#!/usr/bin/env node
// Trips model smoke check (#731): does the local model still read a booking
// email? Runs the real extractBookings (real Ollama, TRIPS_OLLAMA_MODEL else
// OLLAMA_MODEL) on two made-up emails, inside the backend container, and
// judges the first booking's first segment (#768):
//
//   docker compose exec backend node scripts/tests/trip-model-smoke.js
//
// The dev deploy runs it after its tests, warning only (check_trip_model_smoke
// in scripts/deploy/deploy-lib-tests.sh). One line per email, field names only,
// never a value from the email or the answer:
//
//   [trip-model-smoke] model=granite4.2:3b think=off limit_ms=90000
//   [trip-model-smoke] flight ok ms=4210
//   [trip-model-smoke] hotel miss ms=3900 missing=end
//   [trip-model-smoke] note — model can't think, retried without — model=…   (think=on only; still a pass)
//   [trip-model-smoke] status=miss passed=1 total=2
//
// Exit 0: both read right. 1: a miss (a wrong field, a plain draft, an error
// or over the time limit: twice the model timeout, TRIPS_OLLAMA_TIMEOUT_MS (a
// second question for time-only legs, #768), plus 30 s, so 150 s by default).
// 2: Ollama unreachable, or the model isn't pulled there. The deploy wrapper
// allows 2 × that + 30 s, at least 240 s.
import { pathToFileURL } from 'node:url';
import { extractBookings, ollamaSettings, modelCannotThink } from '../../utils/tripMailExtract.js';

const PREFIX = '[trip-model-smoke]';
const SLACK_MS = 30_000;
const PROBE_TIMEOUT_MS = 5_000;

// ── The emails (made up: no real booking, airline or hotel)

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
    // Dates only: date-only check-in and check-out, no time assumed (#768)
    expect: {
      type: 'stay', reference: 'HV-58213',
      start: { date: '2027-03-15', time: null }, end: { date: '2027-03-18', time: null },
    },
  },
];

// ── Judging one answer

const refKey = (v) => String(v ?? '').replace(/[^a-z0-9]/gi, '').toUpperCase();

// Whether a segment's side matches { date, time? } (time left out: any time)
const sideIs = (segment, side, want) => segment?.[`${side}_date`] === want.date
  && (!('time' in want) || (segment[`${side}_time`] ?? null) === want.time);

// The names of the fields the first booking's first segment got wrong ([]
// when right). Names only.
export function missingFields({ expect: want }, result) {
  if (result?.method !== 'model') return ['method'];
  const b = result.bookings?.[0]?.booking ?? {};
  const s = b.segments?.[0] ?? {};
  const missing = [];
  if (b.type !== want.type) missing.push('type');
  if (refKey(b.reference) !== refKey(want.reference)) missing.push('reference');
  if (!sideIs(s, 'start', want.start)) missing.push('start');
  if (want.end && !sideIs(s, 'end', want.end)) missing.push('end');
  for (const [key, code] of Object.entries(want.details ?? {})) {
    if (s.details?.[key] !== code) missing.push(key);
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
 * The per-email time limit: twice the model timeout (thinking may need a
 * longer one; an email may ask a second question for time-only legs, #768)
 * plus 30 s.
 */
export function smokeTimeoutMs(env = process.env) {
  return 2 * ollamaSettings(env).timeoutMs + SLACK_MS;
}

// Exit code: 0 all read right, 1 a miss, 2 Ollama not there. extract and probe
// are injected so the unit test needs no model.
export async function runSmoke({ extract, probe, log = console.log, timeoutMs = smokeTimeoutMs(), model, think = false, cannotThink = () => false }) {
  log(`${PREFIX} model=${model} think=${think ? 'on' : 'off'} limit_ms=${timeoutMs}`);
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
      missing = missingFields(c, await withTimeout(Promise.resolve().then(() => extract(c.email)), timeoutMs));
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

const ollamaHost = () => ollamaSettings().host;
const ollamaModel = () => ollamaSettings().model;

// Ollama answers and has the model pulled ('llama3.1' means 'llama3.1:latest')
async function probeOllama() {
  const want = ollamaModel().includes(':') ? ollamaModel() : `${ollamaModel()}:latest`;
  let tags;
  try {
    const res = await fetch(`${ollamaHost()}/api/tags`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    if (!res.ok) return { ok: false, reason: 'unreachable' };
    tags = await res.json();
  } catch {
    return { ok: false, reason: 'unreachable' };
  }
  const names = (tags?.models ?? []).map((m) => m?.name ?? m?.model);
  return names.includes(want) ? { ok: true } : { ok: false, reason: 'model-missing' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const code = await runSmoke({ extract: (email) => extractBookings(email), probe: probeOllama, model: ollamaModel(), think: ollamaSettings().think, cannotThink: modelCannotThink });
  process.exit(code);
}
