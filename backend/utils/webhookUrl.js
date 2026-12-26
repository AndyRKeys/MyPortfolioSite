/**
 * The rule for SECURITY_WEBHOOK_URL (#684). Kept apart from securityAlerts.js
 * so startup checks (validateEnv.js) can use it without loading the database.
 *
 * https anywhere; plain http only for a host on the home network or the server
 * itself (private IPv4 ranges, loopback, IPv6 unique-local, localhost, a
 * single-label name such as a Docker service, or a .local / .lan / .home.arpa /
 * .internal name), because a Home Assistant webhook usually lives at
 * http://<LAN IP>:8123 and that traffic never crosses the internet. No
 * user:password@ in the URL.
 *
 * The URL itself is a secret (it holds the webhook id): callers never log it.
 */
const PRIVATE_V4 = [
  [10, 0, 8], [172, 16, 12], [192, 168, 16], [127, 0, 8],
];

function isPrivateIPv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const n = m.slice(1).map(Number);
  if (n.some((x) => x > 255)) return false;
  const value = ((n[0] << 24) >>> 0) + (n[1] << 16) + (n[2] << 8) + n[3];
  return PRIVATE_V4.some(([a, b, bits]) => {
    const base = ((a << 24) >>> 0) + (b << 16);
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return ((value & mask) >>> 0) === ((base & mask) >>> 0);
  });
}

export function isLocalHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isPrivateIPv4(host)) return true;
  if (host === '::1' || /^f[cd][0-9a-f]{2}:/.test(host)) return true;
  if (host === 'localhost') return true;
  if (/^[a-z0-9-]+$/.test(host)) return true; // single label: a Docker service or LAN name
  return /\.(local|lan|home\.arpa|internal)$/.test(host);
}

/** { ok: true, host } | { ok: false, reason: 'unset' | 'not-a-url' | 'not-https' | 'credentials' } */
export function checkWebhookUrl(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return { ok: false, reason: 'unset' };
  let url;
  try { url = new URL(value); } catch { return { ok: false, reason: 'not-a-url' }; }
  if (url.username || url.password) return { ok: false, reason: 'credentials' };
  if (url.protocol === 'https:') return { ok: true, host: url.hostname };
  if (url.protocol === 'http:' && isLocalHost(url.hostname)) return { ok: true, host: url.hostname };
  return { ok: false, reason: 'not-https' };
}
