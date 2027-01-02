#!/usr/bin/env node
// A redacted viewer for one forwarded trip email (#731, PR #764 round 6), for
// debugging extraction against real layouts. Dev only, print only, inside the
// dev backend container:
//
//   docker compose exec backend node scripts/trip-mail-view.js <trip_mail_log id> [--extract] [--pdf]
//
// It looks up the row's message_id in trip_mail_log and reads that one message
// through Graph (fetchMessage in utils/tripMailGraph.js: Mail.Read, one GET,
// never the folder listing, never a change to the mail). It prints, to stdout:
// the subject, the received time, the masked sender, then the body text
// exactly as the extractor gives it to the model, with a
// `--- model reads up to here ---` line at the budget cut (emailBudget: TRIPS_OLLAMA_CTX less the instructions).
// --pdf (#760) also fetches the message's PDF attachments (fetchPdfAttachments:
// in memory only) and reads them (readPdfs, the sandboxed reader): counts of
// found, read, pages and characters, one `Attachment skipped — reason=… count=N`
// line per skip or failure reason (never a name), the combined text's split
// (`Model text: body=N pdf=N cut=N budget=N`, readerText over the text the
// model is given), `Focus: focus=K/N` (travel blocks kept / total,
// utils/tripMailPdfFocus.js: the model is given only a PDF's kept blocks, or
// the whole PDF when none is kept), then the body and each PDF whole, with its
// structure: `=== Attachment N (PDF, R of P pages read, C chars) ===` (with
// ` (scanned, OCR)` before the closing `===` when it was read by OCR),
// `--- page N ---` per page, a heading line prefixed `# ` with its size
// relative to the page's body text (`[1.6×]`), `[kept]` after the first line
// of each kept block, and the cut line wherever the model stops reading a
// part (after everything when it all fits). A PDF with kept blocks gets no
// cut line inside it (the model reads its kept blocks, not the pages in
// order): when the budget cuts its kept text, a
// `--- the model reads N of the M chars of the [kept] blocks ---` line follows it.
// An attachment fetch failure prints its code only and the body still shows.
// --extract also runs the real extractBookings (the local model, never
// Anthropic) and prints the model's reasoning (TRIPS_OLLAMA_THINK=on only),
// its raw reply, each labelled by the question it answers (single question,
// leg dates question #768, flights pass, items pass, day N #776; a model
// error shown by kind in its place; day questions sent at their own
// num_ctx as in the mail check), the email's
// airport-code candidates, each booking (with its segments) and its review
// flags, and the extract log marker; with --pdf it is given the PDFs too.
//
// Everything printed goes through redactText (utils/redactText.js): email
// addresses, phone, card and account numbers and URL queries are masked;
// names, references and addresses are not. Nothing is written to a file, the
// logger or anywhere else. Refused (exit 2) unless DEPLOY_ENV=dev (the same
// rule as the mail check's test source), and always when DB_NAME is
// portfolio_prod or NODE_ENV=production, whatever DEPLOY_ENV says. Exit 0
// shown, 1 not found or failed; an unexpected error prints only its name and
// code (never its message or stack, which could quote the mail).
import { pathToFileURL } from 'node:url';
import { redactText } from '../utils/redactText.js';
import { UUID_RE } from '../utils/uuid.js';
import { fetchMessage as graphFetchMessage, fetchPdfAttachments } from '../utils/tripMailGraph.js';
import { readPdfs, pdfText } from '../utils/tripMailPdf.js';
import { readerText } from '../utils/tripMailText.js';
import { focusPdf } from '../utils/tripMailPdfFocus.js';
import { emailAirportCodes } from '../utils/tripMailAirports.js';
import { LEG_DATES_INSTRUCTIONS } from '../utils/tripMailLegDates.js';
import { FLIGHTS_QUESTION } from '../utils/tripMailPassFlights.js';
import { ITEMS_QUESTION } from '../utils/tripMailPassItems.js';
import { DAY_QUESTION } from '../utils/tripMailTour.js';
import {
  extractBookings, askOllama, emailTextFor, scrubMarkers, ollamaSettings, emailBudget,
} from '../utils/tripMailExtract.js';
// Dev only (DEPLOY_ENV=dev, never a prod database or NODE_ENV=production)
import { readTripsModelSettings, tripsModelEnv } from '../utils/tripsModelSettings.js';
import { isDev, refusedLine, safeCode, errorSummary } from './devOnly.js';

export const CUT_LINE = '--- model reads up to here ---';
const USAGE = 'usage: node scripts/trip-mail-view.js <trip_mail_log id> [--extract] [--pdf]';
const FLAGS = ['--extract', '--pdf'];
const SENDER_MAX = 120;   // the same length the mail log keeps

/** { id, extract, pdf } from the arguments, or { error }. */
export function parseArgs(argv = []) {
  const flags = argv.filter((a) => a.startsWith('--'));
  const rest = argv.filter((a) => !a.startsWith('--'));
  if (flags.some((f) => !FLAGS.includes(f)) || rest.length !== 1 || !UUID_RE.test(rest[0])) return { error: USAGE };
  return { id: rest[0], extract: flags.includes('--extract'), pdf: flags.includes('--pdf') };
}

const json = (v) => JSON.stringify(v, null, 2);

// ── PDF attachments (#760)

/**
 * The message's PDFs, read: { results (readPdfs' ok results), lines (counts
 * and reasons to print) }. Never throws: a fetch failure is one line, code only.
 */
async function loadPdfs(msg, { fetchPdfs, readPdfsImpl }) {
  let fetched;
  try {
    fetched = await fetchPdfs(msg);
  } catch (err) {
    // never the error's message: Graph's own text could quote the mail
    return { results: [], lines: [`Attachments not read — code=${safeCode(err?.code ?? err?.name ?? 'error') || 'error'}`] };
  }
  const read = fetched.pdfs.length ? await readPdfsImpl(fetched.pdfs) : { results: [], failed: {}, pages: 0, chars: 0 };
  const lines = [`PDFs: found=${fetched.pdfs.length} read=${read.results.length} pages=${read.pages} chars=${read.chars}`];
  for (const [reason, n] of [...Object.entries(fetched.skipped ?? {}), ...Object.entries(read.failed ?? {})]) {
    lines.push(`Attachment skipped — reason=${safeCode(reason)} count=${n}`);
  }
  return { results: read.results, lines };
}

// How much of each PDF's text readerText gave the model: after the body it
// kept, each given PDF follows its header line; its given text is the
// longest prefix of its own (scrubbed) text found there. 0 when cut whole.
function givenChars(reader, texts, results) {
  let at = reader.bodyChars;
  return texts.map((text, i) => {
    const header = `=== Attachment ${i + 1} (PDF, ${results[i].readPages} pages) ===\n`;
    const found = reader.text.indexOf(header, at);
    if (found === -1) return 0;
    const start = found + header.length;
    let n = 0;
    while (n < text.length && reader.text[start + n] === text[n]) n++;
    at = start + n;
    return n;
  });
}

// One PDF's pages and lines, with the cut line where the model stops (given
// characters into pagesToText's text: lines joined by \n, pages with text by
// \n\n) and [kept] after the first line of each kept block (keptFirst)
function pdfLines(result, n, given, keptFirst = new Set()) {
  const scanned = result.ocr ? ' (scanned, OCR)' : '';
  const out = [`=== Attachment ${n} (PDF, ${result.readPages} of ${result.pageCount} pages read, ${result.chars} chars)${scanned} ===`];
  let pos = 0;
  let first = true;
  let cutShown = false;
  const cutAt = (len) => {
    if (cutShown || pos + len <= given) return null;
    cutShown = true;
    return Math.max(0, given - pos);
  };
  for (const page of result.pages) {
    out.push(`--- page ${page.number} ---`);
    if (!page.lines.length) {
      out.push('(no text)');
      continue;
    }
    if (!first) pos += 2;
    page.lines.forEach((l, i) => {
      if (i) pos += 1;
      const k = cutAt(l.text.length);
      if (k === 0) out.push(CUT_LINE);
      const mark = l.heading ? '# ' : '';
      const size = `${l.heading ? ` [${l.size}×]` : ''}${keptFirst.has(l) ? ' [kept]' : ''}`;
      if (k > 0) {
        out.push(`${mark}${l.text.slice(0, k)}`, CUT_LINE, `${l.text.slice(k)}${size}`);
      } else {
        out.push(`${mark}${l.text}${size}`);
      }
      pos += l.text.length;
    });
    first = false;
  }
  return { lines: out, cut: cutShown };
}

/**
 * The viewer. Everything is injected so the test needs no Graph, database or
 * model. Returns the exit code. Never throws: an unexpected error prints
 * only its name and code, and exits 1.
 */
export async function runView(opts) {
  const printError = opts.printError ?? console.error;
  try {
    return await view({ ...opts, printError });
  } catch (err) {
    printError(`[trip-mail-view] failed — ${errorSummary(err)}`);
    return 1;
  }
}

async function view({
  argv, env = process.env, db, fetchMessage = graphFetchMessage, extract = extractBookings, ask = askOllama,
  fetchPdfs = fetchPdfAttachments, readPdfsImpl = readPdfs, print = console.log, printError,
  readModelEnv = async (d, e) => tripsModelEnv(e, await readTripsModelSettings(d, e)),
}) {
  if (!isDev(env)) {
    printError(refusedLine('trip-mail-view', env));
    return 2;
  }
  const args = parseArgs(argv);
  if (args.error) {
    printError(args.error);
    return 1;
  }
  // The only way anything reaches the screen: redacted
  const out = (s = '') => print(redactText(s));
  // the model settings as the mail check reads them: the Settings page's, else TRIPS_OLLAMA_* (#772);
  // a database error ends the run like any other (exit 1, its name and code only)
  env = await readModelEnv(db, env);

  const { rows } = await db.query('SELECT message_id, outcome FROM trip_mail_log WHERE id = $1', [args.id]);
  if (!rows.length) {
    printError(`[trip-mail-view] no trip_mail_log row with id ${args.id}`);
    return 1;
  }
  let msg;
  try {
    msg = await fetchMessage(rows[0].message_id);
  } catch (err) {
    // never the error's message: Graph's own text could quote the mail
    printError(`[trip-mail-view] could not read the message — code=${err?.code ?? err?.name ?? 'error'} status=${err?.status ?? 'none'}`);
    return 1;
  }

  out(`Log row: ${args.id} (outcome ${rows[0].outcome})`);
  out(`Subject: ${msg.subject ?? ''}`);
  out(`Received: ${msg.receivedDateTime ?? 'unknown'}`);
  // redacted like the body ([email]), then cut, so a cut never splits an address
  out(`From: ${redactText(String(msg.from ?? '')).slice(0, SENDER_MAX)}`);
  out(`Body: ${msg.html != null ? 'HTML, as plain text' : 'plain text'}`);

  const text = scrubMarkers(emailTextFor({ html: msg.html, text: msg.text }));
  const budget = emailBudget(env);
  let pdfs = [];
  let seenText = emailTextFor({ html: msg.html, text: msg.text }).slice(0, budget);
  if (!args.pdf) {
    out(`Characters: ${text.length} (the model reads the first ${budget})`);
    out('');
    out(text.slice(0, budget));
    out(CUT_LINE);
    if (text.length > budget) out(text.slice(budget));
  } else {
    const loaded = await loadPdfs(msg, { fetchPdfs, readPdfsImpl });
    pdfs = loaded.results;
    for (const l of loaded.lines) out(l);
    // the model is given each PDF's travel blocks (extractBookings); the checks read the PDFs whole
    const focused = pdfs.map((r) => focusPdf(r));
    const texts = focused.map((f) => scrubMarkers(f.text));
    const reader = readerText({ bodyText: text, pdfs: pdfs.map((r, i) => ({ text: texts[i], pages: r.readPages })), budget });
    // the checks' text: the body and every PDF whole, never cut at the budget (as extractBookings)
    seenText = readerText({ bodyText: text, pdfs: pdfs.map((r) => ({ text: pdfText(r), pages: r.readPages })), budget: Infinity }).text;
    out(`Characters: ${text.length} (the body; the model reads ${budget} of body and PDFs together)`);
    out(`Model text: body=${reader.bodyChars} pdf=${reader.pdfChars} cut=${reader.cutChars} budget=${budget}`);
    const kept = focused.reduce((n, f) => n + f.kept, 0);
    const blocks = focused.reduce((n, f) => n + f.blocks, 0);
    out(`Focus: focus=${kept}/${blocks} (the model reads a PDF's [kept] blocks, or all of one with none kept)`);
    out('');
    out(text.slice(0, reader.bodyChars));
    let cutShown = text.length > reader.bodyChars;
    if (cutShown) {
      out(CUT_LINE);
      out(text.slice(reader.bodyChars));
    }
    const given = givenChars(reader, texts, pdfs);
    for (const [i, r] of pdfs.entries()) {
      out('');
      if (focused[i].kept) {
        // the model reads the kept blocks only: no cut line inside the whole PDF
        const keptFirst = new Set(focused[i].keptBlocks.map((b) => b.lines[0]));
        for (const l of pdfLines(r, i + 1, Infinity, keptFirst).lines) out(l);
        if (given[i] < texts[i].length) {
          out(`--- the model reads ${given[i]} of the ${texts[i].length} chars of the [kept] blocks ---`);
          cutShown = true;
        }
        continue;
      }
      // a part is cut when the model reads less than its whole text (the
      // reader's 60,000-character cap included); one cut line per cut part
      const shown = pdfLines(r, i + 1, given[i] < r.chars + r.cut ? given[i] : Infinity);
      for (const l of shown.lines) out(l);
      cutShown ||= shown.cut;
    }
    if (!cutShown) out(CUT_LINE);
  }

  if (!args.extract) return 0;

  const { model, think, timeoutMs, ctx } = ollamaSettings(env);
  out('');
  out(`== Extract (model=${model} think=${think ? 'on' : 'off'} timeout_ms=${timeoutMs} ctx=${ctx} settings=${env.TRIPS_OLLAMA_SETTINGS === 'saved' ? 'saved' : 'env'})`);
  // the model may be asked several times: the single question, time-only
  // legs' dates (#768), then the focused passes (#776); each call is kept in
  // order with the question it answers, a model error in its place (the
  // passes carry on after a single-question error)
  const calls = [];
  let dayN = 0;
  const questionOf = (prompt) => {
    if (prompt.startsWith(LEG_DATES_INSTRUCTIONS)) return 'leg dates question';
    if (prompt.startsWith(FLIGHTS_QUESTION)) return 'flights pass';
    if (prompt.startsWith(ITEMS_QUESTION)) return 'items pass';
    if (prompt.startsWith(DAY_QUESTION)) return `day ${++dayN}`;
    return 'single question';
  };
  // a pass's own window (the day questions' num_ctx) for that call only, as the mail check and the bench
  const ollama = async (prompt, { ctx: callCtx } = {}) => {
    const call = { question: questionOf(prompt) };
    calls.push(call);
    try {
      call.reply = await ask(prompt, { env: callCtx ? { ...env, TRIPS_OLLAMA_CTX: String(callCtx) } : env });
      return call.reply.response;
    } catch (err) {
      call.error = err?.name ?? 'Error';
      throw err;
    }
  };
  const email = { subject: msg.subject, html: msg.html, text: msg.text, receivedAt: msg.receivedDateTime };
  if (args.pdf) email.pdfs = pdfs;
  const result = await extract(email, { ollama, env });

  for (const { question, reply, error } of calls) {
    if (reply?.thinking) {
      out(`== Model reasoning (${question})`);
      out(reply.thinking);
    }
    out(`== Model raw reply (${question})`);
    out(error ? `(no reply: model error: ${error})` : reply.response);
  }
  if (!calls.length) {
    out('== Model raw reply');
    out(`(not asked: method=${result.method})`);
  }
  out(`== Airport-code candidates in the email${args.pdf ? ' and PDFs' : ''}`);
  out(json(emailAirportCodes(msg.subject, seenText)));
  const bookings = result.bookings ?? [];
  out(`== Bookings (method=${result.method}, ${bookings.length})`);
  for (const [i, { booking, flags }] of bookings.entries()) {
    out(`-- Booking ${i + 1} of ${bookings.length}`);
    out(json(booking));
    out('-- Review flags (booking, then each segment)');
    out(json(flags ?? { booking: [], segments: [] }));
  }
  out('== Log marker');
  out(result.marker ?? '');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // The pool only when run: the guard has already passed by the time it's used
  let code = 1;
  let pool;
  try {
    ({ pool } = await import('../db/pool.js'));
    code = await runView({ argv: process.argv.slice(2), db: pool });
  } catch (err) {
    console.error(`[trip-mail-view] failed — err=${err?.name ?? 'Error'}`);
  } finally {
    await pool?.end().catch(() => {});
  }
  process.exit(code);
}
