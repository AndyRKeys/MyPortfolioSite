/**
 * Masks contact and payment details in text (#731, PR #764 round 6), for the
 * dev-only trip mail viewer (scripts/trip-mail-view.js): everything it prints
 * passes through here. A pure function: no I/O, no logging.
 *
 * Replaced:
 *   - email addresses → [email]: plain, <in brackets>, mailto:, with @ written
 *     as %40, &#64;, &commat; or a full-width ＠, "name [at] domain [dot] com"
 *     and "name at domain dot com" (both words needed); "sam.sample at example.com"
 *     (the @ as a word) when the local part holds a dot, digit, _, + or -
 *   - phone numbers → [phone]: a leading + or 00 (international), a leading 0
 *     then 9 or more digits, a bracketed 2-5 digit area code then a phone
 *     layout, or a space- or dash-separated phone layout (202-555-0143).
 *     Dots count as separators only after a +, 00, 0 or bracket, so a dotted
 *     Booking.com confirmation number (4312.887.123) stays
 *   - card numbers (13 to 19 digits, plain or grouped, passing the Luhn check)
 *     → [card]; masked forms such as "**** 1234" and e-ticket numbers (which
 *     fail Luhn) stay
 *   - IBANs, any case → [iban]
 *   - a URL's query string and fragment → ?[…] (tokens live there), and any
 *     user info → […]@; the scheme, host and path stay. A URL with no scheme
 *     (www.ex.com/login?token=…, ex.com/reset?code=…) loses its query too
 * Kept (owner decision): names, booking references, addresses, flight and
 * hotel details, times, dates, prices, postcodes and plain digit runs with no
 * phone layout (an 8-digit hotel confirmation).
 *
 * Every quantifier is bounded and every pattern starts only at the start of
 * its kind of run (a lookbehind), so the time stays linear on hostile input
 * (100k-character runs of letters, digits or "a.").
 */

const PLACEHOLDER = (i) => `\u0000${i}\u0000`;
const PLACEHOLDER_RE = /\u0000(\d{1,7})\u0000/g;

// ── Email addresses

const LOCAL_CH = "A-Za-z0-9._%+'-";
const LOCAL = `(?<![${LOCAL_CH}])[${LOCAL_CH}]{1,64}`;
const LABEL = '[A-Za-z0-9-]{1,63}';
const DOMAIN = `${LABEL}(?:\\.${LABEL}){0,10}`;
const AT_SIGN = '(?:@|\uFF20|\uFE6B|%40|&#0{0,3}64;|&#[xX]0{0,3}40;|&commat;)';
const END = '(?![A-Za-z0-9-])';
const MAILTO_RE = /\bmailto:[^\s<>"'`]{1,512}/gi;
const ANGLE_EMAIL_RE = new RegExp(`<[ \\t]{0,3}${LOCAL}${AT_SIGN}${DOMAIN}[ \\t]{0,3}>`, 'g');
const EMAIL_RE = new RegExp(`${LOCAL}${AT_SIGN}${DOMAIN}${END}`, 'g');
// "jane @ example.com": spaced @ only before a dotted domain with a letter TLD
const SPACED_EMAIL_RE = new RegExp(`${LOCAL}[ \\t]{1,2}@[ \\t]{1,2}${LABEL}(?:\\.${LABEL}){0,9}\\.[A-Za-z]{2,24}${END}`, 'g');
const BR_AT = '[ \\t]{0,3}[\\[(][ \\t]{0,3}at[ \\t]{0,3}[\\])][ \\t]{0,3}';
const BR_DOT = '(?:[ \\t]{0,3}[\\[(][ \\t]{0,3}dot[ \\t]{0,3}[\\])][ \\t]{0,3}|\\.)';
const BRACKETED_RE = new RegExp(`${LOCAL}${BR_AT}${LABEL}(?:${BR_DOT}${LABEL}){1,10}${END}`, 'gi');
// "jane at example dot com": both words, letters on each side
const WORD_RE = new RegExp(
  `(?<![${LOCAL_CH}])[A-Za-z0-9._%+-]{0,63}[A-Za-z][ \\t]{1,3}at[ \\t]{1,3}[A-Za-z][A-Za-z0-9-]{0,62}`
  + `(?:[ \\t]{1,3}dot[ \\t]{1,3}[A-Za-z][A-Za-z0-9-]{0,62}){1,5}${END}`, 'gi');

// "sam.sample at example.com": only the @ as a word, the domain's dots real.
// To keep prose like "stay at Hotel.com" or "check in at T2." the local part
// must hold a letter and a dot, digit, underscore, plus or hyphen (a plain
// "sam at example.com" is therefore kept), and the last label is 2-24 letters
// It must also start with a letter, and isn't a 1-2 letter code then a dot or
// hyphen and digits ('Flight EY-12 at …', 'see p.12 at …' are prose);
// 'john.1990 at …' is still an address
const AT_WORD_RE = new RegExp(
  `(?<![${LOCAL_CH}])(?=[A-Za-z])(?![A-Za-z]{1,2}[.-]\\d{1,63}[ \\t])(?=[${LOCAL_CH}]{0,63}[._+\\d-])(?=[${LOCAL_CH}]{0,63}[A-Za-z])[${LOCAL_CH}]{1,64}`
  + `[ \\t]{1,3}at[ \\t]{1,3}${LABEL}(?:\\.${LABEL}){0,9}\\.[A-Za-z]{2,24}${END}`, 'gi');

// "sam at gmail.com": a letters-only local part is caught when the domain is a
// common mail provider, which prose like "stay at Hotel.com" never names
// (me, mac, live, sky, mail and pm are left out: prose names them, 'dinner at me.com', 'stay at Sky.Garden')
const MAIL_PROVIDERS = '(?:gmail|googlemail|outlook|hotmail|msn|yahoo|ymail|icloud|aol|proton|protonmail|gmx|zoho|fastmail|yandex|btinternet|virginmedia|talktalk)';
const AT_PROVIDER_RE = new RegExp(
  `(?<![${LOCAL_CH}])[${LOCAL_CH}]{1,64}[ \\t]{1,3}at[ \\t]{1,3}${MAIL_PROVIDERS}(?:\\.[A-Za-z]{2,24}){1,3}${END}`, 'gi');

function redactEmails(s) {
  return s
    .replace(MAILTO_RE, '[email]')
    .replace(ANGLE_EMAIL_RE, '[email]')
    .replace(EMAIL_RE, '[email]')
    .replace(SPACED_EMAIL_RE, '[email]')
    .replace(BRACKETED_RE, '[email]')
    .replace(WORD_RE, '[email]')
    .replace(AT_WORD_RE, '[email]')
    .replace(AT_PROVIDER_RE, '[email]');
}

// ── URLs

const URL_CH = '[^\\s<>"\'`\\u0000]';
const URL_RE = new RegExp(`\\bhttps?:\\/\\/${URL_CH}{1,2048}`, 'gi');
// No scheme: a host-like word (letters TLD), then a path and/or a query
const HOST = `(?<![A-Za-z0-9.@%&;/-])(?:www\\.)?${LABEL}(?:\\.${LABEL}){0,10}\\.[A-Za-z]{2,24}`;
const BARE_URL_RE = new RegExp(`${HOST}(?:\\/[^\\s<>"'\`?#\\u0000]{0,2048})?[?#]${URL_CH}{1,2048}`, 'g');
const TRAILING_RE = /[.,;:!?)\]}]{1,20}$/;

function redactUrl(url) {
  let out = url.replace(/^(https?:\/\/)[^/?#@\s]{0,256}@/i, '$1[…]@');
  const cut = out.search(/[?#]/);
  if (cut !== -1) out = `${out.slice(0, cut)}?[…]`;
  return redactEmails(out);
}

// Replaces each match with a placeholder (its redacted form kept in urls), any trailing punctuation left outside
function setAside(text, re, urls) {
  return text.replace(re, (m) => {
    const tail = m.match(TRAILING_RE)?.[0] ?? '';
    const url = tail ? m.slice(0, -tail.length) : m;
    if (!url) return m;
    urls.push(redactUrl(url));
    return `${PLACEHOLDER(urls.length - 1)}${tail}`;
  });
}

// ── Numbers

const digitsOf = (s) => s.replace(/\D/g, '');
function luhn(digits) {
  let sum = 0;
  for (let i = digits.length - 1, alt = false; i >= 0; i -= 1, alt = !alt) {
    let d = digits.charCodeAt(i) - 48;
    if (alt) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

// Not inside a longer word or number on either side
const B = '(?<![\\p{L}\\p{N}+]|\\p{N}[.,:/-])';
const E = '(?![\\p{L}\\p{N}]|[.,:/-]\\p{N})';

const IBAN_RE = new RegExp(`${B}[A-Za-z]{2}\\d{2}(?: ?[A-Za-z0-9]{4}){2,7}(?: ?[A-Za-z0-9]{1,4})?${E}`, 'gu');
// +44 20 7946 0000, +971-2-123-4567, +44 (0)20 7946 0000, 00971 2 123 4567, +44 20 7946 0000/1
const INTL_PHONE_RE = new RegExp(
  `(?<![\\p{L}\\p{N}+]|\\p{N}[.,:/-])(?:\\+|00)\\d{1,4}(?:[ .-]?(?:\\(\\d{1,4}\\)|\\d{1,6})){1,6}(?:\\/\\d{1,4})?(?![\\p{L}\\p{N}]|[:/.,-]\\p{N})`, 'gu');
// (020) 7946 0000, (212) 555-0199, (20) 7946 0000
const BRACKET_PHONE_RE = new RegExp(`(?<![\\p{L}\\p{N}])\\(\\d{2,5}\\)[ .-]?\\d{3,4}(?:[ .-]?\\d{3,4})?${E}`, 'gu');
// 0 then 9 or more digits, plain or separated: 07700 900123, 0123456789, 01481.700000
const ZERO_PHONE_RE = new RegExp(`${B}0\\d{1,4}(?:[ .-]?\\d{2,6}){0,4}${E}`, 'gu');
// 4111 1111 1111 1111, 4111-1111-1111-1111, 3782 822463 10005, 4111111111111111
const CARD_RE = new RegExp(`${B}(?:\\d{13,19}|\\d{4}([ -])\\d{4}\\1\\d{4}\\1\\d{1,7}|\\d{4}([ -])\\d{6}\\2\\d{5})${E}`, 'gu');
// 202-555-0143, 212 555 0199, 1-800-555-0199: spaces or dashes only (never dots)
const LAYOUT_PHONE_RE = new RegExp(`${B}\\d{1,5}([ -])\\d{3,4}\\1\\d{3,4}(?:\\1\\d{2,4})?${E}`, 'gu');

const inRange = (m, lo, hi) => { const n = digitsOf(m).length; return n >= lo && n <= hi; };

function redactNumbers(s) {
  return s
    .replace(IBAN_RE, (m) => (digitsOf(m).length >= 6 ? '[iban]' : m))
    // 00 counts as two digits more than a + start
    .replace(INTL_PHONE_RE, (m) => (inRange(m, 7, m.startsWith('00') ? 17 : 15) ? '[phone]' : m))
    .replace(BRACKET_PHONE_RE, '[phone]')
    // cards before 0-led phones, so a card's "0566 5566 5556" tail is never a phone
    .replace(CARD_RE, (m) => (luhn(digitsOf(m)) ? '[card]' : m))
    .replace(ZERO_PHONE_RE, (m) => (inRange(m, 10, 15) ? '[phone]' : m))
    .replace(LAYOUT_PHONE_RE, (m) => (inRange(m, 9, 15) ? '[phone]' : m));
}

/** The text with email addresses, phone, card and account numbers and URL queries masked. */
export function redactText(value) {
  const text = value == null ? '' : String(value).replace(PLACEHOLDER_RE, '');
  const urls = [];
  // Order matters: mailto before URLs; scheme URLs set aside (their paths keep
  // their digits); then addresses, so a host after %40 is never a bare URL;
  // then bare URLs with a query; then numbers outside URLs
  let out = text.replace(MAILTO_RE, '[email]');
  out = setAside(out, URL_RE, urls);
  out = redactEmails(out);
  out = setAside(out, BARE_URL_RE, urls);
  out = redactNumbers(out);
  return out.replace(PLACEHOLDER_RE, (_, i) => urls[Number(i)] ?? '');
}
