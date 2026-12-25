import jwt from 'jsonwebtoken';
import { logger } from '../utils/logger.js';
import {
  SERVICE_SCOPES, TEST_RUNNER_MAX_TTL_SEC, serviceSecretProblem, testRunnerEnabled,
} from '../utils/serviceToken.js';

// ── Bearer auth for every protected route (#275, #615)
// `authenticate` accepts admin JWTs (JWT_SECRET) only. Routes that also let a
// script in use `authenticateAllowing(scope, …)`; a service JWT
// (SERVICE_JWT_SECRET) passes only when its scope is listed there. Any other
// service token gets 403, so a token made for one job can't be replayed on
// another route. docs/SECURITY.md lists which routes accept which scope.
//
// Logs say why a token was refused (reason, scope, route), never the token.

const NOT_AUTHENTICATED = 'Not authenticated';
const INVALID_SESSION   = 'Invalid or expired session';
const INVALID_SCOPE     = 'Invalid service token scope';

const KNOWN_SCOPES = new Set(Object.values(SERVICE_SCOPES));

// Checks a scope needs on top of the common ones (HS256, exp, role)
const SCOPE_POLICY = {
  [SERVICE_SCOPES.DEPLOY_WEBHOOK]: {},
  [SERVICE_SCOPES.TEST_RUNNER]:    { maxTtlSec: TEST_RUNNER_MAX_TTL_SEC, enabled: testRunnerEnabled },
};

const routeOf = (req) => String(req.originalUrl ?? req.url ?? '').split('?')[0];
// Only known scope names reach the log line
const scopeLabel = (s) => (KNOWN_SCOPES.has(s) ? s : 'unknown');

function rejectService(req, res, status, error, reason, scope) {
  const route = routeOf(req);
  const label = scopeLabel(scope);
  logger.warn({ reason, scope: label, route, method: req.method },
    `[auth/service] service token rejected — scope=${label} route=${route} reason=${reason}`);
  return res.status(status).json({ error });
}

function rejectInvalid(req, res, reason) {
  logger.debug({ reason, route: routeOf(req), method: req.method }, `[auth] token rejected — reason=${reason}`);
  return res.status(401).json({ error: INVALID_SESSION });
}

function checkBearer(req, res, next, allowed) {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    return res.status(401).json({ error: NOT_AUTHENTICATED });
  }
  const token = authHeader.slice(7);

  // Admin path
  let adminErr;
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
    // The admin path has no scope checks, so service claims must never pass it
    if (payload.role === 'service') {
      return rejectService(req, res, 403, INVALID_SCOPE, 'service_claims_signed_with_admin_secret', payload.service);
    }
    req.user = payload;
    return next();
  } catch (err) {
    adminErr = err;
  }
  // Expiry is only checked after the signature matched: it is an admin token
  if (adminErr.name === 'TokenExpiredError') return rejectInvalid(req, res, 'expired');

  // Service path: off when SERVICE_JWT_SECRET is missing or equals JWT_SECRET
  if (serviceSecretProblem(process.env)) return rejectInvalid(req, res, 'invalid');
  let payload;
  try {
    payload = jwt.verify(token, process.env.SERVICE_JWT_SECRET, { algorithms: ['HS256'] });
  } catch (err) {
    if (err.name === 'TokenExpiredError') return rejectService(req, res, 401, INVALID_SESSION, 'expired');
    return rejectInvalid(req, res, 'invalid');
  }

  const scope = payload.service;
  if (!payload.exp) {
    return rejectService(req, res, 403, 'Service token must have an expiry', 'no_expiry', scope);
  }
  if (payload.role !== 'service') {
    return rejectService(req, res, 403, INVALID_SCOPE, 'wrong_role', scope);
  }
  if (!KNOWN_SCOPES.has(scope) || !allowed.includes(scope)) {
    return rejectService(req, res, 403, INVALID_SCOPE, 'scope_not_allowed', scope);
  }
  const policy = SCOPE_POLICY[scope];
  if (policy.maxTtlSec && !(Number.isFinite(payload.iat) && payload.exp - payload.iat <= policy.maxTtlSec)) {
    return rejectService(req, res, 403, 'Service token lifetime too long', 'lifetime_too_long', scope);
  }
  if (policy.enabled && !policy.enabled(process.env)) {
    return rejectService(req, res, 403, 'Service token not enabled in this environment', 'disabled_in_env', scope);
  }

  // Built from the scope, not copied: claims such as id or userId must not
  // let a script pose as the admin user, and the activity log names the scope
  req.user = { role: 'service', service: scope, sub: `service:${scope}`, iat: payload.iat, exp: payload.exp };
  const route = routeOf(req);
  logger.info({ scope, route, method: req.method },
    `[auth/service] service token accepted — scope=${scope} route=${route}`);
  return next();
}

export function authenticate(req, res, next) {
  return checkBearer(req, res, next, []);
}

export function authenticateAllowing(...scopes) {
  for (const s of scopes) {
    if (!KNOWN_SCOPES.has(s)) throw new Error(`authenticateAllowing: unknown service scope "${s}"`);
  }
  return function authenticateWithServices(req, res, next) {
    return checkBearer(req, res, next, scopes);
  };
}
