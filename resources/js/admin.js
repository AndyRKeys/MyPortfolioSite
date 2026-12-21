// ── Admin dashboard entry point (#378) ────────────────────────────────────────
// Navigation cards, plus the tasks that are due now (#548).
// Each sub-page loads only its own module via admin-*-page.js entry points.
import { requireAuth, setLogout } from './admin/auth.js';
import { initDueNow }             from './admin/workspace/due-now.js';

requireAuth();
setLogout();
initDueNow();
