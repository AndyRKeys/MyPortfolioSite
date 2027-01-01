/**
 * Minimal text PDFs for tests (#760). Made-up content only: never a real
 * booking. Each page is a list of text runs placed at (x, y) in PDF points
 * (y grows upward, the page is A4: 595 × 842), in Helvetica or Helvetica-Bold.
 *
 *   makePdf({ pages: [[{ text, x, y, size = 11, bold = false }]],
 *             encrypted = false, javascript = false, image = false,
 *             padBytes = 0 }) → Buffer
 *
 * - encrypted: a standard-handler /Encrypt dict (V 1, R 2) whose /U doesn't
 *   match the empty password, so a reader has to ask for one.
 * - javascript: an /OpenAction JavaScript action on the catalog.
 * - image: every page holds one tiny inline image and no text operators (a
 *   scan); the runs given are ignored, only the page count is kept.
 * - padBytes: a flate bomb. Each page's content goes on with at least that many
 *   spaces, deflated, as extra content streams of 16 MB each (about 16 KB
 *   deflated, the same bytes in each), so a 2 GB pad is a PDF of about 2 MB,
 *   built without holding the pad in memory.
 *
 * Text is written in WinAnsiEncoding (Latin-1 plus the usual quotes, dashes,
 * bullet, ellipsis and euro sign), plus → as an extra code. Any other
 * character throws, so a test never silently writes something else.
 */

import { deflateSync } from 'node:zlib';

const PAD_CHUNK = 16 * 1024 * 1024;

const EXTRA_CODES = {
  '€': 0x80, '‚': 0x82, '„': 0x84, '…': 0x85, '‘': 0x91, '’': 0x92,
  '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97, '→': 0x81,
};

// ── Text encoding
function encodeText(text) {
  let out = '';
  for (const ch of text) {
    const code = EXTRA_CODES[ch] ?? ch.codePointAt(0);
    const latin = (code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff);
    if (!(ch in EXTRA_CODES) && !latin) {
      throw new Error(`makePdf: can't write character U+${ch.codePointAt(0).toString(16)}`);
    }
    const c = String.fromCharCode(code);
    out += c === '(' || c === ')' || c === '\\' ? `\\${c}` : c;
  }
  return out;
}

function pageContent(runs, image) {
  if (image) return 'q 200 0 0 200 100 500 cm\nBI /W 1 /H 1 /CS /G /BPC 8 ID \x80 EI\nQ\n';
  return runs.map(({ text, x, y, size = 11, bold = false }) =>
    `BT /${bold ? 'F2' : 'F1'} ${size} Tf 1 0 0 1 ${x} ${y} Tm (${encodeText(text)}) Tj ET\n`).join('');
}

// ── Builder
export function makePdf({ pages, encrypted = false, javascript = false, image = false, padBytes = 0 }) {
  // Object numbers: 1 catalog, 2 page tree, 3 Helvetica, 4 Helvetica-Bold,
  // 5 encrypt (if any), then a page and its content stream per page.
  // With padBytes, each page's pad streams follow its content stream.
  const padCount = Math.ceil(padBytes / PAD_CHUNK);
  const padStream = padCount
    ? deflateSync(Buffer.alloc(Math.min(padBytes, PAD_CHUNK), 0x20), { level: 9 }).toString('latin1')
    : '';
  const first = encrypted ? 6 : 5;
  const perPage = 2 + padCount;
  const pageIds = pages.map((_, i) => first + i * perPage);
  const objects = [];
  const openAction = javascript
    ? " /OpenAction << /S /JavaScript /JS (globalThis.makePdfJavaScriptRan = true; app.alert\\('hi'\\);) >>"
    : '';
  objects[1] = `<< /Type /Catalog /Pages 2 0 R${openAction} >>`;
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  const encoding = '<< /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [129 /arrowright] >>';
  objects[3] = `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding ${encoding} >>`;
  objects[4] = `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding ${encoding} >>`;
  if (encrypted) {
    objects[5] = `<< /Filter /Standard /V 1 /R 2 /Length 40 /P -4 /O <${'ab'.repeat(32)}> /U <${'cd'.repeat(32)}> >>`;
  }
  pages.forEach((runs, i) => {
    const pageId = pageIds[i];
    const stream = pageContent(runs, image);
    const contentIds = Array.from({ length: 1 + padCount }, (_, k) => pageId + 1 + k);
    objects[pageId] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] '
      + `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents [${contentIds.map((id) => `${id} 0 R`).join(' ')}] >>`;
    objects[pageId + 1] = `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}endstream`;
    for (let k = 1; k <= padCount; k++) {
      objects[pageId + 1 + k] = `<< /Length ${padStream.length} /Filter /FlateDecode >>\nstream\n${padStream}\nendstream`;
    }
  });

  let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets = [];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = Buffer.byteLength(out, 'latin1');
    out += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xrefAt = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id++) out += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  const fileId = `<${'0123456789abcdef'.repeat(2)}>`;
  const encryptRef = encrypted ? ` /Encrypt 5 0 R /ID [${fileId} ${fileId}]` : '';
  out += `trailer\n<< /Size ${objects.length} /Root 1 0 R${encryptRef} >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
