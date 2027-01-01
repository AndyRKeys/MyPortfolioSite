/**
 * PDF attachments (#760): the sandboxed reader. PDFs are made up in the test
 * with tests/helpers/makePdf.js (no real airline, route, date or name), read
 * by the real pdfjs-dist in the real child process; the time and memory caps
 * use stub children that hang or allocate without bound, and a real flate
 * bomb.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { logger } from '../../utils/logger.js';
import { loggedText } from '../helpers/loggedText.js';
import { makePdf } from '../helpers/makePdf.js';
import { PDF_LIMITS, PDF_OPTIONS, readPdf, readPdfs, pdfText } from '../../utils/tripMailPdf.js';

const stub = (name) => ({ workerUrl: new URL(`../fixtures/pdfWorkers/${name}.js`, import.meta.url) });
const texts = (page) => page.lines.map((line) => line.text);

// An e-ticket page: a header row, then a leg with its date on its own line.
function ticketPage(flight, from, to, date) {
  return [
    { text: 'Flight', x: 50, y: 760, bold: true },
    { text: 'Route', x: 200, y: 760, bold: true },
    { text: 'Departs', x: 380, y: 760, bold: true },
    { text: flight, x: 50, y: 740 },
    { text: `${from} → ${to}`, x: 200, y: 740 },
    { text: '09:15', x: 380, y: 740 },
    { text: date, x: 50, y: 725 },
  ];
}

const goodPdf = () => makePdf({ pages: [ticketPage('XX 101', 'AAA', 'BBB', '3 March 2031')] });

afterEach(() => vi.restoreAllMocks());

describe('readPdf', () => {
  it('reads a two-page e-ticket table into pages and lines', async () => {
    const result = await readPdf(makePdf({
      pages: [
        ticketPage('XX 101', 'AAA', 'BBB', '3 March 2031'),
        ticketPage('XX 102', 'BBB', 'CCC', '4 March 2031'),
      ],
    }));
    expect(result.ok).toBe(true);
    expect(result.readPages).toBe(2);
    expect(result.pageCount).toBe(2);
    expect(result.pages.map((p) => p.number)).toEqual([1, 2]);
    expect(texts(result.pages[0])).toContain('XX 101  AAA → BBB  09:15');
    expect(texts(result.pages[0])).toContain('3 March 2031');
    expect(texts(result.pages[1])).toContain('XX 102  BBB → CCC  09:15');
    const text = pdfText(result);
    expect(text).toContain('XX 101');
    expect(text).toContain('XX 102');
    expect(result.chars).toBe(text.length);
    expect(result.cut).toBe(0);
  });

  it('marks a Day heading', async () => {
    const result = await readPdf(makePdf({
      pages: [[
        { text: 'Day 1 · Sampleton', x: 50, y: 780, size: 16 },
        { text: 'Walking tour of the old town, then dinner at the hotel.', x: 50, y: 755 },
        { text: 'Overnight: Hotel Example, Sampleton.', x: 50, y: 740 },
      ]],
    }));
    expect(result.ok).toBe(true);
    const [heading, ...body] = result.pages[0].lines;
    expect(heading).toMatchObject({ text: 'Day 1 · Sampleton', heading: true });
    expect(body.every((line) => line.heading === false)).toBe(true);
  });

  it('stops at the page cap', async () => {
    const pages = Array.from({ length: 45 }, (_, i) => [{ text: `Page ${i + 1} of the sample itinerary`, x: 50, y: 700 }]);
    const result = await readPdf(makePdf({ pages }), { ...PDF_LIMITS, maxPages: 40 });
    expect(result).toMatchObject({ ok: true, readPages: 40, pageCount: 45 });
    expect(result.pages.at(-1).number).toBe(40);
  });

  it('cuts text at the character cap', async () => {
    const pages = [Array.from({ length: 10 }, (_, i) => ({ text: `Line ${i} of made-up itinerary text`, x: 50, y: 700 - i * 20 }))];
    const result = await readPdf(makePdf({ pages }), { ...PDF_LIMITS, maxChars: 100 });
    expect(result.ok).toBe(true);
    expect(result.chars).toBeLessThanOrEqual(100);
    expect(result.cut).toBeGreaterThan(0);
  });

  it('refuses an encrypted PDF', async () => {
    const bytes = makePdf({ pages: [ticketPage('XX 101', 'AAA', 'BBB', '3 March 2031')], encrypted: true });
    expect(await readPdf(bytes)).toEqual({ ok: false, error: 'encrypted' });
  });

  it("refuses bytes that aren't a PDF, and a truncated PDF", async () => {
    expect(await readPdf(Buffer.from('This is a plain text file, not a PDF at all.'))).toEqual({ ok: false, error: 'broken' });
    const whole = goodPdf();
    expect(await readPdf(whole.subarray(0, 80))).toEqual({ ok: false, error: 'broken' });
  });

  it('a scan with no text', async () => {
    const bytes = makePdf({ pages: [[{ text: 'ignored', x: 50, y: 700 }], []], image: true });
    expect(await readPdf(bytes)).toEqual({ ok: false, error: 'no-text' });
  });

  it('a PDF with a JavaScript action is read as text only', async () => {
    const bytes = makePdf({ pages: [ticketPage('XX 101', 'AAA', 'BBB', '3 March 2031')], javascript: true });
    const result = await readPdf(bytes);
    expect(result.ok).toBe(true);
    expect(pdfText(result)).toContain('XX 101');
    expect(pdfText(result)).not.toContain('app.alert');
    expect(globalThis.makePdfJavaScriptRan).toBeUndefined();
  });

  it('leaves the caller\'s bytes intact', async () => {
    const bytes = goodPdf();
    const before = Buffer.from(bytes);
    await readPdf(bytes);
    expect(bytes.equals(before)).toBe(true);
  });

  it('the pdfjs options are exactly the safe set', () => {
    expect(PDF_OPTIONS).toEqual({
      isEvalSupported: false,
      disableFontFace: true,
      useSystemFonts: false,
      enableXfa: false,
      disableAutoFetch: true,
      disableStream: true,
      verbosity: 0,
    });
    expect(Object.isFrozen(PDF_OPTIONS)).toBe(true);
    expect(PDF_LIMITS).toEqual({ maxFiles: 3, maxBytes: 10485760, maxPages: 40, maxChars: 60000, timeoutMs: 15000, heapMb: 256, dataMb: 1024 });
    expect(Object.isFrozen(PDF_LIMITS)).toBe(true);
  });

  it('kills a hung child at the time cap', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const started = Date.now();
    const result = await readPdf(goodPdf(), { ...PDF_LIMITS, timeoutMs: 300 }, stub('hang'));
    expect(result).toEqual({ ok: false, error: 'timeout' });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(loggedText(warn)).toContain('[trips/mail] pdf worker — reason=timeout');
  });

  it('a child allocating native memory without bound dies as memory', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const result = await readPdf(goodPdf(), PDF_LIMITS, stub('hog'));
    expect(result).toEqual({ ok: false, error: 'memory' });
    expect(loggedText(warn)).toContain('[trips/mail] pdf worker — reason=memory');
  }, 20000);

  it("a child that dies with only the C++ runtime's bad_alloc line is memory, not broken", async () => {
    // What the flate bomb sometimes does on a busy machine (seen in the full suite)
    const warn = vi.spyOn(logger, 'warn');
    const result = await readPdf(goodPdf(), PDF_LIMITS, stub('badAlloc'));
    expect(result).toEqual({ ok: false, error: 'memory' });
    expect(loggedText(warn)).toContain('[trips/mail] pdf worker — reason=memory');
  });

  it('a child that aborts without saying why is broken', async () => {
    expect(await readPdf(goodPdf(), PDF_LIMITS, stub('abort'))).toEqual({ ok: false, error: 'broken' });
  });

  it('a child over its V8 heap dies as memory', async () => {
    const result = await readPdf(goodPdf(), { ...PDF_LIMITS, heapMb: 32 }, stub('heapHog'));
    expect(result).toEqual({ ok: false, error: 'memory' });
  }, 20000);

  it('a flate bomb stops at the data limit, outside this process', async () => {
    // About 2 MB of PDF that inflates to 2 GB of spaces in its content stream.
    const bomb = makePdf({ pages: [ticketPage('XX 101', 'AAA', 'BBB', '3 March 2031')], padBytes: 2 * 1024 ** 3 });
    expect(bomb.length).toBeLessThan(3 * 1024 * 1024);
    const warn = vi.spyOn(logger, 'warn');
    const before = process.memoryUsage().rss;
    let peak = before;
    const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 10);
    const result = await readPdf(bomb);
    clearInterval(sampler);
    expect(result).toEqual({ ok: false, error: 'memory' });
    expect(peak - before).toBeLessThan(300 * 1024 * 1024);
    expect(loggedText(warn)).toContain('[trips/mail] pdf worker — reason=memory');
  }, 20000);

  it('refuses input that is not bytes without starting a child', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const started = Date.now();
    for (const bad of [undefined, null, 'a string', 42, {}, new Uint8Array(0)]) {
      expect(await readPdf(bad, { ...PDF_LIMITS, timeoutMs: 50 })).toEqual({ ok: false, error: 'broken' });
    }
    expect(Date.now() - started).toBeLessThan(50);
    expect(warn).not.toHaveBeenCalled();
  });

  it('never logs PDF text', async () => {
    const spies = ['debug', 'info', 'warn', 'error'].map((level) => vi.spyOn(logger, level));
    await readPdf(goodPdf());
    expect(loggedText(spies)).not.toContain('XX 101');
  });

  it('a PDF read fine logs no worker warning when its child is stopped afterwards', async () => {
    const warn = vi.spyOn(logger, 'warn');
    expect((await readPdf(goodPdf())).ok).toBe(true);
    // the child's close comes after the result: wait for it
    await new Promise((r) => setTimeout(r, 500));
    expect(loggedText(warn)).not.toContain('pdf worker');
  });
});

describe('readPdfs', () => {
  it('readPdfs counts failures and keeps going', async () => {
    const out = await readPdfs([
      { bytes: Buffer.from('not a pdf') },
      { bytes: goodPdf() },
      { bytes: makePdf({ pages: [ticketPage('XX 103', 'AAA', 'CCC', '5 March 2031')], encrypted: true }) },
    ]);
    expect(out.results).toHaveLength(1);
    expect(pdfText(out.results[0])).toContain('XX 101');
    expect(out.failed).toEqual({ broken: 1, encrypted: 1 });
    expect(out.pages).toBe(1);
    expect(out.chars).toBe(out.results[0].chars);
  });
});
