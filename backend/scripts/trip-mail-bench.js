#!/usr/bin/env node
// The trip mail reader's benchmark (#760): re-reads the emails of the
// bookings the owner accepted and scores the reader against them as they are
// now. Dev only, print only, counts only, inside the dev backend container:
//
//   docker compose exec backend node scripts/trip-mail-bench.js [--ctx 4096,8192,16384] [--no-pdf] [--no-focus] [--log <id>] [--reader single|multipass] [--detail N]
//
// The answer key (loadKey: KEY_SQL in utils/tripMailBench.js) is every
// confirmed booking from an email in trip_mail_log, with its segments;
// drafts and hand-entered bookings never. Each email is read through Graph
// once (fetchMessage, then fetchPdfAttachments and readPdfs unless --no-pdf:
// in memory only), then, for each --ctx value (default: the window in force, the
// Settings page's else TRIPS_OLLAMA_CTX, #772), run
// through the real extractBookings with TRIPS_OLLAMA_CTX set to it (the local
// model, never Anthropic) and scored (utils/tripMailBench.js). The model is
// given each PDF's travel blocks (utils/tripMailPdfFocus.js) as in the mail
// check; --no-focus gives it each PDF whole, to compare. --reader multipass
// (the default) reads as the mail check does, with the focused passes
// (#776, utils/tripMailPasses.js; a day question's own window reaches the
// model for that call); --reader single is PR 1's reader (passes: false),
// to compare. --detail N (the email's number in the run) adds, after that
// email's line, its detail lines (detailLines in utils/tripMailBench.js): the
// marker's count tokens (passes run, fields filled, flight blocks, dates
// counted), then per booking and segment pair their positions, the scored
// field NAMES right/wrong/missing/extra and the segment's review flags as
// field:reason. Names, positions and counts only, never a value. Nothing is
// saved: the filing code is never called.
//
// It prints counts only, the same whatever is in the mailbox: one line per
// email, numbered in run order (`#3 method=model pdfs=1 bookings 1/1 segments
// 2/2 fields 21/24 s=14.2`; ` pdf_fail=1` after pdfs=N when its attachments
// couldn't be fetched or read, and it was scored on the body alone), the
// totals per field and overall, then `ctx=N s_per_email=X
// gpu=full|partial|unknown` (Ollama's /api/ps: whether the model in use is
// all in VRAM). Never a subject, body, value, reference,
// place, date, title or log id; an error prints its name and code only. The
// logger is silenced for the run so the extractor's own lines don't show.
// Refused (exit 2) off dev, like the viewer (scripts/devOnly.js). Exit 0
// scored, 1 usage, an empty key or any email that failed (its message couldn't
// be read, or the reader threw).
import { pathToFileURL } from 'node:url';
import { UUID_RE } from '../utils/uuid.js';
import { fetchMessage as graphFetchMessage, fetchPdfAttachments } from '../utils/tripMailGraph.js';
import { readPdfs } from '../utils/tripMailPdf.js';
import {
  extractBookings, askOllama, ollamaSettings, OLLAMA_CTX_MIN, OLLAMA_CTX_MAX,
} from '../utils/tripMailExtract.js';
import { bookingsWithSegments } from '../utils/trips.js';
import { readTripsModelEnv } from '../utils/tripsModelSettings.js';
import {
  KEY_SQL, groupKey, scoreEmail, emptyTotal, addScores, formatEmailLine, formatTotals, detailLines,
} from '../utils/tripMailBench.js';
// Dev only (DEPLOY_ENV=dev, never a prod database or NODE_ENV=production)
import { isDev, refusedLine, errorSummary } from './devOnly.js';

const SCRIPT = 'trip-mail-bench';
const USAGE = `usage: node scripts/${SCRIPT}.js [--ctx N[,N…]] [--no-pdf] [--no-focus] [--log <trip_mail_log id>] [--reader single|multipass] [--detail N]`;
const READERS = ['single', 'multipass'];
const PS_TIMEOUT_MS = 5000;

/** { ctx: number[] | null, pdf, focus, logId, reader, detail (an email number or null) } from the arguments, or { error }. */
export function parseArgs(argv = []) {
  const out = { ctx: null, pdf: true, focus: true, logId: null, reader: 'multipass', detail: null };
  const bad = { error: USAGE };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--no-pdf') {
      out.pdf = false;
      continue;
    }
    if (a === '--no-focus') {
      out.focus = false;
      continue;
    }
    if (!['--ctx', '--log', '--reader', '--detail'].includes(a) || i + 1 >= argv.length) return bad;
    const v = argv[++i];
    if (a === '--ctx') {
      const values = v.split(',');
      if (!values.every((x) => /^\d+$/.test(x) && Number(x) >= OLLAMA_CTX_MIN && Number(x) <= OLLAMA_CTX_MAX)) return bad;
      out.ctx = values.map(Number);
    } else if (a === '--detail') {
      if (!/^[1-9]\d{0,3}$/.test(v)) return bad;
      out.detail = Number(v);
    } else if (a === '--log') {
      if (!UUID_RE.test(v)) return bad;
      out.logId = v;
    } else {
      if (!READERS.includes(v)) return bad;
      out.reader = v;
    }
  }
  return out;
}

/** The answer key, one entry per email in log order: [{ logId, messageId, bookings (with segments) }]. */
export async function loadKey(db, { logId = null } = {}) {
  const { rows } = await db.query(KEY_SQL, [logId]);
  const withSegments = await bookingsWithSegments(rows, db);
  return groupKey(withSegments);
}

// Whether Ollama keeps the model all on the GPU: full, partial, or unknown
// (any error, or the model not loaded)
async function gpuState(env, fetchImpl) {
  try {
    const { host, model } = ollamaSettings(env);
    const res = await fetchImpl(`${host}/api/ps`, { signal: AbortSignal.timeout(PS_TIMEOUT_MS) });
    if (!res.ok) return 'unknown';
    const body = await res.json();
    const names = model.includes(':') ? [model] : [model, `${model}:latest`];
    const loaded = (body?.models ?? []).find((m) => names.includes(m?.name) || names.includes(m?.model));
    if (!loaded || !Number.isFinite(loaded.size) || !Number.isFinite(loaded.size_vram)) return 'unknown';
    return loaded.size_vram >= loaded.size ? 'full' : 'partial';
  } catch {
    return 'unknown';
  }
}

/**
 * The benchmark. Everything is injected so the test needs no Graph, database
 * or model. Returns the exit code. Never throws: an unexpected error prints
 * only its name and code, and exits 1.
 */
export async function runBench(opts) {
  const printError = opts.printError ?? console.error;
  try {
    return await bench({ ...opts, printError });
  } catch (err) {
    printError(`[${SCRIPT}] failed — ${errorSummary(err)}`);
    return 1;
  }
}

async function bench({
  argv, env = process.env, db, fetchMessage = graphFetchMessage, fetchPdfs = fetchPdfAttachments,
  readPdfsImpl = readPdfs, extract = extractBookings, ask = askOllama, fetchImpl = globalThis.fetch,
  now = () => performance.now(), print = console.log, printError, readModelEnv = readTripsModelEnv,
}) {
  if (!isDev(env)) {
    printError(refusedLine(SCRIPT, env));
    return 2;
  }
  const args = parseArgs(argv);
  if (args.error) {
    printError(args.error);
    return 1;
  }
  // the model settings as the mail check reads them: the Settings page's, else TRIPS_OLLAMA_* (#772)
  env = await readModelEnv(db, env);
  const key = await loadKey(db, { logId: args.logId });
  if (!key.length) {
    printError(`[${SCRIPT}] no accepted email bookings to score`);
    return 1;
  }

  let failed = false;
  // Each email read once, whatever the number of windows: { email, pdfs } or { error }
  const emails = new Map();
  const load = async (entry) => {
    if (emails.has(entry.logId)) return emails.get(entry.logId);
    let loaded;
    try {
      const msg = await fetchMessage(entry.messageId);
      let pdfs = [];
      let pdfFail = 0;
      if (args.pdf) {
        // Attachments that can't be fetched or read: scored on the body
        // alone, as the mail check does, and counted (pdf_fail=1)
        try {
          const fetched = await fetchPdfs(msg);
          if (fetched.pdfs.length) pdfs = (await readPdfsImpl(fetched.pdfs)).results;
        } catch {
          pdfs = [];
          pdfFail = 1;
        }
      }
      loaded = { pdfFail, email: { subject: msg.subject, html: msg.html, text: msg.text, receivedAt: msg.receivedDateTime, pdfs } };
    } catch (err) {
      loaded = { error: err };
    }
    emails.set(entry.logId, loaded);
    return loaded;
  };

  for (const ctx of args.ctx ?? [ollamaSettings(env).ctx]) {
    const ctxEnv = { ...env, TRIPS_OLLAMA_CTX: String(ctx) };
    // a pass's own window (the day questions' num_ctx) for that call only, as extractBookings' default
    const ollama = async (prompt, { ctx: callCtx } = {}) => (await ask(prompt, { env: callCtx ? { ...ctxEnv, TRIPS_OLLAMA_CTX: String(callCtx) } : ctxEnv })).response;
    const total = emptyTotal();
    let seconds = 0;
    let scored = 0;
    for (const [i, entry] of key.entries()) {
      const n = i + 1;
      try {
        const loaded = await load(entry);
        if (loaded.error) throw loaded.error;
        const started = now();
        const result = await extract(loaded.email, { ollama, env: ctxEnv, focus: args.focus, passes: args.reader === 'multipass' });
        const took = (now() - started) / 1000;
        const predicted = (result.bookings ?? []).map((b) => b.booking);
        const score = scoreEmail(predicted, entry.bookings);
        addScores(total, score);
        seconds += took;
        scored++;
        print(formatEmailLine(n, {
          method: result.method, pdfs: loaded.email.pdfs.length, pdfFail: loaded.pdfFail, score, seconds: took,
        }));
        if (args.detail === n) for (const line of detailLines(result.bookings ?? [], entry.bookings, result.marker)) print(line);
      } catch (err) {
        failed = true;
        printError(`#${n} failed — ${errorSummary(err)}`);
      }
    }
    for (const line of formatTotals(total)) print(line);
    print(`ctx=${ctx} s_per_email=${(scored ? seconds / scored : 0).toFixed(1)} gpu=${await gpuState(ctxEnv, fetchImpl)}`);
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // The pool only when run: the guard has already passed by the time it's used
  let code = 1;
  let pool;
  try {
    const { logger } = await import('../utils/logger.js');
    logger.level = 'silent';
    ({ pool } = await import('../db/pool.js'));
    code = await runBench({ argv: process.argv.slice(2), db: pool });
  } catch (err) {
    console.error(`[${SCRIPT}] failed — ${errorSummary(err)}`);
  } finally {
    await pool?.end().catch(() => {});
  }
  process.exit(code);
}
