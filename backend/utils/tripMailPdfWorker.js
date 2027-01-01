/**
 * PDF text reader (#760), run as a child process by tripMailPdf.js under an
 * OS data limit and a V8 heap cap, and killed if it runs past the time cap.
 * Reads one PDF given as bytes (never a URL) with pdfjs-dist, page by page up
 * to `maxPages`, and sends back its pages as lines (Task 1's linesFromItems)
 * or a failure reason. Text is cut here at `maxChars` (createPageCap), so no
 * text past the cap leaves this process; `total` counts all of it. No network: pdfjs gets `data` only, fetch is removed
 * before pdfjs loads, and its font, CMap and image-decoder (wasm) files are
 * read from the package on disk. Nothing here logs: PDF text never reaches a
 * log.
 *
 * OCR (scanned PDFs): when the text read is under 20 characters, the pages
 * (up to ocr.maxPages) are rendered with pdfjs onto @napi-rs/canvas at
 * ocr.dpi, and each page image is given to Tesseract (ocr.command, run with
 * execFile: no shell, a minimal environment, the PNG on stdin, never a temp
 * file) with a per-page time cap. Tesseract is a child of this process, so it
 * runs under the same data limit, and the parent kills the whole process
 * group at its time cap. Its TSV words become text items (tripMailOcr.js),
 * so lines and headings are built the same way. Tesseract only ever sees
 * page images this renderer made, never the PDF. A page whose render or
 * Tesseract run fails is left empty and OCR goes on (out of memory excepted).
 * When OCR is needed but can't run (the canvas doesn't load, or Tesseract
 * isn't installed) the result is ocr-missing, not no-text.
 *
 * argv[2]: JSON { maxPages, maxChars, options, ocr: { command, maxPages, dpi, pageTimeoutMs } }
 * (options: PDF_OPTIONS from tripMailPdf.js; command: [file, ...leading args]).
 * stdin: the PDF bytes. IPC messages back: { phase: 'ocr' } when OCR starts
 * (the parent swaps its time cap), then one result:
 *   { ok: true, pages: { number, lines }[], pageCount, total[, ocr: true, ocrPages] }
 *   | { ok: false, error: 'encrypted' | 'broken' | 'memory' | 'ocr-missing' }
 */
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { linesFromItems, createPageCap, MIN_TEXT_CHARS } from './tripMailPdfLines.js';
import { tsvToItems, ocrPages, isOutOfMemory } from './tripMailOcr.js';

const BOLD_FONT = /Bold|Black|Heavy/i;
// A page image is scaled down past this many pixels (a huge MediaBox at
// 200 dpi would otherwise be gigabytes): A4 at 200 dpi is about 3.9 million.
const OCR_MAX_PIXELS = 25_000_000;
const OCR_MAX_OUTPUT = 8 * 1024 * 1024;
// Tesseract's environment: PATH only, and one thread (a background job).
const OCR_ENV = Object.freeze({
  PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
  OMP_THREAD_LIMIT: '1',
});

// ── No network
// pdfjs only ever gets bytes, but take fetch away too so nothing in this
// process can reach a host.
delete globalThis.fetch;

// pdfjs's own files (standard font metrics, CMaps for CJK text), read from
// the installed package with fs; paths need a trailing slash.
const pdfjsDir = path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
const DATA_PATHS = Object.freeze({
  standardFontDataUrl: `${path.join(pdfjsDir, 'standard_fonts')}/`,
  cMapUrl: `${path.join(pdfjsDir, 'cmaps')}/`,
  cMapPacked: true,
  wasmUrl: `${path.join(pdfjsDir, 'wasm')}/`,
});

const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');

// pdfjs's own canvas package in Node (its optional dependency), loaded for
// OCR only: null if it can't load, and then a scan is ocr-missing.
let canvasModule;
function loadCanvas() {
  if (canvasModule === undefined) {
    try {
      canvasModule = createRequire(import.meta.url)('@napi-rs/canvas');
    } catch {
      canvasModule = null;
    }
  }
  return canvasModule;
}

// ── Items
// pdfjs can give a height of 0 for some fonts; such an item would only join
// a line on an identical y, so fall back through the other measures.
function itemHeight(item) {
  const [, , c, d] = item.transform;
  return Math.abs(d) || item.height || Math.hypot(c, d) || 1;
}

// The font's real name is only known if pdfjs has sent the font object
// (rendering does, text extraction usually doesn't); else pdfjs's own id.
function fontNameOf(page, fontName) {
  try {
    if (page.commonObjs.has(fontName)) return page.commonObjs.get(fontName)?.name || fontName;
  } catch { /* not loaded */ }
  return fontName;
}

function toLineItem(page, item) {
  const fontName = fontNameOf(page, item.fontName);
  return {
    str: item.str,
    x: item.transform[4],
    y: item.transform[5],
    height: itemHeight(item),
    width: item.width,
    fontName,
    bold: BOLD_FONT.test(fontName),
  };
}

// ── OCR
// One page image through Tesseract: its TSV, or null if it failed or ran
// past the page cap (killed), or 'missing' if the command isn't installed
// (ocrPage: or the canvas can't load), which ends the OCR. A render or
// encode that throws is caught by ocrPages (tripMailOcr.js).
function tesseract(command, png, dpi, timeoutMs) {
  const [file, ...leading] = command;
  return new Promise((resolve) => {
    let child;
    try {
      child = execFile(file, [...leading, 'stdin', 'stdout', '-l', 'eng', '--psm', '3', '--dpi', String(dpi), 'tsv'], {
        env: OCR_ENV, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: OCR_MAX_OUTPUT, encoding: 'utf8',
      }, (err, stdout) => {
        if (err?.code === 'ENOENT') resolve('missing');
        else resolve(err ? null : stdout);
      });
    } catch {
      resolve(null);
      return;
    }
    child.stdin.on('error', () => {});   // EPIPE if it exits before reading the image
    child.stdin.end(png);
  });
}

async function ocrPage(page, { command, dpi, pageTimeoutMs }) {
  const { createCanvas } = loadCanvas() ?? {};
  if (!createCanvas) return 'missing';
  const size = page.getViewport({ scale: 1 });
  let scale = dpi / 72;
  const pixels = size.width * size.height * scale * scale;
  if (pixels > OCR_MAX_PIXELS) scale *= Math.sqrt(OCR_MAX_PIXELS / pixels);
  const viewport = page.getViewport({ scale });
  const canvas = createCanvas(Math.max(1, Math.ceil(viewport.width)), Math.max(1, Math.ceil(viewport.height)));
  await page.render({ canvasContext: canvas.getContext('2d'), viewport, background: 'rgb(255,255,255)' }).promise;
  const png = await canvas.encode('png');
  const tsv = await tesseract(command, png, Math.round(scale * 72), pageTimeoutMs);
  if (tsv === 'missing' || tsv === null) return tsv;
  return linesFromItems(tsvToItems(tsv, canvas.height));
}

// ── Read
async function read(bytes, { maxPages, maxChars, options, ocr }) {
  const task = pdfjs.getDocument({ ...options, ...DATA_PATHS, data: bytes });
  try {
    const doc = await task.promise;
    const text = createPageCap(maxChars);
    const last = Math.min(doc.numPages, maxPages);
    for (let number = 1; number <= last; number++) {
      const page = await doc.getPage(number);
      const content = await page.getTextContent();
      text.add(number, linesFromItems(content.items.filter((it) => 'str' in it).map((it) => toLineItem(page, it))));
      page.cleanup();
    }
    if (ocr && text.total < MIN_TEXT_CHARS) {
      process.send({ phase: 'ocr' });
      const scanned = createPageCap(maxChars);
      const { done, missing } = await ocrPages(doc, ocr.maxPages, (page) => ocrPage(page, ocr), scanned);
      if (missing && done === 0) return { ok: false, error: 'ocr-missing' };
      return { ok: true, pages: scanned.pages, pageCount: doc.numPages, total: scanned.total, ocr: true, ocrPages: done };
    }
    return { ok: true, pages: text.pages, pageCount: doc.numPages, total: text.total };
  } catch (err) {
    if (err?.name === 'PasswordException') return { ok: false, error: 'encrypted' };
    // pdfjs rewraps errors (a RangeError comes back as UnknownErrorException):
    // go by the message.
    if (isOutOfMemory(err)) return { ok: false, error: 'memory' };
    return { ok: false, error: 'broken' };
  } finally {
    await task.destroy().catch(() => {});
  }
}

// ── Run
async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return new Uint8Array(Buffer.concat(chunks));
}

// If the backend goes away, stop: nobody is waiting for the result.
process.once('disconnect', () => process.exit(1));

const settings = JSON.parse(process.argv[2]);
const result = await read(await readStdin(), settings);
process.removeAllListeners('disconnect');
process.send(result, () => process.disconnect());
