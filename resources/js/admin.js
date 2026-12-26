// ── Admin dashboard entry point (#378) ────────────────────────────────────────
// Navigation cards, the tasks that are due now (#548) and a warning when a
// scheduled job failed (#606).
// Each sub-page loads only its own module via admin-*-page.js entry points.
import { requireAuth, setLogout } from './admin/auth.js';
import { initDueNow }             from './admin/workspace/due-now.js';
import { initServerStatusAlert }  from './admin/server-status.js';
import { resyncPushSubscription } from './admin/push.js';

requireAuth();
setLogout();
initDueNow();
initServerStatusAlert();
resyncPushSubscription();
