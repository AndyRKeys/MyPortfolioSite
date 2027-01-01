/**
 * PDF text reader (#760), run as a child process by tripMailPdf.js under an
 * OS data limit and a V8 heap cap, and killed if it runs past the time cap.
 * Reads one PDF given as bytes (never a URL) with pdfjs-dist, page by page up
 * to `maxPages`, and sends back its pages as lines (Task 1's linesFromItems)
 * or a failure reason. No network: pdfjs gets `data` only, fetch is removed
 * before pdfjs loads, and its font and CMap files are read from the package
 * on disk. Nothing here logs: PDF text never reaches a log.
 *
 * argv[2]: JSON { maxPages, options } (options: PDF_OPTIONS from tripMailPdf.js).
 * stdin: the PDF bytes. One IPC message back:
 *   { ok: true, pages: { number, lines }[], pageCount }
 *   | { ok: false, error: 'encrypted' | 'broken' | 'memory' }
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { linesFromItems } from './tripMailPdfLines.js';

const BOLD_FONT = /Bold|Black|Heavy/i;
// A failed allocation caught as an error rather than died of.
const OUT_OF_MEMORY = /allocation failed|failed to allocate|out of memory|invalid array (buffer )?length/i;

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
    if (err?.name === 'PasswordException') return { ok: false, error: 'encrypted' };
    // pdfjs rewraps errors (a RangeError comes back as UnknownErrorException):
    // go by the message.
    if (OUT_OF_MEMORY.test(String(err?.message))) return { ok: false, error: 'memory' };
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
