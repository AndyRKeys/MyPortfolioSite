import { authenticateAllowing } from './authenticate.js';
import { SERVICE_SCOPES } from '../utils/serviceToken.js';

// ── authenticateDeploy
// Accepts either an admin JWT (JWT_SECRET) or a scoped service JWT
// (SERVICE_JWT_SECRET) with role:'service' and service:'deploy-webhook' — any
// other scope returns 403 so a token issued for a different purpose cannot be
// replayed against deploy routes. The checks are shared with authenticate (#615).
export const authenticateDeploy = authenticateAllowing(SERVICE_SCOPES.DEPLOY_WEBHOOK);
