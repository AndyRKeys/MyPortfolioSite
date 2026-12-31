/**
 * Masks contact and payment details in text (#731, PR #764 round 6), for the
 * dev-only trip mail viewer (scripts/trip-mail-view.js): everything it prints
 * passes through here. A pure function: no I/O, no logging.
 *
 * Replaced:
 *   - email addresses (plain, <in brackets>, mailto:, "name [at] domain [dot] com") → [email]
 *   - phone numbers: a leading +, a leading 0 then 9 or more digits, (020)-style
 *     brackets, or separators in a phone layout (202-555-0143) → [phone]
 *   - card numbers (13 to 19 digits, plain or grouped) → [card]; masked forms
 *     such as "**** 1234" stay
 *   - IBANs → [iban]
 *   - a URL's query string and fragment → ?[…] (tokens live there), and any
 *     user info → […]@; the scheme, host and path stay
 * Kept (owner decision): names, booking references, addresses, flight and
 * hotel details, times, dates, prices, postcodes and plain digit runs with no
 * phone layout (an 8-digit hotel confirmation).
 */

const PLACEHOLDER = (i) => `\u0000${i}\u0000`;
const PLACEHOLDER_RE = /\u0000(\d+)\u0000/g;

// ── URLs

const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/gi;
const TRAILING_RE = /[.,;:!?)\]}]+$/;

function redactUrl(url) {
  let out = url.replace(/^(https?:\/\/)[^/?#@\s]*@/i, '$1[…]@');
  const cut = out.search(/[?#]/);
  if (cut !== -1) out = `${out.slice(0, cut)}?[…]`;
  return redactEmails(out);
}

// ── Email addresses

const LOCAL = "[A-Za-z0-9._%+'-]+";
const DOMAIN = '[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*';
const MAILTO_RE = /\bmailto:[^\s<>"'`]+/gi;
const ANGLE_EMAIL_RE = new RegExp(`<\\s*${LOCAL}@${DOMAIN}\\s*>`, 'g');
const EMAIL_RE = new RegExp(`${LOCAL}@${DOMAIN}`, 'g');
const AT = '\\s*[\\[(]\\s*at\\s*[\\])]\\s*';
const DOT = '(?:\\s*[\\[(]\\s*dot\\s*[\\])]\\s*|\\.)';
const OBFUSCATED_RE = new RegExp(`[A-Za-z0-9._%+-]+${AT}[A-Za-z0-9-]+(?:${DOT}[A-Za-z0-9-]+)+`, 'gi');

function redactEmails(s) {
  return s
    .replace(MAILTO_RE, '[email]')
    .replace(ANGLE_EMAIL_RE, '[email]')
    .replace(EMAIL_RE, '[email]')
    .replace(OBFUSCATED_RE, '[email]');
}

// ── Numbers

const digitCount = (s) => (s.match(/\d/g) ?? []).length;
// Not inside a longer word or number on either side
const B = '(?<![\\p{L}\\p{N}+]|\\p{N}[.,:/-])';
const E = '(?![\\p{L}\\p{N}]|[.,:/-]\\p{N})';

const IBAN_RE = new RegExp(`${B}[A-Z]{2}\\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?${E}`, 'gu');
// +44 20 7946 0000, +971-2-123-4567, +44 (0)20 7946 0000, +441481700000
const INTL_PHONE_RE = /(?<![\p{L}\p{N}])\+\d{1,4}(?:[ .-]?(?:\(\d{1,4}\)|\d{1,6})){1,6}(?:\/\d{1,4})?(?![\p{L}\p{N}]|[:/]\p{N}|[.,-]\p{N})/gu;
// (020) 7946 0000
const BRACKET_PHONE_RE = new RegExp(`(?<![\\p{L}\\p{N}])\\(0\\d{1,5}\\)[ .-]?\\d{3,4}(?:[ .-]?\\d{3,4})?${E}`, 'gu');
// 0 then 9 or more digits, plain or spaced: 07700 900123, 0123456789
const ZERO_PHONE_RE = new RegExp(`${B}0\\d{1,4}(?:[ .-]?\\d{2,6}){0,4}${E}`, 'gu');
// 4111 1111 1111 1111, 4111-1111-1111-1111, 3782 822463 10005, 4111111111111111
const CARD_RE = new RegExp(`${B}(?:\\d{13,19}|\\d{4}([ -])\\d{4}\\1\\d{4}\\1\\d{1,7}|\\d{4}([ -])\\d{6}\\2\\d{5})${E}`, 'gu');
// 202-555-0143, 202.555.0143, 212 555 0199, 1-800-555-0199: groups of 1-5, 3-4,
// 3-4 (and 2-4) with one separator kind, 9 to 15 digits in all
const LAYOUT_PHONE_RE = new RegExp(`${B}\\d{1,5}([ .-])\\d{3,4}\\1\\d{3,4}(?:\\1\\d{2,4})?${E}`, 'gu');

function redactNumbers(s) {
  return s
    .replace(IBAN_RE, (m) => (digitCount(m) >= 6 ? '[iban]' : m))
    .replace(INTL_PHONE_RE, (m) => (digitCount(m) >= 7 && digitCount(m) <= 15 ? '[phone]' : m))
    .replace(BRACKET_PHONE_RE, '[phone]')
    // cards before 0-led phones, so a card's "0566 5566 5556" tail is never a phone
    .replace(CARD_RE, '[card]')
    .replace(ZERO_PHONE_RE, (m) => (digitCount(m) >= 10 && digitCount(m) <= 15 ? '[phone]' : m))
    .replace(LAYOUT_PHONE_RE, (m) => (digitCount(m) >= 9 && digitCount(m) <= 15 ? '[phone]' : m));
}

/** The text with email addresses, phone, card and account numbers and URL queries masked. */
export function redactText(value) {
  const text = value == null ? '' : String(value).replace(PLACEHOLDER_RE, '');
  // URLs first, set aside so their paths keep their digits
  const urls = [];
  const masked = text.replace(URL_RE, (m) => {
    const tail = m.match(TRAILING_RE)?.[0] ?? '';
    const url = tail ? m.slice(0, -tail.length) : m;
    urls.push(redactUrl(url));
    return `${PLACEHOLDER(urls.length - 1)}${tail}`;
  });
  return redactNumbers(redactEmails(masked)).replace(PLACEHOLDER_RE, (_, i) => urls[Number(i)]);
}
