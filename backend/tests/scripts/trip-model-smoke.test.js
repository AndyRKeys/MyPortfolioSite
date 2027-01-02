/**
 * backend/scripts/tests/trip-model-smoke.js (#731): the pass/miss logic, with
 * an injected extractor and probe in place of Ollama. The real model is the
 * point of the script itself (run on the dev deploy, warning only); here only
 * how it judges an answer, what it prints and its exit code.
 */
import { describe, it, expect } from 'vitest';
import { CASES, missingFields, runSmoke, smokeTimeoutMs, smokeMain } from '../../scripts/tests/trip-model-smoke.js';
import { readPdfs } from '../../utils/tripMailPdf.js';
import { focusPdf } from '../../utils/tripMailPdfFocus.js';
import { dayChunks } from '../../utils/tripMailTour.js';
import { passSignals } from '../../utils/tripMailPasses.js';

const flightCase = CASES.find((c) => c.name === 'flight');
const hotelCase = CASES.find((c) => c.name === 'hotel');
const ticketCase = CASES.find((c) => c.name === 'e-ticket-pdf');
const tourCase = CASES.find((c) => c.name === 'tour-pdf');
const guestCase = CASES.find((c) => c.name === 'guesthouse');

// extractBookings' shape (#768): the first booking's first segment is judged
const read = (booking, segment) => ({ method: 'model', bookings: [{ booking: { ...booking, segments: [segment] }, flags: { booking: [], segments: [[]] } }] });
// a booking with several segments (the tour), read by the passes (#776)
const readAll = (booking, segments, method = 'passes') => ({ method, bookings: [{ booking: { ...booking, segments }, flags: { booking: [], segments: segments.map(() => []) } }] });
const stay = (city, start, end) => ({ kind: 'stay', start_date: start, start_time: null, end_date: end, end_time: null, start_place: { name: 'Hotel', city } });
const boat = (date) => ({ kind: 'transport', start_date: date, start_time: null, start_place: { name: 'Portwick', city: 'Portwick' }, end_place: { name: 'Elmsey', city: 'Elmsey' } });

const GOOD = {
  flight: read(
    { type: 'flight', reference: 'qz7k4m' },
    { kind: 'flight', start_date: '2027-03-14', start_time: '09:40', details: { departure_airport: 'LHR', arrival_airport: 'LIS', seat: '14C' } },
  ),
  hotel: read(
    { type: 'stay', reference: 'HV 58213' },
    { kind: 'stay', start_date: '2027-03-15', start_time: null, end_date: '2027-03-18', end_time: null },
  ),
  'e-ticket-pdf': read(
    { type: 'flight', reference: null },
    { kind: 'flight', start_date: '2031-03-18', start_time: '07:15', details: { flight_number: 'ZZ4821' } },
  ),
  'tour-pdf': readAll({ type: 'tour' }, [
    stay('portwick', '2031-05-12', '2031-05-14'), boat('2031-05-14'), stay('Elmsey', '2031-05-14', '2031-05-15'), stay('Northby', '2031-05-15', '2031-05-16'),
  ]),
  guesthouse: read(
    { type: 'stay', reference: null },
    { kind: 'stay', start_date: '2031-06-06', start_time: null, end_date: '2031-06-10', end_time: null },
  ),
};

// readPdfs' shape: one read PDF per case PDF, unless a case says otherwise
const READ_OK = async (pdfs) => ({ results: pdfs.map(() => ({ ok: true, pages: [], readPages: 3, chars: 900 })), failed: {}, pages: 3 * pdfs.length, chars: 900 * pdfs.length });

function harness({ answers = GOOD, probe = async () => ({ ok: true }), timeoutMs, slackMs, readPdfs = READ_OK } = {}) {
  const lines = [];
  const seen = [];
  const given = {};
  const extract = async (email) => {
    const c = CASES.find((x) => x.email.subject === email.subject);
    seen.push(c.name);
    given[c.name] = email;
    const a = answers[c.name];
    return typeof a === 'function' ? a() : a;
  };
  return { lines, seen, given, run: () => runSmoke({ extract, probe, readPdfs, log: (l) => lines.push(l), timeoutMs, slackMs, model: 'test-model' }) };
}

describe('trip-model-smoke: judging an answer', () => {
  it('made-up emails: a flight with codes, terminal and seat, a hotel with dates only, and an e-ticket PDF', () => {
    expect(CASES.map((c) => c.name)).toEqual(['flight', 'hotel', 'e-ticket-pdf', 'tour-pdf', 'guesthouse']);
    expect(flightCase.email.text).toMatch(/\(LHR\)/);
    expect(flightCase.email.text).toMatch(/Terminal 5/);
    expect(flightCase.email.text).toMatch(/Seat/);
    expect(hotelCase.email.text).not.toMatch(/\d{1,2}:\d{2}/);
  });

  it('a right answer misses nothing (reference compared without case, spaces or dashes)', () => {
    expect(missingFields(flightCase, GOOD.flight)).toEqual([]);
    expect(missingFields(hotelCase, GOOD.hotel)).toEqual([]);
  });

  it('names each wrong field, never its value', () => {
    const wrong = read({ type: 'flight', reference: 'NOPE' }, { kind: 'flight', start_date: '2027-03-15', start_time: '09:40', details: { departure_airport: 'LGW' } });
    expect(missingFields(flightCase, wrong)).toEqual(['reference', 'start', 'departure_airport', 'arrival_airport']);
  });

  it('the hotel: the type, and dates only, no time assumed (#768)', () => {
    const wrong = read({ type: 'other', reference: 'HV58213' }, { kind: 'other', start_date: '2027-03-15', start_time: '15:00', end_date: '2027-03-18', end_time: '11:00' });
    expect(missingFields(hotelCase, wrong)).toEqual(['type', 'start', 'end']);
    const noEnd = read({ type: 'stay', reference: 'HV58213' }, { kind: 'stay', start_date: '2027-03-15', start_time: null });
    expect(missingFields(hotelCase, noEnd)).toEqual(['end']);
  });

  it('reads the first booking\'s first segment only (#768)', () => {
    const [first] = GOOD.hotel.bookings;
    const second = { ...first, booking: { ...first.booking, segments: [...first.booking.segments, { kind: 'stay', start_date: '2030-01-01', start_time: '10:00' }] } };
    const other = read({ type: 'car', reference: 'X' }, { kind: 'car', start_date: '2030-01-01' });
    expect(missingFields(hotelCase, { method: 'model', bookings: [second, ...other.bookings] })).toEqual([]);
    expect(missingFields(hotelCase, { method: 'model', bookings: [] })).toEqual(['type', 'reference', 'start', 'end']);
  });

  it('the e-ticket: its body says only that the ticket is attached; the flight number and date are judged', () => {
    expect(ticketCase.email.text).toBe('Your e-ticket is attached.');
    expect(missingFields(ticketCase, GOOD['e-ticket-pdf'])).toEqual([]);
    // the flight number compared without spaces, as the PDF prints 'ZZ 4821'
    const spaced = read({ type: 'flight' }, { kind: 'flight', start_date: '2031-03-18', details: { flight_number: 'ZZ 4821' } });
    expect(missingFields(ticketCase, spaced)).toEqual([]);
    const wrong = read({ type: 'flight' }, { kind: 'flight', start_date: '2031-03-19', details: { flight_number: 'ZZ 4822' } });
    expect(missingFields(ticketCase, wrong)).toEqual(['start', 'flight_number']);
  });

  it('the e-ticket PDF reads (the real reader) as a travel block, then pages of rules the travel blocks leave out', async () => {
    const read = await readPdfs([{ bytes: ticketCase.pdf() }]);
    expect(read.failed).toEqual({});
    expect(read.results).toHaveLength(1);
    expect(read.results[0].readPages).toBe(3);
    const focused = focusPdf(read.results[0]);
    expect(focused.text).toMatch(/Sampleton → Exampleville/);
    expect(focused.text).toMatch(/ZZ 4821/);
    expect(focused.text).toMatch(/18 Mar 2031/);
    expect(focused.text).not.toMatch(/Cabin baggage/);
    expect(focused.kept).toBeLessThan(focused.blocks);
  }, 30_000);

  it('a plain draft (the model gave nothing usable) is a miss on method', () => {
    expect(missingFields(flightCase, { method: 'none', bookings: [] })).toEqual(['method']);
  });

  it('a reading by the focused passes counts as the model\'s (#776); the tour fallback does not', () => {
    expect(missingFields(hotelCase, { ...GOOD.hotel, method: 'passes' })).toEqual([]);
    expect(missingFields(tourCase, { ...GOOD['tour-pdf'], method: 'template:tour' })).toEqual(['method']);
  });
});

describe('trip-model-smoke: the tour PDF and the guesthouse (#776)', () => {
  it('the tour: a body with only its printed date range; a 4-day OCR-style itinerary PDF with one boat', async () => {
    expect(tourCase.email.text).toMatch(/^Dates: \d{1,2} \w+ 2031 - \d{1,2} \w+ 2031$/m);
    const pdf = await readPdfs([{ bytes: tourCase.pdf() }]);
    expect(pdf.failed).toEqual({});
    const chunks = dayChunks({ pdfs: pdf.results, bodyText: tourCase.email.text });
    expect(chunks.map((c) => c.heading)).toEqual(['DAY 1', 'DAY 2', 'DAY 3', 'DAY 4']);
    expect(chunks.map((c) => c.text).join('\n').match(/\bboat\b/gi)).toHaveLength(1);
  }, 30_000);

  it('the tour is judged on its type, its 3 stays and the first stay\'s town (case ignored)', () => {
    expect(missingFields(tourCase, GOOD['tour-pdf'])).toEqual([]);
    // the one-stay fallback's shape, read by the model: too few stays
    const oneStay = readAll({ type: 'tour' }, [stay('Portwick', '2031-05-12', '2031-05-16')], 'model');
    expect(missingFields(tourCase, oneStay)).toEqual(['stays']);
    const wrongTown = readAll({ type: 'tour' }, [stay('Elmsey', '2031-05-12', '2031-05-14'), stay('Elmsey', '2031-05-14', '2031-05-15'), stay('Northby', '2031-05-15', '2031-05-16')]);
    expect(missingFields(tourCase, wrongTown)).toEqual(['town']);
    const notTour = readAll({ type: 'stay' }, [stay('Portwick', '2031-05-12', '2031-05-14')]);
    expect(missingFields(tourCase, notTour)).toEqual(['type', 'stays']);
    expect(missingFields(tourCase, { method: 'passes', bookings: [] })).toEqual(['type', 'stays', 'town']);
  });

  it('the guesthouse: prose with no fixed layout and no times; judged on its type and start date', () => {
    expect(guestCase.email.text).not.toMatch(/\d{1,2}:\d{2}/);
    expect(guestCase.email.text).not.toMatch(/^[A-Za-z -]+:/m);
    expect(missingFields(guestCase, GOOD.guesthouse)).toEqual([]);
    const wrong = read({ type: 'other' }, { kind: 'other', start_date: '2031-06-07' });
    expect(missingFields(guestCase, wrong)).toEqual(['type', 'start']);
  });
});

// The worst case of model calls for an email, from the code (#776):
// - the single question reads bookings: it, the leg-dates question, the tour
//   reader (one per Day chunk, at most 20) when a tour is short, and the
//   flights pass once to fill a leg;
// - it reads none: it and the leg-dates question, then the tour reader, the
//   flights pass (with its own leg-dates question) on a flight signal and the
//   items pass (likewise) on a stay, car or activity signal.
function worstCalls({ chunks, flight, items }) {
  const days = chunks >= 2 ? Math.min(chunks, 20) : 0;
  return 2 + days + Math.max(1, 2 * Number(flight) + 2 * Number(items));
}

describe('trip-model-smoke: each case\'s calls is its worst case (#776)', () => {
  it.each(CASES.map((c) => [c.name, c]))('%s', async (_, c) => {
    const pdfs = c.pdf ? (await readPdfs([{ bytes: c.pdf() }])).results : [];
    const chunks = dayChunks({ pdfs, bodyText: c.email.text }).length;
    const { flight, items } = passSignals({ bodyText: c.email.text, pdfs });
    expect(c.calls).toBe(worstCalls({ chunks, flight, items }));
  }, 30_000);

  it('the calls are 4, 4, 4, 7 and 4: 23 in all', () => {
    expect(CASES.map((c) => c.calls)).toEqual([4, 4, 4, 7, 4]);
  });
});

describe('trip-model-smoke: lines and exit code', () => {
  it('all pass → one ok line per email and exit 0', async () => {
    const h = harness();
    expect(await h.run()).toBe(0);
    expect(h.lines[0]).toMatch(/^\[trip-model-smoke\] model=test-model think=off timeout_ms=\d+$/);
    expect(h.lines[1]).toMatch(/^\[trip-model-smoke\] flight ok ms=\d+$/);
    expect(h.lines[2]).toMatch(/^\[trip-model-smoke\] hotel ok ms=\d+$/);
    expect(h.lines[3]).toMatch(/^\[trip-model-smoke\] e-ticket-pdf ok ms=\d+$/);
    expect(h.lines[4]).toMatch(/^\[trip-model-smoke\] tour-pdf ok ms=\d+$/);
    expect(h.lines[5]).toMatch(/^\[trip-model-smoke\] guesthouse ok ms=\d+$/);
    expect(h.lines.at(-1)).toBe('[trip-model-smoke] status=ok passed=5 total=5');
  });

  it('the e-ticket goes through readPdfs: its read PDFs reach the extractor, the other emails get none', async () => {
    const h = harness();
    expect(await h.run()).toBe(0);
    expect(h.given['e-ticket-pdf'].pdfs).toHaveLength(1);
    expect(h.given['e-ticket-pdf'].text).toBe('Your e-ticket is attached.');
    expect(h.given['tour-pdf'].pdfs).toHaveLength(1);
    expect(h.given.flight.pdfs).toBeUndefined();
    expect(h.given.guesthouse.pdfs).toBeUndefined();
  });

  it('a PDF that can\'t be read is a miss on pdf, and the model is not asked', async () => {
    const h = harness({ readPdfs: async () => ({ results: [], failed: { broken: 1 }, pages: 0, chars: 0 }) });
    expect(await h.run()).toBe(1);
    expect(h.seen).toEqual(['flight', 'hotel', 'guesthouse']);
    expect(h.lines[3]).toMatch(/^\[trip-model-smoke\] e-ticket-pdf miss ms=\d+ missing=pdf$/);
    expect(h.lines[4]).toMatch(/^\[trip-model-smoke\] tour-pdf miss ms=\d+ missing=pdf$/);
  });

  it('a miss → its field names, the other emails still run, exit 1', async () => {
    const h = harness({ answers: { ...GOOD, flight: { ...GOOD.flight, bookings: [{ ...GOOD.flight.bookings[0], booking: { ...GOOD.flight.bookings[0].booking, reference: 'X9' } }] } } });
    expect(await h.run()).toBe(1);
    expect(h.seen).toEqual(['flight', 'hotel', 'e-ticket-pdf', 'tour-pdf', 'guesthouse']);
    expect(h.lines[1]).toMatch(/^\[trip-model-smoke\] flight miss ms=\d+ missing=reference$/);
    expect(h.lines.at(-1)).toBe('[trip-model-smoke] status=miss passed=4 total=5');
    expect(h.lines.join('\n')).not.toMatch(/X9|QZ7K4M/i);
  });

  it('an extractor that throws or runs past the timeout is a miss, not a crash', async () => {
    const h = harness({ timeoutMs: 20, slackMs: 0, answers: { ...GOOD, flight: () => { throw new Error('boom QZ7K4M'); }, hotel: () => new Promise(() => {}) } });
    expect(await h.run()).toBe(1);
    expect(h.lines[1]).toMatch(/flight miss ms=\d+ missing=error$/);
    expect(h.lines[2]).toMatch(/hotel miss ms=\d+ missing=timeout$/);
    expect(h.lines.join('\n')).not.toMatch(/boom|QZ7K4M/);
  });

  it('Ollama unreachable or the model not there → exit 2 and no email is tried', async () => {
    for (const reason of ['unreachable', 'model-missing']) {
      const h = harness({ probe: async () => ({ ok: false, reason }) });
      expect(await h.run()).toBe(2);
      expect(h.seen).toEqual([]);
      expect(h.lines.at(-1)).toBe(`[trip-model-smoke] status=unavailable reason=${reason}`);
    }
  });
});

describe('trip-model-smoke: each email\'s time limit follows its calls and the model timeout (#776)', () => {
  it('is calls × the model timeout + 45 s (30 s slack and the 15 s PDF read, #760)', () => {
    expect(smokeTimeoutMs(4, {})).toBe(285_000);
    expect(smokeTimeoutMs(7, { TRIPS_OLLAMA_THINK: 'off', TRIPS_OLLAMA_TIMEOUT_MS: '60000' })).toBe(465_000);
  });

  it('scales with a longer timeout for thinking', () => {
    expect(smokeTimeoutMs(4, { TRIPS_OLLAMA_THINK: 'on', TRIPS_OLLAMA_TIMEOUT_MS: '300000' })).toBe(1_245_000);
  });

  it('an out-of-range timeout falls back to 60 s', () => {
    expect(smokeTimeoutMs(2, { TRIPS_OLLAMA_TIMEOUT_MS: '5' })).toBe(165_000);
  });

  it('the first line says the model, think and the model timeout', async () => {
    const lines = [];
    await runSmoke({ extract: async () => ({}), readPdfs: READ_OK, probe: async () => ({ ok: true }), log: (l) => lines.push(l), timeoutMs: 330_000, model: 'm', think: true });
    expect(lines[0]).toBe('[trip-model-smoke] model=m think=on timeout_ms=330000');
  });

  it('each email gets its own calls × timeout + slack: the 7-call tour outlasts a 4-call email', async () => {
    const lines = [];
    // each reading takes 825 ms: 4 × 150 ms is too little, 7 × 150 ms enough
    // (225 ms of margin either side, so CI load can't flip it)
    const slow = (name) => new Promise((resolve) => { setTimeout(() => resolve(GOOD[name]), 825); });
    const code = await runSmoke({
      extract: (email) => slow(CASES.find((c) => c.email.subject === email.subject).name),
      readPdfs: READ_OK, probe: async () => ({ ok: true }), log: (l) => lines.push(l), timeoutMs: 150, slackMs: 0, model: 'm',
    });
    expect(code).toBe(1);
    expect(lines.filter((l) => / ok /.test(l)).map((l) => l.split(' ')[1])).toEqual(['tour-pdf']);
    expect(lines.filter((l) => /missing=timeout$/.test(l))).toHaveLength(4);
  }, 15_000);
});

describe('trip-model-smoke: a model that can\'t think (round 6 fallback)', () => {
  it('still reports ok, with the same note', async () => {
    const lines = [];
    const code = await runSmoke({
      extract: async (email) => GOOD[CASES.find((c) => c.email.subject === email.subject).name],
      readPdfs: READ_OK,
      probe: async () => ({ ok: true }), log: (l) => lines.push(l), timeoutMs: 1000, model: 'plain-model', think: true,
      cannotThink: () => true,
    });
    expect(code).toBe(0);
    expect(lines).toContain("[trip-model-smoke] note — model can't think, retried without — model=plain-model");
    expect(lines.at(-1)).toBe('[trip-model-smoke] status=ok passed=5 total=5');
  });

  it('no note when the model thought, or think is off', async () => {
    const lines = [];
    await runSmoke({ extract: async () => GOOD.flight, readPdfs: READ_OK, probe: async () => ({ ok: true }), log: (l) => lines.push(l), timeoutMs: 1000, model: 'm', think: true, cannotThink: () => false });
    expect(lines.join('\n')).not.toMatch(/can't think/);
  });
});

describe('trip-model-smoke: the Settings page\'s model settings (#772)', () => {
  const SAVED = { trips_ollama_model: 'saved-model:7b', trips_ollama_think: 'on', trips_ollama_timeout_ms: '300000', trips_ollama_ctx: '16384' };
  const dbWith = (saved) => ({ query: async () => ({ rows: Object.entries(saved).map(([key, value]) => ({ key, value })) }) });
  const ENV = { TRIPS_OLLAMA_MODEL: 'env-model', TRIPS_OLLAMA_TIMEOUT_MS: '60000', OLLAMA_HOST: 'http://ollama.test:1' };

  it('--timeout-ms prints the model timeout in force and where it came from, and runs nothing', async () => {
    const lines = [];
    const extract = async () => { throw new Error('not run'); };
    expect(await smokeMain({ argv: ['--timeout-ms'], env: ENV, db: dbWith(SAVED), log: (l) => lines.push(l), extract })).toBe(0);
    expect(lines).toEqual(['timeout_ms=300000 settings=saved']);
    const e = [];
    expect(await smokeMain({ argv: ['--timeout-ms'], env: ENV, db: dbWith({}), log: (l) => e.push(l), extract })).toBe(0);
    expect(e).toEqual(['timeout_ms=60000 settings=env']);
  });

  it('a run reads with the saved settings: the model, think and timeout on the first line, the env reaching the reader and the probe', async () => {
    const lines = [];
    const envs = [];
    let probed;
    const code = await smokeMain({
      argv: [], env: ENV, db: dbWith(SAVED), log: (l) => lines.push(l), readPdfs: READ_OK,
      extract: async (email, { env }) => { envs.push(env); return GOOD[CASES.find((c) => c.email.subject === email.subject).name]; },
      probe: async (env) => { probed = env; return { ok: true }; },
    });
    expect(code).toBe(0);
    expect(lines[0]).toBe('[trip-model-smoke] model=saved-model:7b think=on timeout_ms=300000 settings=saved');
    expect(envs).toHaveLength(5);
    for (const env of envs) expect(env).toMatchObject({ TRIPS_OLLAMA_MODEL: 'saved-model:7b', TRIPS_OLLAMA_CTX: '16384', TRIPS_OLLAMA_TIMEOUT_MS: '300000' });
    expect(probed).toMatchObject({ TRIPS_OLLAMA_MODEL: 'saved-model:7b', OLLAMA_HOST: 'http://ollama.test:1' });
  });

  it('a database that can\'t be read: the .env values (settings=env), still runs', async () => {
    const lines = [];
    const db = { query: async () => { throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' }); } };
    expect(await smokeMain({ argv: ['--timeout-ms'], env: ENV, db, log: (l) => lines.push(l) })).toBe(0);
    expect(lines).toEqual(['timeout_ms=60000 settings=env']);
  });
});
