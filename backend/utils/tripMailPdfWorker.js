/**
 * PDF text reader worker (#760). Runs in a worker_thread started by
 * tripMailPdf.js with a heap cap, and is terminated if it runs past the time
 * cap. Reads one PDF given as bytes (never a URL) with pdfjs-dist, page by
 * page up to `maxPages`, and posts back its pages as lines (Task 1's
 * linesFromItems) or a failure reason. No network: pdfjs gets `data` only,
 * fetch is removed before pdfjs loads, and its font and CMap files are read
 * from the package on disk. Nothing here logs: PDF text never reaches a log.
 *
 * workerData: { maxPages, options } (options: PDF_OPTIONS from tripMailPdf.js).
 * Message in: Uint8Array (transferred).
 * Message out: { ok: true, pages: { number, lines }[], pageCount }
 *            | { ok: false, error: 'encrypted' | 'broken' }
 */
import { parentPort, workerData } from 'node:worker_threads';
import { createRequire } from 'node:module';
import path from 'node:path';
import { linesFromItems } from './tripMailPdfLines.js';

const BOLD_FONT = /Bold|Black|Heavy/i;

// ── No network
// pdfjs only ever gets bytes, but take fetch away too so nothing in this
// thread can reach a host.
delete globalThis.fetch;

// pdfjs's own files (standard font metrics, CMaps for CJK text), read from
// the installed package with fs; paths need a trailing slash.
const pdfjsDir = path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
const DATA_PATHS = Object.freeze({
  standardFontDataUrl: `${path.join(pdfjsDir, 'standard_fonts')}/`,
  cMapUrl: `${path.join(pdfjsDir, 'cmaps')}/`,
  cMapPacked: true,
});

const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');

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

// ── Read
async function read(bytes, { maxPages, options }) {
  const task = pdfjs.getDocument({ ...options, ...DATA_PATHS, data: bytes });
  try {
    const doc = await task.promise;
    const pages = [];
    const last = Math.min(doc.numPages, maxPages);
    for (let number = 1; number <= last; number++) {
      const page = await doc.getPage(number);
      const content = await page.getTextContent();
      pages.push({ number, lines: linesFromItems(content.items.filter((it) => 'str' in it).map((it) => toLineItem(page, it))) });
      page.cleanup();
    }
    return { ok: true, pages, pageCount: doc.numPages };
  } catch (err) {
    return { ok: false, error: err?.name === 'PasswordException' ? 'encrypted' : 'broken' };
  } finally {
    await task.destroy().catch(() => {});
  }
}

parentPort.once('message', async (bytes) => {
  parentPort.postMessage(await read(bytes, workerData));
});
