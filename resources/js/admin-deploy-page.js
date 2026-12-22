import { requireAuth, setLogout } from './admin/auth.js';
import { initDeploy }             from './admin/deploy.js';
import { initSampleData }         from './admin/sample-data.js';

requireAuth();
setLogout();
// Sample data is dev only (#616): not even asked for elsewhere, and the
// section stays hidden if /api/dev/seed says 404 anyway
initDeploy().then(env => { if (env === 'dev') initSampleData(); });
