/**
 * The Trips mail check's real mail source (#731): the owner's Outlook folder
 * (TRIPS_MAIL_FOLDER, default "Trips", a child of Inbox) read through
 * Microsoft Graph with a Mail.Read token. Read only: it never moves, flags,
 * marks or changes mail. Used by utils/tripMailJob.js, which logs the
 * outcomes; this file logs only a paging cut-off.
 *
 * A Message is { internetMessageId, receivedDateTime, from (bare address),
 * subject, html | text, headers ([{ name, value }] in Graph's order), webLink
 * (Outlook on the web's link to it, unchecked: the job keeps only Outlook's own),
 * graphId (Graph's own message id, for its attachments), hasAttachments }.
 * Failures throw MailCheckError: code (Graph's error code, folder-not-found,
 * token-request-failed or the token error), status, and notConfigured when
 * the token can't read mail (no Mail.Read consent, or Graph 403 / 401
 * ErrorAccessDenied).
 *
 * fetchMessage(internetMessageId) reads one message the same way, for the
 * dev-only viewer (scripts/trip-mail-view.js): one GET, never the listing.
 *
 * fetchPdfAttachments(message) reads a message's PDF attachments (#760), read
 * only and in memory: it lists the attachments, keeps non-inline file
 * attachments that look like PDFs (selectPdfAttachments: at most
 * PDF_LIMITS.maxFiles, each at most maxBytes by its listed size), downloads
 * each with a running byte cap and checks it starts %PDF-. The mail check calls
 * it only after the sender check passes. An attachment's name is used only for
 * the .pdf test: never logged, returned or shown to the model; nothing here
 * logs its id either.
 */
import { logger } from './logger.js';
import { getGraphAccessToken } from './email.js';
import { PDF_LIMITS } from './tripMailPdf.js';

const LOG = '[trips/mail]';
const GRAPH = 'https://graph.microsoft.com/v1.0';
const PAGE_SIZE = 50;
const MAX_PAGES = 40;   // 2000 messages in 30 days is far past any real folder
const TIMEOUT_MS = 30_000;

export const MAIL_READ_SCOPE = 'https://graph.microsoft.com/Mail.Read';
// Token refusals that mean the refresh token can't have Mail.Read (no consent,
// revoked or expired): the owner must re-run the token script
const NO_CONSENT_ERRORS = ['invalid_grant', 'invalid_scope', 'unauthorized_client', 'consent_required', 'interaction_required'];

export class MailCheckError extends Error {
  constructor(code, { status = null, notConfigured: nc = false } = {}) {
    super(code);
    this.code = code;
    this.status = status;
    this.notConfigured = nc;
  }
}

// A Graph refusal as MailCheckError: Graph's error code, the status, and
// notConfigured when the token can't read mail
function graphError(res, body) {
  const code = String(body?.error?.code || 'none').slice(0, 60);
  const denied = res.status === 403 || (res.status === 401 && code === 'ErrorAccessDenied');
  return new MailCheckError(code, { status: res.status, notConfigured: denied });
}

async function graphGet(url, token, fetchImpl) {
  const res = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw graphError(res, body);
  return body;
}

const MESSAGE_FIELDS = ['id', 'internetMessageId', 'receivedDateTime', 'from', 'subject', 'body', 'internetMessageHeaders', 'webLink', 'hasAttachments'];

// A Mail.Read access token, or MailCheckError (notConfigured for the no-consent codes)
async function mailReadToken(getToken) {
  try {
    return await getToken(MAIL_READ_SCOPE);
  } catch (err) {
    const code = String(err?.message ?? '').split(':')[0].trim();
    throw new MailCheckError(NO_CONSENT_ERRORS.includes(code) ? code : 'token-request-failed', { notConfigured: NO_CONSENT_ERRORS.includes(code) });
  }
}

// A Graph message as the check uses it. from: the bare address (Ruling 17);
// headers: Graph's [{ name, value }] in Graph's order (newest first).
function toMessage(m) {
  const type = String(m.body?.contentType ?? '').toLowerCase();
  return {
    internetMessageId: m.internetMessageId ?? null,
    receivedDateTime: m.receivedDateTime ?? null,
    from: m.from?.emailAddress?.address ?? null,
    subject: m.subject ?? '',
    html: type === 'html' ? (m.body?.content ?? '') : null,
    text: type === 'text' ? (m.body?.content ?? '') : null,
    headers: Array.isArray(m.internetMessageHeaders) ? m.internetMessageHeaders : [],
    webLink: m.webLink ?? null,
    graphId: typeof m.id === 'string' && m.id ? m.id : null,
    hasAttachments: m.hasAttachments === true,
  };
}

/** The real source: the Trips folder under Inbox, read through Graph. */
export const graphMailSource = Object.freeze({
  async list({ since, env = process.env, fetchImpl = globalThis.fetch, getToken = getGraphAccessToken }) {
    const token = await mailReadToken(getToken);
    const name = String(env.TRIPS_MAIL_FOLDER || 'Trips').trim() || 'Trips';
    const filter = encodeURIComponent(`displayName eq '${name.replace(/'/g, "''")}'`);
    const folders = await graphGet(`${GRAPH}/me/mailFolders/inbox/childFolders?$filter=${filter}`, token, fetchImpl);
    const folderId = folders?.value?.[0]?.id;
    if (!folderId) throw Object.assign(new MailCheckError('folder-not-found'), { folder: name });

    const params = [
      `$filter=${encodeURIComponent(`receivedDateTime ge ${since.toISOString().replace(/\.\d{3}Z$/, 'Z')}`)}`,
      `$select=${MESSAGE_FIELDS.join(',')}`,
      `$top=${PAGE_SIZE}`,
    ].join('&');
    let url = `${GRAPH}/me/mailFolders/${encodeURIComponent(folderId)}/messages?${params}`;
    const messages = [];
    for (let page = 0; url && page < MAX_PAGES; page++) {
      const body = await graphGet(url, token, fetchImpl);
      messages.push(...(body.value ?? []).map(toMessage));
      url = body['@odata.nextLink'];
      // Only ever follow Graph's own links (the token goes with them)
      if (url && !url.startsWith(`${GRAPH}/`)) throw new MailCheckError('bad-next-link');
    }
    if (url) logger.warn(`${LOG} stopped paging — pages=${MAX_PAGES} reason=too-many-messages`);
    return messages;
  },

  /** The message's PDF attachments (fetchPdfAttachments); only after the sender check. */
  pdfAttachments(message, opts) {
    return fetchPdfAttachments(message, opts);
  },
});

/**
 * One message by its internetMessageId (trip_mail_log.message_id), read
 * through Graph with Mail.Read: a single GET of /me/messages filtered on the
 * id, with the check's own fields (the sender check's headers included).
 * Read only; never lists the folder. The Message, or MailCheckError
 * (no-message-id, message-not-found, Graph's code, or the token error).
 */
export async function fetchMessage(internetMessageId, { fetchImpl = globalThis.fetch, getToken = getGraphAccessToken } = {}) {
  const id = String(internetMessageId ?? '');
  if (!id) throw new MailCheckError('no-message-id');
  const token = await mailReadToken(getToken);
  const params = [
    `$filter=${encodeURIComponent(`internetMessageId eq '${id.replace(/'/g, "''")}'`)}`,
    `$select=${MESSAGE_FIELDS.join(',')}`,
    '$top=1',
  ].join('&');
  const body = await graphGet(`${GRAPH}/me/messages?${params}`, token, fetchImpl);
  const found = body?.value?.[0];
  if (!found) throw new MailCheckError('message-not-found');
  return toMessage(found);
}

// ── PDF attachments (#760)

const ATTACHMENT_FIELDS = 'id,name,contentType,size,isInline';
const FILE_ATTACHMENT = '#microsoft.graph.fileAttachment';
const ITEM_ATTACHMENT = '#microsoft.graph.itemAttachment';
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d];   // %PDF-

function countSkip(skipped, reason) {
  skipped[reason] = (skipped[reason] ?? 0) + 1;
}

/**
 * The attachments worth downloading, in Graph's order: non-inline file
 * attachments whose contentType is application/pdf or whose name ends .pdf
 * (the only use of the name), listed size at most limits.maxBytes, at most
 * limits.maxFiles of them. skipped counts the rest by reason: item (an
 * attached message), not-pdf (a reference attachment or another file type),
 * inline, too-big, over-count.
 */
export function selectPdfAttachments(list, limits = PDF_LIMITS) {
  const keep = [];
  const skipped = {};
  for (const a of Array.isArray(list) ? list : []) {
    const type = a?.['@odata.type'];
    const isPdf = String(a?.contentType ?? '').toLowerCase().split(';')[0].trim() === 'application/pdf'
      || /\.pdf$/i.test(String(a?.name ?? ''));
    if (type === ITEM_ATTACHMENT) countSkip(skipped, 'item');
    else if ((type && type !== FILE_ATTACHMENT) || !isPdf) countSkip(skipped, 'not-pdf');
    else if (a.isInline === true) countSkip(skipped, 'inline');
    else if (!(Number(a.size) <= limits.maxBytes)) countSkip(skipped, 'too-big');
    else if (keep.length >= limits.maxFiles) countSkip(skipped, 'over-count');
    else keep.push(a);
  }
  return { keep, skipped };
}

/** Whether the bytes start %PDF- (what the file says it is doesn't count). */
export function isPdfBytes(bytes) {
  return bytes instanceof Uint8Array && bytes.length >= PDF_MAGIC.length && PDF_MAGIC.every((b, i) => bytes[i] === b);
}

// One attachment's bytes, read chunk by chunk and given up past maxBytes (the
// stream is cancelled, so the rest is never downloaded): the bytes, or null
async function downloadCapped(url, token, fetchImpl, maxBytes) {
  const res = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw graphError(res, await res.json().catch(() => ({})));
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { bytes.set(c, at); at += c.byteLength; }
  return bytes;
}

/**
 * A message's PDF attachments, in memory: { pdfs: [{ bytes, index }], skipped:
 * { reason: count } }. index is the attachment's place in Graph's list (from
 * 0). No request at all for a message without attachments. Skip reasons are
 * selectPdfAttachments's, plus too-big for a download that runs past
 * limits.maxBytes and not-pdf for bytes that don't start %PDF-. Graph or token
 * failures throw MailCheckError.
 */
export async function fetchPdfAttachments(message, { fetchImpl = globalThis.fetch, getToken = getGraphAccessToken, limits = PDF_LIMITS } = {}) {
  if (!message?.hasAttachments || !message?.graphId) return { pdfs: [], skipped: {} };
  const token = await mailReadToken(getToken);
  const base = `${GRAPH}/me/messages/${encodeURIComponent(message.graphId)}/attachments`;
  const listed = await graphGet(`${base}?$select=${ATTACHMENT_FIELDS}`, token, fetchImpl);
  const list = Array.isArray(listed?.value) ? listed.value : [];
  const { keep, skipped } = selectPdfAttachments(list, limits);
  const pdfs = [];
  for (const a of keep) {
    const bytes = await downloadCapped(`${base}/${encodeURIComponent(String(a.id ?? ''))}/$value`, token, fetchImpl, limits.maxBytes);
    if (!bytes) countSkip(skipped, 'too-big');
    else if (!isPdfBytes(bytes)) countSkip(skipped, 'not-pdf');
    else pdfs.push({ bytes, index: list.indexOf(a) });
  }
  return { pdfs, skipped };
}
