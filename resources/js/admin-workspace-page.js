import { requireAuth, setLogout } from './admin/auth.js';
import { initHub }                from './admin/workspace/hub.js';

requireAuth();
setLogout();
initHub();
