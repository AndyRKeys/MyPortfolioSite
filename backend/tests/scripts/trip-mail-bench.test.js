/**
 * backend/scripts/trip-mail-bench.js (#760): the dev-only benchmark that
 * re-reads the accepted bookings' emails and prints counts only. Graph, the
 * database, the PDF reader, the extractor and Ollama are all injected: no
 * real call. Made-up data; the test checks none of it reaches the output.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { runBench, parseArgs } from '../../scripts/trip-mail-bench.js';

const LOG_A = '11111111-2222-4333-8444-555555555555';
const LOG_B = '66666666-7777-4888-9999-aaaaaaaaaaaa';
const MSG_A = '<bench-a@mail.example.test>';
const MSG_B = '<bench-b@mail.example.test>';
// Values that must never be printed
const SECRETS = ['Fwd: Quillon holiday', 'Fwd: Brackwater ferry', 'QX7ZPL', 'FRY889', 'Quillonford', 'Brackwater Bay',
  '2027-08-14', '2027-09-02', '07:15', MSG_A, MSG_B, LOG_A, LOG_B, 'Sample Ferries', 'ZZ 404'];

// The key as the key query returns it: one row per accepted booking
const KEY_ROWS = [
  { log_id: LOG_A, message_id: MSG_A, id: 'b1', type: 'flight', reference: 'QX7ZPL', provider: 'Sample Air' },
  { log_id: LOG_B, message_id: MSG_B, id: 'b2', type: 'transport', reference: 'FRY889', provider: 'Sample Ferries' },
];
const SEGMENTS = {
  b1: [{ booking_id: 'b1', kind: 'flight', start_date: '2027-08-14', start_time: '07:15', start_tz: 'Europe/London', end_date: '2027-08-14', end_time: '09:00', end_tz: 'Europe/London', start_city: 'Quillonford', end_city: 'Brackwater Bay', details: { flight_number: 'ZZ 404' } }],
  b2: [{ booking_id: 'b2', kind: 'transport', start_date: '2027-09-02', start_time: null, start_tz: 'Europe/London', end_date: null, end_time: null, end_tz: null, start_city: 'Brackwater Bay', end_city: null, details: {} }],
};
const MESSAGES = {
  [MSG_A]: { graphId: 'g-a', hasAttachments: true, subject: 'Fwd: Quillon holiday', html: '<p>Flight ZZ 404 QX7ZPL from Quillonford</p>', text: null, receivedDateTime: '2027-01-01T10:00:00Z' },
  [MSG_B]: { graphId: 'g-b', hasAttachments: false, subject: 'Fwd: Brackwater ferry', html: null, text: 'Ferry FRY889 Brackwater Bay 2027-09-02', receivedDateTime: '2027-01-01T11:00:00Z' },
};
const PREDICTED = {
  'Fwd: Quillon holiday': { type: 'flight', title: 'Flight ZZ 404', reference: 'QX7ZPL', provider: 'Sample Air', segments: [{ kind: 'flight', start_date: '2027-08-14', start_time: '07:15', start_tz: 'Europe/London', start_place: { city: 'Quillonford' }, details: { flight_number: 'ZZ 404' } }] },
  'Fwd: Brackwater ferry': { type: 'transport', title: 'Ferry', reference: 'FRY889', segments: [{ kind: 'transport', start_date: '2027-09-03', start_tz: 'Europe/London', start_place: { city: 'Brackwater Bay' } }] },
};

function harness({ env = { DEPLOY_ENV: 'dev' }, keyRows = KEY_ROWS, extract, ps, pdfError, savedSettings = {} } = {}) {
  const lines = [];
  const errors = [];
  const db = {
    query: vi.fn(async (sql, params) => {
      // the Settings page's trips model settings (#772)
      if (/FROM app_settings/.test(sql)) return { rows: Object.entries(savedSettings).map(([key, value]) => ({ key, value })) };
      if (/FROM trip_segments/.test(sql)) return { rows: params[0].flatMap((id) => SEGMENTS[id] ?? []) };
      const logId = params?.[0];
      return { rows: logId ? keyRows.filter((r) => r.log_id === logId) : keyRows };
    }),
  };
  const fetchMessage = vi.fn(async (id) => MESSAGES[id]);
  // like the real one: nothing for a message without attachments
  const fetchPdfs = vi.fn(async (msg) => {
    if (pdfError && msg.hasAttachments) throw pdfError;
    return { pdfs: msg.hasAttachments ? [{ bytes: new Uint8Array([1]), index: 0 }] : [], skipped: {} };
  });
  const readPdfsImpl = vi.fn(async () => ({ results: [{ ok: true, pageCount: 1, readPages: 1, chars: 30, pages: [] }], failed: {}, pages: 1, chars: 30 }));
  const ask = vi.fn(async () => ({ response: '{}' }));
  const extractFn = extract ?? vi.fn(async (email, { ollama }) => {
    await ollama('PROMPT');
    return { method: 'model', bookings: [{ booking: PREDICTED[email.subject], flags: {} }], marker: 'm' };
  });
  let t = 0;
  const now = () => (t += 1500);
  const fetchImpl = vi.fn(async () => ({ ok: true, json: async () => ps ?? { models: [{ name: 'llama3.1:8b', size: 10, size_vram: 10 }] } }));
  const run = (argv = []) => runBench({
    argv, env, db, fetchMessage, fetchPdfs, readPdfsImpl, extract: extractFn, ask, now, fetchImpl,
    print: (l) => lines.push(l), printError: (l) => errors.push(l),
  });
  return { lines, errors, db, fetchMessage, fetchPdfs, readPdfsImpl, ask, extract: extractFn, fetchImpl, run, all: () => [...lines, ...errors].join('\n') };
}

afterEach(() => { vi.restoreAllMocks(); });

const EMAIL_LINE = /^#\d+ method=\S+ pdfs=\d+(?: pdf_fail=[1-9]\d*)? bookings \d+\/\d+ segments \d+\/\d+ fields \d+\/\d+ s=[\d.]+$/;
const TOTAL_LINE = /^(?:[a-z_]+ \d+\/\d+|overall \d+\.\d%)$/;
const CTX_LINE = /^ctx=\d+ s_per_email=[\d.]+ gpu=(?:full|partial|unknown)$/;

describe('parseArgs', () => {
  it('takes --ctx, --no-pdf, --no-focus, --log and --reader single|multipass (default multipass, #776)', () => {
    expect(parseArgs([])).toEqual({ ctx: null, pdf: true, focus: true, logId: null, reader: 'multipass', detail: null });
    expect(parseArgs(['--ctx', '4096,8192', '--no-pdf', '--no-focus', '--log', LOG_A, '--reader', 'single', '--detail', '2']))
      .toEqual({ ctx: [4096, 8192], pdf: false, focus: false, logId: LOG_A, reader: 'single', detail: 2 });
    expect(parseArgs(['--reader', 'multipass']).reader).toBe('multipass');
  });
  it('refuses a bad window, a bad log id, another reader or an unknown flag', () => {
    for (const argv of [['--ctx', '100'], ['--ctx', '8192,abc'], ['--ctx'], ['--log', 'nope'], ['--reader', 'current'], ['--reader', 'fast'], ['--reader'], ['--detail'], ['--detail', '0'], ['--detail', 'x1'], ['--write'], ['extra']]) {
      expect(parseArgs(argv).error).toMatch(/usage/);
    }
  });
});

describe('--reader (#776)', () => {
  it('multipass by default: the reader runs with its focused passes', async () => {
    const h = harness();
    expect(await h.run()).toBe(0);
    for (const call of h.extract.mock.calls) expect(call[1].passes).toBe(true);
  });

  it('single gives PR 1\'s reader (passes: false), with the same printed lines', async () => {
    const m = harness();
    expect(await m.run()).toBe(0);
    const h = harness();
    expect(await h.run(['--reader', 'single'])).toBe(0);
    expect(h.extract).toHaveBeenCalledTimes(2);
    for (const call of h.extract.mock.calls) expect(call[1].passes).toBe(false);
    expect(h.lines).toEqual(m.lines);
  });

  it('an unknown reader is a usage error: exit 1, nothing read', async () => {
    const h = harness();
    expect(await h.run(['--reader', 'fast'])).toBe(1);
    expect(h.errors).toEqual([expect.stringMatching(/^usage: .*--reader single\|multipass/)]);
    expect(h.db.query).not.toHaveBeenCalled();
    expect(h.extract).not.toHaveBeenCalled();
  });

  it('a pass\'s own window (the day questions\' 4096) reaches the model for that call only', async () => {
    const extract = vi.fn(async (email, { ollama }) => {
      await ollama('BIG');
      await ollama('DAY', { ctx: 4096 });
      return { method: 'passes', bookings: [{ booking: PREDICTED[email.subject], flags: {} }], marker: 'm' };
    });
    const h = harness({ extract });
    expect(await h.run(['--ctx', '8192', '--log', LOG_B])).toBe(0);
    expect(h.ask.mock.calls.map((c) => [c[0], c[1].env.TRIPS_OLLAMA_CTX])).toEqual([['BIG', '8192'], ['DAY', '4096']]);
  });
});

describe('--detail N (#776): one email\'s field names, positions and flags, never a value', () => {
  const DETAIL_LINE = /^detail (?:marker (?:-|[a-z_]+=[\w:,-]+(?: [a-z_]+=[\w:,-]+)*)|booking p=[\d-]+ k=[\d-]+ (?:unmatched segments=\d+|(?:segment p=[\d-]+ k=[\d-]+ )?right=\S+ wrong=\S+ missing=\S+ extra=\S+(?: flags=\S+)?))$/;

  it('prints the detail lines after that email\'s line only, in the counts-only shape', async () => {
    const extract = vi.fn(async (email) => ({
      method: 'model',
      bookings: [{ booking: PREDICTED[email.subject], flags: { booking: [], segments: [[{ field: 'start_date', reason: 'date-missing' }]] } }],
      marker: '[trips/mail] extract — method=model type=flight shape_start=99 aaa passes=flights filled=2 ref=email bookings=1 segments=1',
    }));
    const h = harness({ extract });
    expect(await h.run(['--detail', '2'])).toBe(0);
    const i = h.lines.findIndex((l) => l.startsWith('#2 '));
    const detail = h.lines.filter((l) => l.startsWith('detail '));
    expect(h.lines.slice(i + 1, i + 1 + detail.length)).toEqual(detail);
    expect(detail[0]).toBe('detail marker method=model passes=flights filled=2 bookings=1 segments=1');
    // #2's start date differs from the key's: matched by position, start_date wrong
    expect(detail).toContain('detail booking p=1 k=1 right=type,reference wrong=- missing=provider extra=-');
    expect(detail.find((l) => / segment p=1 k=1 /.test(l))).toMatch(/ wrong=start_date .* flags=start_date:date-missing$/);
    for (const line of detail) expect(line).toMatch(DETAIL_LINE);
    for (const secret of SECRETS) expect(h.all()).not.toContain(secret);
  });

  it('no --detail: no detail lines', async () => {
    const h = harness();
    expect(await h.run()).toBe(0);
    expect(h.lines.some((l) => l.startsWith('detail '))).toBe(false);
  });
});

describe('the dev-only guard', () => {
  it.each([
    [{ DEPLOY_ENV: 'prod' }], [{}], [{ DEPLOY_ENV: 'dev', DB_NAME: 'portfolio_prod' }], [{ DEPLOY_ENV: 'dev', NODE_ENV: 'production' }],
  ])('refuses off dev (%o): exit 2, nothing read', async (env) => {
    const h = harness({ env });
    expect(await h.run()).toBe(2);
    expect(h.errors).toHaveLength(1);
    expect(h.errors[0]).toMatch(/\[trip-mail-bench\] refused/);
    expect(h.lines).toEqual([]);
    expect(h.db.query).not.toHaveBeenCalled();
    expect(h.fetchMessage).not.toHaveBeenCalled();
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });
});

describe('a run', () => {
  it('prints counts only: email lines, totals and the ctx line', async () => {
    const h = harness();
    expect(await h.run()).toBe(0);
    expect(h.errors).toEqual([]);
    const emailLines = h.lines.filter((l) => l.startsWith('#'));
    expect(emailLines).toEqual([
      '#1 method=model pdfs=1 bookings 1/1 segments 1/1 fields 9/13 s=1.5',
      '#2 method=model pdfs=0 bookings 1/1 segments 1/1 fields 5/7 s=1.5',
    ]);
    for (const l of h.lines) expect(EMAIL_LINE.test(l) || TOTAL_LINE.test(l) || CTX_LINE.test(l)).toBe(true);
    expect(h.lines.at(-1)).toBe('ctx=8192 s_per_email=1.5 gpu=full');
    const out = h.all();
    for (const secret of SECRETS) expect(out).not.toContain(secret);
    expect(h.fetchMessage.mock.calls.map((c) => c[0])).toEqual([MSG_A, MSG_B]);
  });

  it('asks Ollama about the model in use at the same host', async () => {
    const h = harness({ env: { DEPLOY_ENV: 'dev', OLLAMA_HOST: 'http://ollama.test:1' } });
    await h.run();
    expect(h.fetchImpl).toHaveBeenCalledWith('http://ollama.test:1/api/ps', expect.anything());
  });

  it.each([
    [{ models: [{ name: 'llama3.1:8b', size: 10, size_vram: 4 }] }, 'partial'],
    [{ models: [{ name: 'other:1b', size: 10, size_vram: 10 }] }, 'unknown'],
    [{}, 'unknown'],
  ])('reports the GPU as %o → %s', async (ps, gpu) => {
    const h = harness({ ps });
    await h.run();
    expect(h.lines.at(-1)).toMatch(new RegExp(`gpu=${gpu}$`));
  });

  it('gives the reader each PDF whole with --no-focus, travel blocks by default', async () => {
    const h = harness();
    expect(await h.run(['--no-focus'])).toBe(0);
    for (const call of h.extract.mock.calls) expect(call[1].focus).toBe(false);
    const d = harness();
    expect(await d.run()).toBe(0);
    for (const call of d.extract.mock.calls) expect(call[1].focus).toBe(true);
  });

  it('skips the attachments with --no-pdf', async () => {
    const h = harness();
    expect(await h.run(['--no-pdf'])).toBe(0);
    expect(h.fetchPdfs).not.toHaveBeenCalled();
    expect(h.readPdfsImpl).not.toHaveBeenCalled();
    for (const call of h.extract.mock.calls) expect(call[0].pdfs).toEqual([]);
  });

  it('reads with the Settings page\'s saved model settings (#772); --ctx still wins for the window', async () => {
    const h = harness({ savedSettings: { trips_ollama_model: 'saved-model:7b', trips_ollama_ctx: '16384', trips_ollama_timeout_ms: '300000' } });
    expect(await h.run()).toBe(0);
    for (const [, opts] of h.extract.mock.calls) {
      expect(opts.env).toMatchObject({ TRIPS_OLLAMA_MODEL: 'saved-model:7b', TRIPS_OLLAMA_CTX: '16384', TRIPS_OLLAMA_TIMEOUT_MS: '300000', TRIPS_OLLAMA_SETTINGS: 'saved' });
    }
    expect(h.lines.at(-1)).toMatch(/^ctx=16384 /);
    const c = harness({ savedSettings: { trips_ollama_ctx: '16384' } });
    expect(await c.run(['--ctx', '4096'])).toBe(0);
    expect(c.extract.mock.calls.map((x) => x[1].env.TRIPS_OLLAMA_CTX)).toEqual(['4096', '4096']);
  });

  it('runs each email once per --ctx value, with that window in the env and the model', async () => {
    const h = harness();
    expect(await h.run(['--ctx', '4096,8192'])).toBe(0);
    expect(h.extract).toHaveBeenCalledTimes(4);
    expect(h.extract.mock.calls.map((c) => c[1].env.TRIPS_OLLAMA_CTX)).toEqual(['4096', '4096', '8192', '8192']);
    expect(h.ask.mock.calls.map((c) => c[1].env.TRIPS_OLLAMA_CTX)).toEqual(['4096', '4096', '8192', '8192']);
    expect(h.fetchMessage).toHaveBeenCalledTimes(2);   // each email fetched once
    expect(h.lines.filter((l) => l.startsWith('ctx='))).toEqual([
      'ctx=4096 s_per_email=1.5 gpu=full', 'ctx=8192 s_per_email=1.5 gpu=full',
    ]);
  });

  it('runs one email with --log', async () => {
    const h = harness();
    expect(await h.run(['--log', LOG_B])).toBe(0);
    expect(h.fetchMessage.mock.calls.map((c) => c[0])).toEqual([MSG_B]);
  });

  it('exits 1 when the key is empty', async () => {
    const h = harness({ keyRows: [] });
    expect(await h.run()).toBe(1);
    expect(h.fetchMessage).not.toHaveBeenCalled();
  });

  it('scores an email on its body alone when its attachments cannot be fetched, and counts it', async () => {
    const pdfError = Object.assign(new Error('Quillonford QX7ZPL attachment refused'), { name: 'MailCheckError', code: 'graph-500' });
    const h = harness({ pdfError });
    expect(await h.run()).toBe(0);
    expect(h.lines.filter((l) => l.startsWith('#'))).toEqual([
      '#1 method=model pdfs=0 pdf_fail=1 bookings 1/1 segments 1/1 fields 9/13 s=1.5',
      '#2 method=model pdfs=0 bookings 1/1 segments 1/1 fields 5/7 s=1.5',
    ]);
    expect(h.extract.mock.calls[0][0].pdfs).toEqual([]);
    for (const l of h.lines) expect(EMAIL_LINE.test(l) || TOTAL_LINE.test(l) || CTX_LINE.test(l)).toBe(true);
    const out = h.all();
    for (const secret of [...SECRETS, 'attachment refused', 'graph-500']) expect(out).not.toContain(secret);
  });

  it('prints name and code only when an email fails, and exits 1', async () => {
    const err = Object.assign(new Error('Quillonford QX7ZPL broke'), { name: 'MailCheckError', code: 'message-not-found' });
    const h = harness({ extract: vi.fn(async () => { throw err; }) });
    expect(await h.run()).toBe(1);
    expect(h.errors).toContain('#1 failed — err=MailCheckError code=message-not-found');
    for (const secret of SECRETS) expect(h.all()).not.toContain(secret);
  });
});
