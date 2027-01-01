/**
 * PDF attachments for the trips mail reader (#760): the sandbox around
 * pdfjs-dist. Each PDF is read in its own worker_thread
 * (tripMailPdfWorker.js) with a heap cap, terminated at a time cap, with its
 * output discarded, so a hostile or huge PDF costs one failed attachment,
 * never the mail check. PDFs are read from memory only: never written to
 * disk, the database or a log.
 *
 * readPdf(bytes, limits) → { ok: true, pages, pageCount, readPages, chars, cut }
 *                        | { ok: false, error } — never throws.
 * Failure reasons: encrypted, broken, timeout, memory, no-text (under 20
 * characters over all the pages read).
 * readPdfs(pdfs, limits) reads several one at a time, in order.
 * pdfText(result, maxChars) is a result's text for the booking reader.
 */
import { Worker } from 'node:worker_threads';
import { logger } from './logger.js';
import { pagesToText } from './tripMailPdfLines.js';

// ── Limits and options
export const PDF_LIMITS = Object.freeze({
  maxFiles: 3,
  maxBytes: 10485760,
  maxPages: 40,
  maxChars: 60000,
  timeoutMs: 15000,
  heapMb: 256,
});

// The only pdfjs options, besides `data` (never `url`) and the package's
// own font and CMap folders on disk, which the worker adds.
export const PDF_OPTIONS = Object.freeze({
  isEvalSupported: false,
  disableFontFace: true,
  useSystemFonts: false,
  enableXfa: false,
  disableAutoFetch: true,
  disableStream: true,
  verbosity: 0,
});

const MIN_TEXT_CHARS = 20;
const WORKER_URL = new URL('./tripMailPdfWorker.js', import.meta.url);

// ── Worker
function runWorker(bytes, limits, workerUrl) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let worker;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker?.terminate().catch(() => {});
      resolve(result);
    };
    const fail = (reason) => {
      if (reason === 'timeout' || reason === 'memory') {
        logger.warn(`[trips/mail] pdf worker — reason=${reason}`);
      }
      finish({ ok: false, error: reason });
    };
    try {
      worker = new Worker(workerUrl, {
        workerData: { maxPages: limits.maxPages, options: PDF_OPTIONS },
        resourceLimits: { maxOldGenerationSizeMb: limits.heapMb },
        // pdfjs may print warnings that quote the PDF: never let them out.
        stdout: true,
        stderr: true,
      });
    } catch {
      finish({ ok: false, error: 'broken' });
      return;
    }
    worker.stdout.resume();
    worker.stderr.resume();
    timer = setTimeout(() => fail('timeout'), limits.timeoutMs);
    worker.once('message', (reply) => finish(reply));
    worker.once('error', (err) => fail(err?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'memory' : 'broken'));
    worker.once('exit', () => finish({ ok: false, error: 'broken' }));
    // A copy, so transferring it never detaches the caller's buffer.
    const copy = new Uint8Array(bytes);
    worker.postMessage(copy, [copy.buffer]);
  });
}

// ── Read one
export async function readPdf(bytes, limits = PDF_LIMITS, { workerUrl = WORKER_URL } = {}) {
  let reply;
  try {
    reply = await runWorker(bytes, limits, workerUrl);
  } catch {
    reply = { ok: false, error: 'broken' };
  }
  if (!reply?.ok) return { ok: false, error: reply?.error ?? 'broken' };
  const { text, cut } = pagesToText(reply.pages, limits.maxChars);
  if (text.length + cut < MIN_TEXT_CHARS) return { ok: false, error: 'no-text' };
  return {
    ok: true,
    pages: reply.pages,
    pageCount: reply.pageCount,
    readPages: reply.pages.length,
    chars: text.length,
    cut,
  };
}

// ── Read several
export async function readPdfs(pdfs, limits = PDF_LIMITS) {
  const results = [];
  const failed = {};
  for (const { bytes } of pdfs) {
    const result = await readPdf(bytes, limits);
    if (result.ok) results.push(result);
    else failed[result.error] = (failed[result.error] ?? 0) + 1;
  }
  return {
    results,
    failed,
    pages: results.reduce((sum, r) => sum + r.readPages, 0),
    chars: results.reduce((sum, r) => sum + r.chars, 0),
  };
}

// ── Text for the reader
export function pdfText(result, maxChars = PDF_LIMITS.maxChars) {
  return pagesToText(result.pages, maxChars).text;
}
