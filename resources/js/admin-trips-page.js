import { requireAuth, setLogout } from './admin/auth.js';
import { initTripsList }          from './admin/trips/list.js';
import { initMailLog }            from './admin/trips/mail-log.js';

requireAuth();
setLogout();
const tripsList = initTripsList();
initMailLog({ onChecked: tripsList.reload });
