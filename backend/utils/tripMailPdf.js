/**
 * PDF attachments for the trips mail reader (#760): the sandbox around
 * pdfjs-dist. Each PDF is read in its own child process
 * (tripMailPdfWorker.js run by `node`), so a hostile or huge PDF costs one
 * failed attachment, never the backend:
 * - an OS data limit (RLIMIT_DATA via `prlimit --data`, dataMb) caps all of the child's memory,
 *   ArrayBuffers and native allocations included (a worker thread's heap cap
 *   only sees the V8 heap: a deflated content stream of spaces grew the
 *   whole backend past 1.4 GB through one), plus `--max-old-space-size`;
 * - it is killed (SIGKILL, with its whole process group: Tesseract
 *   included) at the time cap;
 * - it gets a minimal environment (PATH only: never the backend's secrets),
 *   the bytes on stdin and one result back over IPC; its stdout is ignored
 *   and its stderr only scanned for out-of-memory, never logged.
 * PDFs are read from memory only: never written to disk, the database or a
 * log. The child cuts the text at maxChars itself (a reply with more is
 * refused as broken), so nothing past the cap reaches the reader, the focus
 * or the IPC channel. A child that ends with no result, not out of memory
 * and not at the time cap, is logged by exit code and signal only.
 *
 * Scanned PDFs (no text layer) are read by OCR in the same child: pdfjs
 * renders each page (up to ocrMaxPages, at ocrDpi) and Tesseract, a child of
 * the child under the same data limit, reads the image. While OCR runs its
 * own time cap (ocrTimeoutMs, the whole PDF) replaces the parse cap, and
 * each page has ocrPageTimeoutMs.
 *
 * readPdf(bytes, limits, { workerUrl, ocrCommand })
 *   → { ok: true, pages, pageCount, readPages, chars, cut[, ocr: true, ocrPages] }
 *   | { ok: false, error } — never throws.
 * Failure reasons: encrypted, broken, timeout, memory, no-text (under 20
 * characters over all the pages read, OCR included), ocr-missing (a scan,
 * but the canvas or Tesseract can't run).
 * readPdfs(pdfs, limits) reads several one at a time, in order; ocrPages is
 * the sum over them.
 * pdfText(result, maxChars) is a result's text for the booking reader.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { logger } from './logger.js';
import { pagesToText, MIN_TEXT_CHARS } from './tripMailPdfLines.js';

// ── Limits and options
// dataMb is the child's whole data limit (RLIMIT_DATA): node reserves most of
// it at start (it starts at 704, not at 640), and 1024 still reads an 80 MB
// decoded content stream, so it leaves room for the V8 heap (heapMb), pdfjs
// and normal decoded streams.
export const PDF_LIMITS = Object.freeze({
  maxFiles: 3,
  maxBytes: 10485760,
  maxPages: 40,
  maxChars: 60000,
  timeoutMs: 15000,
  heapMb: 256,
  dataMb: 1024,
  ocrMaxPages: 20,
  ocrDpi: 200,
  ocrTimeoutMs: 120000,
  ocrPageTimeoutMs: 30000,
});

// The only pdfjs options, besides `data` (never `url`) and the package's
// own font and CMap folders on disk, which the child adds.
export const PDF_OPTIONS = Object.freeze({
  isEvalSupported: false,
  disableFontFace: true,
  useSystemFonts: false,
  enableXfa: false,
  disableAutoFetch: true,
  disableStream: true,
  verbosity: 0,
});

const WORKER_URL = new URL('./tripMailPdfWorker.js', import.meta.url);
// [file, ...leading args]: tests point it at a stub script
const OCR_COMMAND = Object.freeze(['tesseract']);
// The first bytes of the child's stderr, kept (never logged) to spot OOM: V8
// prints its out-of-memory line first, then GC traces and a stack.
const STDERR_KEEP = 16384;
// What V8, node and pdfjs print when an allocation fails. std::bad_alloc is
// the C++ runtime's own line: on a busy machine a native allocation can fail
// under the data limit before V8 prints anything (seen with the flate bomb).
const OUT_OF_MEMORY = /out of memory|allocation failed|failed to allocate|ERR_MEMORY_ALLOCATION_FAILED|heap limit|invalid array (buffer )?length|Cannot allocate|std::bad_alloc/i;

// ── Child process
// prlimit (util-linux) sets the data limit on itself, then execs node, so the
// limit applies to node itself, with no shell in between. If prlimit is
// missing or fails, the child never starts (fail closed: the PDF fails).
// detached: the child leads its own process group, so a kill reaches
// Tesseract too.
function spawnChild(workerUrl, limits, ocrCommand) {
  const args = JSON.stringify({
    maxPages: limits.maxPages,
    maxChars: limits.maxChars,
    options: PDF_OPTIONS,
    ocr: { command: ocrCommand, maxPages: limits.ocrMaxPages, dpi: limits.ocrDpi, pageTimeoutMs: limits.ocrPageTimeoutMs },
  });
  const bytes = limits.dataMb * 1024 * 1024;
  return spawn('prlimit', [
    `--data=${bytes}:${bytes}`, '--',
    process.execPath, `--max-old-space-size=${limits.heapMb}`, fileURLToPath(workerUrl), args,
  ], {
    env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin' },
    stdio: ['pipe', 'ignore', 'pipe', 'ipc'],
    serialization: 'advanced',
    detached: true,
  });
}

// Always the whole group: a Tesseract can outlive a node child that died.
function killGroup(child) {
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // ESRCH: the group has gone already
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}

function runChild(bytes, limits, workerUrl, ocrCommand) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let child = null;
    let stderr = '';
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child?.pid) killGroup(child);
      resolve(result);
    };
    const fail = (reason) => {
      // Already settled: this is the close of a child we stopped ourselves (after its result)
      if (settled) return;
      if (reason === 'timeout' || reason === 'memory') {
        logger.warn(`[trips/mail] pdf worker — reason=${reason}`);
      }
      finish({ ok: false, error: reason });
    };
    try {
      child = spawnChild(workerUrl, limits, ocrCommand);
    } catch {
      finish({ ok: false, error: 'broken' });
      return;
    }
    timer = setTimeout(() => fail('timeout'), limits.timeoutMs);
    child.stderr.setEncoding('latin1');
    child.stderr.on('data', (chunk) => {
      if (stderr.length < STDERR_KEEP) stderr = (stderr + chunk).slice(0, STDERR_KEEP);
    });
    // OCR starting: its own cap replaces the parse cap, from now.
    // The child reports a failed allocation it caught itself as memory too.
    child.on('message', (reply) => {
      if (reply?.phase === 'ocr') {
        if (settled) return;
        clearTimeout(timer);
        timer = setTimeout(() => fail('timeout'), limits.ocrTimeoutMs);
        return;
      }
      if (reply?.error === 'memory') fail('memory');
      else finish(reply);
    });
    // the child never started (prlimit missing, spawn refused): the code only
    child.once('error', (err) => {
      logger.warn(`[trips/mail] pdf child — start failed err=${err?.code ?? err?.name ?? 'Error'}`);
      fail('broken');
    });
    // No result: out of memory if it says so, or was killed by the kernel
    // (our own kill only comes after settling); else broken.
    // 'close' comes after stderr has ended, so all of it has been seen.
    child.once('close', (code, signal) => {
      if (settled) return;
      if (OUT_OF_MEMORY.test(stderr) || signal === 'SIGKILL') {
        fail('memory');
        return;
      }
      logger.warn(`[trips/mail] pdf child — exit code=${code ?? 'none'} signal=${signal ?? 'none'}`);
      fail('broken');
    });
    child.stdin.on('error', () => {});   // EPIPE if the child died first: its exit decides
    child.stdin.end(bytes);
  });
}

// ── Read one
export async function readPdf(bytes, limits = PDF_LIMITS, { workerUrl = WORKER_URL, ocrCommand = OCR_COMMAND } = {}) {
  // Checked and copied before any child starts, so bad input never leaves a
  // child waiting for bytes (and a false timeout), and the caller's buffer
  // can change meanwhile without effect.
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return { ok: false, error: 'broken' };
  const copy = Buffer.from(bytes);
  let reply;
  try {
    reply = await runChild(copy, limits, workerUrl, ocrCommand);
  } catch {
    reply = { ok: false, error: 'broken' };
  }
  if (!reply?.ok) return { ok: false, error: reply?.error ?? 'broken' };
  // The child cut the text already: a reply past the cap breaks that contract
  if (!Array.isArray(reply.pages) || !Number.isFinite(reply.total)) return { ok: false, error: 'broken' };
  const { text, cut: over } = pagesToText(reply.pages, limits.maxChars);
  if (over > 0 || reply.total < text.length) return { ok: false, error: 'broken' };
  const cut = reply.total - text.length;
  if (reply.total < MIN_TEXT_CHARS) return { ok: false, error: 'no-text' };
  return {
    ok: true,
    pages: reply.pages,
    pageCount: reply.pageCount,
    readPages: reply.pages.length,
    chars: text.length,
    cut,
    ...(reply.ocr ? { ocr: true, ocrPages: reply.ocrPages } : {}),
  };
}

// ── Read several
export async function readPdfs(pdfs, limits = PDF_LIMITS, opts = {}) {
  const results = [];
  const failed = {};
  for (const { bytes } of pdfs) {
    const result = await readPdf(bytes, limits, opts);
    if (result.ok) results.push(result);
    else failed[result.error] = (failed[result.error] ?? 0) + 1;
  }
  return {
    results,
    failed,
    pages: results.reduce((sum, r) => sum + r.readPages, 0),
    chars: results.reduce((sum, r) => sum + r.chars, 0),
    ocrPages: results.reduce((sum, r) => sum + (r.ocrPages ?? 0), 0),
  };
}

// ── Text for the reader
export function pdfText(result, maxChars = PDF_LIMITS.maxChars) {
  return pagesToText(result.pages, maxChars).text;
}
