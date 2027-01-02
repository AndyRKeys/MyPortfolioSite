import { requireAuth, setLogout } from './admin/auth.js';
import { initPasskeys }           from './admin/passkeys.js';
import { initPushSettings }      from './admin/push.js';
import { initTripsModelSettings } from './admin/trips-model-settings.js';

requireAuth();
setLogout();
initPasskeys();
initPushSettings();
initTripsModelSettings();
