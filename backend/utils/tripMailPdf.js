/**
 * PDF attachments for the trips mail reader (#760): the sandbox around
 * pdfjs-dist. Each PDF is read in its own child process
 * (tripMailPdfWorker.js run by `node`), so a hostile or huge PDF costs one
 * failed attachment, never the backend:
 * - an OS data limit (`ulimit -d`, dataMb) caps all of the child's memory,
 *   ArrayBuffers and native allocations included (a worker thread's heap cap
 *   only sees the V8 heap: a deflated content stream of spaces grew the
 *   whole backend past 1.4 GB through one), plus `--max-old-space-size`;
 * - it is killed (SIGKILL) at the time cap;
 * - it gets a minimal environment (PATH only: never the backend's secrets),
 *   the bytes on stdin and one result back over IPC; its stdout is ignored
 *   and its stderr only scanned for out-of-memory, never logged.
 * PDFs are read from memory only: never written to disk, the database or a
 * log.
 *
 * readPdf(bytes, limits) → { ok: true, pages, pageCount, readPages, chars, cut }
 *                        | { ok: false, error } — never throws.
 * Failure reasons: encrypted, broken, timeout, memory, no-text (under 20
 * characters over all the pages read).
 * readPdfs(pdfs, limits) reads several one at a time, in order.
 * pdfText(result, maxChars) is a result's text for the booking reader.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { logger } from './logger.js';
import { pagesToText } from './tripMailPdfLines.js';

// ── Limits and options
// dataMb is the child's whole data limit (ulimit -d): node reserves most of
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

const MIN_TEXT_CHARS = 20;
const WORKER_URL = new URL('./tripMailPdfWorker.js', import.meta.url);
// The first bytes of the child's stderr, kept (never logged) to spot OOM: V8
// prints its out-of-memory line first, then GC traces and a stack.
const STDERR_KEEP = 16384;
// What V8, node and pdfjs print when an allocation fails. std::bad_alloc is
// the C++ runtime's own line: on a busy machine a native allocation can fail
// under the data limit before V8 prints anything (seen with the flate bomb).
const OUT_OF_MEMORY = /out of memory|allocation failed|failed to allocate|ERR_MEMORY_ALLOCATION_FAILED|heap limit|invalid array (buffer )?length|Cannot allocate|std::bad_alloc/i;

// ── Child process
// `ulimit -d` in sh, then exec node: the limit applies to node itself, and
// if ulimit fails the child never starts (fail closed). Arguments go through
// "$@", never into the script text.
function spawnChild(workerUrl, limits) {
  const args = JSON.stringify({ maxPages: limits.maxPages, options: PDF_OPTIONS });
  return spawn('sh', [
    '-c', 'ulimit -d "$1" && shift && exec "$@"', 'sh',
    String(limits.dataMb * 1024),
    process.execPath, `--max-old-space-size=${limits.heapMb}`, fileURLToPath(workerUrl), args,
  ], {
    env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin' },
    stdio: ['pipe', 'ignore', 'pipe', 'ipc'],
    serialization: 'advanced',
  });
}

function runChild(bytes, limits, workerUrl) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let child = null;
    let stderr = '';
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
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
      child = spawnChild(workerUrl, limits);
    } catch {
      finish({ ok: false, error: 'broken' });
      return;
    }
    timer = setTimeout(() => fail('timeout'), limits.timeoutMs);
    child.stderr.setEncoding('latin1');
    child.stderr.on('data', (chunk) => {
      if (stderr.length < STDERR_KEEP) stderr = (stderr + chunk).slice(0, STDERR_KEEP);
    });
    // The child reports a failed allocation it caught itself as memory too.
    child.once('message', (reply) => (reply?.error === 'memory' ? fail('memory') : finish(reply)));
    child.once('error', () => fail('broken'));
    // No result: out of memory if it says so, or was killed by the kernel
    // (our own kill only comes after settling); else broken.
    // 'close' comes after stderr has ended, so all of it has been seen.
    child.once('close', (code, signal) => {
      fail(OUT_OF_MEMORY.test(stderr) || signal === 'SIGKILL' ? 'memory' : 'broken');
    });
    child.stdin.on('error', () => {});   // EPIPE if the child died first: its exit decides
    child.stdin.end(bytes);
  });
}

// ── Read one
export async function readPdf(bytes, limits = PDF_LIMITS, { workerUrl = WORKER_URL } = {}) {
  // Checked and copied before any child starts, so bad input never leaves a
  // child waiting for bytes (and a false timeout), and the caller's buffer
  // can change meanwhile without effect.
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return { ok: false, error: 'broken' };
  const copy = Buffer.from(bytes);
  let reply;
  try {
    reply = await runChild(copy, limits, workerUrl);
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
