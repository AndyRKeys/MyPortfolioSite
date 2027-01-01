/**
 * OCR words as PDF text items (#760). Tesseract's TSV output (one row per
 * page, block, paragraph, line and word) becomes the same loose items pdfjs
 * gives for a text PDF, so linesFromItems rebuilds lines and marks headings
 * the same way for a scanned page.
 *
 * tsvToItems(tsv, pageHeightPx) → [{ str, x, y, height, width, fontName: 'ocr' }]
 * Only word rows (level 5) with a confidence of 0 or more are kept. Tesseract
 * measures from the top of the image in pixels; y is turned to grow upward
 * (the box's bottom edge, pageHeightPx − top − height) as in PDF space.
 *
 * ocrPages(doc, maxPages, readPage, cap) runs readPage (render, encode,
 * Tesseract; in tripMailPdfWorker.js) over a pdfjs document's pages, up to
 * maxPages, adding each page's lines to a createPageCap cap. A page that
 * fails (readPage gives null or throws) is left empty and OCR goes on; an
 * out-of-memory error is thrown on (the PDF fails as memory); 'missing' (no
 * canvas or no Tesseract) stops it. → { done (pages read), missing }.
 * isOutOfMemory(err): whether an error is a failed allocation caught as an
 * error rather than died of.
 * No logging here (OCR text is never logged).
 */

const WORD_LEVEL = 5;
const COLUMNS = ['level', 'left', 'top', 'width', 'height', 'conf', 'text'];
const OUT_OF_MEMORY = /allocation failed|failed to allocate|out of memory|invalid array (buffer )?length/i;

// ── Items
export function tsvToItems(tsv, pageHeightPx) {
  if (typeof tsv !== 'string' || tsv === '') return [];
  const rows = tsv.split(/\r?\n/);
  const header = rows.shift().split('\t');
  const at = Object.fromEntries(COLUMNS.map((name) => [name, header.indexOf(name)]));
  if (Object.values(at).some((i) => i < 0)) return [];
  const items = [];
  for (const row of rows) {
    const cells = row.split('\t');
    if (Number(cells[at.level]) !== WORD_LEVEL) continue;
    const conf = Number(cells[at.conf]);
    const str = cells[at.text] ?? '';
    if (!(conf >= 0) || str.trim() === '') continue;
    const [left, top, width, height] = ['left', 'top', 'width', 'height'].map((name) => Number(cells[at[name]]));
    if (![left, top, width, height].every(Number.isFinite) || height <= 0) continue;
    items.push({ str, x: left, y: pageHeightPx - top - height, height, width, fontName: 'ocr' });
  }
  return items;
}

// ── Pages
export const isOutOfMemory = (err) => OUT_OF_MEMORY.test(String(err?.message ?? ''));

export async function ocrPages(doc, maxPages, readPage, cap) {
  let done = 0;
  const last = Math.min(doc.numPages, maxPages);
  for (let number = 1; number <= last; number++) {
    const page = await doc.getPage(number);
    let lines;
    try {
      lines = await readPage(page);
    } catch (err) {
      if (isOutOfMemory(err)) throw err;
      lines = null;
    } finally {
      page.cleanup();
    }
    if (lines === 'missing') return { done, missing: true };
    if (lines) done += 1;
    cap.add(number, lines ?? []);
  }
  return { done, missing: false };
}
