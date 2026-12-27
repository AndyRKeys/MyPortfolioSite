import { requireAuth, setLogout } from './admin/auth.js';
import { initTripsList }          from './admin/trips/list.js';

requireAuth();
setLogout();
initTripsList();
