import jwt from 'jsonwebtoken';

// ── Admin token checks shared by every Bearer reader (#681)
// authenticate (middleware/authenticate.js), resolveUser and the rate limiters'
// exemptIfTrusted (utils/serviceKey.js) all use these two functions, so there
// is one definition of "a valid admin token": signed with JWT_SECRET, HS256
// only, not expired, and not carrying service claims. Service tokens are
// checked separately, against SERVICE_JWT_SECRET, by authenticate only.
//
// Neither function logs: callers log the reason with their own [auth…]
// prefix. Never log the token itself.

const BEARER_PREFIX = 'Bearer ';

// The token from `Authorization: Bearer <token>`, or null when the header is
// missing or uses another scheme. "Bearer " with nothing after it gives '',
// which verifyAdminToken refuses as invalid (as before #681).
export function extractBearerToken(req) {
  const header = req?.headers?.authorization;
  if (typeof header !== 'string' || !header.startsWith(BEARER_PREFIX)) return null;
  return header.slice(BEARER_PREFIX.length);
}

// { ok: true, payload } for a valid admin token, otherwise { ok: false, reason }:
//   expired — signature matched but the token has expired
//   invalid — anything else jwt.verify refuses: wrong secret, wrong or no
//             algorithm (alg:none, HS512…), malformed, no JWT_SECRET
//   service_claims_signed_with_admin_secret — role:'service' signed with
//             JWT_SECRET; the admin path has no scope checks, so it must never
//             pass (`service` carries the claimed scope for the log)
export function verifyAdminToken(token) {
  if (!token) return { ok: false, reason: 'invalid' };
  let payload;
  try {
    payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
  } catch (err) {
    // jsonwebtoken checks expiry only after the signature matched
    return { ok: false, reason: err.name === 'TokenExpiredError' ? 'expired' : 'invalid' };
  }
  if (payload.role === 'service') {
    return { ok: false, reason: 'service_claims_signed_with_admin_secret', service: payload.service };
  }
  return { ok: true, payload };
}
