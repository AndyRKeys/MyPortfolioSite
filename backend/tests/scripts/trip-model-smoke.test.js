/**
 * backend/scripts/tests/trip-model-smoke.js (#731): the pass/miss logic, with
 * an injected extractor and probe in place of Ollama. The real model is the
 * point of the script itself (run on the dev deploy, warning only); here only
 * how it judges an answer, what it prints and its exit code.
 */
import { describe, it, expect } from 'vitest';
import { CASES, missingFields, runSmoke, smokeTimeoutMs } from '../../scripts/tests/trip-model-smoke.js';

const flightCase = CASES.find((c) => c.name === 'flight');
const hotelCase = CASES.find((c) => c.name === 'hotel');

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
};

function harness({ answers = GOOD, probe = async () => ({ ok: true }), timeoutMs } = {}) {
  const lines = [];
  const seen = [];
  const extract = async (email) => {
    const c = CASES.find((x) => x.email === email);
    seen.push(c.name);
    const a = answers[c.name];
    return typeof a === 'function' ? a() : a;
  };
  return { lines, seen, run: () => runSmoke({ extract, probe, log: (l) => lines.push(l), timeoutMs, model: 'test-model' }) };
}

describe('trip-model-smoke: judging an answer', () => {
  it('two made-up emails: a flight with codes, terminal and seat, and a hotel with dates only', () => {
    expect(CASES.map((c) => c.name)).toEqual(['flight', 'hotel']);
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
    expect(h.lines.at(-1)).toBe('[trip-model-smoke] status=ok passed=2 total=2');
  });

  it('a miss → its field names, the other email still runs, exit 1', async () => {
    const h = harness({ answers: { ...GOOD, flight: { ...GOOD.flight, bookings: [{ ...GOOD.flight.bookings[0], booking: { ...GOOD.flight.bookings[0].booking, reference: 'X9' } }] } } });
    expect(await h.run()).toBe(1);
    expect(h.seen).toEqual(['flight', 'hotel']);
    expect(h.lines[1]).toMatch(/^\[trip-model-smoke\] flight miss ms=\d+ missing=reference$/);
    expect(h.lines.at(-1)).toBe('[trip-model-smoke] status=miss passed=1 total=2');
    expect(h.lines.join('\n')).not.toMatch(/X9|QZ7K4M/i);
  });

  it('an extractor that throws or runs past the timeout is a miss, not a crash', async () => {
    const h = harness({ timeoutMs: 20, answers: { flight: () => { throw new Error('boom QZ7K4M'); }, hotel: () => new Promise(() => {}) } });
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
  it('is twice the model timeout (a second question for time-only legs, #768) plus 30 s: 150 s by default', () => {
    expect(smokeTimeoutMs({})).toBe(150_000);
    expect(smokeTimeoutMs({ TRIPS_OLLAMA_THINK: 'off', TRIPS_OLLAMA_TIMEOUT_MS: '60000' })).toBe(150_000);
  });

  it('scales with a longer timeout for thinking', () => {
    expect(smokeTimeoutMs({ TRIPS_OLLAMA_THINK: 'on', TRIPS_OLLAMA_TIMEOUT_MS: '300000' })).toBe(630_000);
  });

  it('the first line says the model, think and the per-email limit', async () => {
    const lines = [];
    await runSmoke({ extract: async () => ({}), probe: async () => ({ ok: true }), log: (l) => lines.push(l), timeoutMs: 330_000, model: 'm', think: true });
    expect(lines[0]).toBe('[trip-model-smoke] model=m think=on limit_ms=330000');
  });

  it('an out-of-range timeout falls back to 60 s, so 150 s', () => {
    expect(smokeTimeoutMs({ TRIPS_OLLAMA_TIMEOUT_MS: '5' })).toBe(150_000);
  });
});

describe('trip-model-smoke: a model that can\'t think (round 6 fallback)', () => {
  it('still reports ok, with the same note', async () => {
    const lines = [];
    const code = await runSmoke({
      extract: async (email) => (email === CASES[0].email ? GOOD.flight : GOOD.hotel),
      probe: async () => ({ ok: true }), log: (l) => lines.push(l), timeoutMs: 1000, model: 'plain-model', think: true,
      cannotThink: () => true,
    });
    expect(code).toBe(0);
    expect(lines).toContain("[trip-model-smoke] note — model can't think, retried without — model=plain-model");
    expect(lines.at(-1)).toBe('[trip-model-smoke] status=ok passed=2 total=2');
  });

  it('no note when the model thought, or think is off', async () => {
    const lines = [];
    await runSmoke({ extract: async () => GOOD.flight, probe: async () => ({ ok: true }), log: (l) => lines.push(l), timeoutMs: 1000, model: 'm', think: true, cannotThink: () => false });
    expect(lines.join('\n')).not.toMatch(/can't think/);
  });
});
