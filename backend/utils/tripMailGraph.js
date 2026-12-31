/**
 * The Trips mail check's real mail source (#731): the owner's Outlook folder
 * (TRIPS_MAIL_FOLDER, default "Trips", a child of Inbox) read through
 * Microsoft Graph with a Mail.Read token. Read only: it never moves, flags,
 * marks or changes mail. Used by utils/tripMailJob.js, which logs the
 * outcomes; this file logs only a paging cut-off.
 *
 * A Message is { internetMessageId, receivedDateTime, from (bare address),
 * subject, html | text, headers ([{ name, value }] in Graph's order), webLink
 * (Outlook on the web's link to it, unchecked: the job keeps only Outlook's own) }.
 * Failures throw MailCheckError: code (Graph's error code, folder-not-found,
 * token-request-failed or the token error), status, and notConfigured when
 * the token can't read mail (no Mail.Read consent, or Graph 403 / 401
 * ErrorAccessDenied).
 *
 * fetchMessage(internetMessageId) reads one message the same way, for the
 * dev-only viewer (scripts/trip-mail-view.js): one GET, never the listing.
 */
import { logger } from './logger.js';
import { getGraphAccessToken } from './email.js';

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

async function graphGet(url, token, fetchImpl) {
  const res = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const code = String(body?.error?.code || 'none').slice(0, 60);
    const denied = res.status === 403 || (res.status === 401 && code === 'ErrorAccessDenied');
    throw new MailCheckError(code, { status: res.status, notConfigured: denied });
  }
  return body;
}

const MESSAGE_FIELDS = ['internetMessageId', 'receivedDateTime', 'from', 'subject', 'body', 'internetMessageHeaders', 'webLink'];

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
