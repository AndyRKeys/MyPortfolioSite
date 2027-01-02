/**
 * backend/scripts/trip-mail-view.js (#731, PR #764 round 6): the dev-only,
 * print-only viewer for one forwarded trip email. Graph, the database, the
 * extractor and the model are injected: no real call. Everything printed is
 * redacted (utils/redactText.js); nothing goes to the logger. Made-up data.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { runView, parseArgs, CUT_LINE } from '../../scripts/trip-mail-view.js';
import { logger } from '../../utils/logger.js';
import { emailBudget, extractBookings } from '../../utils/tripMailExtract.js';
import { FLIGHTS_QUESTION } from '../../utils/tripMailPassFlights.js';
import { ITEMS_QUESTION } from '../../utils/tripMailPassItems.js';
import { DAY_CTX, buildDayPrompt } from '../../utils/tripMailTour.js';
import { legDatesQuestion } from '../../utils/tripMailLegDates.js';

// the single question's first words (its instructions aren't exported)
const INSTRUCTIONS_FIRST_LINE = 'You extract the travel bookings from a confirmation email.';

const LOG_ID = '11111111-2222-4333-8444-555555555555';
const MESSAGE_ID = '<sample-1@mail.example.test>';
const HTML = [
  '<p>Dear Sam Sample, booking ZQ7KXP.</p>',
  '<p>Flight EY 12 from London Heathrow (LHR) to Abu Dhabi (AUH), departs 30 Jan 2027 18:40.</p>',
  '<p>Questions: help@example-air.test or +971-2-123-4567. Card 4111 1111 1111 1111.</p>',
  '<p><a href="https://x.test/m?t=1">Manage</a> https://book.example-air.test/manage?pnr=ZQ7KXP&sig=abc</p>',
].join('');
const MESSAGE = {
  internetMessageId: MESSAGE_ID, receivedDateTime: '2027-01-02T09:00:00Z', from: 'sam.sample@example.org',
  subject: 'Fwd: Your trip, ask sam.sample@example.org', html: HTML, text: null, headers: [], webLink: null,
};
const REPLY = JSON.stringify({ type: 'flight', title: 'Flight EY 12', reference: 'ZQ7KXP', notes: 'call +44 20 7946 0000', details: { departure_airport: 'LHR', arrival_airport: 'AUH' } });
const BOOKING = {
  type: 'flight', title: 'Flight EY 12', reference: 'ZQ7KXP', notes: 'email help@example-air.test',
  segments: [{ kind: 'flight', start_date: '2027-01-30', start_time: '18:40', start_tz: 'Europe/London' }],
};
const FLAGS = { booking: [], segments: [[{ field: 'start_tz', reason: 'zone-fallback' }]] };

function harness({
  env = { DEPLOY_ENV: 'dev' }, row = { message_id: MESSAGE_ID, outcome: 'imported' }, message = MESSAGE, ask, extract,
  attachments = { pdfs: [], skipped: {} }, read = { results: [], failed: {}, pages: 0, chars: 0 }, savedSettings = {},
} = {}) {
  const lines = [];
  const errors = [];
  // the Settings page's trips model settings (#772), else the log row
  const db = { query: vi.fn(async (sql) => (/FROM app_settings/.test(sql)
    ? { rows: Object.entries(savedSettings).map(([key, value]) => ({ key, value })) }
    : { rows: row ? [row] : [] })) };
  const fetchMessage = vi.fn(async () => message);
  const askFn = ask ?? vi.fn(async () => ({ response: REPLY, thinking: 'Sample reasoning: the guest sam@example.org flies EY 12' }));
  const extractFn = extract ?? vi.fn(async (email, { ollama }) => {
    await ollama('PROMPT');
    return { method: 'model', bookings: [{ booking: BOOKING, flags: FLAGS }], marker: '[trips/mail] extract — method=model type=flight codes=email,email' };
  });
  const fetchPdfs = vi.fn(async () => attachments);
  const readPdfsImpl = vi.fn(async () => read);
  const run = (argv) => runView({
    argv, env, db, fetchMessage, fetchPdfs, readPdfsImpl, extract: extractFn, ask: askFn,
    print: (l) => lines.push(l), printError: (l) => errors.push(l),
  });
  return { lines, errors, db, fetchMessage, fetchPdfs, readPdfsImpl, ask: askFn, extract: extractFn, run, out: () => lines.join('\n') };
}

let spies;
beforeEach(() => { spies = ['debug', 'info', 'warn', 'error', 'fatal', 'trace'].map((l) => vi.spyOn(logger, l)); });
afterEach(() => { vi.restoreAllMocks(); });
const loggerCalls = () => spies.reduce((n, s) => n + s.mock.calls.length, 0);

describe('parseArgs', () => {
  it('takes a log id and an optional --extract', () => {
    expect(parseArgs([LOG_ID])).toEqual({ id: LOG_ID, extract: false, pdf: false });
    expect(parseArgs([LOG_ID, '--extract'])).toEqual({ id: LOG_ID, extract: true, pdf: false });
    expect(parseArgs(['--extract', LOG_ID])).toEqual({ id: LOG_ID, extract: true, pdf: false });
  });
  it('takes --pdf and --extract in any combination (#760)', () => {
    expect(parseArgs([LOG_ID, '--pdf'])).toEqual({ id: LOG_ID, extract: false, pdf: true });
    expect(parseArgs([LOG_ID, '--pdf', '--extract'])).toEqual({ id: LOG_ID, extract: true, pdf: true });
    expect(parseArgs(['--extract', '--pdf', LOG_ID])).toEqual({ id: LOG_ID, extract: true, pdf: true });
    expect(parseArgs([LOG_ID, '--pdfs']).error).toMatch(/\[--extract\] \[--pdf\]/);
  });
  it('refuses a missing or malformed id, or an unknown flag', () => {
    expect(parseArgs([]).error).toMatch(/usage/i);
    expect(parseArgs(['not-a-uuid']).error).toMatch(/usage/i);
    expect(parseArgs([LOG_ID, '--write']).error).toMatch(/usage/i);
  });
});

describe('the dev-only guard', () => {
  it.each([[{ DEPLOY_ENV: 'prod' }], [{}], [{ DEPLOY_ENV: 'local' }]])('refuses outside dev (%o): exit 2, one line, nothing read', async (env) => {
    const h = harness({ env });
    expect(await h.run([LOG_ID])).toBe(2);
    expect(h.errors).toHaveLength(1);
    expect(h.errors[0]).toMatch(/refused.*DEPLOY_ENV=dev/);
    expect(h.lines).toEqual([]);
    expect(h.db.query).not.toHaveBeenCalled();
    expect(h.fetchMessage).not.toHaveBeenCalled();
  });

  it.each([
    [{ DEPLOY_ENV: 'dev', DB_NAME: 'portfolio_prod' }],
    [{ DEPLOY_ENV: 'dev', NODE_ENV: 'production' }],
  ])('refuses a prod database or NODE_ENV=production even with DEPLOY_ENV=dev (%o)', async (env) => {
    const h = harness({ env });
    expect(await h.run([LOG_ID])).toBe(2);
    expect(h.errors).toHaveLength(1);
    expect(h.errors[0]).toMatch(/refused/);
    expect(h.db.query).not.toHaveBeenCalled();
    expect(h.fetchMessage).not.toHaveBeenCalled();
  });

  it('refuses when the process itself has DB_NAME=portfolio_prod or NODE_ENV=production', async () => {
    for (const [key, value] of [['DB_NAME', 'portfolio_prod'], ['NODE_ENV', 'production']]) {
      const before = process.env[key];
      process.env[key] = value;
      try {
        const h = harness();
        expect(await h.run([LOG_ID])).toBe(2);
        expect(h.fetchMessage).not.toHaveBeenCalled();
      } finally {
        if (before === undefined) delete process.env[key]; else process.env[key] = before;
      }
    }
  });

  it('refuses when the process itself is prod, whatever env says', async () => {
    const before = process.env.DEPLOY_ENV;
    process.env.DEPLOY_ENV = 'prod';
    try {
      const h = harness();
      expect(await h.run([LOG_ID])).toBe(2);
      expect(h.fetchMessage).not.toHaveBeenCalled();
    } finally {
      process.env.DEPLOY_ENV = before;
    }
  });
});

describe('viewing one email', () => {
  it('looks up the row, fetches that one message and prints it redacted, with the model cut line', async () => {
    const h = harness();
    expect(await h.run([LOG_ID])).toBe(0);
    expect(h.db.query).toHaveBeenCalledWith(expect.stringMatching(/FROM trip_mail_log WHERE id = \$1/), [LOG_ID]);
    expect(h.fetchMessage).toHaveBeenCalledWith(MESSAGE_ID);
    const out = h.out();
    expect(out).toContain('Subject: Fwd: Your trip, ask [email]');
    expect(out).toContain('Received: 2027-01-02T09:00:00Z');
    expect(out).toContain('From: [email]');
    expect(out).not.toMatch(/\*\*\*@|example\.org/);   // header addresses redacted like the body, not masked
    expect(out).toContain('Dear Sam Sample, booking ZQ7KXP.');
    expect(out).toContain('London Heathrow (LHR)');
    expect(out).toContain(CUT_LINE);
    expect(CUT_LINE).toBe('--- model reads up to here ---');
    for (const gone of ['help@example-air.test', '123-4567', '4111', 'sig=abc', 'sam.sample@example.org']) expect(out).not.toContain(gone);
    expect(out).toContain('https://book.example-air.test/manage?[…]');
    expect(h.extract).not.toHaveBeenCalled();
    expect(h.ask).not.toHaveBeenCalled();
    expect(loggerCalls()).toBe(0);
  });

  it('shows where the budget cut falls in a long email, and the text past it', async () => {
    const budget = emailBudget();
    const text = `${'a'.repeat(budget)}PAST-THE-CUT`;
    const h = harness({ message: { ...MESSAGE, html: null, text } });
    await h.run([LOG_ID]);
    const out = h.out();
    const cut = out.indexOf(CUT_LINE);
    expect(cut).toBeGreaterThan(-1);
    expect(out.indexOf('a'.repeat(budget))).toBeLessThan(cut);
    expect(out.indexOf('PAST-THE-CUT')).toBeGreaterThan(cut);
  });

  it('an unknown log row: exit 1, no Graph call', async () => {
    const h = harness({ row: null });
    expect(await h.run([LOG_ID])).toBe(1);
    expect(h.fetchMessage).not.toHaveBeenCalled();
    expect(h.errors.join('\n')).toMatch(/no trip_mail_log row/);
  });

  it('a Graph failure: exit 1 with its code only', async () => {
    const h = harness();
    h.fetchMessage.mockRejectedValue(Object.assign(new Error('message-not-found'), { code: 'message-not-found' }));
    expect(await h.run([LOG_ID])).toBe(1);
    expect(h.errors.join('\n')).toMatch(/code=message-not-found/);
  });
});

describe('--extract', () => {
  it('runs the extractor and prints the reasoning, raw reply, airport candidates, booking, flags and marker, all redacted', async () => {
    const h = harness();
    expect(await h.run([LOG_ID, '--extract'])).toBe(0);
    expect(h.extract).toHaveBeenCalledTimes(1);
    const [email] = h.extract.mock.calls[0];
    expect(email).toEqual({ subject: MESSAGE.subject, html: HTML, text: null, receivedAt: MESSAGE.receivedDateTime });
    const out = h.out();
    expect(out).toContain('Sample reasoning: the guest [email] flies EY 12');
    expect(out).toContain('"reference":"ZQ7KXP"');
    expect(out).toContain('[phone]');
    expect(out).not.toContain('7946');
    expect(out).toMatch(/"start": "LHR"[\s\S]*"end": "AUH"/);
    expect(out).toContain('"reference": "ZQ7KXP"');
    expect(out).not.toContain('help@example-air.test');
    expect(out).toContain('== Bookings (method=model, 1)');
    expect(out).toContain('"start_date": "2027-01-30"');
    expect(out).toContain('zone-fallback');
    expect(out).toContain('[trips/mail] extract — method=model type=flight codes=email,email');
    expect(loggerCalls()).toBe(0);
  });

  it('with the real extractBookings: the prompt it sends holds the same cut text, and the marker matches its log line', async () => {
    const reply = JSON.stringify({ type: 'flight', title: 'Flight EY 12', reference: 'ZQ7KXP', start_local: '2027-01-30T18:40', details: { departure_airport: 'LHR', arrival_airport: 'AUH' } });
    const ask = vi.fn(async () => ({ response: reply, thinking: null }));
    const h = harness({ ask, extract: extractBookings });
    expect(await h.run([LOG_ID, '--extract'])).toBe(0);
    expect(ask.mock.calls[0][0]).toContain('Dear Sam Sample, booking ZQ7KXP.');
    const out = h.out();
    expect(out).toContain('"departure_airport": "LHR"');
    expect(out).toContain('"start_time": "18:40"');
    expect(out).toMatch(/== Log marker\n\[trips\/mail\] extract — method=model type=flight/);
    expect(out).not.toContain('== Model reasoning');
    // extractBookings' own marker line is the only thing logged: no email text
    const logged = spies.flatMap((sp) => sp.mock.calls).flat().map(String).join('\n');
    expect(logged).not.toMatch(/Sam Sample|ZQ7KXP|example-air|Heathrow/);
  });

  it('a time-only reply: both model answers are printed, the second labelled (#768)', async () => {
    const first = JSON.stringify({ type: 'flight', title: 'Flight EY 12', start_local: '18:40', details: { flight_number: 'EY 12', departure_airport: 'LHR', arrival_airport: 'AUH' } });
    const second = JSON.stringify({ legs: [{ leg: 1, start_date: '2027-01-30' }] });
    const ask = vi.fn(async (prompt) => ({ response: prompt.startsWith('You find the dates') ? second : first, thinking: null }));
    const h = harness({ ask, extract: extractBookings });
    expect(await h.run([LOG_ID, '--extract'])).toBe(0);
    expect(ask).toHaveBeenCalledTimes(2);
    const out = h.out();
    expect(out).toMatch(/== Model raw reply \(single question\)\n\{"type":"flight"[\s\S]*== Model raw reply \(leg dates question\)\n\{"legs"/);
    expect(out).toMatch(/dates_asked=1 dates_filled=1 dates_refused=0/);
  });

  it('when markup was read the model was not asked: says so', async () => {
    const h = harness({ extract: vi.fn(async () => ({ method: 'schema', bookings: [{ booking: BOOKING, flags: { booking: [], segments: [[]] } }], marker: 'm' })) });
    await h.run([LOG_ID, '--extract']);
    expect(h.out()).toMatch(/not asked/);
  });

  it('a model error is printed by kind only, never its message', async () => {
    const ask = vi.fn(async () => { throw new Error('Ollama said sam@example.org'); });
    const extract = vi.fn(async (email, { ollama }) => {
      await ollama('P').catch(() => {});
      return { method: 'none', bookings: [{ booking: BOOKING, flags: { booking: [], segments: [[]] } }], marker: 'm' };
    });
    const h = harness({ ask, extract });
    expect(await h.run([LOG_ID, '--extract'])).toBe(0);
    expect(h.out()).toMatch(/model error: Error/);
    expect(h.out()).not.toContain('sam@example.org');
  });
});

// ── --extract with the passes (#776): each reply labelled by its question,
// the day questions sent at their own window, a model error shown in its place
describe('--extract with the focused passes (#776)', () => {
  const reply = (response) => ({ response, thinking: null });
  const passesExtract = vi.fn(async (email, { ollama }) => {
    await ollama(`${INSTRUCTIONS_FIRST_LINE}\n\nemail`).catch(() => {});
    await ollama(`${FLIGHTS_QUESTION}\n\nemail`);
    await ollama(legDatesQuestion([{ line: 'Leg 1: ZZ 104 ZZA to ZZB, departs 10:00' }]));
    await ollama(`${ITEMS_QUESTION}\n\nemail`);
    await ollama(buildDayPrompt({ heading: 'Day 1', text: 'Day 1 Sampleton' }), { ctx: DAY_CTX });
    await ollama(buildDayPrompt({ heading: 'Day 2', text: 'Day 2 Exampleville' }), { ctx: DAY_CTX });
    return { method: 'passes', bookings: [{ booking: BOOKING, flags: FLAGS }], marker: 'm passes=tour,flights,items' };
  });

  it('sends each day question at the day window (4096) and everything else at TRIPS_OLLAMA_CTX, as the mail check does', async () => {
    const ask = vi.fn(async (prompt) => reply(prompt.startsWith('You read one day') ? '{"town":"Sampleton"}' : '{}'));
    const h = harness({ ask, extract: passesExtract, env: { DEPLOY_ENV: 'dev', TRIPS_OLLAMA_CTX: '8192' } });
    expect(await h.run([LOG_ID, '--extract'])).toBe(0);
    const ctxOf = (call) => call[1].env.TRIPS_OLLAMA_CTX;
    const dayCalls = ask.mock.calls.filter(([p]) => p.startsWith('You read one day'));
    expect(dayCalls).toHaveLength(2);
    expect(dayCalls.map(ctxOf)).toEqual([String(DAY_CTX), String(DAY_CTX)]);
    expect(DAY_CTX).toBe(4096);
    const otherCalls = ask.mock.calls.filter(([p]) => !p.startsWith('You read one day'));
    expect(otherCalls.map(ctxOf)).toEqual(['8192', '8192', '8192', '8192']);
  });

  it('labels every reply by the question it answers, and shows a single-question error in its place while the passes carry on', async () => {
    const ask = vi.fn(async (prompt) => {
      if (prompt.startsWith(INSTRUCTIONS_FIRST_LINE)) throw new Error('Ollama said sam@example.org');
      if (prompt.startsWith('You list the flight legs')) return reply('{"legs":["flights reply"]}');
      if (prompt.startsWith('You find the dates')) return reply('{"legs":["leg dates reply"]}');
      if (prompt.startsWith('You list the hotel stays')) return reply('{"items":["items reply"]}');
      return reply(prompt.includes('Sampleton') ? '{"town":"day one reply"}' : '{"town":"day two reply"}');
    });
    const h = harness({ ask, extract: passesExtract });
    expect(await h.run([LOG_ID, '--extract'])).toBe(0);
    const out = h.out();
    expect(out).toMatch(new RegExp([
      '== Model raw reply \\(single question\\)\\n\\(no reply: model error: Error\\)',
      '== Model raw reply \\(flights pass\\)\\n\\{"legs":\\["flights reply"\\]\\}',
      '== Model raw reply \\(leg dates question\\)\\n\\{"legs":\\["leg dates reply"\\]\\}',
      '== Model raw reply \\(items pass\\)\\n\\{"items":\\["items reply"\\]\\}',
      '== Model raw reply \\(day 1\\)\\n\\{"town":"day one reply"\\}',
      '== Model raw reply \\(day 2\\)\\n\\{"town":"day two reply"\\}',
    ].join('\\n')));
    // the error is shown once, in its place, by kind only
    expect(out.match(/model error/g)).toHaveLength(1);
    expect(out).not.toContain('sam@example.org');
  });
});

// ── --pdf (#760): made-up PDF reads, injected (no Graph, no pdfjs)
const PDF_MESSAGE = { ...MESSAGE, graphId: 'graph-1', hasAttachments: true };
const line = (text, size = 1, heading = false) => ({ text, size, heading });
function pdfResult(pages, pageCount = pages.length) {
  const chars = pages.filter((p) => p.lines.length).map((p) => p.lines.map((l) => l.text).join('\n')).join('\n\n').length;
  return { ok: true, pages, pageCount, readPages: pages.length, chars, cut: 0 };
}
const ITINERARY = pdfResult([
  { number: 1, lines: [line('Day 1  Arrival in Sampleton', 1.6, true), line('Hotel Example  Check-in 15:00'), line('Guide: guide@example-tours.test')] },
  { number: 2, lines: [line('Day 2  Old Town walk', 1.6, true), line('Breakfast included')] },
], 5);
const pdfRead = (results, failed = {}) => ({
  results, failed, pages: results.reduce((n, r) => n + r.readPages, 0), chars: results.reduce((n, r) => n + r.chars, 0),
});

describe('--pdf', () => {
  it('marks a PDF read by OCR as scanned in its header', async () => {
    const scan = { ...pdfResult([{ number: 1, lines: [line('Day 1  Arrival in Sampleton', 1.6, true), line('Walking tour included')] }], 3), ocr: true, ocrPages: 1 };
    const h = harness({
      message: PDF_MESSAGE,
      attachments: { pdfs: [{ bytes: new Uint8Array([1]), index: 0 }], skipped: {} },
      read: { ...pdfRead([scan]), ocrPages: 1 },
    });
    expect(await h.run([LOG_ID, '--pdf'])).toBe(0);
    expect(h.out()).toContain(`=== Attachment 1 (PDF, 1 of 3 pages read, ${scan.chars} chars) (scanned, OCR) ===`);
    expect(loggerCalls()).toBe(0);
  });

  it('prints pages, headings and the cut line, redacted', async () => {
    const h = harness({
      message: PDF_MESSAGE,
      attachments: { pdfs: [{ bytes: new Uint8Array([1]), index: 0 }], skipped: {} },
      read: pdfRead([ITINERARY]),
    });
    expect(await h.run([LOG_ID, '--pdf'])).toBe(0);
    expect(h.fetchPdfs).toHaveBeenCalledWith(PDF_MESSAGE);
    expect(h.readPdfsImpl).toHaveBeenCalledWith([{ bytes: new Uint8Array([1]), index: 0 }]);
    const out = h.out();
    expect(out).toContain(`=== Attachment 1 (PDF, 2 of 5 pages read, ${ITINERARY.chars} chars) ===`);
    expect(out).not.toContain('(scanned, OCR)');
    expect(out).toMatch(/--- page 1 ---\n# Day 1  Arrival in Sampleton \[1\.6×\] \[kept\]\nHotel Example  Check-in 15:00\nGuide: \[email\]\n--- page 2 ---\n# Day 2  Old Town walk \[1\.6×\] \[kept\]/);
    expect(out).not.toContain('guide@example-tours.test');
    expect(out).toMatch(/Model text: body=\d+ pdf=\d+ cut=0 budget=\d+/);
    // everything fits: the cut line after the last attachment
    expect(out.indexOf(CUT_LINE)).toBeGreaterThan(out.indexOf('Breakfast included'));
    expect(loggerCalls()).toBe(0);
  });

  it('shows where the model stops inside a PDF that does not fit', async () => {
    const budget = emailBudget();
    const long = 'x'.repeat(budget);
    const big = pdfResult([
      // not Day N headings: a tour's days would all be kept, and this PDF is meant to go whole
      { number: 1, lines: [line('Part one  Start', 1.6, true), line(long)] },
      { number: 2, lines: [line('Part two  PAST-THE-CUT', 1.6, true)] },
    ]);
    const h = harness({
      message: { ...PDF_MESSAGE, html: null, text: 'Your e-ticket is attached.' },
      attachments: { pdfs: [{ bytes: new Uint8Array([1]), index: 0 }], skipped: {} },
      read: pdfRead([big]),
    });
    await h.run([LOG_ID, '--pdf']);
    const out = h.out();
    const cut = out.indexOf(CUT_LINE);
    expect(cut).toBeGreaterThan(out.indexOf('# Part one  Start'));
    expect(out.indexOf('PAST-THE-CUT')).toBeGreaterThan(cut);
    expect(out.indexOf('Your e-ticket is attached.')).toBeLessThan(cut);
    expect(out.match(/--- model reads up to here ---/g)).toHaveLength(1);
    expect(out).toMatch(/Model text: body=26 pdf=\d+ cut=[1-9]\d* budget=\d+/);
  });

  // an e-ticket like the owner's: notices, one flight, two pages of rules (made up)
  const TICKET = pdfResult([
    { number: 1, lines: [line('Important information', 1.6, true), line('Please read these notices before you travel with us.')] },
    { number: 2, lines: [
      line('Sampleton ✈ Exampleville', 1.8, true), line('10:15  11:30', 1.5, true), line('ZZ 104  Airbus A320  Economy'),
      line('Wed, 13 Jan 2027  1h 15m  Wed, 13 Jan 2027'), line('Booking status: Confirmed'),
    ] },
    { number: 3, lines: [line('Baggage rules', 1.6, true), line('Cabin bags must fit the sizer at the gate.')] },
    { number: 4, lines: [line('Payment and changes', 1.6, true), line('Card payment was taken in full.')] },
  ]);

  it('marks the travel blocks the model is given and prints focus=K/N', async () => {
    const h = harness({
      message: { ...PDF_MESSAGE, html: null, text: 'Your e-ticket is attached.' },
      attachments: { pdfs: [{ bytes: new Uint8Array([1]), index: 0 }], skipped: {} },
      read: pdfRead([TICKET]),
    });
    expect(await h.run([LOG_ID, '--pdf'])).toBe(0);
    const out = h.out();
    expect(out).toContain('Focus: focus=1/4');
    const flight = TICKET.pages[1].lines.map((l) => l.text).join('\n');
    // the counts are the model's text: the body and the kept block
    expect(out).toContain(`Model text: body=26 pdf=${flight.length} cut=0 budget=`);
    // the whole PDF is still printed, the kept block marked after its first line only
    expect(out).toMatch(/# Sampleton ✈ Exampleville \[1\.8×\] \[kept\]\n# 10:15  11:30 \[1\.5×\]\nZZ 104/);
    expect(out.match(/ \[kept\]$/gm)).toHaveLength(1);
    expect(out).toContain('Please read these notices before you travel with us.');
    expect(out).toContain('Card payment was taken in full.');
    // it all fits: one cut line, after the last attachment
    expect(out.match(/--- model reads up to here ---/g)).toHaveLength(1);
    expect(out.indexOf(CUT_LINE)).toBeGreaterThan(out.indexOf('Card payment was taken in full.'));
  });

  it('a focused PDF cut by the budget says so in counts, never a cut line inside the whole PDF', async () => {
    const long = `Departs 10:15 ${'x'.repeat(emailBudget())}`;
    const big = pdfResult([
      { number: 1, lines: [line('Notices', 1.6, true), line('Please read these notices.')] },
      { number: 2, lines: [line('Sampleton ✈ Exampleville', 1.6, true), line(long)] },
    ]);
    const h = harness({
      message: { ...PDF_MESSAGE, html: null, text: 'Your e-ticket is attached.' },
      attachments: { pdfs: [{ bytes: new Uint8Array([1]), index: 0 }], skipped: {} },
      read: pdfRead([big]),
    });
    await h.run([LOG_ID, '--pdf']);
    const out = h.out();
    expect(out).toContain('Focus: focus=1/2');
    expect(out).not.toContain(CUT_LINE);
    expect(out).toMatch(/--- the model reads \d+ of the \d+ chars of the \[kept\] blocks ---/);
  });

  it('skipped and failed attachments print the reason only', async () => {
    const h = harness({
      message: PDF_MESSAGE,
      attachments: { pdfs: [{ bytes: new Uint8Array([1]), index: 2 }, { bytes: new Uint8Array([1]), index: 3 }], skipped: { 'not-pdf': 2, 'too-big': 1 } },
      read: pdfRead([], { encrypted: 1, 'ocr-missing': 1 }),
    });
    expect(await h.run([LOG_ID, '--pdf'])).toBe(0);
    const out = h.out();
    expect(out).toContain('Attachment skipped — reason=not-pdf count=2');
    expect(out).toContain('Attachment skipped — reason=too-big count=1');
    expect(out).toContain('Attachment skipped — reason=encrypted count=1');
    expect(out).toContain('Attachment skipped — reason=ocr-missing count=1');
    expect(out).toContain('PDFs: found=2 read=0 pages=0 chars=0');
    expect(out).not.toMatch(/\.pdf|name/i);
    expect(out).not.toContain('=== Attachment');
  });

  it('an attachment fetch failure prints its code only and the body still shows', async () => {
    const h = harness({ message: PDF_MESSAGE });
    h.fetchPdfs.mockRejectedValue(Object.assign(new Error('Graph said ticket.pdf for sam@example.org'), { code: 'ErrorAccessDenied' }));
    expect(await h.run([LOG_ID, '--pdf'])).toBe(0);
    const out = h.out();
    expect(out).toContain('Attachments not read — code=ErrorAccessDenied');
    expect(out).not.toMatch(/ticket\.pdf|sam@example/);
    expect(out).toContain('Dear Sam Sample, booking ZQ7KXP.');
    expect(h.readPdfsImpl).not.toHaveBeenCalled();
  });

  it('without --pdf no attachment is fetched or read', async () => {
    const h = harness({ message: PDF_MESSAGE });
    await h.run([LOG_ID, '--extract']);
    expect(h.fetchPdfs).not.toHaveBeenCalled();
    expect(h.readPdfsImpl).not.toHaveBeenCalled();
    expect(h.out()).not.toContain('Attachment');
  });

  it('--pdf --extract passes the PDFs to extract, and the header names ctx', async () => {
    const h = harness({
      message: PDF_MESSAGE,
      attachments: { pdfs: [{ bytes: new Uint8Array([1]), index: 0 }], skipped: {} },
      read: pdfRead([ITINERARY]),
    });
    expect(await h.run([LOG_ID, '--pdf', '--extract'])).toBe(0);
    const [email] = h.extract.mock.calls[0];
    expect(email.pdfs).toEqual([ITINERARY]);
    expect(h.out()).toMatch(/== Extract \(model=\S+ think=off timeout_ms=\d+ ctx=8192 settings=env\)/);
  });

  it('reads with the Settings page\'s saved model settings (#772), named in the header', async () => {
    const h = harness({ savedSettings: { trips_ollama_model: 'saved-model:7b', trips_ollama_think: 'on', trips_ollama_timeout_ms: '300000', trips_ollama_ctx: '16384' } });
    expect(await h.run([LOG_ID, '--extract'])).toBe(0);
    expect(h.out()).toContain('== Extract (model=saved-model:7b think=on timeout_ms=300000 ctx=16384 settings=saved)');
    expect(h.extract.mock.calls[0][1].env).toMatchObject({ TRIPS_OLLAMA_MODEL: 'saved-model:7b', TRIPS_OLLAMA_CTX: '16384' });
    expect(h.ask.mock.calls[0][1].env).toMatchObject({ TRIPS_OLLAMA_TIMEOUT_MS: '300000', TRIPS_OLLAMA_SETTINGS: 'saved' });
  });
});

describe('unexpected errors', () => {
  const SECRET = 'Error text quoting sam@example.org and ZQ7KXP';
  it.each([
    ['the database', (h) => h.db.query.mockRejectedValue(Object.assign(new Error(SECRET), { code: '57P01' }))],
    ['the extractor', (h) => { h.extract.mockRejectedValue(new TypeError(SECRET)); }],
    ['printing', (h) => { h.lines.push = () => { throw new RangeError(SECRET); }; }],
  ])('a throw from %s: exit 1, only its name and code, never the message or stack', async (_name, breakIt) => {
    const h = harness();
    breakIt(h);
    expect(await h.run([LOG_ID, '--extract'])).toBe(1);
    const said = h.errors.join('\n');
    expect(said).toMatch(/\[trip-mail-view\] failed — err=(Error|TypeError|RangeError)/);
    expect(said).not.toContain('sam@example.org');
    expect(said).not.toContain('ZQ7KXP');
    expect(said).not.toMatch(/\n\s+at /);
    expect(loggerCalls()).toBe(0);
  });

  it('names the code when there is one', async () => {
    const h = harness();
    h.db.query.mockRejectedValue(Object.assign(new Error(SECRET), { code: '57P01' }));
    await h.run([LOG_ID]);
    expect(h.errors.join('\n')).toBe('[trip-mail-view] failed — err=Error code=57P01');
  });
});

describe('print-only', () => {
  it('imports nothing that writes files or sends anything', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../../scripts/trip-mail-view.js', import.meta.url), 'utf8');
    expect(src).not.toMatch(/node:fs|'fs'|writeFile|appendFile|createWriteStream|utils\/logger\.js|utils\/push\.js|sendMail|sendToAllDevices/);
  });
});
