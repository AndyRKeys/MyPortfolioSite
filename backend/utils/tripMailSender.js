/**
 * The trips mail sender check (#731). Before the mail check reads or imports
 * anything from the Trips folder, the message must be provably from the owner:
 *   - its From address is ADMIN_EMAIL or one in TRIPS_ALLOWED_SENDERS
 *     (comma-separated, trimmed, case-insensitive), and
 *   - the FIRST Authentication-Results header (the one Outlook added; Graph
 *     lists headers newest first), with authserv-id mx.microsoft.com, shows dmarc=pass for the From domain, or
 *     dkim=pass with header.d the From domain or a parent domain of it.
 * SPF fails after the forwarding hop, so it is not used. Only the header named
 * exactly Authentication-Results counts: Authentication-Results-Original (the
 * forwarder's own result) and ARC-* headers are ignored, as is any later
 * Authentication-Results, which an earlier hop or the sender could have added.
 *
 * Pure: no network, no database, no logging (the mail check logs the outcome
 * with a masked sender).
 */

const AUTH_RESULTS = 'authentication-results';

// The authserv-id Outlook (Exchange Online) puts on its own result. RFC 8601
// §5: a receiver trusts only results carrying its own authserv-id, since any
// other could have been written by a sender or an earlier hop. If Microsoft
// ever changes it, every forward is rejected as auth-failed (loudly, in the
// mail check's log and trip-mail push), never silently accepted.
export const OUTLOOK_AUTHSERV_ID = 'mx.microsoft.com';

// ── Addresses

// The address from a From value, "Name <addr>" or a bare "addr", lower-cased;
// null unless it is one plausible address. The angle-bracket part wins, so an
// address in the display name never counts.
export function fromAddress(from) {
  if (typeof from !== 'string') return null;
  const angled = from.match(/<([^<>]*)>\s*$/);
  const addr = (angled ? angled[1] : from).trim().toLowerCase();
  return /^[^\s@<>"]+@[^\s@<>"]+$/.test(addr) ? addr : null;
}

function allowedSenders(env) {
  return [env.ADMIN_EMAIL, ...String(env.TRIPS_ALLOWED_SENDERS ?? '').split(',')]
    .map((a) => (typeof a === 'string' ? a.trim().toLowerCase() : ''))
    .filter((a) => a !== '');
}

// ── Authentication-Results parsing (RFC 8601)

// Splits a header value into ';'-separated segments of whitespace-separated
// tokens. Comments "( … )" are dropped and quoted strings unquoted, so a ';',
// space or "dmarc=pass" inside either never makes a token of its own.
function segments(value) {
  const out = [];
  let tokens = [];
  let token = '';
  let depth = 0;
  let quoted = false;
  const endToken = () => { if (token !== '') tokens.push(token); token = ''; };
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (c === '\\' && (quoted || depth > 0)) { if (quoted) token += value[i + 1] ?? ''; i++; continue; }
    if (quoted) { if (c === '"') quoted = false; else token += c; continue; }
    if (depth > 0) { if (c === '(') depth++; else if (c === ')') depth--; continue; }
    if (c === '"') quoted = true;
    else if (c === '(') { endToken(); depth = 1; }
    else if (c === ';') { endToken(); out.push(tokens); tokens = []; }
    else if (/\s/.test(c)) endToken();
    else token += c;
  }
  endToken();
  out.push(tokens);
  return out;
}

// The authserv-id: the first token before the first ';' (an optional version
// such as "mx.microsoft.com 1" follows it and is ignored), lower-cased.
export function authServId(value) {
  if (typeof value !== 'string') return null;
  return segments(value)[0][0]?.toLowerCase() ?? null;
}

// [{ method, result, props }] for each method entry. The first segment is the
// authserv-id (and optional version), never a result, so it is skipped.
export function parseAuthResults(value) {
  if (typeof value !== 'string') return [];
  const results = [];
  for (const tokens of segments(value).slice(1)) {
    const [head, ...rest] = tokens;
    const eq = head ? head.indexOf('=') : -1;
    if (eq <= 0) continue;
    const method = head.slice(0, eq).split('/')[0].toLowerCase();
    const result = head.slice(eq + 1).toLowerCase();
    const props = {};
    for (const t of rest) {
      const at = t.indexOf('=');
      if (at > 0) props[t.slice(0, at).toLowerCase()] = t.slice(at + 1);
    }
    results.push({ method, result, props });
  }
  return results;
}

// ── The check

// header.d is the From domain or a parent of it (a.b.example signed by
// b.example), never a sibling, a look-alike (evilpm.me for pm.me) or a TLD.
function dkimAligned(d, fromDomain) {
  if (!d || !d.includes('.')) return false;
  return fromDomain === d || fromDomain.endsWith(`.${d}`);
}

function authPassed(results, fromDomain) {
  return results.some(({ method, result, props }) => {
    if (result !== 'pass') return false;
    if (method === 'dmarc') {
      const hf = props['header.from']?.toLowerCase();
      return hf === undefined || hf === fromDomain;
    }
    if (method === 'dkim') return dkimAligned(props['header.d']?.toLowerCase(), fromDomain);
    return false;
  });
}

/**
 * checkSender({ from, headers }, { env }) →
 *   { ok: true } | { ok: false, reason: 'not-owner' | 'auth-failed' }
 * headers is Graph's internetMessageHeaders: [{ name, value }], newest first.
 */
export function checkSender({ from, headers } = {}, { env = process.env } = {}) {
  const addr = fromAddress(from);
  if (!addr || !allowedSenders(env).includes(addr)) return { ok: false, reason: 'not-owner' };

  const outlook = (Array.isArray(headers) ? headers : [])
    .find((h) => typeof h?.name === 'string' && h.name.trim().toLowerCase() === AUTH_RESULTS);
  if (!outlook || authServId(outlook.value) !== OUTLOOK_AUTHSERV_ID) return { ok: false, reason: 'auth-failed' };

  const fromDomain = addr.slice(addr.indexOf('@') + 1);
  return authPassed(parseAuthResults(outlook.value), fromDomain)
    ? { ok: true }
    : { ok: false, reason: 'auth-failed' };
}
