import { logger } from '../utils/logger.js';
import { extractBearerToken, verifyAdminToken } from '../utils/adminToken.js';

// Resolves the caller's identity from Authorization: Bearer if present and sets
// req.user, then always calls next(). Does not gate access — requests with no
// token or an invalid token proceed normally and will still be subject to any
// rate limiter further down the chain.
// Place before a rate limiter so exemptIfTrusted can check req.user.
//
// Only what authenticate accepts as an admin token sets req.user (#681): HS256,
// signed with JWT_SECRET, not expired, no service claims (verifyAdminToken).
// Service tokens never set it here; authenticate sets req.user for them on the
// routes that allow their scope. A refusal is logged at debug only — on
// protected routes authenticate logs it too — and never with the token.
export function resolveUser(req, _res, next) {
  const token = extractBearerToken(req);
  if (token !== null) {
    const admin = verifyAdminToken(token);
    if (admin.ok) {
      req.user = admin.payload;
    } else {
      logger.debug({ reason: admin.reason, method: req.method },
        `[auth/resolveUser] bearer token not used — reason=${admin.reason}`);
    }
  }
  next();
}
