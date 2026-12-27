/**
 * VAPID settings for push notifications (#549).
 *
 * Push is optional: with none of the three set it is simply off. Set, all three
 * must be usable or push stays off and startup warns (validateEnv.js), naming
 * the vars, never a value.
 *
 *   VAPID_PUBLIC_KEY   base64url, an uncompressed P-256 point (65 bytes, 0x04 first)
 *   VAPID_PRIVATE_KEY  base64url, 32 bytes — a signing secret, never logged or sent
 *   VAPID_SUBJECT      a contact for the push services: https:… (recommended,
 *                      https://andykeys.me on dev and prod) or mailto:…
 *
 * Pure: imports nothing from the app, so validateEnv and the routes share it.
 */
export const VAPID_ENV = ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT'];

export const VAPID_RULES = {
  'invalid-public-key': 'it must be base64url of a 65-byte P-256 public key',
  'invalid-private-key': 'it must be base64url of 32 bytes',
  'invalid-subject': 'it must be an https: URL or a mailto: address',
};

const B64URL = /^[A-Za-z0-9_-]+$/;

function decodeBase64Url(value) {
  if (!B64URL.test(value)) return null;
  return Buffer.from(value, 'base64url');
}

function validSubject(subject) {
  if (/^mailto:[^@\s]+@[^@\s]+$/i.test(subject)) return true;
  try {
    return new URL(subject).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * { ok: true, publicKey, privateKey, subject } when push can sign, else
 * { ok: false, reason, missing? }. Error results carry names only.
 */
export function checkVapidEnv(env = process.env) {
  const values = VAPID_ENV.map((k) => String(env[k] ?? '').trim());
  const missing = VAPID_ENV.filter((_, i) => !values[i]);
  if (missing.length === VAPID_ENV.length) return { ok: false, reason: 'unset' };
  if (missing.length) return { ok: false, reason: 'partial', missing };

  const [publicKey, privateKey, subject] = values;
  const pub = decodeBase64Url(publicKey);
  if (!pub || pub.length !== 65 || pub[0] !== 0x04) return { ok: false, reason: 'invalid-public-key' };
  const priv = decodeBase64Url(privateKey);
  if (!priv || priv.length !== 32) return { ok: false, reason: 'invalid-private-key' };
  if (!validSubject(subject)) return { ok: false, reason: 'invalid-subject' };
  return { ok: true, publicKey, privateKey, subject };
}
