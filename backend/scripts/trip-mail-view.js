#!/usr/bin/env node
// A redacted viewer for one forwarded trip email (#731, PR #764 round 6), for
// debugging extraction against real layouts. Dev only, print only, inside the
// dev backend container:
//
//   docker compose exec backend node scripts/trip-mail-view.js <trip_mail_log id> [--extract]
//
// It looks up the row's message_id in trip_mail_log and reads that one message
// through Graph (fetchMessage in utils/tripMailGraph.js: Mail.Read, one GET,
// never the folder listing, never a change to the mail). It prints, to stdout:
// the subject, the received time, the masked sender, then the body text
// exactly as the extractor gives it to the model, with a
// `--- model reads up to here ---` line at the budget cut (emailBudget: TRIPS_OLLAMA_CTX less the instructions).
// --extract also runs the real extractBookings (the local model, never
// Anthropic) and prints the model's reasoning (TRIPS_OLLAMA_THINK=on only),
// its raw reply (and the time-only leg dates question's, #768), the email's
// airport-code candidates, each booking (with its segments) and its review
// flags, and the extract log marker.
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
import { fetchMessage as graphFetchMessage } from '../utils/tripMailGraph.js';
import { emailAirportCodes } from '../utils/tripMailAirports.js';
import {
  extractBookings, askOllama, emailTextFor, scrubMarkers, ollamaSettings, emailBudget,
} from '../utils/tripMailExtract.js';

export const CUT_LINE = '--- model reads up to here ---';
const USAGE = 'usage: node scripts/trip-mail-view.js <trip_mail_log id> [--extract]';
const SENDER_MAX = 120;   // the same length the mail log keeps

/** { id, extract } from the arguments, or { error }. */
export function parseArgs(argv = []) {
  const flags = argv.filter((a) => a.startsWith('--'));
  const rest = argv.filter((a) => !a.startsWith('--'));
  if (flags.some((f) => f !== '--extract') || rest.length !== 1 || !UUID_RE.test(rest[0])) return { error: USAGE };
  return { id: rest[0], extract: flags.includes('--extract') };
}

// Dev only: DEPLOY_ENV=dev, and neither the env given nor the process itself
// points at prod (its database or NODE_ENV), whatever DEPLOY_ENV says
const PROD_DB = 'portfolio_prod';
const looksProd = (e) => e.DEPLOY_ENV === 'prod' || e.DB_NAME === PROD_DB || e.NODE_ENV === 'production';
const isDev = (env) => env.DEPLOY_ENV === 'dev' && !looksProd(env) && !looksProd(process.env);
const json = (v) => JSON.stringify(v, null, 2);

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
    const name = String(err?.name ?? 'Error').replace(/[^\w.-]/g, '').slice(0, 40) || 'Error';
    const code = err?.code != null ? ` code=${String(err.code).replace(/[^\w.-]/g, '').slice(0, 40)}` : '';
    printError(`[trip-mail-view] failed — err=${name}${code}`);
    return 1;
  }
}

async function view({
  argv, env = process.env, db, fetchMessage = graphFetchMessage, extract = extractBookings, ask = askOllama,
  print = console.log, printError,
}) {
  if (!isDev(env)) {
    printError(`[trip-mail-view] refused — dev only (needs DEPLOY_ENV=dev, and not DB_NAME=${PROD_DB} or NODE_ENV=production; DEPLOY_ENV=${env.DEPLOY_ENV ?? 'unset'})`);
    return 2;
  }
  const args = parseArgs(argv);
  if (args.error) {
    printError(args.error);
    return 1;
  }
  // The only way anything reaches the screen: redacted
  const out = (s = '') => print(redactText(s));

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
  out(`Characters: ${text.length} (the model reads the first ${budget})`);
  out('');
  out(text.slice(0, budget));
  out(CUT_LINE);
  if (text.length > budget) out(text.slice(budget));

  if (!args.extract) return 0;

  const { model, think, timeoutMs } = ollamaSettings(env);
  out('');
  out(`== Extract (model=${model} think=${think ? 'on' : 'off'} timeout_ms=${timeoutMs})`);
  // the model may be asked twice: the booking, then time-only legs' dates (#768)
  const replies = [];
  let modelError = null;
  const ollama = async (prompt) => {
    try {
      const reply = await ask(prompt, { env });
      replies.push(reply);
      return reply.response;
    } catch (err) {
      modelError = err?.name ?? 'Error';
      throw err;
    }
  };
  const result = await extract({ subject: msg.subject, html: msg.html, text: msg.text, receivedAt: msg.receivedDateTime }, { ollama, env });

  const tagFor = (i) => (i ? ' (leg dates question)' : '');
  for (const [i, reply] of replies.entries()) {
    if (reply.thinking) {
      out(`== Model reasoning${tagFor(i)}`);
      out(reply.thinking);
    }
    out(`== Model raw reply${tagFor(i)}`);
    out(reply.response);
  }
  if (modelError) {
    out(`== Model raw reply${tagFor(replies.length)}`);
    out(`(no reply: model error: ${modelError})`);
  } else if (!replies.length) {
    out('== Model raw reply');
    out(`(not asked: method=${result.method})`);
  }
  out('== Airport-code candidates in the email');
  out(json(emailAirportCodes(msg.subject, emailTextFor({ html: msg.html, text: msg.text }).slice(0, budget))));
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
