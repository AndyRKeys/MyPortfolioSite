/**
 * PDF attachments (#760): the sandboxed reader. PDFs are made up in the test
 * with tests/helpers/makePdf.js (no real airline, route, date or name), read
 * by the real pdfjs-dist in the real child process; the time and memory caps
 * use stub children that hang or allocate without bound, and a real flate
 * bomb. OCR runs against stub Tesseract scripts (tests/fixtures/ocr/), and
 * against the real Tesseract where it is installed (the backend image):
 * those tests are skipped where `tesseract --version` fails.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { logger } from '../../utils/logger.js';
import { loggedText } from '../helpers/loggedText.js';
import { makePdf } from '../helpers/makePdf.js';
import { PDF_LIMITS, PDF_OPTIONS, readPdf, readPdfs, pdfText } from '../../utils/tripMailPdf.js';
import { focusPdf } from '../../utils/tripMailPdfFocus.js';

const stub = (name) => ({ workerUrl: new URL(`../fixtures/pdfWorkers/${name}.js`, import.meta.url) });
const texts = (page) => page.lines.map((line) => line.text);
const ocrStub = (name, ...args) => ({
  ocrCommand: [process.execPath, fileURLToPath(new URL(`../fixtures/ocr/${name}.js`, import.meta.url)), ...args],
});
const hasTesseract = (() => {
  try {
    execFileSync('tesseract', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

// A made-up tour page drawn as an image: only OCR can read it
const scanPage = (town = 'Sampleton') => [
  { text: `Day 1  ${town}`, x: 60, y: 760, size: 28 },
  { text: 'Walking tour of the old town.', x: 60, y: 715, size: 16 },
  { text: 'Overnight at the Hotel Example.', x: 60, y: 690, size: 16 },
];
const scanPdf = (pages = [scanPage()]) => makePdf({ pages, imageText: true });

// A process that has gone, or is a zombie waiting to be reaped
function gone(pid) {
  try {
    return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].startsWith('Z');
  } catch {
    return true;
  }
}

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

  it('cuts in the child: a flight block past the character cap reaches neither the text nor the focus', async () => {
    // 30 pages of made-up small print (about 2,300 characters each), then the flight
    const filler = Array.from({ length: 30 }, (_, p) => Array.from({ length: 25 }, (_, i) => ({
      text: `Condition ${p + 1}.${i + 1}: made-up small print about baggage, fares and refunds for the sample.`,
      x: 40, y: 800 - i * 30, size: 9,
    })));
    const flight = ticketPage('XX 909', 'AAA', 'BBB', '9 March 2031');
    const result = await readPdf(makePdf({ pages: [...filler, flight] }));
    expect(result).toMatchObject({ ok: true, readPages: 31, pageCount: 31 });
    expect(result.cut).toBeGreaterThan(0);
    expect(result.chars).toBeGreaterThanOrEqual(PDF_LIMITS.maxChars - 2);
    expect(result.chars).toBeLessThanOrEqual(PDF_LIMITS.maxChars);
    expect(pdfText(result)).not.toContain('XX 909');
    expect(focusPdf(result).text).not.toContain('XX 909');
    // the pages past the cap are listed, with no lines
    expect(result.pages.at(-1)).toEqual({ number: 31, lines: [] });
  }, 30000);

  it('refuses a child reply with more text than the cap', async () => {
    expect(await readPdf(goodPdf(), PDF_LIMITS, stub('overCap'))).toEqual({ ok: false, error: 'broken' });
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
    expect(await readPdf(bytes, PDF_LIMITS, ocrStub('empty'))).toEqual({ ok: false, error: 'no-text' });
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
    expect(PDF_LIMITS).toEqual({
      maxFiles: 3, maxBytes: 10485760, maxPages: 40, maxChars: 60000, timeoutMs: 15000, heapMb: 256, dataMb: 1024,
      ocrMaxPages: 20, ocrDpi: 200, ocrTimeoutMs: 120000, ocrPageTimeoutMs: 30000,
    });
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

  it('a child that aborts without saying why is broken, and its exit is logged without stderr', async () => {
    const warn = vi.spyOn(logger, 'warn');
    expect(await readPdf(goodPdf(), PDF_LIMITS, stub('abort'))).toEqual({ ok: false, error: 'broken' });
    expect(loggedText(warn)).toContain('[trips/mail] pdf child — exit code=none signal=SIGABRT');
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

describe('OCR for scanned PDFs', () => {
  it('reads a scanned page by OCR, with the heading marked', async () => {
    const result = await readPdf(scanPdf(), PDF_LIMITS, ocrStub('words'));
    expect(result).toMatchObject({ ok: true, ocr: true, ocrPages: 1, readPages: 1, pageCount: 1 });
    expect(result.pages[0].lines).toEqual([
      expect.objectContaining({ text: 'Day 1 Stubtown', heading: true }),
      expect.objectContaining({ text: 'Walking tour included', heading: false }),
    ]);
    expect(pdfText(result)).toContain('Day 1 Stubtown');
  }, 20000);

  it('never runs OCR on a PDF that has text', async () => {
    const result = await readPdf(goodPdf(), PDF_LIMITS, ocrStub('words'));
    expect(result.ok).toBe(true);
    expect(result).not.toHaveProperty('ocr');
    expect(result).not.toHaveProperty('ocrPages');
    expect(pdfText(result)).not.toContain('Stubtown');
  });

  it('a scan OCR finds nothing in stays no-text', async () => {
    expect(await readPdf(scanPdf(), PDF_LIMITS, ocrStub('empty'))).toEqual({ ok: false, error: 'no-text' });
  }, 20000);

  it('a missing OCR command is ocr-missing, not no-text', async () => {
    expect(await readPdf(scanPdf(), PDF_LIMITS, { ocrCommand: ['no-such-ocr-command-760'] })).toEqual({ ok: false, error: 'ocr-missing' });
  }, 20000);

  it('OCR text is cut at the character cap in the child', async () => {
    const result = await readPdf(scanPdf(), PDF_LIMITS, ocrStub('many'));
    expect(result).toMatchObject({ ok: true, ocr: true, ocrPages: 1 });
    // the cap can fall on a line break, which isn't kept: up to 2 short
    expect(result.chars).toBeGreaterThanOrEqual(PDF_LIMITS.maxChars - 2);
    expect(result.chars).toBeLessThanOrEqual(PDF_LIMITS.maxChars);
    expect(result.cut).toBeGreaterThan(50000);
    const sent = result.pages.reduce((sum, p) => sum + p.lines.reduce((s, l) => s + l.text.length + 1, 0), 0);
    expect(sent).toBeLessThanOrEqual(PDF_LIMITS.maxChars + 1);
  }, 20000);

  it('OCR past its time cap is a timeout, and Tesseract is killed with the child', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ocr-test-'));
    const pidFile = path.join(dir, 'pid');
    try {
      const warn = vi.spyOn(logger, 'warn');
      const started = Date.now();
      const result = await readPdf(scanPdf(), { ...PDF_LIMITS, ocrTimeoutMs: 1500 }, ocrStub('sleep', pidFile));
      expect(result).toEqual({ ok: false, error: 'timeout' });
      expect(Date.now() - started).toBeLessThan(10000);
      expect(loggedText(warn)).toContain('[trips/mail] pdf worker — reason=timeout');
      const pid = Number(readFileSync(pidFile, 'utf8'));
      await new Promise((r) => setTimeout(r, 300));
      expect(gone(pid)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);

  it('a page past its own cap is left empty', async () => {
    const result = await readPdf(scanPdf(), { ...PDF_LIMITS, ocrPageTimeoutMs: 300 }, ocrStub('slow', '5000'));
    expect(result).toEqual({ ok: false, error: 'no-text' });
  }, 20000);

  it('the OCR cap replaces the parse cap while OCR runs', async () => {
    // OCR takes longer than the parse cap, but within its own
    const result = await readPdf(scanPdf(), { ...PDF_LIMITS, timeoutMs: 3000 }, ocrStub('slow', '4000'));
    expect(result).toMatchObject({ ok: true, ocr: true, ocrPages: 1 });
  }, 20000);

  it('OCRs at most 20 pages of a 25-page scan', async () => {
    const pages = Array.from({ length: 25 }, () => [{ text: 'Sample page', x: 60, y: 760, size: 20 }]);
    const result = await readPdf(scanPdf(pages), PDF_LIMITS, ocrStub('words'));
    expect(result).toMatchObject({ ok: true, ocr: true, ocrPages: 20, readPages: 20, pageCount: 25 });
    expect(result.pages.at(-1).number).toBe(20);
  }, 60000);

  it('never logs OCR text', async () => {
    const spies = ['debug', 'info', 'warn', 'error'].map((level) => vi.spyOn(logger, level));
    await readPdf(scanPdf(), PDF_LIMITS, ocrStub('words'));
    expect(loggedText(spies)).not.toContain('Stubtown');
  }, 20000);

  it.skipIf(!hasTesseract)('reads a scanned page with the real Tesseract', async () => {
    const result = await readPdf(scanPdf([scanPage('Quillbury')]));
    expect(result).toMatchObject({ ok: true, ocr: true, ocrPages: 1 });
    const text = pdfText(result);
    expect(text).toContain('Day 1');
    expect(text).toContain('Quillbury');
    expect(result.pages[0].lines[0]).toMatchObject({ heading: true });
  }, 60000);

  it.skipIf(!hasTesseract)('the real Tesseract finds nothing in a blank scan', async () => {
    const bytes = makePdf({ pages: [[{ text: 'ignored', x: 50, y: 700 }]], image: true });
    expect(await readPdf(bytes)).toEqual({ ok: false, error: 'no-text' });
  }, 60000);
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
    expect(out.ocrPages).toBe(0);
  });

  it('readPdfs sums the pages read by OCR', async () => {
    const out = await readPdfs([{ bytes: scanPdf() }, { bytes: goodPdf() }, { bytes: scanPdf() }], PDF_LIMITS, ocrStub('words'));
    expect(out.results).toHaveLength(3);
    expect(out.ocrPages).toBe(2);
  }, 30000);
});
