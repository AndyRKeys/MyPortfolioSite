/**
 * backend/scripts/tests/trip-model-smoke.js (#731): the pass/miss logic, with
 * an injected extractor and probe in place of Ollama. The real model is the
 * point of the script itself (run on the dev deploy, warning only); here only
 * how it judges an answer, what it prints and its exit code.
 */
import { describe, it, expect } from 'vitest';
import { CASES, missingFields, runSmoke, smokeTimeoutMs } from '../../scripts/tests/trip-model-smoke.js';
import { readPdfs } from '../../utils/tripMailPdf.js';
import { focusPdf } from '../../utils/tripMailPdfFocus.js';

const flightCase = CASES.find((c) => c.name === 'flight');
const hotelCase = CASES.find((c) => c.name === 'hotel');
const ticketCase = CASES.find((c) => c.name === 'e-ticket-pdf');

// extractBookings' shape (#768): the first booking's first segment is judged
const read = (booking, segment) => ({ method: 'model', bookings: [{ booking: { ...booking, segments: [segment] }, flags: { booking: [], segments: [[]] } }] });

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
};

// readPdfs' shape: one read PDF per case PDF, unless a case says otherwise
const READ_OK = async (pdfs) => ({ results: pdfs.map(() => ({ ok: true, pages: [], readPages: 3, chars: 900 })), failed: {}, pages: 3 * pdfs.length, chars: 900 * pdfs.length });

function harness({ answers = GOOD, probe = async () => ({ ok: true }), timeoutMs, readPdfs = READ_OK } = {}) {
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
  return { lines, seen, given, run: () => runSmoke({ extract, probe, readPdfs, log: (l) => lines.push(l), timeoutMs, model: 'test-model' }) };
}

describe('trip-model-smoke: judging an answer', () => {
  it('three made-up emails: a flight with codes, terminal and seat, a hotel with dates only, and an e-ticket PDF', () => {
    expect(CASES.map((c) => c.name)).toEqual(['flight', 'hotel', 'e-ticket-pdf']);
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
});

describe('trip-model-smoke: lines and exit code', () => {
  it('all pass → one ok line per email and exit 0', async () => {
    const h = harness();
    expect(await h.run()).toBe(0);
    expect(h.lines[0]).toMatch(/^\[trip-model-smoke\] model=test-model think=off limit_ms=\d+$/);
    expect(h.lines[1]).toMatch(/^\[trip-model-smoke\] flight ok ms=\d+$/);
    expect(h.lines[2]).toMatch(/^\[trip-model-smoke\] hotel ok ms=\d+$/);
    expect(h.lines[3]).toMatch(/^\[trip-model-smoke\] e-ticket-pdf ok ms=\d+$/);
    expect(h.lines.at(-1)).toBe('[trip-model-smoke] status=ok passed=3 total=3');
  });

  it('the e-ticket goes through readPdfs: its read PDFs reach the extractor, the other emails get none', async () => {
    const h = harness();
    expect(await h.run()).toBe(0);
    expect(h.given['e-ticket-pdf'].pdfs).toHaveLength(1);
    expect(h.given['e-ticket-pdf'].text).toBe('Your e-ticket is attached.');
    expect(h.given.flight.pdfs).toBeUndefined();
  });

  it('a PDF that can\'t be read is a miss on pdf, and the model is not asked', async () => {
    const h = harness({ readPdfs: async () => ({ results: [], failed: { broken: 1 }, pages: 0, chars: 0 }) });
    expect(await h.run()).toBe(1);
    expect(h.seen).toEqual(['flight', 'hotel']);
    expect(h.lines[3]).toMatch(/^\[trip-model-smoke\] e-ticket-pdf miss ms=\d+ missing=pdf$/);
  });

  it('a miss → its field names, the other email still runs, exit 1', async () => {
    const h = harness({ answers: { ...GOOD, flight: { ...GOOD.flight, bookings: [{ ...GOOD.flight.bookings[0], booking: { ...GOOD.flight.bookings[0].booking, reference: 'X9' } }] } } });
    expect(await h.run()).toBe(1);
    expect(h.seen).toEqual(['flight', 'hotel', 'e-ticket-pdf']);
    expect(h.lines[1]).toMatch(/^\[trip-model-smoke\] flight miss ms=\d+ missing=reference$/);
    expect(h.lines.at(-1)).toBe('[trip-model-smoke] status=miss passed=2 total=3');
    expect(h.lines.join('\n')).not.toMatch(/X9|QZ7K4M/i);
  });

  it('an extractor that throws or runs past the timeout is a miss, not a crash', async () => {
    const h = harness({ timeoutMs: 20, answers: { ...GOOD, flight: () => { throw new Error('boom QZ7K4M'); }, hotel: () => new Promise(() => {}) } });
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

describe('trip-model-smoke: the per-email time limit follows the model timeout (round 6)', () => {
  it('is twice the model timeout (a second question for time-only legs, #768) plus 45 s (30 s slack and the 15 s PDF read, #760): 165 s by default', () => {
    expect(smokeTimeoutMs({})).toBe(165_000);
    expect(smokeTimeoutMs({ TRIPS_OLLAMA_THINK: 'off', TRIPS_OLLAMA_TIMEOUT_MS: '60000' })).toBe(165_000);
  });

  it('scales with a longer timeout for thinking', () => {
    expect(smokeTimeoutMs({ TRIPS_OLLAMA_THINK: 'on', TRIPS_OLLAMA_TIMEOUT_MS: '300000' })).toBe(645_000);
  });

  it('the first line says the model, think and the per-email limit', async () => {
    const lines = [];
    await runSmoke({ extract: async () => ({}), readPdfs: READ_OK, probe: async () => ({ ok: true }), log: (l) => lines.push(l), timeoutMs: 330_000, model: 'm', think: true });
    expect(lines[0]).toBe('[trip-model-smoke] model=m think=on limit_ms=330000');
  });

  it('an out-of-range timeout falls back to 60 s, so 165 s', () => {
    expect(smokeTimeoutMs({ TRIPS_OLLAMA_TIMEOUT_MS: '5' })).toBe(165_000);
  });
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
    expect(lines.at(-1)).toBe('[trip-model-smoke] status=ok passed=3 total=3');
  });

  it('no note when the model thought, or think is off', async () => {
    const lines = [];
    await runSmoke({ extract: async () => GOOD.flight, readPdfs: READ_OK, probe: async () => ({ ok: true }), log: (l) => lines.push(l), timeoutMs: 1000, model: 'm', think: true, cannotThink: () => false });
    expect(lines.join('\n')).not.toMatch(/can't think/);
  });
});
