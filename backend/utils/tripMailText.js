/**
 * The text the trips booking reader hands the local model (#760): the email's
 * body and the text of its PDF attachments, joined and cut to fit the model's
 * window (TRIPS_OLLAMA_CTX tokens, sent as num_ctx).
 *
 * The budget, in characters, is the window less the fixed instructions (at
 * about 3 characters a token, rounded up) and REPLY_RESERVE_TOKENS for the
 * reply, times 3. When the body and the PDFs fit, all of it is given. When
 * they don't, the body is sure of a quarter of the budget (or all of it, if
 * shorter) and the PDFs share the rest in order: the first takes what it
 * needs, the next what is left, and a PDF with no room left is cut whole.
 * Room the PDFs leave goes back to the body. What is left out is counted in
 * cutChars.
 * Each PDF comes after a header line, `=== Attachment N (PDF, P pages) ===`
 * (N from 1 in the order given, P the pages read), and a blank line sits
 * between parts; headers and separators count against the budget.
 * Marker look-alikes are scrubbed from the body and every PDF's text, so no
 * part can close the prompt's data block early.
 */

export const REPLY_RESERVE_TOKENS = 1500;

// Shared by the readers (utils/tripMailExtract.js, utils/tripMailTour.js), kept
// here so neither imports the other: the default title, the placeholder zone,
// and a zone source the owner should check with its reason (airport, city and
// start, an end that takes the start's zone, are trusted: not flagged)
export const NONE_TITLE = 'Forwarded booking';
export const NONE_ZONE = 'Europe/London';
export const ZONE_REASONS = { fallback: 'zone-fallback', country: 'zone-country', model: 'zone-model', offset: 'zone-offset' };
const CHARS_PER_TOKEN = 3;
const SEPARATOR = '\n\n';

// Marker look-alikes in the email are removed so it can't close the data block early
export const scrubMarkers = (s) => String(s ?? '').replace(/<<<\s*EMAIL_(START|END)\s*>>>/gi, '[removed]');

// The prompt's data block: the email sits between these two marker lines
export const EMAIL_START = '<<<EMAIL_START>>>';
export const EMAIL_END = '<<<EMAIL_END>>>';

/** The email as delimited data for a model question: markers scrubbed, the text cut at budget characters. */
export function emailBlock({ subject, text, budget }) {
  const email = `Subject: ${scrubMarkers(subject)}\n\n${scrubMarkers(text).slice(0, budget)}`;
  return `${EMAIL_START}\n${email}\n${EMAIL_END}\n`;
}

// ── The budget

/** Characters of email and PDF text that fit a window of ctx tokens beside instructionChars of instructions (never below 0). */
export function textBudget(ctx, instructionChars) {
  const tokens = ctx - Math.ceil(instructionChars / CHARS_PER_TOKEN) - REPLY_RESERVE_TOKENS;
  return Math.max(0, Math.floor(tokens * CHARS_PER_TOKEN));
}

// ── The combined text

const attachmentHeader = (n, pages) => `=== Attachment ${n} (PDF, ${pages} pages) ===`;

/**
 * The body, then each PDF under its header, within budget characters.
 * pdfs: [{ text, pages }] in order. Returns { text, bodyChars, pdfChars
 * (PDF text given, headers not counted), cutChars (body and PDF text left out) }.
 */
export function readerText({ bodyText, pdfs = [], budget }) {
  const body = scrubMarkers(bodyText);
  if (!pdfs.length) {
    const text = body.slice(0, budget);
    return { text, bodyChars: text.length, pdfChars: 0, cutChars: body.length - text.length };
  }
  const parts = pdfs.map((pdf, i) => ({ header: `${attachmentHeader(i + 1, pdf.pages)}\n`, text: scrubMarkers(pdf.text) }));
  const whole = [body, ...parts.map((p) => p.header + p.text)].filter(Boolean).join(SEPARATOR);
  if (whole.length <= budget) {
    const pdfChars = parts.reduce((sum, p) => sum + p.text.length, 0);
    return { text: whole, bodyChars: body.length, pdfChars, cutChars: 0 };
  }

  // the body's sure share; the PDFs fill in after it, in order
  const bodyMin = Math.min(body.length, Math.floor(budget / 4));
  let pdfPart = '';
  let pdfChars = 0;
  let cutChars = 0;
  for (const part of parts) {
    const lead = (body || pdfPart ? SEPARATOR : '') + part.header;
    const room = budget - bodyMin - pdfPart.length - lead.length;
    // no room for any of its text: cut whole, header and all
    if (room <= 0) {
      cutChars += part.text.length;
      continue;
    }
    const given = part.text.slice(0, room);
    pdfPart += lead + given;
    pdfChars += given.length;
    cutChars += part.text.length - given.length;
  }
  // room the PDFs left goes back to the body
  const kept = body.slice(0, Math.max(bodyMin, budget - pdfPart.length));
  cutChars += body.length - kept.length;
  return { text: kept + pdfPart, bodyChars: kept.length, pdfChars, cutChars };
}

const HEADER_LINE_RE = /^=== Attachment \d+ \(PDF, \d+ pages\) ===$/gm;

/** The text with readerText's attachment header lines blanked (their words, like PDF, are never the email's). */
export function withoutHeaders(text) {
  return String(text ?? '').replace(HEADER_LINE_RE, '');
}

// The first attachment's header where readerText put it: at the start, or after a blank line
const FIRST_HEADER_RE = /(?:^|\n\n)=== Attachment 1 \(PDF, \d+ pages\) ===\n/;

/** The body part of readerText's text (everything before the first attachment header). */
export function readerBody(text) {
  const s = String(text ?? '');
  const at = s.search(FIRST_HEADER_RE);
  return at === -1 ? s : s.slice(0, at);
}
